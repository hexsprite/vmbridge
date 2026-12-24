//! The live connection to one VM Bridge. A thread signs in, follows the event stream and reports what changes. It
//! reconnects by itself, and falls back to asking every few seconds where a proxy holds the stream back.

use std::collections::{BTreeMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, channel};
use std::sync::{Arc, Mutex, PoisonError};
use std::thread;
use std::time::{Duration, SystemTime};

use crate::client::{Client, Failure};
use crate::model::{Auth, Live, ModelProvider, Notice, Overview, ProjectIcon, Traffic};
use crate::saved;

/// How long to wait before each try in a row to connect again. The last repeats.
const RETRIES: [u64; 5] = [3, 5, 10, 15, 30];
const POLL: Duration = Duration::from_secs(5);
/// How long the saved password may take before the user is asked to type it.
const KEYCHAIN: Duration = Duration::from_secs(2);
/// VM Bridge sends something at least every 25 seconds, so a stream silent this long is dead, as after the Mac slept.
const SILENT: Duration = Duration::from_secs(60);

pub enum Event {
    /// It needs a password, with why the last one failed.
    SignedOut(Option<String>),
    /// It has no password yet, so it waits to be set up in its dashboard.
    NotSetUp,
    Offline(String),
    Online,
    Overview(Box<Overview>),
    /// The whole recent log.
    Log(Vec<Traffic>),
    Traffic(Traffic),
    Notice(Notice),
    /// A project's or model provider's logo: its URL, bytes and type.
    Icon(String, Vec<u8>, String),
}

enum Command {
    SignIn(String),
    SignOut,
    Refresh,
    Notifies(bool),
    Close,
}

enum Message {
    Command(Command),
    /// The password in the Keychain. It comes late when macOS asks the user first, as after an update.
    Saved(Option<String>),
    /// A line of the event stream with this number.
    Line(u64, String),
    Ended(u64),
}

enum Next {
    /// Connect again, after a pause that grows with each failure.
    Retry,
    Again,
    Wait(Duration),
    /// Nothing to do until the user signs in.
    Idle,
    Close,
}

/// A server's password in the Keychain. Signing out deletes it at once, even while the connection's thread waits for an
/// answer, and a sign-in that was still under way then does not save it again. Each change has its own thread, as it waits
/// while macOS asks the user about any password. A server removed and added again keeps the same one, so what is still under
/// way for the old connection cannot touch the new one's password.
struct Kept {
    origin: String,
    wanted: AtomicBool,
    changing: Mutex<()>,
}

impl Kept {
    fn of(origin: &str) -> Arc<Self> {
        static ALL: Mutex<BTreeMap<String, Arc<Kept>>> = Mutex::new(BTreeMap::new());
        let mut all = ALL.lock().unwrap_or_else(PoisonError::into_inner);
        let new = || Arc::new(Self { origin: origin.to_owned(), wanted: AtomicBool::new(false), changing: Mutex::default() });
        all.entry(origin.to_owned()).or_insert_with(new).clone()
    }

    /// Deletes the password, unless someone has signed in since.
    fn forget(self: &Arc<Self>) {
        self.change(|kept| {
            if !kept.wanted() {
                saved::forget_password(&kept.origin);
            }
        });
    }

    fn wanted(&self) -> bool {
        self.wanted.load(Ordering::Relaxed)
    }

    fn change(self: &Arc<Self>, change: impl FnOnce(&Self) + Send + 'static) {
        let kept = self.clone();
        thread::spawn(move || {
            let _changing = kept.changing.lock().unwrap_or_else(PoisonError::into_inner);
            change(&kept);
        });
    }
}

#[derive(Clone)]
pub struct Link {
    messages: Sender<Message>,
    pub client: Arc<Client>,
    kept: Arc<Kept>,
}

impl Link {
    /// `signed_out` when the user signed out of this server last. A password that could not be deleted then is not used.
    pub fn open(origin: &str, signed_out: bool, notifies: bool, report: impl Fn(Event) + Send + Sync + 'static) -> Self {
        let (messages, inbox) = channel();
        let client = Arc::new(Client::new(origin));
        let kept = Kept::of(origin);
        kept.wanted.store(!signed_out, Ordering::Relaxed);
        let worker = Worker {
            client: client.clone(),
            kept: kept.clone(),
            messages: messages.clone(),
            inbox,
            report: Arc::new(report),
            password: None,
            typed: false,
            notifies,
            stream: 0,
            icons: HashSet::new(),
        };
        thread::spawn(move || worker.run());
        Self { messages, client, kept }
    }

    pub fn sign_in(&self, password: String) {
        self.kept.wanted.store(true, Ordering::Relaxed);
        self.send(Command::SignIn(password));
    }

    pub fn sign_out(&self) {
        self.forget();
        self.send(Command::SignOut);
    }

    /// The server was removed from the app.
    pub fn close(&self) {
        self.forget();
        self.send(Command::Close);
    }

    /// Asks now, as when the panel opens.
    pub fn refresh(&self) {
        self.send(Command::Refresh);
    }

    /// Whether VM Bridge leaves its notifications on this Mac to this app.
    pub fn set_notifies(&self, on: bool) {
        self.send(Command::Notifies(on));
    }

    fn forget(&self) {
        self.kept.wanted.store(false, Ordering::Relaxed);
        self.kept.forget();
    }

    fn send(&self, command: Command) {
        // The thread only ends once its server is removed.
        let _ = self.messages.send(Message::Command(command));
    }
}

struct Worker {
    client: Arc<Client>,
    kept: Arc<Kept>,
    messages: Sender<Message>,
    inbox: Receiver<Message>,
    report: Arc<dyn Fn(Event) + Send + Sync>,
    password: Option<String>,
    /// The password was typed, and is saved once it works.
    typed: bool,
    notifies: bool,
    /// The current event stream's number. Lines of an older one are dropped.
    stream: u64,
    icons: HashSet<String>,
}

impl Worker {
    fn run(mut self) {
        if self.kept.wanted() {
            let (origin, messages) = (self.client.origin.clone(), self.messages.clone());
            thread::spawn(move || messages.send(Message::Saved(saved::password(&origin))));
            if !self.wait(Some(KEYCHAIN)) {
                return;
            }
        } else {
            // In case it could not be deleted when the user signed out.
            self.kept.forget();
        }
        let mut failures = 0;
        loop {
            let started = self.stream;
            let next = self.connect();
            if self.stream != started {
                failures = 0;
            }
            let pause = match next {
                Next::Close => return,
                Next::Again => continue,
                Next::Idle => None,
                Next::Wait(pause) => Some(pause),
                Next::Retry => {
                    let pause = Duration::from_secs(RETRIES[failures.min(RETRIES.len() - 1)]);
                    failures += 1;
                    Some(pause)
                }
            };
            if !self.wait(pause) {
                return;
            }
        }
    }

    /// Waits out a pause, or for a command that is a reason to try now. False once the server is removed.
    fn wait(&mut self, pause: Option<Duration>) -> bool {
        let until = pause.map(|pause| SystemTime::now() + pause);
        loop {
            let message = match until {
                None => self.inbox.recv().map_err(|_| RecvTimeoutError::Disconnected),
                Some(until) => self.inbox.recv_timeout(until.duration_since(SystemTime::now()).unwrap_or_default()),
            };
            match message {
                Ok(Message::Command(Command::SignIn(password))) => {
                    self.password = Some(password);
                    self.typed = true;
                    return true;
                }
                Ok(Message::Command(Command::SignOut)) => {
                    self.forget();
                    return true;
                }
                Ok(Message::Saved(Some(password))) if self.password.is_none() && self.kept.wanted() => {
                    self.password = Some(password);
                    self.typed = false;
                    return true;
                }
                Ok(Message::Saved(None) | Message::Command(Command::Refresh)) if pause.is_some() => return true,
                Ok(Message::Command(Command::Notifies(on))) => self.notifies = on,
                Ok(Message::Command(Command::Close)) => {
                    self.forget();
                    return false;
                }
                Ok(_) => {}
                Err(RecvTimeoutError::Timeout) => return true,
                Err(RecvTimeoutError::Disconnected) => return false,
            }
        }
    }

    /// Ends the session at VM Bridge. `Link` has deleted the saved password already.
    fn forget(&mut self) {
        self.password = None;
        self.client.logout();
    }

    fn connect(&mut self) -> Next {
        let auth: Auth = match self.client.get("/auth") {
            Ok(auth) => auth,
            Err(failure) => return self.failed(failure),
        };
        if !auth.has_password {
            (self.report)(Event::NotSetUp);
            return Next::Retry;
        }
        if !auth.authenticated {
            let Some(password) = self.password.clone() else {
                (self.report)(Event::SignedOut(None));
                return Next::Idle;
            };
            match self.client.login(&password) {
                Ok(()) if self.typed => {
                    self.kept.change(move |kept| {
                        if kept.wanted() {
                            saved::save_password(&kept.origin, &password);
                        }
                    });
                    self.typed = false;
                }
                Ok(()) => {}
                Err(Failure::Refused(401, _)) => {
                    self.password = None;
                    // The saved one may still be right when this one was typed.
                    if !self.typed {
                        self.kept.change(|kept| saved::forget_password(&kept.origin));
                    }
                    (self.report)(Event::SignedOut(Some("That password is not right.".into())));
                    return Next::Idle;
                }
                // Too many attempts. The password may well be right.
                Err(Failure::Refused(_, message)) => {
                    (self.report)(Event::SignedOut(Some(message)));
                    return Next::Wait(Duration::from_secs(60));
                }
                Err(failure) => return self.failed(failure),
            }
        }
        self.follow()
    }

    fn failed(&self, failure: Failure) -> Next {
        (self.report)(Event::Offline(failure.to_string()));
        Next::Retry
    }

    fn follow(&mut self) -> Next {
        if let Err(failure) = self.refresh() {
            return self.failed(failure);
        }
        (self.report)(Event::Online);
        self.stream += 1;
        let stream = self.stream;
        let (client, messages, notifies) = (self.client.clone(), self.messages.clone(), self.notifies);
        let agent = Client::connections(None);
        let reading = agent.clone();
        thread::spawn(move || {
            let _ = client.events(&reading, notifies, |line| messages.send(Message::Line(stream, line)).is_ok());
            let _ = messages.send(Message::Ended(stream));
        });
        let next = self.listen(stream);
        // Ends the stream and its thread. VM Bridge would otherwise go on leaving its notices to this app.
        agent.shutdown();
        next
    }

    fn listen(&mut self, stream: u64) -> Next {
        // Wall-clock time, which goes on while the Mac sleeps.
        let mut heard = SystemTime::now();
        let mut streaming = false;
        loop {
            let silent = heard.elapsed().unwrap_or_default() > SILENT;
            match self.inbox.recv_timeout(POLL) {
                Ok(Message::Line(number, line)) if number == stream => {
                    heard = SystemTime::now();
                    if let Some(data) = line.strip_prefix("data: ") {
                        streaming = true;
                        self.live(data);
                    }
                }
                Ok(Message::Ended(number)) if number == stream => return Next::Retry,
                Ok(Message::Line(..) | Message::Ended(_) | Message::Saved(_)) => {}
                Ok(Message::Command(command)) => match command {
                    Command::SignOut => {
                        self.forget();
                        return Next::Again;
                    }
                    Command::Close => {
                        self.forget();
                        return Next::Close;
                    }
                    Command::Refresh if silent => return Next::Again,
                    Command::Refresh => {
                        if let Err(failure) = self.refresh() {
                            return self.failed(failure);
                        }
                    }
                    Command::Notifies(on) if on != self.notifies => {
                        self.notifies = on;
                        return Next::Again;
                    }
                    Command::Notifies(_) | Command::SignIn(_) => {}
                },
                Err(RecvTimeoutError::Timeout) if silent && streaming => return Next::Again,
                Err(RecvTimeoutError::Timeout) if !streaming => {
                    if let Err(failure) = self.refresh() {
                        return self.failed(failure);
                    }
                }
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => return Next::Close,
            }
        }
    }

    fn refresh(&mut self) -> Result<(), Failure> {
        let overview = self.client.get("/overview")?;
        self.overview(overview);
        (self.report)(Event::Log(self.client.get("/traffic")?));
        Ok(())
    }

    fn live(&mut self, data: &str) {
        match serde_json::from_str(data) {
            Ok(Live::Overview { overview }) => self.overview(overview),
            Ok(Live::Traffic { event }) => (self.report)(Event::Traffic(event)),
            Ok(Live::Notice(notice)) => (self.report)(Event::Notice(notice)),
            Ok(Live::Unknown) => {}
            Err(error) => eprintln!("vmbridge: unreadable event: {error}"),
        }
    }

    fn overview(&mut self, overview: Box<Overview>) {
        let projects = overview.projects.iter().filter_map(|project| match &project.icon {
            ProjectIcon::Image { url } => Some(url.clone()),
            _ => None,
        });
        let sessions = overview.vms.iter().flat_map(|vm| &vm.open_code_sessions);
        let mut logos: Vec<String> =
            projects.chain(sessions.filter_map(|session| session.provider.as_ref().and_then(ModelProvider::logo))).collect();
        (self.report)(Event::Overview(overview));
        // Asked for once: what has no logo, or one that fails, shows its first letter.
        logos.retain(|url| self.icons.insert(url.clone()));
        if logos.is_empty() {
            return;
        }
        // On their own thread, as a slow one would hold up notices and signing out.
        let (client, report) = (self.client.clone(), self.report.clone());
        thread::spawn(move || {
            for url in logos {
                if let Ok((bytes, kind)) = client.file(&url) {
                    report(Event::Icon(url, bytes, kind));
                }
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::{TcpListener, TcpStream};
    use std::sync::Mutex;
    use std::sync::mpsc::Receiver;

    use super::*;

    /// A VM Bridge that takes "right" as its password. Its event streams bring one notice, then stay open. So does its
    /// project's logo, which therefore never arrives in full.
    fn bridge() -> (String, Arc<Mutex<Vec<String>>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let seen = Arc::new(Mutex::new(Vec::new()));
        let requests = seen.clone();
        thread::spawn(move || {
            for stream in listener.incoming() {
                let requests = requests.clone();
                thread::spawn(move || answer(stream.unwrap(), &requests));
            }
        });
        (origin, seen)
    }

    fn answer(mut stream: TcpStream, seen: &Mutex<Vec<String>>) {
        let mut lines = BufReader::new(stream.try_clone().unwrap());
        let (mut first, mut length, mut signed_in) = (String::new(), 0, false);
        lines.read_line(&mut first).unwrap();
        loop {
            let mut line = String::new();
            lines.read_line(&mut line).unwrap();
            let line = line.trim().to_ascii_lowercase();
            if line.is_empty() {
                break;
            }
            if let Some(value) = line.strip_prefix("content-length: ") {
                length = value.parse().unwrap();
            }
            signed_in |= line == "cookie: vmbridge_session=s1";
        }
        let mut body = vec![0; length];
        lines.read_exact(&mut body).unwrap();
        let request = first.trim_end().trim_end_matches(" HTTP/1.1").replace("/admin/api", "");
        seen.lock().unwrap().push(request.clone());
        let (status, cookie, reply) = match request.as_str() {
            "GET /auth" => ("200 OK", "", format!(r#"{{"authenticated":{signed_in},"hasPassword":true,"onboarded":true}}"#)),
            "POST /login" if body == br#"{"key":"right"}"# => {
                ("200 OK", "set-cookie: vmbridge_session=s1; Path=/; HttpOnly\r\n", "{}".into())
            }
            "POST /login" => ("401 Unauthorized", "", r#"{"error":"That key is not right."}"#.into()),
            _ if !signed_in => ("401 Unauthorized", "", r#"{"error":"Log in first."}"#.into()),
            "GET /overview" => {
                let project = r#"{"id":"p1","title":"atlas","icon":{"kind":"image","url":"/admin/api/logo"}}"#;
                ("200 OK", "", format!(r#"{{"vms":[{{"id":"vm1","name":"fern","state":"ready"}}],"projects":[{project}]}}"#))
            }
            "GET /traffic" => ("200 OK", "", "[]".into()),
            _ => {
                let event = r#"data: {"type":"notice","tag":"vm1","title":"fern is up","body":""}"#;
                write!(stream, "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\nconnection: close\r\n\r\n{event}\n\n").unwrap();
                seen.lock().unwrap().push(format!("open {request}"));
                while stream.write_all(b": ping\n\n").is_ok() {
                    thread::sleep(Duration::from_millis(20));
                }
                seen.lock().unwrap().push(format!("closed {request}"));
                return;
            }
        };
        write!(stream, "HTTP/1.1 {status}\r\n{cookie}content-length: {}\r\nconnection: close\r\n\r\n{reply}", reply.len()).unwrap();
    }

    fn open(origin: &str, notifies: bool) -> (Link, Receiver<Event>) {
        open_after(false, origin, notifies)
    }

    fn open_after(signed_out: bool, origin: &str, notifies: bool) -> (Link, Receiver<Event>) {
        // SAFETY: every test sets the same value, before anything reads it. The Keychain is never touched.
        unsafe { std::env::set_var("RUNE_CREDENTIALS", "memory") };
        let (report, events) = channel();
        (Link::open(origin, signed_out, notifies, move |event| drop(report.send(event))), events)
    }

    fn soon(what: impl Fn() -> bool) -> bool {
        (0..250).any(|_| {
            thread::sleep(Duration::from_millis(20));
            what()
        })
    }

    fn next(events: &Receiver<Event>) -> Event {
        events.recv_timeout(Duration::from_secs(10)).expect("an event")
    }

    #[test]
    fn asks_for_the_password_once_and_signs_in_again_by_itself() {
        let (origin, seen) = bridge();
        let (link, events) = open(&origin, true);
        assert!(matches!(next(&events), Event::SignedOut(None)));
        link.sign_in("wrong".into());
        assert!(matches!(next(&events), Event::SignedOut(Some(_))));
        assert_eq!(saved::password(&origin), None);

        link.sign_in("right".into());
        assert!(matches!(next(&events), Event::Overview(overview) if overview.vms[0].name == "fern"));
        assert!(matches!(next(&events), Event::Log(_)));
        assert!(matches!(next(&events), Event::Online));
        assert!(matches!(next(&events), Event::Notice(notice) if notice.title == "fern is up"));
        let saved = (0..100).any(|_| {
            thread::sleep(Duration::from_millis(20));
            saved::password(&origin).as_deref() == Some("right")
        });
        assert!(saved);
        assert!(seen.lock().unwrap().contains(&"GET /events?notifies=1".to_owned()));

        // The app starts again, with only the saved password.
        let (link, events) = open(&origin, false);
        assert!(matches!(next(&events), Event::Overview(_)));
        link.sign_out();
        while !matches!(next(&events), Event::SignedOut(None)) {}
        assert_eq!(saved::password(&origin), None);
    }

    #[test]
    fn a_saved_password_that_comes_late_signs_in_unless_the_user_signed_out() {
        let (origin, _) = bridge();
        let (link, events) = open(&origin, false);
        assert!(matches!(next(&events), Event::SignedOut(None)));
        // macOS asked the user first, who typed a wrong password meanwhile.
        link.sign_in("wrong".into());
        assert!(matches!(next(&events), Event::SignedOut(Some(_))));
        let late = || link.messages.send(Message::Saved(Some("right".into()))).unwrap();
        late();
        assert!(matches!(next(&events), Event::Overview(_)));

        link.sign_out();
        while !matches!(next(&events), Event::SignedOut(None)) {}
        late();
        assert!(events.recv_timeout(Duration::from_millis(300)).is_err());
    }

    #[test]
    fn a_stream_it_moves_on_from_is_closed() {
        let (origin, seen) = bridge();
        let (link, events) = open(&origin, true);
        link.sign_in("right".into());
        while !matches!(next(&events), Event::Notice(_)) {}
        link.set_notifies(false);
        while !matches!(next(&events), Event::Notice(_)) {}
        // VM Bridge must not go on leaving its notices to an app that may no longer show them.
        let closed = (0..100).any(|_| {
            thread::sleep(Duration::from_millis(20));
            seen.lock().unwrap().contains(&"closed GET /events?notifies=1".to_owned())
        });
        assert!(closed);
        assert!(!seen.lock().unwrap().contains(&"closed GET /events".to_owned()));
    }

    #[test]
    fn a_logo_that_stalls_holds_up_nothing_else() {
        let (origin, seen) = bridge();
        let (link, events) = open(&origin, true);
        link.sign_in("right".into());
        while !matches!(next(&events), Event::Notice(_)) {}
        let logo = |now: &str| seen.lock().unwrap().contains(&format!("{now} GET /logo"));
        assert!(soon(|| logo("open")), "the logo is on its way");
        link.sign_out();
        while !matches!(next(&events), Event::SignedOut(None)) {}
        assert!(!logo("closed"), "and still is");
    }

    #[test]
    fn a_password_left_behind_by_signing_out_is_not_used() {
        let (origin, _) = bridge();
        // The app quit, or the Keychain refused, before it was deleted.
        let (_, events) = open_after(true, &origin, false);
        saved::save_password(&origin, "right");
        assert!(matches!(next(&events), Event::SignedOut(None)));
        let (_, events) = open_after(true, &origin, false);
        assert!(matches!(next(&events), Event::SignedOut(None)));
        assert!(soon(|| saved::password(&origin).is_none()));
    }

    #[test]
    fn a_server_added_again_keeps_the_password_typed_since() {
        let (origin, _) = bridge();
        let (removed, events) = open(&origin, false);
        removed.sign_in("right".into());
        while !matches!(next(&events), Event::Online) {}
        assert!(soon(|| saved::password(&origin).is_some()));
        {
            // The Keychain is slow to delete the old one.
            let _busy = removed.kept.changing.lock().unwrap();
            removed.close();
            let (added, events) = open_after(true, &origin, false);
            assert!(matches!(next(&events), Event::SignedOut(None)));
            added.sign_in("right".into());
            while !matches!(next(&events), Event::Online) {}
        }
        thread::sleep(Duration::from_millis(200));
        assert_eq!(saved::password(&origin).as_deref(), Some("right"));
    }

    #[test]
    fn says_when_nothing_answers() {
        let (_, events) = open("http://127.0.0.1:1", false);
        assert!(matches!(next(&events), Event::Offline(reason) if reason == "Nothing is running there."));
    }
}
