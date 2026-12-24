//! Times, sizes and money, worded as the dashboard words them.

use std::time::{SystemTime, UNIX_EPOCH};

pub fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |time| time.as_millis() as i64)
}

/// "12s", "3m" or "1h 5m".
pub fn lasted(ms: i64) -> String {
    let seconds = ms.max(0) / 1000;
    match seconds {
        0..60 => format!("{seconds}s"),
        60..3600 => format!("{}m", seconds / 60),
        _ => format!("{}h {}m", seconds / 3600, seconds / 60 % 60),
    }
}

/// "42s" or "3m 05s", for something still going on.
pub fn elapsed(since: i64, now: i64) -> String {
    let seconds = (now - since).max(0) / 1000;
    if seconds < 60 { format!("{seconds}s") } else { format!("{}m {:02}s", seconds / 60, seconds % 60) }
}

/// "30s ago", "5 min ago", "2 h ago" or "3 d ago".
pub fn ago(at: i64, now: i64) -> String {
    let seconds = (now - at).max(0) as f64 / 1000.0;
    match seconds.round() as i64 {
        seconds @ 0..60 => format!("{seconds}s ago"),
        seconds @ 60..3600 => format!("{} min ago", (seconds as f64 / 60.0).round()),
        seconds @ 3600..86_400 => format!("{} h ago", (seconds as f64 / 3600.0).round()),
        seconds => format!("{} d ago", (seconds as f64 / 86_400.0).round()),
    }
}

/// "just now", "5m ago", "2h ago" or "3d ago", for a session whose turn ended.
pub fn ended(at: i64, now: i64) -> String {
    let minutes = (now - at).max(0) / 60_000;
    match minutes {
        0 => "just now".into(),
        1..60 => format!("{minutes}m ago"),
        60..1440 => format!("{}h ago", minutes / 60),
        _ => format!("{}d ago", minutes / 1440),
    }
}

/// The time on this Mac's clock, with the day when it is not today: "15:50" or "24 Nov, 15:50".
pub fn clock(at: i64, now: i64) -> String {
    const MONTHS: [&str; 12] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    let (then, today) = (local(at), local(now));
    let time = format!("{:02}:{:02}", then.tm_hour, then.tm_min);
    if (then.tm_year, then.tm_yday) == (today.tm_year, today.tm_yday) {
        return time;
    }
    format!("{} {}, {time}", then.tm_mday, MONTHS[then.tm_mon as usize])
}

fn local(ms: i64) -> libc::tm {
    let seconds = ms.div_euclid(1000) as libc::time_t;
    // SAFETY: `tm` is plain data that is valid as zeros, and both pointers last for the call.
    unsafe {
        let mut parts = std::mem::zeroed();
        libc::localtime_r(&seconds, &mut parts);
        parts
    }
}

/// "a", "a and b" or "a, b, and c".
pub fn list(names: &[impl AsRef<str>]) -> String {
    match names {
        [] => String::new(),
        [one] => one.as_ref().into(),
        [one, two] => format!("{} and {}", one.as_ref(), two.as_ref()),
        [rest @ .., last] => {
            let rest: Vec<&str> = rest.iter().map(AsRef::as_ref).collect();
            format!("{}, and {}", rest.join(", "), last.as_ref())
        }
    }
}

pub fn money(amount: f64, partial: bool) -> String {
    let text = if amount > 0.0 && amount < 0.01 {
        "<$0.01".into()
    } else {
        let text = format!("{amount:.2}");
        let (whole, cents) = text.split_once('.').unwrap_or((&text, "00"));
        let groups: Vec<&str> = whole.as_bytes().rchunks(3).rev().map(|digits| std::str::from_utf8(digits).unwrap_or_default()).collect();
        format!("${}.{cents}", groups.join(","))
    };
    if partial { format!("{text} +") } else { text }
}

/// How much of a budget is used. Never rounded up, so 100% means all of it.
pub fn percent(share: f64) -> String {
    format!("{}%", (share * 100.0).floor())
}

/// "3.1 / 8.0 GB", in binary gigabytes, as providers size VMs.
pub fn gigabytes(used: f64, total: f64) -> String {
    let gb = f64::from(1 << 30);
    let digits = if total < 10.0 * gb { 1 } else { 0 };
    format!("{:.digits$} / {:.digits$} GB", used / gb, total / gb)
}

pub fn count(number: usize, word: &str) -> String {
    if number == 1 { format!("1 {word}") } else { format!("{number} {word}s") }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn words_times_and_amounts_as_the_dashboard_does() {
        assert_eq!([lasted(12_400), lasted(200_000), lasted(3_900_000)], ["12s", "3m", "1h 5m"]);
        assert_eq!([elapsed(0, 42_900), elapsed(0, 185_000)], ["42s", "3m 05s"]);
        let times = [30_000, 300_000, 7_200_000, 260_000_000];
        assert_eq!(times.map(|now| ago(0, now)), ["30s ago", "5 min ago", "2 h ago", "3 d ago"]);
        assert_eq!(times.map(|now| ended(0, now)), ["just now", "5m ago", "2h ago", "3d ago"]);
        assert_eq!([money(0.0, false), money(0.004, false), money(12.5, true)], ["$0.00", "<$0.01", "$12.50 +"]);
        assert_eq!([money(999.0, false), money(1234.5, false), money(1_234_567.0, false)], ["$999.00", "$1,234.50", "$1,234,567.00"]);
        assert_eq!([list(&["a"]), list(&["a", "b"]), list(&["a", "b", "c"])], ["a", "a and b", "a, b, and c"]);
        let gb = f64::from(1 << 30);
        assert_eq!([gigabytes(3.1 * gb, 8.0 * gb), gigabytes(12.4 * gb, 32.0 * gb)], ["3.1 / 8.0 GB", "12 / 32 GB"]);
    }

    #[test]
    fn a_time_names_its_day_unless_it_is_today() {
        // Noon here, whatever the time zone.
        let at = 1_795_521_600_000;
        let noon = at + i64::from(12 - local(at).tm_hour) * 3_600_000 - i64::from(local(at).tm_min) * 60_000;
        assert_eq!(clock(noon, noon + 3_600_000), "12:00");
        let day = local(noon).tm_mday;
        assert_eq!(clock(noon, noon + 86_400_000), format!("{day} Nov, 12:00"));
    }
}
