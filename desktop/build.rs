#[path = "src/scramble.rs"]
mod scramble;

fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        winusb_helper();
    }
    stock_passwords();
    // The commands the page may call. Each gets an allow-<name> permission,
    // granted to the flasher's own pages only (capabilities/default.json).
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "desktop_info",
            "desktop_log",
            "open_external",
            "serial_list",
            "serial_open",
            "serial_write",
            "serial_close",
            "serial_signals",
            "usb_list",
            "usb_ready",
            "usb_open",
            "usb_claim",
            "usb_release",
            "usb_control_in",
            "usb_control_out",
            "usb_out",
            "usb_listen",
            "usb_close",
            "driver_prepare",
            "net_connect",
            "net_write",
            "net_close",
            "blob_put",
            "ssh_exec",
        ]),
    ))
    .expect("tauri build");
}

// BETAFPV's stock root passwords (FPVOS_BETAFPV_STOCK_PASSWORDS, from the
// release environment, comma-separated), for policy::secret: scrambled, so
// the executable does not hold them as plain text. None set: an empty file,
// and a build with no secret.
fn stock_passwords() {
    println!("cargo:rerun-if-env-changed=FPVOS_BETAFPV_STOCK_PASSWORDS");
    println!("cargo:rerun-if-changed=src/scramble.rs");
    let plain = std::env::var("FPVOS_BETAFPV_STOCK_PASSWORDS").unwrap_or_default();
    let dest = std::path::PathBuf::from(std::env::var("OUT_DIR").unwrap()).join("stock-passwords.bin");
    std::fs::write(dest, scramble::scramble(plain.trim().as_bytes())).unwrap();
}

// The WinUSB driver helper (libwdi, built by windows/build-winusb-helper.sh),
// embedded into the exe and written out when a driver is needed (engine::win).
// Taken from FPVOS_WINUSB_HELPER, else windows/out/fpvos-winusb.exe. Without
// one the build still works: the app then looks for the helper beside itself,
// and failing that `driver` fails with a message.
fn winusb_helper() {
    println!("cargo:rerun-if-env-changed=FPVOS_WINUSB_HELPER");
    let src = std::env::var("FPVOS_WINUSB_HELPER").unwrap_or_else(|_| "windows/out/fpvos-winusb.exe".into());
    println!("cargo:rerun-if-changed={src}");
    let dest = std::path::PathBuf::from(std::env::var("OUT_DIR").unwrap()).join("fpvos-winusb.exe");
    if std::fs::copy(&src, &dest).is_err() {
        println!("cargo:warning=no WinUSB helper at {src}: the app's driver module will ask for one");
        std::fs::write(&dest, b"").unwrap();
    }
}
