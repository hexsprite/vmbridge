//! What the panel shows, and what its controls do.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicU64, Ordering};

use rune::{AppHandle, Image, ImageCache, TextEdit, Tx, Waker, login_item};
use rune_notify::{Notification, Permission};
use serde_json::{Value, json};
use ureq::http::Method;

use crate::alerts::{self, Goes, Highlight, News};
use crate::client;
use crate::format::now_ms;
use crate::link::{Event, Link};
use crate::model::{Notice, Overview, Pairing, PairingUrl, Traffic, Vm};
use crate::saved::Saved;
use crate::ui::logos;
use crate::ui::moves::Came;

/// Where VM Bridge listens unless it is started with --port.
pub const LOCAL: &str = "http://127.0.0.1:3774";

const LOG_LIMIT: usize = 600;
const TOAST_MS: i64 = 4_000;
/// How long after waking a VM's card may still draw the light that crosses it.
const WOKE_MS: i64 = 3_000;
/// How long a notice stays at the top of the panel when nothing newer replaces it.
const NOTICE_MS: i64 = 30 * 60_000;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Tab {
    #[default]
    Vms,
    Sessions,
    Secrets,
    Devices,
    Settings,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub enum Status {
    #[default]
    Connecting,
    /// With why the last password failed.
    SignedOut(Option<String>),
    NotSetUp,
    Offline(String),
    Online,
}

pub struct Server {
    /// Its own, as the same address can be removed and added again while an answer is still on its way.
    id: u64,
    pub origin: String,
    pub status: Status,
    pub overview: Option<Overview>,
    pub log: Vec<Traffic>,
    /// VM Bridge's own notices, newest last, with when they came.
    pub notices: Vec<(i64, Notice)>,
    news: News,
    /// When each VM woke while the app watched, in ms.
    woke: HashMap<String, i64>,
    /// Signed out here. What its connection still brings from before is dropped.
    leaving: bool,
    sign_outs: u64,
    /// None in headless scenes, which talk to no server.
    pub link: Option<Link>,
}

impl Server {
    pub fn new(origin: String) -> Self {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        Self {
            id: NEXT.fetch_add(1, Ordering::Relaxed),
            origin,
            status: Status::Connecting,
            overview: None,
            log: Vec::new(),
            notices: Vec::new(),
            news: News::default(),
            woke: HashMap::new(),
            leaving: false,
            sign_outs: 0,
            link: None,
        }
    }

    fn signed_out(&mut self, reason: Option<String>) {
        self.status = Status::SignedOut(reason);
        self.overview = None;
        self.log.clear();
        self.notices.clear();
        self.news = News::default();
        self.sign_outs += 1;
    }

    pub fn local(&self) -> bool {
        self.origin == LOCAL
    }

    #[cfg(debug_assertions)]
    pub fn wake(&mut self, vm: &str) {
        self.woke.insert(vm.into(), now_ms());
    }

    /// When the VM woke, if that was just now.
    pub fn woke(&self, vm: &str) -> Option<i64> {
        self.woke.get(vm).copied().filter(|at| now_ms() - at < WOKE_MS)
    }

    pub fn name(&self) -> &str {
        if self.local() { "This Mac" } else { client::name(&self.origin) }
    }

    pub fn highlights(&self, now: i64) -> Vec<Highlight> {
        self.overview.as_ref().map(|overview| alerts::highlights(overview, &self.log, now)).unwrap_or_default()
    }

    pub fn shown_notices(&self, now: i64) -> impl Iterator<Item = &Notice> {
        self.notices.iter().rev().filter(move |(at, _)| now - at < NOTICE_MS).map(|(_, notice)| notice)
    }
}

/// A request to VM Bridge.
#[derive(Clone, Debug)]
pub struct Call {
    pub method: Method,
    pub path: String,
    pub body: Option<Value>,
    /// Said once it worked.
    pub done: Option<String>,
}

impl Call {
    pub fn post(path: impl Into<String>, body: Value) -> Self {
        Self { method: Method::POST, path: path.into(), body: Some(body), done: None }
    }

    pub fn put(path: impl Into<String>, body: Value) -> Self {
        Self { method: Method::PUT, ..Self::post(path, body) }
    }

    pub fn delete(path: impl Into<String>) -> Self {
        Self { method: Method::DELETE, path: path.into(), body: None, done: None }
    }

    pub fn done(mut self, said: impl Into<String>) -> Self {
        self.done = Some(said.into());
        self
    }
}

/// Asked before something that cannot be undone.
#[derive(Clone, Debug)]
pub struct Confirm {
    pub title: String,
    pub text: String,
    pub action: &'static str,
    pub call: Call,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Menu {
    Servers,
    NewVm,
    DefaultProvider,
}

pub struct Toast {
    pub text: String,
    pub bad: bool,
    pub until: i64,
}

#[derive(Default)]
pub struct Fields {
    pub address: TextEdit,
    pub password: TextEdit,
    pub env_name: TextEdit,
    pub env_value: TextEdit,
    pub device: TextEdit,
    pub budget: TextEdit,
}

pub struct State {
    pub app: Option<AppHandle<State>>,
    pub saved: Saved,
    pub servers: Vec<Server>,
    pub current: usize,
    pub tab: Tab,
    /// The VM whose details are open.
    pub vm: Option<String>,
    /// Where the page shown came from, for how it moves in.
    pub came: Came,
    /// How far the list of VMs is scrolled, to come back to from a VM opened there. Nothing for one opened elsewhere.
    pub list_at: Option<f32>,
    /// The VM of a clicked notification, to open once the server's next overview has it.
    awaited: Option<String>,
    /// The form that adds a server is open.
    pub adding: bool,
    pub address_error: Option<String>,
    /// The form that adds a variable, or changes the named one, is open.
    pub env_form: Option<Option<String>>,
    pub fields: Fields,
    pub signing_in: bool,
    /// Requests that have not been answered yet.
    pending: usize,
    pub menu: Option<Menu>,
    pub confirm: Option<Confirm>,
    pub toast: Option<Toast>,
    /// Private values the user pressed to see.
    pub revealed: HashSet<String>,
    pub pairing: Option<PairingUrl>,
    pub permission: Permission,
    asked: bool,
    pub opens_at_login: bool,
    /// Whether the panel shows.
    pub open: bool,
    pub images: Option<ImageCache>,
    pub logos: HashMap<&'static str, Image>,
    /// Projects' logos, by URL.
    pub icons: HashMap<String, Image>,
}

impl State {
    pub fn new(app: Option<AppHandle<State>>) -> Self {
        let saved = Saved::open();
        let servers: Vec<Server> = std::iter::once(LOCAL.to_owned()).chain(saved.servers()).map(Server::new).collect();
        let current = saved.current().and_then(|origin| servers.iter().position(|server| server.origin == origin)).unwrap_or(0);
        Self {
            app,
            saved,
            servers,
            current,
            tab: Tab::default(),
            vm: None,
            came: Came::default(),
            list_at: None,
            awaited: None,
            adding: false,
            address_error: None,
            env_form: None,
            fields: Fields { password: TextEdit::default().secure(), env_value: TextEdit::default().secure(), ..Fields::default() },
            signing_in: false,
            pending: 0,
            menu: None,
            confirm: None,
            toast: None,
            revealed: HashSet::new(),
            pairing: None,
            permission: Permission::NotDetermined,
            asked: false,
            opens_at_login: false,
            open: false,
            images: None,
            logos: HashMap::new(),
            icons: HashMap::new(),
        }
    }

    pub fn load_logos(&mut self, waker: Waker) {
        let cache = ImageCache::new(waker);
        self.logos = logos::all().map(|(name, bytes)| (name, logos::load(&cache, bytes))).collect();
        self.images = Some(cache);
    }

    pub fn server(&self) -> &Server {
        &self.servers[self.current]
    }

    pub fn overview(&self) -> Option<&Overview> {
        self.server().overview.as_ref()
    }

    /// Connects every server. Their threads report back through the app's handle.
    pub fn connect(&mut self) {
        for index in 0..self.servers.len() {
            self.open_link(index);
        }
    }

    fn open_link(&mut self, index: usize) {
        let Some(app) = self.app.clone() else { return };
        let id = self.servers[index].id;
        let origin = &self.servers[index].origin;
        let link = Link::open(origin, self.saved.signed_out(origin), self.notifies(), move |event| {
            app.update(move |state, tx| state.receive(id, event, tx));
        });
        self.servers[index].link = Some(link);
    }

    fn receive(&mut self, id: u64, event: Event, tx: &mut Tx) {
        let Some(index) = self.servers.iter().position(|server| server.id == id) else { return };
        let shown = index == self.current;
        if self.servers[index].leaving {
            match event {
                Event::SignedOut(_) | Event::NotSetUp | Event::Offline(_) => self.servers[index].leaving = false,
                _ => return,
            }
        }
        if let Event::Icon(url, bytes, kind) = event {
            if let Some(images) = &self.images {
                self.icons.insert(url, images.load_mime(bytes, &kind, 20.0, 2.0));
            }
            return;
        }
        // Rune only animates what the user caused, and lands the rest at once. Here a VM waking is worth seeing.
        if self.open && shown && !matches!(event, Event::Log(_) | Event::Traffic(_)) {
            tx.animated();
        }
        let server = &mut self.servers[index];
        match event {
            Event::SignedOut(reason) => {
                server.signed_out(reason);
                if shown {
                    self.signing_in = false;
                    self.vm = None;
                    self.pairing = None;
                }
            }
            Event::NotSetUp => server.status = Status::NotSetUp,
            Event::Offline(reason) => {
                server.status = Status::Offline(reason);
                if shown {
                    self.signing_in = false;
                }
            }
            Event::Online => {
                server.status = Status::Online;
                self.saved.set_signed_out(&server.origin, false);
                if shown {
                    self.signing_in = false;
                    self.fields.password.clear();
                }
            }
            Event::Overview(overview) => {
                let now = now_ms();
                // VM Bridge says why a VM waits in its own words, just before the overview shows it.
                let explained = |vm: &str| server.notices.iter().any(|(at, said)| said.tag == vm && now - at < 10_000);
                let news = server.news.since(server.overview.as_ref(), &overview, explained);
                let slept =
                    |vm: &Vm| server.overview.as_ref().and_then(|before| before.vm(&vm.id)).is_some_and(|before| !before.state.awake());
                let woke: Vec<String> = overview.vms.iter().filter(|vm| vm.state.awake() && slept(vm)).map(|vm| vm.id.clone()).collect();
                server.woke.extend(woke.into_iter().map(|vm| (vm, now)));
                if shown && self.vm.as_deref().is_some_and(|id| overview.vm(id).is_none()) {
                    self.vm = None;
                }
                server.overview = Some(*overview);
                for notice in news {
                    self.notify(index, &notice);
                }
                if shown
                    && let Some(vm) = self.awaited.take()
                    && self.overview().is_some_and(|overview| overview.vm(&vm).is_some())
                {
                    self.show_vm(vm);
                }
            }
            Event::Log(log) => server.log = log,
            Event::Traffic(event) => {
                server.log.push(event);
                if server.log.len() > LOG_LIMIT {
                    server.log.drain(..LOG_LIMIT / 4);
                }
            }
            Event::Notice(notice) => {
                server.notices.retain(|(_, old)| old.tag != notice.tag);
                server.notices.push((now_ms(), notice.clone()));
                self.notify(index, &notice);
            }
            Event::Icon(..) => unreachable!("handled above"),
        }
        tx.request_poll();
    }

    /// Whether VM Bridge leaves its notifications on this Mac to this app. Turned off here they stay off, but while macOS
    /// does not let this app show them, VM Bridge does.
    fn notifies(&self) -> bool {
        !self.saved.notifications() || self.permission == Permission::Allowed
    }

    fn notify(&self, index: usize, notice: &Notice) {
        if !self.saved.notifications() || self.permission != Permission::Allowed {
            return;
        }
        let server = &self.servers[index];
        let mut shown = Notification::new(format!("{}/{}", server.origin, notice.tag), &notice.title)
            .body(&notice.body)
            .info("server", &server.origin)
            .info("vm", &notice.tag);
        if !server.local() {
            shown = shown.group(&server.origin);
        }
        rune_notify::post(&shown);
        // They may have been turned off in System Settings since the panel last opened. VM Bridge then shows the next one.
        if let Some(app) = &self.app {
            read_permission(app);
        }
    }

    pub fn set_permission(&mut self, permission: Permission) {
        self.permission = permission;
        self.tell_notifies();
    }

    /// Has macOS ask the user, when the panel first opens or notifications are turned on here. Opening it asks at most once a
    /// launch, as a dismissed question stays undetermined.
    fn want_permission(&mut self) {
        if self.asked || !self.saved.notifications() || self.permission != Permission::NotDetermined {
            return;
        }
        let Some(app) = self.app.clone() else { return };
        self.asked = true;
        rune_notify::request_permission(move |permission| app.update(move |state, _| state.set_permission(permission)));
    }

    pub fn set_notifications(&mut self, on: bool) {
        self.saved.set_notifications(on);
        self.tell_notifies();
        self.asked = false;
        self.want_permission();
        if on && self.permission == Permission::Denied {
            let _ = rune_notify::open_settings();
        }
    }

    fn tell_notifies(&self) {
        let on = self.notifies();
        for link in self.servers.iter().filter_map(|server| server.link.as_ref()) {
            link.set_notifies(on);
        }
    }

    /// The login item's state is asked for, and changed, off the main thread: the system may take a while.
    pub fn set_opens_at_login(&mut self, on: bool) {
        self.opens_at_login = on;
        let Some(app) = self.app.clone() else { return };
        std::thread::spawn(move || {
            let failure = login_item::set_enabled(on).err();
            let on = login_item::status().is_enabled();
            app.update(move |state, _| {
                state.opens_at_login = on;
                if let Some(failure) = failure {
                    state.say(failure.to_string(), true);
                }
            });
        });
    }

    // Moving around.

    pub fn show_tab(&mut self, tab: Tab) {
        self.came = match (tab as i8 - self.tab as i8).signum() {
            0 => Came::Back,
            side => Came::Tab(side.into()),
        };
        self.tab = tab;
        self.vm = None;
        self.list_at = None;
        self.awaited = None;
        self.menu = None;
        self.env_form = None;
    }

    pub fn show_vm(&mut self, id: String) {
        self.awaited = None;
        // A fresh reading of its memory, CPU and disk. VM Bridge never wakes a VM for it.
        if self.overview().and_then(|overview| overview.vm(&id)).is_some_and(|vm| vm.state.awake()) {
            self.quietly(Call { method: Method::GET, path: format!("/vms/{id}/stats"), body: None, done: None });
        }
        self.vm = Some(id);
        self.came = Came::Into;
    }

    /// Back to the list, with the VM's card in sight for its logo to land on.
    pub fn close_vm(&mut self, tx: &mut Tx) {
        let Some(vm) = self.vm.take() else { return };
        self.came = Came::Back;
        match self.list_at {
            Some(at) => tx.scroll_to_instant("vms-page", 0.0, at),
            None => tx.scroll_key_to(format!("vm-{vm}"), 120.0),
        }
    }

    pub fn follow(&mut self, highlight: &Highlight) {
        match highlight.goes {
            Goes::Vm => {
                self.show_tab(Tab::Vms);
                if let Some(vm) = &highlight.vm {
                    self.show_vm(vm.clone());
                }
            }
            Goes::Devices => self.show_tab(Tab::Devices),
            Goes::Secrets => self.show_tab(Tab::Secrets),
            Goes::Settings => self.show_tab(Tab::Settings),
            // In the browser, which the panel opens.
            Goes::Addresses => {}
        }
    }

    /// Opens what a clicked notification was about.
    pub fn show_notice(&mut self, origin: &str, vm: &str) {
        if let Some(index) = self.servers.iter().position(|server| server.origin == origin) {
            self.show_server(index);
            if self.overview().is_some_and(|overview| overview.vm(vm).is_some()) {
                self.show_vm(vm.to_owned());
            } else {
                // The click may have started the app, which knows no VMs yet.
                self.awaited = Some(vm.to_owned());
            }
        }
    }

    pub fn dismiss(&mut self, tag: &str) {
        let current = self.current;
        self.servers[current].notices.retain(|(_, notice)| notice.tag != tag);
    }

    /// The panel opened: shows what is true now rather than when the stream last spoke.
    pub fn opened(&mut self) {
        self.open = true;
        // Takes the caret if the password is asked for, now or once the server has answered.
        self.fields.password.focused = true;
        self.want_permission();
        for link in self.servers.iter().filter_map(|server| server.link.as_ref()) {
            link.refresh();
        }
    }

    // Servers.

    pub fn show_server(&mut self, index: usize) {
        self.current = index;
        self.adding = false;
        self.signing_in = false;
        self.pairing = None;
        // It was asked about the server shown until now.
        self.confirm = None;
        self.fields.password.clear();
        self.show_tab(Tab::Vms);
        self.saved.set_current(&self.servers[index].origin);
    }

    pub fn start_adding(&mut self) {
        self.menu = None;
        self.adding = true;
        self.address_error = None;
        self.fields.address.clear();
    }

    pub fn add_server(&mut self) {
        let Some(origin) = client::origin(&self.fields.address.text) else {
            self.address_error = Some("Enter the address you open its dashboard at.".into());
            return;
        };
        if let Some(index) = self.servers.iter().position(|server| server.origin == origin) {
            self.show_server(index);
            return;
        }
        self.servers.push(Server::new(origin));
        let index = self.servers.len() - 1;
        self.save_servers();
        self.open_link(index);
        self.show_server(index);
    }

    pub fn remove_server(&mut self) {
        if self.server().local() {
            return;
        }
        let server = self.servers.remove(self.current);
        self.saved.set_signed_out(&server.origin, true);
        if let Some(link) = server.link {
            link.close();
        }
        self.save_servers();
        self.show_server(0);
    }

    fn save_servers(&mut self) {
        let added: Vec<&str> = self.servers.iter().filter(|server| !server.local()).map(|server| server.origin.as_str()).collect();
        self.saved.set_servers(&added);
    }

    pub fn sign_in(&mut self) {
        let password = self.fields.password.text.clone();
        if password.is_empty() || self.signing_in {
            return;
        }
        self.signing_in = true;
        if let Some(link) = &self.server().link {
            link.sign_in(password);
        }
    }

    pub fn sign_out(&mut self) {
        self.show_tab(Tab::Vms);
        self.pairing = None;
        let current = self.current;
        let server = &mut self.servers[current];
        server.signed_out(None);
        self.saved.set_signed_out(&server.origin, true);
        if let Some(link) = &server.link {
            server.leaving = true;
            link.sign_out();
        }
    }

    pub fn retry(&mut self) {
        if let Some(link) = &self.server().link {
            link.refresh();
        }
    }

    // Requests.

    pub fn say(&mut self, text: impl Into<String>, bad: bool) {
        self.toast = Some(Toast { text: text.into(), bad, until: now_ms() + TOAST_MS });
    }

    pub fn busy(&self) -> bool {
        self.pending > 0
    }

    pub fn call(&mut self, call: Call) {
        self.request(call, |_, _| {});
    }

    fn quietly(&self, call: Call) {
        let Some(link) = self.server().link.clone() else { return };
        std::thread::spawn(move || {
            let _ = link.client.call(call.method, &call.path, call.body);
        });
    }

    /// Sends a request, then runs `then` with its answer. A failure shows at the bottom of the panel. Neither happens once
    /// another server is shown or this one was signed out of.
    fn request(&mut self, call: Call, then: impl FnOnce(&mut State, Value) + Send + 'static) {
        let (Some(app), Some(link)) = (self.app.clone(), self.server().link.clone()) else { return };
        self.pending += 1;
        let visit = self.visit();
        std::thread::spawn(move || {
            let answer = link.client.call(call.method, &call.path, call.body);
            // The event stream brings the change too, but not through every proxy.
            link.refresh();
            app.update(move |state, _| {
                state.pending -= 1;
                if state.visit() != visit {
                    return;
                }
                match answer {
                    Ok(value) => {
                        if let Some(done) = call.done {
                            state.say(done, false);
                        }
                        then(state, value);
                    }
                    Err(failure) => state.say(failure.to_string(), true),
                }
            });
        });
    }

    /// The server shown, for as long as it stays signed in.
    fn visit(&self) -> (u64, u64) {
        (self.server().id, self.server().sign_outs)
    }

    pub fn save_env(&mut self) {
        let Some(changing) = &self.env_form else { return };
        let name = changing.clone().unwrap_or_else(|| self.fields.env_name.text.trim().to_owned());
        if name.is_empty() || self.busy() {
            return;
        }
        let value = self.fields.env_value.text.clone();
        // One request for any name, so the name never has to be part of an address.
        let said = format!("{name} saved. VMs get it as soon as nothing is running on them");
        let call = Call::put("/env", json!({ "vars": { &name: value } })).done(said);
        let sent = self.env_draft();
        self.request(call, move |state, _| {
            if state.env_draft() == sent {
                state.close_env_form();
            }
        });
    }

    /// The open form and what is typed in it. Another one may be open by the time a save is answered.
    fn env_draft(&self) -> (Option<Option<String>>, String, String) {
        (self.env_form.clone(), self.fields.env_name.text.clone(), self.fields.env_value.text.clone())
    }

    pub fn open_env_form(&mut self, name: Option<String>) {
        self.env_form = Some(name);
        self.fields.env_name.clear();
        self.fields.env_value.clear();
    }

    pub fn close_env_form(&mut self) {
        self.env_form = None;
        self.fields.env_name.clear();
        self.fields.env_value.clear();
    }

    pub fn pair(&mut self) {
        let name = self.fields.device.text.trim().to_owned();
        // Enter pressed twice must not make two links.
        if name.is_empty() || self.busy() {
            return;
        }
        let sent = self.fields.device.text.clone();
        self.request(Call::post("/pairing", json!({ "name": name, "manageLinks": true })), move |state, value| {
            clear_sent(&mut state.fields.device, &sent);
            state.pairing = serde_json::from_value::<Pairing>(value).ok().and_then(best_address);
        });
    }

    pub fn save_budget(&mut self) {
        if self.busy() {
            return;
        }
        let sent = self.fields.budget.text.clone();
        let typed = sent.trim().trim_start_matches('$').to_owned();
        let monthly = if typed.is_empty() {
            Value::Null
        } else {
            typed.parse::<f64>().ok().filter(|usd| usd.is_finite()).map_or(Value::String(typed), |usd| json!(usd))
        };
        let said = if monthly.is_null() { "Budget removed" } else { "Budget saved" };
        self.request(Call::put("/budget", json!({ "monthlyUsd": monthly })).done(said), move |state, _| {
            clear_sent(&mut state.fields.budget, &sent);
        });
    }

    pub fn confirmed(&mut self) {
        if let Some(confirm) = self.confirm.take() {
            self.call(confirm.call);
        }
    }

    /// Drops what has run its time. True when something did.
    pub fn expire(&mut self, now: i64) -> bool {
        let done = self.toast.as_ref().is_some_and(|toast| toast.until <= now);
        if done {
            self.toast = None;
        }
        done
    }
}

/// Reads whether notifications are allowed, which can change in System Settings at any time.
pub fn read_permission(app: &AppHandle<State>) {
    let app = app.clone();
    rune_notify::permission(move |permission| app.update(move |state, _| state.set_permission(permission)));
}

/// Clears a field once its text is saved, unless something else was typed since.
fn clear_sent(field: &mut TextEdit, sent: &str) {
    if field.text == sent {
        field.clear();
    }
}

/// The address most devices can reach, as the dashboard orders them.
fn best_address(pairing: Pairing) -> Option<PairingUrl> {
    const REACH: [&str; 8] = ["public", "cloudflare", "worker", "tailscale-https", "tailscale-dns", "tailscale", "lan", "local"];
    pairing.urls.into_iter().min_by_key(|url| REACH.iter().position(|kind| *kind == url.kind).unwrap_or(REACH.len()))
}

#[cfg(test)]
mod tests {
    use rune::{Env, Runtime};

    use super::*;
    use crate::ui;

    #[test]
    fn a_notification_opens_its_vm_once_the_server_has_answered() {
        let mut panel = Runtime::new(State::new(None), ui::view, ui::SIZE, Env::new(true, 2.0));
        let overview = || {
            let vm = |id: &str| json!({ "id": id, "name": id, "state": "ready" });
            let overview = json!({ "vms": [vm("vm1"), vm("vm2")] });
            Event::Overview(Box::new(serde_json::from_value(overview).unwrap()))
        };
        panel.update(|state, _| state.show_notice(LOCAL, "vm1"));
        assert_eq!(panel.state.vm, None);
        panel.update(move |state, tx| state.receive(state.servers[0].id, overview(), tx));
        assert_eq!(panel.state.vm.as_deref(), Some("vm1"));

        // Someone who has moved on since stays where they are.
        let mut after = |moves_on: fn(&mut State)| {
            panel.update(move |state, _| {
                state.servers[0].overview = None;
                state.show_notice(LOCAL, "vm1");
                moves_on(state);
            });
            panel.update(move |state, tx| state.receive(state.servers[0].id, overview(), tx));
            panel.state.vm.clone()
        };
        assert_eq!(after(|state| state.show_tab(Tab::Settings)), None);
        assert_eq!(after(|state| state.show_vm("vm2".into())).as_deref(), Some("vm2"));
    }

    #[test]
    fn vm_bridge_only_notifies_when_the_app_is_on_but_not_allowed_to() {
        let mut state = State::new(None);
        for (on, permission, leaves_it_to_the_app) in [
            (true, Permission::Allowed, true),
            (true, Permission::Denied, false),
            (true, Permission::NotDetermined, false),
            (false, Permission::Allowed, true),
            (false, Permission::Denied, true),
        ] {
            state.saved.set_notifications(on);
            state.permission = permission;
            assert_eq!(state.notifies(), leaves_it_to_the_app, "on: {on}, {permission:?}");
        }
    }

    #[test]
    fn signing_out_drops_the_device_link_and_answers_on_their_way() {
        let mut panel = Runtime::new(State::new(None), ui::view, ui::SIZE, Env::new(true, 2.0));
        let sign_outs: [fn(&mut State, &mut Tx); 2] =
            [|state, _| state.sign_out(), |state, tx| state.receive(state.servers[0].id, Event::SignedOut(None), tx)];
        for sign_out in sign_outs {
            panel.state.pairing = Some(PairingUrl::default());
            let before = panel.state.visit();
            panel.update(sign_out);
            assert!(panel.state.pairing.is_none());
            assert_ne!(panel.state.visit(), before);
        }
    }

    #[test]
    fn signing_out_is_remembered_until_the_next_sign_in() {
        let mut panel = Runtime::new(State::new(None), ui::view, ui::SIZE, Env::new(true, 2.0));
        assert!(!panel.state.saved.signed_out(LOCAL));
        panel.update(|state, _| state.sign_out());
        assert!(panel.state.saved.signed_out(LOCAL));
        panel.update(|state, tx| state.receive(state.servers[0].id, Event::Online, tx));
        assert!(!panel.state.saved.signed_out(LOCAL));
        // A server that was removed asks for its password when it is added again.
        panel.update(|state, _| {
            state.fields.address.text = "vm.example.com".into();
            state.add_server();
            state.remove_server();
        });
        assert!(panel.state.saved.signed_out("https://vm.example.com"));
    }

    #[test]
    fn a_saved_field_keeps_what_was_typed_since() {
        let mut field = TextEdit::default();
        field.text = "laptop".into();
        clear_sent(&mut field, "lap");
        assert_eq!(field.text, "laptop");
        clear_sent(&mut field, "laptop");
        assert_eq!(field.text, "");
    }
}
