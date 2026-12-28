//! A temporary observer of native dragging. This module never sends mouse input.
use super::DragTarget;

#[cfg_attr(any(not(windows), feature = "smoke-test"), allow(dead_code))]
struct Tracking {
    start: DragTarget,
    end: DragTarget,
    drawing: bool,
    previous: Option<DragTarget>,
    following: bool,
    finished: bool,
}

impl Tracking {
    fn new(start: DragTarget, end: DragTarget, drawing: bool) -> Self {
        Self {
            start,
            end,
            drawing,
            previous: None,
            following: false,
            finished: false,
        }
    }

    fn at_start(&self, point: DragTarget) -> bool {
        let dx = f64::from(point.x) - f64::from(self.start.x);
        let dy = f64::from(point.y) - f64::from(self.start.y);
        dx.hypot(dy) <= 4.0
    }

    fn on_path(&self, point: DragTarget) -> bool {
        let dx = f64::from(self.end.x) - f64::from(self.start.x);
        let dy = f64::from(self.end.y) - f64::from(self.start.y);
        let px = f64::from(point.x) - f64::from(self.start.x);
        let py = f64::from(point.y) - f64::from(self.start.y);
        let length = dx * dx + dy * dy;
        let t = if length == 0.0 {
            0.0
        } else {
            (px * dx + py * dy) / length
        };
        (0.0..=1.0).contains(&t) && (px - t * dx).hypot(py - t * dy) <= 4.0
    }

    // The native executor may move to the start before pressing the button. Ignore
    // that relocation, and unrelated cursor movement before/after the drag.
    fn sample(&mut self, point: DragTarget, down: bool) -> Option<(i32, i32)> {
        if self.finished {
            return None;
        }
        if !self.following && down {
            // WindowsExecutor rests at the first point before pressing, then
            // moves immediately. A curve's second point can be far from the
            // chord, and a closed shape has no chord to join at all.
            self.following = self.at_start(point)
                || self.previous.is_some_and(|previous| {
                    if self.drawing {
                        self.at_start(previous)
                    } else {
                        previous != point && self.on_path(point)
                    }
                });
        }
        let changed = self.previous != Some(point);
        self.previous = Some(point);
        if !self.following {
            return None;
        }
        if !down {
            self.finished = true;
        }
        changed.then(|| {
            (
                point.x.saturating_sub(self.start.x),
                point.y.saturating_sub(self.start.y),
            )
        })
    }
}

#[cfg(all(windows, not(feature = "smoke-test")))]
mod platform {
    use super::*;
    use crate::session::Shared;
    use std::{
        sync::{
            atomic::{AtomicBool, Ordering},
            Arc, Mutex, Weak,
        },
        thread::{self, JoinHandle},
        time::{Duration, Instant},
    };
    use tauri::{PhysicalPosition, WebviewWindow};
    use windows_sys::Win32::{
        Foundation::{CloseHandle, HANDLE, POINT},
        System::Threading::{SetWaitableTimer, WaitForSingleObject},
        UI::{
            Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LBUTTON},
            WindowsAndMessaging::GetCursorPos,
        },
    };

    // Creation alone is gated by Win32_Security in windows-sys. No attributes
    // are supplied, so keep the declaration local instead of expanding features.
    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn CreateWaitableTimerExW(
            attributes: *const std::ffi::c_void,
            name: *const u16,
            flags: u32,
            access: u32,
        ) -> HANDLE;
    }
    struct Timer(usize);
    impl Timer {
        fn new() -> Self {
            // CREATE_WAITABLE_TIMER_HIGH_RESOLUTION; TIMER_MODIFY_STATE | SYNCHRONIZE.
            let handle = unsafe {
                CreateWaitableTimerExW(std::ptr::null(), std::ptr::null(), 2, 0x00100002)
            };
            Self(handle as usize)
        }
        fn tick(&self) -> bool {
            if self.0 == 0 {
                thread::sleep(Duration::from_millis(1));
                return true;
            }
            let due = -10_000i64; // One millisecond, in 100 ns units; no global timer changes.
            let ready = unsafe {
                SetWaitableTimer(self.0 as HANDLE, &due, 0, None, std::ptr::null(), 0) != 0
                    && WaitForSingleObject(self.0 as HANDLE, 5) == 0
            };
            if !ready {
                thread::sleep(Duration::from_millis(1));
            }
            true
        }
    }
    impl Drop for Timer {
        fn drop(&mut self) {
            unsafe {
                if self.0 != 0 {
                    CloseHandle(self.0 as HANDLE);
                }
            }
        }
    }

    pub struct Follower {
        stop: Arc<AtomicBool>,
        thread: Option<JoinHandle<()>>,
    }
    impl Follower {
        pub(in crate::session) fn start(
            window: WebviewWindow,
            origin: PhysicalPosition<i32>,
            start: DragTarget,
            end: DragTarget,
            shared: Weak<Mutex<Shared>>,
            generation: u64,
            id: u64,
            token: u64,
            drawing: bool,
        ) -> Result<Self, String> {
            let timer = Timer::new();
            let stop = Arc::new(AtomicBool::new(false));
            let stopping = stop.clone();
            let thread = thread::Builder::new().name("perch-native-drag".into()).spawn(move || {
                let deadline = Instant::now() + Duration::from_secs(30);
                let mut tracking = Tracking::new(start, end, drawing);
                let mut release_deadline = None;
                while !stopping.load(Ordering::Acquire) && Instant::now() < deadline {
                    let Some(shared) = shared.upgrade() else { break; };
                    let active = {
                        let guard = shared.lock().unwrap();
                        guard.generation == generation && guard.release_acks.contains_key(&(id, token))
                            && matches!(guard.active.as_ref(), Some(a) if a.id == id && !a.stopping)
                    };
                    let mut point = POINT { x: 0, y: 0 };
                    if unsafe { GetCursorPos(&mut point) } == 0 { break; }
                    let down = unsafe { GetAsyncKeyState(VK_LBUTTON as i32) } < 0;
                    // Read the final position after observing button-up, rather
                    // than using a coordinate sampled just before the release.
                    if tracking.following && !down && unsafe { GetCursorPos(&mut point) } == 0 { break; }
                    let point = DragTarget { x: point.x, y: point.y };
                    if !active {
                        // Cancellation can report before the executor's existing
                        // worker releases the button. Only a drag already observed
                        // pressed gets a short, path-bounded tail; never wait for a
                        // fresh press or follow a later user gesture.
                        if !tracking.following { break; }
                        let end = release_deadline.get_or_insert_with(|| Instant::now() + Duration::from_millis(200));
                        if Instant::now() >= *end || !tracking.on_path(point) { break; }
                    }
                    if let Some((dx, dy)) = tracking.sample(point, down) {
                        if crate::native::move_window(&window, PhysicalPosition::new(
                            origin.x.saturating_add(dx), origin.y.saturating_add(dy))).is_err() { break; }
                    }
                    if tracking.finished || !timer.tick() { break; }
                }
            }).map_err(|e| format!("无法启动原生拖动观察线程: {e}"))?;
            Ok(Self {
                stop,
                thread: Some(thread),
            })
        }
        pub(in crate::session) fn finish(mut self) {
            // The pipe has resolved. Let the observer sample the actual release
            // (or its bounded cancellation tail) before the frontend reads position.
            if let Some(thread) = self.thread.take() {
                let _ = thread.join();
            }
        }
    }
    impl Drop for Follower {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::Release);
            if let Some(thread) = self.thread.take() {
                let _ = thread.join();
            }
        }
    }
}
#[cfg(all(windows, not(feature = "smoke-test")))]
pub use platform::Follower;
#[cfg(any(not(windows), feature = "smoke-test"))]
pub struct Follower;
#[cfg(any(not(windows), feature = "smoke-test"))]
impl Follower {
    pub fn finish(self) {}
}

#[cfg(test)]
mod tests {
    use super::*;
    fn p(x: i32, y: i32) -> DragTarget {
        DragTarget { x, y }
    }
    #[test]
    fn follows_only_actual_pressed_cursor_and_final_release() {
        let mut t = Tracking::new(p(-100, 40), p(100, 40), false);
        assert_eq!(t.sample(p(-100, 40), false), None);
        assert_eq!(t.sample(p(-100, 40), true), None);
        assert_eq!(t.sample(p(-30, 43), true), Some((70, 3)));
        assert_eq!(t.sample(p(25, 35), true), Some((125, -5)));
        assert_eq!(t.sample(p(64, 38), false), Some((164, -2)));
        assert_eq!(t.sample(p(100, 40), false), None);
        assert_eq!(t.sample(p(150, 40), true), None);
    }
    #[test]
    fn missed_press_can_join_observed_native_path_without_interpolation() {
        let mut t = Tracking::new(p(0, 0), p(100, 100), false);
        assert_eq!(t.sample(p(-200, 0), false), None);
        assert_eq!(t.sample(p(40, 40), true), Some((40, 40)));
        assert_eq!(t.sample(p(47, 48), true), Some((47, 48)));
        // A native failure that releases early must stay at the observed location.
        assert_eq!(t.sample(p(47, 48), false), None);
        assert!(t.finished);
        assert_eq!(t.sample(p(100, 100), false), None);
    }
    #[test]
    fn unrelated_pressed_cursor_and_unpressed_native_relocation_are_ignored() {
        let mut t = Tracking::new(p(10, 20), p(110, 20), false);
        assert_eq!(t.sample(p(10, 20), false), None);
        assert_eq!(t.sample(p(60, 20), false), None);
        assert_eq!(t.sample(p(60, 100), true), None);
        assert_eq!(t.sample(p(110, 100), true), None);
        assert_eq!(t.sample(p(110, 100), false), None);
    }
    #[test]
    fn zero_length_drag_does_not_move_to_an_invented_endpoint() {
        let mut t = Tracking::new(p(10, 20), p(10, 20), false);
        assert_eq!(t.sample(p(10, 20), true), Some((0, 0)));
        assert_eq!(t.sample(p(10, 20), false), None);
        assert!(t.finished);
    }
    #[test]
    fn closed_shape_joins_first_pressed_sample_off_axis_and_returns_to_start() {
        let start = p(120, 80);
        let mut t = Tracking::new(start, start, true);
        assert_eq!(t.sample(p(121, 80), false), None);
        assert_eq!(t.sample(p(113, 99), true), Some((-7, 19)));
        assert_eq!(t.sample(p(61, 68), true), Some((-59, -12)));
        assert_eq!(t.sample(start, false), Some((0, 0)));
        assert!(t.finished);
        assert_eq!(t.sample(p(113, 99), true), None);
    }
    #[test]
    fn stroke_requires_observed_start_and_keeps_actual_release_even_if_early() {
        let mut t = Tracking::new(p(10, 20), p(110, 20), true);
        assert_eq!(t.sample(p(0, 0), false), None);
        assert_eq!(t.sample(p(50, 20), true), None);
        assert_eq!(t.sample(p(10, 20), false), None);
        assert_eq!(t.sample(p(12, 35), true), Some((2, 15)));
        assert_eq!(t.sample(p(27, 54), false), Some((17, 34)));
        assert!(t.finished);
    }
}
