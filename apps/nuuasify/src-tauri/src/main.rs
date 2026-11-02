mod account_store;
mod cli;
mod context_presenter;
mod control;
mod desktop;
mod desktop_notifications;
mod login;
mod native_service;
mod notification_model;
mod providers;
mod rules;
mod runtime;
mod service_models;
mod session;
mod storage;
mod tray;
mod workboard;

use desktop::Desktop;
use serde_json::json;
use std::path::PathBuf;
use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem},
    tray::TrayIconBuilder,
    Manager,
};
#[cfg(not(target_os = "macos"))]
use tauri_plugin_notification::NotificationExt;

// The smoke runner supplies its own private profile and script. These methods
// are unavailable during ordinary launches and cannot choose arbitrary paths.
pub(crate) fn test_directory() -> Result<PathBuf, String> {
    let directory = std::env::var_os("NUUASIFY_TEST_USER_DATA")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute());
    let script = std::env::var_os("NUUASIFY_TEST_SCRIPT")
        .map(PathBuf::from)
        .filter(|path| path.is_absolute());
    match (directory, script) {
        (Some(directory), Some(_)) => Ok(directory),
        _ => Err("허용하지 않은 요청이에요.".into()),
    }
}

fn main() {
    let mut args = std::env::args().skip(1);
    match args.next().as_deref() {
        Some("--storage") => {
            if let Err(error) = storage::run_storage(&args.next().unwrap_or_default()) {
                eprintln!("{error}");
                std::process::exit(1);
            }
            return;
        }
        Some("--install-cli") => {
            let result = std::env::current_exe()
                .ok()
                .and_then(|p| cli::app_path(&p))
                .ok_or("설치한 nuuasify 앱에서 CLI를 설치할 수 있어요.".to_owned())
                .and_then(|app| {
                    let mut bin = None;
                    let mut update_profile = true;
                    while let Some(flag) = args.next() {
                        match flag.as_str() {
                            "--no-path" => update_profile = false,
                            "--bin-dir" => {
                                let value = args.next().ok_or("CLI 설치 경로를 지정해 주세요.")?;
                                let path = PathBuf::from(value);
                                bin = Some(if path.is_absolute() {
                                    path
                                } else {
                                    std::env::current_dir()
                                        .map_err(|_| "현재 경로를 확인하지 못했어요.")?
                                        .join(path)
                                });
                            }
                            _ => return Err("지원하지 않는 CLI 설치 인수예요.".into()),
                        }
                    }
                    cli::install_options(&app, bin, update_profile)
                });
            match result {
                Ok(value) => println!("{}", json!({"ok":true,"result":value})),
                Err(error) => {
                    println!("{}", json!({"ok":false,"error":error}));
                    std::process::exit(1);
                }
            }
            return;
        }
        Some("--cli") => {
            let result = cli::run(args.collect());
            match result {
                Ok(code) => std::process::exit(code),
                Err(error) => {
                    eprintln!("{error}");
                    std::process::exit(1)
                }
            }
        }
        _ => {}
    }
    let mut builder = tauri::Builder::default();
    if test_directory().is_err() {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, args, _| {
            if !args.iter().any(|arg| arg == "--background") {
                desktop::show(app, None);
            }
        }));
    }
    // macOS uses our UNUserNotificationCenter adapter; the plugin injects an
    // unused renderer permission request that the desktop ACL does not expose.
    #[cfg(not(target_os = "macos"))]
    {
        builder = builder.plugin(tauri_plugin_notification::init());
    }
    let app = builder
        .plugin(
            tauri::plugin::Builder::<tauri::Wry, ()>::new("local-navigation")
                .on_navigation(|_, url| {
                    url.scheme() == "tauri" && url.host_str() == Some("localhost")
                })
                .build(),
        )
        .plugin(
            tauri_plugin_autostart::Builder::new()
                .app_name("nuuasify")
                .args(["--background"])
                .build(),
        )
        .invoke_handler(tauri::generate_handler![desktop::desktop_request])
        .on_page_load(|window, payload| {
            if let Ok(directory) = test_directory() {
                use std::io::Write;
                if let Ok(mut log) = std::fs::OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(directory.join("page-load.log"))
                {
                    let _ = writeln!(log, "{:?} {}", payload.event(), payload.url());
                }
            }
            if payload.event() == tauri::webview::PageLoadEvent::Finished
                && test_directory().is_ok()
            {
                if let Some(path) = std::env::var_os("NUUASIFY_TEST_SCRIPT") {
                    if let Ok(script) = std::fs::read_to_string(path) {
                        let _ = window.eval(&script);
                    }
                }
            }
        })
        .setup(|app| {
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);
            if let Some(window) = app.get_webview_window("main") {
                #[cfg(target_os = "macos")]
                window.with_webview(|webview| {
                    unsafe extern "C" {
                        fn nuuasify_configure_window(pointer: *mut std::ffi::c_void);
                    }
                    unsafe {
                        nuuasify_configure_window(webview.ns_window());
                    }
                })?;
            }
            let mut signals = signal_hook::iterator::Signals::new([libc::SIGTERM, libc::SIGINT])?;
            let signal_app = app.handle().clone();
            std::thread::spawn(move || {
                if signals.forever().next().is_some() {
                    signal_app.exit(0);
                }
            });
            let handle = app.handle().clone();
            let service = runtime::Runtime::spawn(move |frame| {
                let app = handle.clone();
                let _ = handle.run_on_main_thread(move || desktop::service_event(&app, frame));
            })?;
            let open = MenuItem::with_id(app, "open", "nuuasify 열기", true, None::<&str>)?;
            let hide_item = MenuItem::with_id(app, "hide", "nuuasify 숨기기", true, None::<&str>)?;
            let refresh = MenuItem::with_id(app, "refresh", "새로고침", true, None::<&str>)?;
            let keep = CheckMenuItem::with_id(
                app,
                "keep",
                "다른 창을 눌러도 유지",
                true,
                false,
                None::<&str>,
            )?;
            let login = CheckMenuItem::with_id(
                app,
                "login",
                "로그인 시 자동 실행",
                true,
                desktop::login_state(app.handle()),
                None::<&str>,
            )?;
            app.manage(Desktop::new(
                app.handle(),
                service,
                keep.clone(),
                login.clone(),
                !std::env::args().any(|arg| arg == "--background") && !login::was_opened_at_login(),
            ));
            let separator = PredefinedMenuItem::separator(app)?;
            let quit = MenuItem::with_id(app, "quit", "nuuasify 종료", true, None::<&str>)?;
            let menu = Menu::with_items(
                app,
                &[
                    &open, &hide_item, &refresh, &separator, &keep, &login, &quit,
                ],
            )?;
            TrayIconBuilder::with_id("main")
                .icon(tray::icon(0, true)?)
                .icon_as_template(false)
                .menu(&menu)
                .show_menu_on_left_click(false)
                .tooltip("nuuasify")
                .on_menu_event(desktop::menu_event)
                .on_tray_icon_event(desktop::tray_event)
                .build(app)?;
            #[cfg(not(target_os = "macos"))]
            {
                let handle = app.handle().clone();
                app.notification().on_action(move |action| {
                    if action.action_id() != "tap" && action.action_id() != "action" {
                        return;
                    }
                    let targets = action
                        .notification()
                        .and_then(|notification| notification.extra().get("targets"))
                        .cloned()
                        .unwrap_or(json!([]));
                    let app = handle.clone();
                    let _ = handle.run_on_main_thread(move || {
                        desktop::show(&app, Some(json!({"targets":targets})))
                    });
                })?;
            }
            Ok(())
        })
        .on_window_event(desktop::window_event)
        .build(tauri::generate_context!())
        .expect("nuuasify를 시작하지 못했어요");
    app.run(|app, event| match event {
        tauri::RunEvent::Exit => app.state::<Desktop>().stop(),
        tauri::RunEvent::Reopen { .. } => desktop::show(app, None),
        _ => {}
    });
}
