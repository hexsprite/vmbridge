use rune::{Color, El, Tx, col, row};
use serde_json::json;

use super::icons;
use super::kit::{self, Look, MONO, SMALL, badge, button, field, icon_button, say};
use super::moves;
use crate::format::{count, elapsed};
use crate::model::{AgentProfile, Overview, Provider};
use crate::state::{Call, Confirm, State};

pub fn view(state: &State, overview: &Overview, now: i64) -> El {
    col().gap(20.0).child(variables(state, overview)).children(agents(state, overview)).child(accounts(state, overview, now))
}

/// Environment variables every VM gets. VM Bridge never sends their values back, so only names show.
fn variables(state: &State, overview: &Overview) -> El {
    let mut lines: Vec<El> = overview.env.iter().map(|name| variable(state, name)).collect();
    match &state.env_form {
        Some(changing) => lines.push(form(state, changing.as_deref())),
        None if lines.is_empty() => {
            lines.push(row().h(44.0).px(12.0).items_center().child(say("No variables yet", kit::BODY, kit::muted_text())))
        }
        None => {}
    }
    let add = state.env_form.is_none().then(|| {
        icon_button("env-add", &icons::ADD, "Add a variable", |state: &mut State, tx: &mut Tx| {
            state.open_env_form(None);
            tx.focus_when_shown("env-name", false);
        })
        // The title's line stays as tall as other sections'.
        .my(-4.0)
    });
    let total = (!overview.env.is_empty()).then(|| say(overview.env.len().to_string(), SMALL, kit::muted_text()));
    let trailing = row().gap(8.0).items_center().children(total).children(add);
    let waiting = overview.vms.iter().filter(|vm| vm.update_pending).count();
    let waiting = (waiting > 0).then(|| say(format!("Not applied yet on {}", count(waiting, "VM")), SMALL, kit::muted_text()));
    kit::section("Environment variables", Some(trailing), col().gap(8.0).child(kit::rows(lines)).children(waiting))
}

fn variable(state: &State, name: &str) -> El {
    let (change, remove) = (name.to_owned(), name.to_owned());
    moves::joins(row())
        .key(format!("env-{name}"))
        .h(40.0)
        .pl(12.0)
        .pr(6.0)
        .gap(8.0)
        .items_center()
        .child(say(name, MONO, kit::foreground()).grow(1.0).min_w(0.0).truncate())
        .child(say("••••••", SMALL, kit::faint()).a11y_hidden())
        .child(icon_button(format!("env-change-{name}"), &icons::EDIT, "Change", move |state: &mut State, tx: &mut Tx| {
            state.open_env_form(Some(change.clone()));
            tx.focus_when_shown("env-value", false);
        }))
        .child(icon_button(format!("env-remove-{name}"), &icons::TRASH, "Remove", move |state: &mut State| {
            state.confirm = Some(Confirm {
                title: format!("Remove {remove}?"),
                text: "VMs lose it once nothing runs on them. If it was a secret, revoke it at its source too.".into(),
                action: "Remove",
                call: Call::delete(format!("/env/{remove}")).done(format!("{remove} removed")),
            });
        }))
        .opacity(if state.busy() { 0.7 } else { 1.0 })
}

fn form(state: &State, changing: Option<&str>) -> El {
    let fields = &state.fields;
    let named = changing.is_some() || !fields.env_name.text.trim().is_empty();
    let name = match changing {
        Some(name) => say(name, MONO, kit::foreground()),
        None => field(
            "env-name",
            "Name",
            &fields.env_name,
            "NAME",
            false,
            |state| &mut state.fields.env_name,
            |_, tx| tx.focus("env-value", false),
        ),
    };
    let hint = if changing.is_some() { "New value" } else { "Value" };
    let value =
        field("env-value", "Value", &fields.env_value, hint, false, |state| &mut state.fields.env_value, |state, _| state.save_env());
    let buttons = row()
        .gap(8.0)
        .justify_end()
        .child(button("env-cancel", "Cancel", None, Look::Ghost, true, |state: &mut State| state.close_env_form()))
        .child(button("env-save", "Save", None, Look::Primary, named && !state.busy(), |state: &mut State| state.save_env()));
    moves::joins(col()).key("env-form").padding(12.0).gap(8.0).fill(kit::muted().alpha(0.5)).child(name).child(value).child(buttons)
}

/// The sign-ins agents use on every VM, by agent as in the dashboard. Each agent uses one at a time.
fn agents(state: &State, overview: &Overview) -> Option<El> {
    let line = |profile: &AgentProfile| {
        let method = match profile.method.as_str() {
            "chatgpt" => "ChatGPT sign-in",
            "setup-token" => "Claude account",
            "auth-token" => "Auth token",
            "api-key" => "API key",
            _ => "Sign-in",
        };
        let detail = match (&profile.error, &profile.detail) {
            (Some(error), _) => say(&**error, SMALL, kit::destructive()).max_lines(2),
            (None, None) => say(method, SMALL, kit::muted_text()),
            (None, Some(detail)) => {
                row().items_center().child(say(format!("{method}, "), SMALL, kit::muted_text())).child(kit::private(state, detail))
            }
        };
        let control = if profile.in_use {
            badge("In use", kit::foreground())
        } else {
            let path = format!("/agents/{}/use", profile.id);
            button(format!("use-{}", profile.id), "Use", None, Look::Outline, !state.busy(), move |state: &mut State| {
                state.call(Call::post(path.clone(), json!({})));
            })
        };
        account(state, &profile.agent, &profile.name, Some(detail), control)
    };
    let sorted = ["codex", "claude", "opencode"].iter().flat_map(|agent| overview.agents.iter().filter(move |one| one.agent == *agent));
    (!overview.agents.is_empty()).then(|| kit::section("Agent sign-ins", None, kit::rows(sorted.map(line))))
}

fn accounts(state: &State, overview: &Overview, now: i64) -> El {
    let (name, login, status) = match &overview.github {
        Some(account) => {
            let login = say(format!("@{}", account.login), SMALL, kit::muted_text()).truncate();
            (account.name.as_ref().unwrap_or(&account.login).as_str(), Some(login), badge("Connected", kit::success()))
        }
        None => ("GitHub", None, badge("Not connected", kit::muted_text())),
    };
    let mark =
        rune::el().size(28.0, 28.0).center().radius(7.0).fill(kit::accent()).child(kit::glyph(&icons::GITHUB, 17.0, kit::foreground()));
    let github = row().pl(12.0).items_center().child(mark).child(kit::entry(name, login, status).grow(1.0).min_w(0.0));
    let provider = |provider: &Provider| {
        let (words, color) = provider_status(provider, now);
        let setup = provider.setup.reason.as_ref().filter(|_| provider.setup.state == "failed");
        let trouble = setup.map(|reason| format!("Setup failed: {reason}")).or_else(|| provider.problem.clone());
        let signed_in = provider.sign_in.as_ref().filter(|sign_in| sign_in.connected).and_then(|sign_in| sign_in.account.as_ref());
        let detail = match trouble {
            Some(trouble) => Some(say(trouble, SMALL, kit::destructive()).max_lines(2)),
            None => signed_in.map(|account| kit::private(state, account)),
        };
        account(state, &provider.id, &provider.label, detail, badge(words, color))
    };
    kit::section("Accounts", None, kit::rows(std::iter::once(github).chain(overview.providers.iter().map(provider))))
}

/// How a provider is doing, in the dashboard's words and order.
fn provider_status(provider: &Provider, now: i64) -> (String, Color) {
    let setup = &provider.setup;
    match setup.state.as_str() {
        "building" => (format!("Setting up, {}", elapsed(setup.started_at.unwrap_or(now), now)), kit::primary()),
        "ready" if setup.updating_since.is_some() => ("Updating snapshot".into(), kit::primary()),
        "failed" => ("Setup failed".into(), kit::destructive()),
        _ if provider.problem.is_some() => ("Needs attention".into(), kit::destructive()),
        _ if provider.is_default => ("Default".into(), kit::foreground()),
        _ => ("Added".into(), kit::muted_text()),
    }
}

fn account(state: &State, logo: &str, name: &str, detail: Option<El>, control: El) -> El {
    row().pl(12.0).items_center().child(kit::logo(state, logo, 28.0)).child(kit::entry(name, detail, control).grow(1.0).min_w(0.0))
}
