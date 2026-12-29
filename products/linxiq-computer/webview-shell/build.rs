//! Windows: embed linxiq's icon (brand/generated/linxiq.ico) into linxiq-webview-shell.exe
//! so Explorer, Start, Alt+Tab and the taskbar display the linxiq brand icon.
fn main() {
    println!("cargo:rerun-if-changed=../brand/generated/linxiq.ico");
    #[cfg(windows)]
    {
        let manifest = std::path::PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
        let ico = manifest
            .parent()
            .unwrap()
            .join("brand")
            .join("generated")
            .join("linxiq.ico");
        let rc = std::path::PathBuf::from(std::env::var("OUT_DIR").unwrap()).join("icon.rc");
        std::fs::write(
            &rc,
            format!("1 ICON \"{}\"\n", ico.display().to_string().replace('\\', "\\\\")),
        )
        .unwrap();
        embed_resource::compile(&rc, embed_resource::NONE)
            .manifest_optional()
            .unwrap();
    }
}
