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

/// "just now", "5m ago", "2h ago" or "3d ago".
pub fn ago(at: i64, now: i64) -> String {
    let minutes = (now - at).max(0) / 60_000;
    match minutes {
        0 => "just now".into(),
        1..60 => format!("{minutes}m ago"),
        60..1440 => format!("{}h ago", minutes / 60),
        _ => format!("{}d ago", minutes / 1440),
    }
}

pub fn money(amount: f64, partial: bool) -> String {
    let text = if amount > 0.0 && amount < 0.01 { "<$0.01".into() } else { format!("${amount:.2}") };
    if partial { format!("{text} +") } else { text }
}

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
        assert_eq!([ago(0, 30_000), ago(0, 300_000), ago(0, 7_200_000), ago(0, 260_000_000)], ["just now", "5m ago", "2h ago", "3d ago"]);
        assert_eq!([money(0.0, false), money(0.004, false), money(12.5, true)], ["$0.00", "<$0.01", "$12.50 +"]);
        let gb = f64::from(1 << 30);
        assert_eq!([gigabytes(3.1 * gb, 8.0 * gb), gigabytes(12.4 * gb, 32.0 * gb)], ["3.1 / 8.0 GB", "12 / 32 GB"]);
    }
}
