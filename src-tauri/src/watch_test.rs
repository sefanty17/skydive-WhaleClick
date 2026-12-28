//! Windows integration test against a hidden, process-owned native editor.

use crate::{watch::Snapshot, watch_native::NativeWatch};
use std::{
    mem::zeroed,
    ptr::{null, null_mut},
    sync::mpsc::{self, RecvTimeoutError, Sender},
    thread::{self, JoinHandle},
    time::Duration,
};
use windows_sys::Win32::{
    Foundation::{FreeLibrary, GetLastError, HMODULE, HWND},
    System::LibraryLoader::{LoadLibraryExW, LOAD_LIBRARY_SEARCH_SYSTEM32},
    UI::{
        Controls::{EM_GETSEL, EM_SETSEL},
        WindowsAndMessaging::{
            CreateWindowExW, DestroyWindow, DispatchMessageW, GetWindowTextLengthW, GetWindowTextW,
            IsWindowVisible, PeekMessageW, SendMessageW, ES_MULTILINE, ES_NOHIDESEL, MSG,
            PM_REMOVE, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_POPUP,
        },
    },
};

const DOCUMENT: &str = "首段 alpha 共同词 次段 beta 短语 结尾";
const FIRST: &str = "首段 alpha 共同词";
const SECOND: &str = "共同词 次段 beta 短语 结尾";

fn wide(text: &str) -> Vec<u16> {
    text.encode_utf16().chain(std::iter::once(0)).collect()
}

fn span(text: &str) -> (usize, usize) {
    let start = DOCUMENT.find(text).expect("fixture text must exist");
    let offset = DOCUMENT[..start].encode_utf16().count();
    (offset, offset + text.encode_utf16().count())
}

// Keep the RichEdit class loaded until after its HWND has been destroyed.
struct RichEditLibrary(HMODULE);

impl Drop for RichEditLibrary {
    fn drop(&mut self) {
        unsafe { FreeLibrary(self.0) };
    }
}

struct HiddenEdit {
    hwnd: isize,
    stop: Sender<()>,
    worker: Option<JoinHandle<()>>,
}

impl HiddenEdit {
    fn spawn(rich_edit: bool) -> Result<Self, String> {
        let (created, ready) = mpsc::channel();
        let (stop, stopped) = mpsc::channel();
        let worker = thread::spawn(move || {
            let _library = if rich_edit {
                let name = wide("Msftedit.dll");
                let library = unsafe {
                    LoadLibraryExW(name.as_ptr(), null_mut(), LOAD_LIBRARY_SEARCH_SYSTEM32)
                };
                if library.is_null() {
                    let _ = created.send(Err(format!("cannot load system RichEdit: {}", unsafe {
                        GetLastError()
                    })));
                    return;
                }
                Some(RichEditLibrary(library))
            } else {
                None
            };

            let class = wide(if rich_edit { "RICHEDIT50W" } else { "Edit" });
            let text = wide(DOCUMENT);
            // This editor is never shown or focused. Its only input is its own EM_SETSEL.
            let hwnd = unsafe {
                CreateWindowExW(
                    WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW,
                    class.as_ptr(),
                    text.as_ptr(),
                    WS_POPUP | ((ES_MULTILINE | ES_NOHIDESEL) as u32),
                    0,
                    0,
                    480,
                    120,
                    null_mut(),
                    null_mut(),
                    null_mut(),
                    null(),
                )
            };
            if hwnd.is_null() {
                let _ = created.send(Err(format!("cannot create hidden edit: {}", unsafe {
                    GetLastError()
                })));
                return;
            }

            if created.send(Ok(hwnd as isize)).is_ok() {
                let mut message: MSG = unsafe { zeroed() };
                loop {
                    // UI Automation and SendMessage use this editor's dedicated GUI thread.
                    while unsafe { PeekMessageW(&mut message, null_mut(), 0, 0, PM_REMOVE) } != 0 {
                        unsafe { DispatchMessageW(&message) };
                    }
                    match stopped.recv_timeout(Duration::from_millis(5)) {
                        Ok(()) | Err(RecvTimeoutError::Disconnected) => break,
                        Err(RecvTimeoutError::Timeout) => {}
                    }
                }
            }
            assert_ne!(unsafe { DestroyWindow(hwnd) }, 0, "destroy test edit");
        });

        match ready.recv() {
            Ok(Ok(hwnd)) => Ok(Self {
                hwnd,
                stop,
                worker: Some(worker),
            }),
            outcome => {
                let _ = worker.join();
                match outcome {
                    Ok(Err(error)) => Err(error),
                    _ => Err("hidden edit thread failed during setup".into()),
                }
            }
        }
    }

    fn handle(&self) -> HWND {
        self.hwnd as HWND
    }

    fn assert_hidden(&self) {
        assert_eq!(unsafe { IsWindowVisible(self.handle()) }, 0);
    }

    fn text(&self) -> String {
        let length = unsafe { GetWindowTextLengthW(self.handle()) } as usize;
        let mut buffer = vec![0u16; length + 1];
        let read =
            unsafe { GetWindowTextW(self.handle(), buffer.as_mut_ptr(), buffer.len() as i32) }
                as usize;
        String::from_utf16(&buffer[..read]).expect("fixture text is UTF-16")
    }

    fn selection(&self) -> (usize, usize) {
        let mut start = 0u32;
        let mut end = 0u32;
        unsafe {
            SendMessageW(
                self.handle(),
                EM_GETSEL,
                (&mut start as *mut u32) as usize,
                (&mut end as *mut u32) as isize,
            )
        };
        (start as usize, end as usize)
    }

    fn select(&self, text: &str) {
        let (start, end) = span(text);
        unsafe { SendMessageW(self.handle(), EM_SETSEL, start, end as isize) };
        assert_eq!(
            self.selection(),
            (start, end),
            "native test setup selection"
        );
    }
}

impl Drop for HiddenEdit {
    fn drop(&mut self) {
        let _ = self.stop.send(());
        if let Some(worker) = self.worker.take() {
            if worker.join().is_err() && !thread::panicking() {
                panic!("hidden edit thread failed during cleanup");
            }
        }
    }
}

fn current(watch: &mut NativeWatch) -> Snapshot {
    watch
        .read()
        .expect("UIA selection read failed")
        .expect("expected UIA selection")
}

// A fallback is allowed only when the first hidden control cannot expose a selection via UIA.
// Once it exposes one, subsequent invariant failures must fail the test.
fn exercise(rich_edit: bool) -> Result<(), String> {
    let fixture = HiddenEdit::spawn(rich_edit)?;
    fixture.assert_hidden();
    assert_eq!(fixture.text(), DOCUMENT);
    fixture.select(FIRST);

    let mut watch = NativeWatch::for_test(fixture.hwnd)?;
    let first = watch
        .read()?
        .ok_or("hidden editor did not expose the initial selection via UIA")?;
    assert!(first.selected);
    assert_eq!(first.text, FIRST);
    assert_eq!(
        fixture.selection(),
        span(FIRST),
        "read must not change the selection"
    );
    assert_eq!(
        fixture.text(),
        DOCUMENT,
        "read must not change the document"
    );

    assert_eq!(current(&mut watch), first);
    assert_eq!(fixture.selection(), span(FIRST));
    assert_eq!(fixture.text(), DOCUMENT);

    fixture.select(SECOND);
    let second = current(&mut watch);
    assert!(second.selected);
    assert_eq!(second.text, SECOND);
    assert_ne!(second.anchor, first.anchor);
    assert_eq!(
        fixture.selection(),
        span(SECOND),
        "read must not change the selection"
    );
    assert_eq!(
        fixture.text(),
        DOCUMENT,
        "read must not change the document"
    );

    assert_eq!(current(&mut watch), second);
    assert_eq!(fixture.selection(), span(SECOND));
    assert_eq!(fixture.text(), DOCUMENT);
    fixture.assert_hidden();
    Ok(())
}

#[test]
fn hidden_native_selection() {
    match exercise(false) {
        Ok(()) => {}
        Err(edit_error) => exercise(true).unwrap_or_else(|rich_error| {
            panic!("neither hidden control exposed UIA selection: Edit={edit_error}; RichEdit={rich_error}")
        }),
    }
}
