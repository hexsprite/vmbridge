//! Sample states, for looking at each page without a VM Bridge: `cargo run -- --snap vms.png --scene vms`.

use serde_json::Value;

use crate::format::now_ms;
use crate::model::Notice;
use crate::state::{Confirm, Menu, Server, State, Status, Tab};

type Scene = (&'static str, fn(&mut State));

pub const ALL: &[Scene] = &[
    ("vms", live),
    ("vm", |state| {
        live(state);
        state.vm = Some("vm1".into());
    }),
    ("waking", |state| {
        live(state);
        state.servers[0].wake("vm2");
    }),
    ("vm-asleep", |state| {
        live(state);
        state.vm = Some("vm3".into());
    }),
    ("vm-delete", |state| {
        live(state);
        state.vm = Some("vm1".into());
        let call = crate::state::Call::delete("/vms/vm1");
        let text = "It holds vmbridge, atlas. Its disk and any work that is not pushed are lost.".into();
        state.confirm = Some(Confirm { title: "Delete quiet-fern?".into(), text, action: "Delete", call });
    }),
    ("servers", |state| {
        live(state);
        state.servers.push(Server::new("https://vmbridge.vaibhav.workers.dev".into()));
        state.menu = Some(Menu::Servers);
    }),
    ("sessions", |state| {
        live(state);
        state.tab = Tab::Sessions;
    }),
    ("secrets", |state| {
        live(state);
        state.tab = Tab::Secrets;
    }),
    ("secrets-add", |state| {
        live(state);
        state.tab = Tab::Secrets;
        state.open_env_form(None);
    }),
    ("devices", |state| {
        live(state);
        state.tab = Tab::Devices;
    }),
    ("settings", |state| {
        live(state);
        state.tab = Tab::Settings;
        state.say("Budget saved", false);
    }),
    ("sign-in", |state| state.servers[0].status = Status::SignedOut(None)),
    ("sign-in-wrong", |state| state.servers[0].status = Status::SignedOut(Some("That password is not right.".into()))),
    ("not-running", |state| state.servers[0].status = Status::Offline("Nothing is running there.".into())),
    ("adding", |state| {
        live(state);
        state.start_adding();
    }),
    ("long", |state| {
        live(state);
        let overview = state.servers[0].overview.as_mut().expect("just set");
        let long = "a-very-long-name-that-goes-on-well-past-the-edge-of-the-panel-it-is-shown-in";
        let vm = &mut overview.vms[0];
        vm.name = long.into();
        vm.state = crate::model::VmState::Error;
        vm.error =
            Some(format!("AWS has no capacity for this instance right now. VM Bridge keeps trying and tells you when it is up. {long}"));
        vm.sessions[1].title = format!("Fix {long}");
        overview.projects.iter_mut().for_each(|project| project.title = long.into());
        state.servers.push(Server::new(format!("https://{long}.workers.dev")));
        state.current = 1;
        state.servers.swap(0, 1);
    }),
    ("empty", |state| {
        state.servers[0].status = Status::Online;
        state.servers[0].overview = Some(Default::default());
    }),
];

fn live(state: &mut State) {
    let mut sample: Value = serde_json::from_str(include_str!("../tests/sample.json")).expect("the sample is JSON");
    from_now(&mut sample, now_ms());
    let server = &mut state.servers[0];
    server.status = Status::Online;
    server.overview = Some(serde_json::from_value(sample["overview"].take()).expect("the sample is an overview"));
    server.log = serde_json::from_value(sample["traffic"].take()).expect("the sample has a log");
    let notice = Notice {
        tag: "vm4".into(),
        title: "AWS is taking longer to start build-box".into(),
        body: "AWS has no room for it right now. VM Bridge keeps trying.".into(),
    };
    server.notices.push((now_ms(), notice));
}

/// The sample's times are in milliseconds from now.
fn from_now(value: &mut Value, now: i64) {
    match value {
        Value::Object(fields) => {
            for (name, value) in fields {
                match value.as_i64() {
                    Some(offset) if name.ends_with("At") || name == "at" || name == "since" => *value = (now + offset).into(),
                    _ => from_now(value, now),
                }
            }
        }
        Value::Array(values) => values.iter_mut().for_each(|value| from_now(value, now)),
        _ => {}
    }
}
