//! Serial ports for the page's `navigator.serial` (shim/desktop.js): a list
//! with each port's USB ids, and open ports whose bytes stream to the page on
//! a channel. Ports are opened, read and written natively, the way Chrome's
//! Web Serial does underneath, so the page's protocol code runs unchanged.

use serde::Serialize;
use std::collections::HashMap;
use std::io::{ErrorKind, Read, Write};
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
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

/// What the read thread tells the page besides bytes.
pub enum Event {
    Bytes(Vec<u8>),
    /// The port is gone (unplugged, the unit restarted) or failed.
    Lost(String),
}

struct Open {
    port: Box<dyn serialport::SerialPort>,
    stop: Arc<AtomicBool>,
}

#[derive(Default)]
pub struct Serial {
    open: Mutex<HashMap<u32, Open>>,
    next: AtomicU32,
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

impl Serial {
    pub fn open(&self, path: &str, baud: u32, on: impl Fn(Event) + Send + 'static) -> Result<u32, String> {
        let port = serialport::new(path, baud)
            .timeout(Duration::from_millis(50))
            .open()
            .map_err(|e| format!("{path}: {e}"))?;
        let mut reader = port.try_clone().map_err(|e| e.to_string())?;
        let stop = Arc::new(AtomicBool::new(false));
        let id = self.next.fetch_add(1, Ordering::Relaxed) + 1;
        let halt = stop.clone();
        std::thread::Builder::new()
            .name(format!("serial-{id}"))
            .spawn(move || {
                let mut buf = vec![0u8; 65536];
                while !halt.load(Ordering::Relaxed) {
                    match reader.read(&mut buf) {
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
        self.open.lock().unwrap().insert(id, Open { port, stop });
        Ok(id)
    }

    pub fn write(&self, id: u32, bytes: &[u8]) -> Result<(), String> {
        // Taken out of the map for the write, so a long write does not hold
        // every other port; a close meanwhile finds it gone and the write's
        // port is dropped (closed) afterwards.
        let mut port = {
            let open = self.open.lock().unwrap();
            let o = open.get(&id).ok_or("The port is not open.")?;
            o.port.try_clone().map_err(|e| e.to_string())?
        };
        port.set_timeout(Duration::from_secs(10)).map_err(|e| e.to_string())?;
        port.write_all(bytes).map_err(|e| e.to_string())?;
        port.flush().map_err(|e| e.to_string())
    }

    pub fn signals(&self, id: u32, dtr: Option<bool>, rts: Option<bool>, brk: Option<bool>) -> Result<(), String> {
        let mut open = self.open.lock().unwrap();
        let o = open.get_mut(&id).ok_or("The port is not open.")?;
        if let Some(v) = dtr { o.port.write_data_terminal_ready(v).map_err(|e| e.to_string())?; }
        if let Some(v) = rts { o.port.write_request_to_send(v).map_err(|e| e.to_string())?; }
        match brk {
            Some(true) => o.port.set_break().map_err(|e| e.to_string())?,
            Some(false) => o.port.clear_break().map_err(|e| e.to_string())?,
            None => {}
        }
        Ok(())
    }

    pub fn close(&self, id: u32) {
        if let Some(o) = self.open.lock().unwrap().remove(&id) {
            o.stop.store(true, Ordering::Relaxed);
        }
    }
}
