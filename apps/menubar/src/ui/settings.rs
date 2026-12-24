use rune::{Cursor, El, Tx, col, el, row, spacer};
use rune_notify::Permission;
use serde_json::json;

use super::icons;
use super::kit::{self, BODY, Look, NUMBERS, SMALL, button, field, glyph, icon_button, say, setting, switch};
use super::moves;
use crate::format::{money, percent};
use crate::model::{Budget, BudgetLevel, Overview};
use crate::state::{Call, Menu, State};

pub fn make_default(provider: &str) -> Call {
    Call::post(format!("/providers/{provider}/default"), json!({}))
}

pub fn view(state: &State, overview: &Overview) -> El {
    col()
        .gap(20.0)
        .child(kit::section("VMs", None, vms(state, overview)))
        .child(kit::section("Budget", None, budget(state, &overview.budget)))
        .child(kit::section("This app", None, app(state)))
        .child(kit::section("VM Bridge", None, bridge(state, overview)))
}

fn vms(state: &State, overview: &Overview) -> El {
    let idle = overview.settings.idle_minutes;
    let step = move |key: &'static str, image, label, to: u32| {
        icon_button(key, image, label, move |state: &mut State| state.call(Call::put("/settings", json!({ "idleMinutes": to }))))
    };
    // Whole fives, as few people want 14 minutes, within the 1 to 240 VM Bridge takes.
    let (less, more) = (if idle <= 5 { 1 } else { (idle - 1) / 5 * 5 }, (idle / 5 * 5 + 5).min(240));
    let minutes = row()
        .items_center()
        .child(step("idle-less", &icons::MINUS, "Sleep sooner", less))
        .child(row().w(52.0).center().child(moves::rolling("idle", &format!("{idle} min"), NUMBERS, kit::foreground())))
        .child(step("idle-more", &icons::ADD, "Sleep later", more));
    let mut lines = vec![setting("Sleep after idle", None, minutes)];
    if let Some(provider) = overview.providers.iter().find(|provider| provider.is_default) {
        let picker = row()
            .key("default-provider")
            .role("button")
            .label("New VMs go to")
            .h(30.0)
            .px(8.0)
            .gap(6.0)
            .items_center()
            .radius(8.0)
            .fill(kit::input_line().alpha(0.3))
            .border(1.0, kit::input_line())
            .focusable(true)
            .cursor(Cursor::Pointer)
            .hover_fill(kit::input_line().alpha(0.5))
            .on_press(|state: &mut State| state.menu = Some(Menu::DefaultProvider))
            .child(kit::logo(state, &provider.id, 16.0))
            .child(say(&*provider.label, BODY, kit::foreground()))
            .child(glyph(&icons::DOWN, 13.0, kit::muted_text()));
        lines.push(setting("New VMs go to", None, picker));
    }
    kit::rows(lines)
}

fn budget(state: &State, budget: &Budget) -> El {
    let spent = money(budget.spent.amount, budget.spent.partial);
    let share = budget.monthly_usd.map(|monthly| budget.spent.amount / monthly);
    let color = match budget.level {
        BudgetLevel::Ok => kit::primary(),
        BudgetLevel::Warning => kit::warning(),
        BudgetLevel::Over => kit::destructive(),
    };
    let amount = match budget.monthly_usd {
        Some(monthly) => format!("{spent} of {}", money(monthly, false)),
        None => spent,
    };
    let label = row()
        .child(say("Spent this month (estimate)", SMALL, kit::muted_text()))
        .child(spacer())
        .children(share.map(|share| say(percent(share), NUMBERS, kit::muted_text())));
    let head =
        col().gap(4.0).child(label).child(moves::rolling("budget-spent", &amount, kit::TITLE.features("'tnum' 1"), kit::foreground()));
    let bar = share.map(|share| {
        el().h(4.0)
            .w_full()
            .radius(2.0)
            .fill(kit::accent())
            .child(moves::fill(el().h(4.0).w_frac((share as f32).clamp(0.0, 1.0)).radius(2.0).fill(color)))
    });
    let hint = if budget.monthly_usd.is_some() { "New monthly budget, empty for none" } else { "Monthly budget in dollars" };
    let form = row()
        .gap(8.0)
        .items_center()
        .child(
            field(
                "budget",
                "Monthly budget",
                &state.fields.budget,
                hint,
                false,
                |state| &mut state.fields.budget,
                |state, _| state.save_budget(),
            )
            .grow(1.0)
            .min_w(0.0),
        )
        .child(button("budget-save", "Save", None, Look::Outline, !state.busy(), |state: &mut State| state.save_budget()).h(34.0));
    let top = col().padding(12.0).gap(10.0).child(head).children(bar).child(form);
    let stop = budget.stop_at_limit;
    let mut lines = vec![top];
    if budget.monthly_usd.is_some() {
        let pause = switch("budget-stop", "Pause at the budget", stop, move |state, _| {
            state.call(Call::put("/budget", json!({ "stopAtLimit": !stop })))
        });
        lines.push(setting("Pause new VMs and wakes at the budget", None, pause));
    }
    kit::rows(lines)
}

fn app(state: &State) -> El {
    let on = state.saved.notifications();
    let blocked = (on && state.permission == Permission::Denied).then(|| "Blocked in System Settings".into());
    kit::rows([
        setting("Notifications", blocked, switch("notifications", "Notifications", on, move |state, _| state.set_notifications(!on))),
        setting(
            "Open at login",
            None,
            switch("login-item", "Open at login", state.opens_at_login, |state, _| state.set_opens_at_login(!state.opens_at_login)),
        ),
    ])
}

fn bridge(state: &State, overview: &Overview) -> El {
    let server = state.server();
    let version = say(format!("v{}", overview.bridge.version), kit::MONO, kit::muted_text());
    let mut lines = vec![setting(server.name(), Some(server.origin.clone()), version)];
    if let Some(update) = &overview.bridge.update {
        let title = if update.installing {
            format!("Updating to {}...", update.version)
        } else {
            format!("VM Bridge {} is available", update.version)
        };
        let control = match update.how.as_str() {
            _ if update.installing => el(),
            "dashboard" => {
                let label = if update.error.is_some() { "Try again" } else { "Update" };
                button("update", label, None, Look::Primary, !state.busy(), |state: &mut State| {
                    state.call(Call::post("/update", json!({})))
                })
            }
            "command" => icon_button("update-copy", &icons::COPY, "Copy command", |state: &mut State, tx: &mut Tx| {
                tx.copy("vmbridge update");
                state.say("Command copied", false);
            }),
            _ => button("update-how", "How to update", None, Look::Outline, true, super::open_dashboard),
        };
        let command = || say("vmbridge update", kit::MONO, kit::muted_text());
        let detail = match &update.error {
            Some(error) if !update.installing => Some(say(&**error, SMALL, kit::destructive()).max_lines(2)),
            _ => (update.how == "command").then(command),
        };
        lines.push(kit::entry(title, detail, control));
    }
    let buttons = row()
        .padding(12.0)
        .gap(8.0)
        .child(button("sign-out", "Sign out", Some(&icons::LOGOUT), Look::Outline, true, |state: &mut State| state.sign_out()).grow(1.0))
        .child(button("quit", "Quit", Some(&icons::POWER), Look::Outline, true, |_: &mut State, tx: &mut Tx| tx.quit()).grow(1.0));
    lines.push(buttons);
    kit::rows(lines)
}
