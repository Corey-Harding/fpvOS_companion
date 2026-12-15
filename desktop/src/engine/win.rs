//! Windows, natively: the present USB devices and their drivers (SetupAPI),
//! and WinUSB bound to a device or one of its interfaces by the app's libwdi
//! helper, run elevated (one UAC prompt). From the Flasher Companion's
//! win.rs and engine.rs (fpvOS_flasher_app dcdb19b), trimmed to what the
//! `driver` module uses. No PowerShell: a hidden `powershell -ExecutionPolicy
//! Bypass` is exactly what antivirus heuristics look for, and it was slow besides.

#![allow(non_snake_case, clippy::upper_case_acronyms)]

use std::ffi::c_void;
use std::os::windows::ffi::OsStrExt;
use std::path::Path;
use std::ptr::{null, null_mut};

type HANDLE = *mut c_void;
type HDEVINFO = *mut c_void;
type HKEY = *mut c_void;
type BOOL = i32;

const INVALID_HANDLE_VALUE: HANDLE = -1isize as HANDLE;
const DIGCF_PRESENT: u32 = 0x2;
const DIGCF_ALLCLASSES: u32 = 0x4;
const SPDRP_SERVICE: u32 = 0x4;
const SPDRP_COMPATIBLEIDS: u32 = 0x2;
const REG_SZ: u32 = 1;
const SEE_MASK_NOCLOSEPROCESS: u32 = 0x40;
const SEE_MASK_NOASYNC: u32 = 0x100;
const SW_HIDE: i32 = 0;
const INFINITE: u32 = 0xFFFF_FFFF;
const ERROR_CANCELLED: u32 = 1223;

#[repr(C)]
struct GUID {
    data1: u32,
    data2: u16,
    data3: u16,
    data4: [u8; 8],
}

#[repr(C)]
struct SP_DEVINFO_DATA {
    cbSize: u32,
    class_guid: GUID,
    dev_inst: u32,
    reserved: usize,
}

#[repr(C)]
struct SHELLEXECUTEINFOW {
    cbSize: u32,
    fMask: u32,
    hwnd: *mut c_void,
    lpVerb: *const u16,
    lpFile: *const u16,
    lpParameters: *const u16,
    lpDirectory: *const u16,
    nShow: i32,
    hInstApp: *mut c_void,
    lpIDList: *mut c_void,
    lpClass: *const u16,
    hkeyClass: HKEY,
    dwHotKey: u32,
    hIconOrMonitor: *mut c_void,
    hProcess: HANDLE,
}

#[link(name = "setupapi")]
extern "system" {
    fn SetupDiGetClassDevsW(class: *const GUID, enumerator: *const u16, parent: *mut c_void, flags: u32) -> HDEVINFO;
    fn SetupDiEnumDeviceInfo(set: HDEVINFO, index: u32, data: *mut SP_DEVINFO_DATA) -> BOOL;
    fn SetupDiGetDeviceInstanceIdW(set: HDEVINFO, data: *mut SP_DEVINFO_DATA, id: *mut u16, len: u32, need: *mut u32) -> BOOL;
    fn SetupDiGetDeviceRegistryPropertyW(
        set: HDEVINFO,
        data: *mut SP_DEVINFO_DATA,
        property: u32,
        kind: *mut u32,
        buf: *mut u8,
        len: u32,
        need: *mut u32,
    ) -> BOOL;
    fn SetupDiDestroyDeviceInfoList(set: HDEVINFO) -> BOOL;
}

#[link(name = "kernel32")]
extern "system" {
    fn CloseHandle(h: HANDLE) -> BOOL;
    fn WaitForSingleObject(h: HANDLE, ms: u32) -> u32;
    fn GetExitCodeProcess(h: HANDLE, code: *mut u32) -> BOOL;
    fn GetLastError() -> u32;
}

#[link(name = "shell32")]
extern "system" {
    fn ShellExecuteExW(info: *mut SHELLEXECUTEINFOW) -> BOOL;
}

fn wide(s: impl AsRef<std::ffi::OsStr>) -> Vec<u16> {
    s.as_ref().encode_wide().chain(std::iter::once(0)).collect()
}

fn from_wide(buf: &[u16]) -> String {
    let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    String::from_utf16_lossy(&buf[..end])
}

/// A present device: its instance id (upper case, e.g. `USB\VID_1D6B&PID_0100\…`)
/// the service (driver) bound to it, empty for none, and its compatible ids
/// (upper case, e.g. `USB\CLASS_06&SUBCLASS_01&PROT_01`).
pub struct Device {
    pub instance: String,
    pub service: String,
    pub compatible: Vec<String>,
}

/// The RNDIS network function of the composite device `id` (e.g.
/// "VID_1D6B&PID_0101"): its interface number and the driver bound to it
/// (see `super::rndis_child` for what counts as RNDIS).
pub fn rndis_function(devices: &[Device], id: &str) -> Option<(u8, String)> {
    devices.iter().find_map(|d| super::rndis_child(&d.instance, &d.compatible, &d.service, id).map(|mi| (mi, d.service.clone())))
}

/// The present devices of one setup class, or (no class) everything the USB
/// enumerator reports.
fn devices(class: Option<&GUID>, mut each: impl FnMut(HDEVINFO, &mut SP_DEVINFO_DATA, String)) {
    let usb = wide("USB");
    let (guid, enumerator, flags) = match class {
        Some(g) => (g as *const GUID, null(), DIGCF_PRESENT),
        None => (null(), usb.as_ptr(), DIGCF_PRESENT | DIGCF_ALLCLASSES),
    };
    unsafe {
        let set = SetupDiGetClassDevsW(guid, enumerator, null_mut(), flags);
        if set == INVALID_HANDLE_VALUE {
            return;
        }
        let mut i = 0;
        loop {
            let mut data: SP_DEVINFO_DATA = std::mem::zeroed();
            data.cbSize = std::mem::size_of::<SP_DEVINFO_DATA>() as u32;
            if SetupDiEnumDeviceInfo(set, i, &mut data) == 0 {
                break;
            }
            i += 1;
            let mut id = [0u16; 512];
            if SetupDiGetDeviceInstanceIdW(set, &mut data, id.as_mut_ptr(), id.len() as u32, null_mut()) != 0 {
                each(set, &mut data, from_wide(&id).to_uppercase());
            }
        }
        SetupDiDestroyDeviceInfoList(set);
    }
}

/// Every present device on the USB bus, with its driver.
pub fn usb_devices() -> Vec<Device> {
    let mut out = Vec::new();
    devices(None, |set, data, instance| {
        let mut buf = [0u16; 256];
        let ok = unsafe {
            SetupDiGetDeviceRegistryPropertyW(
                set,
                data,
                SPDRP_SERVICE,
                null_mut(),
                buf.as_mut_ptr() as *mut u8,
                (buf.len() * 2) as u32,
                null_mut(),
            )
        };
        let service = if ok != 0 { from_wide(&buf) } else { String::new() };
        // REG_MULTI_SZ: strings one after another, an empty one ends the list.
        let mut ids = [0u16; 1024];
        let ok = unsafe {
            SetupDiGetDeviceRegistryPropertyW(
                set,
                data,
                SPDRP_COMPATIBLEIDS,
                null_mut(),
                ids.as_mut_ptr() as *mut u8,
                (ids.len() * 2) as u32,
                null_mut(),
            )
        };
        let compatible = if ok != 0 {
            ids.split(|&c| c == 0).take_while(|s| !s.is_empty()).map(|s| String::from_utf16_lossy(s).to_uppercase()).collect()
        } else {
            Vec::new()
        };
        out.push(Device { instance, service, compatible });
    });
    out
}

/// How an elevated run ended.
pub enum Elevated {
    Exited(u32),
    Declined,
    Failed(u32),
}

/// Run `exe` with `args` as administrator (the UAC prompt) and wait for it.
pub fn run_elevated(exe: &Path, args: &str) -> Elevated {
    let verb = wide("runas");
    let file = wide(exe.as_os_str());
    let params = wide(args);
    unsafe {
        let mut info: SHELLEXECUTEINFOW = std::mem::zeroed();
        info.cbSize = std::mem::size_of::<SHELLEXECUTEINFOW>() as u32;
        info.fMask = SEE_MASK_NOCLOSEPROCESS | SEE_MASK_NOASYNC;
        info.lpVerb = verb.as_ptr();
        info.lpFile = file.as_ptr();
        info.lpParameters = params.as_ptr();
        info.nShow = SW_HIDE;
        if ShellExecuteExW(&mut info) == 0 {
            let e = GetLastError();
            return if e == ERROR_CANCELLED { Elevated::Declined } else { Elevated::Failed(e) };
        }
        if info.hProcess.is_null() {
            return Elevated::Failed(0);
        }
        WaitForSingleObject(info.hProcess, INFINITE);
        let mut code = 1u32;
        GetExitCodeProcess(info.hProcess, &mut code);
        CloseHandle(info.hProcess);
        Elevated::Exited(code)
    }
}

// ---- WinUSB, through the libwdi helper --------------------------------------

// The fpvos-winusb.exe helper (libwdi, as Zadig uses; windows/build-winusb-helper.sh),
// embedded at build time from FPVOS_WINUSB_HELPER (build.rs); empty when the
// build had none.
const EMBEDDED_HELPER: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/fpvos-winusb.exe"));

// The app's own folder under %LOCALAPPDATA% (not Temp), for the helper and
// the driver files it prepares.
fn app_dir() -> std::path::PathBuf {
    std::env::var_os("LOCALAPPDATA").map(std::path::PathBuf::from).unwrap_or_else(std::env::temp_dir).join("fpvOS Companion")
}

// The embedded helper, written fresh to a per-version file (never a stale
// copy), else one shipped beside the app.
fn helper_path() -> Option<std::path::PathBuf> {
    if !EMBEDDED_HELPER.is_empty() {
        let dir = app_dir();
        let path = dir.join(format!("fpvos-winusb-{}.exe", env!("CARGO_PKG_VERSION")));
        if std::fs::create_dir_all(&dir).is_ok() && std::fs::write(&path, EMBEDDED_HELPER).is_ok() {
            return Some(path);
        }
    }
    let beside = std::env::current_exe().ok()?.with_file_name("fpvos-winusb.exe");
    beside.is_file().then_some(beside)
}

/// Bind WinUSB to the USB device `vid:pid`, or to one interface `iid` (its
/// `MI_xx`) of a composite one, with the helper run as administrator: one
/// UAC prompt. The driver files go to `dest` under the app's folder.
pub fn bind_winusb(vid: u16, pid: u16, iid: Option<u8>, name: &str, dest: &str) -> Result<(), String> {
    let helper = helper_path().ok_or("This build has no WinUSB driver helper (fpvos-winusb.exe).")?;
    let dest = app_dir().join(dest);
    let iid = iid.map(|i| format!(" --iid {i}")).unwrap_or_default();
    let args = format!(
        "--vid 0x{vid:04X} --pid 0x{pid:04X}{iid} --type 0 --name \"{name}\" --manufacturer fpvOS --silent --dest \"{}\"",
        dest.display()
    );
    match run_elevated(&helper, &args) {
        Elevated::Exited(0) => Ok(()),
        Elevated::Exited(code) => Err(format!("The WinUSB driver install failed (code {code}).")),
        Elevated::Declined => Err("The driver install was not approved.".into()),
        Elevated::Failed(e) => Err(format!("Could not start the driver install (error {e}).")),
    }
}
