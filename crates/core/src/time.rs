//! The small amount of calendar arithmetic this crate needs.
//!
//! Kept here rather than pulling a date library for two format strings.

/// Howard Hinnant's days-from-civil, inverted: unix day number to (y, m, d).
pub fn civil_from_days(z: i64) -> (i64, u32, u32) {
    let z = z + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// `YYYY-MM-DD` from unix milliseconds.
pub fn date_of(millis: u64) -> String {
    let (y, m, d) = civil_from_days((millis / 86_400_000) as i64);
    format!("{y:04}-{m:02}-{d:02}")
}

/// `YYYY-MM-DDTHH:MM:SS.mmmZ` from unix milliseconds: ISO 8601 in UTC, the
/// form JavaScript's `Date.toISOString` writes and the session model's
/// readers parse.
pub fn iso8601_of(millis: u64) -> String {
    let day = (millis / 1000) % 86_400;
    format!(
        "{}T{:02}:{:02}:{:02}.{:03}Z",
        date_of(millis),
        day / 3600,
        (day / 60) % 60,
        day % 60,
        millis % 1000
    )
}

/// `YYYYMMDD` — SigV4's credential-scope date.
pub fn basic_date(secs: u64) -> String {
    let (y, m, d) = civil_from_days((secs / 86_400) as i64);
    format!("{y:04}{m:02}{d:02}")
}

/// `YYYYMMDDTHHMMSSZ` — SigV4's `x-amz-date`.
pub fn amz_datetime(secs: u64) -> String {
    let day = secs % 86_400;
    format!(
        "{}T{:02}{:02}{:02}Z",
        basic_date(secs),
        day / 3600,
        (day / 60) % 60,
        day % 60
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn iso8601_matches_javascripts_to_iso_string() {
        // `new Date(1440938160123).toISOString()`.
        assert_eq!(iso8601_of(1_440_938_160_123), "2015-08-30T12:36:00.123Z");
        assert_eq!(iso8601_of(0), "1970-01-01T00:00:00.000Z");
    }

    #[test]
    fn formats_the_shapes_sigv4_expects() {
        // 2015-08-30T12:36:00Z, the timestamp in AWS's own worked example.
        let secs = 1_440_938_160;
        assert_eq!(basic_date(secs), "20150830");
        assert_eq!(amz_datetime(secs), "20150830T123600Z");
    }

    #[test]
    fn handles_a_leap_day() {
        assert_eq!(date_of(1_709_164_800_000), "2024-02-29");
        assert_eq!(basic_date(1_709_164_800), "20240229");
    }

    #[test]
    fn handles_the_epoch() {
        assert_eq!(date_of(0), "1970-01-01");
        assert_eq!(amz_datetime(0), "19700101T000000Z");
    }
}
