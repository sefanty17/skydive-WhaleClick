use std::{
    mem::size_of,
    process,
    sync::OnceLock,
};

use windows_sys::Win32::{
    Foundation::{HWND, RECT},
    Graphics::{
        Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED},
        Gdi::{
            GetMonitorInfoW, GetWindowRgnBox, MonitorFromWindow, MONITORINFO,
            MONITOR_DEFAULTTONULL, SIMPLEREGION,
        },
    },
    UI::{
        Input::KeyboardAndMouse::IsWindowEnabled,
        WindowsAndMessaging::{
            GetAncestor, GetClassNameW, GetForegroundWindow, GetWindow, GetWindowLongW,
            GetWindowRect, GetWindowThreadProcessId, IsIconic, IsWindow, IsWindowVisible, GA_ROOT,
            GW_HWNDPREV, GWL_EXSTYLE, WS_EX_LAYERED, WS_EX_TRANSPARENT,
        },
    },
};

struct Config {
    root: isize,
    pid: u32,
    buttons: [isize; 3],
}

static CONFIG: OnceLock<Config> = OnceLock::new();

fn digits(s: &str) -> bool {
    !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit())
}

fn parse_hwnd(s: &str) -> Option<isize> {
    if !digits(s) || s.starts_with('0') {
        return None;
    }
    let v = s.parse::<isize>().ok()?;
    (v > 0).then_some(v)
}

fn parse_pid(s: &str) -> Option<u32> {
    if !digits(s) || s.starts_with('0') {
        return None;
    }
    let v = s.parse::<u32>().ok()?;
    (v > 0).then_some(v)
}

fn parse_buttons(s: &str) -> Option<[isize; 3]> {
    let mut it = s.split(',');
    let a = parse_hwnd(it.next()?)?;
    let b = parse_hwnd(it.next()?)?;
    let c = parse_hwnd(it.next()?)?;
    if it.next().is_some() || a == b || a == c || b == c {
        return None;
    }
    Some([a, b, c])
}

fn load_config() -> Option<Config> {
    let root = parse_hwnd(&std::env::var("PERCH_QA_HWND").ok()?)?;
    let pid = parse_pid(&std::env::var("PERCH_QA_PID").ok()?)?;
    let buttons = parse_buttons(&std::env::var("PERCH_QA_BUTTONS").ok()?)?;
    Some(Config { root, pid, buttons })
}

fn config() -> Option<&'static Config> {
    if let Some(c) = CONFIG.get() {
        return Some(c);
    }
    let c = load_config()?;
    let _ = CONFIG.set(c);
    CONFIG.get()
}

fn pid_of(h: HWND) -> u32 {
    let mut p = 0u32;
    if unsafe { GetWindowThreadProcessId(h, &mut p) } == 0 {
        return 0;
    }
    p
}

fn cloaked(h: HWND) -> Option<bool> {
    let mut v = 0u32;
    let hr = unsafe {
        DwmGetWindowAttribute(
            h,
            DWMWA_CLOAKED as u32,
            (&mut v as *mut u32).cast(),
            size_of::<u32>() as u32,
        )
    };
    (hr >= 0).then_some(v != 0)
}

fn rect(h: HWND) -> Option<RECT> {
    let mut r = RECT {
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
    };
    (unsafe { GetWindowRect(h, &mut r) } != 0).then_some(r)
}

fn same_rect(a: &RECT, b: &RECT) -> bool {
    a.left == b.left && a.top == b.top && a.right == b.right && a.bottom == b.bottom
}

fn intersects(a: &RECT, b: &RECT) -> bool {
    a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom
}

fn is_button(h: HWND) -> bool {
    let mut buf = [0u16; 32];
    let n = unsafe { GetClassNameW(h, buf.as_mut_ptr(), buf.len() as i32) };
    n == 6
        && buf[..6]
            .iter()
            .zip(b"Button".iter().copied())
            .all(|(&c, w)| c <= 0x7f && (c as u8).eq_ignore_ascii_case(&w))
}

fn window_ok(root: HWND, cfg: &Config, r: &RECT) -> bool {
    if cfg.pid == process::id()
        || pid_of(root) != cfg.pid
        || unsafe { IsWindow(root) } == 0
        || unsafe { IsWindowVisible(root) } == 0
        || unsafe { IsWindowEnabled(root) } == 0
        || unsafe { IsIconic(root) } != 0
        || unsafe { GetAncestor(root, GA_ROOT) } != root
        || cloaked(root) != Some(false)
    {
        return false;
    }
    let style = unsafe { GetWindowLongW(root, GWL_EXSTYLE) } as u32;
    if style & (WS_EX_LAYERED | WS_EX_TRANSPARENT) != 0 {
        return false;
    }
    let mut box_rect = RECT {
        left: 0,
        top: 0,
        right: 0,
        bottom: 0,
    };
    let kind = unsafe { GetWindowRgnBox(root, &mut box_rect) };
    if kind != 0
        && (kind != SIMPLEREGION
            || box_rect.left != 0
            || box_rect.top != 0
            || box_rect.right != r.right - r.left
            || box_rect.bottom != r.bottom - r.top)
    {
        return false;
    }
    let mut info = MONITORINFO::default();
    info.cbSize = size_of::<MONITORINFO>() as u32;
    let mon = unsafe { MonitorFromWindow(root, MONITOR_DEFAULTTONULL) };
    if mon.is_null()
        || unsafe { GetMonitorInfoW(mon, &mut info) } == 0
        || (info.dwFlags & 1) == 0
        || !same_rect(r, &info.rcMonitor)
    {
        return false;
    }
    true
}

fn z_ok(root: HWND, cfg: &Config, r: &RECT) -> bool {
    let own = process::id();
    let mut cur = unsafe { GetWindow(root, GW_HWNDPREV) };
    let mut steps = 0usize;
    while !cur.is_null() {
        if steps >= 1024 {
            return false;
        }
        let p = pid_of(cur);
        if p != own
            && p != cfg.pid
            && unsafe { IsWindowVisible(cur) } != 0
            && unsafe { IsIconic(cur) } == 0
            && !cloaked(cur).unwrap_or(false)
        {
            let Some(cr) = rect(cur) else { return false; };
            if intersects(r, &cr) {
                return false;
            }
        }
        cur = unsafe { GetWindow(cur, GW_HWNDPREV) };
        steps += 1;
    }
    true
}

fn foreground_ok(root: HWND, cfg: &Config) -> bool {
    let fg = unsafe { GetForegroundWindow() };
    !fg.is_null()
        && (fg == root || pid_of(fg) == process::id()
            || (cfg.buttons.contains(&(fg as isize))
                && pid_of(fg) == cfg.pid
                && unsafe { GetAncestor(fg, GA_ROOT) } == root
                && is_button(fg)))
}

fn scene_with(root: HWND, cfg: &Config) -> bool {
    if cfg.pid == process::id() || root.is_null() || pid_of(root) != cfg.pid {
        return false;
    }
    let Some(r) = rect(root) else { return false };
    window_ok(root, cfg, &r) && z_ok(root, cfg, &r) && foreground_ok(root, cfg)
}

pub fn scene(hwnd: isize) -> bool {
    if hwnd <= 0 {
        return false;
    }
    let Some(cfg) = config() else { return false };
    if cfg.root != hwnd {
        return false;
    }
    scene_with(hwnd as HWND, cfg)
}
