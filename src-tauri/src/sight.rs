//! Latest-screen observation. The worker owns capture and all COM objects.
//! Only bounded JPEG data, physical bounds and version metadata cross threads.
use serde::Serialize;
use std::{
    hash::{DefaultHasher, Hash, Hasher},
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
use tauri::State;

mod anchors;

const POLL_LEASE: Duration = Duration::from_secs(5);
const FRAME_FRESHNESS: Duration = Duration::from_millis(1800);
const FOCUS_SEED_TTL: Duration = Duration::from_secs(2);
const FOCUS_PREP_LIMIT: Duration = Duration::from_millis(800);
const MAX_NO_FRAME: Duration = Duration::from_secs(5);
const OUTPUT_EDGE: u32 = 1440;
const REASON_EXCLUSION: &str = "小栖的窗口未能从屏幕采集中排除，请稍后重试。";
const REASON_PROTECTED: &str = "当前屏幕含有需要保护的内容。";
const REASON_CAPTURE: &str = "暂时无法采集当前屏幕。";
const REASON_TARGET: &str = "暂时无法确认当前窗口。";
const REASON_UIA_TIMEOUT: &str = "当前窗口的敏感内容检查超时，请稍后重试。";
const REASON_UIA_CHECK: &str = "暂时无法确认当前窗口没有敏感内容。";

fn source_issue_keeps_capture(issue: &str) -> bool {
    issue == REASON_UIA_TIMEOUT || issue == REASON_UIA_CHECK
}

fn safe_wgc_code(value: &str) -> String {
    let (stage, detail) = value
        .split_once(':')
        .or_else(|| value.split_once('('))
        .unwrap_or((value, ""));
    let stage = stage.trim();
    if !stage.starts_with("WGC_")
        || stage.len() > 80
        || !stage
            .bytes()
            .all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == b'_')
    {
        return "WGC_ERROR_UNCLASSIFIED".into();
    }
    let hex = detail.trim_end_matches(')').trim();
    if let Some(hex) = hex.strip_prefix("0x").or_else(|| hex.strip_prefix("0X")) {
        if let Ok(hr) = u32::from_str_radix(hex, 16) {
            return format!("{stage}:0x{hr:08X}");
        }
    }
    stage.to_owned()
}

// The explicitly ignored local test records only fixed stage/error codes and
// pixel dimensions. No image bytes, titles, paths, process IDs, or text ever
// enter this diagnostic record. Normal builds do not collect the record.
#[cfg(all(test, windows, not(feature = "smoke-test")))]
mod local_diagnostic {
    use std::{collections::BTreeSet, sync::Mutex};

    #[derive(Default)]
    pub(super) struct Record {
        pub codes: BTreeSet<String>,
        pub raw_size: Option<(u32, u32)>,
    }

    static RECORD: Mutex<Option<Record>> = Mutex::new(None);

    pub(super) fn start() {
        *RECORD.lock().expect("local diagnostic") = Some(Record::default());
    }

    pub(super) fn finish() -> Record {
        RECORD
            .lock()
            .expect("local diagnostic")
            .take()
            .unwrap_or_default()
    }

    pub(super) fn code(value: &str) {
        if let Ok(mut record) = RECORD.lock() {
            if let Some(record) = &mut *record {
                record.codes.insert(value.to_owned());
            }
        }
    }

    pub(super) fn raw_size(width: u32, height: u32) {
        if let Ok(mut record) = RECORD.lock() {
            if let Some(record) = &mut *record {
                record.raw_size = Some((width, height));
            }
        }
    }

    pub(super) fn capture_error(value: &str) {
        code(&super::safe_wgc_code(value));
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Bounds {
    left: i32,
    top: i32,
    width: i32,
    height: i32,
}

impl Bounds {
    fn tuple(self) -> (i32, i32, i32, i32) {
        (self.left, self.top, self.width, self.height)
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Foreground {
    hwnd: isize,
    pid: u32,
    created: u64,
    title_hash: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Source {
    monitor: isize,
    bounds: Bounds,
    foreground: Foreground,
}

#[derive(Clone)]
struct Latest {
    hash: u64,
    width: u32,
    height: u32,
    jpeg: Arc<[u8]>,
    validated: Instant,
}

struct FocusSeed {
    source: Option<Source>,
    expires: Instant,
}

#[derive(Debug, PartialEq, Eq)]
enum NoFrame {
    WaitingForFirst,
    Quiet,
    Reopen,
}

struct FrameClock {
    opened: Instant,
    received: Option<Instant>,
}

impl FrameClock {
    fn new(now: Instant) -> Self {
        Self {
            opened: now,
            received: None,
        }
    }

    fn received(&mut self, now: Instant) {
        self.received = Some(now);
    }

    fn no_frame(&self, now: Instant) -> NoFrame {
        if now.saturating_duration_since(self.received.unwrap_or(self.opened)) >= MAX_NO_FRAME {
            NoFrame::Reopen
        } else if self.received.is_some() {
            NoFrame::Quiet
        } else {
            NoFrame::WaitingForFirst
        }
    }
}

#[derive(Default)]
struct Shared {
    running: bool,
    paused: bool,
    generation: u64,
    lease: Option<Instant>,
    epoch: u32,
    revision: u32,
    reported: Option<(u32, u32)>,
    source: Option<Source>,
    latest: Option<Latest>,
    focus_seed: Option<FocusSeed>,
    focus_ticket: u64,
    issue: Option<&'static str>,
    capture_code: Option<String>,
}

fn next_version(value: u32) -> u32 {
    value.wrapping_add(1).max(1)
}

impl Shared {
    fn live(&self, now: Instant) -> bool {
        self.lease.is_some_and(|expires| now < expires)
    }

    fn revoke(&mut self) {
        self.generation = self.generation.wrapping_add(1);
        self.lease = None;
        self.focus_seed = None;
        self.focus_ticket = self.focus_ticket.wrapping_add(1);
        self.issue = None;
        self.capture_code = None;
        self.set_source(None);
    }

    fn set_source(&mut self, source: Option<Source>) {
        if self.source == source {
            return;
        }
        self.epoch = next_version(self.epoch);
        self.revision = 0;
        self.source = source;
        self.latest = None;
        self.reported = None;
        self.issue = None;
        self.capture_code = None;
    }

    fn can_prepare_focus(&self, now: Instant) -> bool {
        !self.paused && self.lease.is_none_or(|expires| now < expires)
    }

    fn seed_focus(&mut self, source: Option<Source>, issue: Option<&'static str>, now: Instant) {
        if self.source != source {
            self.set_source(None);
        }
        self.issue = issue;
        self.capture_code = None;
        self.focus_seed = Some(FocusSeed {
            source,
            expires: now + FOCUS_SEED_TTL,
        });
    }

    fn take_focus_seed(&mut self, now: Instant) -> Option<FocusSeed> {
        self.focus_seed.take().filter(|seed| now < seed.expires)
    }

    fn invalidate_capture(&mut self, issue: &'static str) {
        if self.latest.is_some() {
            self.epoch = next_version(self.epoch);
            self.revision = 0;
            self.latest = None;
            self.reported = None;
        }
        self.issue = Some(issue);
        self.capture_code = None;
    }

    // Revoking pixels must not by itself mean a different foreground. Keep
    // only the binding if the worker independently rechecked that identity.
    fn lose_frame(&mut self, verified: Option<&Source>, issue: &'static str) {
        if issue != REASON_PROTECTED && verified.is_some() && self.source.as_ref() == verified {
            self.invalidate_capture(issue);
        } else {
            self.set_source(None);
            self.issue = Some(issue);
        }
    }

    fn accept(&mut self, latest: Latest) {
        self.issue = None;
        self.capture_code = None;
        if self
            .latest
            .as_ref()
            .is_some_and(|old| old.hash == latest.hash)
        {
            if let Some(old) = &mut self.latest {
                old.validated = latest.validated;
            }
            return;
        }
        self.revision = next_version(self.revision);
        self.latest = Some(latest);
    }

    fn ready(&self, now: Instant) -> bool {
        self.live(now)
            && self.source.is_some()
            && self
                .latest
                .as_ref()
                .is_some_and(|f| now.saturating_duration_since(f.validated) < FRAME_FRESHNESS)
    }

    fn poll(&mut self, now: Instant) -> SightPoll {
        let ready = self.ready(now);
        let version = (self.epoch, self.revision);
        let changed = ready && self.reported != Some(version);
        self.reported = ready.then_some(version);
        let dimensions = if ready {
            self.latest
                .as_ref()
                .map(|frame| (frame.width, frame.height))
                .unwrap_or_default()
        } else {
            (0, 0)
        };
        SightPoll {
            epoch: self.epoch,
            revision: self.revision,
            ready,
            changed,
            width: dimensions.0,
            height: dimensions.1,
            reason: if ready { None } else { self.issue },
            capture_code: (!ready).then(|| self.capture_code.clone()).flatten(),
        }
    }
}

#[derive(Default, Serialize)]
pub struct SightPoll {
    epoch: u32,
    revision: u32,
    ready: bool,
    changed: bool,
    width: u32,
    height: u32,
    reason: Option<&'static str>,
    #[serde(skip)]
    capture_code: Option<String>,
}

impl SightPoll {
    #[cfg(feature = "chain-check")]
    pub(crate) fn epoch(&self) -> u32 {
        self.epoch
    }
    /// Explicit local diagnostic window status. The label contains only a
    /// fixed code and, when ready, the already-published scaled dimensions.
    pub(crate) fn status_label(&self) -> String {
        if self.ready {
            format!("READY {}x{}", self.width, self.height)
        } else if let Some(code) = &self.capture_code {
            code.clone()
        } else {
            match self.reason {
                Some(REASON_EXCLUSION) => "EXCLUDED",
                Some(REASON_PROTECTED) => "PROTECTED",
                Some(REASON_TARGET) => "WINDOW",
                Some(REASON_UIA_TIMEOUT) => "UIA_TIMEOUT",
                Some(REASON_UIA_CHECK) => "UIA_CHECK",
                _ => "WAIT_CAPTURE",
            }
            .to_owned()
        }
    }
}

#[derive(Default)]
pub struct SightState {
    shared: Arc<Mutex<Shared>>,
}

impl SightState {
    pub fn stop_all(&self) {
        if let Ok(mut shared) = self.shared.lock() {
            shared.revoke();
            shared.paused = true;
        }
    }

    #[cfg(all(windows, not(feature = "smoke-test")))]
    fn renew(&self) -> Result<SightPoll, String> {
        let now = Instant::now();
        let mut shared = self
            .shared
            .lock()
            .map_err(|_| "观察状态暂不可用".to_string())?;
        if shared.lease.is_some() && !shared.live(now) {
            shared.revoke();
        }
        shared.paused = false;
        shared.lease = Some(now + POLL_LEASE);
        if !shared.running {
            let generation = shared.generation;
            let data = self.shared.clone();
            shared.running = true;
            if std::thread::Builder::new()
                .name("perch-sight".into())
                .spawn(move || native::run(data, generation))
                .is_err()
            {
                shared.running = false;
                shared.revoke();
                return Err("无法启动观察".into());
            }
        }
        Ok(shared.poll(now))
    }

    /// Called on a blocking thread immediately before making the chat focusable.
    /// Keep only a short-lived, locally validated identity until the worker can
    /// bind the new foreground. Never inspect foreground while explicitly paused.
    pub fn prepare_chat_focus(&self) {
        #[cfg(all(windows, not(feature = "smoke-test")))]
        {
            let started = Instant::now();
            let (generation, ticket, previous) = {
                let Ok(mut shared) = self.shared.lock() else {
                    return;
                };
                if !shared.can_prepare_focus(started) {
                    return;
                }
                shared.focus_ticket = shared.focus_ticket.wrapping_add(1);
                (
                    shared.generation,
                    shared.focus_ticket,
                    shared.source.clone(),
                )
            };
            let result = native::prepare_focus_source(previous.as_ref());
            let Ok(mut shared) = self.shared.lock() else {
                return;
            };
            let now = Instant::now();
            if generation != shared.generation
                || ticket != shared.focus_ticket
                || !shared.can_prepare_focus(now)
            {
                return;
            }
            if now.saturating_duration_since(started) >= FOCUS_PREP_LIMIT {
                shared.seed_focus(None, Some(REASON_TARGET), now);
                return;
            }
            match result {
                Ok(Some(source)) => {
                    shared.seed_focus(Some(source), None, now)
                }
                Ok(None) => {
                    // The pet already owns focus; the worker will acknowledge
                    // the still-valid previous source on its next pass.
                }
                Err(issue) => {
                    shared.seed_focus(None, Some(issue), now)
                }
            }
        }
    }

    /// The host timed out waiting for the optional pre-focus bind. A delayed
    /// COM result may not restore the now-unverified old foreground.
    pub fn reject_chat_focus_seed(&self) {
        #[cfg(all(windows, not(feature = "smoke-test")))]
        if let Ok(mut shared) = self.shared.lock() {
            let now = Instant::now();
            if shared.can_prepare_focus(now) {
                shared.focus_ticket = shared.focus_ticket.wrapping_add(1);
                shared.seed_focus(None, Some(REASON_TARGET), now);
            }
        }
    }

    pub fn failure_reason(&self) -> Option<&'static str> {
        let shared = self.shared.lock().ok()?;
        if shared.paused {
            Some("屏幕观察已暂停。")
        } else if shared.ready(Instant::now()) {
            None
        } else {
            shared
                .issue
                .or_else(|| shared.lease.is_some().then_some(REASON_CAPTURE))
        }
    }

    #[cfg(all(windows, not(feature = "smoke-test")))]
    fn snapshot(&self, epoch: u32) -> Option<(Source, u32, Latest)> {
        let result = {
            let shared = match self.shared.lock() {
                Ok(shared) => shared,
                Err(_) => {
                    return None;
                }
            };
            if epoch == 0 || shared.epoch != epoch || !shared.ready(Instant::now()) {
                return None;
            }
            (
                shared.source.clone()?,
                shared.revision,
                shared.latest.clone()?,
            )
        };
        if !native::still_current(&result.0) {
            if let Ok(mut shared) = self.shared.lock() {
                if shared.epoch == epoch && shared.source.as_ref() == Some(&result.0) {
                    shared.set_source(None);
                    shared.issue = Some(REASON_TARGET);
                }
            }
            return None;
        }
        Some(result)
    }

    #[cfg(not(all(windows, not(feature = "smoke-test"))))]
    fn snapshot(&self, _epoch: u32) -> Option<(Source, u32, Latest)> {
        None
    }

    fn still_version(&self, epoch: u32, revision: u32) -> bool {
        self.shared.lock().is_ok_and(|shared| {
            shared.epoch == epoch && shared.revision == revision && shared.ready(Instant::now())
        })
    }

    fn same_source(shared: &Shared, epoch: u32, source: &Source, now: Instant) -> bool {
        shared.epoch == epoch && shared.source.as_ref() == Some(source) && shared.ready(now)
    }

    pub fn bounds(&self, epoch: u32) -> Option<(i32, i32, i32, i32)> {
        let (source, _, _) = self.snapshot(epoch)?;
        let shared = self.shared.lock().ok()?;
        Self::same_source(&shared, epoch, &source, Instant::now()).then_some(source.bounds.tuple())
    }

    pub fn target_hwnd(&self, epoch: u32) -> Option<isize> {
        let (source, _, _) = self.snapshot(epoch)?;
        let shared = self.shared.lock().ok()?;
        Self::same_source(&shared, epoch, &source, Instant::now()).then_some(source.foreground.hwnd)
    }

    /// Visible local silk support points for the exact still-current cached
    /// frame. JPEG decode and pixel analysis run without holding the state
    /// lock; source, native monitor guards and the exact revision are checked
    /// again before returning any point.
    pub(crate) fn silk_anchors(&self, epoch: u32, revision: u32) -> Vec<[i32; 2]> {
        let (source, version, frame) = match self.snapshot(epoch) {
            Some((source, version, frame)) if version == revision => (source, version, frame),
            _ => return Vec::new(),
        };
        let points = anchors::detect(&frame.jpeg, source.bounds);
        if points.is_empty() || !self.still_version(epoch, version) {
            return Vec::new();
        }
        #[cfg(all(windows, not(feature = "smoke-test")))]
        if !native::still_current(&source) || !native::monitor_allowed(source.bounds) {
            return Vec::new();
        }
        let now = Instant::now();
        let current = self.shared.lock().is_ok_and(|shared| {
            Self::same_source(&shared, epoch, &source, now) && shared.revision == version
        });
        if !current || !self.still_version(epoch, version) {
            return Vec::new();
        }
        points
    }

    pub fn current_revision(&self, epoch: u32) -> Option<u32> {
        let (_, version, _) = self.snapshot(epoch)?;
        self.still_version(epoch, version).then_some(version)
    }
}

impl Drop for SightState {
    fn drop(&mut self) {
        self.stop_all();
    }
}

/// The host reports the actual result of SetWindowDisplayAffinity on the main
/// pet window. On Windows, GetWindowDisplayAffinity may fail for non-layered
/// windows even though Set succeeded.
pub fn register_pet_window(hwnd: isize, excluded: bool) {
    #[cfg(all(windows, not(feature = "smoke-test")))]
    native::register_pet_window(hwnd, excluded);
    #[cfg(not(all(windows, not(feature = "smoke-test"))))]
    let _ = (hwnd, excluded);
}

pub fn sight_poll(state: State<'_, SightState>) -> Result<SightPoll, String> {
    #[cfg(feature = "smoke-test")]
    return Ok(SightPoll::default());
    #[cfg(all(windows, not(feature = "smoke-test")))]
    return state.renew();
    #[cfg(all(not(windows), not(feature = "smoke-test")))]
    return Ok(SightPoll::default());
}

pub fn sight_stop(state: State<'_, SightState>) {
    state.stop_all();
}

fn frame_hash(frame: &crate::capture::Frame) -> u64 {
    let mut hasher = DefaultHasher::new();
    frame.width.hash(&mut hasher);
    frame.height.hash(&mut hasher);
    frame.bgra.hash(&mut hasher);
    hasher.finish()
}

fn frame_jpeg(frame: crate::capture::Frame, hash: u64, now: Instant) -> Option<Latest> {
    use image::{codecs::jpeg::JpegEncoder, imageops::FilterType, ExtendedColorType, RgbImage};
    let pixels = usize::try_from(u64::from(frame.width) * u64::from(frame.height)).ok()?;
    if pixels == 0
        || frame.bgra.len() != pixels.checked_mul(4)?
        || frame.width.max(frame.height) > 8192
    {
        return None;
    }
    let mut rgb = vec![0u8; pixels.checked_mul(3)?];
    for (source, target) in frame.bgra.chunks_exact(4).zip(rgb.chunks_exact_mut(3)) {
        target.copy_from_slice(&[source[2], source[1], source[0]]);
    }
    let mut image = RgbImage::from_raw(frame.width, frame.height, rgb)?;
    let long = frame.width.max(frame.height);
    if long > OUTPUT_EDGE {
        let width = ((frame.width * OUTPUT_EDGE + long / 2) / long).max(1);
        let height = ((frame.height * OUTPUT_EDGE + long / 2) / long).max(1);
        image = image::imageops::resize(&image, width, height, FilterType::Triangle);
    }
    let (width, height) = image.dimensions();
    let mut encoded = Vec::new();
    JpegEncoder::new_with_quality(&mut encoded, 82)
        .encode(image.as_raw(), width, height, ExtendedColorType::Rgb8)
        .ok()?;
    Some(Latest {
        hash,
        width,
        height,
        jpeg: encoded.into(),
        validated: now,
    })
}

#[cfg(all(windows, not(feature = "smoke-test")))]
mod native {
    use super::*;
    use crate::capture::{stale_frame_error, FrameRead, WindowCapture};
    use std::{
        mem::size_of,
        sync::atomic::{AtomicIsize, Ordering},
        thread,
    };
    use windows::Win32::{
        System::Com::{
            CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
            COINIT_MULTITHREADED,
        },
        UI::Accessibility::{
            AutomationElementMode_None, CUIAutomation8, IUIAutomation2, IUIAutomationCacheRequest,
            TreeScope_Element, UIA_IsPasswordPropertyId,
        },
    };
    use windows_sys::Win32::{
        Foundation::{CloseHandle, FILETIME, HWND, LPARAM, POINT, RECT},
        Graphics::{
            Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED},
            Gdi::{
                GetMonitorInfoW, MonitorFromPoint, MonitorFromWindow, HMONITOR, MONITORINFO,
                MONITOR_DEFAULTTONULL,
            },
        },
        System::{
            StationsAndDesktops::{
                CloseDesktop, GetUserObjectInformationW, OpenInputDesktop, DESKTOP_READOBJECTS,
                UOI_NAME,
            },
            Threading::{
                GetProcessTimes, OpenProcess, QueryFullProcessImageNameW,
                PROCESS_QUERY_LIMITED_INFORMATION,
            },
        },
        UI::WindowsAndMessaging::{
            EnumWindows, GetAncestor, GetClassNameW, GetForegroundWindow, GetGUIThreadInfo,
            GetLayeredWindowAttributes, GetPhysicalCursorPos, GetWindowDisplayAffinity,
            GetWindowLongW, GetWindowRect, GetWindowTextW, GetWindowThreadProcessId, IsIconic,
            IsWindow, IsWindowVisible, SetWindowDisplayAffinity, WindowFromPoint, ES_PASSWORD,
            GA_ROOT, GUITHREADINFO, GWL_EXSTYLE, GWL_STYLE, LWA_ALPHA, WDA_EXCLUDEFROMCAPTURE,
            WS_EX_LAYERED,
        },
    };

    const INTERVAL: Duration = Duration::from_millis(300);

    fn diag(code: &str) {
        #[cfg(test)]
        super::local_diagnostic::code(code);
        #[cfg(not(test))]
        let _ = code;
    }

    fn diag_hr(stage: &str, error: &windows::core::Error) {
        #[cfg(test)]
        super::local_diagnostic::code(&format!("{stage} (0x{:08X})", error.code().0 as u32));
        #[cfg(not(test))]
        let _ = (stage, error);
    }

    fn diag_wgc_error(error: &str) {
        #[cfg(test)]
        super::local_diagnostic::capture_error(error);
        #[cfg(not(test))]
        let _ = error;
    }
    static PET_WINDOW: AtomicIsize = AtomicIsize::new(0);
    static EXCLUDED_PET: AtomicIsize = AtomicIsize::new(0);
    static EXCLUDED_AUX: Mutex<Vec<(isize, u32, String)>> = Mutex::new(Vec::new());

    pub(super) fn register_pet_window(hwnd: isize, excluded: bool) {
        EXCLUDED_PET.store(if excluded { hwnd } else { 0 }, Ordering::Release);
        PET_WINDOW.store(hwnd, Ordering::Release);
    }

    fn remember_aux_window(hwnd: HWND) -> bool {
        let Some((owner, thread)) = pid(hwnd) else {
            return false;
        };
        if owner != std::process::id() {
            return false;
        }
        let key = (hwnd as isize, thread, class(hwnd));
        let Ok(mut known) = EXCLUDED_AUX.lock() else {
            return false;
        };
        known.retain(|(window, _, _)| unsafe { IsWindow(*window as HWND) } != 0);
        if known.contains(&key) {
            return true;
        }
        known.retain(|(window, _, _)| *window != key.0);
        if known.len() >= 64 {
            known.remove(0);
        }
        known.push(key);
        false
    }

    fn fully_transparent(hwnd: HWND) -> bool {
        unsafe {
            if GetWindowLongW(hwnd, GWL_EXSTYLE) as u32 & WS_EX_LAYERED == 0 {
                return false;
            }
            let mut alpha = 255u8;
            let mut flags = 0u32;
            GetLayeredWindowAttributes(hwnd, std::ptr::null_mut(), &mut alpha, &mut flags) != 0
                && flags & LWA_ALPHA != 0
                && alpha == 0
        }
    }

    fn own_window_excluded_mode(hwnd: HWND, adjust_affinity: bool) -> bool {
        let mut affinity = 0u32;
        let read = unsafe { GetWindowDisplayAffinity(hwnd, &mut affinity) } != 0;
        if read && affinity == WDA_EXCLUDEFROMCAPTURE {
            if adjust_affinity && PET_WINDOW.load(Ordering::Acquire) != hwnd as isize {
                remember_aux_window(hwnd);
            }
            diag("WDA_OWN_OK");
            return true;
        }
        let hwnd_id = hwnd as isize;
        if hwnd_id == 0 {
            return false;
        }
        let is_main = PET_WINDOW.load(Ordering::Acquire) == hwnd_id;
        // Get is documented to require a layered window. The normal transparent
        // pet uses DWM composition and is not always WS_EX_LAYERED.
        if !read && is_main && EXCLUDED_PET.load(Ordering::Acquire) == hwnd_id {
            diag("WDA_OWN_CONFIRMED_SET");
            return true;
        }
        if !adjust_affinity {
            // The read-only QA preflight may rely on a recorded successful
            // exclusion for a still-matching auxiliary when Get is unsupported.
            // It must never apply or repair any window property itself.
            if read || is_main {
                return false;
            }
            let Some((owner, thread)) = pid(hwnd) else {
                return false;
            };
            if owner != std::process::id() {
                return false;
            }
            let key = (hwnd_id, thread, class(hwnd));
            return EXCLUDED_AUX.lock().is_ok_and(|known| known.contains(&key));
        }
        // WebView2/Tao can create additional visible top-level host windows.
        // Apply the same exclusion to every visible own-process window, not
        // just the initially registered main HWND. Never set another process's
        // affinity and do not trust an unverified auxiliary HWND across scans.
        if unsafe { SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE) } != 0 {
            let previously_confirmed = if is_main {
                EXCLUDED_PET.swap(hwnd_id, Ordering::AcqRel) == hwnd_id
            } else {
                remember_aux_window(hwnd)
            };
            diag(if is_main {
                "WDA_OWN_RESET_OK"
            } else {
                "WDA_AUX_SET_OK"
            });
            // The compositor may still have queued a frame from before this
            // newly applied exclusion. Refuse that cycle and reopen capture.
            return !read && previously_confirmed;
        }
        if is_main {
            EXCLUDED_PET.store(0, Ordering::Release);
        }
        diag(if is_main {
            "WDA_OWN_SET_FAILED"
        } else {
            "WDA_AUX_SET_FAILED"
        });
        false
    }

    struct ComApartment;
    impl ComApartment {
        fn initialize() -> Option<Self> {
            if let Err(error) = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED).ok() } {
                diag_hr("UIA_COM_INIT_FAILED", &error);
                return None;
            }
            diag("UIA_COM_INIT_OK");
            Some(Self)
        }
    }
    impl Drop for ComApartment {
        fn drop(&mut self) {
            unsafe { CoUninitialize() }
        }
    }

    fn default_input_desktop() -> bool {
        unsafe {
            let desktop = OpenInputDesktop(0, 0, DESKTOP_READOBJECTS);
            if desktop.is_null() {
                diag("INPUT_DESKTOP_OPEN_FAILED");
                return false;
            }
            let mut name = [0u16; 128];
            let mut length = 0;
            let ok = GetUserObjectInformationW(
                desktop,
                UOI_NAME,
                name.as_mut_ptr().cast(),
                (name.len() * size_of::<u16>()) as u32,
                &mut length,
            ) != 0;
            CloseDesktop(desktop);
            let end = name
                .iter()
                .position(|&unit| unit == 0)
                .unwrap_or(name.len());
            if !ok {
                diag("INPUT_DESKTOP_NAME_FAILED");
                return false;
            }
            let allowed = String::from_utf16_lossy(&name[..end]).eq_ignore_ascii_case("default");
            diag(if allowed {
                "INPUT_DESKTOP_OK"
            } else {
                "INPUT_DESKTOP_PROTECTED"
            });
            allowed
        }
    }

    fn pid(hwnd: HWND) -> Option<(u32, u32)> {
        let mut pid = 0;
        let thread = unsafe { GetWindowThreadProcessId(hwnd, &mut pid) };
        (thread != 0 && pid != 0).then_some((pid, thread))
    }

    fn process_info(pid: u32) -> Option<(u64, String)> {
        unsafe {
            let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if process.is_null() {
                return None;
            }
            let (mut created, mut exited, mut kernel, mut user) = (
                FILETIME::default(),
                FILETIME::default(),
                FILETIME::default(),
                FILETIME::default(),
            );
            let ok =
                GetProcessTimes(process, &mut created, &mut exited, &mut kernel, &mut user) != 0;
            let mut path = [0u16; 1024];
            let mut length = path.len() as u32;
            let named = QueryFullProcessImageNameW(process, 0, path.as_mut_ptr(), &mut length) != 0;
            CloseHandle(process);
            if !ok || !named {
                return None;
            }
            let created =
                (u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime);
            let path = String::from_utf16_lossy(&path[..length as usize]);
            Some((
                created,
                path.rsplit(['\\', '/']).next().unwrap_or("").to_lowercase(),
            ))
        }
    }

    fn title(hwnd: HWND) -> String {
        let mut buf = [0u16; 512];
        let len = unsafe { GetWindowTextW(hwnd, buf.as_mut_ptr(), buf.len() as i32) }.max(0);
        String::from_utf16_lossy(&buf[..len as usize])
    }

    fn class(hwnd: HWND) -> String {
        let mut buf = [0u16; 128];
        let len = unsafe { GetClassNameW(hwnd, buf.as_mut_ptr(), buf.len() as i32) }.max(0);
        String::from_utf16_lossy(&buf[..len as usize]).to_lowercase()
    }

    fn sensitive(name: &str, title: &str, class: &str) -> bool {
        let text = format!("{} {} {}", name, title.to_lowercase(), class);
        [
            "1password",
            "bitwarden",
            "keepass",
            "dashlane",
            "lastpass",
            "credentialuibroker",
            "logonui.exe",
            "lockapp.exe",
            "consent.exe",
            "password manager",
            "windows security",
            "sign in to windows",
            "incognito",
            "inprivate",
            "private browsing",
            "密码管理",
            "无痕",
            "隐私浏览",
            "windows 安全",
            "凭据",
            "credential dialog",
        ]
        .iter()
        .any(|term| text.contains(*term))
    }

    fn visible(hwnd: HWND) -> bool {
        unsafe {
            if IsWindow(hwnd) == 0 || IsWindowVisible(hwnd) == 0 || IsIconic(hwnd) != 0 {
                return false;
            }
            let mut cloaked = 0u32;
            let status = DwmGetWindowAttribute(
                hwnd,
                DWMWA_CLOAKED as u32,
                (&mut cloaked as *mut u32).cast(),
                size_of::<u32>() as u32,
            );
            status < 0 || cloaked == 0
        }
    }

    fn native_password_focus(thread: u32) -> bool {
        let mut gui: GUITHREADINFO = unsafe { std::mem::zeroed() };
        gui.cbSize = size_of::<GUITHREADINFO>() as u32;
        unsafe {
            GetGUIThreadInfo(thread, &mut gui) != 0
                && !gui.hwndFocus.is_null()
                && class(gui.hwndFocus).contains("edit")
                && GetWindowLongW(gui.hwndFocus, GWL_STYLE) & ES_PASSWORD != 0
        }
    }

    fn foreground(hwnd: HWND) -> Option<Foreground> {
        if hwnd.is_null() {
            diag("WINDOW_NULL");
            return None;
        }
        if !visible(hwnd) {
            diag("WINDOW_NOT_VISIBLE");
            return None;
        }
        let Some((pid, thread)) = pid(hwnd) else {
            diag("WINDOW_PID_FAILED");
            return None;
        };
        if pid == std::process::id() {
            diag("WINDOW_OWN_PROCESS");
            return None;
        }
        if native_password_focus(thread) {
            diag("WINDOW_PASSWORD_PROTECTED");
            return None;
        }
        let Some((created, name)) = process_info(pid) else {
            diag("WINDOW_PROCESS_IDENTITY_FAILED");
            return None;
        };
        let title = title(hwnd);
        if sensitive(&name, &title, &class(hwnd)) {
            diag("WINDOW_SENSITIVE_PROTECTED");
            return None;
        }
        let mut hash = DefaultHasher::new();
        title.hash(&mut hash);
        diag("WINDOW_VALIDATED");
        Some(Foreground {
            hwnd: hwnd as isize,
            pid,
            created,
            title_hash: hash.finish(),
        })
    }

    fn monitor_bounds(monitor: isize) -> Option<Bounds> {
        let mut info: MONITORINFO = unsafe { std::mem::zeroed() };
        info.cbSize = size_of::<MONITORINFO>() as u32;
        if monitor == 0 || unsafe { GetMonitorInfoW(monitor as HMONITOR, &mut info) } == 0 {
            diag("MONITOR_BOUNDS_FAILED");
            return None;
        }
        let rect = info.rcMonitor;
        let width = rect.right.checked_sub(rect.left)?;
        let height = rect.bottom.checked_sub(rect.top)?;
        (width > 0 && height > 0).then_some(Bounds {
            left: rect.left,
            top: rect.top,
            width,
            height,
        })
    }

    fn cursor_monitor(foreground: &Foreground, previous: Option<&Source>) -> Option<isize> {
        let mut point = POINT::default();
        if unsafe { GetPhysicalCursorPos(&mut point) } == 0 {
            diag("MONITOR_CURSOR_LOCATION_FAILED");
            return None;
        }
        let hit_window = unsafe { GetAncestor(WindowFromPoint(point), GA_ROOT) };
        if !hit_window.is_null() && hit_window as isize == PET_WINDOW.load(Ordering::Acquire) {
            // Moving the pointer onto the pet to speak must not jump to the
            // pet's monitor if the user was working on a different display.
            if let Some(previous) = previous.filter(|source| {
                &source.foreground == foreground
                    && monitor_bounds(source.monitor) == Some(source.bounds)
            }) {
                return Some(previous.monitor);
            }
            let monitor =
                unsafe { MonitorFromWindow(foreground.hwnd as HWND, MONITOR_DEFAULTTONULL) };
            if !monitor.is_null() {
                return Some(monitor as isize);
            }
        }
        let monitor = unsafe { MonitorFromPoint(point, MONITOR_DEFAULTTONULL) };
        if monitor.is_null() {
            diag("MONITOR_HANDLE_FAILED");
        }
        (!monitor.is_null()).then_some(monitor as isize)
    }

    fn candidate(previous: Option<&Source>) -> Option<(Source, bool)> {
        if !default_input_desktop() {
            return None;
        }
        let hwnd = unsafe { GetForegroundWindow() };
        let Some((pid, _)) = pid(hwnd) else {
            diag("FOREGROUND_IDENTITY_FAILED");
            return None;
        };
        if pid == std::process::id() {
            let Some(source) = previous else {
                diag("FOREGROUND_OWN_NO_BINDING");
                return None;
            };
            if foreground(source.foreground.hwnd as HWND)? != source.foreground
                || monitor_bounds(source.monitor)? != source.bounds
            {
                diag("FOREGROUND_PREVIOUS_INVALID");
                return None;
            }
            diag("FOREGROUND_OWN_RETAINED");
            return Some((source.clone(), true));
        }
        // A native control may briefly become the active HWND after Invoke.
        // Bind the same root, never another top-level window belonging to the
        // same process.
        let root = unsafe { GetAncestor(hwnd, GA_ROOT) };
        if root.is_null() {
            return None;
        }
        let active = foreground(hwnd)?;
        let foreground = if root == hwnd {
            active
        } else {
            let parent = foreground(root)?;
            if parent.pid != active.pid || parent.created != active.created {
                return None;
            }
            parent
        };
        #[cfg(feature = "chain-check")]
        if let Some(previous) = previous {
            if previous.foreground.hwnd != foreground.hwnd {
                let code = if unsafe { GetAncestor(root, windows_sys::Win32::UI::WindowsAndMessaging::GA_ROOTOWNER) } as isize == previous.foreground.hwnd {
                    "OBS_OWNED_POPUP"
                } else if class(root) == "button" {
                    "OBS_ACTIVE_BUTTON"
                } else if class(root) == "perchchainfixtureroot" {
                    "OBS_BACK_TO_ROOT"
                } else {
                    "OBS_OTHER_ROOT"
                };
                eprintln!("PERCH_CHAIN_DENY={code}");
            }
        }
        let monitor = cursor_monitor(&foreground, previous)?;
        let bounds = monitor_bounds(monitor)?;
        diag("MONITOR_BINDING_OK");
        let source = Source {
            monitor,
            bounds,
            foreground,
        };
        Some((source, false))
    }

    pub(super) fn still_current(source: &Source) -> bool {
        if !candidate(Some(source)).is_some_and(|(candidate, _)| &candidate == source) {
            return false;
        }
        true
    }

    fn overlaps_monitor(rect: RECT, bounds: Bounds) -> bool {
        rect.right > rect.left
            && rect.bottom > rect.top
            && i64::from(rect.right) > i64::from(bounds.left)
            && i64::from(rect.bottom) > i64::from(bounds.top)
            && i64::from(rect.left) < i64::from(bounds.left) + i64::from(bounds.width)
            && i64::from(rect.top) < i64::from(bounds.top) + i64::from(bounds.height)
    }

    // Monitor capture can include other windows. Suppress the whole observation
    // when a known protected window is visible on this monitor, even if unfocused.
    fn monitor_issue_mode(bounds: Bounds, adjust_affinity: bool) -> Option<&'static str> {
        struct Scan {
            bounds: Bounds,
            issue: Option<&'static str>,
            adjust_affinity: bool,
        }
        unsafe extern "system" fn visit(hwnd: HWND, value: LPARAM) -> i32 {
            let scan = &mut *(value as *mut Scan);
            let Some((pid, thread)) = pid(hwnd) else {
                return 1;
            };
            if !visible(hwnd) || fully_transparent(hwnd) {
                return 1;
            }
            let mut rect = RECT::default();
            if GetWindowRect(hwnd, &mut rect) == 0 {
                if pid == std::process::id() {
                    scan.issue = Some(REASON_EXCLUSION);
                    return 0;
                }
                return 1;
            }
            let bounds = scan.bounds;
            if !overlaps_monitor(rect, bounds) {
                return 1;
            }
            // EnumWindows returns top-level windows only, so the pet's WebView2
            // child surfaces inherit the main window's capture exclusion.
            if pid == std::process::id() {
                if own_window_excluded_mode(hwnd, scan.adjust_affinity) {
                    return 1;
                }
                scan.issue = Some(REASON_EXCLUSION);
                return 0;
            }
            let name = process_info(pid).map_or_else(String::new, |(_, name)| name);
            #[cfg(test)]
            if matches!(name.as_str(), "perch.exe" | "小栖.exe") {
                // The already-running host is a different process from this
                // test. Its affinity can be queried, never changed here.
                let mut affinity = 0u32;
                let status = GetWindowDisplayAffinity(hwnd, &mut affinity);
                diag(if status == 0 {
                    "WDA_EXTERNAL_PET_UNVERIFIABLE"
                } else if affinity == WDA_EXCLUDEFROMCAPTURE {
                    "WDA_EXTERNAL_PET_OK"
                } else {
                    "WDA_EXTERNAL_PET_NOT_EXCLUDED"
                });
            }
            if sensitive(&name, &title(hwnd), &class(hwnd)) || native_password_focus(thread) {
                scan.issue = Some(REASON_PROTECTED);
                diag("MONITOR_PROTECTED");
                return 0;
            }
            1
        }
        let mut scan = Scan {
            bounds,
            issue: None,
            adjust_affinity,
        };
        let finished = unsafe { EnumWindows(Some(visit), (&mut scan as *mut Scan) as LPARAM) };
        if finished == 0 {
            if scan.issue.is_none() {
                diag("MONITOR_ENUM_FAILED");
            }
            Some(scan.issue.unwrap_or(REASON_TARGET))
        } else {
            diag("MONITOR_SCAN_OK");
            scan.issue
        }
    }

    pub(super) fn monitor_issue(bounds: Bounds) -> Option<&'static str> {
        monitor_issue_mode(bounds, true)
    }

    pub(super) fn monitor_allowed(bounds: Bounds) -> bool {
        monitor_issue(bounds).is_none()
    }

    struct FocusAutomation {
        client: IUIAutomation2,
        cache: IUIAutomationCacheRequest,
    }

    fn focus_error(stage: &str, error: &windows::core::Error) -> &'static str {
        diag_hr(stage, error);
        match error.code().0 as u32 {
            0x80131505 | 0x800705B4 | 0x8001011F => REASON_UIA_TIMEOUT,
            _ => REASON_UIA_CHECK,
        }
    }

    fn safe_focus(
        automation: &FocusAutomation,
        own: bool,
        previous_safe: bool,
    ) -> Result<(), &'static str> {
        if own {
            diag("UIA_OWN_FOCUS_RETAINED");
            return if previous_safe {
                Ok(())
            } else {
                Err(REASON_UIA_CHECK)
            };
        }
        let element = match unsafe {
            automation
                .client
                .GetFocusedElementBuildCache(&automation.cache)
        } {
            Ok(element) => element,
            Err(error) => return Err(focus_error("UIA_FOCUS_CACHE_FAILED", &error)),
        };
        match unsafe { element.CachedIsPassword() } {
            Ok(password) if !password.as_bool() => {
                diag("UIA_FOCUS_SAFE");
                Ok(())
            }
            Ok(_) => {
                diag("UIA_PASSWORD_PROTECTED");
                Err(REASON_PROTECTED)
            }
            Err(error) => Err(focus_error("UIA_CACHED_PASSWORD_FAILED", &error)),
        }
    }

    fn automation_client() -> Result<FocusAutomation, &'static str> {
        let automation: IUIAutomation2 =
            match unsafe { CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER) } {
                Ok(client) => client,
                Err(error) => return Err(focus_error("UIA_CLIENT_CREATE_FAILED", &error)),
            };
        unsafe { automation.SetConnectionTimeout(500) }
            .map_err(|error| focus_error("UIA_CONNECTION_TIMEOUT_CONFIG_FAILED", &error))?;
        unsafe { automation.SetTransactionTimeout(500) }
            .map_err(|error| focus_error("UIA_TRANSACTION_TIMEOUT_CONFIG_FAILED", &error))?;
        let cache = unsafe { automation.CreateCacheRequest() }
            .map_err(|error| focus_error("UIA_CACHE_CREATE_FAILED", &error))?;
        unsafe { cache.SetTreeScope(TreeScope_Element) }
            .map_err(|error| focus_error("UIA_CACHE_SCOPE_FAILED", &error))?;
        unsafe { cache.SetAutomationElementMode(AutomationElementMode_None) }
            .map_err(|error| focus_error("UIA_CACHE_MODE_FAILED", &error))?;
        unsafe { cache.AddProperty(UIA_IsPasswordPropertyId) }
            .map_err(|error| focus_error("UIA_CACHE_PROPERTY_FAILED", &error))?;
        diag("UIA_CLIENT_OK");
        Ok(FocusAutomation {
            client: automation,
            cache,
        })
    }

    fn checked_candidate(previous: Option<&Source>) -> Result<(Source, bool), &'static str> {
        let (source, own) = candidate(previous).ok_or(REASON_TARGET)?;
        if let Some(issue) = monitor_issue(source.bounds) {
            return Err(issue);
        }
        Ok((source, own))
    }

    pub(super) fn prepare_focus_source(
        previous: Option<&Source>,
    ) -> Result<Option<Source>, &'static str> {
        if !default_input_desktop() {
            return Err(REASON_TARGET);
        }
        let hwnd = unsafe { GetForegroundWindow() };
        if pid(hwnd).is_some_and(|(pid, _)| pid == std::process::id()) {
            return Ok(None);
        }
        let _com = ComApartment::initialize().ok_or(REASON_TARGET)?;
        let automation = automation_client()?;
        let (source, own) = checked_candidate(previous)?;
        safe_focus(&automation, own, false)?;
        // Do not publish a slow provider's result if focus changed while its
        // password flag was being checked.
        if own || !candidate(Some(&source)).is_some_and(|(current, own)| current == source && !own)
        {
            return Err(REASON_TARGET);
        }
        Ok(Some(source))
    }

    fn coherence_issue(source: &Source) -> Option<&'static str> {
        match checked_candidate(Some(source)) {
            Ok((current, _)) if &current == source => None,
            Ok(_) => Some(REASON_TARGET),
            Err(issue) => Some(issue),
        }
    }

    fn verify_focus(
        source: &Source,
        automation: &FocusAutomation,
        previous_safe: bool,
    ) -> Result<(), &'static str> {
        let (current, own) = checked_candidate(Some(source))?;
        if &current != source {
            return Err(REASON_TARGET);
        }
        safe_focus(automation, own, previous_safe)?;
        if !still_current(source) {
            return Err(REASON_TARGET);
        }
        Ok(())
    }

    fn image_matches_monitor(frame: &crate::capture::Frame, bounds: Bounds) -> bool {
        let w = u64::from(frame.width) * bounds.height as u64;
        let h = u64::from(frame.height) * bounds.width as u64;
        w > 0 && h > 0 && w.abs_diff(h) <= w.max(h) / 100
    }

    struct WorkerExit(Arc<Mutex<Shared>>);
    impl Drop for WorkerExit {
        fn drop(&mut self) {
            if let Ok(mut shared) = self.0.lock() {
                shared.running = false;
                // Do not clear a newer lease, which the next poll will start.
                shared.set_source(None);
            }
        }
    }

    fn active(shared: &Shared, generation: u64) -> bool {
        shared.generation == generation && shared.live(Instant::now())
    }

    fn source_changed(
        shared: &Arc<Mutex<Shared>>,
        generation: u64,
        source: Option<Source>,
        issue: Option<&'static str>,
    ) -> bool {
        let Ok(mut shared) = shared.lock() else {
            return false;
        };
        if !active(&shared, generation) {
            return false;
        }
        if let Some(issue) = issue {
            if !(issue == REASON_TARGET && shared.source.is_none() && shared.issue.is_some()) {
                shared.lose_frame(source.as_ref(), issue);
            }
        } else {
            shared.set_source(source);
        }
        true
    }

    fn invalidate_capture(
        shared: &Arc<Mutex<Shared>>,
        generation: u64,
        source: &Source,
        issue: &'static str,
        code: Option<&str>,
    ) -> bool {
        let Ok(mut shared) = shared.lock() else {
            return false;
        };
        if !active(&shared, generation) {
            return false;
        }
        if shared.source.as_ref() == Some(source) {
            shared.invalidate_capture(issue);
            shared.capture_code = code.map(safe_wgc_code);
        }
        true
    }

    pub(super) fn run(shared: Arc<Mutex<Shared>>, generation: u64) {
        let _exit = WorkerExit(shared.clone());
        let Some(_com) = ComApartment::initialize() else {
            return;
        };
        let automation = match automation_client() {
            Ok(automation) => automation,
            Err(issue) => {
                if let Ok(mut state) = shared.lock() {
                    state.issue = Some(issue);
                }
                return;
            }
        };

        let mut target: Option<Source> = None;
        let mut capture: Option<WindowCapture> = None;
        let mut clock = FrameClock::new(Instant::now());
        let mut focus_verified = false;
        loop {
            let seed = {
                let Ok(mut state) = shared.lock() else {
                    diag("LEASE_STATE_LOCK_FAILED");
                    return;
                };
                if !active(&state, generation) {
                    diag("LEASE_ENDED");
                    return;
                }
                state.take_focus_seed(Instant::now())
            };
            let previous = match &seed {
                Some(seed) => seed.source.as_ref(),
                None => target.as_ref(),
            };
            if seed.as_ref().is_some_and(|seed| seed.source.is_none()) {
                // A failed pre-focus safety check cannot inherit a previous
                // successful UIA flag. The worker may revalidate the external
                // fixture, but must not assume its old focus was safe.
                focus_verified = false;
            }
            let source = match checked_candidate(previous) {
                Ok((source, _)) => source,
                Err(issue) => {
                    // Keep a still-valid identity locally through a temporary
                    // capture denial. Its pixels and epoch are revoked.
                    let previous = previous.filter(|source| still_current(source)).cloned();
                    if previous.is_none() || issue == REASON_PROTECTED {
                        focus_verified = false;
                    }
                    capture = None;
                    target = previous;
                    if !source_changed(&shared, generation, target.clone(), Some(issue)) {
                        return;
                    }
                    thread::sleep(INTERVAL);
                    continue;
                }
            };
            if target.as_ref() != Some(&source) {
                capture = None;
                target = Some(source.clone());
                focus_verified = false;
            }
            if seed
                .as_ref()
                .is_some_and(|seed| seed.source.as_ref() == Some(&source))
            {
                focus_verified = true;
            }
            if !source_changed(&shared, generation, Some(source.clone()), None) {
                return;
            }
            let mut checked_this_iteration = None;
            if capture.is_none() {
                // Validate before starting a new capture session. On an empty
                // first pool poll there is no second UIA provider roundtrip.
                if let Err(issue) = verify_focus(&source, &automation, focus_verified) {
                    focus_verified = false;
                    if !invalidate_capture(&shared, generation, &source, issue, None) {
                        return;
                    }
                    thread::sleep(INTERVAL);
                    continue;
                }
                focus_verified = true;
                checked_this_iteration = Some(Instant::now());
                capture = match WindowCapture::for_monitor(source.monitor) {
                    Ok(capture) => {
                        diag("WGC_INITIALIZED");
                        Some(capture)
                    }
                    Err(error) => {
                        diag_wgc_error(&error);
                        if !invalidate_capture(
                            &shared,
                            generation,
                            &source,
                            REASON_CAPTURE,
                            Some(&error),
                        ) {
                            return;
                        }
                        thread::sleep(INTERVAL);
                        continue;
                    }
                };
                clock = FrameClock::new(Instant::now());
            }
            // WGC dequeues an actual fresh frame before invoking this guard,
            // but does not read any image pixels to CPU if it denies the frame.
            // A transient cached UIA timeout revokes old pixels without tearing
            // down the still-valid capture session.
            let mut guard_issue = None;
            let result = capture
                .as_mut()
                .expect("capture after open")
                .frame_guarded(|| {
                    let check = if checked_this_iteration
                        .is_some_and(|checked| checked.elapsed() < Duration::from_millis(100))
                    {
                        coherence_issue(&source).map_or(Ok(()), Err)
                    } else {
                        verify_focus(&source, &automation, focus_verified)
                    };
                    match check {
                        Ok(()) => {
                            focus_verified = true;
                            true
                        }
                        Err(issue) => {
                            guard_issue = Some(issue);
                            focus_verified = false;
                            false
                        }
                    }
                });
            let now = Instant::now();
            if let Err(error) = &result {
                diag_wgc_error(error);
            }
            if let Some(issue) = coherence_issue(&source) {
                diag("FOREGROUND_COHERENCE_FAILED");
                capture = None;
                target = still_current(&source).then_some(source);
                if target.is_none() || issue == REASON_PROTECTED {
                    focus_verified = false;
                }
                if !source_changed(&shared, generation, target.clone(), Some(issue)) {
                    return;
                }
                thread::sleep(INTERVAL);
                continue;
            }
            match result {
                Ok(FrameRead::Denied) => {
                    let issue = guard_issue.unwrap_or(REASON_UIA_CHECK);
                    if !source_issue_keeps_capture(issue) {
                        capture = None;
                    }
                    if !invalidate_capture(&shared, generation, &source, issue, None) {
                        return;
                    }
                }
                Ok(FrameRead::Ready(frame)) => {
                    diag("WGC_FRAME_OK");
                    #[cfg(test)]
                    super::local_diagnostic::raw_size(frame.width, frame.height);
                    clock.received(now);
                    if !image_matches_monitor(&frame, source.bounds) {
                        diag("FRAME_MONITOR_DIMENSIONS_MISMATCH");
                        capture = None;
                        if !invalidate_capture(
                            &shared,
                            generation,
                            &source,
                            REASON_CAPTURE,
                            Some("WGC_MONITOR_DIMENSIONS_MISMATCH"),
                        ) {
                            return;
                        }
                        thread::sleep(INTERVAL);
                        continue;
                    }
                    let hash = frame_hash(&frame);
                    let duplicate = {
                        let Ok(mut state) = shared.lock() else {
                            return;
                        };
                        if !active(&state, generation) {
                            return;
                        }
                        if state.source.as_ref() != Some(&source) || state.focus_seed.is_some() {
                            continue;
                        }
                        if let Some(latest) =
                            state.latest.as_mut().filter(|latest| latest.hash == hash)
                        {
                            latest.validated = now;
                            state.issue = None;
                            state.capture_code = None;
                            true
                        } else {
                            false
                        }
                    };
                    if !duplicate {
                        if let Some(jpeg) = frame_jpeg(frame, hash, now) {
                            diag("JPEG_ENCODE_OK");
                            if let Some(issue) = coherence_issue(&source) {
                                diag("JPEG_COHERENCE_FAILED");
                                capture = None;
                                target = still_current(&source).then_some(source);
                                if target.is_none() || issue == REASON_PROTECTED {
                                    focus_verified = false;
                                }
                                if !source_changed(&shared, generation, target.clone(), Some(issue)) {
                                    return;
                                }
                                thread::sleep(INTERVAL);
                                continue;
                            }
                            let Ok(mut state) = shared.lock() else {
                                return;
                            };
                            if !active(&state, generation) {
                                return;
                            }
                            if state.source.as_ref() != Some(&source) || state.focus_seed.is_some()
                            {
                                continue;
                            }
                            state.accept(jpeg);
                            diag("SIGHT_FRAME_ACCEPTED");
                        } else {
                            diag("JPEG_ENCODE_FAILED");
                            capture = None;
                            if !invalidate_capture(
                                &shared,
                                generation,
                                &source,
                                REASON_CAPTURE,
                                Some("WGC_JPEG_ENCODE_FAILED"),
                            ) {
                                return;
                            }
                        }
                    }
                }
                Ok(FrameRead::Empty) => match clock.no_frame(now) {
                    NoFrame::WaitingForFirst => {
                        diag("WGC_WAITING_FOR_FIRST_FRAME");
                        // No new frame since reopen. Do not renew an older JPEG
                        // merely because a newly opened session's pool is empty.
                    }
                    NoFrame::Quiet => {
                        // A static image can remain current, but only after one
                        // successful local focus guard. Do not retry UIA on a
                        // quiet pool when there is no cached picture to renew.
                        let has_latest = shared.lock().is_ok_and(|state| state.latest.is_some());
                        if !has_latest {
                            thread::sleep(INTERVAL);
                            continue;
                        }
                        if let Err(issue) = verify_focus(&source, &automation, focus_verified) {
                            focus_verified = false;
                            if !source_issue_keeps_capture(issue) {
                                capture = None;
                            }
                            if !invalidate_capture(&shared, generation, &source, issue, None) {
                                return;
                            }
                            thread::sleep(INTERVAL);
                            continue;
                        }
                        focus_verified = true;
                        let Ok(mut state) = shared.lock() else {
                            return;
                        };
                        if !active(&state, generation) {
                            return;
                        }
                        if state.source.as_ref() != Some(&source) || state.focus_seed.is_some() {
                            continue;
                        }
                        if let Some(latest) = &mut state.latest {
                            latest.validated = now;
                        }
                    }
                    NoFrame::Reopen => {
                        diag("WGC_REOPEN_QUIET_SESSION");
                        // Static desktops may stop producing frames. Renew the
                        // capture session, preserving the valid foreground and
                        // monitor binding; old pixels age out naturally.
                        capture = None;
                    }
                },
                Err(error) => {
                    // The frame failed its real compositor timestamp budget.
                    // Revoke the previously published image immediately, but
                    // leave a healthy same-source WGC session alive to dequeue
                    // a newer frame. Restarting on each stale frame repeatedly
                    // pays the session/texture initialization cost.
                    let retry_fresh = stale_frame_error(&error);
                    if !retry_fresh {
                        capture = None;
                    }
                    if !invalidate_capture(
                        &shared,
                        generation,
                        &source,
                        REASON_CAPTURE,
                        Some(&error),
                    ) {
                        return;
                    }
                    if retry_fresh {
                        // A rejected frame must not refresh FrameClock or the
                        // previous JPEG, even on a quiet compositor.
                        thread::sleep(Duration::from_millis(30));
                        continue;
                    }
                }
            }
            thread::sleep(INTERVAL);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// This is deliberately excluded from every normal/smoke test run. Run
    /// only when the user has explicitly authorised a local capture diagnostic.
    /// It exercises the actual native worker/lease, captures nothing to disk,
    /// sends nothing to a service, and prints only state, dimensions and codes.
    #[cfg(all(windows, not(feature = "smoke-test")))]
    #[test]
    #[ignore = "Requires explicit local desktop diagnostic permission"]
    fn live_local_sight_diagnostic() {
        local_diagnostic::start();
        let sight = SightState::default();
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut lease_active = false;
        let mut ready = false;
        let mut jpeg_size = (0, 0);
        loop {
            match sight.renew() {
                Ok(poll) => {
                    lease_active |= sight
                        .shared
                        .lock()
                        .is_ok_and(|state| state.live(Instant::now()));
                    if poll.ready {
                        ready = true;
                        jpeg_size = (poll.width, poll.height);
                    }
                }
                Err(_) => local_diagnostic::code("LEASE_POLL_FAILED"),
            }
            if Instant::now() >= deadline {
                break;
            }
            std::thread::sleep(Duration::from_millis(500));
        }
        if !ready {
            local_diagnostic::code("SIGHT_NOT_READY");
        }
        if !lease_active {
            local_diagnostic::code("LEASE_NOT_ACTIVE");
        }
        let record = local_diagnostic::finish();
        sight.stop_all();
        let raw_size = record.raw_size.unwrap_or_default();
        println!("SIGHT_DIAGNOSTIC lease_active={lease_active} ready={ready} raw_width={} raw_height={} jpeg_width={} jpeg_height={} codes={}",
            raw_size.0, raw_size.1, jpeg_size.0, jpeg_size.1,
            record.codes.into_iter().collect::<Vec<_>>().join(","));
    }

    #[test]
    fn verified_frame_loss_and_gates_require_fresh_capture() {
        let (ms, t) = (Duration::from_millis(1), Instant::now());
        let (now, frame_at) = (t + ms * 80, t + ms * 20);
        let (known, other) = (source(1, 2), source(2, 20));
        let prepared = |value: u8| {
            let mut s = Shared::default();
            s.lease = Some(now + POLL_LEASE);
            s.set_source(Some(known.clone()));
            s.accept(latest(value, frame_at));
            s
        };
        let mut state = prepared(30);
        let old_epoch = state.epoch;
        state.lose_frame(Some(&known), REASON_CAPTURE);
        let lost_epoch = state.epoch;
        assert_eq!(state.source, Some(known.clone()));
        assert_ne!(lost_epoch, old_epoch);
        assert!(state.latest.is_none());
        state.lease = Some(now + POLL_LEASE);
        assert!(!state.ready(now) && state.latest.is_none());
        state.accept(latest(60, t + ms * 30));
        assert_eq!(state.epoch, lost_epoch);
        for (verified, issue) in [
            (Some(other), REASON_TARGET),
            (None, REASON_CAPTURE),
            (Some(known.clone()), REASON_PROTECTED),
        ] {
            let mut state = prepared(40);
            let epoch = state.epoch;
            state.lose_frame(verified.as_ref(), issue);
            assert!(state.source.is_none() && state.latest.is_none());
            assert_ne!(state.epoch, epoch);
            assert_eq!(state.issue, Some(issue));
        }
        let mut state = prepared(70);
        let epoch = state.epoch;
        state.lease = Some(now);
        assert!(!state.live(now) && !state.ready(now));
        state.revoke();
        assert!(state.source.is_none() && state.latest.is_none());
        assert!(state.lease.is_none());
        assert_ne!(state.epoch, epoch);
    }

    fn source(monitor: isize, hwnd: isize) -> Source {
        Source {
            monitor,
            bounds: Bounds {
                left: -100,
                top: 20,
                width: 100,
                height: 50,
            },
            foreground: Foreground {
                hwnd,
                pid: 7,
                created: 9,
                title_hash: 11,
            },
        }
    }

    fn image(value: u8) -> crate::capture::Frame {
        crate::capture::Frame {
            width: 100,
            height: 50,
            bgra: [value, value, value, 255].repeat(5000),
        }
    }

    fn latest(value: u8, when: Instant) -> Latest {
        let image = image(value);
        let hash = frame_hash(&image);
        frame_jpeg(image, hash, when).expect("synthetic JPEG")
    }

    #[test]
    fn dedup_and_context_invalidation() {
        let now = Instant::now();
        let mut state = Shared::default();
        state.lease = Some(now + POLL_LEASE);
        state.set_source(Some(source(1, 2)));
        let epoch = state.epoch;
        state.accept(latest(10, now));
        assert!(state.poll(now).changed);
        let revision = state.revision;
        state.accept(latest(10, now));
        assert!(!state.poll(now).changed);
        assert_eq!(state.revision, revision);
        state.accept(latest(20, now));
        assert!(state.poll(now).changed);
        state.set_source(Some(source(2, 2)));
        assert_ne!(state.epoch, epoch);
        assert!(!state.poll(now).ready);
        assert!(state.latest.is_none());
        let epoch = state.epoch;
        state.set_source(Some(source(2, 3)));
        assert_ne!(state.epoch, epoch);
    }

    #[test]
    fn freshness_timeout_and_revoke_discard_pixels() {
        let now = Instant::now();
        let mut state = Shared::default();
        state.lease = Some(now + POLL_LEASE);
        state.set_source(Some(source(1, 2)));
        state.accept(latest(30, now));
        assert!(state.ready(now));
        assert!(!state.ready(now + FRAME_FRESHNESS));
        assert!(!state.live(now + POLL_LEASE));
        state.revoke();
        assert!(state.latest.is_none() && state.source.is_none());
    }

    #[test]
    fn static_session_reopen_waits_for_a_new_frame() {
        let now = Instant::now();
        let mut clock = FrameClock::new(now);
        assert_eq!(clock.no_frame(now), NoFrame::WaitingForFirst);
        clock.received(now);
        assert_eq!(clock.no_frame(now + Duration::from_secs(4)), NoFrame::Quiet);
        assert_eq!(clock.no_frame(now + MAX_NO_FRAME), NoFrame::Reopen);
        let clock = FrameClock::new(now + MAX_NO_FRAME);
        assert_eq!(clock.no_frame(now + MAX_NO_FRAME), NoFrame::WaitingForFirst);
    }

    #[test]
    fn capture_failure_revokes_pixels_but_can_recover_the_same_source() {
        let now = Instant::now();
        let mut state = Shared::default();
        state.lease = Some(now + POLL_LEASE);
        let known = source(1, 2);
        state.set_source(Some(known.clone()));
        let frame = latest(30, now);
        state.accept(frame.clone());
        let old_epoch = state.epoch;
        state.invalidate_capture(REASON_CAPTURE);
        assert_eq!(state.source, Some(known));
        assert_ne!(state.epoch, old_epoch);
        assert!(state.latest.is_none());
        assert_eq!(state.poll(now).reason, Some(REASON_CAPTURE));
        state.accept(frame);
        assert!(state.poll(now).ready);
        assert!(state.poll(now).reason.is_none());
    }

    #[test]
    fn stale_compositor_frame_clears_old_pixels_and_does_not_extend_quiet_clock() {
        let now = Instant::now();
        let mut state = Shared::default();
        state.lease = Some(now + POLL_LEASE);
        let known = source(1, 2);
        state.set_source(Some(known.clone()));
        let frame = latest(30, now);
        state.accept(frame);
        let epoch = state.epoch;

        let mut clock = FrameClock::new(now);
        clock.received(now);
        let code = "WGC_FRAME_STALE_AFTER_READBACK";
        assert!(crate::capture::stale_frame_error(code));
        state.invalidate_capture(REASON_CAPTURE);
        state.capture_code = Some(safe_wgc_code(code));
        assert_eq!(state.source, Some(known));
        assert_ne!(state.epoch, epoch);
        assert!(state.latest.is_none());
        assert!(!state.ready(now));
        assert_eq!(state.poll(now).status_label(), code);
        assert_eq!(clock.no_frame(now + MAX_NO_FRAME), NoFrame::Reopen);
    }

    #[test]
    fn transient_uia_timeout_revokes_frame_not_identity_and_preserves_status() {
        let now = Instant::now();
        let mut state = Shared::default();
        state.lease = Some(now + POLL_LEASE);
        let known = source(1, 2);
        state.set_source(Some(known.clone()));
        let frame = latest(30, now);
        state.accept(frame.clone());
        let old_epoch = state.epoch;
        assert!(source_issue_keeps_capture(REASON_UIA_TIMEOUT));
        assert!(!source_issue_keeps_capture(REASON_PROTECTED));
        state.invalidate_capture(REASON_UIA_TIMEOUT);
        assert_eq!(state.source, Some(known));
        assert_ne!(state.epoch, old_epoch);
        assert!(!state.poll(now).ready);
        assert_eq!(state.poll(now).status_label(), "UIA_TIMEOUT");
        state.accept(frame);
        assert!(state.poll(now).ready);
    }

    #[test]
    fn diagnostics_only_publish_fixed_wgc_code_and_numeric_hresult() {
        assert_eq!(
            safe_wgc_code("WGC_NEXT_FRAME:0x80004005"),
            "WGC_NEXT_FRAME:0x80004005"
        );
        assert_eq!(
            safe_wgc_code("WGC_INIT (0x80070005)"),
            "WGC_INIT:0x80070005"
        );
        assert_eq!(
            safe_wgc_code("unexpected free text"),
            "WGC_ERROR_UNCLASSIFIED"
        );
        assert_eq!(safe_wgc_code("WGC_STAGE:invalid suffix"), "WGC_STAGE");
        let mut state = Shared::default();
        state.invalidate_capture(REASON_CAPTURE);
        state.capture_code = Some(safe_wgc_code("WGC_FRAME_STALE_AFTER_GUARD"));
        assert_eq!(
            state.poll(Instant::now()).status_label(),
            "WGC_FRAME_STALE_AFTER_GUARD"
        );
    }

    #[test]
    fn pre_focus_seed_is_short_lived_and_cannot_survive_pause() {
        let now = Instant::now();
        let mut state = Shared::default();
        assert!(state.can_prepare_focus(now));
        state.seed_focus(Some(source(1, 2)), None, now);
        let seed = state.take_focus_seed(now).unwrap();
        assert_eq!(seed.source, Some(source(1, 2)));
        state.seed_focus(Some(source(1, 3)), None, now);
        assert!(state.take_focus_seed(now + FOCUS_SEED_TTL).is_none());
        state.lease = Some(now + POLL_LEASE);
        state.set_source(Some(source(1, 2)));
        state.accept(latest(30, now));
        state.seed_focus(None, Some(REASON_TARGET), now);
        assert!(state.latest.is_none() && state.source.is_none());
        assert!(state.take_focus_seed(now).unwrap().source.is_none());
        state.revoke();
        state.paused = true;
        assert!(!state.can_prepare_focus(now));
        assert!(state.take_focus_seed(now).is_none());
    }

    #[test]
    fn image_resize_preserves_aspect_ratio() {
        let frame = crate::capture::Frame {
            width: 1600,
            height: 800,
            bgra: [0, 20, 40, 255].repeat(1600 * 800),
        };
        let hash = frame_hash(&frame);
        let result = frame_jpeg(frame, hash, Instant::now()).unwrap();
        assert_eq!((result.width, result.height), (1440, 720));
    }
}
