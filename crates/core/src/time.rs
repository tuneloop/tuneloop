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

/// Unix seconds from `YYYY-MM-DDTHH:MM:SSZ`, with optional fractional seconds
/// (dropped): the UTC timestamps GitHub's API writes. `None` for any other
/// shape, an offset included.
pub fn unix_of_iso8601(text: &str) -> Option<u64> {
    let text = text.strip_suffix('Z')?;
    let (date, time) = text.split_once('T')?;
    let time = time.split('.').next()?;
    let number = |part: &str, len: usize| (part.len() == len).then(|| part.parse::<i64>().ok())?;
    let [y, m, d] = <[&str; 3]>::try_from(date.split('-').collect::<Vec<_>>()).ok()?;
    let [hh, mm, ss] = <[&str; 3]>::try_from(time.split(':').collect::<Vec<_>>()).ok()?;
    let (y, m, d) = (number(y, 4)?, number(m, 2)?, number(d, 2)?);
    let (hh, mm, ss) = (number(hh, 2)?, number(mm, 2)?, number(ss, 2)?);
    if !(1..=12).contains(&m) || !(1..=31).contains(&d) || hh > 23 || mm > 59 || ss > 60 {
        return None;
    }
    // Days from civil: `civil_from_days`, the other way.
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = if m > 2 { m - 3 } else { m + 9 };
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    u64::try_from(days * 86_400 + hh * 3600 + mm * 60 + ss).ok()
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
    fn reads_back_the_utc_timestamps_it_and_github_write() {
        assert_eq!(unix_of_iso8601("2015-08-30T12:36:00Z"), Some(1_440_938_160));
        assert_eq!(
            unix_of_iso8601("2015-08-30T12:36:00.123Z"),
            Some(1_440_938_160)
        );
        assert_eq!(unix_of_iso8601("2024-02-29T00:00:00Z"), Some(1_709_164_800));
        assert_eq!(unix_of_iso8601("1970-01-01T00:00:00Z"), Some(0));
        for bad in [
            "",
            "2015-08-30",
            "2015-08-30T12:36:00+02:00",
            "2015-13-01T00:00:00Z",
            "yesterday",
        ] {
            assert_eq!(unix_of_iso8601(bad), None, "{bad}");
        }
    }

    #[test]
    fn handles_the_epoch() {
        assert_eq!(date_of(0), "1970-01-01");
        assert_eq!(amz_datetime(0), "19700101T000000Z");
    }
}
