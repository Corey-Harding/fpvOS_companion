//! The P1 AIO's USB network and Windows' WinUSB binding, natively: the parts
//! of the Flasher Companion's engine (fpvOS_flasher_app dcdb19b) this app
//! uses, moved here so it builds from this repository alone.
//!
//! - `rndis`: a userspace RNDIS host on libusb (rusb's vendored libusb)
//! - `net`: one TCP connection over that link (smoltcp), as a local socket
//! - `ssh`: one command over SSH on that socket (libssh2)
//! - `win` (Windows): the present USB devices and their drivers, and WinUSB
//!   bound with the libwdi helper
//!
//! The page decides what to do with them (`recipes/`); `crate::net` and
//! `crate::driver` serve them to it within `crate::policy`.

#![allow(dead_code)]

pub mod net;
pub mod rndis;
pub mod ssh;
#[cfg(target_os = "windows")]
pub mod win;

/// If the Windows device `instance` (upper case) is the RNDIS function of the
/// composite device `id` (e.g. "VID_1D6B&PID_0101"), its interface number:
/// the `MI_xx` of a child that its compatible ids, or the driver bound to it
/// (`service`), say is RNDIS. A stock AIO declares it as Linux's RNDIS gadget
/// does, an interface association of class 02/06/00 (seen on a tester's
/// unit, 2026-12-01); E0/01/03 (wireless, RNDIS), the bare CDC form
/// (02/02/FF) and Windows' own `MS_COMP_RNDIS` match too. Compatible ids come
/// from the descriptors, so this still matches once WinUSB is bound in place
/// of Windows' RNDIS driver. Whether the function really is RNDIS is settled
/// when the link is opened (`rndis::RndisLink::open`, then the handshake).
#[cfg(any(target_os = "windows", test))]
pub fn rndis_child(instance: &str, compatible: &[String], service: &str, id: &str) -> Option<u8> {
    let child = format!("{id}&MI_");
    let at = instance.find(&child)? + child.len();
    let mi = u8::from_str_radix(instance.get(at..at + 2)?, 16).ok()?;
    let by_id = compatible.iter().any(|c| {
        c.contains("CLASS_02&SUBCLASS_06&PROT_00")
            || c.contains("CLASS_E0&SUBCLASS_01&PROT_03")
            || c.contains("CLASS_02&SUBCLASS_02&PROT_FF")
            || c.contains("MS_COMP_RNDIS")
    });
    let by_driver = service.to_ascii_lowercase().contains("rndis");
    (by_id || by_driver).then_some(mi)
}

#[cfg(test)]
mod tests {
    use super::rndis_child;

    #[test]
    fn stock_rndis_function_is_found_and_nothing_else() {
        let ids = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        const P1: &str = "VID_1D6B&PID_0101";
        // Stock's RNDIS function, as Windows lists it (in-box driver or WinUSB).
        let rndis = ids(&["USB\\CLASS_E0&SUBCLASS_01&PROT_03", "USB\\CLASS_E0&SUBCLASS_01", "USB\\CLASS_E0"]);
        assert_eq!(rndis_child("USB\\VID_1D6B&PID_0101&MI_00\\7&2F3A1B2&0&0000", &rndis, "", P1), Some(0));
        let ms = ids(&["USB\\MS_COMP_RNDIS&MS_SUBCOMP_5162001", "USB\\MS_COMP_RNDIS"]);
        assert_eq!(rndis_child("USB\\VID_1D6B&PID_0101&MI_00\\7&2F3A1B2&0&0000", &ms, "", P1), Some(0));
        // Its serial port (CDC ACM) and a ground unit's MTP are not it.
        let acm = ids(&["USB\\CLASS_02&SUBCLASS_02&PROT_01", "USB\\CLASS_02&SUBCLASS_02", "USB\\CLASS_02"]);
        assert_eq!(rndis_child("USB\\VID_1D6B&PID_0101&MI_02\\7&2F3A1B2&0&0002", &acm, "", P1), None);
        let mtp = ids(&["USB\\CLASS_06&SUBCLASS_01&PROT_01"]);
        assert_eq!(rndis_child("USB\\VID_1D6B&PID_0101&MI_02\\7&2F3A1B2&0&0002", &mtp, "", P1), None);
        // The parent composite device, and another product, are not it.
        assert_eq!(rndis_child("USB\\VID_1D6B&PID_0101\\5&1A2B3C&0&3", &rndis, "", P1), None);
        assert_eq!(rndis_child("USB\\VID_1D6B&PID_0104&MI_00\\7&1&0&0000", &rndis, "", P1), None);
        // a tester's stock AIO (2026-12-01): Linux's RNDIS gadget, under Windows' RNDIS driver or none
        let linux = vec!["USB\\COMPAT_VID_1D6B&CLASS_02&SUBCLASS_06&PROT_00".to_string()];
        assert_eq!(rndis_child("USB\\VID_1D6B&PID_0101&MI_00\\8&1F948C3&0&0000", &linux, "usbrndis6", P1), Some(0));
        assert_eq!(rndis_child("USB\\VID_1D6B&PID_0101&MI_00\\8&1F948C3&0&0000", &linux, "", P1), Some(0));
        assert_eq!(rndis_child("USB\\VID_1D6B&PID_0101&MI_00\\8&1F948C3&0&0000", &[], "usbrndis6", P1), Some(0));
        let serial = vec!["USB\\COMPAT_VID_1D6B&CLASS_02&SUBCLASS_02&PROT_01".to_string()];
        assert_eq!(rndis_child("USB\\VID_1D6B&PID_0101&MI_02\\8&1F948C3&0&0002", &serial, "usbser", P1), None);
    }
}
