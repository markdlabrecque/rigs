//! A bare window on the page that `rig ui` serves. The URL comes from RIGS_APP_URL.

use tauri::{Url, WebviewUrl, WebviewWindowBuilder};

fn app_url() -> Result<Url, String> {
    let raw = std::env::var("RIGS_APP_URL")
        .map_err(|_| "RIGS_APP_URL is not set; give it the URL `rig ui` prints".to_string())?;
    Url::parse(&raw).map_err(|e| format!("RIGS_APP_URL is not a URL ({raw}): {e}"))
}

fn main() {
    let url = match app_url() {
        Ok(url) => url,
        Err(message) => {
            eprintln!("rigs-app: {message}");
            std::process::exit(2);
        }
    };
    tauri::Builder::default()
        .setup(move |app| {
            WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
                .title("Rigs")
                .inner_size(1200.0, 800.0)
                .build()?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Rigs");
}
