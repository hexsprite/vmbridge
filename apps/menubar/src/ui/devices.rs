use rune::{El, Tx, col, el, row};

use super::icons;
use super::kit::{self, BODY, Look, MONO, SMALL, STRONG, button, field, glyph, icon_button, say};
use super::moves;
use crate::alerts::failing;
use crate::format::{ago, clock};
use crate::model::{Device, Overview, PairingUrl};
use crate::state::{Call, Confirm, State};

pub fn view(state: &State, overview: &Overview, now: i64) -> El {
    let devices = &overview.clients;
    let list = if devices.is_empty() {
        kit::empty("No devices yet")
    } else {
        kit::rows(devices.iter().map(|device| line(device, failing(&device.id, &state.server().log, now), now)))
    };
    let trailing = (!devices.is_empty()).then(|| say(devices.len().to_string(), SMALL, kit::muted_text()));
    col().gap(20.0).child(kit::section("Paired devices", trailing, list)).child(pair(state))
}

fn line(device: &Device, failing: Option<&str>, now: i64) -> El {
    let paired = ago(device.created_at, now);
    let seen = match (device.connected, device.last_connected_at) {
        (true, _) => format!("Paired {paired}"),
        (false, Some(at)) => format!("Not connected since {}, paired {paired}", clock(at, now)),
        (false, None) => format!("Never connected, paired {paired}"),
    };
    let name = row().gap(8.0).items_center().child(say(&*device.name, STRONG, kit::foreground()).shrink().truncate()).children(
        device.connected.then(|| kit::pill().child(kit::dot(kit::success())).child(say("Connected", kit::SMALL_STRONG, kit::foreground()))),
    );
    let confirm = Confirm {
        title: format!("Remove {}?", device.name),
        text: "It will need a new link to connect again.".into(),
        action: "Remove",
        call: Call::delete(format!("/clients/{}", device.id)),
    };
    let words = col()
        .grow(1.0)
        .min_w(0.0)
        .gap(1.0)
        .child(name)
        .child(say(seen, SMALL, kit::muted_text()).truncate())
        .children(failing.map(|reason| say(format!("Its requests are failing: {reason}"), SMALL, kit::destructive()).max_lines(2)));
    moves::joins(row())
        .key(format!("device-{}", device.id))
        .pl(12.0)
        .pr(8.0)
        .py(9.0)
        .gap(10.0)
        .items_center()
        .child(el().size(32.0, 32.0).center().radius(8.0).fill(kit::muted()).child(glyph(&icons::LAPTOP, 17.0, kit::muted_text())))
        .child(words)
        .child(icon_button(format!("device-remove-{}", device.id), &icons::TRASH, "Remove", move |state: &mut State| {
            state.confirm = Some(confirm.clone())
        }))
}

fn pair(state: &State) -> El {
    let content =
        match &state.pairing {
            Some(link) => paired(link),
            None => {
                let named = !state.fields.device.text.trim().is_empty();
                let name = field(
                    "device-name",
                    "Device name",
                    &state.fields.device,
                    "Work laptop",
                    false,
                    |state| &mut state.fields.device,
                    |state, _| state.pair(),
                );
                row().gap(8.0).items_center().child(name.grow(1.0).min_w(0.0)).child(
                    button("pair", "Create link", None, Look::Primary, named && !state.busy(), |state: &mut State| state.pair()).h(34.0),
                )
            }
        };
    kit::section("Pair a device", None, content)
}

fn paired(link: &PairingUrl) -> El {
    let url = link.url.clone();
    let copy = button("pairing-copy", "Copy link", Some(&icons::COPY), Look::Primary, true, move |state: &mut State, tx: &mut Tx| {
        tx.copy(url.clone());
        state.say("Link copied", false);
    });
    let address = link.url.split('#').next().unwrap_or_default().to_owned();
    moves::joins(col())
        .key("pairing")
        .padding(12.0)
        .gap(10.0)
        .radius(10.0)
        .fill(kit::card())
        .border(1.0, kit::line())
        .child(say("Paste it into T3 Code as a remote environment. It works once, for 15 minutes.", BODY, kit::muted_text()).wrap())
        .child(say(format!("{}  {address}", link.label), MONO, kit::foreground()).truncate())
        .child(
            row()
                .gap(8.0)
                .justify_end()
                .child(button("pairing-done", "Done", None, Look::Ghost, true, |state: &mut State| state.pairing = None))
                .child(copy),
        )
}
