//! What shows before there is anything to show: connecting, the password, or the address of a deployment.

use rune::{Color, El, Tx, col, el, row, spacer};

use super::kit::{self, BODY, Look, SMALL, TITLE, button, field, glyph, say};
use super::{icons, moves, open_dashboard};
use crate::client::unencrypted;
use crate::state::{State, Status};

pub fn view(state: &State) -> El {
    let content = if state.adding {
        address(state, "Connect a deployment", "Its dashboard's address, on Cloudflare, Railway or another machine.")
    } else {
        match &state.server().status {
            Status::SignedOut(reason) => password(state, reason.as_deref()),
            Status::Connecting | Status::Online => screen("Connecting", None),
            Status::NotSetUp => {
                let open = button("set-up", "Open dashboard", None, Look::Primary, true, open_dashboard);
                screen("Finish setting up VM Bridge", Some("Run vmbridge in a terminal and open the setup link it prints.")).child(open)
            }
            Status::Offline(_) if state.server().local() => {
                address(state, "VM Bridge isn't running on this Mac", "Start it with vmbridge, or connect to a deployment.")
            }
            Status::Offline(reason) => screen(&format!("Can't reach {}", state.server().name()), Some(reason)).child(
                row()
                    .gap(8.0)
                    .justify_center()
                    .child(button("remove", "Remove", None, Look::Outline, true, |state: &mut State| state.remove_server()))
                    .child(button("retry", "Try again", None, Look::Primary, true, |state: &mut State| state.retry())),
            ),
        }
    };
    col().grow(1.0).px(40.0).child(spacer()).child(content).child(spacer()).child(quit())
}

fn screen(title: &str, words: Option<&str>) -> El {
    let mark =
        el().size(48.0, 48.0).center().radius(13.5).fill(Color::WHITE).child(glyph(&icons::BRIDGE, 48.0, Color::BLACK)).matched("bridge");
    let words = words.map(|words| say(words, BODY, kit::muted_text()).wrap().align(rune::Align::Center));
    let head = col().gap(6.0).items_center().child(say(title, TITLE, kit::foreground()).wrap().align(rune::Align::Center)).children(words);
    col().gap(20.0).child(row().justify_center().child(mark)).child(head)
}

fn password(state: &State, reason: Option<&str>) -> El {
    let server = state.server();
    let typed = !state.fields.password.text.is_empty();
    let input = field(
        "password",
        "Password",
        &state.fields.password,
        "Dashboard password",
        reason.is_some(),
        |state| &mut state.fields.password,
        |state, _| state.sign_in(),
    );
    let label = if state.signing_in { "Signing in" } else { "Sign in" };
    let mut form = col()
        .gap(10.0)
        .child(input)
        .children(reason.map(|reason| moves::joins(say(reason, SMALL, kit::destructive()).wrap().key("reason"))))
        .child(button("sign-in", label, None, Look::Primary, typed && !state.signing_in, |state: &mut State| state.sign_in()).h(34.0));
    if unencrypted(&server.origin) {
        form = form.child(say("This connection is not encrypted.", SMALL, kit::warning()).align(rune::Align::Center));
    }
    if !server.local() {
        form = form.child(button("remove", "Remove", None, Look::Ghost, true, |state: &mut State| state.remove_server()));
    }
    screen(server.name(), Some("Your password is asked for once and kept in the Keychain.")).child(form)
}

fn address(state: &State, title: &str, words: &str) -> El {
    let error = state.address_error.as_deref();
    let input = field(
        "address",
        "Address",
        &state.fields.address,
        "vmbridge.example.workers.dev",
        error.is_some(),
        |state| &mut state.fields.address,
        |state, _| state.add_server(),
    );
    let typed = !state.fields.address.text.trim().is_empty();
    let mut form = col()
        .gap(10.0)
        .child(input)
        .children(error.map(|error| moves::joins(say(error, SMALL, kit::destructive()).wrap().key("reason"))))
        .child(button("connect", "Connect", None, Look::Primary, typed, |state: &mut State| state.add_server()).h(34.0));
    if state.adding {
        form = form.child(button("adding-cancel", "Cancel", None, Look::Ghost, true, |state: &mut State| state.adding = false));
    }
    screen(title, Some(words)).child(form)
}

fn quit() -> El {
    row().pb(14.0).justify_center().child(button("quit", "Quit", None, Look::Ghost, true, |_: &mut State, tx: &mut Tx| tx.quit()))
}
