//! The live connection to one VM Bridge. A thread signs in, follows the event stream and reports what changes. It
//! reconnects by itself, and falls back to asking every few seconds where a proxy holds the stream back.

use std::collections::HashSet;
use std::sync::Arc;
use std::sync::mpsc::{Receiver, RecvTimeoutError, Sender, channel};
use std::thread;
use std::time::{Duration, SystemTime};

use crate::client::{Client, Failure};
use crate::model::{Auth, Live, Notice, Overview, ProjectIcon, Traffic};
use crate::saved;

/// How long to wait before each try in a row to connect again. The last repeats.
const RETRIES: [u64; 5] = [3, 5, 10, 15, 30];
const POLL: Duration = Duration::from_secs(5);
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
    /// A project's logo: its URL, bytes and type.
    Icon(String, Vec<u8>, String),
}

pub enum Command {
    SignIn(String),
    SignOut,
    /// Ask now, as when the panel opens.
    Refresh,
    /// Whether this app may show notifications.
    Notifies(bool),
    /// The server was removed from the app.
    Close,
}

enum Message {
    Command(Command),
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

#[derive(Clone)]
pub struct Link {
    messages: Sender<Message>,
    pub client: Arc<Client>,
}

impl Link {
    pub fn open(origin: &str, notifies: bool, report: impl Fn(Event) + Send + 'static) -> Self {
        let (messages, inbox) = channel();
        let client = Arc::new(Client::new(origin));
        let worker = Worker {
            client: client.clone(),
            messages: messages.clone(),
            inbox,
            report: Box::new(report),
            password: None,
            typed: false,
            notifies,
            stream: 0,
            icons: HashSet::new(),
        };
        thread::spawn(move || worker.run());
        Self { messages, client }
    }

    pub fn send(&self, command: Command) {
        // The thread only ends once its server is removed.
        let _ = self.messages.send(Message::Command(command));
    }
}

struct Worker {
    client: Arc<Client>,
    messages: Sender<Message>,
    inbox: Receiver<Message>,
    report: Box<dyn Fn(Event) + Send>,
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
        self.password = saved::password(&self.client.origin);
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
                Ok(Message::Command(Command::Refresh)) if pause.is_some() => return true,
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

    fn forget(&mut self) {
        self.password = None;
        self.client.logout();
        saved::forget_password(&self.client.origin);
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
                    saved::save_password(&self.client.origin, &password);
                    self.typed = false;
                }
                Ok(()) => {}
                Err(Failure::Refused(401, _)) => {
                    self.password = None;
                    saved::forget_password(&self.client.origin);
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
        thread::spawn(move || {
            // Sending fails once the connection's thread is gone, which ends this one too.
            let _ = client.events(notifies, |line| messages.send(Message::Line(stream, line)).is_ok());
            let _ = messages.send(Message::Ended(stream));
        });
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
                Ok(Message::Line(..) | Message::Ended(_)) => {}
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
        let logos: Vec<String> = overview
            .projects
            .iter()
            .filter_map(|project| match &project.icon {
                ProjectIcon::Image { url } if !self.icons.contains(url) => Some(url.clone()),
                _ => None,
            })
            .collect();
        (self.report)(Event::Overview(overview));
        for url in logos {
            // Asked for once: a project whose logo fails shows its first letter.
            self.icons.insert(url.clone());
            if let Ok((bytes, kind)) = self.client.file(&url) {
                (self.report)(Event::Icon(url, bytes, kind));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::io::{BufRead, BufReader, Read, Write};
    use std::net::{TcpListener, TcpStream};
    use std::sync::Mutex;
    use std::sync::mpsc::Receiver;

    use super::*;

    /// A VM Bridge that takes "right" as its password, and ends its first event stream after one notice.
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
            "GET /overview" => ("200 OK", "", r#"{"vms":[{"id":"vm1","name":"fern","state":"ready"}]}"#.into()),
            "GET /traffic" => ("200 OK", "", "[]".into()),
            _ => {
                let event = r#"data: {"type":"notice","tag":"vm1","title":"fern is up","body":""}"#;
                write!(stream, "HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\nconnection: close\r\n\r\n{event}\n\n").unwrap();
                return;
            }
        };
        write!(stream, "HTTP/1.1 {status}\r\n{cookie}content-length: {}\r\nconnection: close\r\n\r\n{reply}", reply.len()).unwrap();
    }

    fn open(origin: &str, notifies: bool) -> (Link, Receiver<Event>) {
        // SAFETY: every test sets the same value, before anything reads it. The Keychain is never touched.
        unsafe { std::env::set_var("RUNE_CREDENTIALS", "memory") };
        let (report, events) = channel();
        (Link::open(origin, notifies, move |event| drop(report.send(event))), events)
    }

    fn next(events: &Receiver<Event>) -> Event {
        events.recv_timeout(Duration::from_secs(10)).expect("an event")
    }

    #[test]
    fn asks_for_the_password_once_and_signs_in_again_by_itself() {
        let (origin, seen) = bridge();
        let (link, events) = open(&origin, true);
        assert!(matches!(next(&events), Event::SignedOut(None)));
        link.send(Command::SignIn("wrong".into()));
        assert!(matches!(next(&events), Event::SignedOut(Some(_))));
        assert_eq!(saved::password(&origin), None);

        link.send(Command::SignIn("right".into()));
        assert!(matches!(next(&events), Event::Overview(overview) if overview.vms[0].name == "fern"));
        assert!(matches!(next(&events), Event::Log(_)));
        assert!(matches!(next(&events), Event::Online));
        assert!(matches!(next(&events), Event::Notice(notice) if notice.title == "fern is up"));
        assert_eq!(saved::password(&origin).as_deref(), Some("right"));
        assert!(seen.lock().unwrap().contains(&"GET /events?notifies=1".to_owned()));

        // The app starts again, with only the saved password.
        let (link, events) = open(&origin, false);
        assert!(matches!(next(&events), Event::Overview(_)));
        link.send(Command::SignOut);
        while !matches!(next(&events), Event::SignedOut(None)) {}
        assert_eq!(saved::password(&origin), None);
    }

    #[test]
    fn says_when_nothing_answers() {
        let (_, events) = open("http://127.0.0.1:1", false);
        assert!(matches!(next(&events), Event::Offline(reason) if reason == "Nothing is running there."));
    }
}
