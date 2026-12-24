//! How the panel moves. Everything plays once, for a reason, and an open panel where nothing happens draws no frames.
//! Rune turns all of it into short fades while the Mac reduces motion.

use rune::tok::{TextStyle, motion};
use rune::{Anim, AnimExt, Color, Curve, Easing, Edge, El, LoopSpec, Spring, SpringPair, Transition, Vec2, el, row};

use super::kit::{self, say};

/// Where the page being shown came from.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub enum Came {
    /// A tab to the left (-1) or right (1) of the one before.
    Tab(f32),
    /// Into a VM, from its card.
    Into,
    #[default]
    Back,
}

/// A page, from the side it was reached on. The one it replaces is gone almost at once, so their words never mix.
pub fn page(page: El, came: Came) -> El {
    let from = match came {
        Came::Tab(side) => side * 22.0,
        Came::Into => 28.0,
        Came::Back => -28.0,
    };
    let enter = Transition::offset(from, 0.0).combined(Transition::opacity());
    page.transition(Transition::asymmetric(enter, Transition::opacity()))
        .transition_motion(motion::REFLOW, Curve::tween(0.06, Easing::EASE_OUT))
        .transition_opacity_motion(Curve::tween(0.22, Easing::EASE_OUT).delay(0.04), Curve::tween(0.06, Easing::EASE_OUT))
}

/// Something beside a flight, such as a VM's state below its name: it waits for the flight to land.
pub fn after(part: El) -> El {
    part.transition(Transition::opacity()).enter_delay(0.3)
}

/// Words that end at the right edge: when they get longer they start further left at once, or they would stick out over the
/// edge while they slide there.
pub fn ends(words: El) -> El {
    words.frame_motion(Anim::INSTANT)
}

/// One of a page's rows: each a moment after the one above, when its tab is opened. Coming back from a VM they are just
/// there, as the VM's card has to be in place for its logo to land on.
pub fn arrive(row: El, index: usize, came: Came) -> El {
    const SEEN: usize = 9;
    if !matches!(came, Came::Tab(_)) || index >= SEEN {
        return row;
    }
    let enter = Transition::offset(0.0, 12.0).combined(Transition::opacity());
    row.transition(Transition::asymmetric(enter, leave()).springs(motion::pair::REFLOW)).enter_delay(index as f32 * 0.035)
}

/// Something that joins or leaves a column: it slides in, and the rest close the gap as it goes.
pub fn joins(part: El) -> El {
    let enter = Transition::offset(0.0, -8.0).combined(Transition::opacity());
    part.transition(Transition::asymmetric(enter, leave()).hold_layout().springs(motion::pair::REFLOW))
}

fn leave() -> Transition {
    Transition::scale(0.95)
}

/// A menu, growing out of the button that opened it. `across` is where along its top edge that is, 0 to 1.
pub fn menu(card: El, across: f32) -> El {
    card.transition(Transition::scale_anchor(0.92, Vec2::new(across, 0.0)).springs(motion::pair::MORPH))
}

/// A question or a message, landing in front of the page.
pub fn lands(card: El, from: f32) -> El {
    let enter = Transition::scale(0.92).combined(Transition::offset(0.0, from));
    card.transition(Transition::asymmetric(enter, Transition::scale(0.96)).springs(SpringPair::new(motion::POP, motion::SNAP_EXIT)))
}

/// Words that turn into others in place, such as "Asleep" into "Starting": the old ones roll out as the new ones roll in.
pub fn swap(key: &str, words: &str, style: TextStyle, color: Color) -> El {
    let words =
        say(words, style, color).key(format!("{key}-{words}")).transition(Transition::roll(Edge::Bottom).springs(motion::pair::SETTLE));
    row().key(key.to_owned()).mount_whole().clip_y().child(words)
}

/// A number whose digits roll to their new values like a meter. The rest of it stays put.
pub fn rolling(key: &str, words: &str, style: TextStyle, color: Color) -> El {
    let length = words.chars().count();
    let first = words.chars().position(|letter| letter.is_ascii_digit()).unwrap_or(length);
    let parts = words.chars().enumerate().map(|(index, letter)| {
        // Counted from the end, so the cents stay the cents when the number gets longer. What comes before it stays too.
        let place = if index < first { format!("start-{index}") } else { (length - index).to_string() };
        let glyph = say(letter.to_string(), style, color);
        if !letter.is_ascii_digit() {
            return glyph.key(format!("{key}-{place}"));
        }
        let roll = Transition::roll(Edge::Bottom).springs(SpringPair::new(motion::REFLOW, motion::REFLOW_EXIT));
        row().key(format!("{key}-{place}")).clip_y().child(glyph.key(format!("{key}-{place}-{letter}")).transition(roll))
    });
    // Only changes roll. With their page, the digits are just there.
    row().key(key.to_owned()).mount_whole().role("text").label(words).children(parts)
}

/// A bar's fill, which grows in from the left and springs to each new value.
pub fn fill(bar: El) -> El {
    const GROW: Spring = Spring::new(0.6, 0.0);
    bar.motion(GROW).transition(Transition::reveal(Edge::Leading).springs(SpringPair::new(GROW, GROW)))
}

/// A band of light that crosses a VM's card once as it wakes. `at` is when it woke.
pub fn sheen(at: i64) -> El {
    const WIDTH: f32 = 0.55;
    let light = kit::primary();
    let band = el()
        .key(format!("sheen-{at}"))
        .w_frac(WIDTH)
        .h_full()
        .linear_gradient(std::f32::consts::FRAC_PI_2, [(0.0, light.alpha(0.0)), (0.5, light.alpha(0.32)), (1.0, light.alpha(0.0))])
        // In its own widths: from just outside the left edge to just outside the right one.
        .looping(LoopSpec { delay: 0.1, ..LoopSpec::slide(0.95, [-1.0, 0.0], [1.0 / WIDTH, 0.0]).easing(Easing::EASE_IN_OUT) })
        .loop_times(1);
    row().pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0)).clip_rounded(12.0).inert().a11y_hidden().child(band)
}
