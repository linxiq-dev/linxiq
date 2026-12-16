//! Windows: the program's icon in Explorer, Start, 应用和功能 and the taskbar — linxiq's (brand/, make-icons.py).
fn main() {
    println!("cargo:rerun-if-changed=../brand/generated/linxiq.ico");
    #[cfg(windows)]
    {
        let manifest = std::path::PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
        let ico = manifest.parent().unwrap().join("brand").join("generated").join("linxiq.ico");
        let rc = std::path::PathBuf::from(std::env::var("OUT_DIR").unwrap()).join("icon.rc");
        std::fs::write(&rc, format!("1 ICON \"{}\"\n", ico.display().to_string().replace('\\', "\\\\"))).unwrap();
        embed_resource::compile(&rc, embed_resource::NONE).manifest_optional().unwrap();
    }
}
