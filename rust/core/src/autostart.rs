//! Autostart — schtasks command builder + runner (port of AutoStart.cs).
//! Elevated exes can't autostart via HKCU\Run (UAC), so ONLOGON /RL HIGHEST.

use serde_json::{json, Value};
use std::process::Command;

const TASK: &str = "aConnector";

/// `schtasks /Create /TN "aConnector" /SC ONLOGON /RL HIGHEST /TR "\"exe\" --autostart" /F`
pub fn build_create_command(exe: &str) -> String {
    format!(
        "/Create /TN \"{}\" /SC ONLOGON /RL HIGHEST /TR \"\\\"{}\\\" --autostart\" /F",
        TASK, exe
    )
}

pub fn build_delete_command() -> String {
    format!("/Delete /TN {} /F", TASK)
}

fn run(line: &str) -> Result<String, String> {
    let out = Command::new("cmd")
        .args(["/C", &format!("schtasks {}", line)])
        .output()
        .map_err(|e| e.to_string())?;
    Ok(format!(
        "{}{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    ))
}

/// `exe` should be the program's own path. Query state via /Query.
pub fn autostart(exe: &str, op: &str, args: &Value) -> Result<Value, String> {
    match op {
        "app.autostart.get" => {
            let out = run("/Query /TN aConnector").unwrap_or_default();
            Ok(json!({"enabled": out.contains("aConnector") && !out.contains("ERROR")}))
        }
        "app.autostart.set" => {
            if args["enabled"].as_bool().unwrap_or(false) {
                let r = run(&build_create_command(exe))?;
                Ok(json!({"ok": true, "out": r}))
            } else {
                let r = run(&build_delete_command())?;
                Ok(json!({"ok": true, "out": r}))
            }
        }
        _ => Err("unknown autostart op".into()),
    }
}
