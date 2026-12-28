use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::HashMap,
    io::{BufRead, BufReader, Write},
    path::{Path, PathBuf},
    process::{Child, ChildStdin, ChildStdout, Command, Stdio},
    sync::{Arc, Mutex, MutexGuard, Weak},
    thread,
};
use tauri::ipc::Channel;
use tokio::sync::oneshot;

mod drag;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct DragTarget {
    pub x: i32,
    pub y: i32,
}

#[derive(Clone, Serialize, Deserialize)]
pub struct SessionEvent {
    pub id: u64,
    pub kind: String,
    #[serde(default)]
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub x: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub y: Option<i32>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub wait_release: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub drag: Option<DragTarget>,
    // Forward pose details unchanged so new fields never drop a contact.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub gesture: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ink: Option<Value>,
    #[serde(flatten)]
    pub extra: HashMap<String, Value>,
}

struct Runtime {
    child: Child,
    stdin: ChildStdin,
}
impl Drop for Runtime {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

struct Active {
    id: u64,
    native: bool,
    contact_task: Option<Value>,
    channel: Channel<SessionEvent>,
    listening: bool,
    stopping: bool,
    pending_contact: Option<u64>,
    last_seen_contact: Option<u64>,
    wait_release: bool,
    sample_cursor_on_release: bool,
    drag: Option<(DragTarget, DragTarget)>,
    drawing: bool,
}

impl Active {
    fn clear_contact(&mut self) {
        self.contact_task = None;
        self.pending_contact = None;
        self.wait_release = false;
        self.sample_cursor_on_release = false;
        self.drag = None;
        self.drawing = false;
    }

    fn observe(&mut self, event: &SessionEvent) {
        if event.id == self.id && (self.listening || self.native) && turn_terminal(&event.kind)
            && (!self.native || self.contact_task.as_ref() == event.extra.get("task_id")) {
            self.clear_contact();
            return;
        }
        if event.id != self.id || event.kind != "animation" || self.stopping {
            return;
        }
        let Some(token) = event.token else { return };
        if self.last_seen_contact.is_some_and(|last| token <= last) {
            return;
        }
        let kind = event.gesture.as_ref().and_then(|g| g.get("kind")?.as_str());
        let stationary = matches!(
            kind,
            Some("type" | "press" | "hotkey" | "open_app" | "open_url")
        );
        self.drag = match (event.x, event.y) {
            (Some(x), Some(y)) => event.drag.map(|end| (DragTarget { x, y }, end)),
            (None, None) if stationary && event.drag.is_none() => None,
            _ => return,
        };
        self.last_seen_contact = Some(token);
        self.contact_task = event.extra.get("task_id").cloned();
        self.drawing = self.drag.is_some() && matches!(kind, Some("stroke" | "circle" | "ellipse"));
        self.pending_contact = Some(token);
        self.wait_release = event.wait_release;
        self.sample_cursor_on_release =
            event.wait_release && self.drag.is_none() && matches!(kind, Some("move" | "mouse_up"));
    }

    fn consume_contact(&mut self, id: u64, token: u64) -> bool {
        if self.id != id || self.stopping || self.pending_contact != Some(token) {
            return false;
        }
        self.pending_contact = None;
        true
    }
}

fn terminal(kind: &str) -> bool {
    matches!(kind, "done" | "stopped" | "error")
}

fn turn_terminal(kind: &str) -> bool {
    matches!(kind, "turn_done" | "turn_stopped" | "turn_error")
}

#[derive(Default)]
struct Shared {
    runtime: Option<Runtime>,
    next_id: u64,
    generation: u64,
    active: Option<Active>,
    release_acks: HashMap<(u64, u64), oneshot::Sender<()>>,
    stop_acks: HashMap<u64, Vec<oneshot::Sender<()>>>,
}

impl Shared {
    fn native_input(&self, op: &str, text: Option<String>) -> Result<Value, String> {
        if !matches!(op, "send" | "mic_on" | "mic_off" | "stop") {
            return Err("无效的原生会话输入".into());
        }
        let id = self.active.as_ref().filter(|a| a.native).ok_or("原生会话未连接")?.id;
        let mut payload = serde_json::json!({"op":op, "id":id});
        if let Some(text) = text {
            payload["text"] = text.into();
        }
        Ok(payload)
    }

    fn can_start(&self, listening: bool) -> Result<(), String> {
        if self
            .active
            .as_ref()
            .is_some_and(|active| listening || active.listening)
        {
            return Err("上一段会话仍未结束，请先停止并等待收尾".into());
        }
        Ok(())
    }

    fn begin(&mut self, channel: Channel<SessionEvent>, listening: bool) -> u64 {
        // Text submissions share the runtime; MiniSkydive owns task scheduling.
        // A fresh id also invalidates the previous channel's pending contacts.
        let id = self.next_id.wrapping_add(1);
        self.next_id = id;
        self.active = Some(Active {
            id,
            native: false,
            contact_task: None,
            channel,
            listening,
            stopping: false,
            pending_contact: None,
            last_seen_contact: None,
            wait_release: false,
            sample_cursor_on_release: false,
            drag: None,
            drawing: false,
        });
        id
    }

    fn live_text(&self, text: String) -> Result<Value, String> {
        let active = self
            .active
            .as_ref()
            .filter(|active| active.listening && !active.stopping)
            .ok_or("语音监听尚未启动或正在停止")?;
        Ok(serde_json::json!({ "op": "live_text", "id": active.id, "text": text }))
    }

    fn stop(&mut self) -> Option<Value> {
        let active = self.active.as_mut().filter(|active| !active.stopping)?;
        active.stopping = true;
        active.clear_contact();
        Some(serde_json::json!({ "op": "stop", "id": active.id }))
    }

    fn listen_stop_waiter(&mut self) -> Option<(u64, oneshot::Receiver<()>)> {
        let id = self.active.as_ref().filter(|active| active.listening)?.id;
        let (send, receive) = oneshot::channel();
        self.stop_acks.entry(id).or_default().push(send);
        Some((id, receive))
    }

    fn observe_release(&mut self, event: &SessionEvent) {
        if event.kind == "released" {
            if let Some(token) = event.token {
                if let Some(active) = self.active.as_mut().filter(|active| {
                    active.native && active.id == event.id && active.pending_contact == Some(token)
                }) {
                    active.clear_contact();
                }
                if let Some(ack) = self.release_acks.remove(&(event.id, token)) {
                    let _ = ack.send(());
                }
            }
        } else if terminal(&event.kind)
            || (turn_terminal(&event.kind)
                && self
                    .active
                    .as_ref()
                    .is_some_and(|a| a.id == event.id && (a.listening || a.native)
                        && (!a.native || a.contact_task.as_ref() == event.extra.get("task_id"))))
        {
            self.release_acks.retain(|(id, _), _| *id != event.id);
        }
        if terminal(&event.kind) {
            if let Some(waiters) = self.stop_acks.remove(&event.id) {
                for waiter in waiters {
                    let _ = waiter.send(());
                }
            }
        }
    }

    fn event_channel(&mut self, event: &SessionEvent) -> Option<Channel<SessionEvent>> {
        self.observe_release(event);
        let active = self
            .active
            .as_mut()
            .filter(|active| active.id == event.id)?;
        active.observe(event);
        let channel = active.channel.clone();
        let finished = if active.native {
            event.kind == "error"
        } else {
            terminal(&event.kind)
        };
        if finished {
            self.active = None;
        }
        Some(channel)
    }
}

#[derive(Default)]
pub struct SessionState {
    shared: Arc<Mutex<Shared>>,
}

impl SessionState {
    pub fn detach(&self) {
        if !session_is_native() {
            self.stop_all();
            return;
        }
        let mut state = self.shared.lock().unwrap();
        if let Some(active) = state.active.take() {
            let _ = write(&mut state, &serde_json::json!({"op":"mic_off", "id":active.id}));
        }
        state.release_acks.clear();
    }

    // Window/application shutdown owns the process; page reload only detaches.
    pub fn stop_all(&self) {
        let (runtime, active, pending, stops) = {
            let mut state = self.shared.lock().unwrap();
            state.generation = state.generation.wrapping_add(1);
            (
                state.runtime.take(),
                state.active.take(),
                std::mem::take(&mut state.release_acks),
                std::mem::take(&mut state.stop_acks),
            )
        };
        drop(runtime);
        drop(pending);
        drop(stops);
        drop(active);
    }
}

impl Drop for SessionState {
    fn drop(&mut self) {
        self.stop_all();
    }
}

fn write(state: &mut Shared, value: &Value) -> Result<(), String> {
    let runtime = state.runtime.as_mut().ok_or("会话进程未运行")?;
    let line = serde_json::to_string(value).map_err(|e| e.to_string())?;
    writeln!(runtime.stdin, "{line}")
        .and_then(|()| runtime.stdin.flush())
        .map_err(|e| e.to_string())
}

fn gone(active: Option<Active>) {
    if let Some(a) = active {
        let _ = a.channel.send(SessionEvent {
            id: a.id,
            kind: "error".into(),
            text: "会话进程已退出".into(),
            token: None,
            x: None,
            y: None,
            wait_release: false,
            drag: None,
            gesture: None,
            ink: None,
            extra: HashMap::new(),
        });
    }
}

fn abort(guard: MutexGuard<'_, Shared>, error: String) -> String {
    let (runtime, active, pending, stops) = {
        let mut state = guard;
        state.generation = state.generation.wrapping_add(1);
        (
            state.runtime.take(),
            state.active.take(),
            std::mem::take(&mut state.release_acks),
            std::mem::take(&mut state.stop_acks),
        )
    };
    drop(runtime);
    drop(pending);
    drop(stops);
    gone(active);
    error
}

fn start_locked(shared: &Arc<Mutex<Shared>>, state: &mut Shared) -> Result<(), String> {
    let root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap_or(Path::new("."))
        .to_path_buf();
    let script = root.join("scripts").join(if session_is_native() {
        "native_desktop.py"
    } else {
        "perch_session.py"
    });
    #[cfg(feature = "smoke-test")]
    let script = if std::env::var("PERCH_TEST_ANIMATION").as_deref() == Ok("1") {
        root.join("tests").join("animation_session_fixture.py")
    } else {
        script
    };
    let python = std::env::var_os("PERCH_PYTHON")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("D:/Python313/python.exe"));

    let mut command = Command::new(python);
    command
        .args(["-X", "utf8", "-B", "-u"])
        .arg(&script)
        .current_dir(&root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    configure_session_env(&mut command);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }

    let mut child = command
        .spawn()
        .map_err(|e| format!("无法启动会话进程: {e}"))?;
    let stdout = child.stdout.take().expect("piped stdout");
    let stdin = child.stdin.take().expect("piped stdin");
    state.generation = state.generation.wrapping_add(1);
    let generation = state.generation;
    state.runtime = Some(Runtime { child, stdin });

    let weak = Arc::downgrade(shared);
    if let Err(error) = thread::Builder::new()
        .name("perch-session-reader".into())
        .spawn(move || reader_loop(weak, generation, stdout))
    {
        state.runtime = None;
        return Err(format!("无法启动会话读取线程: {error}"));
    }
    Ok(())
}

fn configure_session_env(command: &mut Command) {
    #[cfg(feature = "smoke-test")]
    command.env("PERCH_NO_DESKTOP", "1");
    #[cfg(not(feature = "smoke-test"))]
    let _ = command;
}

fn deliver_event(shared: &Arc<Mutex<Shared>>, generation: u64, event: SessionEvent) -> bool {
    let id = event.id;
    let channel = {
        let mut state = shared.lock().unwrap();
        if state.generation != generation {
            return false;
        }
        state.event_channel(&event)
    };
    if let Some(channel) = channel {
        if channel.send(event).is_err() {
            let mut guard = shared.lock().unwrap();
            if guard.generation == generation
                && guard.active.as_ref().is_some_and(|active| active.id == id)
            {
                if guard.active.as_ref().is_some_and(|a| a.native) {
                    guard.active = None;
                    guard.release_acks.retain(|(owner, _), _| *owner != id);
                    let _ = write(&mut guard, &serde_json::json!({"op":"mic_off", "id":id}));
                    return true;
                }
                abort(guard, "会话客户端已断开".into());
                return false;
            }
        }
    }
    true
}

fn reader_loop(shared: Weak<Mutex<Shared>>, generation: u64, stdout: ChildStdout) {
    let mut reader = BufReader::new(stdout);
    let mut line = String::new();
    loop {
        line.clear();
        if reader.read_line(&mut line).unwrap_or(0) == 0 {
            break;
        }
        let Ok(event) = serde_json::from_str::<SessionEvent>(line.trim()) else {
            continue;
        };
        let Some(current) = shared.upgrade() else {
            return;
        };
        let fatal = session_is_native() && event.kind == "error";
        if !deliver_event(&current, generation, event) {
            return;
        }
        if fatal {
            break;
        }
    }

    let (runtime, active, pending, stops) = {
        let Some(shared) = shared.upgrade() else {
            return;
        };
        let mut state = shared.lock().unwrap();
        if state.generation != generation {
            return;
        }
        (
            state.runtime.take(),
            state.active.take(),
            std::mem::take(&mut state.release_acks),
            std::mem::take(&mut state.stop_acks),
        )
    };
    drop(runtime);
    drop(pending);
    drop(stops);
    gone(active);
}

#[tauri::command]
pub fn session_is_native() -> bool {
    native_mode(
        cfg!(any(feature = "smoke-test", feature = "chain-check")),
        std::env::var("PERCH_NO_DESKTOP").as_deref() == Ok("1"),
        std::env::var_os("PERCH_TEST_PAGE_DIR").is_some(),
        std::env::var_os("PERCH_VERIFY_DESKTOP_DIR").is_some(),
    )
}

fn native_mode(isolated_build: bool, no_desktop: bool, test_page: bool, verify: bool) -> bool {
    !(isolated_build || no_desktop || test_page || verify)
}

fn require_legacy() -> Result<(), String> {
    if session_is_native() {
        Err("原生桌面会话请使用 session_attach 和 session_native_input".into())
    } else {
        Ok(())
    }
}

#[tauri::command]
pub async fn session_attach(
    events: Channel<SessionEvent>,
    state: tauri::State<'_, SessionState>,
) -> Result<(), String> {
    if !session_is_native() {
        return Err("隔离验收模式使用原有测试通道".into());
    }
    let mut guard = state.shared.lock().unwrap();
    if guard.runtime.is_none() {
        start_locked(&state.shared, &mut guard)?;
    }
    guard.release_acks.clear();
    let id = guard.begin(events, false);
    guard.active.as_mut().unwrap().native = true;
    if let Err(error) = write(&mut guard, &serde_json::json!({"op":"attach", "id":id})) {
        return Err(abort(guard, format!("无法连接原生会话: {error}")));
    }
    Ok(())
}

#[tauri::command]
pub async fn session_native_input(
    op: String,
    text: Option<String>,
    state: tauri::State<'_, SessionState>,
) -> Result<(), String> {
    if !session_is_native() {
        return Err("无效的原生会话输入".into());
    }
    let mut guard = state.shared.lock().unwrap();
    let payload = guard.native_input(&op, text)?;
    if let Err(error) = write(&mut guard, &payload) {
        return Err(abort(guard, format!("无法发送原生会话输入: {error}")));
    }
    Ok(())
}

#[tauri::command]
pub async fn session_send(
    text: String,
    events: Channel<SessionEvent>,
    state: tauri::State<'_, SessionState>,
) -> Result<(), String> {
    require_legacy()?;
    let mut guard = state.shared.lock().unwrap();
    guard.can_start(false)?;
    if guard.runtime.is_none() {
        start_locked(&state.shared, &mut guard)?;
    }

    let id = guard.begin(events, false);
    let payload = serde_json::json!({ "op": "send", "id": id, "text": text });
    if let Err(error) = write(&mut guard, &payload) {
        return Err(abort(guard, format!("无法发送会话消息: {error}")));
    }
    Ok(())
}

#[tauri::command]
pub async fn session_listen(
    events: Channel<SessionEvent>,
    state: tauri::State<'_, SessionState>,
) -> Result<(), String> {
    require_legacy()?;
    if !session_is_native() {
        return Err("隔离验收模式不启动麦克风".into());
    }
    let mut guard = state.shared.lock().unwrap();
    guard.can_start(true)?;
    if guard.runtime.is_none() {
        start_locked(&state.shared, &mut guard)?;
    }
    let id = guard.begin(events, true);
    if let Err(error) = write(&mut guard, &serde_json::json!({ "op": "listen", "id": id })) {
        return Err(abort(guard, format!("无法启动语音监听: {error}")));
    }
    Ok(())
}

#[tauri::command]
pub async fn session_live_text(
    text: String,
    state: tauri::State<'_, SessionState>,
) -> Result<(), String> {
    require_legacy()?;
    let mut guard = state.shared.lock().unwrap();
    let payload = guard.live_text(text)?;
    if let Err(error) = write(&mut guard, &payload) {
        return Err(abort(guard, format!("无法发送监听中的文字: {error}")));
    }
    Ok(())
}

#[tauri::command]
pub async fn session_contact(
    id: u64,
    token: u64,
    reached: bool,
    window: tauri::WebviewWindow,
    state: tauri::State<'_, SessionState>,
) -> Result<Option<DragTarget>, String> {
    #[allow(unused_mut)]
    let mut dispatch_reached = reached;
    #[allow(unused_mut)]
    let mut preparation_error: Option<String> = None;
    // Read the window outside Shared's lock: Win32 may wait for the UI thread.
    #[cfg(all(windows, not(feature = "smoke-test")))]
    let follow = {
        let candidate = {
            let guard = state.shared.lock().unwrap();
            guard
                .active
                .as_ref()
                .filter(|active| {
                    reached
                        && active.wait_release
                        && active.pending_contact == Some(token)
                        && active.id == id
                        && !active.stopping
                })
                .and_then(|active| active.drag.map(|(start, end)| (start, end, active.drawing)))
        };
        candidate.and_then(|(start, end, drawing)| match window.outer_position() {
            Ok(origin) => Some((start, end, origin, drawing)),
            Err(error) => {
                dispatch_reached = false;
                preparation_error = Some(format!("无法读取拖动起始窗口位置: {error}"));
                None
            }
        })
    };
    #[cfg(any(not(windows), feature = "smoke-test"))]
    let _ = &window;
    // Dropping this guard stops and joins the temporary observer on every exit.
    #[allow(unused_mut)]
    let mut follower: Option<drag::Follower> = None;
    let pending = {
        let mut guard = state.shared.lock().unwrap();
        let active = guard.active.as_mut().ok_or("触达信号已失效")?;
        if !active.consume_contact(id, token) {
            return Err("触达信号已失效".into());
        }
        let pending = if active.wait_release {
            let sample_cursor = dispatch_reached && active.sample_cursor_on_release;
            let (send, receive) = oneshot::channel();
            guard.release_acks.insert((id, token), send);
            Some((guard.generation, receive, sample_cursor))
        } else {
            None
        };
        #[cfg(all(windows, not(feature = "smoke-test")))]
        if let Some((start, end, origin, drawing)) = follow {
            match drag::Follower::start(
                window.clone(),
                origin,
                start,
                end,
                Arc::downgrade(&state.shared),
                guard.generation,
                id,
                token,
                drawing,
            ) {
                Ok(observer) => follower = Some(observer),
                Err(error) => {
                    // Explicitly cancel the contact; the frontend does not retry.
                    dispatch_reached = false;
                    preparation_error = Some(error);
                }
            }
        }
        let payload = serde_json::json!({ "op": "contact", "id": id, "token": token, "reached": dispatch_reached });
        if let Err(error) = write(&mut guard, &payload) {
            return Err(abort(guard, format!("无法发送触达信号: {error}")));
        }
        pending
    };
    // The pipe reader and stop command must remain free while native input runs.
    let Some((generation, receive, sample_cursor)) = pending else {
        return Ok(None);
    };
    let result = match tokio::time::timeout(std::time::Duration::from_secs(30), receive).await {
        Ok(Ok(())) => Ok(()),
        Ok(Err(_)) => Err("会话已结束，原生操作结果未确认；不会重发操作".into()),
        Err(_) => {
            let mut guard = state.shared.lock().unwrap();
            if guard.generation == generation && guard.release_acks.contains_key(&(id, token)) {
                if guard.active.as_ref().is_some_and(|a| a.id == id && a.native) {
                    guard.release_acks.remove(&(id, token));
                    return Err("原生操作回执超时；不会重发操作".into());
                }
                return Err(abort(
                    guard,
                    "原生操作回执超时，会话已终止；不会重发操作".into(),
                ));
            }
            Err("原生操作回执超时；不会重发操作".into())
        }
    };
    if let Some(follower) = follower {
        follower.finish();
    }
    result.and_then(|()| preparation_error.map_or(Ok(()), Err))?;
    Ok(if sample_cursor {
        cursor_position()
    } else {
        None
    })
}

fn cursor_position() -> Option<DragTarget> {
    #[cfg(all(windows, not(feature = "smoke-test")))]
    {
        use windows_sys::Win32::{Foundation::POINT, UI::WindowsAndMessaging::GetCursorPos};
        let mut point = POINT { x: 0, y: 0 };
        if unsafe { GetCursorPos(&mut point) } != 0 {
            return Some(DragTarget {
                x: point.x,
                y: point.y,
            });
        }
    }
    None
}

#[tauri::command]
pub async fn session_stop(state: tauri::State<'_, SessionState>) -> Result<(), String> {
    require_legacy()?;
    let waiting = {
        let mut guard = state.shared.lock().unwrap();
        let waiting = guard
            .listen_stop_waiter()
            .map(|(id, receive)| (guard.generation, id, receive));
        if let Some(payload) = guard.stop() {
            if let Err(error) = write(&mut guard, &payload) {
                return Err(abort(guard, format!("无法停止会话: {error}")));
            }
        }
        waiting
    };
    if let Some((generation, id, receive)) = waiting {
        wait_for_listen_stop(
            &state.shared,
            generation,
            id,
            receive,
            std::time::Duration::from_secs(4),
        )
        .await;
    }
    Ok(())
}

async fn wait_for_listen_stop(
    shared: &Arc<Mutex<Shared>>,
    generation: u64,
    id: u64,
    receive: oneshot::Receiver<()>,
    timeout: std::time::Duration,
) {
    if matches!(tokio::time::timeout(timeout, receive).await, Ok(Ok(()))) {
        return;
    }
    let guard = shared.lock().unwrap();
    // A late timeout belongs only to its original listener. A newer channel
    // may already have started after that listener's terminal confirmation.
    if guard.generation == generation
        && guard
            .active
            .as_ref()
            .is_some_and(|active| active.id == id && active.listening)
    {
        abort(guard, "语音停止确认超时，旧会话进程已终止".into());
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn all_isolation_switches_disable_native_attach_and_input() {
        for switches in 0..16 {
            assert_eq!(native_mode(switches & 1 != 0, switches & 2 != 0,
                switches & 4 != 0, switches & 8 != 0), switches == 0);
        }
    }

    #[test]
    fn native_inputs_forward_without_replacing_the_channel_or_contact() {
        let mut shared = Shared::default();
        let id = shared.begin(Channel::new(|_| Ok(())), false);
        shared.active.as_mut().unwrap().native = true;
        shared.active.as_mut().unwrap().observe(&animation(id, 9));
        for op in ["send", "mic_on", "mic_off", "stop"] {
            let payload = shared.native_input(op, Some("hello".into())).unwrap();
            assert_eq!(payload, serde_json::json!({"op":op, "id":id, "text":"hello"}));
            let active = shared.active.as_ref().unwrap();
            assert_eq!(active.id, id);
            assert_eq!(active.pending_contact, Some(9));
            assert!(!active.stopping);
        }
        assert_eq!(shared.native_input("mic_off", None).unwrap(), serde_json::json!({"op":"mic_off", "id":id}));
        assert!(shared.native_input("listen", None).is_err());
        shared.active = None;
        assert!(shared.native_input("send", None).is_err());
    }

    #[test]
    fn native_turn_events_keep_channel_and_clear_only_their_own_contact() {
        let mut shared = Shared::default();
        let id = shared.begin(Channel::new(|_| Ok(())), false);
        shared.active.as_mut().unwrap().native = true;
        let mut contact = animation(id, 9);
        contact.extra.insert("task_id".into(), 2.into());
        shared.event_channel(&contact);
        for kind in ["native_ready", "notice", "live_state", "turn_done", "turn_stopped", "turn_error"] {
            let mut event = event(id, kind);
            event.extra.insert("task_id".into(), 1.into());
            assert!(shared.event_channel(&event).is_some());
            assert_eq!(shared.active.as_ref().unwrap().pending_contact, Some(9));
        }
        let mut ended = event(id, "turn_done");
        ended.extra.insert("task_id".into(), 2.into());
        assert!(shared.event_channel(&ended).is_some());
        assert_eq!(shared.active.as_ref().unwrap().pending_contact, None);
        let new_id = shared.begin(Channel::new(|_| Ok(())), false);
        shared.active.as_mut().unwrap().native = true;
        assert!(shared.event_channel(&contact).is_none());
        assert!(!shared.active.as_mut().unwrap().consume_contact(id, 9));
        assert!(shared.event_channel(&event(new_id, "error")).is_some());
        assert!(shared.active.is_none());
    }

    #[test]
    fn session_environment_isolates_smoke_without_overriding_verification() {
        let mut command = Command::new("unused-python");
        command.env("PERCH_VERIFY_DESKTOP_DIR", "D:/isolated-fixture");
        configure_session_env(&mut command);
        let env: HashMap<_, _> = command.get_envs().collect();
        assert_eq!(
            env.get(std::ffi::OsStr::new("PERCH_NO_DESKTOP"))
                .copied()
                .flatten(),
            cfg!(feature = "smoke-test").then_some(std::ffi::OsStr::new("1"))
        );
        assert_eq!(
            env.get(std::ffi::OsStr::new("PERCH_VERIFY_DESKTOP_DIR"))
                .copied()
                .flatten(),
            Some(std::ffi::OsStr::new("D:/isolated-fixture"))
        );
    }

    fn active(id: u64) -> Active {
        Active {
            id,
            native: false,
            contact_task: None,
            channel: Channel::new(|_| Ok(())),
            listening: false,
            stopping: false,
            pending_contact: None,
            last_seen_contact: None,
            wait_release: false,
            sample_cursor_on_release: false,
            drag: None,
            drawing: false,
        }
    }

    fn animation(id: u64, token: u64) -> SessionEvent {
        serde_json::from_value(serde_json::json!({
            "id": id, "kind": "animation", "text": "", "token": token, "x": -20, "y": 30
        }))
        .unwrap()
    }

    #[test]
    fn session_event_preserves_existing_and_animation_fields() {
        let existing = serde_json::json!({ "id": 3, "kind": "say", "text": "hello" });
        let event: SessionEvent = serde_json::from_value(existing.clone()).unwrap();
        assert_eq!(serde_json::to_value(event).unwrap(), existing);
        let event = animation(3, 4);
        assert_eq!(event.x, Some(-20));
        assert_eq!(event.y, Some(30));
        let encoded = serde_json::to_value(event).unwrap();
        assert_eq!(encoded["token"], 4);
        assert!(encoded.get("gesture").is_none());
    }

    #[test]
    fn stationary_contacts_wait_once_without_sampling_the_cursor() {
        for kind in ["type", "press", "hotkey", "open_app", "open_url"] {
            let payload = serde_json::json!({
                "id": 3, "kind": "animation", "text": "", "token": 5,
                "wait_release": true, "gesture": {"kind": kind, "length": 12}
            });
            let event: SessionEvent = serde_json::from_value(payload.clone()).unwrap();
            assert_eq!(serde_json::to_value(&event).unwrap(), payload);
            let mut active = active(3);
            active.observe(&event);
            assert!(active.wait_release);
            assert!(!active.sample_cursor_on_release);
            assert_eq!(active.drag, None);
            assert!(active.consume_contact(3, 5));
            active.observe(&event);
            assert!(!active.consume_contact(3, 5));
        }
    }

    #[test]
    fn display_events_and_incomplete_pointer_data_do_not_replace_a_contact() {
        let mut active = active(3);
        active.observe(&animation(3, 4));
        for payload in [
            serde_json::json!({"kind":"expression", "gesture":{"kind":"say"}}),
            serde_json::json!({"kind":"ink", "ink":{"shape":"clear","params":{},"auto":true}}),
            serde_json::json!({"kind":"animation", "token":5, "gesture":{"kind":"move"}}),
            serde_json::json!({"kind":"animation", "token":5, "x":9, "gesture":{"kind":"press"}}),
            serde_json::json!({"kind":"animation", "token":5, "gesture":{"kind":"type"}, "drag":{"x":0,"y":0}}),
        ] {
            let mut json = payload;
            json["id"] = 3.into();
            json["text"] = "".into();
            let event: SessionEvent = serde_json::from_value(json.clone()).unwrap();
            assert_eq!(serde_json::to_value(&event).unwrap(), json);
            active.observe(&event);
            assert_eq!(active.pending_contact, Some(4));
        }
    }

    #[test]
    fn mouse_gestures_round_trip_without_changing_contact_or_drag_state() {
        for gesture in [
            serde_json::json!({"kind": "move"}),
            serde_json::json!({"kind": "double_click"}),
            serde_json::json!({"kind": "right_click"}),
            serde_json::json!({"kind": "middle_click"}),
            serde_json::json!({"kind": "mouse_down"}),
            serde_json::json!({"kind": "mouse_up"}),
            serde_json::json!({"kind": "scroll", "dx": -3, "dy": 1.5}),
            serde_json::json!({"kind": "move", "future_field": true}),
        ] {
            let payload = serde_json::json!({
                "id": 3, "kind": "animation", "text": "", "token": 4,
                "x": -20, "y": 30, "wait_release": true, "gesture": gesture
            });
            let event: SessionEvent = serde_json::from_str(&payload.to_string()).unwrap();
            assert_eq!(serde_json::to_value(&event).unwrap(), payload);
            let mut active = active(3);
            active.observe(&event);
            assert!(active.wait_release);
            assert_eq!(
                active.sample_cursor_on_release,
                matches!(gesture["kind"].as_str(), Some("move" | "mouse_up"))
            );
            assert_eq!(active.drag, None);
            assert!(active.consume_contact(3, 4));
            assert!(!active.consume_contact(3, 4));
        }
    }

    #[test]
    fn cursor_sample_belongs_to_the_accepted_native_contact() {
        let mut active = active(3);
        let mut event = animation(3, 4);
        event.gesture = Some(serde_json::json!({"kind": "move"}));
        active.observe(&event);
        assert!(!active.sample_cursor_on_release);
        event.token = Some(5);
        event.wait_release = true;
        active.observe(&event);
        active.observe(&animation(3, 4));
        assert!(active.sample_cursor_on_release);
        active.observe(&animation(3, 6));
        assert!(!active.sample_cursor_on_release);
        #[cfg(feature = "smoke-test")]
        assert_eq!(cursor_position(), None);
    }

    #[test]
    fn drawing_follows_only_the_current_canvas_contact() {
        for kind in ["stroke", "circle", "ellipse"] {
            let mut active = active(3);
            let mut event = animation(3, 4);
            event.drag = Some(DragTarget { x: -20, y: 30 });
            event.gesture = Some(serde_json::json!({"kind": kind}));
            active.observe(&event);
            assert!(active.drawing);
            event.token = Some(5);
            event.gesture = None;
            active.observe(&event);
            assert!(!active.drawing);
        }
    }

    #[test]
    fn drag_metadata_belongs_to_the_accepted_token_and_round_trips() {
        let mut active = active(3);
        let mut event = animation(3, 4);
        event.wait_release = true;
        event.drag = Some(DragTarget { x: 300, y: -50 });
        active.observe(&event);
        assert_eq!(
            active.drag,
            Some((DragTarget { x: -20, y: 30 }, DragTarget { x: 300, y: -50 }))
        );
        let encoded = serde_json::to_value(&event).unwrap();
        assert!(encoded.get("gesture").is_none());
        let restored: SessionEvent = serde_json::from_value(encoded).unwrap();
        assert_eq!(restored.drag, event.drag);
        let mut stale = animation(3, 4);
        stale.drag = Some(DragTarget { x: 999, y: 999 });
        active.observe(&stale);
        assert_eq!(active.drag.unwrap().1, event.drag.unwrap());
        active.observe(&animation(3, 5));
        assert_eq!(active.drag, None);
        assert!(!active.wait_release);
    }

    #[test]
    fn contact_requires_matching_request_and_pending_token_once() {
        let mut active = active(3);
        assert!(!active.consume_contact(3, 4));
        active.observe(&animation(2, 4));
        assert!(!active.consume_contact(3, 4));
        active.observe(&animation(3, 4));
        assert!(!active.consume_contact(2, 4));
        assert!(!active.consume_contact(3, 5));
        assert!(active.consume_contact(3, 4));
        assert!(!active.consume_contact(3, 4));
        active.observe(&animation(3, 4));
        assert!(!active.consume_contact(3, 4));
        active.observe(&animation(3, 5));
        active.observe(&animation(3, 4));
        assert!(!active.consume_contact(3, 4));
        assert!(active.consume_contact(3, 5));
    }

    #[test]
    fn stopping_request_cannot_accept_or_register_contact() {
        let mut active = active(3);
        active.observe(&animation(3, 4));
        active.stopping = true;
        assert!(!active.consume_contact(3, 4));
        active.pending_contact = None;
        active.observe(&animation(3, 5));
        assert_eq!(active.pending_contact, None);
    }

    #[test]
    fn native_early_release_rejects_late_contact_without_a_waiter() {
        for task in [None, Some(""), Some("task-A")] {
            let mut shared = Shared::default();
            let id = shared.begin(Channel::new(|_| Ok(())), false);
            shared.active.as_mut().unwrap().native = true;
            let mut contact = animation(id, 4);
            contact.wait_release = true;
            contact.drag = Some(DragTarget { x: 100, y: 200 });
            contact.gesture = Some(serde_json::json!({"kind":"stroke"}));
            if let Some(task) = task {
                contact.extra.insert("task_id".into(), task.into());
            }
            shared.event_channel(&contact);
            let mut release = event(id, "released");
            release.token = Some(4);
            // Partial speech can release without a task id or a turn terminal.
            let channel = shared.event_channel(&release).unwrap();
            assert!(channel.send(release).is_ok());
            let active = shared.active.as_mut().unwrap();
            assert!(!active.consume_contact(id, 4), "early release must reject late contact");
            assert_eq!(active.pending_contact, None);
            assert_eq!(active.contact_task, None);
            assert!(!active.wait_release);
            assert!(!active.sample_cursor_on_release);
            assert_eq!(active.drag, None);
            assert!(!active.drawing);
            active.observe(&contact);
            assert!(!active.consume_contact(id, 4));
            let mut movement = animation(id, 5);
            movement.wait_release = true;
            movement.gesture = Some(serde_json::json!({"kind":"move"}));
            shared.event_channel(&movement);
            assert!(shared.active.as_ref().unwrap().sample_cursor_on_release);
            let mut release = event(id, "released");
            release.token = Some(5);
            shared.event_channel(&release);
            let active = shared.active.as_mut().unwrap();
            assert!(!active.consume_contact(id, 5));
            assert!(!active.sample_cursor_on_release);
            assert!(shared.release_acks.is_empty());
        }
    }

    #[test]
    fn native_release_and_old_terminal_do_not_cancel_new_contact() {
        let mut shared = Shared::default();
        let id = shared.begin(Channel::new(|_| Ok(())), false);
        shared.active.as_mut().unwrap().native = true;
        let mut old = animation(id, 4);
        old.extra.insert("task_id".into(), "old".into());
        shared.event_channel(&old);
        let mut release = event(id, "released");
        release.token = Some(4);
        shared.event_channel(&release);
        let mut new = animation(id, 5);
        new.extra.insert("task_id".into(), "new".into());
        new.wait_release = true;
        new.gesture = Some(serde_json::json!({"kind":"move"}));
        shared.event_channel(&new);
        for (release_id, token) in [(id, Some(4)), (id + 1, Some(5)), (id, None)] {
            let mut stale = event(release_id, "released");
            stale.token = token;
            shared.event_channel(&stale);
        }
        for kind in ["turn_done", "turn_stopped", "turn_error"] {
            let mut stale = event(id, kind);
            stale.extra.insert("task_id".into(), "old".into());
            shared.event_channel(&stale);
        }
        let active = shared.active.as_mut().unwrap();
        assert_eq!(active.pending_contact, Some(5));
        assert!(active.wait_release);
        assert!(active.sample_cursor_on_release);
        assert!(active.consume_contact(id, 5));
        let (send, mut receive) = oneshot::channel();
        shared.release_acks.insert((id, 5), send);
        release.token = Some(5);
        assert!(shared.event_channel(&release).is_some());
        assert_eq!(receive.try_recv(), Ok(()));
        assert!(shared.release_acks.is_empty());
    }

    #[test]
    fn native_old_registered_ack_preserves_new_pending_contact() {
        let mut shared = Shared::default();
        let id = shared.begin(Channel::new(|_| Ok(())), false);
        shared.active.as_mut().unwrap().native = true;
        let mut old = animation(id, 4);
        old.wait_release = true;
        shared.event_channel(&old);
        assert!(shared.active.as_mut().unwrap().consume_contact(id, 4));
        let (send, mut receive) = oneshot::channel();
        shared.release_acks.insert((id, 4), send);
        shared.event_channel(&animation(id, 5));
        let mut release = event(id, "released");
        release.token = Some(4);
        assert!(shared.event_channel(&release).is_some());
        assert_eq!(receive.try_recv(), Ok(()));
        assert_eq!(shared.active.as_ref().unwrap().pending_contact, Some(5));
        assert!(shared.active.as_mut().unwrap().consume_contact(id, 5));
    }

    #[test]
    fn native_release_matches_request_and_token_once() {
        let mut shared = Shared::default();
        let mut active = active(3);
        let mut event = animation(3, 4);
        event.wait_release = true;
        active.observe(&event);
        assert!(active.wait_release);
        assert!(active.consume_contact(3, 4));
        let (send, mut receive) = oneshot::channel();
        shared.release_acks.insert((3, 4), send);
        let release = |id, token| {
            serde_json::from_value(serde_json::json!({
                "id": id, "kind": "released", "token": token
            }))
            .unwrap()
        };
        shared.observe_release(&release(2, 4));
        shared.observe_release(&release(3, 5));
        assert!(matches!(
            receive.try_recv(),
            Err(oneshot::error::TryRecvError::Empty)
        ));
        // A new request must not release an older in-flight native operation.
        shared.active = Some(self::active(9));
        assert!(matches!(
            receive.try_recv(),
            Err(oneshot::error::TryRecvError::Empty)
        ));
        shared.observe_release(&release(3, 4));
        assert_eq!(receive.try_recv(), Ok(()));
        shared.observe_release(&release(3, 4));
        assert!(shared.release_acks.is_empty());
    }

    #[test]
    fn terminal_and_exit_drop_native_waiter_without_affecting_other_request() {
        let mut shared = Shared::default();
        let (send, mut receive) = oneshot::channel();
        let (other, mut other_receive) = oneshot::channel();
        shared.release_acks.insert((3, 4), send);
        shared.release_acks.insert((9, 5), other);
        shared.observe_release(
            &serde_json::from_value(serde_json::json!({"id":3,"kind":"stopped"})).unwrap(),
        );
        assert!(matches!(
            receive.try_recv(),
            Err(oneshot::error::TryRecvError::Closed)
        ));
        assert!(matches!(
            other_receive.try_recv(),
            Err(oneshot::error::TryRecvError::Empty)
        ));
        drop(shared);
        assert!(matches!(
            other_receive.try_recv(),
            Err(oneshot::error::TryRecvError::Closed)
        ));
    }

    #[test]
    fn legacy_animation_does_not_wait_for_native_release() {
        let mut active = active(3);
        active.observe(&animation(3, 4));
        assert!(!active.wait_release);
        assert!(active.consume_contact(3, 4));
    }

    fn event(id: u64, kind: &str) -> SessionEvent {
        serde_json::from_value(serde_json::json!({ "id": id, "kind": kind })).unwrap()
    }

    #[test]
    fn new_text_replaces_only_the_channel_and_keeps_old_native_release_waiters() {
        let mut shared = Shared::default();
        let old_id = shared.begin(Channel::new(|_| Ok(())), false);
        shared.event_channel(&animation(old_id, 1));
        let (send, mut receive) = oneshot::channel();
        shared.release_acks.insert((old_id, 1), send);
        assert!(shared.can_start(false).is_ok());
        assert!(shared.can_start(true).is_err());
        let id = shared.begin(Channel::new(|_| Ok(())), false);
        assert_eq!(id, old_id + 1);
        assert_eq!(shared.generation, 0);
        assert!(matches!(
            receive.try_recv(),
            Err(oneshot::error::TryRecvError::Empty)
        ));
        assert!(shared.event_channel(&animation(old_id, 2)).is_none());
        assert!(!shared.active.as_mut().unwrap().consume_contact(old_id, 1));
        assert_eq!(shared.active.as_ref().unwrap().pending_contact, None);
        shared.event_channel(&animation(id, 3));
        let mut released = event(old_id, "released");
        released.token = Some(1);
        assert!(shared.event_channel(&released).is_none());
        assert_eq!(receive.try_recv(), Ok(()));
        for kind in ["done", "stopped", "error"] {
            assert!(shared.event_channel(&event(old_id, kind)).is_none());
            let active = shared.active.as_mut().unwrap();
            assert_eq!(active.id, id);
            assert_eq!(active.pending_contact, Some(3));
        }
        assert!(shared.active.as_mut().unwrap().consume_contact(id, 3));
    }

    #[test]
    fn text_stop_and_late_terminal_keep_the_newest_submission_as_owner() {
        for stop_before_send in [false, true] {
            let mut shared = Shared::default();
            let old_id = shared.begin(Channel::new(|_| Ok(())), false);
            let (send, mut receive) = oneshot::channel();
            shared.release_acks.insert((old_id, 1), send);
            if stop_before_send {
                assert_eq!(
                    shared.stop(),
                    Some(serde_json::json!({ "op": "stop", "id": old_id }))
                );
            }
            assert!(shared.can_start(false).is_ok());
            let id = shared.begin(Channel::new(|_| Ok(())), false);
            assert_eq!(
                shared.stop(),
                Some(serde_json::json!({ "op": "stop", "id": id }))
            );
            assert!(shared.stop().is_none());
            assert!(shared.event_channel(&event(old_id, "stopped")).is_none());
            assert!(matches!(
                receive.try_recv(),
                Err(oneshot::error::TryRecvError::Closed)
            ));
            assert_eq!(shared.active.as_ref().unwrap().id, id);
            assert!(shared.active.as_ref().unwrap().stopping);
            assert!(shared.event_channel(&event(id, "stopped")).is_some());
            assert!(shared.active.is_none());
        }
    }

    #[test]
    fn say_preview_preserves_text_and_task_id_on_the_current_channel() {
        let mut shared = Shared::default();
        let old_id = shared.begin(Channel::new(|_| Ok(())), false);
        let id = shared.begin(Channel::new(|_| Ok(())), false);
        let payload = serde_json::json!({
            "id": id, "kind": "say_preview", "text": "  回复原文。\n下一行",
            "task_id": "native-task-17"
        });
        let preview: SessionEvent = serde_json::from_value(payload.clone()).unwrap();
        assert_eq!(serde_json::to_value(&preview).unwrap(), payload);
        assert!(shared.event_channel(&preview).is_some());
        assert!(shared
            .event_channel(&event(old_id, "say_preview"))
            .is_none());
        assert_eq!(shared.active.as_ref().unwrap().id, id);
    }

    #[test]
    fn stale_failed_text_channel_cannot_abort_the_replacement() {
        let mut state = Shared::default();
        let old_id = state.begin(
            Channel::new(|_| Err(tauri::Error::Io(std::io::Error::other("closed")))),
            false,
        );
        let id = state.begin(Channel::new(|_| Ok(())), false);
        let shared = Arc::new(Mutex::new(state));
        assert!(deliver_event(&shared, 0, event(old_id, "say")));
        assert!(deliver_event(&shared, 0, event(old_id, "error")));
        let state = shared.lock().unwrap();
        assert_eq!(state.active.as_ref().unwrap().id, id);
        assert_eq!(state.generation, 0);
    }

    #[test]
    fn text_and_listening_share_ids_and_live_text_keeps_its_owner() {
        let mut shared = Shared::default();
        assert!(shared.live_text("before listen".into()).is_err());
        let text_id = shared.begin(Channel::new(|_| Ok(())), false);
        assert!(shared.live_text("ordinary send".into()).is_err());
        shared.event_channel(&event(text_id, "done"));
        let listen_id = shared.begin(Channel::new(|_| Ok(())), true);
        assert_eq!(listen_id, text_id + 1);
        let text = "  原样发送，不拆字。\n";
        assert_eq!(
            shared.live_text(text.into()).unwrap(),
            serde_json::json!({ "op": "live_text", "id": listen_id, "text": text })
        );
        assert_eq!(shared.next_id, listen_id);
    }

    #[test]
    fn listener_must_end_before_another_channel_can_start_even_after_stop() {
        let mut shared = Shared::default();
        assert_eq!(shared.stop(), None);
        let id = shared.begin(Channel::new(|_| Ok(())), true);
        assert!(shared.can_start(false).is_err());
        assert!(shared.can_start(true).is_err());
        assert_eq!(
            shared.stop(),
            Some(serde_json::json!({ "op": "stop", "id": id }))
        );
        assert_eq!(shared.stop(), None);
        assert!(shared.live_text("too late".into()).is_err());
        assert!(shared.can_start(false).is_err());
        assert!(shared.can_start(true).is_err());
        shared.event_channel(&event(id, "turn_stopped"));
        assert!(shared.can_start(true).is_err());
        assert!(shared.active.as_ref().unwrap().stopping);
        shared.event_channel(&event(id, "stopped"));
        assert!(shared.can_start(true).is_ok());
        assert_eq!(shared.begin(Channel::new(|_| Ok(())), true), id + 1);
    }

    #[test]
    fn each_voice_turn_clears_only_its_contacts_and_retains_global_token_watermark() {
        for kind in ["turn_done", "turn_stopped", "turn_error"] {
            let mut shared = Shared::default();
            let id = shared.begin(Channel::new(|_| Ok(())), true);
            let mut contact = animation(id, 7);
            contact.wait_release = true;
            contact.drag = Some(DragTarget { x: 50, y: 60 });
            shared.event_channel(&contact);
            let (send, mut receive) = oneshot::channel();
            let (other, mut other_receive) = oneshot::channel();
            shared.release_acks.insert((id, 7), send);
            shared.release_acks.insert((id + 1, 8), other);
            assert!(shared.event_channel(&event(id, kind)).is_some());
            let active = shared.active.as_mut().unwrap();
            assert!(active.listening);
            assert!(!active.stopping);
            assert_eq!(active.pending_contact, None);
            assert!(!active.wait_release);
            assert_eq!(active.drag, None);
            assert_eq!(active.last_seen_contact, Some(7));
            assert!(matches!(
                receive.try_recv(),
                Err(oneshot::error::TryRecvError::Closed)
            ));
            assert!(matches!(
                other_receive.try_recv(),
                Err(oneshot::error::TryRecvError::Empty)
            ));
            active.observe(&contact);
            assert!(!active.consume_contact(id, 7));
            active.observe(&animation(id, 8));
            assert!(active.consume_contact(id, 8));
            assert!(shared.live_text("next turn".into()).is_ok());
        }
    }

    #[test]
    fn speech_start_preserves_contact_and_receipt_until_native_turn_ends() {
        let mut shared = Shared::default();
        let id = shared.begin(Channel::new(|_| Ok(())), true);
        shared.event_channel(&animation(id, 1));
        let (send, mut receive) = oneshot::channel();
        shared.release_acks.insert((id, 1), send);
        shared.event_channel(&event(id, "speech_start"));
        assert!(shared.active.as_mut().unwrap().consume_contact(id, 1));
        assert!(!shared.active.as_mut().unwrap().consume_contact(id, 1));
        assert!(matches!(
            receive.try_recv(),
            Err(oneshot::error::TryRecvError::Empty)
        ));
        shared.event_channel(&event(id, "turn_stopped"));
        assert!(matches!(
            receive.try_recv(),
            Err(oneshot::error::TryRecvError::Closed)
        ));
    }

    #[test]
    fn voice_event_extensions_pass_through_without_closing_the_channel() {
        let mut shared = Shared::default();
        let id = shared.begin(Channel::new(|_| Ok(())), true);
        for kind in [
            "listening",
            "partial",
            "transcript",
            "speech_start",
            "live_state",
        ] {
            let payload = serde_json::json!({ "id": id, "kind": kind, "text": "words",
                "turn": 4, "state": "listening", "future": { "value": true } });
            let event: SessionEvent = serde_json::from_value(payload.clone()).unwrap();
            assert_eq!(serde_json::to_value(&event).unwrap(), payload);
            assert!(shared.event_channel(&event).is_some());
            assert!(shared.active.is_some());
        }
        for kind in ["done", "stopped", "error"] {
            shared.active = Some(active(id));
            shared.active.as_mut().unwrap().listening = true;
            assert!(shared.event_channel(&event(id, kind)).is_some());
            assert!(shared.active.is_none());
        }
    }

    #[test]
    fn failed_client_delivery_releases_listener_and_native_waiters() {
        let mut state = Shared::default();
        let id = state.begin(
            Channel::new(|_| Err(tauri::Error::Io(std::io::Error::other("closed")))),
            true,
        );
        let (send, mut receive) = oneshot::channel();
        state.release_acks.insert((id, 1), send);
        let shared = Arc::new(Mutex::new(state));
        assert!(!deliver_event(&shared, 0, event(id, "listening")));
        let state = shared.lock().unwrap();
        assert!(state.active.is_none());
        assert_eq!(state.generation, 1);
        assert!(state.release_acks.is_empty());
        assert!(matches!(
            receive.try_recv(),
            Err(oneshot::error::TryRecvError::Closed)
        ));
    }

    #[test]
    fn window_shutdown_invalidates_old_reader_and_allows_clean_restart() {
        let state = SessionState::default();
        let (send, mut receive) = oneshot::channel();
        let id = {
            let mut shared = state.shared.lock().unwrap();
            let id = shared.begin(Channel::new(|_| Ok(())), true);
            shared.release_acks.insert((id, 1), send);
            id
        };
        state.stop_all();
        assert!(matches!(
            receive.try_recv(),
            Err(oneshot::error::TryRecvError::Closed)
        ));
        assert!(!deliver_event(&state.shared, 0, event(id, "listening")));
        let mut shared = state.shared.lock().unwrap();
        assert!(shared.active.is_none());
        assert!(shared.runtime.is_none());
        assert!(shared.can_start(true).is_ok());
        assert_eq!(shared.begin(Channel::new(|_| Ok(())), true), id + 1);
    }

    #[tokio::test]
    async fn concurrent_listener_stops_wait_for_actual_terminal_not_turn_end() {
        let shared = Arc::new(Mutex::new(Shared::default()));
        let (id, first, second) = {
            let mut state = shared.lock().unwrap();
            let id = state.begin(Channel::new(|_| Ok(())), true);
            let (_, first) = state.listen_stop_waiter().unwrap();
            assert!(state.stop().is_some());
            let (_, second) = state.listen_stop_waiter().unwrap();
            assert!(state.stop().is_none());
            (id, first, second)
        };
        let first = wait_for_listen_stop(&shared, 0, id, first, std::time::Duration::from_secs(1));
        let second =
            wait_for_listen_stop(&shared, 0, id, second, std::time::Duration::from_secs(1));
        tokio::pin!(first, second);
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(1), &mut first)
                .await
                .is_err()
        );
        shared
            .lock()
            .unwrap()
            .event_channel(&event(id, "turn_stopped"));
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(1), &mut first)
                .await
                .is_err()
        );
        assert!(
            tokio::time::timeout(std::time::Duration::from_millis(1), &mut second)
                .await
                .is_err()
        );
        shared.lock().unwrap().event_channel(&event(id, "stopped"));
        tokio::join!(first, second);
        let state = shared.lock().unwrap();
        assert!(state.active.is_none());
        assert!(state.stop_acks.is_empty());
        assert!(state.can_start(true).is_ok());
    }

    #[tokio::test]
    async fn listener_stop_timeout_retires_its_generation_before_completing() {
        let shared = Arc::new(Mutex::new(Shared::default()));
        let (id, receive) = {
            let mut state = shared.lock().unwrap();
            let id = state.begin(Channel::new(|_| Ok(())), true);
            let (_, receive) = state.listen_stop_waiter().unwrap();
            state.stop();
            (id, receive)
        };
        wait_for_listen_stop(&shared, 0, id, receive, std::time::Duration::ZERO).await;
        let state = shared.lock().unwrap();
        assert_eq!(state.generation, 1);
        assert!(state.active.is_none());
        assert!(state.stop_acks.is_empty());
        assert!(state.runtime.is_none());
    }

    #[tokio::test]
    async fn stale_stop_timeout_cannot_retire_a_new_id_or_generation() {
        for new_generation in [false, true] {
            let shared = Arc::new(Mutex::new(Shared::default()));
            let (_send, receive) = oneshot::channel();
            let id = {
                let mut state = shared.lock().unwrap();
                let id = state.begin(Channel::new(|_| Ok(())), true);
                if new_generation {
                    state.generation = 1;
                } else {
                    state.begin(Channel::new(|_| Ok(())), true);
                }
                id
            };
            wait_for_listen_stop(&shared, 0, id, receive, std::time::Duration::ZERO).await;
            let state = shared.lock().unwrap();
            assert!(state.active.is_some());
            assert_eq!(state.generation, u64::from(new_generation));
        }
    }

    #[test]
    fn text_stop_remains_immediate_and_shutdown_closes_listener_stop_waiters() {
        let state = SessionState::default();
        let mut receive = {
            let mut shared = state.shared.lock().unwrap();
            shared.begin(Channel::new(|_| Ok(())), false);
            assert!(shared.listen_stop_waiter().is_none());
            assert!(shared.stop().is_some());
            assert!(shared.can_start(false).is_ok());
            shared.begin(Channel::new(|_| Ok(())), true);
            shared.listen_stop_waiter().unwrap().1
        };
        state.stop_all();
        assert!(matches!(
            receive.try_recv(),
            Err(oneshot::error::TryRecvError::Closed)
        ));
        assert!(state.shared.lock().unwrap().stop_acks.is_empty());
    }
}
