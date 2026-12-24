//! VM Bridge's admin API over HTTP, signed in the way its dashboard is: a password once, then a session cookie.

use std::fmt;
use std::io::{BufRead, BufReader};
use std::net::Ipv4Addr;
use std::sync::Mutex;
use std::time::Duration;

use serde::de::DeserializeOwned;
use serde_json::{Value, json};
use ureq::http::{Method, Request, Response, header};
use ureq::{Agent, Body};

use crate::model::MODEL_LOGOS;

#[derive(Debug)]
pub enum Failure {
    /// VM Bridge answered with an error: its status and message.
    Refused(u16, String),
    /// Nothing answered, or not VM Bridge.
    Unreachable(String),
}

impl fmt::Display for Failure {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Refused(_, message) | Self::Unreachable(message) => f.write_str(message),
        }
    }
}

type Answer<T> = Result<T, Failure>;

/// How long the rest of an answer may take once it has started.
const BODY: Duration = Duration::from_secs(60);

/// How long a logo from models.dev may take. Everything else from the server waits for it.
const LOGO: Duration = Duration::from_secs(5);

pub struct Client {
    agent: Agent,
    /// Such as `https://vmbridge.example.com`, without a trailing slash.
    pub origin: String,
    /// Only in memory. A restart signs in again with the saved password.
    cookie: Mutex<Option<String>>,
}

impl Client {
    pub fn new(origin: &str) -> Self {
        Self { agent: Self::connections(Some(BODY)), origin: origin.to_owned(), cookie: Mutex::default() }
    }

    /// Connections of their own, such as for an event stream, which `Agent::shutdown` then ends without touching others.
    /// `body` is how long an answer may take to arrive after its start. An event stream has no such limit.
    pub fn connections(body: Option<Duration>) -> Agent {
        let config = Agent::config_builder()
            .timeout_connect(Some(Duration::from_secs(10)))
            // Putting a VM to sleep answers once it sleeps.
            .timeout_recv_response(Some(Duration::from_secs(90)))
            .timeout_recv_body(body)
            .http_status_as_error(false)
            // A redirect could carry the password to another host.
            .max_redirects(0)
            .build();
        config.into()
    }

    pub fn get<T: DeserializeOwned>(&self, path: &str) -> Answer<T> {
        read(self.send(Method::GET, path, None)?)
    }

    pub fn call(&self, method: Method, path: &str, body: Option<Value>) -> Answer<Value> {
        read(self.send(method, path, body)?)
    }

    pub fn login(&self, password: &str) -> Answer<()> {
        let response = self.send(Method::POST, "/login", Some(json!({ "key": password })))?;
        let cookie = response.headers().get(header::SET_COOKIE).and_then(|value| value.to_str().ok());
        let cookie = cookie.and_then(|value| value.split(';').next()).map(str::to_owned);
        read::<Value>(response)?;
        let cookie = cookie.ok_or_else(|| Failure::Unreachable("VM Bridge did not start a session.".into()))?;
        *self.cookie.lock().unwrap() = Some(cookie);
        Ok(())
    }

    pub fn logout(&self) {
        // The session is forgotten here either way.
        let _ = self.send(Method::POST, "/logout", Some(json!({})));
        *self.cookie.lock().unwrap() = None;
    }

    /// A logo and its type: a project's, which VM Bridge serves, or a model provider's from models.dev.
    pub fn file(&self, url: &str) -> Answer<(Vec<u8>, String)> {
        if url.starts_with(MODEL_LOGOS) {
            // Without the session's cookie, which is VM Bridge's alone.
            let request = self.agent.get(url).config().timeout_global(Some(LOGO)).build();
            let mut response = request.call().map_err(|error| Failure::Unreachable(error.to_string()))?;
            if !response.status().is_success() {
                return Err(Failure::Refused(response.status().as_u16(), "No such logo.".into()));
            }
            let drawing = response.body_mut().read_to_string().map_err(|error| Failure::Unreachable(error.to_string()))?;
            // They take the color of the text around them, which on this panel is light.
            return Ok((drawing.replace("currentColor", "#fff").into_bytes(), "image/svg+xml".into()));
        }
        let path = url.strip_prefix("/admin/api").ok_or_else(|| Failure::Unreachable("Not a VM Bridge file.".into()))?;
        let mut response = self.send(Method::GET, path, None)?;
        if !response.status().is_success() {
            return Err(Failure::Refused(response.status().as_u16(), "No such file.".into()));
        }
        let kind = response.headers().get(header::CONTENT_TYPE).and_then(|value| value.to_str().ok()).unwrap_or_default().to_owned();
        let bytes = response.body_mut().read_to_vec().map_err(|error| Failure::Unreachable(error.to_string()))?;
        Ok((bytes, kind))
    }

    /// Reads the event stream line by line until it ends or `line` returns false. `notifies` tells VM Bridge that this
    /// app takes care of its notices, so on the same machine it stops showing them itself.
    pub fn events(&self, agent: &Agent, notifies: bool, mut line: impl FnMut(String) -> bool) -> Answer<()> {
        let path = if notifies { "/events?notifies=1" } else { "/events" };
        let response = self.send_with(agent, Method::GET, path, None)?;
        if !response.status().is_success() {
            return read::<Value>(response).map(|_| ());
        }
        for text in BufReader::new(response.into_body().into_reader()).lines() {
            let text = text.map_err(|error| Failure::Unreachable(error.to_string()))?;
            if !line(text) {
                break;
            }
        }
        Ok(())
    }

    fn send(&self, method: Method, path: &str, body: Option<Value>) -> Answer<Response<Body>> {
        self.send_with(&self.agent, method, path, body)
    }

    fn send_with(&self, agent: &Agent, method: Method, path: &str, body: Option<Value>) -> Answer<Response<Body>> {
        // VM Bridge only takes changes sent from its own address, as JSON.
        let mut request = Request::builder()
            .method(method)
            .uri(format!("{}/admin/api{path}", self.origin))
            .header(header::ORIGIN, &self.origin)
            .header(header::CONTENT_TYPE, "application/json");
        if let Some(cookie) = &*self.cookie.lock().unwrap() {
            request = request.header(header::COOKIE, cookie);
        }
        let sent = match body {
            Some(body) => request.body(body.to_string()).map(|request| agent.run(request)),
            None => request.body(()).map(|request| agent.run(request)),
        };
        sent.map_err(|error| Failure::Unreachable(error.to_string()))?.map_err(|error| Failure::Unreachable(plain(&error)))
    }
}

fn read<T: DeserializeOwned>(mut response: Response<Body>) -> Answer<T> {
    let status = response.status();
    let text = response.body_mut().with_config().limit(64 * 1024 * 1024).read_to_string();
    let text = text.map_err(|error| Failure::Unreachable(error.to_string()))?;
    if !status.is_success() {
        let message = serde_json::from_str::<Value>(&text).ok().and_then(|value| Some(value.get("error")?.as_str()?.to_owned()));
        return Err(match message {
            Some(message) => Failure::Refused(status.as_u16(), message),
            None => Failure::Unreachable(format!("No VM Bridge answers there (HTTP {}).", status.as_u16())),
        });
    }
    serde_json::from_str(&text).map_err(|_| Failure::Unreachable("No VM Bridge answers there.".into()))
}

fn plain(error: &ureq::Error) -> String {
    match error {
        ureq::Error::HostNotFound => "There is no such address.".into(),
        ureq::Error::Timeout(_) => "It took too long to answer.".into(),
        ureq::Error::Io(error) if error.kind() == std::io::ErrorKind::ConnectionRefused => "Nothing is running there.".into(),
        error => format!("Could not connect: {error}."),
    }
}

/// The origin of an address as typed or pasted: `vm.example.com/dashboard` is `https://vm.example.com`. HTTPS unless it
/// says otherwise or names this machine.
pub fn origin(address: &str) -> Option<String> {
    let address = address.trim();
    let (scheme, rest) = match address.split_once("://") {
        Some((scheme, rest)) => (scheme.to_ascii_lowercase(), rest),
        None if loopback(host(address)) => ("http".into(), address),
        None => ("https".into(), address),
    };
    let authority = rest.split(['/', '?', '#']).next()?.to_ascii_lowercase();
    // Anything before an @ is a user name, which would hide the real host.
    let valid = matches!(scheme.as_str(), "http" | "https") && !host(&authority).is_empty() && !authority.contains(['@', ' ', '\\']);
    valid.then(|| format!("{scheme}://{authority}"))
}

/// The host in `host:port`, or in an origin.
pub fn host(origin: &str) -> &str {
    let authority = origin.split_once("://").map_or(origin, |(_, rest)| rest).split('/').next().unwrap_or_default();
    if let Some(end) = authority.find(']') {
        return &authority[..=end];
    }
    authority.split(':').next().unwrap_or_default()
}

/// What tells an origin from others: its host, and its port unless it is the scheme's own.
pub fn name(origin: &str) -> &str {
    let (scheme, authority) = origin.split_once("://").unwrap_or(("", origin));
    authority.strip_suffix(if scheme == "https" { ":443" } else { ":80" }).unwrap_or(authority)
}

fn loopback(host: &str) -> bool {
    host == "localhost" || host == "[::1]" || host.parse::<Ipv4Addr>().is_ok_and(|address| address.is_loopback())
}

/// Whether a password sent there could be read on the way.
pub fn unencrypted(origin: &str) -> bool {
    origin.starts_with("http://") && !loopback(host(origin))
}

#[cfg(test)]
mod tests {
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::mpsc::channel;
    use std::time::Instant;

    use super::*;

    #[test]
    fn an_address_becomes_its_origin() {
        let cases = [
            ("vmbridge.me.workers.dev", "https://vmbridge.me.workers.dev"),
            (" https://VMBridge.up.railway.app/dashboard?view=logs ", "https://vmbridge.up.railway.app"),
            ("localhost:3774", "http://localhost:3774"),
            ("127.0.0.1:4000/dashboard", "http://127.0.0.1:4000"),
            ("http://macmini:3774/", "http://macmini:3774"),
            ("http://[::1]:3774", "http://[::1]:3774"),
            ("127.evil.example", "https://127.evil.example"),
        ];
        for (typed, expected) in cases {
            assert_eq!(origin(typed).as_deref(), Some(expected), "{typed}");
        }
    }

    #[test]
    fn servers_on_one_host_have_different_names() {
        let cases = [
            ("http://macmini:3774", "macmini:3774"),
            ("http://macmini:4774", "macmini:4774"),
            ("http://macmini:80", "macmini"),
            ("https://vmbridge.me.workers.dev", "vmbridge.me.workers.dev"),
            ("https://vmbridge.me.workers.dev:443", "vmbridge.me.workers.dev"),
            ("http://[::1]:3774", "[::1]:3774"),
        ];
        for (origin, expected) in cases {
            assert_eq!(name(origin), expected);
        }
    }

    #[test]
    fn an_answer_that_stalls_halfway_fails() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let (_open, held) = channel::<()>();
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let _ = stream.read(&mut [0; 4096]);
            stream.write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 100\r\n\r\n{").unwrap();
            let _ = held.recv();
        });
        let client = Client { agent: Client::connections(Some(Duration::from_millis(100))), ..Client::new(&origin) };
        let started = Instant::now();
        assert!(matches!(client.get::<Value>("/overview"), Err(Failure::Unreachable(_))));
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn an_address_that_could_mislead_is_refused() {
        for typed in ["", "https://", "ftp://example.com", "https://vmbridge.dev@evil.example", "two words"] {
            assert_eq!(origin(typed), None, "{typed}");
        }
    }

    #[test]
    fn only_plain_http_to_another_machine_is_unencrypted() {
        assert!(unencrypted("http://macmini:3774"));
        assert!(!unencrypted("http://127.0.0.1:3774"));
        assert!(unencrypted("http://127.evil.example"));
        assert!(!unencrypted("https://vmbridge.me.workers.dev"));
    }
}
