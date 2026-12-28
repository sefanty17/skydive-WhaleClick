use crate::watch_native::NativeWatch;
use serde::Serialize;
use std::{
    sync::{
        mpsc::{self, Receiver, SyncSender},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};
use tauri::State;
use tokio::sync::{oneshot, watch};

const IDLE_LIMIT: Duration = Duration::from_secs(30);
const NATIVE_LIMIT: Duration = Duration::from_secs(10);
const STOPPED: &str = "这次观察已结束";
const CHANGED: &str = "观察内容已变化";
const BUSY: &str = "正在读取当前窗口，请稍后再试";

#[derive(Clone, PartialEq, Eq, Debug)]
pub struct Snapshot {
    pub text: String,
    pub anchor: u64,
    pub selected: bool,
}

#[derive(Clone, Serialize)]
pub struct WatchPoll {
    revision: u32,
    text: String,
    selected: bool,
}

#[derive(Default)]
struct Frame {
    revision: u32,
    snapshot: Option<Snapshot>,
}

impl Frame {
    fn observe(&mut self, snapshot: Option<Snapshot>) {
        if self.revision == 0 || self.snapshot != snapshot {
            self.revision += 1;
            self.snapshot = snapshot;
        }
    }

    fn publish(&self) -> WatchPoll {
        WatchPoll {
            revision: self.revision,
            text: self
                .snapshot
                .as_ref()
                .map_or_else(String::new, |s| s.text.clone()),
            selected: self.snapshot.as_ref().is_some_and(|s| s.selected),
        }
    }
}

struct Lease {
    expires: Mutex<Instant>,
    stopped: watch::Sender<Option<String>>,
    frame: Mutex<Frame>,
}

impl Lease {
    fn new() -> Self {
        Self {
            expires: Mutex::new(Instant::now() + IDLE_LIMIT),
            stopped: watch::channel(None).0,
            frame: Mutex::new(Frame::default()),
        }
    }

    fn remaining(&self) -> Duration {
        self.expires
            .lock()
            .expect("watch lease")
            .saturating_duration_since(Instant::now())
    }

    fn live(&self) -> bool {
        !self.remaining().is_zero() && self.stopped.borrow().is_none()
    }

    fn touch(&self) -> Result<(), String> {
        let mut expires = self.expires.lock().expect("watch lease");
        if self.stopped.borrow().is_some() || Instant::now() >= *expires {
            return Err(STOPPED.into());
        }
        *expires = Instant::now() + IDLE_LIMIT;
        Ok(())
    }

    fn stop(&self, reason: &str) {
        self.stopped.send_modify(|value| {
            if value.is_none() {
                *value = Some(reason.to_owned());
            }
        });
        *self.frame.lock().expect("watch frame") = Frame::default();
    }

    fn error(&self) -> String {
        self.stopped
            .borrow()
            .clone()
            .unwrap_or_else(|| STOPPED.into())
    }

    fn require_live(&self) -> Result<(), String> {
        if self.live() {
            Ok(())
        } else {
            Err(self.error())
        }
    }

    async fn cancelled(&self) {
        let mut stopped = self.stopped.subscribe();
        let _ = stopped.wait_for(Option::is_some).await;
    }
}

// NativeWatch and all provider objects are created, used and dropped here on
// one dedicated thread. Jobs capture only Rust values, never a COM interface.
type Job = Box<dyn FnOnce(&mut NativeWatch, &Lease) + Send>;
enum Message {
    Job(Job),
    Stop,
}

#[derive(Clone)]
struct Handle {
    id: u32,
    lease: Arc<Lease>,
    worker: SyncSender<Message>,
}

impl Handle {
    fn stop(&self, reason: &str) {
        self.lease.stop(reason);
        let _ = self.worker.try_send(Message::Stop);
    }

    async fn wait<T>(&self, answer: oneshot::Receiver<Result<T, String>>) -> Result<T, String> {
        tokio::select! {
            biased;
            result = tokio::time::timeout(NATIVE_LIMIT, answer) => match result {
                Ok(Ok(result)) => result,
                Ok(Err(_)) => {
                    self.stop("文字观察已断开");
                    Err(self.lease.error())
                }
                Err(_) => {
                    self.stop("读取当前窗口超时，观察已结束");
                    Err(self.lease.error())
                }
            },
            _ = self.lease.cancelled() => Err(self.lease.error()),
        }
    }

    async fn run<T: Send + 'static>(
        &self,
        job: impl FnOnce(&mut NativeWatch, &Lease, &dyn Fn() -> bool) -> Result<T, String>
            + Send
            + 'static,
    ) -> Result<T, String> {
        self.lease.require_live()?;
        let (reply, answer) = oneshot::channel();
        self.worker
            .try_send(Message::Job(Box::new(move |native, lease| {
                if lease.live() && !reply.is_closed() {
                    let result = job(native, lease, &|| lease.live() && !reply.is_closed());
                    let _ = reply.send(result);
                }
            })))
            .map_err(|error| match error {
                mpsc::TrySendError::Full(_) => BUSY.to_owned(),
                mpsc::TrySendError::Disconnected(_) => self.lease.error(),
            })?;
        let result = self.wait(answer).await?;
        self.lease.require_live()?;
        Ok(result)
    }
}

fn worker(lease: Arc<Lease>, jobs: Receiver<Message>, ready: oneshot::Sender<Result<(), String>>) {
    if !lease.live() || ready.is_closed() {
        lease.stop(STOPPED);
        return;
    }
    let mut native = match NativeWatch::bind() {
        Ok(native) => native,
        Err(error) => {
            lease.stop(&error);
            let _ = ready.send(Err(error));
            return;
        }
    };
    if ready.send(lease.require_live()).is_err() {
        lease.stop(STOPPED);
        return;
    }
    while lease.live() {
        match jobs.recv_timeout(lease.remaining()) {
            Ok(Message::Job(job)) if lease.live() => job(&mut native, &lease),
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
            _ => break,
        }
    }
    lease.stop(STOPPED);
}

fn refresh(
    native: &mut NativeWatch,
    lease: &Lease,
    allowed: &dyn Fn() -> bool,
) -> Result<(), String> {
    if !allowed() {
        return Err(lease.error());
    }
    let snapshot = native.read().map_err(|error| {
        lease.stop(&error);
        error
    })?;
    let mut frame = lease.frame.lock().expect("watch frame");
    if !allowed() {
        return Err(lease.error());
    }
    frame.observe(snapshot);
    Ok(())
}

#[derive(Default)]
struct Slot {
    next: u32,
    active: Option<Handle>,
}

#[derive(Default)]
pub struct WatchState(Mutex<Slot>);

impl WatchState {
    fn session(&self, id: u32) -> Result<Handle, String> {
        let slot = self.0.lock().map_err(|_| STOPPED.to_owned())?;
        let active = slot
            .active
            .as_ref()
            .filter(|session| session.id == id)
            .ok_or(STOPPED)?;
        active.lease.require_live()?;
        Ok(active.clone())
    }

    fn stop(&self, id: u32) {
        if let Ok(mut slot) = self.0.lock() {
            if slot.active.as_ref().is_some_and(|session| session.id == id) {
                if let Some(session) = slot.active.take() {
                    session.stop(STOPPED);
                }
            }
        }
    }

    pub fn stop_all(&self) {
        if let Ok(mut slot) = self.0.lock() {
            if let Some(session) = slot.active.take() {
                session.stop(STOPPED);
            }
        }
    }
}

impl Drop for WatchState {
    fn drop(&mut self) {
        self.stop_all();
    }
}

#[tauri::command]
pub async fn watch_start(state: State<'_, WatchState>) -> Result<u32, String> {
    if cfg!(any(feature = "smoke-test", feature = "chain-check")) {
        return Err("测试期间不读取真实窗口".into());
    }
    let (handle, ready) = {
        let mut slot = state.0.lock().map_err(|_| STOPPED.to_owned())?;
        if let Some(previous) = slot.active.take() {
            previous.stop(STOPPED);
        }
        slot.next = slot.next.checked_add(1).ok_or("观察会话编号已耗尽")?;
        let lease = Arc::new(Lease::new());
        let (sender, jobs) = mpsc::sync_channel(8);
        let handle = Handle {
            id: slot.next,
            lease,
            worker: sender,
        };
        let (reply, ready) = oneshot::channel();
        let worker_lease = handle.lease.clone();
        thread::Builder::new()
            .name("perch-watch".into())
            .spawn(move || worker(worker_lease, jobs, reply))
            .map_err(|_| "无法启动文字观察")?;
        slot.active = Some(handle.clone());
        (handle, ready)
    };
    handle.wait(ready).await?;
    handle.lease.require_live()?;
    Ok(handle.id)
}

#[tauri::command]
pub async fn watch_poll(session: u32, state: State<'_, WatchState>) -> Result<WatchPoll, String> {
    if cfg!(any(feature = "smoke-test", feature = "chain-check")) {
        return Err("测试期间不读取真实窗口".into());
    }
    let handle = state.session(session)?;
    handle.lease.touch()?;
    let poll = handle
        .run(|native, lease, allowed| {
            refresh(native, lease, allowed)?;
            let frame = lease.frame.lock().expect("watch frame");
            if !allowed() {
                return Err(lease.error());
            }
            Ok(frame.publish())
        })
        .await?;
    {
        let frame = handle.lease.frame.lock().expect("watch frame");
        handle.lease.require_live()?;
        if frame.revision != poll.revision {
            return Err(CHANGED.into());
        }
    }
    Ok(poll)
}

#[tauri::command]
pub fn watch_stop(session: u32, state: State<'_, WatchState>) -> Result<(), String> {
    state.stop(session);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn snapshot(text: &str, anchor: u64, selected: bool) -> Option<Snapshot> {
        Some(Snapshot {
            text: text.into(),
            anchor,
            selected,
        })
    }

    #[test]
    fn frame_deduplicates_and_versions_source_changes() {
        let mut frame = Frame::default();
        frame.observe(None);
        let initial = frame.revision;
        frame.observe(None);
        assert_eq!(frame.revision, initial);
        assert_eq!(frame.publish().text, "");
        frame.observe(snapshot("重点在这里", 1, false));
        let revision = frame.revision;
        let poll = frame.publish();
        assert_eq!(poll.revision, revision);
        assert_eq!(poll.text, "重点在这里");
        assert!(!poll.selected);
        frame.observe(snapshot("重点在这里", 1, false));
        assert_eq!(frame.revision, revision);
        frame.observe(snapshot("重点在这里", 2, false));
        assert_ne!(frame.revision, revision);
        let revision = frame.revision;
        frame.observe(snapshot("重点在这里", 2, true));
        assert_ne!(frame.revision, revision);
        assert!(frame.publish().selected);
    }

    #[test]
    fn stop_and_idle_expiry_revoke_authority() {
        let lease = Lease::new();
        assert!(lease.live());
        lease.stop("用户停止");
        assert!(!lease.live());
        assert!(lease.touch().is_err());
        let lease = Lease::new();
        *lease.expires.lock().unwrap() = Instant::now();
        assert!(!lease.live());
        assert!(lease.touch().is_err());
    }

    #[test]
    fn old_stop_does_not_revoke_new_session() {
        let state = WatchState::default();
        let (sender, _jobs) = mpsc::sync_channel(1);
        let lease = Arc::new(Lease::new());
        state.0.lock().unwrap().active = Some(Handle {
            id: 2,
            lease: lease.clone(),
            worker: sender,
        });
        state.stop(1);
        assert!(lease.live());
        assert!(state.session(2).is_ok());
        state.stop(2);
        assert!(!lease.live());
        assert!(state.session(2).is_err());
    }
}
