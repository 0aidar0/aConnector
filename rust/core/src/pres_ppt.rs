use super::*;
use std::sync::mpsc;
use std::sync::Weak;
use windows::core::{BSTR, GUID, IUnknown, Interface, PCWSTR, VARIANT};
use windows::Win32::System::Com::{
    CLSIDFromProgID, CoInitializeEx, CoUninitialize, IDispatch,
    COINIT_APARTMENTTHREADED, DISPATCH_FLAGS, DISPATCH_METHOD,
    DISPATCH_PROPERTYGET, DISPATCH_PROPERTYPUT, DISPPARAMS, EXCEPINFO,
};
use windows::Win32::System::Ole::GetActiveObject;

// позднее связывание через IDispatch: PowerPoint может быть любой версии,
// поэтому вместо импорта типов Office вызываем методы по именам.

fn serr(e: windows::core::Error) -> String {
    e.to_string()
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

unsafe fn dispid(d: &IDispatch, name: &str) -> Result<i32, String> {
    let w = wide(name);
    let n = PCWSTR::from_raw(w.as_ptr());
    let mut id: i32 = 0;
    d.GetIDsOfNames(&GUID::zeroed(), &n, 1, 0x0409, &mut id)
        .map_err(serr)?;
    Ok(id)
}

// args передаются в обратном порядке (COM rgvarg: последний аргумент первым)
unsafe fn invoke(
    d: &IDispatch,
    name: &str,
    flags: DISPATCH_FLAGS,
    mut args: Vec<VARIANT>,
) -> Result<VARIANT, String> {
    let id = dispid(d, name)?;
    let params = DISPPARAMS {
        rgvarg: if args.is_empty() {
            std::ptr::null_mut()
        } else {
            args.as_mut_ptr()
        },
        rgdispidNamedArgs: std::ptr::null_mut(),
        cArgs: args.len() as u32,
        cNamedArgs: 0,
    };
    let mut res = VARIANT::new();
    let mut ex = EXCEPINFO::default();
    let mut argerr: u32 = 0;
    d.Invoke(
        id,
        &GUID::zeroed(),
        0x0409,
        flags,
        &params,
        Some(&mut res),
        Some(&mut ex),
        Some(&mut argerr),
    )
    .map_err(|e| {
        let desc = String::from_utf16_lossy(ex.bstrDescription.as_wide());
        if !desc.is_empty() {
            format!("{name}: {desc}")
        } else {
            format!("{name}: {e}")
        }
    })?;
    Ok(res)
}

unsafe fn prop_get(d: &IDispatch, n: &str) -> Result<VARIANT, String> {
    invoke(d, n, DISPATCH_PROPERTYGET, Vec::new())
}

unsafe fn prop_i(d: &IDispatch, n: &str) -> Option<i32> {
    prop_get(d, n).ok().and_then(|v| i32::try_from(&v).ok())
}

unsafe fn prop_s(d: &IDispatch, n: &str) -> Option<String> {
    prop_get(d, n)
        .ok()
        .and_then(|v| BSTR::try_from(&v).ok())
        .map(|b| String::from_utf16_lossy(b.as_wide()))
}

unsafe fn prop_d(d: &IDispatch, n: &str) -> Option<IDispatch> {
    prop_get(d, n)
        .ok()
        .and_then(|v| IUnknown::try_from(&v).ok())
        .and_then(|u| u.cast::<IDispatch>().ok())
}

unsafe fn callm(d: &IDispatch, n: &str) -> Result<(), String> {
    invoke(d, n, DISPATCH_METHOD, Vec::new()).map(|_| ())
}

unsafe fn calla(d: &IDispatch, n: &str, args: Vec<VARIANT>) -> Result<VARIANT, String> {
    invoke(d, n, DISPATCH_METHOD, args)
}

fn get_active(progid: &str) -> Result<IDispatch, String> {
    unsafe {
        let w = wide(progid);
        let clsid = CLSIDFromProgID(PCWSTR::from_raw(w.as_ptr())).map_err(serr)?;
        let mut unk: Option<IUnknown> = None;
        GetActiveObject(&clsid, None, &mut unk)
            .map_err(|_| "PowerPoint не запущен".to_string())?;
        unk.ok_or_else(|| "PowerPoint не запущен".to_string())?
            .cast::<IDispatch>()
            .map_err(serr)
    }
}

fn slideshow_running() -> bool {
    unsafe {
        let app = match get_active("PowerPoint.Application") {
            Ok(a) => a,
            Err(_) => return false,
        };
        match prop_d(&app, "SlideShowWindows") {
            Some(ssw) => prop_i(&ssw, "Count").unwrap_or(0) > 0,
            None => false,
        }
    }
}

// ---------- COM worker ----------

fn slide_show_view() -> Result<IDispatch, String> {
    unsafe {
        let app = get_active("PowerPoint.Application")?;
        let ssw = prop_d(&app, "SlideShowWindows").ok_or("нет SlideShowWindows")?;
        if prop_i(&ssw, "Count").unwrap_or(0) < 1 {
            return Err("слайд-шоу не запущено".into());
        }
        let w_v = calla(&ssw, "Item", vec![VARIANT::from(1i32)])?;
        let w = IUnknown::try_from(&w_v)
            .ok()
            .and_then(|u| u.cast::<IDispatch>().ok())
            .ok_or("нет SlideShowWindow")?;
        let view_v = prop_get(&w, "View")?;
        IUnknown::try_from(&view_v)
            .ok()
            .and_then(|u| u.cast::<IDispatch>().ok())
            .ok_or_else(|| "нет View".to_string())
    }
}

fn presentation() -> Option<IDispatch> {
    unsafe {
        let app = get_active("PowerPoint.Application").ok()?;
        prop_d(&app, "ActivePresentation")
    }
}

unsafe fn worker(
    cmd: &str,
    args: &[Value],
    _mon: i64,
    weak: Weak<PowerPointBackend>,
) -> Result<Value, String> {
    match cmd {
        "key" => {
            let k = args[0]["k"].as_str().unwrap_or("");
            match k {
                "start" | "start_here" => {
                    let app = get_active("PowerPoint.Application")?;
                    let pres =
                        prop_d(&app, "ActivePresentation").ok_or("нет презентации")?;
                    let sss =
                        prop_d(&pres, "SlideShowSettings").ok_or("нет SlideShowSettings")?;
                    if k == "start_here" {
                        if let Some(slide) = slide_show_view()
                            .ok()
                            .and_then(|v| prop_d(&v, "Slide"))
                            .and_then(|s| prop_i(&s, "SlideIndex"))
                        {
                            let _ = invoke(
                                &sss,
                                "StartingSlide",
                                DISPATCH_PROPERTYPUT,
                                vec![VARIANT::from(slide)],
                            );
                        }
                    }
                    callm(&sss, "Run")?;
                }
                _ => {
                    let view = slide_show_view()?;
                    match k {
                        "next" => callm(&view, "Next")?,
                        "prev" => callm(&view, "Previous")?,
                        "first" => callm(&view, "First")?,
                        "last" => callm(&view, "Last")?,
                        "end" => callm(&view, "Exit")?,
                        "black" | "white" => {
                            let want = if k == "black" { 3i32 } else { 4i32 };
                            let cur = prop_i(&view, "State").unwrap_or(1);
                            let newv = if cur == want { 1i32 } else { want };
                            invoke(
                                &view,
                                "State",
                                DISPATCH_PROPERTYPUT,
                                vec![VARIANT::from(newv)],
                            )?;
                        }
                        _ => return Err("bad key".into()),
                    }
                }
            }
            Ok(json!({"ok": true}))
        }
        "state" => {
            let app = get_active("PowerPoint.Application")?;
            let ssw = prop_d(&app, "SlideShowWindows").ok_or("слайд-шоу не запущено")?;
            if prop_i(&ssw, "Count").unwrap_or(0) < 1 {
                return Err("слайд-шоу не запущено".into());
            }
            let w_v = calla(&ssw, "Item", vec![VARIANT::from(1i32)])?;
            let w = IUnknown::try_from(&w_v)
                .ok()
                .and_then(|u| u.cast::<IDispatch>().ok())
                .ok_or("нет SlideShowWindow")?;
            let view_v = prop_get(&w, "View")?;
            let view = IUnknown::try_from(&view_v)
                .ok()
                .and_then(|u| u.cast::<IDispatch>().ok())
                .ok_or("нет View")?;
            // Slide бросает в конце показа — обрабатываем мягко
            let slide_d = prop_get(&view, "Slide")
                .ok()
                .and_then(|v| IUnknown::try_from(&v).ok())
                .and_then(|u| u.cast::<IDispatch>().ok());
            let (slide, notes) = match &slide_d {
                Some(s) => (prop_i(s, "SlideIndex").unwrap_or(0), notes_text(s)),
                None => (0, String::new()),
            };
            let pres = presentation();
            let (title, total, file) = match &pres {
                Some(p) => (
                    prop_s(p, "Name").unwrap_or_default(),
                    prop_d(p, "Slides")
                        .and_then(|s| prop_i(&s, "Count"))
                        .unwrap_or(0),
                    prop_s(p, "FullName").unwrap_or_default(),
                ),
                None => (String::new(), 0, String::new()),
            };
            let mut out = json!({
                "app": "powerpoint",
                "slide": slide,
                "total": total,
                "title": title,
                "notes": notes,
            });
            // миниатюры текущего и следующего слайдов
            if let (Some(p), Some(b)) = (&pres, weak.upgrade()) {
                if slide >= 1 {
                    if let Some(c) = thumb_b64(p, slide, &file, &b) {
                        out["cur"] = json!(c);
                    }
                    if total == 0 || slide + 1 <= total {
                        if let Some(n) = thumb_b64(p, slide + 1, &file, &b) {
                            out["next"] = json!(n);
                        }
                    }
                }
            }
            Ok(out)
        }
        _ => Err("bad cmd".into()),
    }
}

// текст заметок текущего слайда (NotesPage -> placeholders -> текст)
unsafe fn notes_text(slide: &IDispatch) -> String {
    let np = match prop_d(slide, "NotesPage") {
        Some(n) => n,
        None => return String::new(),
    };
    let shapes = match prop_d(&np, "Shapes") {
        Some(s) => s,
        None => return String::new(),
    };
    let ph = match prop_d(&shapes, "Placeholders") {
        Some(p) => p,
        None => return String::new(),
    };
    // Placeholders.Item(2) — тело заметок
    let item = match calla(&ph, "Item", vec![VARIANT::from(2i32)]) {
        Ok(v) => v,
        Err(_) => return String::new(),
    };
    let item = match IUnknown::try_from(&item)
        .ok()
        .and_then(|u| u.cast::<IDispatch>().ok())
    {
        Some(i) => i,
        None => return String::new(),
    };
    let tf = match prop_d(&item, "TextFrame") {
        Some(t) => t,
        None => return String::new(),
    };
    let tr = match prop_d(&tf, "TextRange") {
        Some(t) => t,
        None => return String::new(),
    };
    prop_s(&tr, "Text").unwrap_or_default()
}

// экспорт слайда в PNG 480x270 -> base64; кэш по (FullName, index)
unsafe fn thumb_b64(
    pres: &IDispatch,
    index: i32,
    file: &str,
    back: &PowerPointBackend,
) -> Option<String> {
    if index < 1 {
        return None;
    }
    let key = format!("{file}#{index}");
    if let Some(v) = back.thumbs.lock().unwrap().get(&key) {
        return Some(v.clone());
    }
    let slides = prop_d(pres, "Slides")?;
    let item = calla(&slides, "Item", vec![VARIANT::from(index as i32)]).ok()?;
    let slide = IUnknown::try_from(&item)
        .ok()?
        .cast::<IDispatch>()
        .ok()?;
    let tmp = std::env::temp_dir()
        .join(format!("aconn-{}-{}.png", std::process::id(), index));
    let path = tmp.to_string_lossy().to_string();
    let ok = calla(
        &slide,
        "Export",
        vec![
            VARIANT::from(270i32),
            VARIANT::from(480i32),
            VARIANT::from("PNG"),
            VARIANT::from(path.as_str()),
        ],
    )
    .is_ok();
    if !ok {
        return None;
    }
    let bytes = std::fs::read(&tmp).ok()?;
    let _ = std::fs::remove_file(&tmp);
    use base64::Engine;
    let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
    back.thumbs.lock().unwrap().insert(key, b64.clone());
    Some(b64)
}

// ---------- STA-поток: весь COM — только здесь ----------

type Job = (
    Box<dyn FnOnce() -> Result<Value, String> + Send>,
    mpsc::SyncSender<Result<Value, String>>,
);

struct ComThread {
    tx: mpsc::SyncSender<Job>,
}

impl ComThread {
    fn spawn() -> Self {
        let (tx, rx) = mpsc::sync_channel::<Job>(8);
        std::thread::spawn(move || unsafe {
            let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
            while let Ok((job, back)) = rx.recv() {
                let r = job();
                let _ = back.send(r);
            }
            CoUninitialize();
        });
        ComThread { tx }
    }
    fn run<F: FnOnce() -> Result<Value, String> + Send + 'static>(
        &self,
        f: F,
    ) -> Result<Value, String> {
        let (txb, rxb) = mpsc::sync_channel(0);
        self.tx
            .send((Box::new(f), txb))
            .map_err(|_| "com thread dead".to_string())?;
        rxb.recv().map_err(|_| "com thread dead".to_string())?
    }
}

// ---------- PowerPoint ----------

enum PptOp {
    Key(String),
    State,
}

pub struct PowerPointBackend {
    com: ComThread,
    thumbs: Mutex<HashMap<String, String>>, // (file,index) -> base64
    me: Mutex<Weak<PowerPointBackend>>,
    mon: Mutex<i64>,
}

impl PowerPointBackend {
    pub fn try_new() -> Option<Arc<Self>> {
        // бэкенд только если запущен показ PowerPoint; иначе — Keys
        let b = Arc::new(PowerPointBackend {
            com: ComThread::spawn(),
            thumbs: Mutex::new(HashMap::new()),
            me: Mutex::new(Weak::new()),
            mon: Mutex::new(-1),
        });
        *b.me.lock().unwrap() = Arc::downgrade(&b);
        let running = b
            .com
            .run(|| Ok(json!(slideshow_running())))
            .map(|v| v.as_bool().unwrap_or(false))
            .unwrap_or(false);
        if running {
            Some(b)
        } else {
            None
        }
    }

    fn send(&self, op: PptOp) -> Result<Value, String> {
        let weak = self.me.lock().unwrap().clone();
        let mon = *self.mon.lock().unwrap();
        match op {
            PptOp::Key(k) => self
                .com
                .run(move || unsafe { worker("key", &[json!({"k": k})], mon, weak) }),
            PptOp::State => self
                .com
                .run(move || unsafe { worker("state", &[], mon, weak) }),
        }
    }
}

impl PresBackend for PowerPointBackend {
    fn name(&self) -> &'static str {
        "powerpoint"
    }

    fn key(&self, k: &str) -> Result<(), String> {
        self.send(PptOp::Key(k.to_string())).map(|_| ())
    }

    fn state(&self) -> Result<PresState, String> {
        let v = self.send(PptOp::State)?;
        Ok(PresState {
            app: v["app"].as_str().unwrap_or("powerpoint").into(),
            slide: v["slide"].as_i64().unwrap_or(0),
            total: v["total"].as_i64().unwrap_or(0),
            title: v["title"].as_str().unwrap_or_default().into(),
            notes: v["notes"].as_str().unwrap_or_default().into(),
            cur: v["cur"].as_str().map(|s| s.to_string()),
            next: v["next"].as_str().map(|s| s.to_string()),
        })
    }

    fn monitor(&self) -> Option<i64> {
        let i = *self.mon.lock().unwrap();
        if i >= 0 {
            Some(i)
        } else {
            None
        }
    }
}

// ---------- тест IDispatch на встроенном COM-объекте ----------

#[cfg(test)]
mod tests {
    use super::*;
    use windows::Win32::System::Com::{CoCreateInstance, CLSCTX_ALL};

    // Scripting.Dictionary есть на любой Windows: проверяем позднее
    // связывание (CLSIDFromProgID -> CoCreateInstance -> IDispatch)
    #[test]
    fn idispatch_scripting_dictionary() {
        let t = ComThread::spawn();
        let r = t.run(|| unsafe {
            let w = wide("Scripting.Dictionary");
            let clsid = CLSIDFromProgID(PCWSTR::from_raw(w.as_ptr())).map_err(serr)?;
            let d: IDispatch =
                CoCreateInstance(&clsid, None::<&IUnknown>, CLSCTX_ALL).map_err(serr)?;
            // Add(key, item): args в обратном порядке
            calla(&d, "Add", vec![VARIANT::from(42i32), VARIANT::from("answer")])?;
            let cnt = prop_i(&d, "Count").ok_or("нет Count")?;
            assert_eq!(cnt, 1);
            let it = invoke(
                &d,
                "Item",
                DISPATCH_PROPERTYGET,
                vec![VARIANT::from("answer")],
            )?;
            let n = i32::try_from(&it).map_err(serr)?;
            assert_eq!(n, 42);
            Ok(json!({}))
        });
        assert!(r.is_ok(), "idispatch: {:?}", r.err());
    }
}
