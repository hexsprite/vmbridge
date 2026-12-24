//! What the app keeps between launches: its servers in a settings file, and each one's password in the Keychain.

use rune::credentials::Credentials;
use rune::prefs::Prefs;

pub const APP_ID: &str = "dev.vmbridge.menubar";

/// Every call blocks and may show a Keychain prompt, so only a connection's own thread makes them.
pub fn password(origin: &str) -> Option<String> {
    match Credentials::system().read_account(APP_ID, origin) {
        Ok(found) => String::from_utf8(found?.secret().to_vec()).ok(),
        Err(error) => {
            eprintln!("vmbridge: could not read the password: {error}");
            None
        }
    }
}

/// Replaces the old entry rather than changing it: macOS lets only the app that made an entry read it without asking, and
/// after an update that is the old one.
pub fn save_password(origin: &str, password: &str) {
    forget_password(origin);
    if let Err(error) = Credentials::system().write_account(APP_ID, origin, password.as_bytes()) {
        eprintln!("vmbridge: could not save the password: {error}");
    }
}

pub fn forget_password(origin: &str) {
    if let Err(error) = Credentials::system().delete_account(APP_ID, origin) {
        eprintln!("vmbridge: could not remove the password: {error}");
    }
}

pub struct Saved(Prefs);

impl Saved {
    pub fn open() -> Self {
        Self(if cfg!(test) || rune::is_headless() { Prefs::memory() } else { Prefs::open(APP_ID) })
    }

    /// The servers added by address, in the order they were added.
    pub fn servers(&self) -> Vec<String> {
        self.0.get::<String>("servers").and_then(|text| serde_json::from_str(&text).ok()).unwrap_or_default()
    }

    pub fn set_servers(&mut self, origins: &[&str]) {
        self.set("servers", &serde_json::json!(origins).to_string());
    }

    /// Whether the user signed out of a server, or removed it, and has not signed in since. Kept here as well, because the
    /// Keychain may refuse to delete a password, and the app may quit before it has.
    pub fn signed_out(&self, origin: &str) -> bool {
        self.all_signed_out().iter().any(|out| out == origin)
    }

    pub fn set_signed_out(&mut self, origin: &str, out: bool) {
        if self.signed_out(origin) == out {
            return;
        }
        let mut all = self.all_signed_out();
        all.retain(|other| other != origin);
        if out {
            all.push(origin.to_owned());
        }
        self.set("signed_out", &serde_json::json!(all).to_string());
    }

    fn all_signed_out(&self) -> Vec<String> {
        self.0.get::<String>("signed_out").and_then(|text| serde_json::from_str(&text).ok()).unwrap_or_default()
    }

    /// The server shown last.
    pub fn current(&self) -> Option<String> {
        self.0.get("current")
    }

    pub fn set_current(&mut self, origin: &str) {
        self.set("current", origin);
    }

    /// True once: the first time the app starts, unless a server was chosen in it before.
    pub fn first_launch(&mut self) -> bool {
        if self.0.get("launched").unwrap_or(false) {
            return false;
        }
        self.set("launched", &true);
        self.current().is_none() && self.servers().is_empty()
    }

    pub fn notifications(&self) -> bool {
        self.0.get("notifications").unwrap_or(true)
    }

    pub fn set_notifications(&mut self, on: bool) {
        self.set("notifications", &on);
    }

    fn set<T: rune::prefs::ToPrefsValue + ?Sized>(&mut self, key: &str, value: &T) {
        if let Err(error) = self.0.set(key, value) {
            eprintln!("vmbridge: could not save {key}: {error:?}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_first_launch_of_a_new_user_counts() {
        let mut new = Saved::open();
        assert!(new.first_launch());
        assert!(!new.first_launch());

        let mut updated = Saved::open();
        updated.set_current("https://vm.example.com");
        assert!(!updated.first_launch());
    }
}
