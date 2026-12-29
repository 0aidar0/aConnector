//! File scope service — port of desktop/FileService.cs.
//! Modes: all | drive | folder. Paths are checked for drive-letter root
//! and canonicalized (junctions/symlinks resolved) before the prefix check,
//! so escapes via reparse points are denied.
//! Response shapes match the C# RPC contract exactly.

use serde_json::{json, Value};
use std::fs;
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;

#[derive(Clone, PartialEq)]
pub enum Mode {
    All,
    Drive,
    Folder,
}

/// Целевая ОС для правил области доступа.
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Platform {
    Windows,
    Android,
}
impl Platform {
    pub fn host() -> Self {
        if cfg!(target_os = "android") {
            Platform::Android
        } else {
            Platform::Windows
        }
    }
    pub fn name(&self) -> &'static str {
        match self {
            Platform::Windows => "windows",
            Platform::Android => "android",
        }
    }
}

/// Публичные каталоги под /storage/emulated/0, доступные как «Папка» на Android.
pub const ANDROID_SHARED_DIRS: &[&str] =
    &["Download", "Documents", "DCIM", "Pictures", "Music", "Movies"];

struct Scope {
    mode: String, // "", "all", "drive", "folder" — as configured
    root: String, // normalized root for drive/folder
    writable: bool,
    allowed: bool,
}

pub struct FileService {
    scope: Mutex<Scope>,
    platform: Platform,
    /// Android: корень общего хранилища ("/storage/emulated/0"; в тестах — temp dir).
    storage_root: String,
}

fn err<T>(m: impl Into<String>) -> Result<T, String> {
    Err(m.into())
}

/// Strip the \\?\ verbatim prefix added by fs::canonicalize on Windows.
fn norm(p: &Path) -> PathBuf {
    let s = p.to_string_lossy();
    if let Some(r) = s.strip_prefix(r"\\?\") {
        PathBuf::from(r)
    } else {
        p.to_path_buf()
    }
}

/// Path.GetFullPath equivalent + rooted check: rejects NUL, requires a
/// drive-letter-rooted absolute path (X:\... or \\?\X:\...). UNC rejected.
fn full_path_win(path: &str) -> Result<PathBuf, String> {
    if path.contains('\0') {
        return err("path contains NUL");
    }
    let p = PathBuf::from(path);
    let mut comps = p.components();
    match comps.next() {
        Some(Component::Prefix(pfx)) => match pfx.kind() {
            std::path::Prefix::Disk(_) | std::path::Prefix::VerbatimDisk(_) => {}
            _ => return err("only drive-letter paths allowed"),
        },
        _ => return err("rooted path required"),
    }
    if !p.is_absolute() && !path.starts_with(r"\\?\") {
        return err("rooted path required");
    }
    Ok(norm(&p))
}

/// POSIX-style rooted path (Android shared storage): rejects NUL,
/// requires an absolute path.
fn full_path_posix(path: &str) -> Result<PathBuf, String> {
    if path.contains('\0') {
        return err("path contains NUL");
    }
    let p = PathBuf::from(path);
    if !p.is_absolute() {
        return err("rooted path required");
    }
    Ok(p)
}

/// Normalize separators to '/' for cross-platform scope compare
/// (Android roots are '/'-paths; test roots may be Windows-style).
fn slashed(p: &Path) -> String {
    p.to_string_lossy().replace('\\', "/")
}

/// Case-aware equality.
fn eq_ci(a: &str, b: &str, ci: bool) -> bool {
    if ci {
        a.eq_ignore_ascii_case(b)
    } else {
        a == b
    }
}

/// Prefix check on '/'-normalized, trailing-slash-trimmed strings.
/// Pure — unit-tested independently of the target OS.
fn path_in_scope(cand: &str, root: &str, ci: bool) -> bool {
    let c = cand.trim_end_matches('/');
    let r = root.trim_end_matches('/');
    eq_ci(c, r, ci) || (c.len() > r.len() && c.as_bytes()[r.len()] == b'/' && eq_ci(&c[..r.len()], r, ci))
}

/// Android «Папка»-root must live under <storage_root>/<shared dir>
/// (Download, Documents, DCIM, Pictures, Music, Movies; deeper ok).
/// Case-sensitive — pure function, unit-tested.
pub fn android_root_ok(storage_root: &str, root: &str) -> bool {
    let r = root.trim_end_matches('/');
    let s = storage_root.trim_end_matches('/');
    let rest = match r.strip_prefix(s) {
        Some(x) if x.starts_with('/') => &x[1..],
        _ => return false,
    };
    match rest.split('/').next() {
        Some(top) => ANDROID_SHARED_DIRS.contains(&top),
        None => false,
    }
}

/// Canonicalize; if target does not exist, canonicalize the nearest existing
/// ancestor and re-attach the remaining components.
fn canon(path: &Path) -> Result<PathBuf, String> {
    match fs::canonicalize(path) {
        Ok(c) => Ok(norm(&c)),
        Err(_) => {
            let mut cur: &Path = path;
            let mut tail: Vec<std::ffi::OsString> = Vec::new();
            loop {
                match cur.parent() {
                    Some(parent) => {
                        tail.push(cur.file_name().unwrap_or_default().to_os_string());
                        cur = parent;
                        if fs::canonicalize(cur).is_ok() {
                            break;
                        }
                    }
                    None => return err("cannot resolve path"),
                }
            }
            let mut base = norm(&fs::canonicalize(cur).map_err(|e| e.to_string())?);
            for part in tail.iter().rev() {
                base.push(part);
            }
            Ok(base)
        }
    }
}

fn eq_ic(a: &str, b: &str) -> bool {
    a.eq_ignore_ascii_case(b)
}

fn get_str(args: &Value, name: &str) -> Option<String> {
    args.get(name).and_then(|v| v.as_str()).map(|s| s.to_string())
}
fn get_bool(args: &Value, name: &str) -> bool {
    args.get(name).and_then(|v| v.as_bool()).unwrap_or(false)
}
fn get_i64(args: &Value, name: &str) -> i64 {
    args.get(name).and_then(|v| v.as_i64()).unwrap_or(0)
}

impl FileService {
    pub fn new() -> Self {
        let platform = match std::env::var("ACONN_PLATFORM").as_deref() {
            Ok("android") => Platform::Android,
            _ => Platform::host(),
        };
        Self::new_for(
            platform,
            std::env::var("ACONN_STORAGE_ROOT")
                .unwrap_or_else(|_| "/storage/emulated/0".to_string()),
        )
    }

    pub fn new_for(platform: Platform, storage_root: impl Into<String>) -> Self {
        FileService {
            scope: Mutex::new(Scope {
                mode: String::new(),
                root: String::new(),
                writable: false,
                allowed: false,
            }),
            platform,
            storage_root: storage_root.into(),
        }
    }

    pub fn platform(&self) -> Platform {
        self.platform
    }
    pub fn storage_root(&self) -> String {
        self.storage_root.clone()
    }
    /// Можем ли реально читать общее хранилище (аналог MANAGE_EXTERNAL_STORAGE
    /// на Android: проверяем фактическим доступом к каталогу).
    pub fn storage_access(&self) -> bool {
        fs::read_dir(&self.storage_root).is_ok()
    }

    fn full_path(&self, path: &str) -> Result<PathBuf, String> {
        match self.platform {
            Platform::Windows => full_path_win(path),
            Platform::Android => full_path_posix(path),
        }
    }

    pub fn allowed(&self) -> bool {
        self.scope.lock().unwrap().allowed
    }

    /// C# Configure: never throws; `allowed` false when mode invalid or a
    /// folder root does not exist.
    pub fn configure(&self, mode: &str, root: &str, writable: bool) {
        if self.platform == Platform::Android {
            self.configure_android(mode, root, writable);
            return;
        }
        let r = if root.is_empty() {
            String::new()
        } else {
            match self.full_path(root) {
                Ok(p) => canon(&p)
                    .map(|c| c.to_string_lossy().to_string())
                    .unwrap_or_else(|_| p.to_string_lossy().to_string()),
                Err(_) => root.to_string(),
            }
        };
        let allowed = !mode.is_empty()
            && match mode {
                "all" => true,
                "folder" => Path::new(&r).is_dir(),
                "drive" => r.len() >= 2,
                _ => false,
            };
        let mut s = self.scope.lock().unwrap();
        s.mode = mode.to_string();
        s.root = r;
        s.writable = writable;
        s.allowed = allowed;
    }

    /// Android scopes: «Вся память» = storage_root (MANAGE_EXTERNAL_STORAGE),
    /// «Папка» = shared dir (Download/Documents/DCIM/Pictures/Music/Movies) under it.
    fn configure_android(&self, mode: &str, root: &str, writable: bool) {
        let (r, allowed) = match mode {
            "all" => (
                self.storage_root.clone(),
                Path::new(&self.storage_root).is_dir(),
            ),
            "folder" => {
                let r = match self.full_path(root) {
                    Ok(p) => canon(&p)
                        .map(|c| c.to_string_lossy().to_string())
                        .unwrap_or_else(|_| p.to_string_lossy().to_string()),
                    Err(_) => root.to_string(),
                };
                let ok = Path::new(&r).is_dir()
                    && android_root_ok(&slashed(Path::new(&self.storage_root)), &slashed(Path::new(&r)));
                (r, ok)
            }
            _ => (root.to_string(), false),
        };
        let mut s = self.scope.lock().unwrap();
        s.mode = mode.to_string();
        s.root = r;
        s.writable = writable;
        s.allowed = allowed;
    }

    fn reset(&self) {
        let mut s = self.scope.lock().unwrap();
        *s = Scope {
            mode: String::new(),
            root: String::new(),
            writable: false,
            allowed: false,
        };
    }

    /// CheckPath: returns the canonicalized path when inside scope.
    /// want_write additionally requires scope.writable.
    pub fn check_path(&self, path: &str, want_write: bool) -> Result<PathBuf, String> {
        let (mode, root, writable, allowed) = {
            let s = self.scope.lock().unwrap();
            (s.mode.clone(), s.root.clone(), s.writable, s.allowed)
        };
        if !allowed || path.is_empty() {
            return err("access denied");
        }
        if want_write && !writable {
            return err("access denied");
        }
        let fp = self.full_path(path).map_err(|_| "access denied".to_string())?;
        let resolved = canon(&fp).map_err(|_| "access denied".to_string())?;

        if self.platform == Platform::Android {
            // Android FS is case-sensitive: if canonicalize only changed case
            // (case-insensitive host FS like Windows in tests), the path does
            // not exist on a real device — deny.
            let req_s = slashed(&fp);
            let res_s = slashed(&resolved);
            if req_s != res_s && req_s.eq_ignore_ascii_case(&res_s) {
                return err("access denied");
            }
            let root = if mode == "all" { self.storage_root.clone() } else { root.clone() };
            let cand_s = slashed(&resolved);
            let root_s = slashed(Path::new(&root));
            if path_in_scope(&cand_s, &root_s, false) {
                return Ok(resolved);
            }
            return err("access denied");
        }

        if mode == "all" {
            let rp = resolved.to_string_lossy();
            let b = rp.as_bytes();
            if b.len() < 3 || b[1] != b':' || b[2] != b'\\' {
                return err("access denied");
            }
            if !is_ready_drive(&rp[..3]) {
                return err("access denied");
            }
            return Ok(resolved);
        }

        // drive/folder: canonicalized prefix compare (root canonicalized at
        // configure when it exists; canonicalize lazily for drive roots)
        let root_c = match canon(Path::new(&root)) {
            Ok(c) => c,
            Err(_) => PathBuf::from(&root),
        };
        let root_s = root_c.to_string_lossy().to_string();
        let root_t = root_s.trim_end_matches('\\');
        let cand = resolved.to_string_lossy().to_string();
        let cand_t = cand.trim_end_matches('\\');
        if eq_ic(cand_t, root_t)
            || (cand_t.len() > root_t.len()
                && cand_t.as_bytes()[root_t.len()] == b'\\'
                && eq_ic(&cand_t[..root_t.len()], root_t))
        {
            Ok(resolved)
        } else {
            err("access denied")
        }
    }

    /// fs.* RPC table — shapes identical to C# FileService.Handle.
    pub fn handle(&self, op: &str, args: &Value) -> Result<Value, String> {
        match op {
            "fs.config" => {
                let mode = get_str(args, "mode").unwrap_or_default();
                let root = get_str(args, "root").unwrap_or_default();
                let writable = get_bool(args, "writable");
                self.configure(&mode, &root, writable);
                let s = self.scope.lock().unwrap();
                Ok(json!({"ok": s.allowed, "mode": s.mode, "root": s.root, "writable": s.writable}))
            }
            "fs.reset" => {
                self.reset();
                Ok(json!({"ok": true}))
            }
            "fs.state" => {
                let s = self.scope.lock().unwrap();
                Ok(json!({"mode": s.mode, "root": s.root, "writable": s.writable, "allowed": s.allowed}))
            }
            "fs.drives" => Ok(json!(self.enum_drives())),
            "fs.list" => {
                let dir = self.check_path(&get_str(args, "path").unwrap_or_default(), false)?;
                let rd = fs::read_dir(&dir).map_err(|e| format!("list failed: {}", e))?;
                let mut dirs = Vec::new();
                let mut files = Vec::new();
                for e in rd {
                    let e = e.map_err(|x| format!("list failed: {}", x))?;
                    let m = match e.metadata() {
                        Ok(m) => m,
                        Err(_) => continue,
                    };
                    let name = e.file_name().to_string_lossy().to_string();
                    let hidden = is_hidden(&e);
                    let ent = if m.is_dir() {
                        json!({"name": name, "isDir": true, "size": 0, "mtime": mtime_ms(&m), "hidden": hidden})
                    } else {
                        json!({"name": name, "isDir": false, "size": m.len(), "mtime": mtime_ms(&m), "hidden": hidden})
                    };
                    if m.is_dir() {
                        dirs.push(ent);
                    } else {
                        files.push(ent);
                    }
                }
                dirs.extend(files);
                Ok(json!(dirs))
            }
            "fs.stat" => {
                let p = self.check_path(&get_str(args, "path").unwrap_or_default(), false)?;
                let name = p
                    .file_name()
                    .map(|n| n.to_string_lossy().to_string())
                    .unwrap_or_else(|| p.to_string_lossy().to_string());
                if p.is_dir() {
                    let m = fs::metadata(&p).map_err(|e| e.to_string())?;
                    Ok(json!({"name": name, "isDir": true, "size": 0, "mtime": mtime_ms(&m)}))
                } else {
                    let m = fs::metadata(&p).map_err(|_| "not found".to_string())?;
                    Ok(json!({"name": name, "isDir": false, "size": m.len(), "mtime": mtime_ms(&m)}))
                }
            }
            "fs.read" => {
                let p = self.check_path(&get_str(args, "path").unwrap_or_default(), false)?;
                let offset = get_i64(args, "offset") as u64;
                let length = (get_i64(args, "length") as u64).min(4 * 1024 * 1024) as usize;
                let mut f = fs::OpenOptions::new()
                    .read(true)
                    .open(&p)
                    .map_err(|e| e.to_string())?;
                f.seek(SeekFrom::Start(offset)).map_err(|e| e.to_string())?;
                let mut buf = vec![0u8; length];
                let mut n = 0usize;
                while n < length {
                    match f.read(&mut buf[n..]) {
                        Ok(0) | Err(_) => break,
                        Ok(k) => n += k,
                    }
                }
                buf.truncate(n);
                let flen = f.metadata().map(|m| m.len()).unwrap_or(0);
                use base64::Engine;
                Ok(json!({
                    "data": base64::engine::general_purpose::STANDARD.encode(&buf),
                    "eof": offset + n as u64 >= flen,
                }))
            }
            "fs.write" => {
                let p = self.check_path(&get_str(args, "path").unwrap_or_default(), true)?;
                use base64::Engine;
                let data = base64::engine::general_purpose::STANDARD
                    .decode(get_str(args, "data").unwrap_or_default())
                    .map_err(|e| e.to_string())?;
                let offset = get_i64(args, "offset") as u64;
                let truncate = get_bool(args, "truncate");
                if let Some(parent) = p.parent() {
                    let _ = fs::create_dir_all(parent);
                }
                if truncate {
                    let mut f = fs::OpenOptions::new()
                        .create(true)
                        .write(true)
                        .truncate(true)
                        .open(&p)
                        .map_err(|e| e.to_string())?;
                    f.write_all(&data).map_err(|e| e.to_string())?;
                    let flen = f.metadata().map(|m| m.len()).unwrap_or(0);
                    if offset > 0 && flen > offset + data.len() as u64 {
                        f.set_len(offset + data.len() as u64).map_err(|e| e.to_string())?;
                    }
                } else {
                    let mut f = fs::OpenOptions::new()
                        .create(true)
                        .write(true)
                        .open(&p)
                        .map_err(|e| e.to_string())?;
                    f.seek(SeekFrom::Start(offset)).map_err(|e| e.to_string())?;
                    f.write_all(&data).map_err(|e| e.to_string())?;
                }
                Ok(json!({"ok": true}))
            }
            "fs.mkdir" => {
                let p = self.check_path(&get_str(args, "path").unwrap_or_default(), true)?;
                fs::create_dir_all(&p).map_err(|e| e.to_string())?;
                Ok(json!({"ok": true}))
            }
            "fs.rename" => {
                let from = self.check_path(&get_str(args, "from").unwrap_or_default(), true)?;
                let to = self.check_path(&get_str(args, "to").unwrap_or_default(), true)?;
                fs::rename(&from, &to).map_err(|e| e.to_string())?;
                Ok(json!({"ok": true}))
            }
            "fs.delete" => {
                let p = self.check_path(&get_str(args, "path").unwrap_or_default(), true)?;
                if p.is_dir() {
                    if get_bool(args, "recursive") {
                        fs::remove_dir_all(&p).map_err(|e| e.to_string())?;
                    } else {
                        fs::remove_dir(&p).map_err(|e| e.to_string())?;
                    }
                } else {
                    fs::remove_file(&p).map_err(|e| e.to_string())?;
                }
                Ok(json!({"ok": true}))
            }
            _ => err("unknown op"),
        }
    }

    fn enum_drives(&self) -> Vec<Value> {
        if self.platform == Platform::Android {
            // «Диски» на Android — общие каталоги под storage_root
            let root = self.storage_root.trim_end_matches('/');
            return ANDROID_SHARED_DIRS
                .iter()
                .map(|d| {
                    let p = format!("{}/{}", root, d);
                    json!({"name": p, "label": d, "exists": Path::new(&p).is_dir()})
                })
                .collect();
        }
        enum_drives()
    }
}

#[cfg(windows)]
fn is_hidden(e: &fs::DirEntry) -> bool {
    use std::os::windows::fs::MetadataExt;
    e.metadata()
        .map(|m| m.file_attributes() & 0x2 != 0) // FILE_ATTRIBUTE_HIDDEN
        .unwrap_or(false)
}
#[cfg(not(windows))]
fn is_hidden(e: &fs::DirEntry) -> bool {
    e.file_name().to_string_lossy().starts_with('.')
}

fn mtime_ms(m: &fs::Metadata) -> i64 {
    m.modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(windows)]
fn drive_type(root: &str) -> u32 {
    use windows::core::HSTRING;
    use windows::Win32::Storage::FileSystem::GetDriveTypeW;
    let mut root = root.to_string();
    if !root.ends_with('\\') {
        root.push('\\');
    }
    unsafe { GetDriveTypeW(&HSTRING::from(root)) }
}

#[cfg(windows)]
fn is_ready_drive(root3: &str) -> bool {
    let dt = drive_type(root3);
    // DRIVE_FIXED=3, DRIVE_REMOVABLE=2 + ready check
    (dt == 3 || dt == 2) && volume_info(root3).is_some()
}

#[cfg(not(windows))]
fn is_ready_drive(_root3: &str) -> bool {
    false
}

#[cfg(windows)]
fn volume_info(root: &str) -> Option<Value> {
    use windows::core::HSTRING;
    use windows::Win32::Storage::FileSystem::{GetDiskFreeSpaceExW, GetVolumeInformationW};
    let mut name = [0u16; 260];
    let mut fsname = [0u16; 64];
    let mut serial = 0u32;
    let mut maxcomp = 0u32;
    let mut flags = 0u32;
    let ok = unsafe {
        GetVolumeInformationW(
            &HSTRING::from(root),
            Some(&mut name),
            Some(&mut serial),
            Some(&mut maxcomp),
            Some(&mut flags),
            Some(&mut fsname),
        )
    };
    if ok.is_err() {
        return None;
    }
    let label = String::from_utf16_lossy(
        &name[..name.iter().position(|&c| c == 0).unwrap_or(name.len())],
    );
    let mut free = 0u64;
    let mut total = 0u64;
    let mut _totalfree = 0u64;
    unsafe {
        let _ = GetDiskFreeSpaceExW(
            &HSTRING::from(root),
            Some(&mut free),
            Some(&mut total),
            Some(&mut _totalfree),
        );
    }
    Some(json!({"label": label, "free": free, "total": total}))
}

#[cfg(windows)]
fn enum_drives() -> Vec<Value> {
    use windows::Win32::Storage::FileSystem::GetLogicalDrives;
    let mask = unsafe { GetLogicalDrives() };
    let mut out = Vec::new();
    for i in 0..26u8 {
        if mask & (1 << i) == 0 {
            continue;
        }
        let name = format!("{}:\\", (b'A' + i) as char);
        let dt = drive_type(&name);
        if dt != 3 && dt != 2 {
            continue; // только fixed/removable
        }
        if let Some(info) = volume_info(&name) {
            out.push(json!({
                "name": name,
                "label": info["label"],
                "free": info["free"],
                "total": info["total"],
            }));
        }
    }
    out
}

#[cfg(not(windows))]
fn enum_drives() -> Vec<Value> {
    Vec::new()
}
