//! Forward files from a native drop to the local chat page.
use base64::{engine::general_purpose::STANDARD, Engine};
use serde_json::{json, Value};
use std::{
    fs::File,
    io::Read,
    path::PathBuf,
    sync::atomic::{AtomicU64, Ordering},
};
use tauri::{webview::Webview, Wry};
#[cfg(not(target_os = "linux"))]
use tauri::{DragDropEvent, WebviewEvent};

const MAX_BYTES: usize = 10 * 1024 * 1024;
const MAX_FILES: usize = 16;
static NEXT_DROP: AtomicU64 = AtomicU64::new(1);

fn is_chat_page(webview: &Webview<Wry>) -> bool {
    webview.label() == "main"
        && webview.url().is_ok_and(|url| {
            url.scheme() == "http"
                && url.host_str() == Some("127.0.0.1")
                && url.port() == Some(18790)
                && url.path() == "/"
        })
}

fn dispatch(webview: &Webview<Wry>, detail: Value) {
    if !is_chat_page(webview) {
        return;
    }
    let _ = webview.eval(format!(
        "window.dispatchEvent(new CustomEvent('tidepool-native-file-drop', {{detail:{detail}}}));"
    ));
}

fn read_files(paths: Vec<PathBuf>) -> Result<Vec<Value>, &'static str> {
    const LIMIT: &str = "Attach up to 16 files totaling 10 MB per message.";
    const UNREADABLE: &str = "Could not read the dropped files.";
    if paths.len() > MAX_FILES {
        return Err(LIMIT);
    }
    let mut remaining = MAX_BYTES;
    let mut files = Vec::with_capacity(paths.len());
    for path in paths {
        let name = path
            .file_name()
            .and_then(|name| name.to_str())
            .ok_or(UNREADABLE)?;
        if !path.is_absolute() || !path.metadata().is_ok_and(|info| info.is_file()) {
            return Err("Choose regular files to attach.");
        }
        let file = File::open(&path).map_err(|_| UNREADABLE)?;
        let metadata = file.metadata().map_err(|_| UNREADABLE)?;
        if !metadata.is_file() {
            return Err("Choose regular files to attach.");
        }
        if metadata.len() > remaining as u64 {
            return Err(LIMIT);
        }
        let mut bytes = Vec::with_capacity(metadata.len() as usize);
        file.take(remaining as u64 + 1)
            .read_to_end(&mut bytes)
            .map_err(|_| UNREADABLE)?;
        if bytes.len() > remaining {
            return Err(LIMIT);
        }
        remaining -= bytes.len();
        files.push(json!({ "name": name, "origin": path.canonicalize().map_err(|_| UNREADABLE)?, "data": STANDARD.encode(bytes) }));
    }
    Ok(files)
}

fn begin_drop(webview: &Webview<Wry>, paths: Vec<PathBuf>) {
    if paths.is_empty() || !is_chat_page(webview) {
        return;
    }
    let id = NEXT_DROP.fetch_add(1, Ordering::Relaxed);
    dispatch(webview, json!({ "phase": "start", "id": id }));
    let webview = webview.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let detail = match read_files(paths) {
            Ok(files) => json!({ "phase": "finish", "id": id, "files": files }),
            Err(error) => json!({ "phase": "finish", "id": id, "error": error }),
        };
        dispatch(&webview, detail);
    });
}

#[cfg(not(target_os = "linux"))]
pub fn handle(webview: &Webview<Wry>, event: &WebviewEvent) {
    match event {
        WebviewEvent::DragDrop(DragDropEvent::Enter { .. }) => {
            dispatch(webview, json!({ "phase": "enter" }));
        }
        WebviewEvent::DragDrop(DragDropEvent::Leave) => {
            dispatch(webview, json!({ "phase": "leave" }));
        }
        WebviewEvent::DragDrop(DragDropEvent::Drop { paths, .. }) => {
            begin_drop(webview, paths.clone());
        }
        _ => {}
    }
}

#[cfg(target_os = "linux")]
pub fn connect(window: &tauri::WebviewWindow) -> tauri::Result<()> {
    use gtk::{gdk, prelude::*};
    const URI_TARGET: u32 = 913;
    let webview = window.as_ref().clone();
    window.with_webview(move |platform| {
        let widget = platform.inner();
        // WebKitGTK exposes a file manager's URI list to the page as links.
        // Receive the local paths through GTK before WebKit navigates to them.
        widget.drag_dest_set(
            gtk::DestDefaults::ALL,
            &[gtk::TargetEntry::new(
                "text/uri-list",
                gtk::TargetFlags::empty(),
                URI_TARGET,
            )],
            gdk::DragAction::COPY,
        );
        let target = webview.clone();
        widget.connect_drag_data_received(move |widget, _, _, _, data, info, _| {
            if info != URI_TARGET {
                return;
            }
            widget.stop_signal_emission_by_name("drag-data-received");
            let paths = data
                .uris()
                .iter()
                .filter_map(|uri| tauri::Url::parse(uri).ok()?.to_file_path().ok())
                .collect();
            begin_drop(&target, paths);
        });
        widget.connect_drag_leave(move |_, _, _| {
            dispatch(&webview, json!({ "phase": "leave" }));
        });
    })
}

#[tauri::command]
pub async fn pick_chat_files(webview: Webview<Wry>) -> Result<Vec<Value>, String> {
    if !is_chat_page(&webview) {
        return Err("Open the chat to select files.".into());
    }
    let Some(selection) = rfd::AsyncFileDialog::new().pick_files().await else {
        return Ok(Vec::new());
    };
    let paths = selection.into_iter().map(|file| file.path().to_owned()).collect();
    tauri::async_runtime::spawn_blocking(move || read_files(paths)).await
        .map_err(|_| "File selection failed.".to_string())?
        .map_err(String::from)
}
