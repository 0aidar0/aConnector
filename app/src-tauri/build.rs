fn main() {
    // ACONN_ELEVATE=0 -> asInvoker manifest (test builds); default requireAdministrator
    let manifest = if std::env::var("ACONN_ELEVATE").ok().as_deref() == Some("0") {
        "app.invoker.manifest"
    } else {
        "app.manifest"
    };
    println!("cargo:rerun-if-env-changed=ACONN_ELEVATE");
    println!("cargo:rerun-if-env-changed=GITHUB_REPOSITORY");
    println!("cargo:rerun-if-changed=app.manifest");
    println!("cargo:rerun-if-changed=app.invoker.manifest");

    // Адрес страницы релизов подставляется в приложение при сборке (CI: GITHUB_REPOSITORY=owner/repo).
    if let Ok(repo) = std::env::var("GITHUB_REPOSITORY") {
        let repo = repo.trim_matches('/');
        if !repo.is_empty() {
            println!(
                "cargo:rustc-env=ACONN_RELEASES_URL=https://github.com/{}/releases/latest",
                repo
            );
        }
    }

    let mut attrs = tauri_build::Attributes::new();
    if cfg!(windows) {
        attrs = attrs.windows_attributes(
            tauri_build::WindowsAttributes::new().app_manifest(
                std::fs::read_to_string(manifest).expect("manifest missing"),
            ),
        );
    }
    tauri_build::try_build(attrs).expect("tauri build");
}
