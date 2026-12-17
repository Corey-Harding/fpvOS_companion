//! The `net` and `ssh` modules: a TCP connection to a unit over its USB
//! network (an RNDIS gadget in policy::NET), carried by the app's own TCP
//! stack (engine::rndis + engine::net: no system network setup, no admin
//! rights, and no route anywhere but the unit on the cable), and SSH over
//! one (engine::ssh: libssh2, with the old ssh-rsa host keys stock
//! firmware has). A password is the page's (typed by the user) or a secret
//! the app holds, named (policy::secret): its value never reaches the page.

use crate::policy;
use crate::engine::{net, rndis, ssh};
use serde::Deserialize;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Link {
    pub vendor_id: u16,
    pub product_id: u16,
    /// This computer's address on the link, its prefix, and the unit's.
    pub local: [u8; 4],
    pub prefix: u8,
    pub remote: [u8; 4],
    pub port: u16,
    #[serde(default = "ten")]
    pub connect_timeout_ms: u64,
}

fn ten() -> u64 {
    10_000
}

impl Link {
    fn check(&self) -> Result<(), String> {
        if !policy::net_allowed(self.vendor_id, self.product_id) {
            return Err("Not a USB network this app opens.".into());
        }
        policy::link_addresses(self.local, self.prefix, self.remote)
    }

    fn config(&self) -> net::TunnelConfig {
        let a = |b: [u8; 4]| smoltcp::wire::Ipv4Address::new(b[0], b[1], b[2], b[3]);
        net::TunnelConfig {
            local: a(self.local),
            prefix_len: self.prefix,
            remote: a(self.remote),
            port: self.port,
            connect_timeout: Duration::from_millis(self.connect_timeout_ms.clamp(1000, 60_000)),
        }
    }

    /// The link (Windows: WinUSB comes on a moment after it is bound, so a
    /// few tries) and the connection over it.
    fn connect(&self) -> Result<(net::Tunnel, String), String> {
        self.check()?;
        let attempts = if cfg!(windows) { 20 } else { 1 };
        let mut last = String::new();
        for i in 0..attempts {
            match rndis::RndisLink::open(self.vendor_id, self.product_id) {
                Ok(l) => {
                    let what = l.describe();
                    return net::open(l, self.config()).map(|t| (t, what));
                }
                Err(e) => last = e,
            }
            if i + 1 < attempts {
                std::thread::sleep(Duration::from_millis(500));
            }
        }
        Err(last)
    }
}

pub enum Event {
    /// Bytes from the unit (net), or the link's description (ssh, first).
    Data(Vec<u8>),
    Json(serde_json::Value),
}

pub type Sink = Box<dyn Fn(Event) + Send + Sync>;

struct Conn {
    stream: net::LocalStream,
    tunnel: Option<net::Tunnel>,
}

#[derive(Default)]
pub struct Net {
    open: Mutex<HashMap<u32, Arc<Mutex<Conn>>>>,
    next: AtomicU32,
}

impl Net {
    /// Connect; bytes from the unit go to `sink`, then {"closed": why}.
    pub fn connect(&self, link: &Link, sink: Sink) -> Result<u32, String> {
        let (tunnel, what) = link.connect()?;
        let mut read = tunnel.stream.try_clone().map_err(|e| e.to_string())?;
        let stream = tunnel.stream.try_clone().map_err(|e| e.to_string())?;
        let id = self.next.fetch_add(1, Ordering::Relaxed) + 1;
        self.open.lock().unwrap().insert(id, Arc::new(Mutex::new(Conn { stream, tunnel: Some(tunnel) })));
        sink(Event::Json(serde_json::json!({ "link": what })));
        std::thread::Builder::new()
            .name(format!("net-{id}"))
            .spawn(move || {
                let mut buf = vec![0u8; 64 * 1024];
                let why = loop {
                    match read.read(&mut buf) {
                        Ok(0) => break String::new(),
                        Ok(n) => sink(Event::Data(buf[..n].to_vec())),
                        Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
                        Err(e) => break e.to_string(),
                    }
                };
                sink(Event::Json(serde_json::json!({ "closed": why })));
            })
            .map_err(|e| e.to_string())?;
        Ok(id)
    }

    pub fn write(&self, id: u32, data: &[u8]) -> Result<(), String> {
        let c = self.open.lock().unwrap().get(&id).cloned().ok_or("The connection is closed.")?;
        let mut c = c.lock().unwrap();
        c.stream.write_all(data).map_err(|e| e.to_string())
    }

    /// Close and wait for the link to wind down; its error, if any.
    pub fn close(&self, id: u32) -> Result<(), String> {
        let Some(c) = self.open.lock().unwrap().remove(&id) else { return Ok(()) };
        let tunnel = c.lock().unwrap().tunnel.take();
        tunnel.map(net::Tunnel::finish).unwrap_or(Ok(()))
    }
}

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct Exec {
    /// The unit's USB link (the app's own TCP stack), or
    pub link: Option<Link>,
    /// (ssh 2) a host on the computer's own network, as policy::SYSTEM_SSH.
    pub system: Option<SystemHost>,
    pub user: String,
    /// Typed by the user, or
    pub password: Option<String>,
    /// the name of one of the app's secrets.
    pub secret: Option<String>,
    pub command: String,
}

#[derive(Deserialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SystemHost {
    pub host: [u8; 4],
    pub port: u16,
    #[serde(default = "three")]
    pub connect_timeout_ms: u64,
}

fn three() -> u64 {
    3000
}

/// The SSH session's socket: over a unit's USB link, or the system's network.
enum Carrier {
    Link(net::Tunnel),
    System(std::net::TcpStream),
}

/// A secret's passwords: comma-separated, blanks around each and empty ones
/// dropped.
fn secret_passwords(value: &str) -> Vec<String> {
    value.split(',').map(str::trim).filter(|p| !p.is_empty()).map(String::from).collect()
}

/// Run `exec.command` over SSH with `input` as its standard input. Events to
/// `sink`: {"link"}, {"hostKey"}, {"sent"}, {"line"}, {"quiet"}; the result
/// is {exitStatus, text}. An error that leaves "nothing was sent" true is
/// {"notReached": true} in its message's place, for the page to retry on.
pub fn exec(exec: Exec, input: Vec<u8>, sink: Sink) -> Result<serde_json::Value, String> {
    // Checked before anything else, the secret included.
    match (&exec.link, &exec.system) {
        (Some(link), None) => link.check()?,
        (None, Some(sys)) if policy::system_ssh_allowed(sys.host, sys.port) => {}
        (None, Some(_)) => return Err("Not a host this app connects to.".into()),
        _ => return Err("Give either a USB link or a system host.".into()),
    }
    // the page's password as typed; a secret's: comma-separated, each in turn,
    // and only to the unit it is for (policy::secret_use), over its USB link
    let passwords: Vec<String> = match (&exec.password, &exec.secret) {
        (Some(p), _) => vec![p.clone()],
        (None, Some(name)) => {
            let Some(link) = &exec.link else {
                return Err(format!("The app's \"{name}\" goes over a unit's USB link only."));
            };
            policy::secret_use(name, (link.vendor_id, link.product_id), link.remote, link.port, &exec.user)?;
            secret_passwords(&policy::secret(name).ok_or_else(|| format!("This build of the app has no secret \"{name}\"."))?)
        }
        (None, None) => return Err("No password.".into()),
    };
    let passwords: Vec<&str> = passwords.iter().map(String::as_str).collect();
    let carrier = match (&exec.link, &exec.system) {
        (Some(link), _) => {
            let (tunnel, what) = link.connect()?;
            sink(Event::Json(serde_json::json!({ "link": what })));
            Carrier::Link(tunnel)
        }
        (_, Some(sys)) => {
            let [a, b, c, d] = sys.host;
            let addr = std::net::SocketAddr::from(([a, b, c, d], sys.port));
            let s = std::net::TcpStream::connect_timeout(&addr, Duration::from_millis(sys.connect_timeout_ms.clamp(500, 30_000)))
                .map_err(|e| format!("no answer from {addr}: {e}"))?;
            sink(Event::Json(serde_json::json!({ "link": format!("{addr} over this computer's network") })));
            Carrier::System(s)
        }
        _ => unreachable!(),
    };
    let mut input_reader = std::io::Cursor::new(input);
    let has_input = !input_reader.get_ref().is_empty();
    let input = if has_input { Some(&mut input_reader as &mut dyn Read) } else { None };
    let on_event = &mut |e: ssh::Event| {
        sink(Event::Json(match e {
            ssh::Event::HostKey(k) => serde_json::json!({ "hostKey": k }),
            ssh::Event::Sent(n) => serde_json::json!({ "sent": n }),
            ssh::Event::Line(l) => serde_json::json!({ "line": l }),
            ssh::Event::Quiet(s) => serde_json::json!({ "quiet": s }),
        }))
    };
    let done = |out: ssh::Output| serde_json::json!({ "exitStatus": out.exit_status, "text": out.text });
    match carrier {
        Carrier::Link(tunnel) => {
            let socket = tunnel.stream.try_clone().map_err(|e| format!("local socket: {e}"))?;
            let result = ssh::run(socket, &exec.user, &passwords, &exec.command, input, on_event);
            // A session that completed is what counts; the unit tearing its
            // link down after it is no failure. One that failed says what the
            // link said.
            match (result, tunnel.finish()) {
                (Ok(out), _) => Ok(done(out)),
                (Err(e), Err(net)) => Err(format!("{e} (the USB network: {net})")),
                (Err(e), Ok(())) => Err(e),
            }
        }
        Carrier::System(stream) => ssh::run(stream, &exec.user, &passwords, &exec.command, input, on_event).map(done),
    }
}

#[cfg(test)]
mod tests {
    use super::{exec, secret_passwords, Exec, Link, SystemHost};

    const STOCK: &str = "betafpv-p1-stock-root";
    fn ask(link: Option<Link>, system: Option<SystemHost>, user: &str) -> String {
        let e = Exec { link, system, user: user.into(), password: None, secret: Some(STOCK.into()), command: "true".into() };
        exec(e, Vec::new(), Box::new(|_| {})).expect_err("a secret outside its bounds")
    }
    fn stock_link(remote: [u8; 4], port: u16) -> Link {
        Link { vendor_id: 0x1d6b, product_id: 0x0101, local: [192, 168, 3, 50], prefix: 24, remote, port, connect_timeout_ms: 1000 }
    }

    // Refused before any connection, and before the secret's value is looked
    // at (so the same in a build with none).
    #[test]
    fn a_secret_never_goes_to_the_computers_network() {
        let fpvos = SystemHost { host: [192, 168, 2, 1], port: 22, connect_timeout_ms: 1000 };
        assert_eq!(ask(None, Some(fpvos), "root"), format!("The app's \"{STOCK}\" goes over a unit's USB link only."));
    }
    #[test]
    fn a_secret_only_goes_to_its_unit_on_the_link() {
        let not_for = format!("The app's \"{STOCK}\" is not for that unit, address or user.");
        assert_eq!(ask(Some(stock_link([192, 168, 3, 1], 22)), None, "root"), not_for);
        assert_eq!(ask(Some(stock_link([192, 168, 3, 98], 22)), None, "root"), not_for);
        assert_eq!(ask(Some(stock_link([192, 168, 3, 99], 2222)), None, "root"), not_for);
        assert_eq!(ask(Some(stock_link([192, 168, 3, 99], 22)), None, "admin"), not_for);
    }
    #[test]
    fn a_secret_is_a_comma_separated_list() {
        assert_eq!(secret_passwords("one"), ["one"]);
        assert_eq!(secret_passwords(" one-for-1.0.44 , two-for-2.x,"), ["one-for-1.0.44", "two-for-2.x"]);
        assert!(secret_passwords(" , ").is_empty());
    }
}
