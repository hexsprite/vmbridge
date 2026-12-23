//! VM Bridge in the Mac's menu bar: an icon, and a panel under it that shows one VM Bridge at a time.

mod alerts;
mod client;
mod format;
mod link;
mod model;
mod saved;
#[cfg(debug_assertions)]
mod scenes;
mod state;
mod ui;

use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex, PoisonError};

use rune::{
    App, AppHandle, AppSpec, ColorScheme, DisplayTarget, Key, KeyEvent, OverlayPlacement, Tray, TrayEvent, TrayIcon, TrayItem, TraySpec,
    Tx, WindowOptions,
};

use format::now_ms;
use state::State;

/// The dashboard's fonts, unpacked from WOFF2, which Rune does not read.
const FONTS: &[&[u8]] = &[include_bytes!("../assets/fonts/MonaSans.ttf"), include_bytes!("../assets/fonts/FragmentMono.ttf")];

/// Space between the menu bar and the panel, and between the panel and the screen's edge.
const GAP: f32 = 6.0;

/// When the panel last closed. A click on the icon first takes the panel's focus, which closes it, and must not open it again.
static CLOSED_AT: AtomicI64 = AtomicI64::new(0);

type SharedTray = Arc<Mutex<Option<Tray>>>;

fn main() {
    rune::set_app_id(saved::APP_ID);
    let spec = AppSpec::<State> {
        fonts: FONTS,
        families: ("Mona Sans", "Fragment Mono"),
        setup: Some(|state, waker| state.load_logos(waker)),
        poll: Some(|state, _, _| state.expire(now_ms())),
        on_key: Some(on_key),
        #[cfg(debug_assertions)]
        scenes: scenes::ALL,
        ..AppSpec::without_init("VM Bridge", ui::SIZE, ui::view)
    };
    let app = App::new(spec);
    let handle = app.handle();
    let tray: SharedTray = Arc::default();

    // Set before the app runs, so a click that starts the app is not missed.
    let (clicked, clicked_tray) = (handle.clone(), tray.clone());
    rune_notify::on_click(move |click| {
        let (server, vm) = (click.get("server").unwrap_or_default().to_owned(), click.get("vm").unwrap_or_default().to_owned());
        // Clicks may arrive on any thread, and the panel is placed from the main one.
        let (app, tray) = (clicked.clone(), clicked_tray.clone());
        clicked.update(move |state, _| {
            state.show_notice(&server, &vm);
            open(&app, &tray);
        });
    });

    let (state_handle, ready_handle, ready_tray) = (handle.clone(), handle, tray.clone());
    app.init(move || State::new(Some(state_handle)))
        .windowless()
        .keep_running()
        .accessory()
        .color_scheme(ColorScheme::Dark)
        .window_options(WindowOptions::launcher_panel().macos(|mac| mac.shadow(true)))
        .on_focus(|_, focused, tx| {
            if !focused {
                tx.close_window();
            }
        })
        .on_close(|state, _| {
            CLOSED_AT.store(now_ms(), Ordering::Relaxed);
            state.menu = None;
            state.confirm = None;
        })
        .on_ready(move |_| start(&ready_handle, &ready_tray))
        .run();
    drop(lock(&tray).take());
}

/// Runs on the main thread once the hidden panel is ready, and again if the panel is ever made anew.
fn start(app: &AppHandle<State>, tray: &SharedTray) {
    if lock(tray).is_some() {
        return;
    }
    let spec = TraySpec::new(saved::APP_ID, "VM Bridge", tray_icon()).tooltip("VM Bridge").menu(vec![
        TrayItem::Action { id: "dashboard".into(), label: "Open Dashboard".into(), enabled: true },
        TrayItem::Separator,
        TrayItem::Action { id: "quit".into(), label: "Quit VM Bridge".into(), enabled: true },
    ]);
    let (events_app, events_tray) = (app.clone(), tray.clone());
    let made = Tray::new(spec, move |event| match event {
        TrayEvent::Activate { .. } => {
            if events_app.is_visible() {
                events_app.close();
            } else if now_ms() - CLOSED_AT.load(Ordering::Relaxed) > 250 {
                open(&events_app, &events_tray);
            }
        }
        TrayEvent::Menu(id) if id == "dashboard" => events_app.update(ui::open_dashboard),
        TrayEvent::Menu(id) if id == "quit" => events_app.quit(),
        _ => {}
    });
    match made {
        Ok(made) => *lock(tray) = Some(made),
        Err(error) => eprintln!("vmbridge: no menu bar icon: {error}"),
    }
    app.update(|state, _| state.connect());
    read_permission(app);
    let login = app.clone();
    std::thread::spawn(move || {
        let on = rune::login_item::status().is_enabled();
        login.update(move |state, _| state.opens_at_login = on);
    });
}

/// Reads whether notifications are allowed, which can change in System Settings at any time.
fn read_permission(app: &AppHandle<State>) {
    let app = app.clone();
    rune_notify::permission(move |permission| app.update(move |state, _| state.set_permission(permission)));
}

fn open(app: &AppHandle<State>, tray: &SharedTray) {
    if let Some(placement) = lock(tray).as_ref().and_then(Tray::rect).and_then(under) {
        app.place(DisplayTarget::Primary, placement);
    }
    app.open();
    app.update(|state, _| state.opened());
    read_permission(app);
}

/// The panel's place under the icon, whose rectangle is in desktop pixels, kept on the icon's screen.
fn under(icon: [i32; 4]) -> Option<OverlayPlacement> {
    let [x, y, width, height] = icon;
    let (middle, row) = (x + width / 2, y + height / 2);
    let displays = rune::displays();
    let screen = displays.iter().find(|display| {
        let ((left, top), (wide, high)) = (display.position, display.size);
        (left..left + wide as i32).contains(&middle) && (top..top + high as i32).contains(&row)
    })?;
    let points = |pixels: i32| pixels as f32 / screen.scale as f32;
    let (panel_width, panel_height) = ui::SIZE;
    let (left, right) = (points(screen.position.0) + GAP, points(screen.position.0 + screen.size.0 as i32) - GAP - panel_width);
    Some(OverlayPlacement::Rect {
        x: (points(middle) - panel_width / 2.0).clamp(left, right.max(left)),
        y: points(y + height) + GAP,
        width: panel_width,
        height: panel_height,
    })
}

/// Escape goes back a step, and closes the panel from its first page.
fn on_key(state: &mut State, event: &KeyEvent, tx: &mut Tx) -> bool {
    match event.key {
        Key::Escape if state.menu.take().is_some() => {}
        Key::Escape if state.env_form.is_some() => state.close_env_form(),
        Key::Escape if state.adding => state.adding = false,
        Key::Escape if state.vm.take().is_some() => {}
        Key::Escape | Key::Command('w') => tx.close_window(),
        Key::Command('q') => tx.quit(),
        _ => return false,
    }
    true
}

/// The bridge mark at 18 points for Retina. macOS colors it for the menu bar.
fn tray_icon() -> TrayIcon {
    let icon = TrayIcon::from_png(include_bytes!("../assets/menubar@2x.png")).expect("the bundled icon is a PNG");
    icon.point_size(18.0, 18.0).template(true)
}

fn lock(tray: &SharedTray) -> std::sync::MutexGuard<'_, Option<Tray>> {
    tray.lock().unwrap_or_else(PoisonError::into_inner)
}
