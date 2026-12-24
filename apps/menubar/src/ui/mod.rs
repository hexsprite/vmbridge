//! The panel under the menu bar icon.

mod devices;
mod icons;
mod kit;
pub mod logos;
pub mod moves;
mod secrets;
mod sessions;
mod settings;
mod signin;
mod vms;

use rune::tok::motion;
use rune::{Align, Color, Cursor, Cx, El, ScrollSpec, Side, Tx, col, el, row, spacer};

use crate::alerts::{Goes, Highlight};
use crate::format::{count, now_ms};
use crate::state::{Menu, State, Status, Tab};
use kit::{BODY, Look, SMALL, SMALL_STRONG, STRONG, button, glyph, icon_button, say};

pub const SIZE: (f32, f32) = (400.0, 620.0);
const RADIUS: f32 = 12.0;

const TABS: [(Tab, &str, &str); 5] = [
    (Tab::Vms, "tab-vms", "VMs"),
    (Tab::Sessions, "tab-sessions", "Sessions"),
    (Tab::Secrets, "tab-secrets", "Secrets"),
    (Tab::Devices, "tab-devices", "Devices"),
    (Tab::Settings, "tab-settings", "Settings"),
];

pub fn view(state: &State, cx: &mut Cx<State>) -> El {
    let now = now_ms();
    let ready = state.overview().is_some() && !state.adding;
    // Times on screen count up: every second beside a running turn or on a VM's page, else twice a minute.
    let ticking = ready
        && match state.tab {
            Tab::Vms => state.vm.is_some() || working(state) > 0,
            Tab::Sessions => working(state) > 0,
            Tab::Secrets => state.overview().is_some_and(|overview| overview.providers.iter().any(|one| one.setup.state == "building")),
            Tab::Devices | Tab::Settings => false,
        };
    let mut wake = now + if ticking { 1_000 } else { 30_000 };
    if let Some(toast) = &state.toast {
        wake = wake.min(toast.until);
    }
    // Rune also draws the closed panel when it changes, to open it at once. Times there can wait until it opens.
    if state.open {
        cx.wake_at_unix(wake);
    }
    // When a page goes, its focus would move to whatever comes next, such as Quit, where a second Enter would press it.
    cx.no_focus_rescue();

    let mut panel = col()
        .key("panel")
        .w_full()
        .h_full()
        .radius(RADIUS)
        .clip_rounded(RADIUS)
        .fill(kit::background())
        .border(1.0, kit::input_line())
        .on_escape(back)
        .child(header(state));
    if ready {
        panel = panel.child(tabs(state)).child(page(state, now));
    } else {
        panel = panel.child(signin::view(state));
    }
    if let Some(menu) = state.menu {
        panel = panel.child(backdrop()).child(menu_card(state, menu));
    }
    if let Some(confirm) = &state.confirm {
        panel = panel.child(confirm_card(&confirm.title, &confirm.text, confirm.action));
    }
    if let Some(toast) = &state.toast {
        panel = panel.child(toast_card(&toast.text, toast.bad));
    }
    panel
}

/// Escape goes back a step, and closes the panel from its first page. Not in the window's `on_key`, which a focused field
/// keeps the first Escape from. An open menu or question takes it before this.
fn back(state: &mut State, tx: &mut Tx) {
    if state.env_form.is_some() {
        state.close_env_form();
    } else if state.adding {
        state.adding = false;
    } else if state.vm.is_some() {
        state.close_vm(tx);
    } else {
        tx.close_window();
    }
}

fn working(state: &State) -> usize {
    let sessions = state.overview().into_iter().flat_map(|overview| &overview.vms).flat_map(|vm| vm.all_sessions());
    sessions.filter(|session| session.activity.state.ongoing()).count()
}

fn header(state: &State) -> El {
    let server = state.server();
    let (color, words) = match &server.status {
        Status::Online => (kit::success(), "Live"),
        Status::Connecting => (kit::faint(), "Connecting"),
        Status::SignedOut(_) => (kit::faint(), "Signed out"),
        Status::NotSetUp => (kit::warning(), "Not set up"),
        Status::Offline(_) if server.overview.is_some() => (kit::warning(), "Reconnecting"),
        Status::Offline(_) => (kit::faint(), "Offline"),
    };
    let mark = el().size(24.0, 24.0).center().radius(6.75).fill(Color::WHITE).child(glyph(&icons::BRIDGE, 24.0, Color::BLACK));
    let name = if state.adding { "Add a deployment" } else { server.name() };
    let switcher = row()
        .key("servers")
        .role("button")
        .label("Switch server")
        .h(28.0)
        .px(8.0)
        .gap(4.0)
        .items_center()
        .shrink()
        .radius(8.0)
        .focusable(true)
        .cursor(Cursor::Pointer)
        .hover_fill(kit::accent())
        .on_press(|state: &mut State| state.menu = Some(Menu::Servers))
        .child(say(name, STRONG, kit::foreground()).truncate())
        .child(glyph(&icons::DOWN, 14.0, kit::muted_text()));
    row()
        .h(48.0)
        .pl(14.0)
        .pr(10.0)
        .gap(6.0)
        .items_center()
        .children((state.overview().is_some() && !state.adding).then(|| mark.matched("bridge")))
        .child(switcher)
        .child(spacer())
        .children(
            (!state.adding)
                .then(|| row().gap(6.0).items_center().child(kit::dot(color)).child(moves::swap("live", words, SMALL, kit::muted_text()))),
        )
        .child(icon_button("dashboard", &icons::OPEN, "Open dashboard", open_dashboard))
}

pub fn open_dashboard(state: &mut State, tx: &mut Tx) {
    open_page(state, tx, "");
}

fn open_page(state: &mut State, tx: &mut Tx, page: &str) {
    let url = format!("{}/dashboard{page}", state.server().origin);
    match tx.open_url(&url) {
        Ok(()) => tx.close_window(),
        Err(_) => state.say("Could not open the browser", true),
    }
}

fn tabs(state: &State) -> El {
    const PAD: f32 = 12.0;
    let width = (SIZE.0 - 2.0 * PAD) / TABS.len() as f32;
    let current = TABS.iter().position(|(tab, ..)| *tab == state.tab).unwrap_or(0);
    let mut bar = row().h(32.0).role("tablist").child(
        el().key("tab-current")
            .size(width, 32.0)
            .radius(8.0)
            .fill(kit::accent())
            .absolute(current as f32 * width, 0.0)
            .motion(motion::MORPH),
    );
    for (tab, key, label) in TABS {
        let on = tab == state.tab;
        bar = bar.child(
            row()
                .key(key)
                .role("tab")
                .label(label)
                .a11y_selected(on)
                .size(width, 32.0)
                .center()
                .radius(8.0)
                .focusable(true)
                .focus_ring(2.0, 0.0, kit::primary().alpha(0.5))
                .cursor(Cursor::Pointer)
                .press_scale(0.95)
                .on_press(move |state: &mut State, tx: &mut Tx| {
                    if state.vm.is_some() && tab == state.tab {
                        state.close_vm(tx);
                    } else {
                        state.show_tab(tab);
                    }
                })
                .child(say(label, STRONG, if on { kit::foreground() } else { kit::muted_text() })),
        );
    }
    col().px(PAD).pb(10.0).child(bar)
}

fn page(state: &State, now: i64) -> El {
    let Some(overview) = state.overview() else { return el() };
    let open = state.vm.as_deref().filter(|_| state.tab == Tab::Vms).and_then(|id| overview.vm(id));
    let (key, content) = match (state.tab, open) {
        (Tab::Vms, Some(vm)) => return moves::page(vms::details(state, overview, vm, now).key(format!("page-{}", vm.id)), state.came),
        (Tab::Vms, None) => ("vms", vms::list(state, overview, now)),
        (Tab::Sessions, _) => ("sessions", sessions::list(state, overview, now)),
        (Tab::Secrets, _) => ("secrets", secrets::view(state, overview, now)),
        (Tab::Devices, _) => ("devices", devices::view(state, overview, now)),
        (Tab::Settings, _) => ("settings", settings::view(state, overview)),
    };
    // Highlights stay on the first page: elsewhere they would push down what someone came for.
    let highlights = (state.tab == Tab::Vms).then(|| highlights(state, now)).flatten();
    let mut page = scroller(key, col().gap(20.0).children(highlights).child(content));
    if state.tab == Tab::Vms {
        page = page.on_scroll_offset_state(|state: &mut State, at, tx| {
            tx.live_only();
            state.list_at = Some(at.offset[1]);
        });
    }
    moves::page(page, state.came)
}

/// The scrolling body of a page, under the tabs.
fn scroller(key: &str, content: El) -> El {
    col()
        .key(format!("{key}-page"))
        .grow(1.0)
        .min_h(0.0)
        .border_sides([1.0, 0.0, 0.0, 0.0], kit::line())
        .scroll(ScrollSpec::default())
        .child(content.px(16.0).pt(16.0).pb(20.0))
}

/// What needs attention, most of it one press from where to deal with it.
fn highlights(state: &State, now: i64) -> Option<El> {
    const SHOWN: usize = 3;
    let server = state.server();
    let notices = server.shown_notices(now).map(|notice| {
        let tag = notice.tag.clone();
        let words = col()
            .grow(1.0)
            .min_w(0.0)
            .gap(1.0)
            .child(say(&*notice.title, STRONG, kit::foreground()).wrap())
            .child(say(&*notice.body, SMALL, kit::muted_text()).wrap());
        moves::joins(banner(kit::primary(), format!("notice-{tag}"))).child(words).child(icon_button(
            format!("dismiss-{tag}"),
            &icons::CLOSE,
            "Dismiss",
            move |state: &mut State| state.dismiss(&tag),
        ))
    });
    // What is wrong with a VM is on its card, right below.
    let lines: Vec<Highlight> = server.highlights(now).into_iter().filter(|line| !(line.bad && line.goes == Goes::Vm)).collect();
    let all = lines.len();
    let lines = lines.into_iter().take(SHOWN).enumerate().map(|(index, line)| highlight(index, line));
    let mut shown: Vec<El> = notices.take(SHOWN).chain(lines).collect();
    if all > SHOWN {
        shown.push(row().px(4.0).child(say(format!("{} more", all - SHOWN), SMALL, kit::muted_text())));
    }
    (!shown.is_empty()).then(|| col().gap(6.0).children(shown))
}

fn banner(color: Color, key: String) -> El {
    row().key(key).px(12.0).py(9.0).gap(10.0).items_center().radius(10.0).fill(color.alpha(0.1)).border(1.0, color.alpha(0.35))
}

fn highlight(index: usize, line: Highlight) -> El {
    let color = if line.bad { kit::destructive() } else { kit::warning() };
    moves::joins(banner(color, format!("highlight-{index}")))
        .press_scale(0.985)
        .role("button")
        .focusable(true)
        .cursor(Cursor::Pointer)
        .hover_fill(color.alpha(0.16))
        .child(glyph(&icons::ALERT, 15.0, color))
        .child(say(&*line.text, BODY, kit::foreground()).grow(1.0).min_w(0.0).max_lines(2))
        .child(glyph(&icons::RIGHT, 14.0, kit::muted_text()))
        .on_press(move |state: &mut State, tx: &mut Tx| match line.goes {
            Goes::Addresses => open_page(state, tx, "?view=settings&tab=addresses"),
            _ => state.follow(&line),
        })
}

fn backdrop() -> El {
    el().key("menu-backdrop").pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0)).on_press(|state: &mut State| state.menu = None)
}

fn menu_card(state: &State, menu: Menu) -> El {
    let item = |key: String, before: Option<El>, label: &str, detail: Option<&str>, on: bool| {
        let mut item = row().key(key).role("menuitem").label(label).h(32.0).px(8.0).gap(8.0).items_center().radius(6.0).children(before);
        item = item.child(say(label, BODY, kit::foreground()).grow(1.0).min_w(0.0).truncate());
        if let Some(detail) = detail {
            item = item.child(say(detail, SMALL, kit::muted_text()));
        }
        if on { item.focusable(true).cursor(Cursor::Pointer).hover_fill(kit::accent()) } else { item.opacity(0.5) }
    };
    let card = col()
        .key("menu")
        .role("menu")
        .w(236.0)
        .padding(4.0)
        .radius(10.0)
        .fill(kit::popover())
        .border(1.0, kit::input_line())
        .shadow(8.0, 24.0, Color::BLACK.alpha(0.6))
        .on_escape(|state: &mut State, _: &mut Tx| state.menu = None);
    match menu {
        Menu::Servers => {
            let mut card = moves::menu(card, 0.12).anchored("servers", Side::Bottom, Align::Start, 4.0);
            for (index, server) in state.servers.iter().enumerate() {
                let color = if server.status == Status::Online { kit::success() } else { kit::faint() };
                let waiting = server.highlights(now_ms()).len();
                let detail = if index == state.current { None } else { (waiting > 0).then(|| count(waiting, "alert")) };
                let mut entry = item(format!("server-{index}"), Some(kit::dot(color)), server.name(), detail.as_deref(), true);
                if index == state.current && !state.adding {
                    entry = entry.child(glyph(&icons::TICK, 14.0, kit::foreground()));
                }
                card = card.child(entry.on_press(move |state: &mut State| state.show_server(index)));
            }
            card.child(el().h(1.0).my(4.0).fill(kit::line())).child(
                item("server-add".into(), Some(glyph(&icons::ADD, 14.0, kit::muted_text())), "Add a deployment", None, true)
                    .on_press(|state: &mut State| state.start_adding()),
            )
        }
        Menu::NewVm | Menu::DefaultProvider => {
            let (anchor, align) = if menu == Menu::NewVm { ("new-vm", Align::End) } else { ("default-provider", Align::End) };
            let mut card = moves::menu(card, 0.88).anchored(anchor, Side::Bottom, align, 4.0);
            for provider in state.overview().into_iter().flat_map(|overview| &overview.providers) {
                let ready = menu == Menu::DefaultProvider || provider.setup.state != "building";
                let mut entry = item(
                    format!("provider-{}", provider.id),
                    Some(kit::logo(state, &provider.id, 18.0)),
                    &provider.label,
                    (!ready).then_some("Setting up"),
                    ready,
                );
                if menu == Menu::DefaultProvider && provider.is_default {
                    entry = entry.child(glyph(&icons::TICK, 14.0, kit::foreground()));
                }
                if ready {
                    let id = provider.id.clone();
                    entry = entry.on_press(move |state: &mut State| {
                        state.menu = None;
                        state.call(if menu == Menu::NewVm { vms::create(Some(&id)) } else { settings::make_default(&id) });
                    });
                }
                card = card.child(entry);
            }
            card
        }
    }
}

fn confirm_card(title: &str, words: &str, action: &str) -> El {
    let card = col()
        .key("confirm")
        .role("alertdialog")
        .label(title)
        .w(320.0)
        .padding(18.0)
        .gap(8.0)
        .radius(12.0)
        .fill(kit::popover())
        .border(1.0, kit::input_line())
        .child(say(title, kit::TITLE, kit::foreground()).wrap())
        .child(say(words, BODY, kit::muted_text()).wrap())
        .child(
            row()
                .pt(10.0)
                .gap(8.0)
                .justify_end()
                .child(button("confirm-cancel", "Cancel", None, Look::Outline, true, |state: &mut State| state.confirm = None).autofocus())
                .child(button("confirm-go", action, None, Look::Destructive, true, |state: &mut State| state.confirmed())),
        )
        .modal(true, |state: &mut State| state.confirm = None);
    el().key("confirm-scrim")
        .pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0))
        .center()
        .fill(Color::BLACK.alpha(0.6))
        .child(moves::lands(card, 8.0))
}

fn toast_card(words: &str, bad: bool) -> El {
    let (image, color) = if bad { (&icons::ALERT, kit::destructive()) } else { (&icons::TICK, kit::success()) };
    let card = row()
        // Another message comes in as one, instead of changing the words of the last.
        .key(format!("toast-{words}"))
        .role("status")
        .max_w(360.0)
        .px(12.0)
        .py(9.0)
        .gap(8.0)
        .items_center()
        .radius(10.0)
        .fill(kit::popover())
        .border(1.0, kit::input_line())
        .shadow(6.0, 20.0, Color::BLACK.alpha(0.5))
        .child(glyph(image, 15.0, color))
        .child(say(words, SMALL_STRONG, kit::foreground()).shrink().max_lines(3));
    row().key("toast-place").pin(Some(0.0), None, Some(0.0), Some(14.0)).justify_center().child(moves::lands(card, 18.0))
}

#[cfg(test)]
mod tests {
    use rune::{Env, Key, KeyEvent, Runtime};

    use super::*;

    /// The form that adds a server, with the caret in its address and `key` pressed.
    fn adding(key: Key) -> Runtime<State> {
        let mut state = State::new(None);
        state.start_adding();
        state.fields.address.focused = true;
        let mut panel = Runtime::new(state, view, SIZE, Env::new(true, 2.0));
        panel.frame(0.0);
        panel.key(KeyEvent { key, mods: Default::default() });
        panel.frame(0.0);
        panel
    }

    #[test]
    fn a_closed_panel_does_not_keep_time() {
        let mut panel = Runtime::new(State::new(None), view, SIZE, Env::new(true, 2.0));
        panel.frame(0.0);
        assert!(panel.next_wake().is_none());
        panel.update(|state, _| state.opened());
        panel.frame(0.0);
        assert!(panel.next_wake().is_some());
    }

    #[test]
    fn the_password_has_the_caret_whenever_the_panel_opens() {
        let caret = |panel: &Runtime<State>| panel.elements().into_iter().find(|part| part.focused).and_then(|part| part.key);
        let mut panel = Runtime::new(State::new(None), view, SIZE, Env::new(true, 2.0));
        panel.update(|state, _| state.opened());
        panel.frame(0.0);
        assert_eq!(caret(&panel), None, "it still connects");
        panel.update(|state, _| state.servers[0].status = Status::SignedOut(None));
        panel.frame(0.0);
        assert_eq!(caret(&panel).as_deref(), Some("password"));
        // Closed with the focus elsewhere, then opened again.
        panel.update(|_, tx| tx.focus("quit", true));
        panel.frame(0.0);
        assert_eq!(caret(&panel).as_deref(), Some("quit"));
        panel.update(|state, _| state.opened());
        panel.frame(0.0);
        assert_eq!(caret(&panel).as_deref(), Some("password"));
    }

    #[test]
    fn the_form_that_adds_a_server_shows_no_other_servers_status() {
        let status = |panel: &Runtime<State>| panel.elements().iter().any(|part| part.text.as_deref() == Some("Signed out"));
        let mut state = State::new(None);
        state.servers[0].status = Status::SignedOut(None);
        let mut panel = Runtime::new(state, view, SIZE, Env::new(true, 2.0));
        panel.frame(0.0);
        assert!(status(&panel));
        panel.update(|state, tx| {
            tx.instant();
            state.start_adding();
        });
        panel.frame(0.0);
        assert!(!status(&panel));
    }

    #[test]
    fn an_email_address_is_hidden_until_it_is_pressed() {
        let sample: serde_json::Value = serde_json::from_str(include_str!("../../tests/sample.json")).unwrap();
        let mut state = State::new(None);
        state.servers[0].overview = serde_json::from_value(sample["overview"].clone()).unwrap();
        state.tab = Tab::Secrets;
        let mut panel = Runtime::new(state, view, SIZE, Env::new(true, 2.0));
        let shown = |panel: &mut Runtime<State>| {
            panel.frame(0.0);
            panel.elements().iter().any(|part| [&part.text, &part.label].into_iter().flatten().any(|text| text.contains("dev@example.com")))
        };
        assert!(!shown(&mut panel));
        let hidden = panel.elements().into_iter().find(|part| part.label.as_deref() == Some("Show")).unwrap();
        let [x, y, w, h] = hidden.rect;
        panel.pointer_down(x + w / 2.0, y + h / 2.0);
        panel.pointer_up(x + w / 2.0, y + h / 2.0);
        assert!(shown(&mut panel));
    }

    #[test]
    fn whatever_can_be_pressed_can_be_reached_with_tab() {
        let sample: serde_json::Value = serde_json::from_str(include_str!("../../tests/sample.json")).unwrap();
        for (tab, vm) in TABS.map(|(tab, ..)| (tab, None)).into_iter().chain([(Tab::Vms, Some("vm1")), (Tab::Vms, Some("vm2"))]) {
            let mut state = State::new(None);
            state.servers[0].overview = serde_json::from_value(sample["overview"].clone()).unwrap();
            state.tab = tab;
            state.vm = vm.map(str::to_owned);
            let mut panel = Runtime::new(state, view, SIZE, Env::new(true, 2.0));
            panel.frame(0.0);
            let parts = panel.elements();
            let pressed = parts.iter().filter(|part| matches!(part.role, "button" | "link" | "switch" | "tab") && !part.disabled);
            let missed: Vec<_> = pressed.filter(|part| !part.focusable).map(|part| (&part.key, &part.label)).collect();
            assert!(missed.is_empty(), "{tab:?} {vm:?}: {missed:?}");
        }
    }

    #[test]
    fn a_vm_closes_to_where_its_card_was() {
        let sample: serde_json::Value = serde_json::from_str(include_str!("../../tests/sample.json")).unwrap();
        let mut state = State::new(None);
        state.servers[0].overview = serde_json::from_value(sample["overview"].clone()).unwrap();
        let mut panel = Runtime::new(state, view, SIZE, Env::new(true, 2.0));
        let vm = panel.state.overview().unwrap().vms.last().unwrap().id.clone();
        let top = |panel: &mut Runtime<State>| {
            for _ in 0..90 {
                panel.frame(1.0 / 60.0);
            }
            panel.elements().into_iter().find(|part| part.key.as_deref() == Some(&format!("vm-{vm}"))).map(|part| part.rect[1])
        };
        let resting = top(&mut panel).unwrap();
        panel.update(|_, tx| tx.scroll_to_instant("vms-page", 0.0, 200.0));
        let scrolled = top(&mut panel).unwrap();
        assert!(scrolled < resting);
        panel.update(|state, _| state.show_vm(vm.clone()));
        assert_eq!(top(&mut panel), None);
        panel.update(|state, tx| state.close_vm(tx));
        assert_eq!(top(&mut panel), Some(scrolled));
        // Opened from another tab, where the list was not shown.
        panel.update(|state, _| state.show_tab(Tab::Sessions));
        assert_eq!(top(&mut panel), None);
        panel.update(|state, _| {
            state.show_tab(Tab::Vms);
            state.show_vm(vm.clone());
        });
        assert_eq!(top(&mut panel), None);
        panel.update(|state, tx| state.close_vm(tx));
        assert!(top(&mut panel).unwrap() < resting);
    }

    #[test]
    fn a_value_that_gets_longer_stays_inside_the_panel() {
        let sample: serde_json::Value = serde_json::from_str(include_str!("../../tests/sample.json")).unwrap();
        let mut state = State::new(None);
        state.servers[0].overview = serde_json::from_value(sample["overview"].clone()).unwrap();
        state.vm = Some("vm1".into());
        let pressure = |state: &mut State, share| {
            let vm = state.servers[0].overview.as_mut().unwrap().vms.iter_mut().find(|vm| vm.id == "vm1").unwrap();
            vm.stats.as_mut().unwrap().memory_pressure = Some(share);
        };
        let end = |panel: &Runtime<State>, words: &str| {
            let value = panel.elements().into_iter().find(|part| part.text.as_deref() == Some(words)).unwrap();
            value.rect[0] + value.text_size.unwrap()[0]
        };
        pressure(&mut state, 0.4);
        let mut panel = Runtime::new(state, view, SIZE, Env::new(true, 2.0));
        panel.frame(0.0);
        let edge = end(&panel, "0.4%");
        panel.update(|state, tx| {
            tx.animated();
            pressure(state, 12.5);
        });
        for _ in 0..20 {
            panel.frame(1.0 / 60.0);
            assert!((end(&panel, "12.5%") - edge).abs() < 0.5);
        }
    }

    #[test]
    fn enter_in_a_field_submits_it() {
        assert!(adding(Key::Enter).state.address_error.is_some());
    }

    #[test]
    fn one_escape_goes_back_from_a_focused_field() {
        assert!(!adding(Key::Escape).state.adding);
    }

    #[test]
    fn nothing_takes_the_focus_of_a_page_that_goes() {
        let mut panel = adding(Key::Enter);
        assert!(panel.has_focus());
        panel.update(|state, tx| {
            tx.instant();
            state.adding = false;
        });
        panel.frame(0.0);
        assert!(!panel.has_focus());
    }
}
