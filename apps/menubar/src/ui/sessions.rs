use rune::{Cursor, El, Tx, col, row, spacer};

use super::icons;
use super::kit::{self, SMALL, SMALL_STRONG, STRONG, glyph, say};
use super::moves;
use crate::format::{ended, lasted};
use crate::model::{Activity, Overview, PullRequest, Session, SessionState};
use crate::state::{State, Tab};

/// How long "Done" shows before it becomes how long ago, as in the dashboard.
const DONE_MS: i64 = 10_000;

pub fn list(state: &State, overview: &Overview, now: i64) -> El {
    let mut sessions: Vec<Session> = overview.vms.iter().flat_map(|vm| vm.all_sessions()).collect();
    sessions.sort_by_key(|session| (rank(session.activity.state), std::cmp::Reverse(session.activity.since)));
    let running = sessions.iter().take_while(|session| rank(session.activity.state) < 2).count();
    let recent = sessions.split_off(running);
    let group = |title: &str, sessions: &[Session], before: usize| {
        (!sessions.is_empty()).then(|| {
            let rows = sessions.iter().enumerate();
            let rows =
                rows.map(|(index, session)| moves::arrive(session_row(state, overview, session, now, true), before + index, state.came));
            kit::section(title, Some(say(sessions.len().to_string(), SMALL, kit::muted_text())), col().gap(6.0).children(rows))
        })
    };
    if sessions.is_empty() && recent.is_empty() {
        return kit::empty("No sessions yet");
    }
    let idle = sessions.is_empty().then(|| kit::empty("Nothing is running"));
    col().gap(20.0).children(idle).children(group("Running", &sessions, 0)).children(group("Recent", &recent, sessions.len()))
}

fn rank(state: SessionState) -> u8 {
    match state {
        SessionState::Approval | SessionState::Input => 0,
        SessionState::Working | SessionState::Starting | SessionState::Waiting => 1,
        SessionState::Failed | SessionState::Done | SessionState::Idle => 2,
    }
}

/// A session as T3's sidebar lays it out: its project and state, its title, then its model, pull request and app. `places`
/// names its VM and opens it, for the list of every VM's sessions.
pub fn session_row(state: &State, overview: &Overview, session: &Session, now: i64, places: bool) -> El {
    let project = overview.project(session.project_id);
    let mut top = row().gap(6.0).items_center();
    if let Some(project) = project {
        top = top.child(kit::project_icon(state, &project.icon, &project.title));
        top = top.child(say(&*project.title, SMALL, kit::muted_text()).shrink().truncate());
    }
    if places {
        let place = if project.is_some() { format!("on {}", session.vm.name) } else { session.vm.name.clone() };
        top = top.child(say(place, SMALL, kit::faint()).shrink().truncate());
    }
    let bottom = row()
        .gap(10.0)
        .items_center()
        .child(say(session.model.unwrap_or("No model"), SMALL, kit::muted_text()).shrink().truncate())
        .child(spacer())
        .children(session.pull_request.map(|pull| pull_request(session.id, pull)))
        .child(kit::app(state, session.app));
    let card = col()
        .key(format!("session-{}", session.id))
        .px(12.0)
        .py(10.0)
        .gap(4.0)
        .radius(10.0)
        .fill(kit::card())
        .border(1.0, kit::line())
        .child(top.child(spacer()).child(activity(session.activity, now)))
        .child(say(session.title, STRONG, kit::foreground()).truncate())
        .child(bottom);
    if !places {
        return card;
    }
    let vm = session.vm.id.clone();
    card.role("button")
        .focusable(true)
        .focus_ring(2.0, 0.0, kit::primary().alpha(0.5))
        .cursor(Cursor::Pointer)
        .hover_fill(kit::muted())
        .press_scale(0.985)
        .on_press(move |state: &mut State| {
            state.show_tab(Tab::Vms);
            state.show_vm(vm.clone());
        })
}

fn activity(activity: Activity, now: i64) -> El {
    let Activity { state, since } = activity;
    let (label, image, color) = kit::session_state(state);
    let words = match since {
        Some(at) if state == SessionState::Done && now - at >= DONE_MS => return say(ended(at, now), SMALL, kit::muted_text()),
        Some(at) if state.ongoing() => format!("{label} {}", lasted(now - at)),
        Some(at) => format!("{label} {}", ended(at, now)),
        None => label.to_owned(),
    };
    row().gap(4.0).items_center().child(glyph(image, 14.0, color)).child(say(words, SMALL_STRONG, color))
}

fn pull_request(session: &str, pull: &PullRequest) -> El {
    let (label, image, color) = match pull.state.as_str() {
        "draft" => ("Draft", &icons::PR_DRAFT, kit::muted_text()),
        "merged" => ("Merged", &icons::PR_MERGED, rune::Color::srgb(0xc4b5fd)),
        "closed" => ("Closed", &icons::PR_CLOSED, rune::Color::srgb(0xfca5a5)),
        _ => ("Open", &icons::PR_OPEN, rune::Color::srgb(0x6ee7b7)),
    };
    let url = pull.url.clone();
    row()
        .key(format!("pull-{session}"))
        .role("link")
        .label(format!("{label} pull request #{}", pull.number))
        .gap(4.0)
        .items_center()
        .radius(4.0)
        .focusable(true)
        .focus_ring(2.0, 1.0, kit::primary().alpha(0.5))
        .cursor(Cursor::Pointer)
        .on_press(move |_: &mut State, tx: &mut Tx| {
            let _ = tx.open_url(&url);
        })
        .child(glyph(image, 14.0, color))
        .child(say(pull.number.to_string(), SMALL_STRONG, color))
}
