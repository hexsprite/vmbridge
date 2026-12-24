//! The dashboard's look in Rune: its colors, type and small components (apps/web/src/styles.css and components/ui).

use rune::tok::{TextStyle, motion};
use rune::{Color, Cursor, El, Icon, Image, SurfaceFit, TextEdit, Transition, Tx, col, el, icon, row, spacer, text, text_input};

use super::icons;
use super::logos;
use super::moves;
use crate::model::{App, ProjectIcon, SessionAgent, SessionState, VmState};
use crate::state::State;

macro_rules! colors {
    ($($name:ident = $hex:literal),* $(,)?) => { $(pub fn $name() -> Color { Color::srgb($hex) })* };
}

colors! {
    background = 0x000000,
    foreground = 0xededed,
    card = 0x0a0a0a,
    popover = 0x0f0f0f,
    primary = 0x8b5cf6,
    muted = 0x141414,
    muted_text = 0x8f8f8f,
    accent = 0x1a1a1a,
    destructive = 0xf2555a,
    line = 0x1f1f1f,
    input_line = 0x2a2a2a,
    success = 0x3ecf8e,
    warning = 0xf5b74e,
    faint = 0x5c5c5c,
}

pub const BODY: TextStyle = TextStyle::new(13.0, 400.0).lh(18.0);
pub const STRONG: TextStyle = TextStyle::new(13.0, 500.0).lh(18.0);
pub const TITLE: TextStyle = TextStyle::new(15.0, 600.0).lh(20.0);
pub const SMALL: TextStyle = TextStyle::new(12.0, 400.0).lh(16.0);
pub const SMALL_STRONG: TextStyle = TextStyle::new(12.0, 500.0).lh(16.0);
pub const MONO: TextStyle = TextStyle::new(12.0, 400.0).lh(16.0).mono();
/// Numbers that change in place keep their width.
pub const NUMBERS: TextStyle = TextStyle::new(12.0, 400.0).lh(16.0).features("'tnum' 1");

pub fn say(words: impl Into<String>, style: TextStyle, color: Color) -> El {
    text(words.into()).font(style).color(color)
}

pub fn glyph(image: &'static Icon, size: f32, color: Color) -> El {
    icon(image, size).color(color).a11y_hidden()
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Look {
    Primary,
    Outline,
    Ghost,
    Destructive,
}

/// A button with a label, and an icon before it. `on` false greys it out.
pub fn button<M>(
    key: impl Into<String>,
    label: &str,
    image: Option<&'static Icon>,
    look: Look,
    on: bool,
    press: impl rune::IntoPressHandler<M>,
) -> El {
    let (fill, hover, border, color) = match look {
        Look::Primary => (primary(), primary().alpha(0.8), Color::TRANSPARENT, Color::WHITE),
        Look::Outline => (input_line().alpha(0.3), input_line().alpha(0.5), input_line(), foreground()),
        Look::Ghost => (Color::TRANSPARENT, accent(), Color::TRANSPARENT, foreground()),
        Look::Destructive => (destructive().alpha(0.2), destructive().alpha(0.3), Color::TRANSPARENT, destructive()),
    };
    let mut button = row()
        .key(key.into())
        .role("button")
        .label(label)
        .h(30.0)
        .px(12.0)
        .gap(6.0)
        .center()
        .radius(8.0)
        .fill(fill)
        .border(1.0, border)
        .focus_ring(2.0, 1.0, primary().alpha(0.5));
    if let Some(image) = image {
        button = button.child(glyph(image, 15.0, color));
    }
    button = button.child(say(label, STRONG, color));
    if !on {
        return button.disabled(true).opacity(0.5);
    }
    button.focusable(true).cursor(Cursor::Pointer).hover_fill(hover).press_scale(0.96).on_press(press)
}

pub fn icon_button<M>(key: impl Into<String>, image: &'static Icon, label: &str, press: impl rune::IntoPressHandler<M>) -> El {
    el().key(key.into())
        .role("button")
        .label(label)
        .help(label)
        .size(28.0, 28.0)
        .center()
        .radius(8.0)
        .focusable(true)
        .focus_ring(2.0, 0.0, primary().alpha(0.5))
        .cursor(Cursor::Pointer)
        .hover_fill(accent())
        .press_scale(0.88)
        .on_press(press)
        .child(glyph(image, 16.0, muted_text()))
}

pub fn switch(key: &'static str, label: &str, on: bool, flip: impl Fn(&mut State, &mut Tx) + 'static) -> El {
    let knob = el().key(format!("{key}-knob")).size(14.0, 14.0).radius(7.0).fill(Color::WHITE).absolute(if on { 16.0 } else { 2.0 }, 2.0);
    el().key(key)
        .role("switch")
        .label(label)
        .checked(on)
        .focusable(true)
        .focus_ring(2.0, 1.0, primary().alpha(0.5))
        .cursor(Cursor::Pointer)
        .size(32.0, 18.0)
        .radius(9.0)
        .fill(if on { primary() } else { input_line() })
        .motion(motion::MORPH)
        .press_scale(0.94)
        .on_press(flip)
        .child(knob)
}

/// A one-line text field. `edit` says which of the state's fields it is, and `submit` is what Enter does.
pub fn field(
    key: &'static str,
    label: &str,
    value: &TextEdit,
    hint: &str,
    bad: bool,
    edit: impl for<'a> Fn(&'a mut State) -> &'a mut TextEdit + 'static,
    submit: impl Fn(&mut State, &mut Tx) + 'static,
) -> El {
    let ring = if bad { destructive().alpha(0.5) } else { input_line() };
    let input = text_input(value, BODY)
        .key(key)
        .label(label)
        .placeholder(hint, faint())
        .color(foreground())
        .caret(foreground(), primary().alpha(0.4))
        .single_line()
        .w_full()
        .on_edit(edit)
        // On the input itself: Rune ignores it on the box around one.
        .on_submit(submit);
    row()
        .h(34.0)
        .px(10.0)
        .items_center()
        .radius(8.0)
        .fill(input_line().alpha(0.3))
        .border(1.0, ring)
        .focus_ring_for(key, 2.0, 0.0, primary().alpha(0.5))
        .child(input)
}

pub fn dot(color: Color) -> El {
    el().size(7.0, 7.0).radius(3.5).fill(color)
}

pub fn badge(words: impl Into<String>, color: Color) -> El {
    pill().child(say(words, SMALL_STRONG, color))
}

pub fn pill() -> El {
    row().h(20.0).px(8.0).gap(6.0).center().radius(10.0).fill(Color::srgb(0x161616))
}

/// A titled group. The title sits outside the card, as on the dashboard's pages.
pub fn section(title: &str, trailing: Option<El>, content: El) -> El {
    let mut head = row().min_h(20.0).items_center().child(say(title, SMALL_STRONG, muted_text())).child(spacer());
    if let Some(trailing) = trailing {
        head = head.child(trailing);
    }
    col().gap(8.0).child(head).child(content)
}

/// Rows in one bordered box, split by lines.
pub fn rows(rows: impl IntoIterator<Item = El>) -> El {
    let mut card = col().radius(10.0).fill(card()).border(1.0, line()).clip_rounded(10.0);
    for (index, row) in rows.into_iter().enumerate() {
        if index > 0 {
            card = card.child(el().h(1.0).fill(line()));
        }
        card = card.child(row);
    }
    card
}

/// One line of a card: its words, then what is on the right.
pub fn setting(title: impl Into<String>, detail: Option<String>, control: El) -> El {
    entry(title, detail.map(|detail| say(detail, SMALL, muted_text()).truncate()), control)
}

/// A `setting` whose second line is more than grey words.
pub fn entry(title: impl Into<String>, detail: Option<El>, control: El) -> El {
    let words = col().grow(1.0).min_w(0.0).gap(1.0).child(say(title, BODY, foreground()).truncate()).children(detail);
    row().min_h(44.0).px(12.0).py(8.0).gap(12.0).items_center().child(words).child(control)
}

/// Something others may see on a shared screen, such as an email address: hidden until it is pressed, as in the dashboard.
pub fn private(state: &State, value: &str) -> El {
    let shown = state.revealed.contains(value);
    let label = if shown { "Hide" } else { "Show" };
    // Comes into focus, as the dashboard's unblurs.
    let words = say(if shown { value } else { "••••••••" }, SMALL, muted_text())
        .key(if shown { "shown" } else { "hidden" })
        .truncate()
        .transition(Transition::blur_replace());
    let value = value.to_owned();
    row()
        .role("button")
        .label(label)
        .help(label)
        .shrink()
        .radius(4.0)
        .focusable(true)
        .focus_ring(2.0, 1.0, primary().alpha(0.5))
        .cursor(Cursor::Pointer)
        .on_press(move |state: &mut State| {
            if !state.revealed.remove(&value) {
                state.revealed.insert(value.clone());
            }
        })
        .child(words)
}

pub fn empty(words: &str) -> El {
    row().py(28.0).px(16.0).center().radius(10.0).border(1.0, line()).border_dash(4.0, 4.0).child(say(words, BODY, muted_text()))
}

pub fn problem(words: &str) -> El {
    col()
        .px(12.0)
        .py(10.0)
        .radius(8.0)
        .fill(destructive().alpha(0.1))
        .border(1.0, destructive().alpha(0.3))
        .child(say(words, BODY, destructive()).wrap())
}

/// A label, its value, and a bar for how full it is.
pub fn meter(label: &str, value: String, share: f32, high: bool) -> El {
    let share = share.clamp(0.0, 1.0);
    let color = if high || share >= 0.9 {
        destructive()
    } else if share >= 0.75 {
        warning()
    } else {
        success()
    };
    let value = moves::rolling(&format!("meter-{label}"), &value, MONO, foreground());
    let words = row().justify_between().items_center().child(say(label, BODY, muted_text())).child(value);
    let bar = el().h(4.0).w_full().radius(2.0).fill(accent()).child(moves::fill(el().h(4.0).w_frac(share).radius(2.0).fill(color)));
    col().gap(6.0).child(words).child(bar)
}

pub fn logo(state: &State, name: &str, size: f32) -> El {
    let (tile, inset) = logos::tile(name);
    let radius = size * 0.24;
    let inner = size * (1.0 - 2.0 * inset);
    let picture = state.logos.get(name).map(|image| picture(image, inner));
    let tile =
        el().size(size, size).center().radius(radius).fill(Color::srgb(tile)).border(1.0, Color::WHITE.alpha(0.1)).clip_rounded(radius);
    match picture {
        Some(picture) => tile.child(picture),
        None => tile,
    }
}

/// An agent's logo without its tile, or its initial when it has none.
fn agent(state: &State, agent: &SessionAgent, size: f32) -> El {
    match agent.kind.as_deref().and_then(|kind| state.logos.get(kind)) {
        Some(image) => picture(image, size),
        None => initial(&agent.name, size),
    }
}

fn initial(name: &str, size: f32) -> El {
    let letter = name.chars().take(1).collect::<String>().to_uppercase();
    el().size(size, size).center().child(say(letter, TextStyle::new(size * 0.8, 600.0), muted_text()))
}

/// Every agent with a session on a VM, once each, side by side.
pub fn agents<'a>(state: &State, apps: impl Iterator<Item = App<'a>>) -> El {
    let opencode = SessionAgent { kind: Some("opencode".into()), name: "OpenCode".into() };
    let mut seen: Vec<String> = Vec::new();
    let mut stack = row().gap(4.0).items_center();
    for app in apps {
        let one = match app {
            App::T3(Some(agent)) => agent,
            App::T3(None) => continue,
            App::OpenCode(_) => &opencode,
        };
        let id = one.kind.as_ref().unwrap_or(&one.name);
        if !seen.contains(id) {
            seen.push(id.clone());
            stack = stack.child(agent(state, one, 16.0));
        }
    }
    stack
}

/// The app a session runs in, with the logo of what it runs there on the corner.
pub fn app(state: &State, app: App) -> El {
    const SIZE: f32 = 20.0;
    const MARK: f32 = 10.0;
    let (name, mark, icon) = match app {
        App::T3(by) => {
            let icon = state.logos.get("t3code").map(|image| picture(image, SIZE).radius(5.0));
            ("T3 Code", by.map(|by| (&by.name, agent(state, by, MARK))), icon.unwrap_or_else(|| logo(state, "t3code", SIZE)))
        }
        App::OpenCode(by) => {
            let mark = by.map(|by| {
                let image = by.logo().and_then(|url| state.icons.get(&url));
                (&by.name, image.map_or_else(|| initial(&by.name, MARK), |image| picture(image, MARK)))
            });
            ("OpenCode", mark, logo(state, "opencode", SIZE))
        }
    };
    let label = mark.as_ref().map_or(name.to_owned(), |(by, _)| format!("{name}, {by}"));
    let corner = mark.map(|(_, mark)| {
        el().size(14.0, 14.0).center().radius(7.0).fill(card()).border(1.0, line()).absolute(SIZE - 8.0, -6.0).child(mark)
    });
    el().size(SIZE, SIZE).help(&label).label(&label).child(icon).children(corner)
}

fn picture(image: &Image, size: f32) -> El {
    el().size(size, size).pixels_fit(image.pixels(), SurfaceFit::Fit)
}

pub fn project_icon(state: &State, icon: &ProjectIcon, title: &str) -> El {
    const SIZE: f32 = 16.0;
    let letters = |words: &str, color: Color| {
        let style = TextStyle::new(8.0, 700.0).mono();
        el().size(SIZE, SIZE).center().radius(4.0).fill(color.alpha(0.14)).child(say(words, style, color))
    };
    match icon {
        ProjectIcon::Image { url } => match state.icons.get(url) {
            Some(image) => picture(image, SIZE).radius(4.0),
            None => letters(&title.chars().take(1).collect::<String>().to_uppercase(), muted_text()),
        },
        ProjectIcon::Monogram { text, color } => letters(text, tint(color)),
        ProjectIcon::Emoji { emoji } => el().size(SIZE, SIZE).center().child(say(emoji, TextStyle::new(12.0, 400.0), foreground())),
        ProjectIcon::None => letters("", muted_text()),
    }
}

/// T3's project colors on a dark background: Tailwind's 400 shades.
fn tint(name: &str) -> Color {
    Color::srgb(match name {
        "red" => 0xf87171,
        "orange" => 0xfb923c,
        "amber" => 0xfbbf24,
        "yellow" => 0xfacc15,
        "lime" => 0xa3e635,
        "green" => 0x4ade80,
        "emerald" => 0x34d399,
        "teal" => 0x2dd4bf,
        "cyan" => 0x22d3ee,
        "sky" => 0x38bdf8,
        "blue" => 0x60a5fa,
        "indigo" => 0x818cf8,
        "violet" => 0xa78bfa,
        "purple" => 0xc084fc,
        "fuchsia" => 0xe879f9,
        "pink" => 0xf472b6,
        "rose" => 0xfb7185,
        _ => 0x9ca3af,
    })
}

pub fn vm_state(state: VmState, existing: bool) -> (&'static str, Color, Color) {
    match state {
        VmState::Provisioning if !existing => ("Creating", primary(), primary()),
        VmState::Provisioning | VmState::Starting => ("Starting", primary(), primary()),
        VmState::Ready => ("Online", success(), success()),
        VmState::Busy => ("Working", warning(), warning()),
        VmState::Sleeping => ("Asleep", faint(), muted_text()),
        VmState::Error => ("Error", destructive(), destructive()),
        VmState::Gone | VmState::Unknown => ("Gone", faint(), muted_text()),
    }
}

pub fn session_state(state: SessionState) -> (&'static str, &'static Icon, Color) {
    match state {
        SessionState::Working => ("Working", &icons::WORKING, Color::srgb(0x7dd3fc)),
        SessionState::Starting => ("Starting", &icons::WORKING, Color::srgb(0x7dd3fc)),
        SessionState::Approval => ("Needs approval", &icons::APPROVAL, Color::srgb(0xfcd34d)),
        SessionState::Input => ("Needs input", &icons::INPUT, Color::srgb(0xa5b4fc)),
        SessionState::Waiting => ("Waiting", &icons::WAITING, muted_text()),
        SessionState::Failed => ("Failed", &icons::FAILED, Color::srgb(0xfca5a5)),
        SessionState::Done => ("Done", &icons::DONE, Color::srgb(0x6ee7b7)),
        SessionState::Idle => ("Idle", &icons::IDLE, muted_text()),
    }
}
