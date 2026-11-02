fn main() {
    #[cfg(feature = "tauri-host")]
    tauri_host();
}

#[cfg(feature = "tauri-host")]
fn tauri_host() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        cc::Build::new()
            .file("notification-permission.m")
            .file("session-observer.m")
            .file("native-login.m")
            .file("native-notification.m")
            .flag("-fobjc-arc")
            .compile("notification_permission");
        // With a library target, Cargo applies rustc-link-lib to that library
        // only. The legacy host has its own modules, so explicitly link its
        // native adapters into the binary as well.
        let archive = std::path::PathBuf::from(std::env::var_os("OUT_DIR").unwrap())
            .join("libnotification_permission.a");
        println!("cargo:rustc-link-arg-bin=nuuasify={}", archive.display());
        for framework in [
            "Foundation",
            "AppKit",
            "UserNotifications",
            "WebKit",
            "ServiceManagement",
        ] {
            println!("cargo:rustc-link-lib=framework={framework}");
            println!("cargo:rustc-link-arg-bin=nuuasify=-Wl,-framework,{framework}");
        }
        println!("cargo:rerun-if-changed=notification-permission.m");
        println!("cargo:rerun-if-changed=session-observer.m");
        println!("cargo:rerun-if-changed=native-login.m");
        println!("cargo:rerun-if-changed=native-notification.m");
    }
    tauri_build::build()
}
