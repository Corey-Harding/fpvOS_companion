//! What the page may reach through the app's modules: the one place a
//! compromised or mistaken page is bounded. Everything else (which protocol,
//! which bytes, which steps) is the page's, so a new target is usually a page
//! change; a USB id or a secret new to this list is an app update.

/// `usb` (claim, transfers; on macOS through the root helper) and `driver`.
/// (vendor, product, what it is)
pub const USB: &[(u16, u16, &str)] = &[
    (0x1d6b, 0x0100, "Artosyn U-Boot USB download gadget (P1, P1 ground units, SteadyDigital, P1 AIO)"),
];

/// `serial`: the ports the page may open, by USB id. Every unit's port in the
/// page's profiles (test/desktop-policy.test.mjs holds the two lists together);
/// no other serial device on the computer.
pub const SERIAL: &[(u16, u16, &str)] = &[
    (0x1d6b, 0x0104, "fpvOS (every unit), and its installer"),
    (0x4152, 0x8030, "fpvOS in bridge mode: the radio module's own port"),
    (0x1d6b, 0x8030, "fpvOS in bridge mode"),
    (0x1d77, 0xa4a2, "Ascent VRX Pro"),
    (0x1d76, 0x0101, "Ascent air units on stock firmware"),
    (0x1d75, 0x0101, "Ascent VRX on stock firmware"),
    (0x1d6b, 0x0101, "BETAFPV P1 units on stock firmware"),
    (0x1d6b, 0x0210, "Skyzone SteadyDigital on stock firmware"),
];

pub fn serial_allowed(vid: u16, pid: u16) -> bool {
    SERIAL.iter().any(|&(v, p, _)| (v, p) == (vid, pid))
}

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

/// Where a secret may go: one kind of unit, over the app's own USB link to it
/// (never the computer's network, where anything can hold an address), as
/// one user. The page names a secret; it cannot send it anywhere else.
pub struct SecretUse {
    pub name: &'static str,
    /// the unit's USB network (in NET)
    pub usb: (u16, u16),
    /// the addresses the unit has on it
    pub remotes: &'static [[u8; 4]],
    pub port: u16,
    pub user: &'static str,
}

pub const SECRETS: &[SecretUse] = &[
    // BETAFPV's root passwords on stock P1 firmware, comma-separated (stock
    // 1.0.44's is not 2.x's; .100 and .99 are theirs), built in from the
    // release environment (FPVOS_BETAFPV_STOCK_PASSWORDS), never in a repo.
    SecretUse { name: "betafpv-p1-stock-root", usb: (0x1d6b, 0x0101), remotes: &[[192, 168, 3, 99], [192, 168, 3, 100]], port: 22, user: "root" },
];

/// Whether the secret `name` may be the password of `user` at `remote`:`port`
/// on the USB link of device `usb`. Asked before its value is looked at.
pub fn secret_use(name: &str, usb: (u16, u16), remote: [u8; 4], port: u16, user: &str) -> Result<(), String> {
    let s = SECRETS.iter().find(|s| s.name == name).ok_or_else(|| format!("This app has no secret \"{name}\"."))?;
    if s.usb != usb || !s.remotes.contains(&remote) || s.port != port || s.user != user {
        return Err(format!("The app's \"{name}\" is not for that unit, address or user."));
    }
    Ok(())
}

/// Scrambled by build.rs (scramble.rs): not plain text in the executable.
const STOCK_PASSWORDS: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/stock-passwords.bin"));

/// Secrets the page may name but never read: the app puts them in itself,
/// where secret_use allows.
pub fn secret(name: &str) -> Option<String> {
    let hidden = match name {
        "betafpv-p1-stock-root" => STOCK_PASSWORDS,
        _ => return None,
    };
    // black_box: read back when asked for, not worked out by the compiler
    // (which would put the plain text in the executable after all)
    let plain = String::from_utf8(crate::scramble::scramble(std::hint::black_box(hidden))).ok()?;
    (!plain.trim_matches([',', ' ']).is_empty()).then_some(plain)
}

/// The names this build has a value for, for the page.
pub fn secret_names() -> Vec<&'static str> {
    SECRETS.iter().map(|s| s.name).filter(|n| secret(n).is_some()).collect()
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
        assert!(serial_allowed(0x1d6b, 0x0104) && serial_allowed(0x1d77, 0xa4a2));
        // a USB-serial adapter, a 3D printer's board: not ours
        assert!(!serial_allowed(0x0403, 0x6001) && !serial_allowed(0x1a86, 0x7523) && !serial_allowed(0x1d6b, 0x0100));
    }
    #[test]
    fn a_secret_only_goes_to_its_unit() {
        let name = "betafpv-p1-stock-root";
        assert!(secret_use(name, (0x1d6b, 0x0101), [192, 168, 3, 99], 22, "root").is_ok());
        assert!(secret_use(name, (0x1d6b, 0x0101), [192, 168, 3, 100], 22, "root").is_ok());
        // another address on the link, another port, another user, another device
        assert!(secret_use(name, (0x1d6b, 0x0101), [192, 168, 3, 1], 22, "root").is_err());
        assert!(secret_use(name, (0x1d6b, 0x0101), [192, 168, 2, 1], 22, "root").is_err());
        assert!(secret_use(name, (0x1d6b, 0x0101), [192, 168, 3, 99], 2222, "root").is_err());
        assert!(secret_use(name, (0x1d6b, 0x0101), [192, 168, 3, 99], 22, "admin").is_err());
        assert!(secret_use(name, (0x1d6b, 0x0104), [192, 168, 3, 99], 22, "root").is_err());
        assert!(secret_use("another", (0x1d6b, 0x0101), [192, 168, 3, 99], 22, "root").is_err());
        // every secret's device is one `net` opens, and every secret has its bounds
        assert!(SECRETS.iter().all(|s| net_allowed(s.usb.0, s.usb.1) && !s.remotes.is_empty()));
    }
    #[test]
    fn the_stock_passwords_are_read_back_as_set() {
        // what build.rs was given (in the tests' own binary only; none, in a
        // build without them)
        let set = option_env!("FPVOS_BETAFPV_STOCK_PASSWORDS").map(str::trim).filter(|p| !p.trim_matches([',', ' ']).is_empty());
        assert_eq!(secret("betafpv-p1-stock-root").as_deref(), set);
        assert_eq!(secret("another"), None);
    }
}
