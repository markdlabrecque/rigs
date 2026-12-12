//! A window on the page that `crew ui` serves. It starts the daemon, runs `crew ui` as a sidecar and kills it on exit.

use std::sync::Mutex;

use tauri::{
    include_image,
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
    utils::config::BackgroundThrottlingPolicy,
    AppHandle, Emitter, Manager, RunEvent, Url, WebviewUrl, WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_shell::{process::CommandChild, process::CommandEvent, ShellExt};

type Failure = Box<dyn std::error::Error>;

fn start(app: &tauri::App) -> Result<(), Failure> {
    let daemon = tauri::async_runtime::block_on(
        app.shell()
            .sidecar("crew")?
            .args(["daemon", "start"])
            .output(),
    )?;
    if !daemon.status.success() {
        eprint!("{}", String::from_utf8_lossy(&daemon.stderr));
        std::process::exit(1);
    }
    let (mut events, child) = app
        .shell()
        .sidecar("crew")?
        .args(["ui"])
        .env("CREW_UI_PORT", "0")
        .spawn()?;
    app.manage(Mutex::new(Some(child)));
    let line = tauri::async_runtime::block_on(async {
        while let Some(event) = events.recv().await {
            if let CommandEvent::Stdout(bytes) = event {
                let text = String::from_utf8_lossy(&bytes).trim().to_string();
                if text.starts_with("crew ui: ") {
                    return Some(text);
                }
            }
        }
        None
    });
    let Some(line) = line else {
        return Err("`crew ui` exited without printing its URL".into());
    };
    println!("{line}");
    let url = Url::parse(line.trim_start_matches("crew ui: "))?;
    let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
        .title("Crew")
        .inner_size(1200.0, 800.0)
        .background_throttling(BackgroundThrottlingPolicy::Disabled)
        .build()?;
    let hidden = window.clone();
    window.on_window_event(move |event| {
        if let WindowEvent::CloseRequested { api, .. } = event {
            api.prevent_close();
            let _ = hidden.hide();
        }
    });
    let menu = Menu::with_items(
        app,
        &[
            &MenuItem::with_id(app, "open", "Open Crew", true, None::<&str>)?,
            &MenuItem::with_id(app, "jump", "Show what needs you", true, None::<&str>)?,
            &MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?,
        ],
    )?;
    TrayIconBuilder::with_id("main")
        .icon(include_image!("icons/icon.png"))
        .tooltip("Crew")
        .menu(&menu)
        .show_menu_on_left_click(true)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "quit" => app.exit(0),
            id => {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.unminimize();
                    let _ = window.set_focus();
                    if id == "jump" {
                        let _ = window.emit("crew://jump", ());
                    }
                }
            }
        })
        .build(app)?;
    Ok(())
}

#[tauri::command]
fn set_needs(app: AppHandle, needs: bool) -> Result<(), String> {
    let tray = app.tray_by_id("main").ok_or("no tray icon")?;
    let (icon, tooltip) = if needs {
        (include_image!("icons/attention.png"), "Crew: something needs you")
    } else {
        (include_image!("icons/icon.png"), "Crew")
    };
    tray.set_icon(Some(icon)).map_err(|e| e.to_string())?;
    tray.set_tooltip(Some(tooltip)).map_err(|e| e.to_string())
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_notification::init())
        .invoke_handler(tauri::generate_handler![set_needs])
        .setup(|app| start(app))
        .build(tauri::generate_context!())
        .expect("error while building Crew")
        .run(|app, event| {
            if let RunEvent::Exit = event {
                if let Some(child) = app
                    .state::<Mutex<Option<CommandChild>>>()
                    .lock()
                    .ok()
                    .and_then(|mut c| c.take())
                {
                    let _ = child.kill();
                }
            }
        });
}
