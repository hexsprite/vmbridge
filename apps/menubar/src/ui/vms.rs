use rune::{Cursor, El, Tx, col, row, spacer};
use serde_json::json;
use ureq::http::Method;

use super::icons;
use super::kit::{self, BODY, Look, MONO, SMALL, STRONG, TITLE, button, glyph, icon_button, say};
use super::moves;
use super::sessions::session_row;
use crate::format::{ago, count, gigabytes, list as listed, money};
use crate::model::{Gpu, Overview, Project, Stats, Traffic, Vm, VmState};
use crate::state::{Call, Confirm, Menu, State};

pub fn create(provider: Option<&str>) -> Call {
    Call::post("/vms", provider.map_or(json!({}), |id| json!({ "provider": id })))
}

pub fn list(state: &State, overview: &Overview, now: i64) -> El {
    let awake = overview.vms.iter().filter(|vm| vm.state.awake()).count();
    let summary = if overview.vms.is_empty() { "No VMs".into() } else { format!("{awake} of {} awake", count(overview.vms.len(), "VM")) };
    let spent = row()
        .child(moves::rolling(
            "spent",
            &money(overview.budget.spent.amount, overview.budget.spent.partial),
            kit::NUMBERS,
            kit::muted_text(),
        ))
        .child(say(" this month", SMALL, kit::muted_text()));
    let several = overview.providers.len() > 1;
    let ready = overview.providers.iter().any(|provider| provider.setup.state != "building");
    let new = button("new-vm", "New VM", Some(&icons::ADD), Look::Outline, ready && !state.busy(), move |state: &mut State| {
        if several { state.menu = Some(Menu::NewVm) } else { state.call(create(None)) }
    });
    let head =
        row().items_center().child(col().gap(1.0).child(say(summary, STRONG, kit::foreground())).child(spent)).child(spacer()).child(new);
    if overview.vms.is_empty() {
        return col().gap(12.0).child(head).child(kit::empty("VMs appear when work starts"));
    }
    let mut vms: Vec<&Vm> = overview.vms.iter().collect();
    vms.sort_by_key(|vm| (rank(vm), std::cmp::Reverse(vm.last_activity_at)));
    col().gap(12.0).child(head).child(
        col()
            .gap(8.0)
            .children(vms.into_iter().enumerate().map(|(index, vm)| moves::arrive(card(state, overview, vm, now), index, state.came))),
    )
}

/// What runs or needs a look comes first.
fn rank(vm: &Vm) -> u8 {
    match vm.state {
        VmState::Error => 0,
        _ if vm.problem.is_some() => 0,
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
    let words = moves::swap(&format!("state-{}", vm.id), label, BODY, color);
    row().gap(8.0).items_center().child(kit::dot(dot)).child(words)
}

fn name(vm: &Vm, style: rune::tok::TextStyle) -> El {
    // As wide as its words, or it would stretch while it flies between its card and its page.
    row()
        .matched(format!("vm-name-{}", vm.id))
        .matched_crop()
        // Room for the page's larger type while it still has the card's width.
        .pr(14.0)
        .self_start()
        .max_w_full()
        .min_w(0.0)
        .child(say(&*vm.name, style, kit::foreground()).truncate())
}

fn logo(state: &State, vm: &Vm, size: f32) -> El {
    kit::logo(state, &vm.provider, size).matched(format!("vm-logo-{}", vm.id))
}

/// A VM as the dashboard's canvas draws it.
fn card(state: &State, overview: &Overview, vm: &Vm, now: i64) -> El {
    let sessions = vm.sessions.len() + vm.open_code_sessions.len();
    let held = (sessions > 0).then(|| {
        let total = row()
            .gap(5.0)
            .items_center()
            .label(count(sessions, "session"))
            .child(glyph(&icons::MESSAGE, 14.0, kit::faint()))
            .child(moves::rolling(&format!("sessions-{}", vm.id), &sessions.to_string(), kit::NUMBERS, kit::muted_text()));
        row().gap(10.0).items_center().child(kit::agents(state, vm.all_sessions().map(|session| session.app))).child(total)
    });
    let top = row()
        .px(14.0)
        .pt(14.0)
        .pb(12.0)
        .gap(12.0)
        .items_center()
        .child(logo(state, vm, 36.0))
        .child(col().grow(1.0).min_w(0.0).gap(1.0).child(name(vm, STRONG)).child(say(&*vm.size_label, SMALL, kit::muted_text()).truncate()))
        .children(held);

    let held: Vec<&Project> = projects(overview, vm).collect();
    // Three lines at most, so every VM stays easy to reach.
    let shown = if held.len() > 3 { 2 } else { held.len() };
    let mut middle = col().px(14.0).pb(12.0).gap(6.0).children(held[..shown].iter().map(|project| {
        let place = project.vm_ids.iter().position(|id| *id == vm.id).filter(|_| project.vm_ids.len() > 1);
        row()
            .gap(8.0)
            .items_center()
            .child(kit::project_icon(state, &project.icon, &project.title))
            .child(say(&*project.title, BODY, kit::muted_text()).grow(1.0).min_w(0.0).truncate())
            .children(place.map(|index| say(format!("VM {} of {}", index + 1, project.vm_ids.len()), SMALL, kit::faint())))
    }));
    if held.len() > shown {
        middle = middle.child(say(format!("+{} more", held.len() - shown), BODY, kit::faint()).pl(24.0));
    } else if held.is_empty() {
        middle = middle.child(say("No repository yet", BODY, kit::faint()));
    }
    let trouble = if vm.state == VmState::Error { vm.error.as_ref() } else { vm.problem.as_ref() };
    middle = middle.children(trouble.map(|words| say(&**words, SMALL, kit::destructive()).max_lines(2)));

    let bottom = row()
        .px(14.0)
        .py(10.0)
        .gap(12.0)
        .items_center()
        .border_sides([1.0, 0.0, 0.0, 0.0], kit::line())
        .child(status(vm))
        .child(spacer())
        .child(note(vm, now));
    let id = vm.id.clone();
    let card = col()
        .key(format!("vm-{}", vm.id))
        .role("button")
        .label(&*vm.name)
        .radius(12.0)
        .fill(kit::card())
        .focusable(true)
        .focus_ring(2.0, 0.0, kit::primary().alpha(0.5))
        .cursor(Cursor::Pointer)
        .hover_fill(kit::muted())
        .press_scale(0.985)
        .opacity(if vm.state == VmState::Sleeping { 0.6 } else { 1.0 })
        // Slowly, as it falls asleep.
        .opacity_motion(rune::tok::motion::DRIFT)
        .on_press(move |state: &mut State| state.show_vm(id.clone()))
        .child(top)
        .child(middle)
        .child(bottom)
        .children(state.server().woke(&vm.id).map(moves::sheen));
    if vm.state.settling() { card.border(1.0, kit::primary().alpha(0.6)).border_dash(4.0, 4.0) } else { card.border(1.0, kit::line()) }
}

/// What the user may want to know next about a VM. The dashboard's words, then when it sleeps or last did something.
fn note(vm: &Vm, now: i64) -> El {
    let alert = |words: &str, color| row().gap(6.0).items_center().child(glyph(&icons::ALERT, 14.0, color)).child(say(words, BODY, color));
    let quiet = |words: String| moves::ends(say(words, BODY, kit::muted_text()));
    if vm.stats.as_ref().is_some_and(|stats| stats.high_memory) {
        alert("High memory", kit::destructive())
    } else if vm.spot_risk.as_ref().is_some_and(|risk| risk.level == "high") {
        alert("Likely to stop", kit::warning())
    } else if let Some(update) = &vm.t3_update {
        quiet(if update.installing { "Updating T3" } else { "T3 update pending" }.into())
    } else if vm.update_pending {
        quiet("Update pending".into())
    } else if vm.skills_pending {
        quiet("Sync pending".into())
    } else if let Some(at) = vm.sleeps_at {
        quiet(sleeps(at, now))
    } else {
        quiet(vm.last_activity_at.map_or(String::new(), |at| ago(at, now)))
    }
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
        .child(icon_button("vm-back", &icons::BACK, "Back", |state: &mut State, tx: &mut Tx| state.close_vm(tx)))
        .child(logo(state, vm, 32.0))
        .child(col().grow(1.0).min_w(0.0).gap(1.0).child(name(vm, TITLE)).child(moves::after(status(vm))));

    // In the dashboard's order. What VM Bridge last did goes before the sessions, which can be hundreds.
    let mut body = col().gap(20.0).child(facts(vm, now));
    if let Some(risk) = vm.spot_risk.as_ref().filter(|risk| !risk.reasons.is_empty()) {
        let (words, fill, border) = match risk.level.as_str() {
            "high" => (kit::foreground(), kit::warning().alpha(0.1), kit::warning().alpha(0.4)),
            _ => (kit::muted_text(), kit::card(), kit::line()),
        };
        let words = say(risk.reasons.join(" "), BODY, words).wrap();
        body = body.child(col().px(12.0).py(10.0).radius(8.0).fill(fill).border(1.0, border).child(words));
    }
    body = body.children(vm.error.as_ref().map(|words| kit::problem(words)));
    body = body.children(vm.problem.as_ref().filter(|_| vm.state != VmState::Error).map(|words| kit::problem(words)));
    if vm.state.awake() {
        body = body.child(resources(vm.stats.as_ref(), now));
    }
    body = body.children(vm.watch_link.as_ref().map(|link| watch(state, vm, link.url.as_deref())));

    let repositories: Vec<El> = projects(overview, vm)
        .map(|project| {
            let branch = project.branch.as_ref().map(|branch| say(&**branch, MONO, kit::muted_text()).truncate());
            row()
                .pl(12.0)
                .items_center()
                .child(kit::project_icon(state, &project.icon, &project.title))
                .child(kit::entry(&*project.title, branch, rune::el()).grow(1.0).min_w(0.0))
        })
        .collect();
    let repositories = if repositories.is_empty() { kit::empty("None yet. Clone one from T3") } else { kit::rows(repositories) };
    body = body.child(kit::section("Repositories", None, repositories));
    body = body.children(activity(&state.server().log, &vm.id, now));

    let sessions: Vec<El> = vm.all_sessions().map(|session| session_row(state, overview, &session, now, false)).collect();
    let sessions = if sessions.is_empty() { kit::empty("No sessions") } else { col().gap(6.0).children(sessions) };
    body = body.child(kit::section("Sessions", None, sessions));

    col().grow(1.0).min_h(0.0).child(head).child(super::scroller("vm", body)).child(actions(state, overview, vm))
}

fn facts(vm: &Vm, now: i64) -> El {
    let (size, place, missing) =
        if vm.existing_machine { ("Machine", "Instance", "Not picked yet") } else { ("Size", "Sandbox", "Not created") };
    let or = |value: &Option<String>, missing: &str| value.clone().unwrap_or_else(|| missing.into());
    let mut facts: Vec<(String, String)> = vec![
        ("Provider".into(), vm.provider_label.clone()),
        (size.into(), vm.size_label.clone()),
        (place.into(), or(&vm.sandbox_id, missing)),
        ("T3".into(), or(&vm.t3_version, "Not installed")),
        ("Created".into(), ago(vm.created_at, now)),
        ("Last activity".into(), vm.last_activity_at.map_or("never".into(), |at| ago(at, now))),
    ];
    if let Some(at) = vm.sleeps_at {
        facts.push(("Sleeps".into(), if at <= now { "Soon".into() } else { format!("In {} min", (at - now + 59_999) / 60_000) }));
    }
    if let Some(risk) = &vm.spot_risk {
        facts.push((format!("Chance {} stops it", vm.provider_label), sentence(&risk.level)));
    }
    col().gap(8.0).children(facts.into_iter().map(|(label, value)| {
        row()
            .gap(24.0)
            .justify_between()
            .items_center()
            .child(say(label, BODY, kit::muted_text()))
            .child(moves::ends(say(value, MONO, kit::foreground()).shrink().truncate()))
    }))
}

fn resources(stats: Option<&Stats>, now: i64) -> El {
    let Some(stats) = stats else {
        return kit::section("Resources", None, say("Measuring", BODY, kit::muted_text()));
    };
    let whole = |share: f32| format!("{}%", (share * 100.0).round());
    let memory = stats.memory.map(|memory| kit::meter("Memory", gigabytes(memory.used, memory.total), memory.share(), stats.high_memory));
    let pressure = stats.memory_pressure.map(|share| reading("Memory pressure", format!("{share:.1}%"), share >= 10.0));
    let cpu = stats.cpu.map(|cpu| {
        let cores = if cpu.cores == 1.0 { "core" } else { "cores" };
        kit::meter("CPU", format!("{} of {} {cores}", whole(cpu.usage), cpu.cores), cpu.usage, false)
    });
    let disk = stats.disk.map(|disk| kit::meter("Disk", gigabytes(disk.used, disk.total), disk.share(), false));
    let gpus = stats.gpus.iter().enumerate().flat_map(|(index, one)| {
        let label = if stats.gpus.len() > 1 { format!("GPU {}", index + 1) } else { "GPU".into() };
        gpu(one, &label, whole)
    });
    let updated = moves::ends(say(format!("Updated {}", ago(stats.at, now)), SMALL, kit::faint()));
    let content = col().gap(12.0).children(memory).children(pressure).children(cpu).children(disk).children(gpus);
    kit::section("Resources", Some(updated), content)
}

/// One number of a VM that has no limit to fill.
fn reading(label: &str, value: String, high: bool) -> El {
    let color = if high { kit::destructive() } else { kit::foreground() };
    row().justify_between().items_center().child(say(label, BODY, kit::muted_text())).child(moves::ends(say(value, MONO, color)))
}

fn gpu(gpu: &Gpu, label: &str, whole: impl Fn(f32) -> String) -> Vec<El> {
    // "NVIDIA GeForce RTX 4090" reads as "RTX 4090".
    let name = gpu.name.strip_prefix("NVIDIA ").unwrap_or(&gpu.name).trim_start();
    let name = name.strip_prefix("GeForce ").unwrap_or(name);
    let mut lines = vec![match gpu.usage {
        Some(usage) => kit::meter(label, format!("{} of {name}", whole(usage)), usage, false),
        None => reading(label, name.into(), false),
    }];
    if let Some(memory) = gpu.memory {
        lines.push(kit::meter(&format!("{label} memory"), gigabytes(memory.used, memory.total), memory.share(), false));
    }
    if let Some(heat) = gpu.temperature {
        lines.push(reading(&format!("{label} temperature"), format!("{}°C", heat.round()), heat >= 85.0));
    }
    if let Some(power) = gpu.power {
        let limit = power.limit.map_or(String::new(), |limit| format!(" / {}", limit.round()));
        lines.push(reading(&format!("{label} power"), format!("{}{limit} W", power.draw.round()), false));
    }
    lines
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
    let held: Vec<&Project> = projects(overview, vm).collect();
    let text = if vm.existing_machine {
        "VM Bridge stops the instance and frees it for another VM. Its disk is kept, but its T3 threads are cleared when a VM uses it again.".into()
    } else if held.is_empty() {
        "Its disk and any work that is not pushed are lost.".into()
    } else {
        let names: Vec<String> = held.iter().map(|project| told_apart(project, &held)).collect();
        format!("It holds {}. Its disk and any work that is not pushed are lost.", listed(&names))
    };
    let call = Call { method: Method::DELETE, path: format!("/vms/{}", vm.id), body: None, done: None };
    Confirm { title: format!("{action} {}?", vm.name), text, action, call }
}

/// A project's name, with its owner's when another one here has the same.
fn told_apart(project: &Project, all: &[&Project]) -> String {
    let owner = project.url.trim_end_matches('/').rsplit('/').nth(1).filter(|owner| !owner.is_empty());
    match owner {
        Some(owner) if all.iter().filter(|other| other.title == project.title).count() > 1 => format!("{owner}/{}", project.title),
        _ => project.title.clone(),
    }
}
