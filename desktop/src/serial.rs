//! Serial ports for the page's `navigator.serial` (shim/desktop.js): a list
//! with each port's USB ids, and open ports whose bytes stream to the page on
//! a channel. Ports are opened, read and written natively, the way Chrome's
//! Web Serial does underneath, so the page's protocol code runs unchanged.

use serde::Serialize;
use std::collections::HashMap;
use std::io::{ErrorKind, Read};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::time::Duration;

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct PortInfo {
    /// The port's path: the key the page's port objects are kept by.
    pub path: String,
    pub usb_vendor_id: Option<u16>,
    pub usb_product_id: Option<u16>,
    pub serial_number: Option<String>,
    pub manufacturer: Option<String>,
    pub product: Option<String>,
}

/// What the port's thread tells the page besides bytes.
pub enum Event {
    Bytes(Vec<u8>),
    /// The port is gone (unplugged, the unit restarted) or failed.
    Lost(String),
}

/// What the page asks of an open port, done by the port's own thread.
enum Job {
    Write(Vec<u8>, mpsc::Sender<Result<(), String>>),
    Signals { dtr: Option<bool>, rts: Option<bool>, brk: Option<bool>, done: mpsc::Sender<Result<(), String>> },
}

struct Open {
    jobs: mpsc::Sender<Job>,
    stop: Arc<AtomicBool>,
}

#[derive(Default)]
pub struct Serial {
    open: Mutex<HashMap<u32, Open>>,
    next: AtomicU32,
}

/// How long a read waits when nothing comes: also the longest a write or a
/// signal change waits for the thread to take it.
const READ_WAIT: Duration = Duration::from_millis(10);

/// A write's limit: 10 s, or longer for a big one at 50 KB/s.
fn write_limit(len: usize) -> Duration {
    Duration::from_secs(10).max(Duration::from_millis(len as u64 / 50))
}

pub fn list() -> Result<Vec<PortInfo>, String> {
    let ports = serialport::available_ports().map_err(|e| e.to_string())?;
    Ok(ports
        .into_iter()
        // macOS lists each device twice; cu.* is the one to open (tty.* waits
        // for carrier detect).
        .filter(|p| !(cfg!(target_os = "macos") && p.port_name.starts_with("/dev/tty.")))
        .map(|p| {
            let mut info = PortInfo {
                path: p.port_name,
                usb_vendor_id: None,
                usb_product_id: None,
                serial_number: None,
                manufacturer: None,
                product: None,
            };
            if let serialport::SerialPortType::UsbPort(u) = p.port_type {
                info.usb_vendor_id = Some(u.vid);
                info.usb_product_id = Some(u.pid);
                info.serial_number = u.serial_number;
                info.manufacturer = u.manufacturer;
                info.product = u.product;
            }
            info
        })
        .collect())
}

// One thread per open port does all of its I/O: reads, writes and signal
// changes, in turn. Windows opens a serial port for synchronous I/O, and a
// cloned handle shares the same file object, on which Windows runs one
// operation at a time: with a read thread always in ReadFile, every write
// waited for that read to end, and the write's timeout (the port's, not the
// handle's) made each idle read wait 10 s. A 1 MiB FILE_DATA then left after
// its reply deadline (the P1 Air install on Windows, 1.2.4).
/// Whether the page may open `path`: a port the system lists now, a USB
/// device's, with an id in policy::SERIAL. Not any path the page names.
pub fn allowed(ports: &[PortInfo], path: &str) -> Result<(), String> {
    let port = ports.iter().find(|p| p.path == path).ok_or_else(|| format!("{path}: not a serial port on this computer now."))?;
    match (port.usb_vendor_id, port.usb_product_id) {
        (Some(v), Some(p)) if crate::policy::serial_allowed(v, p) => Ok(()),
        (Some(v), Some(p)) => Err(format!("{path}: not a unit this app opens (USB {v:04x}:{p:04x}). A newer fpvOS Companion app may know it.")),
        _ => Err(format!("{path}: not a USB unit's port.")),
    }
}

impl Serial {
    pub fn open(&self, path: &str, baud: u32, on: impl Fn(Event) + Send + 'static) -> Result<u32, String> {
        allowed(&list()?, path)?;
        let port = serialport::new(path, baud)
            .timeout(READ_WAIT)
            .open()
            .map_err(|e| format!("{path}: {e}"))?;
        self.start(port, on)
    }

    fn start(&self, mut port: Box<dyn serialport::SerialPort>, on: impl Fn(Event) + Send + 'static) -> Result<u32, String> {
        port.set_timeout(READ_WAIT).map_err(|e| e.to_string())?;
        let stop = Arc::new(AtomicBool::new(false));
        let (jobs, inbox) = mpsc::channel::<Job>();
        let id = self.next.fetch_add(1, Ordering::Relaxed) + 1;
        let halt = stop.clone();
        std::thread::Builder::new()
            .name(format!("serial-{id}"))
            .spawn(move || {
                let mut buf = vec![0u8; 65536];
                while !halt.load(Ordering::Relaxed) {
                    while let Ok(job) = inbox.try_recv() {
                        match job {
                            Job::Write(bytes, done) => {
                                let _ = done.send(write_all(&mut *port, &bytes, &mut buf, &on));
                            }
                            Job::Signals { dtr, rts, brk, done } => {
                                let _ = done.send(signals(&mut *port, dtr, rts, brk));
                            }
                        }
                    }
                    match port.read(&mut buf) {
                        Ok(0) => {}
                        Ok(n) => on(Event::Bytes(buf[..n].to_vec())),
                        Err(e) if matches!(e.kind(), ErrorKind::TimedOut | ErrorKind::Interrupted | ErrorKind::WouldBlock) => {}
                        Err(e) => {
                            if !halt.load(Ordering::Relaxed) {
                                on(Event::Lost(e.to_string()));
                            }
                            return;
                        }
                    }
                }
            })
            .map_err(|e| e.to_string())?;
        self.open.lock().unwrap().insert(id, Open { jobs, stop });
        Ok(id)
    }

    /// Waits for the port's thread to do it; a port closed or lost meanwhile
    /// is an error.
    fn ask(&self, id: u32, job: impl FnOnce(mpsc::Sender<Result<(), String>>) -> Job) -> Result<(), String> {
        let (done, answer) = mpsc::channel();
        {
            let open = self.open.lock().unwrap();
            let o = open.get(&id).ok_or("The port is not open.")?;
            o.jobs.send(job(done)).map_err(|_| "The port is closed.".to_string())?;
        }
        answer.recv().map_err(|_| "The port is closed.".to_string())?
    }

    pub fn write(&self, id: u32, bytes: &[u8]) -> Result<(), String> {
        let bytes = bytes.to_vec();
        self.ask(id, |done| Job::Write(bytes, done))
    }

    pub fn signals(&self, id: u32, dtr: Option<bool>, rts: Option<bool>, brk: Option<bool>) -> Result<(), String> {
        self.ask(id, |done| Job::Signals { dtr, rts, brk, done })
    }

    pub fn close(&self, id: u32) {
        if let Some(o) = self.open.lock().unwrap().remove(&id) {
            o.stop.store(true, Ordering::Relaxed);
        }
    }
}

/// A write in pieces, with what the unit sent meanwhile (a log line, say)
/// passed on between them: one thread cannot read while it writes, and a
/// unit blocked on a full output buffer could stop taking the write.
const WRITE_PIECE: usize = 16384;

fn write_all(port: &mut dyn serialport::SerialPort, bytes: &[u8], buf: &mut [u8], on: &impl Fn(Event)) -> Result<(), String> {
    port.set_timeout(write_limit(bytes.len())).map_err(|e| e.to_string())?;
    let mut wrote = Ok(());
    for piece in bytes.chunks(WRITE_PIECE) {
        wrote = port.write_all(piece).map_err(|e| e.to_string());
        if wrote.is_err() {
            break;
        }
        while port.bytes_to_read().map_or(false, |n| n > 0) {
            match port.read(buf) {
                Ok(n) if n > 0 => on(Event::Bytes(buf[..n].to_vec())),
                _ => break,
            }
        }
    }
    let wrote = wrote.and_then(|()| port.flush().map_err(|e| e.to_string()));
    port.set_timeout(READ_WAIT).map_err(|e| e.to_string())?;
    wrote
}

fn signals(port: &mut dyn serialport::SerialPort, dtr: Option<bool>, rts: Option<bool>, brk: Option<bool>) -> Result<(), String> {
    if let Some(v) = dtr { port.write_data_terminal_ready(v).map_err(|e| e.to_string())?; }
    if let Some(v) = rts { port.write_request_to_send(v).map_err(|e| e.to_string())?; }
    match brk {
        Some(true) => port.set_break().map_err(|e| e.to_string()),
        Some(false) => port.clear_break().map_err(|e| e.to_string()),
        None => Ok(()),
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use serialport::SerialPort as _;
    use std::io::Write as _;
    use std::time::Instant;

    // A pseudo-terminal stands in for the unit, while the page's side writes
    // big and small pieces through the port's one thread. (It cannot show the
    // Windows fault itself: Unix never made a write wait for a read.)
    #[test]
    fn writes_and_reads_go_through_one_thread() {
        let (mut unit, page) = serialport::TTYPort::pair().expect("pty pair");
        let (got, bytes) = mpsc::channel::<Vec<u8>>();
        let serial = Serial::default();
        let id = serial
            .start(Box::new(page), move |e| {
                if let Event::Bytes(b) = e {
                    let _ = got.send(b);
                }
            })
            .expect("open");
        unit.set_timeout(Duration::from_secs(5)).unwrap();
        // Like a unit: a log line while the request comes in, then its answer
        // once it has all of it.
        let echo = std::thread::spawn(move || {
            let mut buf = vec![0u8; 65536];
            let mut seen = Vec::new();
            let mut logged = false;
            while seen.len() < 300_000 + 3 {
                let n = unit.read(&mut buf).expect("unit read");
                seen.extend_from_slice(&buf[..n]);
                if !logged && seen.len() > 100_000 {
                    unit.write_all(b"log line\n").unwrap();
                    logged = true;
                }
            }
            unit.write_all(&seen.iter().map(|b| b ^ 0x5a).collect::<Vec<_>>()).unwrap();
            unit
        });
        let data: Vec<u8> = (0..300_000u32).map(|i| (i * 7 + 3) as u8).collect();
        let started = Instant::now();
        serial.write(id, &data).expect("big write");
        for small in [&[1u8][..], &[2, 3]] {
            serial.write(id, small).expect("small write");
        }
        let mut back = Vec::new();
        while back.len() < 9 + data.len() + 3 {
            back.extend(bytes.recv_timeout(Duration::from_secs(5)).expect("answer"));
        }
        assert_eq!(&back[..9], b"log line\n", "the log line sent during the write");
        let expect: Vec<u8> = data.iter().chain(&[1, 2, 3]).map(|b| b ^ 0x5a).collect();
        assert_eq!(back.len(), 9 + expect.len());
        assert!(back[9..] == expect[..], "answered bytes differ");
        assert!(started.elapsed() < Duration::from_secs(5), "took {:?}", started.elapsed());
        let _unit = echo.join().unwrap();
        serial.close(id);
        assert!(serial.write(id, &[0]).is_err(), "a closed port took a write");
    }

    fn port(path: &str, id: Option<(u16, u16)>) -> PortInfo {
        PortInfo { path: path.into(), usb_vendor_id: id.map(|i| i.0), usb_product_id: id.map(|i| i.1), serial_number: None, manufacturer: None, product: None }
    }

    #[test]
    fn only_a_listed_units_port_opens() {
        let ports = [
            port("/dev/cu.usbmodem1101", Some((0x1d6b, 0x0104))),
            port("/dev/cu.usbserial-A50285BI", Some((0x0403, 0x6001))),
            port("/dev/cu.Bluetooth-Incoming-Port", None),
        ];
        assert!(allowed(&ports, "/dev/cu.usbmodem1101").is_ok());
        assert!(allowed(&ports, "/dev/cu.usbserial-A50285BI").unwrap_err().contains("0403:6001"));
        assert!(allowed(&ports, "/dev/cu.Bluetooth-Incoming-Port").is_err());
        // a path the system does not list as a port: a file, another device node
        assert!(allowed(&ports, "/dev/disk0").is_err());
        assert!(allowed(&ports, "/dev/tty.usbmodem1101").is_err());
        assert!(allowed(&[], "/dev/cu.usbmodem1101").is_err());
    }

    // A real port that is not a unit's (a pseudo-terminal): the page's open is
    // refused, where it was opened before.
    #[test]
    fn open_refuses_a_port_that_is_not_a_units() {
        let (_unit, page) = serialport::TTYPort::pair().expect("pty pair");
        let path = page.name().expect("the pty's path");
        let serial = Serial::default();
        let refused = serial.open(&path, 115200, |_| {}).expect_err("a pty was opened for the page");
        assert!(refused.contains("not a"), "{refused}");
        assert!(serial.open.lock().unwrap().is_empty());
    }

    #[test]
    fn a_big_write_gets_more_time() {
        assert_eq!(write_limit(1), Duration::from_secs(10));
        assert_eq!(write_limit(1 << 20), Duration::from_secs(20) + Duration::from_millis(971));
    }
}
