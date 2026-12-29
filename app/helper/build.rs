fn main() {
    let manifest = if std::env::var("ACONN_ELEVATE").ok().as_deref() == Some("0") {
        "app.invoker.manifest"
    } else {
        "app.manifest"
    };
    println!("cargo:rerun-if-env-changed=ACONN_ELEVATE");
    println!("cargo:rerun-if-changed=app.manifest");
    println!("cargo:rerun-if-changed=app.invoker.manifest");
    if cfg!(windows) {
        // generate .rc referencing the chosen manifest
        let rc = std::path::Path::new(&std::env::var("OUT_DIR").unwrap()).join("app.rc");
        std::fs::write(&rc, format!("#define RT_MANIFEST 24\n1 RT_MANIFEST \"{}\"\n",
            std::fs::canonicalize(manifest).unwrap().to_string_lossy()
                .replace(r"\\?\", "").replace('\\', "/"))).unwrap();
        embed_resource::compile(rc, embed_resource::NONE).manifest_required().unwrap();
    }
}
