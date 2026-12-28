//! The optional parent process can direct the actor. No screen data flows back.
use std::{
    io::{self, BufRead, Read},
    sync::atomic::{AtomicBool, Ordering},
};
use tauri::ipc::Channel;

const MAX_LINE_BYTES: usize = 4096;
static CONNECTED: AtomicBool = AtomicBool::new(false);

#[tauri::command]
pub fn connect_agent(channel: Channel<String>) -> Result<bool, String> {
    if cfg!(feature = "chain-check") {
        return Ok(false);
    }
    #[cfg(feature = "smoke-test")]
    eprintln!("Connected to test page");
    if !std::env::args_os().skip(1).any(|arg| arg == "--stdio")
        || CONNECTED.swap(true, Ordering::AcqRel)
    {
        return Ok(false);
    }
    std::thread::Builder::new()
        .name("perch-input".into())
        .spawn(move || {
            let _ = forward_lines(io::stdin().lock(), |line| {
                let result = channel.send(line);
                #[cfg(feature = "smoke-test")]
                eprintln!("Delivered test frame: {result:?}");
                result.is_ok()
            });
            CONNECTED.store(false, Ordering::Release);
        })
        .map_err(|error| {
            CONNECTED.store(false, Ordering::Release);
            error.to_string()
        })?;
    Ok(true)
}

// Discard an oversized line as one unit, even if its tail looks like a valid command.
fn forward_lines(mut reader: impl BufRead, mut send: impl FnMut(String) -> bool) -> io::Result<()> {
    let mut buf = Vec::new();
    loop {
        buf.clear();
        let n = reader
            .by_ref()
            .take(MAX_LINE_BYTES as u64 + 2)
            .read_until(b'\n', &mut buf)?;
        if n == 0 {
            return Ok(());
        }
        if buf.last() == Some(&b'\n') {
            buf.pop();
        } else if n > MAX_LINE_BYTES {
            reader.skip_until(b'\n')?;
            continue;
        }
        if buf.last() == Some(&b'\r') {
            buf.pop();
        }
        if buf.len() <= MAX_LINE_BYTES {
            if let Ok(line) = std::str::from_utf8(&buf) {
                if !line.trim().is_empty() && !send(line.to_owned()) {
                    return Ok(());
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bad_frames_do_not_leak_or_swallow_the_next_command() {
        let mut input = vec![b'a'; MAX_LINE_BYTES + 3];
        input.extend_from_slice(b"{\"op\":\"stop\"}\n\xff\n\r\n");
        input.extend_from_slice("一起读\r\n末行".as_bytes());
        let mut received = Vec::new();
        forward_lines(input.as_slice(), |line| {
            received.push(line);
            true
        })
        .unwrap();
        assert_eq!(received, ["一起读", "末行"]);
    }
}
