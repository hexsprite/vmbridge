//! What deserves attention: notifications for changes worth interrupting for, and the highlights at the top of the panel.

use std::collections::HashMap;

use crate::format::{money, percent};
use crate::model::{Budget, BudgetLevel, Notice, Overview, SessionState, Traffic, VmState};

/// A device whose last request failed this recently shows as failing, as in the dashboard.
const FAILING_MS: i64 = 10 * 60_000;

/// New things between two overviews, as notices. A VM's use its id as their tag, like VM Bridge's own, so clicking one
/// opens the VM and a newer one replaces it.
pub fn changes(before: &Overview, after: &Overview) -> Vec<Notice> {
    let mut notices = Vec::new();
    let old_sessions: HashMap<&str, SessionState> =
        before.vms.iter().flat_map(|vm| vm.all_sessions()).map(|session| (session.id, session.activity.state)).collect();
    for vm in &after.vms {
        let old = before.vm(&vm.id);
        for session in vm.all_sessions() {
            let state = session.activity.state;
            if old_sessions.get(session.id) == Some(&state) {
                continue;
            }
            let what = match state {
                SessionState::Approval => "needs approval",
                SessionState::Input => "needs your input",
                SessionState::Failed => "failed",
                _ => continue,
            };
            // Found already failed, as on a VM that just woke, it is not news.
            if state == SessionState::Failed && !old_sessions.contains_key(session.id) {
                continue;
            }
            let project = after.project(session.project_id).map_or(vm.name.as_str(), |project| project.title.as_str());
            notices.push(Notice { tag: vm.id.clone(), title: format!("{project} {what}"), body: session.title.to_owned() });
        }
        let failed = vm.state == VmState::Error && old.is_none_or(|old| old.state != VmState::Error);
        let problem = vm.problem.is_some() && old.is_none_or(|old| old.problem != vm.problem);
        if failed || problem {
            let reason = if failed { &vm.error } else { &vm.problem };
            notices.push(Notice {
                tag: vm.id.clone(),
                title: format!("{} has a problem", vm.name),
                body: reason.clone().unwrap_or_default(),
            });
        }
    }
    for provider in &after.providers {
        let old = before.providers.iter().find(|old| old.id == provider.id);
        if let Some(problem) = &provider.problem
            && old.is_none_or(|old| old.problem.as_ref() != Some(problem))
        {
            notices.push(Notice { tag: provider.id.clone(), title: format!("{} has a problem", provider.label), body: problem.clone() });
        }
    }
    if after.budget.level > before.budget.level
        && let Some(title) = budget_line(&after.budget)
    {
        notices.push(Notice { tag: "budget".into(), title, body: String::new() });
    }
    notices
}

fn budget_line(budget: &Budget) -> Option<String> {
    let monthly = budget.monthly_usd?;
    let limit = money(monthly, false);
    match budget.level {
        BudgetLevel::Ok => None,
        BudgetLevel::Warning => Some(format!("{} of this month's {limit} budget is used", percent(budget.spent.amount / monthly))),
        BudgetLevel::Over if budget.stop_at_limit => Some(format!("This month's {limit} budget is used up. New VMs and wakes are paused")),
        BudgetLevel::Over => Some(format!("This month's {limit} budget is used up")),
    }
}

/// Why a device's requests are failing, from its latest one in the log.
pub fn failing<'a>(device: &str, log: &'a [Traffic], now: i64) -> Option<&'a str> {
    let last = log.iter().rev().find(|event| event.kind == "http" && event.client_id.as_deref() == Some(device))?;
    let failed = last.status.as_deref() == Some("error") && now - last.at <= FAILING_MS;
    failed.then(|| last.reason.as_deref().unwrap_or(&last.operation))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Goes {
    Vm,
    Devices,
    Secrets,
    Settings,
}

/// A line at the top of the panel, for something that is still so.
#[derive(Debug, PartialEq, Eq)]
pub struct Highlight {
    pub text: String,
    pub bad: bool,
    pub goes: Goes,
    /// The VM it opens.
    pub vm: Option<String>,
}

pub fn highlights(overview: &Overview, log: &[Traffic], now: i64) -> Vec<Highlight> {
    let mut lines = Vec::new();
    let line = |text: String, bad: bool, goes: Goes| Highlight { text, bad, goes, vm: None };
    for vm in &overview.vms {
        let waiting = vm.all_sessions().filter(|session| session.activity.state.needs_you());
        for session in waiting {
            // First, so a long title cannot cut it off.
            let needs = if session.activity.state == SessionState::Approval { "Needs approval" } else { "Needs your input" };
            lines.push(Highlight { vm: Some(vm.id.clone()), ..line(format!("{needs}: {}", session.title), false, Goes::Vm) });
        }
        if let Some(problem) = vm.error.as_ref().filter(|_| vm.state == VmState::Error).or(vm.problem.as_ref()) {
            lines.push(Highlight { vm: Some(vm.id.clone()), ..line(format!("{}: {problem}", vm.name), true, Goes::Vm) });
        }
    }
    if let Some(text) = budget_line(&overview.budget) {
        lines.push(line(text, overview.budget.level == BudgetLevel::Over, Goes::Settings));
    }
    for provider in &overview.providers {
        if let Some(problem) = &provider.problem {
            lines.push(line(format!("{}: {problem}", provider.label), true, Goes::Secrets));
        }
    }
    for profile in overview.agents.iter().filter(|profile| profile.in_use && profile.error.is_some()) {
        lines.push(line(format!("{} needs a new sign-in", profile.name), true, Goes::Secrets));
    }
    for device in &overview.clients {
        if let Some(reason) = failing(&device.id, log, now) {
            lines.push(line(format!("{}'s requests are failing: {reason}", device.name), false, Goes::Devices));
        }
    }
    lines
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn overview(value: serde_json::Value) -> Overview {
        serde_json::from_value(value).unwrap()
    }

    fn session(state: &str) -> Overview {
        overview(json!({
            "projects": [{ "id": "p1", "title": "atlas" }],
            "vms": [{ "id": "vm1", "name": "fern", "state": "busy", "sessions": [
                { "threadId": "t1", "title": "Fix the login page", "projectId": "p1", "activity": { "state": state, "since": 1 } }
            ] }]
        }))
    }

    fn titles(before: &Overview, after: &Overview) -> Vec<String> {
        changes(before, after).into_iter().map(|notice| notice.title).collect()
    }

    #[test]
    fn a_session_that_stops_for_you_is_news_once() {
        assert_eq!(titles(&session("working"), &session("approval")), ["atlas needs approval"]);
        assert_eq!(titles(&session("approval"), &session("approval")), [""; 0]);
        assert_eq!(titles(&session("approval"), &session("input")), ["atlas needs your input"]);
        assert_eq!(titles(&session("working"), &session("done")), [""; 0]);
        assert_eq!(changes(&session("working"), &session("approval"))[0].tag, "vm1");
    }

    #[test]
    fn a_failure_is_news_only_when_it_happens() {
        assert_eq!(titles(&session("working"), &session("failed")), ["atlas failed"]);
        assert_eq!(titles(&Overview::default(), &session("failed")), [""; 0]);
    }

    #[test]
    fn a_vm_problem_and_a_budget_level_are_news_when_they_start() {
        let vm = |state: &str, error: Option<&str>| {
            overview(json!({ "vms": [{ "id": "vm1", "name": "fern", "state": state, "error": error }] }))
        };
        assert_eq!(titles(&vm("starting", None), &vm("error", Some("No room"))), ["fern has a problem"]);
        assert_eq!(titles(&vm("error", Some("No room")), &vm("error", Some("Still no room"))), [""; 0]);
        let budget = |amount: f64, level: &str| {
            overview(json!({ "budget": { "monthlyUsd": 50, "stopAtLimit": true, "spent": { "amount": amount }, "level": level } }))
        };
        assert_eq!(titles(&budget(30.0, "ok"), &budget(41.0, "warning")), ["82% of this month's $50.00 budget is used"]);
        assert_eq!(
            titles(&budget(41.0, "warning"), &budget(51.0, "over")),
            ["This month's $50.00 budget is used up. New VMs and wakes are paused"]
        );
        assert_eq!(titles(&budget(51.0, "over"), &budget(0.0, "ok")), [""; 0]);
    }

    #[test]
    fn a_device_is_failing_until_a_later_request_works() {
        let event = |at: i64, status: &str| Traffic {
            at,
            kind: "http".into(),
            client_id: Some("c1".into()),
            status: Some(status.into()),
            reason: Some("expired".into()),
            ..Default::default()
        };
        assert_eq!(failing("c1", &[event(1_000, "error")], 2_000), Some("expired"));
        assert_eq!(failing("c1", &[event(1_000, "error"), event(1_500, "ok")], 2_000), None);
        assert_eq!(failing("c1", &[event(1_000, "error")], 1_000 + FAILING_MS + 1), None);
        assert_eq!(failing("c2", &[event(1_000, "error")], 2_000), None);
    }
}
