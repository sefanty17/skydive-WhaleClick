#![cfg_attr(windows, windows_subsystem = "windows")]

mod bridge;
mod session;
mod capture;
mod ink;
mod native;
mod selection;
mod sight;
#[cfg(feature = "chain-check")]
mod chain_check;
#[cfg(feature = "chain-check")]
mod chain_evidence;
#[cfg(all(feature = "chain-check", feature = "smoke-test"))]
compile_error!("Use a single isolated acceptance profile");
mod watch;
mod watch_native;
#[cfg(all(windows, test))]
mod watch_test;

use serde::Deserialize;
use std::{path::PathBuf, sync::Mutex};
use tauri::{
    Manager, Monitor, PhysicalPosition, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
};

const WIDTH: f64 = 388.0;
const HEIGHT: f64 = 360.0;
const MARGIN: f64 = 24.0;

#[derive(Clone, Deserialize)]
struct HitRegion {
    x: f64,
    y: f64,
    width: f64,
    height: f64,
}

#[derive(Clone, Default)]
struct RegionState {
    regions: Vec<HitRegion>,
    hole: Option<native::HitHole>,
}

#[derive(Default)]
struct HitRegions(Mutex<RegionState>);

#[cfg(feature = "chain-check")]
static CHAIN_EPOCH: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);

#[cfg(feature = "chain-check")]
#[tauri::command]
fn chain_ready(sight: State<'_, sight::SightState>) -> bool {
    let epoch = CHAIN_EPOCH.load(std::sync::atomic::Ordering::Acquire);
    epoch != 0 && sight.target_hwnd(epoch).is_some_and(chain_check::scene)
}

struct SightStatusTitle {
    title: bool,
    last: Option<Mutex<String>>,
}

impl SightStatusTitle {
    fn configured() -> Self {
        let enabled = cfg!(all(windows, not(feature = "smoke-test"), not(test)))
            && std::env::var_os("PERCH_SIGHT_STATUS").as_deref() == Some(std::ffi::OsStr::new("1"));
        Self {
            title: enabled,
            last: enabled.then(|| Mutex::new(String::new())),
        }
    }

    fn update(&self, window: &WebviewWindow, status: &str) {
        let Some(last) = &self.last else {
            return;
        };
        if let Ok(mut last) = last.lock() {
            if last.as_str() == status {
                return;
            }
            #[cfg(all(
                windows,
                feature = "chain-check",
                not(feature = "smoke-test"),
                not(test)
            ))]
            eprintln!("PERCH_QA_SIGHT {status}");
            if !self.title || window.set_title(&format!("Perch [{status}]")).is_ok() {
                *last = status.to_owned();
            }
        }
    }
}

#[tauri::command]
fn sight_poll(
    window: WebviewWindow,
    state: State<'_, sight::SightState>,
    diagnostic: State<'_, SightStatusTitle>,
) -> Result<sight::SightPoll, String> {
    let result = sight::sight_poll(state);
    #[cfg(feature = "chain-check")]
    CHAIN_EPOCH.store(
        result.as_ref().ok().filter(|p| p.status_label().starts_with("READY ")).map_or(0, |p| p.epoch()),
        std::sync::atomic::Ordering::Release,
    );
    if diagnostic.last.is_some() {
        let status = result
            .as_ref()
            .map(|poll| poll.status_label())
            .unwrap_or_else(|_| "WAIT_CAPTURE".to_owned());
        diagnostic.update(&window, &status);
    }
    result
}

#[tauri::command]
fn sight_stop(
    window: WebviewWindow,
    state: State<'_, sight::SightState>,
    diagnostic: State<'_, SightStatusTitle>,
) {
    sight::sight_stop(state);
    diagnostic.update(&window, "PAUSED");
}

#[tauri::command]
fn set_hit_regions(
    window: WebviewWindow,
    regions: Vec<HitRegion>,
    current: State<'_, HitRegions>,
) -> Result<(), String> {
    if regions.is_empty() || regions.len() > 256 {
        return Err("Expected between 1 and 256 hit regions".into());
    }
    for region in &regions {
        if ![region.x, region.y, region.width, region.height]
            .iter()
            .all(|number| number.is_finite())
            || region.width <= 0.0
            || region.height <= 0.0
        {
            return Err("Invalid hit region".into());
        }
    }

    let hole = current.0.lock().map_err(|error| error.to_string())?.hole;
    native::set_regions(&window, &regions, hole)?;
    current.0.lock().map_err(|error| error.to_string())?.regions = regions;
    Ok(())
}

#[tauri::command]
fn return_home(window: WebviewWindow) -> Result<(), String> {
    let monitor = window
        .current_monitor()
        .map_err(|error| error.to_string())?
        .or(window
            .primary_monitor()
            .map_err(|error| error.to_string())?)
        .ok_or("No monitor available")?;
    position_home(&window, &monitor)
}

#[tauri::command]
fn set_pet_topmost(window: WebviewWindow, enabled: bool) -> Result<(), String> {
    native::set_topmost(&window, enabled)
}

#[tauri::command]
fn get_pet_topmost(window: WebviewWindow) -> Result<bool, String> {
    native::is_topmost(&window)
}

#[tauri::command]
async fn set_chat_focus(window: WebviewWindow, enabled: bool) -> Result<(), String> {
    let enabled = enabled && !cfg!(feature = "smoke-test");
    window
        .set_focusable(enabled)
        .map_err(|error| error.to_string())?;
    if enabled {
        if let Err(error) = window.set_focus() {
            let _ = window.set_focusable(false);
            return Err(error.to_string());
        }
    }
    Ok(())
}

#[tauri::command]
fn body_passthrough(
    window: WebviewWindow,
    enabled: bool,
    x: Option<i32>,
    y: Option<i32>,
    state: State<'_, HitRegions>,
) -> Result<(), String> {
    if cfg!(feature = "smoke-test") {
        return Ok(());
    }
    let current = state.0.lock().map_err(|error| error.to_string())?.clone();
    if enabled {
        let x = x.ok_or("缺少触达点坐标")?;
        let y = y.ok_or("缺少触达点坐标")?;
        let hole = native::local_hit_hole(&window, x, y)?;
        native::set_regions(&window, &current.regions, Some(hole))?;
        if current.hole.is_none() {
            if let Err(error) = window.set_ignore_cursor_events(true) {
                let _ = native::set_regions(&window, &current.regions, None);
                return Err(error.to_string());
            }
        }
        state.0.lock().map_err(|error| error.to_string())?.hole = Some(hole);
        return Ok(());
    }

    // Restore the region even if the independent cursor-events call fails.
    let cursor = window
        .set_ignore_cursor_events(false)
        .map_err(|error| error.to_string());
    let region = native::set_regions(&window, &current.regions, None);
    if region.is_ok() {
        state.0.lock().map_err(|error| error.to_string())?.hole = None;
    }
    cursor.and(region)
}

#[cfg(all(windows, not(feature = "smoke-test")))]
fn exclude_pet_from_capture(window: &WebviewWindow) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        SetWindowDisplayAffinity, WDA_EXCLUDEFROMCAPTURE,
    };

    if let Ok(handle) = window.hwnd() {
        let excluded = unsafe { SetWindowDisplayAffinity(handle.0 as _, WDA_EXCLUDEFROMCAPTURE) };
        sight::register_pet_window(handle.0 as isize, excluded != 0);
        if excluded == 0 {
            eprintln!("Could not exclude Perch from window capture.");
        }
    }
}

fn home_position(monitor: &Monitor) -> PhysicalPosition<i32> {
    let work_area = monitor.work_area();
    let scale = monitor.scale_factor();
    let margin = (MARGIN * scale).ceil() as i32;
    let width = (WIDTH * scale).ceil() as i32;
    let height = (HEIGHT * scale).ceil() as i32;
    let x = work_area.position.x + (work_area.size.width as i32 - width - margin).max(0);
    let y = work_area.position.y + (work_area.size.height as i32 - height - margin).max(0);
    PhysicalPosition::new(x, y)
}

fn position_home(window: &WebviewWindow, monitor: &Monitor) -> Result<(), String> {
    native::move_window(window, home_position(monitor))
}

fn webview_data_directory() -> std::io::Result<PathBuf> {
    let executable = std::env::current_exe()?;
    let default = executable.with_file_name("perch-webview-data");
    let directory = std::env::var_os("WEBVIEW2_USER_DATA_FOLDER")
        .map(PathBuf::from)
        .filter(|path| {
            path.is_absolute()
                && path
                    .components()
                    .next()
                    .map(|prefix| prefix.as_os_str().to_string_lossy().to_ascii_lowercase())
                    == default
                        .components()
                        .next()
                        .map(|prefix| prefix.as_os_str().to_string_lossy().to_ascii_lowercase())
        })
        .unwrap_or(default);
    std::fs::create_dir_all(&directory)?;
    Ok(directory)
}

fn main() {
    let data_directory =
        webview_data_directory().expect("Could not create Perch webview data directory");
    #[cfg(windows)]
    std::env::set_var("WEBVIEW2_USER_DATA_FOLDER", &data_directory);

    let result = tauri::Builder::default()
        .manage(HitRegions::default())
        .manage(session::SessionState::default())
        .manage(ink::InkLayer::default())
        .manage(watch::WatchState::default())
        .manage(sight::SightState::default())
        .manage(SightStatusTitle::configured())
        .invoke_handler(ink::scope_commands(tauri::generate_handler![
            ink::present_ink,
            ink::ink_ready,
            session::session_is_native,
            session::session_attach,
            session::session_native_input,
            session::session_send,
            session::session_listen,
            session::session_live_text,
            session::session_stop,
            session::session_contact,
            set_hit_regions,
            return_home,
            set_pet_topmost,
            get_pet_topmost,
            set_chat_focus,
            body_passthrough,
            selection::read_selection,
            bridge::connect_agent,
            watch::watch_start,
            watch::watch_poll,
            watch::watch_stop,
            sight_poll,
            sight_stop,
            #[cfg(feature = "chain-check")]
            chain_ready,
            #[cfg(feature = "chain-check")]
            chain_evidence::chain_snapshot,
        ]))
        .setup(move |app| {
            let monitor = app.primary_monitor()?;
            let mut builder =
                WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                    .title("Perch")
                    .inner_size(WIDTH, HEIGHT)
                    .resizable(false)
                    .maximizable(false)
                    .minimizable(false)
                    .decorations(false)
                    .shadow(false)
                    .transparent(true)
                    .always_on_top(!cfg!(feature = "smoke-test"))
                    .skip_taskbar(true)
                    .focused(false)
                    .focusable(false)
                    .visible(!cfg!(feature = "smoke-test"))
                    .data_directory(data_directory);

            #[cfg(not(any(feature = "smoke-test", feature = "chain-check")))]
            {
                builder = builder.on_page_load(|window, event| {
                    if event.event() == tauri::webview::PageLoadEvent::Started {
                        window.state::<session::SessionState>().detach();
                    }
                });
            }

            #[cfg(feature = "chain-check")]
            {
                if std::env::var("PERCH_CHAIN_EVIDENCE").as_deref() != Ok("1") {
                    return Err(std::io::Error::other("Chain fixture not armed").into());
                }
                builder = builder
                    .initialization_script(include_str!("../../scripts/chain-check.js"))
                    .on_page_load(|_, event| eprintln!("PERCH_CHAIN_PAGE={:?}", event.event()));
            }

            // The integration test runs the same embedded frontend without showing a window.
            #[cfg(feature = "smoke-test")]
            {
                let check_ink = std::env::var("PERCH_CHECK_INK").as_deref() == Ok("1");
                let script = if check_ink {
                    include_str!("../../scripts/check-ink-hidden.js")
                } else {
                    include_str!("../../scripts/hidden-check.js")
                };
                builder = builder
                    .on_page_load(|_, event| eprintln!("Test navigation: {:?}", event.event()))
                    .initialization_script(format!(
                        "window.__perchSmokeTest = true;\nwindow.__perchCheckSession = {};\n{}",
                        std::env::var("PERCH_CHECK_SESSION").ok().as_deref() == Some("1"),
                        script
                    ))
                    .on_document_title_changed(move |window, title| {
                        eprintln!("Test page: {title}");
                        if check_ink && title == "perch-ink-check-passed" {
                            println!("PASS: hidden ink -> first paint -> clear -> redraw -> close");
                            let _ = window.close();
                        } else if !check_ink && title == "perch-check-passed" {
                            println!("PASS: stdio -> Tauri -> WebView2 -> card -> point -> close");
                            let _ = window.close();
                        }
                    });
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_secs(50));
                    eprintln!("Hidden WebView2 did not finish the interaction in time.");
                    std::process::exit(1);
                });
            }
            if let Some(monitor) = &monitor {
                let position = home_position(monitor).to_logical::<f64>(monitor.scale_factor());
                builder = builder.position(position.x, position.y);
            }

            #[cfg(feature = "smoke-test")]
            let ready = {
                let (tx, rx) = std::sync::mpsc::channel();
                std::thread::spawn(move || {
                    if let Err(std::sync::mpsc::RecvTimeoutError::Timeout) =
                        rx.recv_timeout(std::time::Duration::from_secs(25))
                    {
                        eprintln!("Hidden WebView2 timed out before window creation.");
                        std::process::exit(42);
                    }
                });
                tx
            };
            let window = builder.build()?;
            #[cfg(feature = "chain-check")]
            eprintln!("PERCH_CHAIN_WINDOW=CREATED");
            #[cfg(all(windows, not(feature = "smoke-test")))]
            exclude_pet_from_capture(&window);
            #[cfg(feature = "smoke-test")]
            let _ = ready.send(());

            if let Some(monitor) = &monitor {
                position_home(&window, monitor)?;
            }

            let pet = window.clone();
            window.on_window_event(move |event| {
                if let tauri::WindowEvent::Destroyed = event {
                    pet.state::<session::SessionState>().stop_all();
                    pet.state::<watch::WatchState>().stop_all();
                    pet.state::<sight::SightState>().stop_all();
                    return;
                }
                if let tauri::WindowEvent::ScaleFactorChanged { scale_factor, .. } = event {
                    let state = pet.state::<HitRegions>();
                    let current = match state.0.lock() {
                        Ok(current) => current.clone(),
                        Err(error) => {
                            eprintln!("Cannot read hit regions: {error}");
                            return;
                        }
                    };
                    if !current.regions.is_empty() {
                        if let Err(error) =
                            native::set_regions_at_scale(&pet, &current.regions, *scale_factor, current.hole)
                        {
                            eprintln!("Cannot update hit regions after DPI change: {error}");
                        }
                    }
                }
            });
            #[cfg(feature = "smoke-test")]
            eprintln!("Window initialized");
            Ok(())
        })
        .run(tauri::generate_context!());
    result.expect("Could not run Perch");
}
