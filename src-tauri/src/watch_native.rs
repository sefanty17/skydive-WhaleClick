//! Restricted text-pattern observation for one authorized Win32 window.
use crate::watch::Snapshot;
use std::{
    marker::PhantomData,
    rc::Rc,
    time::{Duration, Instant},
};
use windows::Win32::{
    Foundation::HWND as AutomationHwnd,
    System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
        COINIT_MULTITHREADED,
    },
    UI::Accessibility::{
        CUIAutomation8, IUIAutomation2, IUIAutomationElement, IUIAutomationTextPattern,
        IUIAutomationTextRange, IUIAutomationTreeWalker, SupportedTextSelection_None,
        UIA_TextPatternId,
    },
};
use windows_sys::Win32::{
    Foundation::{CloseHandle, HANDLE, HWND, WAIT_TIMEOUT},
    System::Threading::{
        GetProcessId, OpenProcess, WaitForSingleObject, PROCESS_QUERY_LIMITED_INFORMATION,
        PROCESS_SYNCHRONIZE,
    },
    UI::WindowsAndMessaging::{
        GetAncestor, GetClassNameW, GetForegroundWindow, GetWindowLongW, GetWindowThreadProcessId,
        IsIconic, IsWindow, IsWindowVisible, ES_PASSWORD, GA_ROOT, GWL_STYLE,
    },
};

const MAX_UNITS: i32 = 600;
const MAX_RANGES: i32 = 32;
const MAX_PARENT_DEPTH: usize = 32;
const MAX_EMBEDDED_CHILDREN: i32 = 32;
const READ_LIMIT: Duration = Duration::from_secs(2);
const WINDOW_CHANGED: &str = "原窗口已切换或不可用，请重新跟随。";
const FOCUS_CHANGED: &str = "当前控件已改变，请重新确认文字。";
const PROTECTED: &str = "无法安全读取密码或敏感控件。";
const UIA_ERROR: &str = "当前应用未提供稳定的文字读取接口。";
const TIMEOUT: &str = "读取文字超时，请重新跟随。";

struct Apartment(PhantomData<Rc<()>>);

impl Apartment {
    fn initialize() -> Result<Self, String> {
        unsafe { CoInitializeEx(None, COINIT_MULTITHREADED).ok() }
            .map_err(|_| "无法初始化文字跟随。".to_owned())?;
        Ok(Self(PhantomData))
    }
}

impl Drop for Apartment {
    fn drop(&mut self) {
        unsafe { CoUninitialize() }
    }
}

struct ProcessHandle(HANDLE);

impl ProcessHandle {
    fn open(pid: u32) -> Result<Self, String> {
        let handle = unsafe {
            OpenProcess(
                PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
                0,
                pid,
            )
        };
        if handle.is_null() {
            return Err(WINDOW_CHANGED.into());
        }
        let process = Self(handle);
        if !process.is_alive(pid) {
            return Err(WINDOW_CHANGED.into());
        }
        Ok(process)
    }

    fn is_alive(&self, pid: u32) -> bool {
        unsafe { GetProcessId(self.0) == pid && WaitForSingleObject(self.0, 0) == WAIT_TIMEOUT }
    }
}

impl Drop for ProcessHandle {
    fn drop(&mut self) {
        unsafe { CloseHandle(self.0) };
    }
}

struct Deadline(Instant);

impl Deadline {
    fn new(duration: Duration) -> Self {
        Self(Instant::now() + duration)
    }

    fn check(&self) -> Result<(), String> {
        if Instant::now() >= self.0 {
            return Err(TIMEOUT.into());
        }
        Ok(())
    }

    fn call<T>(&self, call: impl FnOnce() -> windows::core::Result<T>) -> Result<T, String> {
        self.check()?;
        let value = call().map_err(|_| UIA_ERROR.to_owned())?;
        self.check()?;
        Ok(value)
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum FocusSource {
    Target,
    Pet,
    Test,
}

struct Capture {
    element: IUIAutomationElement,
    range: IUIAutomationTextRange,
    text: String,
    selected: bool,
}

struct Observation {
    snapshot: Snapshot,
    element: IUIAutomationElement,
    range: IUIAutomationTextRange,
}

// COM references are declared before the apartment so they are released first.
pub struct NativeWatch {
    last: Option<Observation>,
    last_focus: Option<IUIAutomationElement>,
    root: IUIAutomationElement,
    walker: IUIAutomationTreeWalker,
    automation: IUIAutomation2,
    process: ProcessHandle,
    hwnd: HWND,
    pid: u32,
    thread_id: u32,
    test_only: bool,
    anchor: u64,
    _apartment: Apartment,
}

impl NativeWatch {
    pub fn bind() -> Result<Self, String> {
        let hwnd = unsafe { GetForegroundWindow() };
        Self::bind_window(hwnd, false)
    }

    #[cfg(all(windows, test))]
    pub fn for_test(hwnd: isize) -> Result<Self, String> {
        Self::bind_window(hwnd as HWND, true)
    }

    fn bind_window(hwnd: HWND, test_only: bool) -> Result<Self, String> {
        let deadline = Deadline::new(READ_LIMIT);
        let mut pid = 0;
        if hwnd.is_null() || unsafe { IsWindow(hwnd) } == 0 {
            return Err(WINDOW_CHANGED.into());
        }
        let thread_id = unsafe { GetWindowThreadProcessId(hwnd, &mut pid) };
        if thread_id == 0 || pid == 0 {
            return Err(WINDOW_CHANGED.into());
        }
        let own_process = pid == std::process::id();
        if test_only {
            // This route is only supplied to the project-owned hidden Edit fixture.
            if !cfg!(test)
                || !own_process
                || unsafe { IsWindowVisible(hwnd) } != 0
                || !is_test_only_class(hwnd)?
            {
                return Err(WINDOW_CHANGED.into());
            }
        } else if own_process
            || unsafe { IsWindowVisible(hwnd) } == 0
            || unsafe { IsIconic(hwnd) } != 0
            || unsafe { GetAncestor(hwnd, GA_ROOT) } != hwnd
        {
            return Err("请先打开要跟随的其他应用窗口。".into());
        }
        let process = ProcessHandle::open(pid)?;
        let apartment = Apartment::initialize()?;
        let automation: IUIAutomation2 = deadline
            .call(|| unsafe { CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER) })?;
        deadline.call(|| unsafe { automation.SetConnectionTimeout(400) })?;
        deadline.call(|| unsafe { automation.SetTransactionTimeout(500) })?;
        let root =
            deadline.call(|| unsafe { automation.ElementFromHandle(AutomationHwnd(hwnd)) })?;
        let walker = deadline.call(|| unsafe { automation.RawViewWalker() })?;
        let mut watch = Self {
            last: None,
            last_focus: None,
            root,
            walker,
            automation,
            process,
            hwnd,
            pid,
            thread_id,
            test_only,
            anchor: 0,
            _apartment: apartment,
        };
        // Bind an actual initial control, before the user can move focus to the pet.
        let focus = watch.checked_focus(&deadline)?;
        watch.last_focus = Some(focus);
        Ok(watch)
    }

    fn native_source(&self, deadline: &Deadline) -> Result<FocusSource, String> {
        deadline.check()?;
        let mut pid = 0;
        if unsafe { IsWindow(self.hwnd) } == 0
            || unsafe { GetWindowThreadProcessId(self.hwnd, &mut pid) } != self.thread_id
            || pid != self.pid
            || !self.process.is_alive(pid)
        {
            return Err(WINDOW_CHANGED.into());
        }
        if self.test_only {
            if pid != std::process::id()
                || unsafe { IsWindowVisible(self.hwnd) } != 0
                || !is_test_only_class(self.hwnd)?
            {
                return Err(WINDOW_CHANGED.into());
            }
            return Ok(FocusSource::Test);
        }
        if unsafe { IsWindowVisible(self.hwnd) } == 0
            || unsafe { IsIconic(self.hwnd) } != 0
            || unsafe { GetAncestor(self.hwnd, GA_ROOT) } != self.hwnd
        {
            return Err(WINDOW_CHANGED.into());
        }
        let foreground = unsafe { GetForegroundWindow() };
        if foreground == self.hwnd {
            return Ok(FocusSource::Target);
        }
        let mut foreground_pid = 0;
        if !foreground.is_null()
            && unsafe { GetWindowThreadProcessId(foreground, &mut foreground_pid) } != 0
            && foreground_pid == std::process::id()
        {
            return Ok(FocusSource::Pet);
        }
        Err(WINDOW_CHANGED.into())
    }

    fn same_element(
        &self,
        first: &IUIAutomationElement,
        second: &IUIAutomationElement,
        deadline: &Deadline,
    ) -> Result<bool, String> {
        Ok(deadline
            .call(|| unsafe { self.automation.CompareElements(first, second) })?
            .as_bool())
    }

    fn safe_element(
        &self,
        element: &IUIAutomationElement,
        deadline: &Deadline,
    ) -> Result<(), String> {
        if deadline.call(|| unsafe { element.CurrentProcessId() })? as u32 != self.pid {
            return Err(WINDOW_CHANGED.into());
        }
        if deadline
            .call(|| unsafe { element.CurrentIsPassword() })?
            .as_bool()
        {
            return Err(PROTECTED.into());
        }
        let native = deadline
            .call(|| unsafe { element.CurrentNativeWindowHandle() })?
            .0;
        if !native.is_null() {
            let mut pid = 0;
            let correct_window = if self.test_only {
                native == self.hwnd
            } else {
                (unsafe { GetAncestor(native, GA_ROOT) }) == self.hwnd
            };
            if !correct_window
                || unsafe { IsWindow(native) } == 0
                || unsafe { GetWindowThreadProcessId(native, &mut pid) } == 0
                || pid != self.pid
            {
                return Err(WINDOW_CHANGED.into());
            }
            let class = window_class(native)?.to_ascii_lowercase();
            if (class == "edit" || class.starts_with("richedit"))
                && unsafe { GetWindowLongW(native, GWL_STYLE) } & ES_PASSWORD != 0
            {
                return Err(PROTECTED.into());
            }
        }
        Ok(())
    }

    fn verify_path(
        &self,
        element: &IUIAutomationElement,
        ancestor: &IUIAutomationElement,
        deadline: &Deadline,
    ) -> Result<(), String> {
        let mut current = element.clone();
        for _ in 0..MAX_PARENT_DEPTH {
            self.safe_element(&current, deadline)?;
            if self.same_element(&current, ancestor, deadline)? {
                return Ok(());
            }
            current = deadline.call(|| unsafe { self.walker.GetParentElement(&current) })?;
        }
        Err(FOCUS_CHANGED.into())
    }

    fn checked_focus(&self, deadline: &Deadline) -> Result<IUIAutomationElement, String> {
        let source = self.native_source(deadline)?;
        let root = deadline
            .call(|| unsafe { self.automation.ElementFromHandle(AutomationHwnd(self.hwnd)) })?;
        if !self.same_element(&root, &self.root, deadline)? {
            return Err(WINDOW_CHANGED.into());
        }
        let focus = match self.native_source(deadline)? {
            FocusSource::Target => {
                deadline.call(|| unsafe { self.automation.GetFocusedElement() })?
            }
            FocusSource::Pet => self.last_focus.clone().ok_or(FOCUS_CHANGED)?,
            FocusSource::Test => root,
        };
        self.verify_path(&focus, &self.root, deadline)?;
        let current_source = self.native_source(deadline)?;
        if source != current_source && current_source == FocusSource::Pet {
            let previous = self.last_focus.as_ref().ok_or(FOCUS_CHANGED)?;
            if !self.same_element(&focus, previous, deadline)? {
                return Err(FOCUS_CHANGED.into());
            }
        }
        Ok(focus)
    }

    fn verify_focus(
        &self,
        element: &IUIAutomationElement,
        deadline: &Deadline,
    ) -> Result<(), String> {
        let current = self.checked_focus(deadline)?;
        if !self.same_element(element, &current, deadline)? {
            return Err(FOCUS_CHANGED.into());
        }
        Ok(())
    }

    fn text_pattern(
        &self,
        element: &IUIAutomationElement,
        deadline: &Deadline,
    ) -> Result<IUIAutomationTextPattern, String> {
        deadline.call(|| unsafe { element.GetCurrentPatternAs(UIA_TextPatternId) })
    }

    fn range_text(
        &self,
        element: &IUIAutomationElement,
        range: &IUIAutomationTextRange,
        deadline: &Deadline,
    ) -> Result<String, String> {
        self.native_source(deadline)?;
        self.verify_range(element, range, deadline)?;
        let text = deadline.call(|| unsafe { range.GetText(MAX_UNITS) })?;
        let units: &[u16] = &text;
        if units.len() > MAX_UNITS as usize {
            return Err(UIA_ERROR.into());
        }
        // UIA can cut a surrogate pair at the requested UTF-16 boundary.
        let units =
            if units.len() == MAX_UNITS as usize && matches!(units.last(), Some(0xd800..=0xdbff)) {
                &units[..units.len() - 1]
            } else {
                units
            };
        String::from_utf16(units).map_err(|_| UIA_ERROR.to_owned())
    }

    fn verify_range(
        &self,
        element: &IUIAutomationElement,
        range: &IUIAutomationTextRange,
        deadline: &Deadline,
    ) -> Result<(), String> {
        let enclosing = deadline.call(|| unsafe { range.GetEnclosingElement() })?;
        self.verify_path(&enclosing, element, deadline)?;
        let children = deadline.call(|| unsafe { range.GetChildren() })?;
        let count = deadline.call(|| unsafe { children.Length() })?;
        if !(0..=MAX_EMBEDDED_CHILDREN).contains(&count) {
            return Err(PROTECTED.into());
        }
        for index in 0..count {
            let child = deadline.call(|| unsafe { children.GetElement(index) })?;
            self.verify_path(&child, element, deadline)?;
        }
        // Recheck the focused control before reading the range contents.
        self.safe_element(element, deadline)?;
        self.native_source(deadline)?;
        Ok(())
    }

    fn selected_range(
        &self,
        element: &IUIAutomationElement,
        pattern: &IUIAutomationTextPattern,
        deadline: &Deadline,
    ) -> Result<Option<Capture>, String> {
        if deadline.call(|| unsafe { pattern.SupportedTextSelection() })?
            == SupportedTextSelection_None
        {
            return Ok(None);
        }
        let ranges = deadline.call(|| unsafe { pattern.GetSelection() })?;
        let count = deadline.call(|| unsafe { ranges.Length() })?;
        if count == 0 {
            return Ok(None);
        }
        if count != 1 {
            return Err("请选择连续的单一文字选区。".into());
        }
        let range = deadline.call(|| unsafe { ranges.GetElement(0) })?;
        let text = self.range_text(element, &range, deadline)?;
        if text.is_empty() {
            return Ok(None);
        }
        Ok(Some(Capture {
            element: element.clone(),
            range,
            text,
            selected: true,
        }))
    }

    fn visible_range(
        &self,
        element: &IUIAutomationElement,
        pattern: &IUIAutomationTextPattern,
        deadline: &Deadline,
    ) -> Result<Option<Capture>, String> {
        let ranges = deadline.call(|| unsafe { pattern.GetVisibleRanges() })?;
        let count = deadline.call(|| unsafe { ranges.Length() })?;
        if !(0..=MAX_RANGES).contains(&count) {
            return Err(UIA_ERROR.into());
        }
        for index in 0..count {
            let range = deadline.call(|| unsafe { ranges.GetElement(index) })?;
            let text = self.range_text(element, &range, deadline)?;
            if !text.trim().is_empty() {
                return Ok(Some(Capture {
                    element: element.clone(),
                    range,
                    text,
                    selected: false,
                }));
            }
        }
        Ok(None)
    }

    fn same_range(
        first: &IUIAutomationTextRange,
        second: &IUIAutomationTextRange,
        deadline: &Deadline,
    ) -> Result<bool, String> {
        Ok(deadline
            .call(|| unsafe { first.Compare(second) })?
            .as_bool())
    }

    fn remember(&mut self, capture: Capture, deadline: &Deadline) -> Result<Snapshot, String> {
        let same = if let Some(last) = &self.last {
            last.snapshot.text == capture.text
                && last.snapshot.selected == capture.selected
                && self.same_element(&last.element, &capture.element, deadline)?
                && Self::same_range(&last.range, &capture.range, deadline)?
        } else {
            false
        };
        if !same {
            self.anchor = self.anchor.wrapping_add(1);
        }
        let snapshot = Snapshot {
            text: capture.text,
            anchor: self.anchor,
            selected: capture.selected,
        };
        let range = deadline.call(|| unsafe { capture.range.Clone() })?;
        self.last = Some(Observation {
            snapshot: snapshot.clone(),
            element: capture.element,
            range,
        });
        Ok(snapshot)
    }

    fn read_with_deadline(&mut self, deadline: &Deadline) -> Result<Option<Snapshot>, String> {
        let element = self.checked_focus(deadline)?;
        let pattern = self.text_pattern(&element, deadline)?;
        let capture = match self.selected_range(&element, &pattern, deadline)? {
            Some(selected) => Some(selected),
            None => self.visible_range(&element, &pattern, deadline)?,
        };
        self.verify_focus(&element, deadline)?;
        self.last_focus = Some(element);
        if let Some(capture) = capture {
            let snapshot = self.remember(capture, deadline)?;
            return Ok(Some(snapshot));
        }
        self.last = None;
        Ok(None)
    }

    pub fn read(&mut self) -> Result<Option<Snapshot>, String> {
        self.read_with_deadline(&Deadline::new(READ_LIMIT))
    }
}

fn is_test_only_class(hwnd: HWND) -> Result<bool, String> {
    let class_name = window_class(hwnd)?;
    Ok(class_name.eq_ignore_ascii_case("Edit") || class_name.eq_ignore_ascii_case("RICHEDIT50W"))
}

fn window_class(hwnd: HWND) -> Result<String, String> {
    let mut units = [0u16; 256];
    let length = unsafe { GetClassNameW(hwnd, units.as_mut_ptr(), units.len() as i32) };
    if length <= 0 {
        return Err(WINDOW_CHANGED.into());
    }
    String::from_utf16(&units[..length as usize]).map_err(|_| WINDOW_CHANGED.to_owned())
}
