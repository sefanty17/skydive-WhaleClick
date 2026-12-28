#![cfg(all(windows, feature = "chain-check"))]
//! Evidence capture for chain checks: only captures this app's own WebView2
//! content via CapturePreview. It never captures the desktop, the mouse, or
//! any other window, and it never logs phase, paths, bytes, or user input.

use std::{
    ffi::OsStr,
    io::Write,
    path::{Component, Path, PathBuf, Prefix},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::WebviewWindow;
use tokio::sync::oneshot;
use webview2_com::{
    CapturePreviewCompletedHandler,
    Microsoft::Web::WebView2::Win32::COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG,
};
use windows::Win32::{
    Foundation::HGLOBAL,
    System::Com::{
        IStream, StructuredStorage::CreateStreamOnHGlobal, STREAM_SEEK_END, STREAM_SEEK_SET,
    },
};

const MIN_PNG_BYTES: u64 = 24;
const MAX_PNG_BYTES: u64 = 8 * 1024 * 1024;
const MAX_CAPTURES: u64 = 300;
const CAPTURE_TIMEOUT_MS: u64 = 1500;
const PNG_SIGNATURE: &[u8] = b"\x89PNG\r\n\x1a\n";
const EVIDENCE_SUBDIR: [&str; 3] = ["验收", "原型-v0.5.0", "pet"];

static NEXT_SEQ: AtomicU64 = AtomicU64::new(1);

type Completion = Arc<Mutex<Option<oneshot::Sender<bool>>>>;

fn complete(completion: &Completion, saved: bool) {
    if let Ok(mut slot) = completion.lock() {
        if let Some(sender) = slot.take() {
            let _ = sender.send(saved);
        }
    }
}

fn is_d_disk(path: &Path) -> bool {
    match path.components().next() {
        Some(Component::Prefix(prefix)) => match prefix.kind() {
            Prefix::Disk(letter) | Prefix::VerbatimDisk(letter) => {
                letter.eq_ignore_ascii_case(&b'd')
            }
            _ => false,
        },
        _ => false,
    }
}

fn under_expected_project(path: &Path) -> bool {
    let mut components = path.components().rev();
    matches!(
        components.next(),
        Some(Component::Normal(name)) if name == OsStr::new("高互动桌宠")
    ) && matches!(
        components.next(),
        Some(Component::Normal(name)) if name == OsStr::new("personal_vibe")
    )
}

fn resolve_evidence_folder() -> std::io::Result<PathBuf> {
    let project = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .canonicalize()?;
    if !is_d_disk(&project) || !under_expected_project(&project) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "Invalid evidence project root",
        ));
    }
    let folder = EVIDENCE_SUBDIR
        .iter()
        .fold(project.clone(), |path, part| path.join(part));
    std::fs::create_dir_all(&folder)?;
    let folder = folder.canonicalize()?;
    if !is_d_disk(&folder) || folder == project || !folder.starts_with(&project) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "Invalid evidence folder",
        ));
    }
    Ok(folder)
}

fn valid_file_name(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with('.')
        && !name.chars().any(|c| {
            matches!(
                c,
                '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|' | '\0'
            ) || c.is_control()
        })
}

fn read_png(stream: &IStream) -> Option<Vec<u8>> {
    unsafe {
        let mut length = 0u64;
        stream.Seek(0, STREAM_SEEK_END, Some(&mut length)).ok()?;
        if !(MIN_PNG_BYTES..=MAX_PNG_BYTES).contains(&length) {
            return None;
        }
        stream.Seek(0, STREAM_SEEK_SET, None).ok()?;
        let mut bytes = vec![0u8; length as usize];
        let mut read = 0u32;
        stream
            .Read(
                bytes.as_mut_ptr().cast(),
                bytes.len() as u32,
                Some(&mut read),
            )
            .ok()
            .ok()?;
        if read as usize != bytes.len() || !bytes.starts_with(PNG_SIGNATURE) {
            return None;
        }
        Some(bytes)
    }
}

fn save_png(filename: &str, bytes: &[u8]) -> std::io::Result<()> {
    if !valid_file_name(filename) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "Invalid evidence file name",
        ));
    }
    let folder = resolve_evidence_folder()?;
    let target = folder.join(filename);
    if target.parent() != Some(folder.as_path()) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "Invalid evidence target",
        ));
    }
    // Preserve any prior evidence rather than overwrite it.
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&target)?;
    file.write_all(bytes)
}

fn build_filename(seq: u64, phase: &'static str, x: i32, y: i32) -> String {
    let millis = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0);
    format!("{}-{}-{}-{}-{}.png", millis, seq, phase, x, y)
}

fn begin_capture(
    webview: tauri::webview::PlatformWebview,
    filename: String,
    completion: Completion,
) -> windows::core::Result<()> {
    unsafe {
        let core = webview.controller().CoreWebView2()?;
        let stream = CreateStreamOnHGlobal(HGLOBAL::default(), true)?;
        let reader = stream.clone();
        let handler = CapturePreviewCompletedHandler::create(Box::new(move |result| {
            if let Some(bytes) = result.ok().and_then(|_| read_png(&reader)) {
                // The WebView2 callback owns the COM stream. Only ordinary
                // bytes leave its UI thread; disk access happens separately.
                let completion = completion.clone();
                std::thread::spawn(move || {
                    let wanted = completion
                        .lock()
                        .ok()
                        .and_then(|slot| slot.as_ref().map(|sender| !sender.is_closed()))
                        .unwrap_or(false);
                    if wanted {
                        complete(&completion, save_png(&filename, &bytes).is_ok());
                    }
                });
            } else {
                complete(&completion, false);
            }
            Ok(())
        }));
        core.CapturePreview(
            COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG,
            &stream,
            &handler,
        )?;
    }
    Ok(())
}

#[tauri::command]
pub async fn chain_snapshot(window: WebviewWindow, phase: String) -> bool {
    if window.label() != "main" {
        return false;
    }
    let phase_name: &'static str = match phase.as_str() {
        "ready" => "ready",
        "entrance" => "entrance",
        "moving" => "moving",
        "swing" => "swing",
        "touching" => "touching",
        "recovering" => "recovering",
        "done" => "done",
        _ => return false,
    };
    let Ok(seq) = NEXT_SEQ.fetch_update(Ordering::AcqRel, Ordering::Acquire, |current| {
        if current <= MAX_CAPTURES {
            Some(current + 1)
        } else {
            None
        }
    }) else {
        return false;
    };

    let (sender, receiver) = oneshot::channel::<bool>();
    let completion: Completion = Arc::new(Mutex::new(Some(sender)));
    let callback = completion.clone();
    let callback_for_schedule = completion.clone();
    let position_window = window.clone();

    let scheduled = window.with_webview(move |platform_webview| {
        let outer = match position_window.outer_position() {
            Ok(position) => position,
            Err(_) => {
                complete(&callback_for_schedule, false);
                return;
            }
        };
        let filename = build_filename(seq, phase_name, outer.x, outer.y);
        if begin_capture(
            platform_webview,
            filename,
            callback_for_schedule.clone(),
        )
        .is_err()
        {
            complete(&callback_for_schedule, false);
        }
    });

    if scheduled.is_err() {
        complete(&callback, false);
        return false;
    }

    matches!(
        tokio::time::timeout(Duration::from_millis(CAPTURE_TIMEOUT_MS), receiver).await,
        Ok(Ok(true))
    )
}