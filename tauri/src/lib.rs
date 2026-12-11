#[cfg(target_os = "linux")]
mod chat_clipboard;
pub(crate) const MAX_ATTACHMENT_BYTES: usize = 10 * 1024 * 1024;

mod chat_page;
mod file_drop;
mod health;
#[cfg(target_os = "linux")]
mod image_paste;
mod jail_save;
mod notifications;
mod session_key;
mod tray;
#[cfg(target_os = "linux")]
mod webview_recovery;
#[cfg(target_os = "linux")]
mod window_geometry;

use tauri::{image::Image, webview::NewWindowResponse, WebviewWindowBuilder};

/// Embedded HTML shown while the gateway is unreachable.
const CONNECTING_HTML: &str = r#"<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><title>Triggerfish Tidepool</title>
<style>
  body { margin:0; display:flex; align-items:center; justify-content:center;
         height:100vh; background:#0a0e17; color:#7ec8e3; font-family:system-ui; }
  .container { text-align:center; }
  h2 { font-weight:400; margin-bottom:0.5em; }
  p { color:#4a5568; font-size:0.9em; }
  .spinner { width:32px; height:32px; border:3px solid #1a2332;
             border-top-color:#7ec8e3; border-radius:50%;
             animation:spin 1s linear infinite; margin:1em auto; }
  @keyframes spin { to { transform:rotate(360deg); } }
</style>
</head>
<body>
  <div class="container">
    <div class="spinner"></div>
    <h2>Connecting to Triggerfish…</h2>
    <p>Waiting for the gateway on 127.0.0.1:18790</p>
  </div>
</body>
</html>"#;

/// Build and run the Tauri application.
pub fn run() {
    // GTK uses the program name for the Wayland toplevel's desktop entry.
    #[cfg(target_os = "linux")]
    gtk::glib::set_prgname(Some("dev.triggerfish.tidepool"));
    let builder = tauri::Builder::default();
    #[cfg(not(target_os = "linux"))]
    let builder = builder.on_webview_event(file_drop::handle);
    let window_state = tauri_plugin_window_state::Builder::new();
    #[cfg(target_os = "linux")]
    let window_state = window_state.skip_initial_state("main");
    let builder = builder
        .plugin(tauri_plugin_notification::init())
        .plugin(window_state.build())
        .invoke_handler(tauri::generate_handler![
            notifications::show_native_notification,
            file_drop::pick_chat_files,
            jail_save::save_jail_entry,
            #[cfg(target_os = "linux")]
            chat_clipboard::copy_chat_response,
        ])
        .setup(|app| {
            let config = app
                .config()
                .app
                .windows
                .iter()
                .find(|window| window.label == "main")
                .expect("main window configuration not found");
            let window = WebviewWindowBuilder::from_config(app, config)?;
            #[cfg(target_os = "linux")]
            let geometry = window_geometry::SavedGeometry::load(app.handle(), &config.label);
            #[cfg(target_os = "linux")]
            let window = {
                let builder = window.visible(false);
                match geometry.initial_size() {
                    Some((width, height)) => builder.inner_size(width, height),
                    None => builder,
                }
            };
            let window = window
                .on_new_window(|url, _| {
                    if matches!(url.scheme(), "http" | "https")
                        && url.username().is_empty()
                        && url.password().is_none()
                    {
                        std::thread::spawn(move || {
                            if open::that_detached(url.as_str()).is_err() {
                                eprintln!("Could not open the link in the default browser");
                            }
                        });
                    }
                    NewWindowResponse::Deny
                })
                .build()?;

            #[cfg(target_os = "linux")]
            {
                geometry.restore(&window, config)?;
                image_paste::connect(&window)?;
                file_drop::connect(&window)?;
                webview_recovery::connect(&window)?;
            }

            // Try to load the gateway URL with the session key.
            // If the key is unavailable, show the connecting page.
            match session_key::read_session_key() {
                Ok(key) => {
                    let url = format!("http://127.0.0.1:18790?key={}", key);
                    let js_url = serde_json::to_string(&url).unwrap_or_default();
                    window.eval(&format!(
                        "window.location.replace({})",
                        js_url
                    ))?;
                }
                Err(_) => {
                    window.eval(&format!(
                        "document.open(); document.write({}); document.close();",
                        serde_json::to_string(CONNECTING_HTML).unwrap_or_default()
                    ))?;
                }
            }

            let icon = Image::from_bytes(include_bytes!("../icons/icon.png"))?;
            window.set_icon(icon)?;

            // Set up the system tray.
            tray::create_tray(app)?;

            // Start the health poller for reconnection and tray status.
            let app_handle = app.handle().clone();
            health::spawn_health_poller(app_handle);

            Ok(())
        });

    builder
        .run(tauri::generate_context!())
        .expect("failed to run Triggerfish Tidepool");
}
