use std::env;
use std::path::PathBuf;
use std::process::Command;

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    println!("cargo:rerun-if-changed=src/macos_shim.c");

    let target_os = env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    if target_os != "macos" {
        return;
    }

    let out_dir = PathBuf::from(env::var("OUT_DIR").expect("OUT_DIR missing"));
    let obj_path = out_dir.join("macos_shim.o");
    let lib_path = out_dir.join("libpanedeck_macos_shim.a");

    let cc = env::var("CC").unwrap_or_else(|_| "clang".to_string());
    let target_arch = env::var("CARGO_CFG_TARGET_ARCH").unwrap_or_default();

    let mut cmd = Command::new(&cc);
    cmd.args(["-O2", "-Wall", "-Wextra", "-fPIC", "-c"]);
    if target_arch == "aarch64" {
        cmd.args(["-arch", "arm64"]);
    } else if target_arch == "x86_64" {
        cmd.args(["-arch", "x86_64"]);
    }
    cmd.arg("src/macos_shim.c").arg("-o").arg(&obj_path);

    let status = cmd
        .status()
        .unwrap_or_else(|e| panic!("failed to spawn C compiler `{cc}` for macos_shim.c: {e}"));
    assert!(
        status.success(),
        "failed to compile src/macos_shim.c with {cc}"
    );

    let ar = env::var("AR").unwrap_or_else(|_| "ar".to_string());
    let ar_status = Command::new(&ar)
        .arg("rcs")
        .arg(&lib_path)
        .arg(&obj_path)
        .status()
        .unwrap_or_else(|e| panic!("failed to spawn archiver `{ar}`: {e}"));
    assert!(ar_status.success(), "failed to archive macos_shim.o");

    println!("cargo:rustc-link-search=native={}", out_dir.display());
    println!("cargo:rustc-link-lib=static=panedeck_macos_shim");
    println!("cargo:rustc-link-lib=framework=CoreFoundation");
    println!("cargo:rustc-link-lib=framework=IOKit");
    println!("cargo:rustc-link-lib=framework=CoreGraphics");
    println!("cargo:rustc-link-lib=framework=CoreAudio");
}
