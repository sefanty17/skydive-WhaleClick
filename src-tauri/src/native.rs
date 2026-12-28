use crate::HitRegion;
use tauri::{PhysicalPosition, WebviewWindow};

#[derive(Clone, Copy)]
pub struct HitHole {
    x: f64,
    y: f64,
}

pub fn local_hit_hole(window: &WebviewWindow, x: i32, y: i32) -> Result<HitHole, String> {
    let origin = window.inner_position().map_err(|error| error.to_string())?;
    let scale = window.scale_factor().map_err(|error| error.to_string())?;
    let x = (f64::from(x) - f64::from(origin.x)) / scale;
    let y = (f64::from(y) - f64::from(origin.y)) / scale;
    if !(0.0..crate::WIDTH).contains(&x) || !(0.0..crate::HEIGHT).contains(&y) {
        return Err("触达点不在桌宠窗口内".into());
    }
    Ok(HitHole { x, y })
}

pub fn set_regions(
    window: &WebviewWindow,
    regions: &[HitRegion],
    hole: Option<HitHole>,
) -> Result<(), String> {
    let scale = window.scale_factor().map_err(|error| error.to_string())?;
    set_regions_at_scale(window, regions, scale, hole)
}

#[cfg(windows)]
mod windows {
    use super::*;
    use crate::{HEIGHT, WIDTH};
    use std::ptr::null_mut;
    use windows_sys::Win32::{
        Foundation::{HWND, POINT, RECT},
        Graphics::Gdi::{
            ClientToScreen, CombineRgn, CreateEllipticRgn, CreateRectRgn, DeleteObject,
            SetWindowRgn, RGN_DIFF, RGN_OR,
        },
        UI::WindowsAndMessaging::{
            GetForegroundWindow, GetWindowLongPtrW, GetWindowRect, GetWindowThreadProcessId,
            SetWindowPos, GWL_EXSTYLE, HWND_NOTOPMOST, HWND_TOPMOST, SWP_NOACTIVATE, SWP_NOMOVE,
            SWP_NOSIZE, SWP_NOZORDER, WS_EX_TOPMOST,
        },
    };

    fn hwnd(window: &WebviewWindow) -> Result<HWND, String> {
        window
            .hwnd()
            .map(|handle| handle.0 as HWND)
            .map_err(|error| error.to_string())
    }

    pub fn foreground_identity() -> (isize, u32) {
        let foreground = unsafe { GetForegroundWindow() };
        let mut process = 0;
        if !foreground.is_null() {
            unsafe { GetWindowThreadProcessId(foreground, &mut process) };
        }
        (foreground as isize, process)
    }

    pub fn set_regions_at_scale(
        window: &WebviewWindow,
        regions: &[HitRegion],
        scale: f64,
        hole: Option<HitHole>,
    ) -> Result<(), String> {
        let hwnd = hwnd(window)?;
        unsafe {
            let mut frame = RECT::default();
            let mut client_origin = POINT::default();
            if GetWindowRect(hwnd, &mut frame) == 0 || ClientToScreen(hwnd, &mut client_origin) == 0
            {
                return Err("Could not get window coordinates".into());
            }

            // Win32 regions use window-relative physical pixels; the input is client-relative CSS pixels.
            let offset_x = client_origin.x - frame.left;
            let offset_y = client_origin.y - frame.top;
            let combined = CreateRectRgn(0, 0, 0, 0);
            if combined.is_null() {
                return Err("Could not allocate window region".into());
            }

            let mut has_area = false;
            for region in regions {
                let left = region.x.clamp(0.0, WIDTH);
                let top = region.y.clamp(0.0, HEIGHT);
                let right = (region.x + region.width).clamp(0.0, WIDTH);
                let bottom = (region.y + region.height).clamp(0.0, HEIGHT);
                if left >= right || top >= bottom {
                    continue;
                }
                let rect = CreateRectRgn(
                    offset_x + (left * scale).floor() as i32,
                    offset_y + (top * scale).floor() as i32,
                    offset_x + (right * scale).ceil() as i32,
                    offset_y + (bottom * scale).ceil() as i32,
                );
                if rect.is_null() {
                    DeleteObject(combined);
                    return Err("Could not allocate hit rectangle".into());
                }
                let result = CombineRgn(combined, combined, rect, RGN_OR);
                DeleteObject(rect);
                if result == 0 {
                    DeleteObject(combined);
                    return Err("Could not combine hit rectangles".into());
                }
                has_area = true;
            }

            if !has_area {
                DeleteObject(combined);
                return Err("Hit rectangles do not intersect the window".into());
            }
            if let Some(hole) = hole {
                // Region coordinates are window-relative physical pixels. The
                // target follows the arm across window moves; on DPI changes
                // the stored logical position is projected again. The hole
                // has a constant two-physical-pixel radius.
                let x = offset_x + (hole.x * scale).round() as i32;
                let y = offset_y + (hole.y * scale).round() as i32;
                let cutout = CreateEllipticRgn(x - 2, y - 2, x + 3, y + 3);
                if cutout.is_null() {
                    DeleteObject(combined);
                    return Err("Could not allocate contact point region".into());
                }
                let result = CombineRgn(combined, combined, cutout, RGN_DIFF);
                DeleteObject(cutout);
                if result == 0 {
                    DeleteObject(combined);
                    return Err("Could not exclude contact point from window region".into());
                }
            }
            if SetWindowRgn(hwnd, combined, 1) == 0 {
                DeleteObject(combined);
                return Err("Could not apply window region".into());
            }
            // Windows owns the region after a successful SetWindowRgn call.
        }
        Ok(())
    }

    pub fn move_window(
        window: &WebviewWindow,
        position: PhysicalPosition<i32>,
    ) -> Result<(), String> {
        let result = unsafe {
            SetWindowPos(
                hwnd(window)?,
                null_mut(),
                position.x,
                position.y,
                0,
                0,
                SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE,
            )
        };
        if result == 0 {
            return Err("Could not move window".into());
        }
        Ok(())
    }

    pub fn set_topmost(window: &WebviewWindow, enabled: bool) -> Result<(), String> {
        let after = if enabled {
            HWND_TOPMOST
        } else {
            HWND_NOTOPMOST
        };
        let result = unsafe {
            SetWindowPos(
                hwnd(window)?,
                after,
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
            )
        };
        if result == 0 {
            return Err("Could not change window stacking".into());
        }
        Ok(())
    }

    pub fn is_topmost(window: &WebviewWindow) -> Result<bool, String> {
        let style = unsafe { GetWindowLongPtrW(hwnd(window)?, GWL_EXSTYLE) };
        Ok(style & WS_EX_TOPMOST as isize != 0)
    }
}

#[cfg(windows)]
pub use windows::*;

#[cfg(not(windows))]
pub fn set_regions_at_scale(
    _window: &WebviewWindow,
    _regions: &[HitRegion],
    _scale: f64,
    _hole: Option<HitHole>,
) -> Result<(), String> {
    Ok(())
}

#[cfg(not(windows))]
pub fn move_window(window: &WebviewWindow, position: PhysicalPosition<i32>) -> Result<(), String> {
    window
        .set_position(position)
        .map_err(|error| error.to_string())
}

#[cfg(not(windows))]
pub fn set_topmost(window: &WebviewWindow, enabled: bool) -> Result<(), String> {
    window
        .set_always_on_top(enabled)
        .map_err(|error| error.to_string())
}

#[cfg(not(windows))]
pub fn is_topmost(window: &WebviewWindow) -> Result<bool, String> {
    window.is_always_on_top().map_err(|error| error.to_string())
}
