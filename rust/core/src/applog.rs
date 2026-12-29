//! App log — %LOCALAPPDATA%\aConnector\app.log (mirrors C# Program.Log).

use std::io::Write;
use std::path::PathBuf;
use std::sync::Mutex;

static LOG: Mutex<Option<std::fs::File>> = Mutex::new(None);

pub fn app_dir() -> PathBuf {
    #[cfg(windows)]
    {
        let base = std::env::var("LOCALAPPDATA").unwrap_or_else(|_| ".".into());
        let d = PathBuf::from(base).join("aConnector");
        let _ = std::fs::create_dir_all(&d);
        d
    }
    #[cfg(not(windows))]
    {
        let d = std::env::temp_dir().join("aConnector");
        let _ = std::fs::create_dir_all(&d);
        d
    }
}

pub fn appdata_dir() -> PathBuf {
    #[cfg(windows)]
    {
        let base = std::env::var("APPDATA").unwrap_or_else(|_| ".".into());
        let d = PathBuf::from(base).join("aConnector");
        let _ = std::fs::create_dir_all(&d);
        d
    }
    #[cfg(not(windows))]
    {
        let d = std::env::temp_dir().join("aConnector-ro");
        let _ = std::fs::create_dir_all(&d);
        d
    }
}

pub fn log_path() -> PathBuf {
    app_dir().join("app.log")
}

pub fn log(msg: &str) {
    let line = format!(
        "[{}] {}\n",
        chrono_lite(),
        msg
    );
    eprint!("{}", line);
    let mut g = LOG.lock().unwrap();
    if g.is_none() {
        *g = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(log_path())
            .ok();
    }
    if let Some(f) = g.as_mut() {
        let _ = f.write_all(line.as_bytes());
        let _ = f.flush();
    }
}

fn chrono_lite() -> String {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    // simple UTC timestamp without chrono dependency
    let days = secs / 86400;
    let tod = secs % 86400;
    let (y, mo, da) = days_to_ymd(days);
    format!(
        "{:04}-{:02}-{:02} {:02}:{:02}:{:02}",
        y,
        mo,
        da,
        tod / 3600,
        (tod % 3600) / 60,
        tod % 60
    )
}

fn days_to_ymd(days: u64) -> (u64, u64, u64) {
    // civil-from-days
    let z = days as i64 + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = (z - era * 146097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (if m <= 2 { y + 1 } else { y } as u64, m, d)
}
