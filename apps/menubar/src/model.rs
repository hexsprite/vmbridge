//! The parts of VM Bridge's admin API the app reads, as `packages/contracts` describes them. Every field has a
//! default, so the app keeps working with a VM Bridge a little older or newer than itself.

use serde::Deserialize;

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Overview {
    pub bridge: Bridge,
    pub providers: Vec<Provider>,
    pub default_provider: Option<String>,
    pub github: Option<GitHub>,
    pub agents: Vec<AgentProfile>,
    pub env: Vec<String>,
    pub settings: Settings,
    pub clients: Vec<Device>,
    pub vms: Vec<Vm>,
    pub projects: Vec<Project>,
    pub budget: Budget,
}

impl Overview {
    pub fn vm(&self, id: &str) -> Option<&Vm> {
        self.vms.iter().find(|vm| vm.id == id)
    }

    pub fn project(&self, id: Option<&str>) -> Option<&Project> {
        self.projects.iter().find(|project| Some(project.id.as_str()) == id)
    }
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Bridge {
    pub version: String,
    pub update: Option<Update>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Update {
    pub version: String,
    /// "dashboard" when VM Bridge can install it itself.
    pub how: String,
    pub installing: bool,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Provider {
    pub id: String,
    pub label: String,
    pub secrets_set: Vec<String>,
    pub is_default: bool,
    pub setup: ProviderSetup,
    pub problem: Option<String>,
    pub sign_in: Option<ProviderSignIn>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct ProviderSetup {
    pub state: String,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct ProviderSignIn {
    pub connected: bool,
    pub account: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct GitHub {
    pub login: String,
    pub name: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AgentProfile {
    pub id: String,
    pub agent: String,
    pub name: String,
    pub detail: Option<String>,
    pub in_use: bool,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub machine_name: String,
    pub idle_minutes: u32,
}

/// A device paired with VM Bridge.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Device {
    pub id: String,
    pub name: String,
    pub created_at: i64,
    pub last_connected_at: Option<i64>,
    pub connected: bool,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum VmState {
    Provisioning,
    Starting,
    Ready,
    Busy,
    Sleeping,
    Error,
    Gone,
    #[default]
    #[serde(other)]
    Unknown,
}

impl VmState {
    pub fn awake(self) -> bool {
        matches!(self, Self::Ready | Self::Busy)
    }

    pub fn settling(self) -> bool {
        matches!(self, Self::Provisioning | Self::Starting)
    }
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Vm {
    pub id: String,
    pub name: String,
    pub provider: String,
    pub provider_label: String,
    pub size_label: String,
    /// A machine the user already has (AWS), which is released rather than deleted.
    pub existing_machine: bool,
    pub state: VmState,
    pub error: Option<String>,
    pub created_at: i64,
    pub last_activity_at: Option<i64>,
    pub sleeps_at: Option<i64>,
    pub projects: Vec<String>,
    pub sessions: Vec<T3Session>,
    pub open_code_sessions: Vec<OpenCodeSession>,
    pub t3_version: Option<String>,
    pub stats: Option<Stats>,
    pub problem: Option<String>,
    pub watch_link: Option<WatchLink>,
    pub spot_risk: Option<SpotRisk>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct WatchLink {
    pub url: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct SpotRisk {
    pub level: String,
    pub reasons: Vec<String>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SessionState {
    Working,
    Starting,
    Approval,
    Input,
    Waiting,
    Failed,
    Done,
    #[default]
    #[serde(other)]
    Idle,
}

impl SessionState {
    pub fn needs_you(self) -> bool {
        matches!(self, Self::Approval | Self::Input)
    }

    /// Timed while it lasts, such as "Working 3m".
    pub fn ongoing(self) -> bool {
        matches!(self, Self::Working | Self::Starting | Self::Waiting)
    }
}

#[derive(Clone, Copy, Debug, Default, Deserialize)]
#[serde(default)]
pub struct Activity {
    pub state: SessionState,
    pub since: Option<i64>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct T3Session {
    pub thread_id: String,
    pub title: String,
    pub project_id: Option<String>,
    pub model: Option<String>,
    pub agent: Option<SessionAgent>,
    pub activity: Activity,
    pub pull_request: Option<PullRequest>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct SessionAgent {
    pub kind: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct OpenCodeSession {
    pub id: String,
    pub title: String,
    pub project_id: Option<String>,
    pub model: Option<String>,
    pub activity: Activity,
    pub pull_request: Option<PullRequest>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct PullRequest {
    pub number: u64,
    pub url: String,
    pub state: String,
}

/// A T3 thread or an OpenCode session, whichever a VM runs, as the lists show them.
pub struct Session<'a> {
    pub id: &'a str,
    pub vm: &'a Vm,
    pub title: &'a str,
    pub project_id: Option<&'a str>,
    pub model: Option<&'a str>,
    /// "claude", "codex" or "opencode", when it has a logo.
    pub agent: Option<&'a str>,
    pub activity: Activity,
    pub pull_request: Option<&'a PullRequest>,
}

impl Vm {
    pub fn all_sessions(&self) -> impl Iterator<Item = Session<'_>> {
        let t3 = self.sessions.iter().map(|session| Session {
            id: &session.thread_id,
            vm: self,
            title: &session.title,
            project_id: session.project_id.as_deref(),
            model: session.model.as_deref(),
            agent: session.agent.as_ref().and_then(|agent| agent.kind.as_deref()),
            activity: session.activity,
            pull_request: session.pull_request.as_ref(),
        });
        let opencode = self.open_code_sessions.iter().map(|session| Session {
            id: &session.id,
            vm: self,
            title: &session.title,
            project_id: session.project_id.as_deref(),
            model: session.model.as_deref(),
            agent: Some("opencode"),
            activity: session.activity,
            pull_request: session.pull_request.as_ref(),
        });
        t3.chain(opencode)
    }
}

/// Bytes used, of a total.
#[derive(Clone, Copy, Debug, Default, Deserialize)]
#[serde(default)]
pub struct Used {
    pub used: f64,
    pub total: f64,
}

impl Used {
    pub fn share(self) -> f32 {
        if self.total > 0.0 { (self.used / self.total) as f32 } else { 0.0 }
    }
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Stats {
    pub memory: Option<Used>,
    pub cpu: Option<Cpu>,
    pub disk: Option<Used>,
    pub high_memory: bool,
}

#[derive(Clone, Copy, Debug, Default, Deserialize)]
#[serde(default)]
pub struct Cpu {
    /// Share of all cores, 0 to 1.
    pub usage: f32,
    /// Not always whole: a container's limit may be 1.5.
    pub cores: f32,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct Project {
    pub id: String,
    pub title: String,
    pub icon: ProjectIcon,
    pub url: String,
    pub branch: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum ProjectIcon {
    Image {
        url: String,
    },
    Monogram {
        text: String,
        color: String,
    },
    Emoji {
        emoji: String,
    },
    #[default]
    #[serde(other)]
    None,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Budget {
    pub monthly_usd: Option<f64>,
    pub stop_at_limit: bool,
    pub spent: Estimate,
    pub level: BudgetLevel,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, PartialOrd, Ord, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BudgetLevel {
    #[default]
    Ok,
    Warning,
    Over,
}

#[derive(Clone, Copy, Debug, Default, Deserialize)]
#[serde(default)]
pub struct Estimate {
    pub amount: f64,
    /// Part of the time has no known price.
    pub partial: bool,
}

/// One line of VM Bridge's log.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Traffic {
    pub id: u64,
    pub at: i64,
    pub kind: String,
    pub operation: String,
    pub client_id: Option<String>,
    pub vm_id: Option<String>,
    pub status: Option<String>,
    pub reason: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct Notice {
    /// Notices with the same tag replace each other. A VM's use its id.
    pub tag: String,
    pub title: String,
    pub body: String,
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum Live {
    Overview {
        overview: Box<Overview>,
    },
    Traffic {
        event: Traffic,
    },
    Notice(Notice),
    #[serde(other)]
    Unknown,
}

/// `GET /auth`, which needs no session.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Auth {
    pub authenticated: bool,
    pub has_password: bool,
}

/// A new pairing link, at every address VM Bridge can be reached on.
#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct Pairing {
    pub urls: Vec<PairingUrl>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(default)]
pub struct PairingUrl {
    pub kind: String,
    pub label: String,
    pub url: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_what_vm_bridge_sends_and_what_it_does_not_know() {
        let sample: serde_json::Value = serde_json::from_str(include_str!("../tests/sample.json")).unwrap();
        let overview: Overview = serde_json::from_value(sample["overview"].clone()).unwrap();
        assert_eq!(overview.vms.iter().map(|vm| vm.all_sessions().count()).collect::<Vec<_>>(), [2, 1, 1, 0]);
        // A container's CPU limit need not be whole.
        assert_eq!(overview.vm("vm2").unwrap().stats.as_ref().unwrap().cpu.unwrap().cores, 1.5);
        let newer: Vm = serde_json::from_str(r#"{ "id": "vm9", "state": "hibernating", "brandNew": { "field": 1 } }"#).unwrap();
        assert_eq!(newer.state, VmState::Unknown);
    }
}
