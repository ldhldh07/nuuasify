fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        cc::Build::new()
            .file("notification-permission.m")
            .file("session-observer.m")
            .file("native-login.m")
            .file("native-notification.m")
            .flag("-fobjc-arc")
            .compile("notification_permission");
        println!("cargo:rustc-link-lib=framework=Foundation");
        println!("cargo:rustc-link-lib=framework=AppKit");
        println!("cargo:rustc-link-lib=framework=UserNotifications");
        println!("cargo:rustc-link-lib=framework=WebKit");
        println!("cargo:rustc-link-lib=framework=ServiceManagement");
        println!("cargo:rerun-if-changed=notification-permission.m");
        println!("cargo:rerun-if-changed=session-observer.m");
        println!("cargo:rerun-if-changed=native-login.m");
        println!("cargo:rerun-if-changed=native-notification.m");
    }
    tauri_build::build()
}
