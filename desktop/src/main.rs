//! fpvOS Companion, the desktop app: a window on the Companion's own page
//! (https://gehee.github.io/fpvOS_webapp/), with native modules under it.
//! The page owns every device's logic (desktop-shim.js and the per-target
//! recipes are the site's, updated with each deploy); the app gives it a
//! small, versioned set of USB building blocks, bounded by policy.rs:
//!
//!   serial  the units' serial ports, policy::SERIAL (Web Serial, in the shim)
//!   usb     claim an interface, control/bulk/interrupt transfers, for the
//!           devices policy::USB lists (WebHID for the bootloader, in the shim)
//!   driver  Windows: WinUSB on such a device, once per PC
//!   net     TCP to a unit over its USB network (RNDIS), the app's own stack
//!   ssh     a command on a unit over `net`, with the app's named secrets;
//!           2: or on fpvOS over the system's own network (policy::SYSTEM_SSH)
//!
//! The app injects only `FPVOS_DESKTOP` (desktop_info: version, modules) into
//! the page; the page's shim builds its APIs on the commands below.
//!
//!   fpvos-companion [--page URL]   the window, on the live page or URL (a
//!                                /preview/ page, or a checkout served on
//!                                localhost: that one address then gets the
//!                                commands too); also FPVOS_COMPANION_URL
//!   fpvos-companion --gist ID[/REV]   the page on a gist's test catalog
//!   fpvos-companion://gist/ID[/REV]   the same from a link, once asked
//!                                (src/gist.rs); a second start hands its
//!                                link or --gist to the app already open
//!   fpvos-companion --usb-helper SOCK   (macOS, run as root by the app itself)

#![cfg_attr(all(not(debug_assertions), target_os = "windows"), windows_subsystem = "windows")]

mod driver;
mod engine;
mod gist;
#[cfg(target_os = "macos")]
mod handover;
mod helper;
mod net;
mod policy;
mod scramble;
mod serial;
mod usb;

use serde_json::json;
use std::borrow::Cow;
use std::collections::HashMap;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use tauri::ipc::{Channel, InvokeResponseBody, Request};
use tauri::{AppHandle, Manager, State, Url, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_deep_link::DeepLinkExt;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

const LIVE_PAGE: &str = "https://gehee.github.io/fpvOS_companion/";

/// The module API's versions. A module's version goes up when the page can
/// do something with it that an older app cannot; the page's recipes say
/// which they need, and ask for a newer app when this one is older.
const MODULES: &[(&str, u32)] = &[("serial", 1), ("usb", 1), ("driver", 1), ("net", 1), ("ssh", 2)];

/// A checkout's page the app was started on (--page http://127.0.0.1:PORT/):
/// its origin, "http://127.0.0.1:8781". The one address on this computer that
/// is shown in the window and gets the commands; none without --page.
static DEV_PAGE: std::sync::OnceLock<Option<String>> = std::sync::OnceLock::new();

/// A page served on this computer: its origin.
fn local_origin(url: &Url) -> Option<String> {
    (url.scheme() == "http" && matches!(url.host_str(), Some("localhost" | "127.0.0.1"))).then(|| url.origin().ascii_serialization())
}

/// Pages the window may show, and that get the native commands (as in
/// capabilities/default.json, and dev_capability): the Companion's site, or
/// the checkout the app was started on.
fn is_flasher_page(url: &Url) -> bool {
    is_page(url, DEV_PAGE.get().and_then(|o| o.as_deref()))
}

fn is_page(url: &Url, dev: Option<&str>) -> bool {
    match url.scheme() {
        // the Companion's site (its live page and the previews under it)
        "https" => url.host_str() == Some("gehee.github.io") && url.path().starts_with("/fpvOS_companion/"),
        "http" => dev.is_some() && local_origin(url).as_deref() == dev,
        // the app's own fallback page, and about:blank
        "tauri" | "about" | "data" | "blob" => true,
        _ => url.host_str() == Some("tauri.localhost"),
    }
}

/// The commands for the checkout's page: capabilities/default.json's own
/// list, for that one origin (any other port on this computer gets none).
fn dev_capability(origin: &str) -> String {
    let mut cap: serde_json::Value = serde_json::from_str(include_str!("../capabilities/default.json")).expect("capabilities/default.json");
    let c = cap.as_object_mut().expect("a capability");
    c.remove("$schema");
    c.insert("identifier".into(), json!("companion-dev-page"));
    c.insert("description".into(), json!("The checkout the app was started on with --page."));
    c.insert("remote".into(), json!({ "urls": [format!("{origin}/*")] }));
    cap.to_string()
}

fn open_in_browser(url: &str) -> Result<(), String> {
    let u = Url::parse(url).map_err(|e| e.to_string())?;
    if !matches!(u.scheme(), "https" | "http") {
        return Err("only web links open".into());
    }
    #[cfg(target_os = "macos")]
    let r = std::process::Command::new("open").arg(u.as_str()).spawn();
    #[cfg(target_os = "windows")]
    let r = std::process::Command::new("rundll32").args(["url.dll,FileProtocolHandler", u.as_str()]).spawn();
    #[cfg(all(unix, not(target_os = "macos")))]
    let r = std::process::Command::new("xdg-open").arg(u.as_str()).spawn();
    r.map(drop).map_err(|e| e.to_string())
}

/// The `usb` backend, started on first use (on macOS: the helper's prompt),
/// and a lister of its own: listing needs no rights on any system, so the
/// device chooser shows a bootloader without asking for an administrator.
#[derive(Default)]
struct Usb(Mutex<Option<Arc<helper::Backend>>>, std::sync::OnceLock<usb::Local>);

impl Usb {
    fn lister(&self) -> Result<&usb::Local, String> {
        if let Some(l) = self.1.get() {
            return Ok(l);
        }
        let l = usb::Local::new()?;
        Ok(self.1.get_or_init(|| l))
    }

    fn backend(&self) -> Result<Arc<helper::Backend>, String> {
        let mut b = self.0.lock().unwrap();
        if b.is_none() {
            *b = Some(Arc::new(helper::Backend::start()?));
        }
        Ok(b.clone().unwrap())
    }
}

/// Bytes the page staged for a later command (ssh_exec's standard input).
#[derive(Default)]
struct Blobs(Mutex<HashMap<u32, Vec<u8>>>, AtomicU32);

fn header<T: std::str::FromStr>(req: &Request<'_>, name: &str) -> Result<T, String> {
    req.headers()
        .get(name)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.parse().ok())
        .ok_or_else(|| format!("missing {name}"))
}

/// A command's bytes. Tauri sends them raw over its ipc:// fetch, but on
/// macOS WebKit refuses that fetch from an https page (the live site): every
/// call there goes by postMessage instead, which carries the bytes as a JSON
/// array of numbers. Both are the same bytes.
fn raw_body<'a>(req: &'a Request<'_>) -> Result<Cow<'a, [u8]>, String> {
    match req.body() {
        tauri::ipc::InvokeBody::Raw(b) => Ok(Cow::Borrowed(b)),
        tauri::ipc::InvokeBody::Json(serde_json::Value::Array(a)) => a
            .iter()
            .map(|v| v.as_u64().and_then(|n| u8::try_from(n).ok()))
            .collect::<Option<Vec<u8>>>()
            .map(Cow::Owned)
            .ok_or_else(|| "expected bytes".into()),
        _ => Err("expected bytes".into()),
    }
}

/// A batch body: each packet a 16-bit little-endian length, then its bytes.
fn batch(body: &[u8]) -> Result<Vec<&[u8]>, String> {
    let mut packets = Vec::new();
    let mut rest = body;
    while !rest.is_empty() {
        if rest.len() < 2 {
            return Err("truncated batch".into());
        }
        let n = u16::from_le_bytes([rest[0], rest[1]]) as usize;
        packets.push(rest.get(2..2 + n).ok_or("truncated batch")?);
        rest = &rest[2 + n..];
    }
    Ok(packets)
}

fn bytes_or_json(ch: &Channel, e: Result<Vec<u8>, serde_json::Value>) {
    let _ = match e {
        Ok(b) => ch.send(InvokeResponseBody::Raw(b)),
        Err(v) => ch.send(InvokeResponseBody::Json(v.to_string())),
    };
}

#[tauri::command]
fn desktop_info() -> serde_json::Value {
    json!({
        "version": env!("CARGO_PKG_VERSION"),
        "os": std::env::consts::OS,
        "modules": MODULES.iter().map(|(k, v)| (k.to_string(), json!(v))).collect::<serde_json::Map<_, _>>(),
        "serial": policy::SERIAL.iter().map(|(v, p, _)| json!({ "vendorId": v, "productId": p })).collect::<Vec<_>>(),
        "usb": policy::USB.iter().map(|(v, p, _)| json!({ "vendorId": v, "productId": p })).collect::<Vec<_>>(),
        "net": policy::NET.iter().map(|(v, p, _)| json!({ "vendorId": v, "productId": p })).collect::<Vec<_>>(),
        "secrets": policy::secret_names(),
        "systemSsh": policy::SYSTEM_SSH.iter().map(|(h, p, _)| json!({ "host": h, "port": p })).collect::<Vec<_>>(),
    })
}

/// A line from the page to the app's stderr (debugging; FPVOS_DESKTOP_EVAL).
#[tauri::command]
fn desktop_log(text: String) {
    eprintln!("page: {text}");
}

#[tauri::command]
fn open_external(url: String) -> Result<(), String> {
    open_in_browser(&url)
}

// ---- serial ----------------------------------------------------------------

#[tauri::command(async)]
fn serial_list() -> Result<Vec<serial::PortInfo>, String> {
    serial::list()
}

#[tauri::command(async)]
fn serial_open(state: State<'_, serial::Serial>, path: String, baud_rate: u32, on_data: Channel) -> Result<u32, String> {
    state.open(&path, baud_rate, move |e| match e {
        serial::Event::Bytes(b) => bytes_or_json(&on_data, Ok(b)),
        serial::Event::Lost(why) => bytes_or_json(&on_data, Err(json!({ "lost": why }))),
    })
}

#[tauri::command(async)]
fn serial_write(state: State<'_, serial::Serial>, request: Request<'_>) -> Result<(), String> {
    state.write(header(&request, "x-port")?, &raw_body(&request)?)
}

#[tauri::command(async)]
fn serial_signals(
    state: State<'_, serial::Serial>,
    id: u32,
    dtr: Option<bool>,
    rts: Option<bool>,
    brk: Option<bool>,
) -> Result<(), String> {
    state.signals(id, dtr, rts, brk)
}

#[tauri::command(async)]
fn serial_close(state: State<'_, serial::Serial>, id: u32) {
    state.close(id)
}

// ---- usb -------------------------------------------------------------------

/// The allowed devices present, listed with no rights (on macOS the root
/// helper starts on the first open, or at usb_ready).
#[tauri::command(async)]
fn usb_list(state: State<'_, Usb>) -> Result<Vec<usb::UsbDevice>, String> {
    state.lister()?.list()
}

/// Start the backend now (on macOS: the administrator prompt), so a recipe
/// asks before its step begins rather than halfway through it.
#[tauri::command(async)]
fn usb_ready(state: State<'_, Usb>) -> Result<(), String> {
    state.backend().map(drop)
}

#[tauri::command(async)]
fn usb_open(state: State<'_, Usb>, key: String) -> Result<u32, String> {
    state.backend()?.open(&key)
}

#[tauri::command(async)]
fn usb_claim(state: State<'_, Usb>, handle: u32, interface: u8) -> Result<(), String> {
    state.backend()?.claim(handle, interface)
}

#[tauri::command(async)]
fn usb_release(state: State<'_, Usb>, handle: u32, interface: u8) -> Result<(), String> {
    state.backend()?.release(handle, interface)
}

#[tauri::command(async)]
fn usb_control_in(state: State<'_, Usb>, handle: u32, setup: usb::Setup, length: u16) -> Result<InvokeResponseBody, String> {
    state.backend()?.control_in(handle, setup, length).map(InvokeResponseBody::Raw)
}

/// Body: the data; x-device, and the setup as x-setup (JSON).
#[tauri::command(async)]
fn usb_control_out(state: State<'_, Usb>, request: Request<'_>) -> Result<(), String> {
    let setup: String = header(&request, "x-setup")?;
    let setup = serde_json::from_str(&setup).map_err(|e| e.to_string())?;
    state.backend()?.control_out(header(&request, "x-device")?, setup, &raw_body(&request)?)
}

/// One packet to x-endpoint, or with x-batch several, each its own transfer,
/// in order; the first failure stops the rest.
#[tauri::command(async)]
fn usb_out(state: State<'_, Usb>, request: Request<'_>) -> Result<(), String> {
    let (h, ep, body): (u32, u8, _) = (header(&request, "x-device")?, header(&request, "x-endpoint")?, raw_body(&request)?);
    let packets = if request.headers().get("x-batch").is_some() { batch(&body)? } else { vec![&body[..]] };
    state.backend()?.out(h, ep, &packets)
}

/// Read `endpoint` continuously: each packet to `on_data`, then {"end"}.
#[tauri::command(async)]
fn usb_listen(state: State<'_, Usb>, handle: u32, endpoint: u8, size: usize, on_data: Channel) -> Result<u32, String> {
    state.backend()?.listen(
        handle,
        endpoint,
        size,
        Box::new(move |e| match e {
            usb::Event::Data(b) => bytes_or_json(&on_data, Ok(b)),
            usb::Event::End(why) => bytes_or_json(&on_data, Err(json!({ "end": why }))),
        }),
    )
}

#[tauri::command(async)]
fn usb_close(state: State<'_, Usb>, handle: u32) {
    if let Ok(b) = state.backend() {
        b.close(handle)
    }
}

// ---- driver ----------------------------------------------------------------

#[tauri::command(async)]
fn driver_prepare(vendor_id: u16, product_id: u16) -> Result<driver::Ready, String> {
    driver::prepare(vendor_id, product_id)
}

// ---- net, ssh --------------------------------------------------------------

#[tauri::command(async)]
fn net_connect(state: State<'_, net::Net>, link: net::Link, on_event: Channel) -> Result<u32, String> {
    state.connect(
        &link,
        Box::new(move |e| match e {
            net::Event::Data(b) => bytes_or_json(&on_event, Ok(b)),
            net::Event::Json(v) => bytes_or_json(&on_event, Err(v)),
        }),
    )
}

#[tauri::command(async)]
fn net_write(state: State<'_, net::Net>, request: Request<'_>) -> Result<(), String> {
    state.write(header(&request, "x-conn")?, &raw_body(&request)?)
}

#[tauri::command(async)]
fn net_close(state: State<'_, net::Net>, id: u32) -> Result<(), String> {
    state.close(id)
}

/// Stage bytes for a later command (ssh_exec's input); their id.
#[tauri::command]
fn blob_put(state: State<'_, Blobs>, request: Request<'_>) -> Result<u32, String> {
    let id = state.1.fetch_add(1, Ordering::Relaxed) + 1;
    state.0.lock().unwrap().insert(id, raw_body(&request)?.into_owned());
    Ok(id)
}

#[tauri::command(async)]
fn ssh_exec(blobs: State<'_, Blobs>, exec: net::Exec, input: Option<u32>, on_event: Channel) -> Result<serde_json::Value, String> {
    let input = match input {
        Some(id) => blobs.0.lock().unwrap().remove(&id).ok_or("The input is gone.")?,
        None => Vec::new(),
    };
    net::exec(
        exec,
        input,
        Box::new(move |e| match e {
            net::Event::Data(b) => bytes_or_json(&on_event, Ok(b)),
            net::Event::Json(v) => bytes_or_json(&on_event, Err(v)),
        }),
    )
}

/// The page to start on, and, for a checkout on this computer, its origin
/// (DEV_PAGE).
fn page_url(args: &[String]) -> (Url, Option<String>) {
    let given = args
        .iter()
        .position(|a| a == "--page")
        .and_then(|i| args.get(i + 1).cloned())
        .or_else(|| std::env::var("FPVOS_COMPANION_URL").ok());
    start_page(given.as_deref())
}

fn start_page(given: Option<&str>) -> (Url, Option<String>) {
    match given.map(Url::parse) {
        Some(Ok(u)) if local_origin(&u).is_some() => {
            let origin = local_origin(&u);
            (u, origin)
        }
        Some(Ok(u)) if is_page(&u, None) && u.scheme() == "https" => (u, None),
        Some(_) => {
            eprintln!("--page: only the Companion's site or localhost; using {LIVE_PAGE}");
            (Url::parse(LIVE_PAGE).unwrap(), None)
        }
        None => (Url::parse(LIVE_PAGE).unwrap(), None),
    }
}

/// The window to the front.
fn focus(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

/// The window's page on a gist's test catalog (its ?gist=, the page's own way).
fn show_gist(app: &AppHandle, page: &Url, g: &gist::GistRef) {
    let Some(window) = app.get_webview_window("main") else { return };
    // the page the window is on (a checkout on localhost stays one), else the start page
    let base = window.url().ok().filter(is_flasher_page).filter(|u| matches!(u.scheme(), "https" | "http")).unwrap_or_else(|| page.clone());
    let _ = window.navigate(gist::page_with(&base, g));
    focus(app);
}

/// A fpvos-companion:// link the system handed over: any page can send one,
/// so the catalog changes only once the user says so.
fn open_link(app: &AppHandle, page: &Url, link: &str) {
    let Some(g) = gist::parse_link(link) else {
        eprintln!("link: not a test catalog link: {link}");
        return;
    };
    let (app, page) = (app.clone(), page.clone());
    let pinned = g.revision.as_deref().map(|r| format!(" at revision {r}")).unwrap_or_default();
    app.clone()
        .dialog()
        .message(format!(
            "Use test catalog {}{pinned}?\n\nIts images are not fpvOS releases: install them only if you know where the link came from.",
            g.id
        ))
        .title("fpvOS Companion")
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom("Use it".into(), "Cancel".into()))
        .show(move |yes| {
            if yes {
                show_gist(&app, &page, &g);
            }
        });
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    #[cfg(unix)]
    if let Some(i) = args.iter().position(|a| a == "--usb-helper") {
        std::process::exit(helper::run_helper(args.get(i + 1).map(String::as_str).unwrap_or("")));
    }
    let gist_arg = match gist::arg(&args) {
        Some(Ok(g)) => Some(g),
        Some(Err(e)) => {
            eprintln!("{e}");
            std::process::exit(2);
        }
        None => None,
    };
    let (start, dev_page) = page_url(&args);
    DEV_PAGE.set(dev_page.clone()).expect("set once");
    // --gist: the start page on that catalog (typed, so not asked about)
    let page = gist_arg.as_ref().map_or_else(|| start.clone(), |g| gist::page_with(&start, g));
    let page_for_links = start.clone();
    // once: it embeds the app's Info.plist, which a second copy would define again
    let context = tauri::generate_context!();

    // One app at a time: it owns the USB devices. A second start (a link, or
    // --gist) goes to the app already open.
    #[cfg(target_os = "macos")]
    let listener = match handover::role() {
        Ok(handover::Role::Second(stream)) => second_start(stream, gist_arg.as_ref(), context),
        Ok(handover::Role::First(listener)) => Some(listener),
        Err(e) => {
            eprintln!("no handover socket ({e}): a second start will open its own window");
            None
        }
    };
    let builder = tauri::Builder::default();
    // Windows and Linux: the plugin hands over a second start's arguments,
    // where its link is too (to the deep-link handler below); --gist here.
    #[cfg(not(target_os = "macos"))]
    let builder = {
        let page_for_second = start.clone();
        builder.plugin(tauri_plugin_single_instance::init(move |app, argv, _cwd| {
            if let Some(Ok(g)) = gist::arg(&argv) {
                show_gist(app, &page_for_second, &g);
            } else {
                focus(app);
            }
        }))
    };

    builder
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(serial::Serial::default())
        .manage(Usb::default())
        .manage(net::Net::default())
        .manage(Blobs::default())
        .invoke_handler(tauri::generate_handler![
            desktop_info,
            desktop_log,
            open_external,
            serial_list,
            serial_open,
            serial_write,
            serial_signals,
            serial_close,
            usb_list,
            usb_ready,
            usb_open,
            usb_claim,
            usb_release,
            usb_control_in,
            usb_control_out,
            usb_out,
            usb_listen,
            usb_close,
            driver_prepare,
            net_connect,
            net_write,
            net_close,
            blob_put,
            ssh_exec,
        ])
        .setup(move |app| {
            if let Some(origin) = &dev_page {
                app.add_capability(dev_capability(origin))?;
            }
            WebviewWindowBuilder::new(app, "main", WebviewUrl::External(page.clone()))
                .title("fpvOS Companion")
                .inner_size(900.0, 860.0)
                .min_inner_size(420.0, 500.0)
                .background_color(tauri::window::Color(6, 32, 47, 255))
                // Data only: what this app offers. The code that uses it is
                // the page's (desktop-shim.js), so it updates with the site.
                .initialization_script(&format!(
                    "Object.defineProperty(globalThis, 'FPVOS_DESKTOP', {{ value: Object.freeze({}), enumerable: false }});",
                    desktop_info()
                ))
                // The page's own drag and drop of a firmware file.
                .disable_drag_drop_handler()
                // Any other site opens in the browser, not in this window
                // (which would give it the modules).
                .on_navigation(|url| {
                    if is_flasher_page(url) {
                        return true;
                    }
                    let _ = open_in_browser(url.as_str());
                    false
                })
                .build()?;
            // fpvos-companion:// links. Windows and Linux know the scheme from
            // the installer (setup.exe, the .deb); the zip and the AppImage
            // register it here, for this copy of the app, on every start.
            #[cfg(any(windows, target_os = "linux"))]
            if let Err(e) = app.deep_link().register_all() {
                eprintln!("link scheme not registered: {e}");
            }
            // macOS: what later starts hand over (handover.rs)
            #[cfg(target_os = "macos")]
            if let Some(listener) = listener {
                let (handle, page) = (app.handle().clone(), start.clone());
                handover::listen(listener, move |kind, value| {
                    let (handle, page, value) = (handle.clone(), page.clone(), value.to_string());
                    let kind = kind.to_string();
                    let _ = handle.clone().run_on_main_thread(move || match kind.as_str() {
                        "link" => open_link(&handle, &page, &value),
                        "gist" => match gist::parse_ref(&value) {
                            Some(g) => show_gist(&handle, &page, &g),
                            None => focus(&handle),
                        },
                        _ => focus(&handle),
                    });
                });
            }
            let handle = app.handle().clone();
            app.deep_link().on_open_url(move |event| {
                for url in event.urls() {
                    open_link(&handle, &page_for_links, url.as_str());
                }
            });
            // started by a link (macOS hands it over as an event; Windows and
            // Linux as an argument, which get_current reads)
            let first = app.deep_link().get_current().ok().flatten().and_then(|urls| urls.into_iter().next()).map(|u| u.to_string())
                .or_else(|| gist::link_arg(&args).cloned());
            if let Some(link) = first {
                open_link(app.handle(), &start, &link);
            }
            // Debug builds: FPVOS_DESKTOP_EVAL runs a script in the page once
            // it has loaded (a check, driven from a terminal).
            #[cfg(debug_assertions)]
            if let Ok(script) = std::env::var("FPVOS_DESKTOP_EVAL") {
                let window = tauri::Manager::get_webview_window(app, "main").expect("main window");
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_secs(4));
                    let _ = window.eval(&script);
                });
            }
            Ok(())
        })
        .build(context)
        .expect("fpvOS Companion")
        .run(|_app, _event| {
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Exit = _event {
                handover::remove();
            }
        });
}

/// macOS, a second start: its --gist at once; else the link macOS hands it
/// once started (or, with none in a few seconds, only "show the window"),
/// passed to the app already open. Then this start ends.
#[cfg(target_os = "macos")]
fn second_start(stream: std::os::unix::net::UnixStream, gist: Option<&gist::GistRef>, context: tauri::Context) -> ! {
    if let Some(g) = gist {
        handover::send(&stream, "gist", &g.text());
        std::process::exit(0);
    }
    let stream = Arc::new(stream);
    let (for_links, for_timeout) = (stream.clone(), stream.clone());
    std::thread::spawn(move || {
        std::thread::sleep(std::time::Duration::from_secs(3));
        handover::send(&for_timeout, "focus", "");
        std::process::exit(0);
    });
    tauri::Builder::default()
        .plugin(tauri_plugin_deep_link::init())
        .setup(move |app| {
            let send = move |url: &str| {
                handover::send(&for_links, "link", url);
                std::process::exit(0);
            };
            if let Some(url) = app.deep_link().get_current().ok().flatten().and_then(|u| u.into_iter().next()) {
                send(url.as_str());
            }
            app.deep_link().on_open_url(move |event| {
                if let Some(url) = event.urls().first() {
                    send(url.as_str());
                }
            });
            Ok(())
        })
        .run(context)
        .expect("fpvOS Companion (handing over)");
    std::process::exit(0)
}

#[cfg(test)]
mod acl_tests {
    use tauri::utils::url::UrlPattern;
    use tauri::Url;

    const CAPABILITY: &str = include_str!("../capabilities/default.json");
    const BUILD_RS: &str = include_str!("../build.rs");
    const MAIN_RS: &str = include_str!("main.rs");
    const SHIM: &str = include_str!("../../desktop-shim.js");

    fn capability() -> serde_json::Value {
        serde_json::from_str(CAPABILITY).unwrap()
    }

    fn allowed(url: &str) -> bool {
        let url = Url::parse(url).unwrap();
        capability()["remote"]["urls"].as_array().unwrap().iter().any(|p| p.as_str().unwrap().parse::<UrlPattern>().unwrap().test(&url))
    }

    // The URL Tauri checks is the page's on macOS and Linux (postMessage),
    // but on Windows the IPC request's Origin header: no path at all.
    #[test]
    fn the_companion_pages_reach_the_commands_on_every_system() {
        for url in [
            "https://gehee.github.io",
            "https://gehee.github.io/",
            "https://gehee.github.io/fpvOS_companion/",
            "https://gehee.github.io/fpvOS_companion/?gist=abc",
            "https://gehee.github.io/fpvOS_companion/preview/",
        ] {
            assert!(allowed(url), "{url} is refused");
        }
        for url in ["https://example.com", "https://gehee.github.io.example.com", "http://gehee.github.io", "https://evil.github.io"] {
            assert!(!allowed(url), "{url} is allowed");
        }
    }

    // This computer's own pages get nothing by default: whatever serves on
    // some port here is not the Companion.
    #[test]
    fn no_page_on_this_computer_reaches_the_commands_by_default() {
        for url in ["http://localhost:8000", "http://127.0.0.1:8000/", "http://127.0.0.1", "http://localhost/", "http://127.0.0.1:8781/index.html"] {
            assert!(!allowed(url), "{url} is allowed");
        }
        assert!(!CAPABILITY.contains("localhost") || !capability()["remote"]["urls"].to_string().contains("localhost"));
    }

    // --page on a checkout: that origin, and no other port.
    #[test]
    fn a_checkout_the_app_was_started_on_reaches_them_alone() {
        let (page, dev) = super::start_page(Some("http://127.0.0.1:8781/?device=fpvos#flasher"));
        assert_eq!(page.as_str(), "http://127.0.0.1:8781/?device=fpvos#flasher");
        assert_eq!(dev.as_deref(), Some("http://127.0.0.1:8781"));
        let cap: serde_json::Value = serde_json::from_str(&super::dev_capability(dev.as_deref().unwrap())).unwrap();
        // what Tauri itself reads it as
        let _: tauri::utils::acl::capability::CapabilityFile = super::dev_capability("http://127.0.0.1:8781").parse().expect("a capability");
        let urls: Vec<UrlPattern> = cap["remote"]["urls"].as_array().unwrap().iter().map(|p| p.as_str().unwrap().parse().unwrap()).collect();
        assert_eq!(urls.len(), 1);
        let reaches = |url: &str| urls.iter().any(|p| p.test(&Url::parse(url).unwrap()));
        // (Windows checks the origin alone, no path)
        for url in ["http://127.0.0.1:8781", "http://127.0.0.1:8781/", "http://127.0.0.1:8781/index.html?gist=abc"] {
            assert!(reaches(url), "{url} is refused");
        }
        for url in ["http://127.0.0.1:8782/", "http://127.0.0.1/", "http://localhost:8781/", "http://127.0.0.1:18781/", "https://127.0.0.1:8781/", "http://127.0.0.1.example.com:8781/"] {
            assert!(!reaches(url), "{url} is allowed");
        }
        // the same commands as the site's pages, for the same window
        assert_eq!(cap["permissions"], capability()["permissions"]);
        assert_eq!(cap["windows"], capability()["windows"]);
        assert_ne!(cap["identifier"], capability()["identifier"]);
    }

    #[test]
    fn the_window_shows_the_site_and_the_checkout_it_was_started_on() {
        let page = |url: &str, dev: Option<&str>| super::is_page(&Url::parse(url).unwrap(), dev);
        assert!(page("https://gehee.github.io/fpvOS_companion/", None));
        assert!(page("https://gehee.github.io/fpvOS_companion/preview/", Some("http://127.0.0.1:8781")));
        // no --page: nothing on this computer
        assert!(!page("http://127.0.0.1:8781/", None));
        assert!(!page("http://localhost:3000/", None));
        // --page: that origin only
        assert!(page("http://127.0.0.1:8781/?gist=abc", Some("http://127.0.0.1:8781")));
        assert!(!page("http://127.0.0.1:3000/", Some("http://127.0.0.1:8781")));
        assert!(!page("http://localhost:8781/", Some("http://127.0.0.1:8781")));
        assert!(!page("https://gehee.github.io/another/", Some("http://127.0.0.1:8781")));
        assert!(!page("https://example.com/", Some("http://127.0.0.1:8781")));
        // what --page takes
        assert_eq!(super::start_page(None), (Url::parse(super::LIVE_PAGE).unwrap(), None));
        assert_eq!(super::start_page(Some("https://example.com/")), (Url::parse(super::LIVE_PAGE).unwrap(), None));
        assert_eq!(super::start_page(Some("http://192.168.1.10:8781/")), (Url::parse(super::LIVE_PAGE).unwrap(), None));
        assert_eq!(super::start_page(Some("https://gehee.github.io/fpvOS_companion/preview/")).1, None);
        assert_eq!(super::start_page(Some("http://localhost:8781/")).1.as_deref(), Some("http://localhost:8781"));
    }

    fn quoted_after<'a>(text: &'a str, start: &str, end: &str) -> Vec<&'a str> {
        let body = &text[text.find(start).unwrap() + start.len()..];
        let body = &body[..body.find(end).unwrap()];
        body.split('"').skip(1).step_by(2).collect()
    }

    // Every command the page calls is registered (build.rs), handled
    // (generate_handler!) and granted (allow-<name>): a missing one is
    // "not allowed by ACL" only in the app.
    #[test]
    fn every_command_the_page_calls_is_granted() {
        let declared = quoted_after(BUILD_RS, ".commands(&[", "])");
        let handler = &MAIN_RS[MAIN_RS.find("generate_handler![").unwrap()..];
        let handler = &handler[..handler.find(']').unwrap()];
        let capability = capability();
        let granted: Vec<&str> = capability["permissions"].as_array().unwrap().iter().filter_map(|p| p.as_str()).collect();
        let mut called: Vec<&str> = Vec::new();
        for opener in ["call('", "invoke('"] {
            for piece in SHIM.split(opener).skip(1) {
                called.push(&piece[..piece.find('\'').unwrap()]);
            }
        }
        called.extend(["desktop_info", "desktop_log"]);
        called.sort();
        called.dedup();
        assert!(called.len() > 20, "found only {called:?} in the shim");
        for cmd in &called {
            assert!(declared.contains(cmd), "{cmd} is not in build.rs");
            assert!(handler.contains(&format!("{cmd},")), "{cmd} is not in generate_handler!");
            let permission = format!("allow-{}", cmd.replace('_', "-"));
            assert!(granted.contains(&permission.as_str()), "{permission} is not in capabilities/default.json");
        }
        for cmd in &declared {
            let permission = format!("allow-{}", cmd.replace('_', "-"));
            assert!(granted.contains(&permission.as_str()), "{permission} is not in capabilities/default.json");
        }
    }
}
