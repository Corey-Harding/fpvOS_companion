//! The `usb` module's backend: libusb in this process where it may take an
//! interface from the system's driver (Linux with a udev rule, Windows once
//! WinUSB is on it, any root process), else on macOS a copy of this binary
//! run as root (`--usb-helper`), started with one administrator prompt and
//! spoken to over a Unix socket in a private folder. The helper serves the
//! same calls as `usb::Local`, for policy::USB devices only, and exits when
//! the app's end of the socket closes. One JSON object per line, bytes in hex:
//!   app → helper  {"id":1,"op":"list"} {"id":2,"op":"open","key":"20-3"}
//!                 {"id":3,"op":"claim","h":1,"iface":0} {"op":"release",...}
//!                 {"op":"control_in","h":1,"setup":{...},"length":64}
//!                 {"op":"control_out","h":1,"setup":{...},"data":"…"}
//!                 {"op":"out","h":1,"ep":2,"data":["…","…"]}
//!                 {"op":"listen","h":1,"ep":129,"size":64} {"op":"close","h":1}
//!   helper → app  {"id":1,"ok":...} {"id":2,"err":"..."}
//!                 {"ev":"data","l":7,"data":"..."} {"ev":"end","l":7,"why":"..."}

use crate::usb::{Local, Setup, Sink};
#[cfg(unix)]
use crate::usb::Event;
#[cfg(unix)]
use serde_json::{json, Value};
#[cfg(unix)]
use std::collections::HashMap;
#[cfg(unix)]
use std::io::{BufRead, BufReader, Write};
#[cfg(unix)]
use std::sync::atomic::{AtomicU64, Ordering};
#[cfg(unix)]
use std::sync::{mpsc, Arc, Mutex};
#[cfg(unix)]
use std::time::Duration;

pub enum Backend {
    Local(Local),
    #[cfg(unix)]
    Helper(Client),
}

impl Backend {
    /// The backend for this system, starting the helper (and its password
    /// prompt) on macOS when the app is not root.
    pub fn start() -> Result<Backend, String> {
        #[cfg(target_os = "macos")]
        if unsafe { libc_geteuid() } != 0 {
            return Client::spawn().map(Backend::Helper);
        }
        Local::new().map(Backend::Local)
    }


    pub fn open(&self, key: &str) -> Result<u32, String> {
        match self {
            Backend::Local(l) => l.open(key),
            #[cfg(unix)]
            Backend::Helper(c) => c.call(json!({"op": "open", "key": key}))?.as_u64().map(|h| h as u32).ok_or("bad handle".into()),
        }
    }

    pub fn claim(&self, h: u32, iface: u8) -> Result<(), String> {
        match self {
            Backend::Local(l) => l.claim(h, iface),
            #[cfg(unix)]
            Backend::Helper(c) => c.call(json!({"op": "claim", "h": h, "iface": iface})).map(drop),
        }
    }

    pub fn release(&self, h: u32, iface: u8) -> Result<(), String> {
        match self {
            Backend::Local(l) => l.release(h, iface),
            #[cfg(unix)]
            Backend::Helper(c) => c.call(json!({"op": "release", "h": h, "iface": iface})).map(drop),
        }
    }

    pub fn control_in(&self, h: u32, s: Setup, length: u16) -> Result<Vec<u8>, String> {
        match self {
            Backend::Local(l) => l.control_in(h, s, length),
            #[cfg(unix)]
            Backend::Helper(c) => unhex(c.call(json!({"op": "control_in", "h": h, "setup": s, "length": length}))?.as_str().unwrap_or("")),
        }
    }

    pub fn control_out(&self, h: u32, s: Setup, data: &[u8]) -> Result<(), String> {
        match self {
            Backend::Local(l) => l.control_out(h, s, data),
            #[cfg(unix)]
            Backend::Helper(c) => c.call(json!({"op": "control_out", "h": h, "setup": s, "data": hex(data)})).map(drop),
        }
    }

    pub fn out(&self, h: u32, ep: u8, packets: &[&[u8]]) -> Result<(), String> {
        match self {
            Backend::Local(l) => l.out(h, ep, packets),
            #[cfg(unix)]
            Backend::Helper(c) => {
                let data: Vec<String> = packets.iter().map(|p| hex(p)).collect();
                c.call(json!({"op": "out", "h": h, "ep": ep, "data": data})).map(drop)
            }
        }
    }

    pub fn listen(&self, h: u32, ep: u8, size: usize, sink: Sink) -> Result<u32, String> {
        match self {
            Backend::Local(l) => l.listen(h, ep, size, sink),
            #[cfg(unix)]
            Backend::Helper(c) => {
                let l = c.call(json!({"op": "listen", "h": h, "ep": ep, "size": size}))?;
                let l = l.as_u64().ok_or("bad listen id")? as u32;
                c.sinks.lock().unwrap().attach(l, sink);
                Ok(l)
            }
        }
    }

    pub fn close(&self, h: u32) {
        match self {
            Backend::Local(l) => l.close(h),
            #[cfg(unix)]
            Backend::Helper(c) => {
                let _ = c.call(json!({"op": "close", "h": h}));
            }
        }
    }
}

#[cfg(target_os = "macos")]
extern "C" {
    #[link_name = "geteuid"]
    fn libc_geteuid() -> u32;
}

#[cfg(unix)]
pub fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}

#[cfg(unix)]
pub fn unhex(s: &str) -> Result<Vec<u8>, String> {
    if s.len() % 2 != 0 {
        return Err("odd hex".into());
    }
    (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).map_err(|e| e.to_string())).collect()
}

// ---- the app's end ----------------------------------------------------------

/// Where each listen's events go. A packet can come before the answer that
/// names its listen (the helper starts reading first), so until the page's
/// sink is attached its events wait here, in order.
#[cfg(unix)]
#[derive(Default)]
pub struct Sinks {
    attached: HashMap<u32, Sink>,
    early: HashMap<u32, Vec<Event>>,
    gone: bool,
}

#[cfg(unix)]
impl Sinks {
    fn deliver(&mut self, l: u32, ev: Event) {
        let end = matches!(ev, Event::End(_));
        match self.attached.get(&l) {
            Some(sink) => sink(ev),
            None => self.early.entry(l).or_default().push(ev),
        }
        if end {
            self.attached.remove(&l);
        }
    }

    fn attach(&mut self, l: u32, sink: Sink) {
        let mut ended = false;
        for ev in self.early.remove(&l).unwrap_or_default() {
            ended |= matches!(ev, Event::End(_));
            sink(ev);
        }
        if self.gone && !ended {
            sink(Event::End("The USB helper stopped.".into()));
        } else if !ended {
            self.attached.insert(l, sink);
        }
    }

    fn stopped(&mut self) {
        self.gone = true;
        for (_, sink) in self.attached.drain() {
            sink(Event::End("The USB helper stopped.".into()));
        }
    }
}

#[cfg(unix)]
type Waiting = Arc<Mutex<HashMap<u64, mpsc::Sender<Result<Value, String>>>>>;

#[cfg(unix)]
pub struct Client {
    out: Mutex<std::os::unix::net::UnixStream>,
    waiting: Waiting,
    sinks: Arc<Mutex<Sinks>>,
    next: AtomicU64,
    _dir: TempDir,
}

#[cfg(unix)]
struct TempDir(std::path::PathBuf);

#[cfg(unix)]
impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

#[cfg(unix)]
impl Client {
    #[cfg(target_os = "macos")]
    fn spawn() -> Result<Client, String> {
        use std::os::unix::fs::PermissionsExt;
        use std::os::unix::net::UnixListener;
        let dir = std::env::temp_dir().join(format!("fpvos-companion-{}-{:x}", std::process::id(), nonce()));
        std::fs::create_dir(&dir).map_err(|e| e.to_string())?;
        let dir = TempDir(dir);
        std::fs::set_permissions(&dir.0, std::fs::Permissions::from_mode(0o700)).map_err(|e| e.to_string())?;
        let sock = dir.0.join("usb.sock");
        let listener = UnixListener::bind(&sock).map_err(|e| e.to_string())?;
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        let lit = |s: &str| format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\""));
        let script = format!(
            "do shell script (quoted form of {}) & \" --usb-helper \" & (quoted form of {}) & \" >/dev/null 2>&1 &\" \
             with prompt \"fpvOS Companion needs to take your unit's USB bootloader from macOS.\" with administrator privileges",
            lit(&exe.to_string_lossy()),
            lit(&sock.to_string_lossy()),
        );
        let status = std::process::Command::new("/usr/bin/osascript").arg("-e").arg(&script).output().map_err(|e| e.to_string())?;
        if !status.status.success() {
            let why = String::from_utf8_lossy(&status.stderr);
            return Err(if why.contains("-128") {
                "Administrator access was declined: the bootloader cannot be reached without it.".into()
            } else {
                format!("Could not start the USB helper: {}", why.trim())
            });
        }
        listener.set_nonblocking(true).map_err(|e| e.to_string())?;
        let start = std::time::Instant::now();
        let stream = loop {
            match listener.accept() {
                Ok((s, _)) => break s,
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock && start.elapsed() < Duration::from_secs(20) => {
                    std::thread::sleep(Duration::from_millis(50))
                }
                Err(e) => return Err(format!("The USB helper did not start: {e}")),
            }
        };
        stream.set_nonblocking(false).map_err(|e| e.to_string())?;
        Ok(Client::over(stream, dir))
    }

    fn over(stream: std::os::unix::net::UnixStream, dir: TempDir) -> Client {
        let waiting: Waiting = Arc::default();
        let sinks: Arc<Mutex<Sinks>> = Arc::default();
        let read = stream.try_clone().expect("socket clone");
        let (w, s) = (waiting.clone(), sinks.clone());
        std::thread::spawn(move || {
            for line in BufReader::new(read).lines() {
                let Ok(line) = line else { break };
                let Ok(v) = serde_json::from_str::<Value>(&line) else { continue };
                if let Some(id) = v.get("id").and_then(Value::as_u64) {
                    let r = match v.get("err").and_then(Value::as_str) {
                        Some(e) => Err(e.to_string()),
                        None => Ok(v.get("ok").cloned().unwrap_or(Value::Null)),
                    };
                    if let Some(tx) = w.lock().unwrap().remove(&id) {
                        let _ = tx.send(r);
                    }
                    continue;
                }
                let l = v.get("l").and_then(Value::as_u64).unwrap_or(0) as u32;
                let ev = match v.get("ev").and_then(Value::as_str) {
                    Some("data") => match unhex(v.get("data").and_then(Value::as_str).unwrap_or("")) {
                        Ok(b) => Event::Data(b),
                        Err(_) => continue,
                    },
                    Some("end") => Event::End(v.get("why").and_then(Value::as_str).unwrap_or("").into()),
                    _ => continue,
                };
                s.lock().unwrap().deliver(l, ev);
            }
            // The helper is gone: fail whatever waits, and every reader.
            for (_, tx) in w.lock().unwrap().drain() {
                let _ = tx.send(Err("The USB helper stopped.".into()));
            }
            s.lock().unwrap().stopped();
        });
        Client { out: Mutex::new(stream), waiting, sinks, next: AtomicU64::new(0), _dir: dir }
    }

    fn send(&self, mut req: Value) -> Result<mpsc::Receiver<Result<Value, String>>, String> {
        let id = self.next.fetch_add(1, Ordering::Relaxed) + 1;
        req["id"] = id.into();
        let (tx, rx) = mpsc::channel();
        self.waiting.lock().unwrap().insert(id, tx);
        let mut line = req.to_string();
        line.push('\n');
        if let Err(e) = self.out.lock().unwrap().write_all(line.as_bytes()) {
            self.waiting.lock().unwrap().remove(&id);
            return Err(format!("The USB helper stopped: {e}"));
        }
        Ok(rx)
    }

    fn call(&self, req: Value) -> Result<Value, String> {
        self.send(req)?.recv_timeout(Duration::from_secs(60)).map_err(|_| "The USB helper did not answer.".to_string())?
    }
}

#[cfg(target_os = "macos")]
fn nonce() -> u64 {
    use std::hash::{BuildHasher, Hasher};
    let mut h = std::collections::hash_map::RandomState::new().build_hasher();
    h.write_u128(std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_nanos());
    h.finish()
}

// ---- the helper's end (root) ------------------------------------------------

#[cfg(unix)]
pub fn run_helper(sock: &str) -> i32 {
    let stream = match std::os::unix::net::UnixStream::connect(sock) {
        Ok(s) => s,
        Err(_) => return 2,
    };
    let local = match Local::new() {
        Ok(l) => l,
        Err(_) => return 3,
    };
    let out = Arc::new(Mutex::new(stream.try_clone().expect("socket clone")));
    let send = Arc::new(move |v: Value| {
        let mut line = v.to_string();
        line.push('\n');
        let _ = out.lock().unwrap().write_all(line.as_bytes());
    });
    let mut opened = Vec::new();
    for line in BufReader::new(stream).lines() {
        let Ok(line) = line else { break };
        let Ok(req) = serde_json::from_str::<Value>(&line) else { continue };
        let id = req.get("id").cloned().unwrap_or(Value::Null);
        let u = |k: &str| req.get(k).and_then(Value::as_u64).unwrap_or(0);
        let h = u("h") as u32;
        let setup = || serde_json::from_value::<Setup>(req.get("setup").cloned().unwrap_or_default()).map_err(|e| e.to_string());
        let data = || unhex(req.get("data").and_then(Value::as_str).unwrap_or(""));
        let r: Result<Value, String> = match req.get("op").and_then(Value::as_str) {
            Some("list") => local.list().map(|l| serde_json::to_value(l).unwrap_or_default()),
            Some("open") => local.open(req.get("key").and_then(Value::as_str).unwrap_or("")).map(|h| {
                opened.push(h);
                json!(h)
            }),
            Some("claim") => local.claim(h, u("iface") as u8).map(|_| Value::Null),
            Some("release") => local.release(h, u("iface") as u8).map(|_| Value::Null),
            Some("control_in") => setup().and_then(|s| local.control_in(h, s, u("length") as u16)).map(|b| json!(hex(&b))),
            Some("control_out") => setup().and_then(|s| data().and_then(|d| local.control_out(h, s, &d))).map(|_| Value::Null),
            Some("out") => req
                .get("data")
                .and_then(Value::as_array)
                .ok_or_else(|| "no data".to_string())
                .and_then(|list| list.iter().map(|p| unhex(p.as_str().unwrap_or(""))).collect::<Result<Vec<_>, _>>())
                .and_then(|packets| {
                    let refs: Vec<&[u8]> = packets.iter().map(Vec::as_slice).collect();
                    local.out(h, u("ep") as u8, &refs)
                })
                .map(|_| Value::Null),
            Some("listen") => {
                let tx = send.clone();
                let slot = Arc::new(std::sync::OnceLock::<u32>::new());
                let mine = slot.clone();
                let sink: Sink = Box::new(move |e| {
                    // spin until the id is known: the first packet can come
                    // before the answer is sent
                    let l = loop {
                        if let Some(l) = mine.get() {
                            break *l;
                        }
                        std::thread::yield_now();
                    };
                    tx(match e {
                        Event::Data(b) => json!({"ev": "data", "l": l, "data": hex(&b)}),
                        Event::End(why) => json!({"ev": "end", "l": l, "why": why}),
                    })
                });
                local.listen(h, u("ep") as u8, u("size") as usize, sink).map(|l| {
                    let _ = slot.set(l);
                    json!(l)
                })
            }
            Some("close") => {
                local.close(h);
                Ok(Value::Null)
            }
            _ => Err("unknown op".into()),
        };
        send(match r {
            Ok(v) => json!({"id": id, "ok": v}),
            Err(e) => json!({"id": id, "err": e}),
        });
    }
    for h in opened {
        local.close(h);
    }
    0
}
