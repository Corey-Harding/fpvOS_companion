//! macOS: one app at a time, and a second start's link or --gist handed to it.
//!
//! The single-instance plugin (Windows, Linux) hands over a second start's
//! arguments, which is where a link arrives there. On macOS a link arrives as
//! an event once the app has started, and macOS may start any registered copy
//! of the app for it (the build folder, a copy unpacked by the page's Terminal
//! one-liner), not the one open: the plugin would end that copy before the
//! event, and the link would be lost. So the open app listens on a socket in
//! this user's temporary folder; a second start connects to it, waits for its
//! link (or sends its --gist at once), passes it on, and ends.
//!
//! One line per message: `link <url>`, `gist <id[/rev]>` or `focus`.

use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::PathBuf;

fn socket() -> PathBuf {
    // TMPDIR is per user on macOS
    std::env::temp_dir().join("io.github.gehee.fpvos-companion.sock")
}

pub enum Role {
    /// the app already open: send it this start's messages, then end
    Second(UnixStream),
    /// the first: handle what later starts send
    First(UnixListener),
}

pub fn role() -> std::io::Result<Role> {
    let path = socket();
    if let Ok(s) = UnixStream::connect(&path) {
        return Ok(Role::Second(s));
    }
    // nothing answers: a socket left by an app that ended without removing it
    let _ = std::fs::remove_file(&path);
    UnixListener::bind(&path).map(Role::First)
}

pub fn send(mut stream: &UnixStream, kind: &str, value: &str) {
    let value = value.replace(['\n', '\r'], "");
    let _ = writeln!(stream, "{kind} {value}");
    let _ = stream.flush();
}

/// The first app: each message, as (kind, value), to `on`, on a thread of its own.
pub fn listen(listener: UnixListener, on: impl Fn(&str, &str) + Send + Sync + 'static) {
    let on = std::sync::Arc::new(on);
    std::thread::spawn(move || {
        for stream in listener.incoming().flatten() {
            let on = on.clone();
            std::thread::spawn(move || {
                for line in BufReader::new(stream).lines().map_while(Result::ok).take(8) {
                    let (kind, value) = line.split_once(' ').unwrap_or((line.as_str(), ""));
                    on(kind, value);
                }
            });
        }
    });
}

/// The first app's socket goes when it ends.
pub fn remove() {
    let _ = std::fs::remove_file(socket());
}
