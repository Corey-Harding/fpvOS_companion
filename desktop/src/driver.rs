//! The `driver` module: get a device (policy::USB or policy::NET) ready for
//! the app's own USB code. On Windows that is WinUSB bound to it (or, for a
//! composite device, to its RNDIS function), once per PC, with one UAC
//! prompt; elsewhere nothing is needed here (libusb detaches the system's
//! driver itself: on macOS through the root helper for `usb`, and the stock
//! RNDIS gadget has no macOS driver to take it from).

use crate::policy;
use serde::Serialize;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Ready {
    /// A driver was installed just now (the UAC prompt was shown).
    pub installed: bool,
    /// Present on USB.
    pub present: bool,
}

#[cfg(not(windows))]
pub fn prepare(vid: u16, pid: u16) -> Result<Ready, String> {
    if !policy::driver_allowed(vid, pid) {
        return Err("Not a device this app prepares.".into());
    }
    Ok(Ready { installed: false, present: true })
}

#[cfg(windows)]
pub fn prepare(vid: u16, pid: u16) -> Result<Ready, String> {
    use crate::engine::win;
    use std::time::{Duration, Instant};
    if !policy::driver_allowed(vid, pid) {
        return Err("Not a device this app prepares.".into());
    }
    let id = format!("VID_{vid:04X}&PID_{pid:04X}");
    let composite = policy::net_allowed(vid, pid);
    // (interface, driver) of what WinUSB goes on: the RNDIS function of a
    // network gadget, else the device itself.
    let find = || -> Option<(Option<u8>, String)> {
        let devices = win::usb_devices();
        if composite {
            win::rndis_function(&devices, &id).map(|(mi, s)| (Some(mi), s))
        } else {
            devices.into_iter().find(|d| d.instance.contains(&id)).map(|d| (None, d.service))
        }
    };
    let Some((mi, service)) = find() else { return Ok(Ready { installed: false, present: false }) };
    if service.eq_ignore_ascii_case("winusb") {
        return Ok(Ready { installed: false, present: true });
    }
    let (name, dest) = if composite { ("fpvOS USB network", "driver-net") } else { ("fpvOS recovery bootloader", "driver") };
    win::bind_winusb(vid, pid, mi, name, dest)?;
    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        match find() {
            Some((_, s)) if s.eq_ignore_ascii_case("winusb") => return Ok(Ready { installed: true, present: true }),
            None => return Err("The device left USB while its driver was changed. Unplug it, plug it back in, and retry.".into()),
            _ if Instant::now() >= deadline => {
                return Err("Windows did not switch the device to WinUSB. Unplug it, plug it back in, and retry.".into())
            }
            _ => std::thread::sleep(Duration::from_millis(300)),
        }
    }
}
