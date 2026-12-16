//! The `usb` module: allowed devices (policy::USB) as libusb gives them,
//! for the page to speak any protocol over: claim an interface (taking it
//! from the system's driver), control transfers, writes to an OUT endpoint
//! (one or a batch, each its own transfer, in order) and reads from an IN
//! endpoint streamed to the page. WebHID for the stock bootloader is page
//! code on top (desktop-shim.js): reports as interrupt transfers, as Linux
//! hidraw passes them.
//!
//! On macOS taking an interface from the system needs root: there this
//! runs in the root helper (helper.rs), which serves exactly these calls.

use crate::policy;
use rusb::{Context, DeviceHandle, TransferType, UsbContext};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Endpoint {
    pub address: u8,
    /// "control", "isochronous", "bulk" or "interrupt"
    pub kind: String,
    pub max_packet_size: u16,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Interface {
    pub number: u8,
    pub class: u8,
    pub subclass: u8,
    pub protocol: u8,
    pub endpoints: Vec<Endpoint>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct UsbDevice {
    /// Bus and address: which of several alike.
    pub key: String,
    pub vendor_id: u16,
    pub product_id: u16,
    pub product_name: String,
    pub serial_number: String,
    pub interfaces: Vec<Interface>,
}

/// A control transfer's setup.
#[derive(Serialize, Deserialize, Clone, Copy, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Setup {
    pub request_type: u8,
    pub request: u8,
    pub value: u16,
    pub index: u16,
}

pub enum Event {
    Data(Vec<u8>),
    End(String),
}

pub type Sink = Box<dyn Fn(Event) + Send + Sync>;

struct Listener {
    stop: Arc<AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>,
}

struct Open {
    handle: Arc<DeviceHandle<Context>>,
    claimed: Vec<u8>,
    listeners: HashMap<u32, Listener>,
}

pub struct Local {
    ctx: Context,
    open: Mutex<HashMap<u32, Open>>,
    next: AtomicU32,
}

const TIMEOUT: Duration = Duration::from_secs(5);

fn key_of(d: &rusb::Device<Context>) -> String {
    format!("{}-{}", d.bus_number(), d.address())
}

fn kind(t: TransferType) -> &'static str {
    match t {
        TransferType::Control => "control",
        TransferType::Isochronous => "isochronous",
        TransferType::Bulk => "bulk",
        TransferType::Interrupt => "interrupt",
    }
}

fn interfaces(d: &rusb::Device<Context>) -> Vec<Interface> {
    let Ok(config) = d.active_config_descriptor().or_else(|_| d.config_descriptor(0)) else { return vec![] };
    let mut out = Vec::new();
    for iface in config.interfaces() {
        // the first alternate setting, as the device starts
        if let Some(alt) = iface.descriptors().next() {
            out.push(Interface {
                number: alt.interface_number(),
                class: alt.class_code(),
                subclass: alt.sub_class_code(),
                protocol: alt.protocol_code(),
                endpoints: alt
                    .endpoint_descriptors()
                    .map(|e| Endpoint { address: e.address(), kind: kind(e.transfer_type()).into(), max_packet_size: e.max_packet_size() })
                    .collect(),
            });
        }
    }
    out
}

impl Local {
    pub fn new() -> Result<Self, String> {
        Ok(Local { ctx: Context::new().map_err(|e| format!("libusb: {e}"))?, open: Mutex::default(), next: AtomicU32::new(0) })
    }

    fn device(&self, key: &str) -> Result<rusb::Device<Context>, String> {
        let d = self.ctx.devices().map_err(|e| e.to_string())?.iter().find(|d| key_of(d) == key).ok_or("The device is gone.")?;
        let desc = d.device_descriptor().map_err(|e| e.to_string())?;
        if !policy::usb_allowed(desc.vendor_id(), desc.product_id()) {
            return Err("Not a device this app opens.".into());
        }
        Ok(d)
    }

    pub fn list(&self) -> Result<Vec<UsbDevice>, String> {
        let mut out = Vec::new();
        for d in self.ctx.devices().map_err(|e| e.to_string())?.iter() {
            let Ok(desc) = d.device_descriptor() else { continue };
            if !policy::usb_allowed(desc.vendor_id(), desc.product_id()) {
                continue;
            }
            let (mut name, mut serial) = (String::new(), String::new());
            if let Ok(h) = d.open() {
                name = h.read_product_string_ascii(&desc).unwrap_or_default();
                serial = h.read_serial_number_string_ascii(&desc).unwrap_or_default();
            }
            out.push(UsbDevice {
                key: key_of(&d),
                vendor_id: desc.vendor_id(),
                product_id: desc.product_id(),
                product_name: name,
                serial_number: serial,
                interfaces: interfaces(&d),
            });
        }
        Ok(out)
    }

    pub fn open(&self, key: &str) -> Result<u32, String> {
        let handle = self.device(key)?.open().map_err(|e| format!("open: {e}"))?;
        let id = self.next.fetch_add(1, Ordering::Relaxed) + 1;
        self.open.lock().unwrap().insert(id, Open { handle: Arc::new(handle), claimed: vec![], listeners: HashMap::new() });
        Ok(id)
    }

    fn handle(&self, h: u32) -> Result<Arc<DeviceHandle<Context>>, String> {
        self.open.lock().unwrap().get(&h).map(|o| o.handle.clone()).ok_or_else(|| "The device is not open.".into())
    }

    /// Take `iface` from the system's driver and claim it.
    pub fn claim(&self, h: u32, iface: u8) -> Result<(), String> {
        let handle = self.handle(h)?;
        if handle.kernel_driver_active(iface).unwrap_or(true) {
            let _ = handle.detach_kernel_driver(iface);
        }
        handle.claim_interface(iface).map_err(|e| match e {
            rusb::Error::Access if cfg!(target_os = "linux") => format!("claim: {e}: add a udev rule for this device, or run as root"),
            rusb::Error::Access | rusb::Error::Busy => format!("claim: {e} (another program, or the system's driver, holds it)"),
            e => format!("claim: {e}"),
        })?;
        if let Some(o) = self.open.lock().unwrap().get_mut(&h) {
            o.claimed.push(iface);
        }
        Ok(())
    }

    pub fn release(&self, h: u32, iface: u8) -> Result<(), String> {
        let handle = self.handle(h)?;
        let r = handle.release_interface(iface).map_err(|e| e.to_string());
        let _ = handle.attach_kernel_driver(iface);
        if let Some(o) = self.open.lock().unwrap().get_mut(&h) {
            o.claimed.retain(|&i| i != iface);
        }
        r
    }

    pub fn control_in(&self, h: u32, s: Setup, length: u16) -> Result<Vec<u8>, String> {
        let mut buf = vec![0u8; length as usize];
        let n = self.handle(h)?.read_control(s.request_type | 0x80, s.request, s.value, s.index, &mut buf, TIMEOUT).map_err(|e| e.to_string())?;
        buf.truncate(n);
        Ok(buf)
    }

    pub fn control_out(&self, h: u32, s: Setup, data: &[u8]) -> Result<(), String> {
        self.handle(h)?.write_control(s.request_type & 0x7f, s.request, s.value, s.index, data, TIMEOUT).map(drop).map_err(|e| e.to_string())
    }

    /// Each packet its own transfer on `endpoint` (bulk or interrupt, as the
    /// endpoint is), in order; the first failure stops the rest. Several are
    /// kept in flight (asynchronous libusb, as the Companion writes): one
    /// waited-for transfer at a time leaves most 1 ms USB frames empty, which
    /// a loader that takes only one 64-byte packet per frame (the P1's from a
    /// Mac) cannot afford. libusb submits a device's transfers in order.
    pub fn out(&self, h: u32, endpoint: u8, packets: &[&[u8]]) -> Result<(), String> {
        let handle = self.handle(h)?;
        let interrupt = self.endpoint_kind(&handle, endpoint) == Some(TransferType::Interrupt);
        if packets.len() > 1 {
            return self.pipelined(&handle, endpoint, interrupt, packets);
        }
        for p in packets {
            let n = if interrupt { handle.write_interrupt(endpoint, p, TIMEOUT) } else { handle.write_bulk(endpoint, p, TIMEOUT) }
                .map_err(|e| e.to_string())?;
            if n != p.len() {
                return Err(format!("short write: {n} of {} bytes", p.len()));
            }
        }
        Ok(())
    }

    fn pipelined(&self, handle: &DeviceHandle<Context>, endpoint: u8, interrupt: bool, packets: &[&[u8]]) -> Result<(), String> {
        use rusb::constants::{LIBUSB_TRANSFER_COMPLETED, LIBUSB_TRANSFER_TYPE_BULK, LIBUSB_TRANSFER_TYPE_INTERRUPT};
        use rusb::ffi;
        use std::sync::atomic::{AtomicI32, Ordering};
        const DEPTH: i32 = 8;
        // shared with the callback, which may run on whichever thread handles
        // libusb's events (a listener's read too): atomics
        struct Flight { inflight: AtomicI32, failed: AtomicI32, status: AtomicI32 }
        extern "system" fn done(t: *mut ffi::libusb_transfer) {
            unsafe {
                let f = &*((*t).user_data as *const Flight);
                if (*t).status != LIBUSB_TRANSFER_COMPLETED || (*t).actual_length != (*t).length {
                    f.status.store((*t).status, Ordering::SeqCst);
                    f.failed.fetch_add(1, Ordering::SeqCst);
                }
                ffi::libusb_free_transfer(t);
                f.inflight.fetch_sub(1, Ordering::SeqCst);
            }
        }
        let flight = Flight { inflight: AtomicI32::new(0), failed: AtomicI32::new(0), status: AtomicI32::new(0) };
        let mut next = 0usize;
        let mut submit_error = None;
        // every submitted transfer is waited for before returning: they point
        // into `packets` and at `flight`
        while next < packets.len() || flight.inflight.load(Ordering::SeqCst) > 0 {
            while next < packets.len() && submit_error.is_none() && flight.failed.load(Ordering::SeqCst) == 0
                && flight.inflight.load(Ordering::SeqCst) < DEPTH {
                let p = packets[next];
                unsafe {
                    let t = ffi::libusb_alloc_transfer(0);
                    if t.is_null() { submit_error = Some("libusb_alloc_transfer failed".to_string()); break; }
                    (*t).dev_handle = handle.as_raw();
                    (*t).endpoint = endpoint;
                    (*t).transfer_type = if interrupt { LIBUSB_TRANSFER_TYPE_INTERRUPT } else { LIBUSB_TRANSFER_TYPE_BULK };
                    (*t).timeout = TIMEOUT.as_millis() as u32;
                    (*t).flags = 0;
                    (*t).length = p.len() as i32;
                    (*t).buffer = p.as_ptr() as *mut u8;   // OUT: libusb only reads it
                    (*t).callback = done;
                    (*t).user_data = &flight as *const Flight as *mut libc::c_void;
                    (*t).num_iso_packets = 0;
                    flight.inflight.fetch_add(1, Ordering::SeqCst);
                    let r = ffi::libusb_submit_transfer(t);
                    if r != 0 {
                        flight.inflight.fetch_sub(1, Ordering::SeqCst);
                        ffi::libusb_free_transfer(t);
                        submit_error = Some(format!("libusb_submit_transfer failed ({r})"));
                        break;
                    }
                }
                next += 1;
            }
            if (submit_error.is_some() || flight.failed.load(Ordering::SeqCst) > 0) && flight.inflight.load(Ordering::SeqCst) == 0 {
                break;
            }
            if flight.inflight.load(Ordering::SeqCst) == 0 { continue; }
            let tv = libc::timeval { tv_sec: 0, tv_usec: 50_000 };
            unsafe { ffi::libusb_handle_events_timeout_completed(self.ctx.as_raw(), &tv, std::ptr::null_mut()); }
        }
        if let Some(e) = submit_error { return Err(e); }
        if flight.failed.load(Ordering::SeqCst) > 0 {
            let status = flight.status.load(Ordering::SeqCst);
            return Err(if status == rusb::constants::LIBUSB_TRANSFER_TIMED_OUT { "Operation timed out".into() } else { format!("write failed (libusb transfer status {status})") });
        }
        Ok(())
    }

    fn endpoint_kind(&self, handle: &DeviceHandle<Context>, endpoint: u8) -> Option<TransferType> {
        let config = handle.device().active_config_descriptor().ok()?;
        let found = config
            .interfaces()
            .flat_map(|i| i.descriptors().collect::<Vec<_>>())
            .flat_map(|a| a.endpoint_descriptors().map(|e| (e.address(), e.transfer_type())).collect::<Vec<_>>())
            .find(|(a, _)| *a == endpoint);
        found.map(|(_, t)| t)
    }

    /// Read `endpoint` continuously, `size` bytes a transfer, every packet to
    /// `sink`, until `unlisten` or close (or the device goes: End).
    ///
    /// One read is always waiting, with no timeout, and is cancelled only to
    /// stop. A read that times out is not harmless: libusb on macOS ends it by
    /// aborting the pipe and clearing the endpoint's halt on the device
    /// (darwin_abort_transfers: AbortPipe, ClearPipeStallBothEnds), a control
    /// request each time. Reads timed out every 100 ms sent the stock P1
    /// loader ten a second throughout a recovery upload; about 50 s into one
    /// it dropped off USB until power-cycled (a P1 HD VRX, 2026-12-16).
    pub fn listen(&self, h: u32, endpoint: u8, size: usize, sink: Sink) -> Result<u32, String> {
        let handle = self.handle(h)?;
        if endpoint & 0x80 == 0 {
            return Err("not an IN endpoint".into());
        }
        let interrupt = self.endpoint_kind(&handle, endpoint) == Some(TransferType::Interrupt);
        let stop = Arc::new(AtomicBool::new(false));
        let id = self.next.fetch_add(1, Ordering::Relaxed) + 1;
        let halt = stop.clone();
        let ctx = self.ctx.clone();
        let thread = std::thread::Builder::new()
            .name(format!("usb-in-{id}"))
            .spawn(move || read_until_stopped(&ctx, &handle, endpoint, interrupt, size, &halt, &sink))
            .map_err(|e| e.to_string())?;
        let mut open = self.open.lock().unwrap();
        let o = open.get_mut(&h).ok_or("The device is not open.")?;
        o.listeners.insert(id, Listener { stop, thread: Some(thread) });
        Ok(id)
    }

    pub fn close(&self, h: u32) {
        let Some(mut o) = self.open.lock().unwrap().remove(&h) else { return };
        for l in o.listeners.values() {
            l.stop.store(true, Ordering::Relaxed);
        }
        for l in o.listeners.values_mut() {
            if let Some(t) = l.thread.take() {
                let _ = t.join();
            }
        }
        for iface in o.claimed {
            let _ = o.handle.release_interface(iface);
            // back to the system's driver, as WebHID leaves it
            let _ = o.handle.attach_kernel_driver(iface);
        }
    }
}

/// The reading behind `Local::listen`: one asynchronous transfer, submitted
/// with no timeout and resubmitted as each completes; libusb's events handled
/// here in 100 ms steps so `halt` is seen, which cancels it. The callback may
/// run on any thread handling events (a pipelined write's too): it only
/// records the outcome, and the bytes are passed on here.
fn read_until_stopped(
    ctx: &Context,
    handle: &DeviceHandle<Context>,
    endpoint: u8,
    interrupt: bool,
    size: usize,
    halt: &AtomicBool,
    sink: &Sink,
) {
    use rusb::constants::*;
    use rusb::ffi;
    use std::sync::atomic::AtomicI32;
    struct Outcome { done: AtomicI32, status: AtomicI32, length: AtomicI32 }
    extern "system" fn done(t: *mut ffi::libusb_transfer) {
        unsafe {
            let o = &*((*t).user_data as *const Outcome);
            o.status.store((*t).status, Ordering::SeqCst);
            o.length.store((*t).actual_length, Ordering::SeqCst);
            o.done.store(1, Ordering::SeqCst);
        }
    }
    let mut buf = vec![0u8; size.clamp(1, 1 << 20)];
    let outcome = Box::new(Outcome { done: AtomicI32::new(0), status: AtomicI32::new(0), length: AtomicI32::new(0) });
    let t = unsafe { ffi::libusb_alloc_transfer(0) };
    if t.is_null() {
        sink(Event::End("libusb_alloc_transfer failed".into()));
        return;
    }
    // A device that went away ends the reading at once; any other error (a
    // stalled or aborted pipe) is retried, the pipe cleared, and ends it only
    // when it keeps failing.
    let mut failures = 0u32;
    let end = loop {
        if halt.load(Ordering::Relaxed) {
            break None;
        }
        outcome.done.store(0, Ordering::SeqCst);
        let r = unsafe {
            (*t).dev_handle = handle.as_raw();
            (*t).endpoint = endpoint;
            (*t).transfer_type = if interrupt { LIBUSB_TRANSFER_TYPE_INTERRUPT } else { LIBUSB_TRANSFER_TYPE_BULK };
            (*t).timeout = 0;
            (*t).flags = 0;
            (*t).length = buf.len() as i32;
            (*t).buffer = buf.as_mut_ptr();
            (*t).callback = done;
            (*t).user_data = &*outcome as *const Outcome as *mut libc::c_void;
            (*t).num_iso_packets = 0;
            ffi::libusb_submit_transfer(t)
        };
        if r != 0 {
            if r == LIBUSB_ERROR_NO_DEVICE || failures >= 20 {
                break Some(format!("{} (after {failures} retries)", rusb_error(r)));
            }
            failures += 1;
            std::thread::sleep(Duration::from_millis(20));
            continue;
        }
        let mut cancelled = false;
        while outcome.done.load(Ordering::SeqCst) == 0 {
            if !cancelled && halt.load(Ordering::Relaxed) {
                unsafe { ffi::libusb_cancel_transfer(t) };
                cancelled = true;
            }
            let tv = libc::timeval { tv_sec: 0, tv_usec: 100_000 };
            unsafe { ffi::libusb_handle_events_timeout_completed(ctx.as_raw(), &tv, outcome.done.as_ptr()) };
        }
        match outcome.status.load(Ordering::SeqCst) {
            LIBUSB_TRANSFER_COMPLETED => {
                failures = 0;
                let n = (outcome.length.load(Ordering::SeqCst).max(0) as usize).min(buf.len());
                if !halt.load(Ordering::Relaxed) {
                    sink(Event::Data(buf[..n].to_vec()));
                }
            }
            _ if halt.load(Ordering::Relaxed) => break None,
            LIBUSB_TRANSFER_NO_DEVICE => break Some(format!("No such device (it may have been disconnected) (after {failures} retries)")),
            LIBUSB_TRANSFER_OVERFLOW => failures = 0,
            status => {
                if failures >= 20 {
                    break Some(format!("transfer status {status} (after {failures} retries)"));
                }
                failures += 1;
                if status == LIBUSB_TRANSFER_STALL {
                    let _ = handle.clear_halt(endpoint);
                }
                std::thread::sleep(Duration::from_millis(20));
            }
        }
    };
    unsafe { ffi::libusb_free_transfer(t) };
    if let Some(why) = end {
        if !halt.load(Ordering::Relaxed) {
            sink(Event::End(why));
        }
    }
}

fn rusb_error(code: i32) -> String {
    match code {
        rusb::constants::LIBUSB_ERROR_NO_DEVICE => "No such device (it may have been disconnected)".into(),
        rusb::constants::LIBUSB_ERROR_BUSY => "Resource busy".into(),
        rusb::constants::LIBUSB_ERROR_PIPE => "Pipe error".into(),
        c => format!("libusb error {c}"),
    }
}
