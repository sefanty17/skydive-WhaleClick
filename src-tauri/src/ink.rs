use serde_json::Value;
use std::{sync::Mutex, time::Duration};
use tauri::{
    ipc::Invoke, Emitter, Manager, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};
use tokio::sync::oneshot;

const LABEL: &str = "ink";

// Capabilities limit core APIs. Restrict application commands separately.
pub fn scope_commands(handler: impl Fn(Invoke) -> bool) -> impl Fn(Invoke) -> bool {
    move |invoke| {
        permits(
            invoke.message.webview_ref().label(),
            invoke.message.command(),
        ) && handler(invoke)
    }
}

fn permits(label: &str, command: &str) -> bool {
    match label {
        LABEL => command == "ink_ready",
        "main" => command != "ink_ready",
        _ => false,
    }
}

#[derive(Default)]
pub struct InkLayer {
    ready: Mutex<Option<oneshot::Sender<()>>>,
}

#[tauri::command]
pub fn ink_ready(layer: State<'_, InkLayer>) {
    if let Some(signal) = layer.ready.lock().unwrap().take() {
        let _ = signal.send(());
    }
}

fn create_layer(main: &WebviewWindow) -> Result<WebviewWindow, String> {
    let builder =
        WebviewWindowBuilder::new(main.app_handle(), LABEL, WebviewUrl::App("ink.html".into()))
            .title("Perch Ink")
            .visible(false)
            .focused(false)
            .focusable(false)
            .skip_taskbar(true)
            .decorations(false)
            .shadow(false)
            .transparent(true)
            .resizable(false)
            .always_on_top(!cfg!(feature = "smoke-test"))
            .disable_drag_drop_handler()
            .data_directory(crate::webview_data_directory().map_err(|e| e.to_string())?);
    #[cfg(feature = "smoke-test")]
    let builder = if std::env::var("PERCH_CHECK_INK").as_deref() == Ok("1") {
        builder.initialization_script(include_str!("../../scripts/check-ink-hidden.js"))
    } else {
        builder
    };
    // An owned top-level window is destroyed together with its owner on Windows.
    let window = builder
        .parent(main)
        .and_then(|b| b.build())
        .map_err(|e| e.to_string())?;
    if let Err(error) = window.set_ignore_cursor_events(true) {
        let _ = window.destroy();
        return Err(error.to_string());
    }
    Ok(window)
}

#[cfg(windows)]
fn place_layer(window: &WebviewWindow, clear: bool) -> Result<(), String> {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        GetWindowLongPtrW, SetWindowDisplayAffinity, SetWindowPos, GWL_EXSTYLE, HWND_TOPMOST,
        SWP_HIDEWINDOW, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, SWP_SHOWWINDOW,
        WDA_EXCLUDEFROMCAPTURE, WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TRANSPARENT,
    };

    let hwnd = window.hwnd().map_err(|e| e.to_string())?.0 as _;
    if clear {
        let flags = SWP_NOACTIVATE | SWP_HIDEWINDOW | SWP_NOZORDER | SWP_NOMOVE | SWP_NOSIZE;
        if unsafe { SetWindowPos(hwnd, std::ptr::null_mut(), 0, 0, 0, 0, flags) } == 0 {
            return Err("无法隐藏桌面标注".into());
        }
        return Ok(());
    }
    let monitor = window
        .primary_monitor()
        .map_err(|e| e.to_string())?
        .ok_or("未找到主屏")?;
    let origin = monitor.position();
    let size = monitor.size();
    // Do not register this HWND as the pet or overwrite its capture status.
    let required = WS_EX_NOACTIVATE | WS_EX_TRANSPARENT | WS_EX_LAYERED;
    let style = unsafe { GetWindowLongPtrW(hwnd, GWL_EXSTYLE) } as u32;
    if style & required != required
        || unsafe { SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE) } == 0
    {
        return Err("无法保护标注窗口或启用鼠标穿透".into());
    }
    let flags = if cfg!(feature = "smoke-test") {
        SWP_NOZORDER
    } else {
        SWP_SHOWWINDOW
    };
    // Use physical pixels and show without ever activating the overlay.
    if unsafe {
        SetWindowPos(
            hwnd,
            HWND_TOPMOST,
            origin.x,
            origin.y,
            size.width as i32,
            size.height as i32,
            flags | SWP_NOACTIVATE,
        )
    } == 0
    {
        return Err("无法定位桌面标注".into());
    }
    Ok(())
}

#[cfg(not(windows))]
fn place_layer(_: &WebviewWindow, _: bool) -> Result<(), String> {
    Err("仅支持 Windows 桌面标注".into())
}

// The main page submits these in order, independently of native contact callbacks.
#[tauri::command]
pub async fn present_ink(
    window: WebviewWindow,
    ink: Value,
    layer: State<'_, InkLayer>,
) -> Result<(), String> {
    let clear = ink["shape"] == "clear";
    let overlay = match window.get_webview_window(LABEL) {
        Some(overlay) => overlay,
        None if clear => return Ok(()),
        None => {
            // Register before build: the page may finish loading while build is returning.
            let (signal, ready) = oneshot::channel();
            *layer.ready.lock().unwrap() = Some(signal);
            let overlay = create_layer(&window)?;
            if !matches!(
                tokio::time::timeout(Duration::from_secs(8), ready).await,
                Ok(Ok(()))
            ) {
                let _ = overlay.destroy();
                return Err("标注窗口未就绪".into());
            }
            overlay
        }
    };
    let result = place_layer(&overlay, clear).and_then(|_| {
        overlay
            .emit_to(LABEL, "perch-ink", ink)
            .map_err(|e| e.to_string())
    });
    if result.is_err() {
        let _ = overlay.destroy();
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_overlay_can_signal_ready_and_it_cannot_call_main_commands() {
        assert!(permits(LABEL, "ink_ready"));
        assert!(!permits("main", "ink_ready"));
        for command in [
            "session_send",
            "session_contact",
            "read_selection",
            "present_ink",
            "other",
        ] {
            assert!(!permits(LABEL, command));
            assert!(permits("main", command));
            assert!(!permits("other", command));
        }
    }
}
