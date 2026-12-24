use rune::{El, Tx, col, row};
use serde_json::json;

use super::icons;
use super::kit::{self, Look, MONO, SMALL, badge, button, field, icon_button, say};
use crate::model::{AgentProfile, Overview, Provider};
use crate::state::{Call, Confirm, State};

pub fn view(state: &State, overview: &Overview) -> El {
    col().gap(20.0).child(variables(state, overview)).children(agents(state, overview)).child(accounts(state, overview))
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
    kit::section("Environment variables", add, kit::rows(lines))
}

fn variable(state: &State, name: &str) -> El {
    let (change, remove) = (name.to_owned(), name.to_owned());
    row()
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
                call: Call::delete(format!("/env/{remove}")),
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
    col().padding(12.0).gap(8.0).fill(kit::muted().alpha(0.5)).child(name).child(value).child(buttons)
}

/// The sign-ins agents use on every VM. Each agent uses one at a time.
fn agents(state: &State, overview: &Overview) -> Option<El> {
    let line = |profile: &AgentProfile| {
        let detail = profile.error.clone().or_else(|| profile.detail.clone());
        let control = if profile.error.is_some() {
            badge("Sign in again", kit::destructive())
        } else if profile.in_use {
            badge("In use", kit::success())
        } else {
            let path = format!("/agents/{}/use", profile.id);
            button(format!("use-{}", profile.id), "Use", None, Look::Outline, !state.busy(), move |state: &mut State| {
                state.call(Call::post(path.clone(), json!({})));
            })
        };
        account(state, &profile.agent, &profile.name, detail, control)
    };
    (!overview.agents.is_empty()).then(|| kit::section("Agent sign-ins", None, kit::rows(overview.agents.iter().map(line))))
}

fn accounts(state: &State, overview: &Overview) -> El {
    let github = match &overview.github {
        Some(account) => {
            (account.name.clone().unwrap_or_else(|| account.login.clone()), Some(account.login.clone()), badge("Connected", kit::success()))
        }
        None => ("GitHub".into(), None, badge("Not connected", kit::muted_text())),
    };
    let mark =
        rune::el().size(28.0, 28.0).center().radius(7.0).fill(kit::accent()).child(kit::glyph(&icons::GITHUB, 17.0, kit::foreground()));
    let github = row().pl(12.0).items_center().child(mark).child(kit::setting(github.0, github.1, github.2).grow(1.0).min_w(0.0));
    let provider = |provider: &Provider| {
        let signed_in = provider.sign_in.as_ref().filter(|sign_in| sign_in.connected);
        let detail = provider.problem.clone().or_else(|| match signed_in {
            Some(sign_in) => sign_in.account.clone().or(Some("Signed in".into())),
            None => (!provider.secrets_set.is_empty()).then(|| "Key saved".into()),
        });
        let control = if provider.problem.is_some() {
            badge("Problem", kit::destructive())
        } else if provider.is_default {
            badge("Default", kit::foreground())
        } else {
            rune::el()
        };
        account(state, &provider.id, &provider.label, detail, control)
    };
    kit::section("Accounts", None, kit::rows(std::iter::once(github).chain(overview.providers.iter().map(provider))))
}

fn account(state: &State, logo: &str, name: &str, detail: Option<String>, control: El) -> El {
    row().pl(12.0).items_center().child(kit::logo(state, logo, 28.0)).child(kit::setting(name, detail, control).grow(1.0).min_w(0.0))
}
