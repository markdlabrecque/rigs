//! A window on the page that `rig ui` serves. It starts the daemon, runs `rig ui` as a sidecar and kills it on exit.

use std::sync::Mutex;

use tauri::{Manager, RunEvent, Url, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_shell::{process::CommandChild, process::CommandEvent, ShellExt};

type Failure = Box<dyn std::error::Error>;

fn start(app: &tauri::App) -> Result<(), Failure> {
    let daemon = tauri::async_runtime::block_on(
        app.shell()
            .sidecar("rig")?
            .args(["daemon", "start"])
            .output(),
    )?;
    if !daemon.status.success() {
        eprint!("{}", String::from_utf8_lossy(&daemon.stderr));
        std::process::exit(1);
    }
    let (mut events, child) = app
        .shell()
        .sidecar("rig")?
        .args(["ui"])
        .env("RIGS_UI_PORT", "0")
        .spawn()?;
    app.manage(Mutex::new(Some(child)));
    let line = tauri::async_runtime::block_on(async {
        while let Some(event) = events.recv().await {
            if let CommandEvent::Stdout(bytes) = event {
                let text = String::from_utf8_lossy(&bytes).trim().to_string();
                if text.starts_with("rig ui: ") {
                    return Some(text);
                }
            }
        }
        None
    });
    let Some(line) = line else {
        return Err("`rig ui` exited without printing its URL".into());
    };
    println!("{line}");
    let url = Url::parse(line.trim_start_matches("rig ui: "))?;
    WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
        .title("Rigs")
        .inner_size(1200.0, 800.0)
        .build()?;
    Ok(())
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_shell::init())
        .setup(|app| start(app))
        .build(tauri::generate_context!())
        .expect("error while building Rigs")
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
