#[tauri::command]
pub async fn read_selection() -> Result<String, String> {
    if cfg!(feature = "chain-check") {
        return Err("此验收只允许测试按钮点击".into());
    }
    #[cfg(windows)]
    {
        tauri::async_runtime::spawn_blocking(windows_selection::read)
            .await
            .map_err(|_| "读取选区失败，请再试一次。".to_string())?
    }
    #[cfg(not(windows))]
    {
        Err("当前系统暂不支持读取文字选区。".into())
    }
}

#[cfg(windows)]
mod windows_selection {
    use windows::Win32::{
        System::Com::{
            CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER,
            COINIT_MULTITHREADED,
        },
        UI::Accessibility::{
            CUIAutomation8, IUIAutomation2, IUIAutomationTextPattern, UIA_TextPatternId,
        },
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetForegroundWindow, GetWindowThreadProcessId,
    };

    const MAX_TEXT_UNITS: usize = 4000;
    const MAX_RANGES: i32 = 64;

    struct ComApartment;

    impl ComApartment {
        fn initialize() -> Result<Self, String> {
            unsafe { CoInitializeEx(None, COINIT_MULTITHREADED).ok() }
                .map_err(|_| "无法初始化文字选区读取。".to_string())?;
            Ok(Self)
        }
    }

    impl Drop for ComApartment {
        fn drop(&mut self) {
            unsafe { CoUninitialize() }
        }
    }

    pub fn read() -> Result<String, String> {
        let foreground = unsafe { GetForegroundWindow() };
        let mut process = 0;
        if foreground.is_null()
            || unsafe { GetWindowThreadProcessId(foreground, &mut process) } == 0
            || process == std::process::id()
        {
            return Err("请先在其他应用中选中文字，再点击读取。".into());
        }

        let _apartment = ComApartment::initialize()?;
        let read_error = |_| "当前应用未提供可读取的文字选区。".to_string();
        let protected_error = |_| "无法确认当前控件允许安全读取。".to_string();

        unsafe {
            let automation: IUIAutomation2 =
                CoCreateInstance(&CUIAutomation8, None, CLSCTX_INPROC_SERVER)
                    .map_err(read_error)?;
            automation.SetConnectionTimeout(1200).map_err(read_error)?;
            automation.SetTransactionTimeout(1200).map_err(read_error)?;

            let focused = automation.GetFocusedElement().map_err(read_error)?;
            if focused.CurrentProcessId().map_err(protected_error)? as u32 != process {
                return Err("无法确认选区属于当前前台应用。".into());
            }
            if focused
                .CurrentIsPassword()
                .map_err(protected_error)?
                .as_bool()
            {
                return Err("密码输入框的内容无法读取。".into());
            }

            let pattern: IUIAutomationTextPattern = focused
                .GetCurrentPatternAs(UIA_TextPatternId)
                .map_err(read_error)?;
            let ranges = pattern.GetSelection().map_err(read_error)?;
            let count = ranges.Length().map_err(read_error)?;
            if count <= 0 {
                return Err("没有检测到选中的文字。".into());
            }
            if count > MAX_RANGES {
                return Err("选区过多，请缩小选择范围。".into());
            }

            let mut units = Vec::<u16>::new();
            for index in 0..count {
                let range = ranges.GetElement(index).map_err(read_error)?;
                let remaining = MAX_TEXT_UNITS + 1 - units.len();
                let text = range.GetText(remaining as i32).map_err(read_error)?;
                if text.is_empty() {
                    continue;
                }
                let separator = usize::from(!units.is_empty());
                if units.len() + separator + text.len() > MAX_TEXT_UNITS {
                    return Err("选中文字过长，请选择 4000 字符以内的内容。".into());
                }
                if separator != 0 {
                    units.push(b'\n' as u16);
                }
                units.extend_from_slice(&text);
            }

            // A foreground or focus change during the read invalidates this selection.
            let current = automation.GetFocusedElement().map_err(read_error)?;
            if GetForegroundWindow() != foreground
                || !automation
                    .CompareElements(&focused, &current)
                    .map_err(read_error)?
                    .as_bool()
            {
                return Err("读取时前台选区发生变化，请重新选择。".into());
            }
            if current
                .CurrentIsPassword()
                .map_err(protected_error)?
                .as_bool()
            {
                return Err("密码输入框的内容无法读取。".into());
            }

            let text =
                String::from_utf16(&units).map_err(|_| "选区中的文字编码无法读取。".to_string())?;
            if text.trim().is_empty() {
                return Err("没有检测到选中的文字。".into());
            }
            Ok(text)
        }
    }
}
