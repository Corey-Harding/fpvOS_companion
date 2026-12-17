//! What the page may reach through the app's modules: the one place a
//! compromised or mistaken page is bounded. Everything else (which protocol,
//! which bytes, which steps) is the page's, so a new target is usually a page
//! change; a USB id or a secret new to this list is an app update.

/// `usb` (claim, transfers; on macOS through the root helper) and `driver`.
/// (vendor, product, what it is)
pub const USB: &[(u16, u16, &str)] = &[
    (0x1d6b, 0x0100, "Artosyn U-Boot USB download gadget (P1, P1 ground units, SteadyDigital, P1 AIO)"),
];

/// `net` (an RNDIS link with the app's own TCP stack), and `driver` on it.
pub const NET: &[(u16, u16, &str)] = &[
    (0x1d6b, 0x0101, "stock BETAFPV P1 firmware's USB network (the P1 AIO)"),
];

/// `ssh` over the computer's own network (not a USB link of the app's):
/// fpvOS on a unit's USB network, which every system brings up itself
/// (CDC NCM/ECM). (address, port, what it is)
pub const SYSTEM_SSH: &[([u8; 4], u16, &str)] = &[([192, 168, 2, 1], 22, "fpvOS on a P1 unit's USB network")];

pub fn system_ssh_allowed(host: [u8; 4], port: u16) -> bool {
    SYSTEM_SSH.iter().any(|&(h, p, _)| (h, p) == (host, port))
}

pub fn usb_allowed(vid: u16, pid: u16) -> bool {
    USB.iter().any(|&(v, p, _)| (v, p) == (vid, pid))
}

pub fn net_allowed(vid: u16, pid: u16) -> bool {
    NET.iter().any(|&(v, p, _)| (v, p) == (vid, pid))
}

pub fn driver_allowed(vid: u16, pid: u16) -> bool {
    usb_allowed(vid, pid) || net_allowed(vid, pid)
}

/// Secrets the page may name but never read: the app puts them in itself.
pub fn secret(name: &str) -> Option<&'static str> {
    match name {
        // BETAFPV's root passwords on stock P1 firmware, comma-separated (stock
        // 1.0.44's is not 2.x's), built in from the release environment
        // (FPVOS_BETAFPV_STOCK_PASSWORDS), never in a repo.
        "betafpv-p1-stock-root" => option_env!("FPVOS_BETAFPV_STOCK_PASSWORDS").filter(|p| !p.trim_matches([',', ' ']).is_empty()),
        _ => None,
    }
}

/// The names this build has a value for, for the page.
pub fn secret_names() -> Vec<&'static str> {
    ["betafpv-p1-stock-root"].into_iter().filter(|n| secret(n).is_some()).collect()
}

/// A USB link's addresses: both private (RFC 1918) and on one subnet, so a
/// connection can only go to the unit on the other end of the cable. (The
/// app's TCP stack has no route off the link anyway.)
pub fn link_addresses(local: [u8; 4], prefix: u8, remote: [u8; 4]) -> Result<(), String> {
    let private = |a: [u8; 4]| a[0] == 10 || (a[0] == 172 && (16..32).contains(&a[1])) || (a[0] == 192 && a[1] == 168);
    if !(8..=30).contains(&prefix) {
        return Err(format!("prefix /{prefix} is not a USB link's"));
    }
    if !private(local) || !private(remote) {
        return Err("only private addresses on the USB link".into());
    }
    let mask = u32::MAX << (32 - prefix as u32);
    if u32::from_be_bytes(local) & mask != u32::from_be_bytes(remote) & mask || local == remote {
        return Err("the unit's address must be on this computer's subnet of the link".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn link_addresses_stay_on_the_link() {
        assert!(link_addresses([192, 168, 3, 50], 24, [192, 168, 3, 99]).is_ok());
        assert!(link_addresses([192, 168, 3, 50], 24, [192, 168, 4, 99]).is_err());
        assert!(link_addresses([192, 168, 3, 50], 24, [8, 8, 8, 8]).is_err());
        assert!(link_addresses([192, 168, 3, 50], 0, [192, 168, 3, 99]).is_err());
        assert!(link_addresses([192, 168, 3, 50], 24, [192, 168, 3, 50]).is_err());
    }
    #[test]
    fn only_listed_ids() {
        assert!(usb_allowed(0x1d6b, 0x0100) && !usb_allowed(0x1d6b, 0x0101));
        assert!(net_allowed(0x1d6b, 0x0101) && !net_allowed(0x1d6b, 0x0100));
        assert!(!driver_allowed(0x046d, 0xc52b));
    }
}
