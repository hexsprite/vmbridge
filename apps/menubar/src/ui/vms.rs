use rune::{Cursor, El, col, row, spacer};
use serde_json::json;
use ureq::http::Method;

use super::icons;
use super::kit::{self, BODY, Look, MONO, SMALL, SMALL_STRONG, STRONG, TITLE, button, icon_button, say};
use super::sessions::session_row;
use crate::format::{ago, count, gigabytes, money, percent};
use crate::model::{Overview, Project, Stats, Traffic, Vm, VmState};
use crate::state::{Call, Confirm, Menu, State};

pub fn create(provider: Option<&str>) -> Call {
    Call::post("/vms", provider.map_or(json!({}), |id| json!({ "provider": id })))
}

pub fn list(state: &State, overview: &Overview, now: i64) -> El {
    let awake = overview.vms.iter().filter(|vm| vm.state.awake()).count();
    let summary = if overview.vms.is_empty() { "No VMs".into() } else { format!("{awake} of {} awake", count(overview.vms.len(), "VM")) };
    let spent = format!("{} this month", money(overview.budget.spent.amount, overview.budget.spent.partial));
    let several = overview.providers.len() > 1;
    let ready = overview.providers.iter().any(|provider| provider.setup.state != "building");
    let new = button("new-vm", "New VM", Some(&icons::ADD), Look::Outline, ready && !state.busy(), move |state: &mut State| {
        if several { state.menu = Some(Menu::NewVm) } else { state.call(create(None)) }
    });
    let head = row()
        .items_center()
        .child(col().gap(1.0).child(say(summary, STRONG, kit::foreground())).child(say(spent, SMALL, kit::muted_text())))
        .child(spacer())
        .child(new);
    if overview.vms.is_empty() {
        return col().gap(12.0).child(head).child(kit::empty("VMs appear when work starts"));
    }
    let mut vms: Vec<&Vm> = overview.vms.iter().collect();
    vms.sort_by_key(|vm| (rank(vm.state), std::cmp::Reverse(vm.last_activity_at)));
    col().gap(12.0).child(head).child(col().gap(8.0).children(vms.into_iter().map(|vm| card(state, overview, vm, now))))
}

/// What runs or needs a look comes first.
fn rank(state: VmState) -> u8 {
    match state {
        VmState::Error => 0,
        VmState::Busy => 1,
        VmState::Provisioning | VmState::Starting => 2,
        VmState::Ready => 3,
        VmState::Sleeping | VmState::Gone | VmState::Unknown => 4,
    }
}

fn projects<'a>(overview: &'a Overview, vm: &'a Vm) -> impl Iterator<Item = &'a Project> {
    overview.projects.iter().filter(|project| vm.projects.contains(&project.id))
}

fn status(vm: &Vm) -> El {
    let (label, dot, color) = kit::vm_state(vm.state, vm.existing_machine);
    row().gap(6.0).items_center().child(kit::dot(dot)).child(say(label, SMALL_STRONG, color))
}

fn card(state: &State, overview: &Overview, vm: &Vm, now: i64) -> El {
    let names: Vec<&str> = projects(overview, vm).map(|project| project.title.as_str()).collect();
    let holds = if names.is_empty() { "No repository yet".into() } else { names.join(", ") };
    let sessions = vm.sessions.len() + vm.open_code_sessions.len();
    let top = row()
        .gap(10.0)
        .items_center()
        .child(kit::logo(state, &vm.provider, 32.0))
        .child(
            col()
                .grow(1.0)
                .min_w(0.0)
                .gap(1.0)
                .child(say(&*vm.name, STRONG, kit::foreground()).truncate())
                .child(say(holds, SMALL, kit::muted_text()).truncate()),
        )
        .child(status(vm));
    let high = vm.stats.as_ref().is_some_and(|stats| stats.high_memory);
    let risky = vm.spot_risk.as_ref().is_some_and(|risk| risk.level == "high");
    let right = if high {
        say("High memory", SMALL, kit::destructive())
    } else if risky {
        say("Likely to stop", SMALL, kit::warning())
    } else if let Some(at) = vm.sleeps_at {
        say(sleeps(at, now), SMALL, kit::muted_text())
    } else {
        say(vm.last_activity_at.map_or(String::new(), |at| ago(at, now)), SMALL, kit::muted_text())
    };
    let bottom = row()
        .items_center()
        .child(say(&*vm.size_label, SMALL, kit::muted_text()))
        .child(spacer())
        .children((sessions > 0).then(|| say(count(sessions, "session"), SMALL, kit::muted_text())))
        .children((sessions > 0).then(|| say("·", SMALL, kit::faint()).px(6.0)))
        .child(right);
    let id = vm.id.clone();
    let border = if vm.state.settling() { kit::primary().alpha(0.6) } else { kit::line() };
    col()
        .key(format!("vm-{}", vm.id))
        .role("button")
        .label(&*vm.name)
        .padding(12.0)
        .gap(10.0)
        .radius(12.0)
        .fill(kit::card())
        .border(1.0, border)
        .focusable(true)
        .focus_ring(2.0, 0.0, kit::primary().alpha(0.5))
        .cursor(Cursor::Pointer)
        .hover_fill(kit::muted())
        .opacity(if vm.state == VmState::Sleeping { 0.65 } else { 1.0 })
        .on_press(move |state: &mut State| state.show_vm(id.clone()))
        .child(top)
        .child(bottom)
}

fn sleeps(at: i64, now: i64) -> String {
    if at <= now { "Sleeps soon".into() } else { format!("Sleeps in {} min", (at - now + 59_999) / 60_000) }
}

pub fn details(state: &State, overview: &Overview, vm: &Vm, now: i64) -> El {
    let head = row()
        .h(56.0)
        .px(12.0)
        .gap(10.0)
        .items_center()
        .border_sides([1.0, 0.0, 0.0, 0.0], kit::line())
        .child(icon_button("vm-back", &icons::BACK, "Back", |state: &mut State| state.vm = None))
        .child(kit::logo(state, &vm.provider, 32.0))
        .child(col().grow(1.0).min_w(0.0).gap(1.0).child(say(&*vm.name, TITLE, kit::foreground()).truncate()).child(status(vm)));

    let mut body = col().gap(20.0);
    let trouble = vm.error.as_ref().filter(|_| vm.state == VmState::Error).or(vm.problem.as_ref());
    body = body.children(trouble.map(|words| kit::problem(words)));
    if let Some(risk) = vm.spot_risk.as_ref().filter(|risk| risk.level == "high") {
        let words = say(risk.reasons.join(" "), BODY, kit::foreground()).wrap();
        body = body
            .child(col().px(12.0).py(10.0).radius(8.0).fill(kit::warning().alpha(0.1)).border(1.0, kit::warning().alpha(0.4)).child(words));
    }
    body = body.child(facts(vm, now));
    if vm.state.awake() {
        body = body.child(resources(vm.stats.as_ref()));
    }

    let sessions: Vec<El> = vm.all_sessions().map(|session| session_row(state, overview, &session, now, false)).collect();
    let sessions = if sessions.is_empty() { kit::empty("No sessions") } else { col().gap(6.0).children(sessions) };
    body = body.child(kit::section("Sessions", None, sessions));

    let repositories: Vec<El> = projects(overview, vm)
        .map(|project| {
            row()
                .h(40.0)
                .px(12.0)
                .gap(10.0)
                .items_center()
                .child(kit::project_icon(state, &project.icon, &project.title))
                .child(say(&*project.title, BODY, kit::foreground()).grow(1.0).min_w(0.0).truncate())
                .children(project.branch.as_ref().map(|branch| say(&**branch, MONO, kit::muted_text()).max_w(140.0).truncate()))
        })
        .collect();
    let repositories = if repositories.is_empty() { kit::empty("None yet. Clone one from T3") } else { kit::rows(repositories) };
    body = body.child(kit::section("Repositories", None, repositories));
    body = body.children(vm.watch_link.as_ref().map(|link| watch(state, vm, link.url.as_deref())));
    body = body.children(activity(&state.server().log, &vm.id, now));

    col().grow(1.0).min_h(0.0).child(head).child(super::scroller("vm", body)).child(actions(state, overview, vm))
}

fn facts(vm: &Vm, now: i64) -> El {
    let mut facts = vec![
        ("Provider", vm.provider_label.clone()),
        (if vm.existing_machine { "Machine" } else { "Size" }, vm.size_label.clone()),
        ("T3", vm.t3_version.clone().unwrap_or_else(|| "Not installed".into())),
        ("Created", ago(vm.created_at, now)),
        ("Last activity", vm.last_activity_at.map_or("never".into(), |at| ago(at, now))),
    ];
    if let Some(at) = vm.sleeps_at {
        facts.push(("Sleeps", if at <= now { "Soon".into() } else { format!("In {} min", (at - now + 59_999) / 60_000) }));
    }
    col().gap(8.0).children(facts.into_iter().map(|(label, value)| {
        row()
            .gap(24.0)
            .justify_between()
            .items_center()
            .child(say(label, BODY, kit::muted_text()))
            .child(say(value, MONO, kit::foreground()).shrink().truncate())
    }))
}

fn resources(stats: Option<&Stats>) -> El {
    let content = match stats {
        None => say("Measuring", BODY, kit::muted_text()),
        Some(stats) => {
            let memory =
                stats.memory.map(|memory| kit::meter("Memory", gigabytes(memory.used, memory.total), memory.share(), stats.high_memory));
            let cpu = stats.cpu.map(|cpu| {
                let used =
                    format!("{} of {} {}", percent(f64::from(cpu.usage)), cpu.cores, if cpu.cores == 1.0 { "core" } else { "cores" });
                kit::meter("CPU", used, cpu.usage, false)
            });
            let disk = stats.disk.map(|disk| kit::meter("Disk", gigabytes(disk.used, disk.total), disk.share(), false));
            col().gap(12.0).children(memory).children(cpu).children(disk)
        }
    };
    kit::section("Resources", None, content)
}

fn watch(state: &State, vm: &Vm, url: Option<&str>) -> El {
    let path = format!("/vms/{}/watch", vm.id);
    let control = match url {
        Some(url) => {
            let link = url.to_owned();
            row()
                .gap(2.0)
                .child(icon_button("watch-open", &icons::OPEN, "Watch", move |_: &mut State, tx: &mut rune::Tx| {
                    let _ = tx.open_url(&link);
                }))
                .child(button("watch-off", "Turn off", None, Look::Ghost, !state.busy(), move |state: &mut State| {
                    state.call(Call::delete(path.clone()));
                }))
        }
        None => button("watch-on", "Turn on", None, Look::Outline, !state.busy(), move |state: &mut State| {
            state.call(Call::post(path.clone(), json!({})));
        }),
    };
    kit::rows([kit::setting("Live screen", None, control)])
}

/// The last things VM Bridge did with this VM, newest first.
fn activity(log: &[Traffic], vm: &str, now: i64) -> Option<El> {
    let events =
        log.iter().rev().filter(|event| event.vm_id.as_deref() == Some(vm) && matches!(event.kind.as_str(), "provider" | "system"));
    let lines: Vec<El> = events
        .take(5)
        .map(|event| {
            let failed = event.status.as_deref() == Some("error");
            let words = match (&event.reason, failed) {
                (Some(reason), true) => format!("{}: {reason}", sentence(&event.operation)),
                _ => sentence(&event.operation),
            };
            row()
                .gap(12.0)
                .items_start()
                .child(say(words, BODY, if failed { kit::destructive() } else { kit::foreground() }).grow(1.0).min_w(0.0).max_lines(2))
                .child(say(ago(event.at, now), kit::NUMBERS, kit::muted_text()).pt(1.0))
        })
        .collect();
    (!lines.is_empty()).then(|| kit::section("Recent activity", None, col().gap(8.0).children(lines)))
}

/// "wake VM" reads as "Wake VM".
fn sentence(words: &str) -> String {
    let mut letters = words.chars();
    letters.next().map(|first| first.to_uppercase().chain(letters).collect()).unwrap_or_default()
}

fn actions(state: &State, overview: &Overview, vm: &Vm) -> El {
    let free = !state.busy();
    let mut bar = row().padding(12.0).gap(8.0).border_sides([1.0, 0.0, 0.0, 0.0], kit::line());
    if vm.state.awake() || vm.state == VmState::Error {
        let path = format!("/vms/{}/sleep", vm.id);
        bar = bar.child(
            button("vm-sleep", "Sleep", Some(&icons::MOON), Look::Outline, free, move |state: &mut State| {
                state.call(Call::post(path.clone(), json!({})))
            })
            .grow(1.0),
        );
    }
    if !vm.state.awake() {
        let path = format!("/vms/{}/wake", vm.id);
        bar = bar.child(
            button("vm-wake", "Wake", Some(&icons::POWER), Look::Outline, free && !vm.state.settling(), move |state: &mut State| {
                state.call(Call::post(path.clone(), json!({})));
            })
            .grow(1.0),
        );
    }
    let confirm = removal(overview, vm);
    bar.child(
        button("vm-delete", confirm.action, Some(&icons::TRASH), Look::Destructive, free, move |state: &mut State| {
            state.confirm = Some(confirm.clone())
        })
        .grow(1.0),
    )
}

/// What deleting a VM loses, in the dashboard's words. A machine the user already has is released instead.
fn removal(overview: &Overview, vm: &Vm) -> Confirm {
    let action = if vm.existing_machine { "Release" } else { "Delete" };
    let names: Vec<&str> = projects(overview, vm).map(|project| project.title.as_str()).collect();
    let text = if vm.existing_machine {
        "VM Bridge stops the instance and frees it for another VM. Its disk is kept, but its T3 threads are cleared when a VM uses it again.".into()
    } else if names.is_empty() {
        "Its disk and any work that is not pushed are lost.".into()
    } else {
        format!("It holds {}. Its disk and any work that is not pushed are lost.", names.join(", "))
    };
    let call = Call { method: Method::DELETE, path: format!("/vms/{}", vm.id), body: None, done: None };
    Confirm { title: format!("{action} {}?", vm.name), text, action, call }
}
