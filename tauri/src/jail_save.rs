//! Native Save As destination for jailed chat content.
use tauri::{webview::Webview, Wry};

use crate::file_drop::is_chat_page;

/// Open the native Save As selector and return the chosen path.
///
/// The gateway writes the jailed entry to this path; the selector only
/// chooses the destination, so the model never decides where content
/// lands. Cancelling returns an error the client shows as a notice.
#[tauri::command]
pub async fn pick_save_location(
    webview: Webview<Wry>,
    suggested_name: Option<String>,
) -> Result<String, String> {
    if !is_chat_page(&webview) {
        return Err("Open the chat to save a jailed entry.".into());
    }
    let mut dialog = rfd::AsyncFileDialog::new();
    if let Some(name) = suggested_name.filter(|name| !name.trim().is_empty()) {
        dialog = dialog.set_file_name(name);
    }
    let Some(file) = dialog.save_file().await else {
        return Err("Save cancelled.".into());
    };
    Ok(file.path().to_string_lossy().into_owned())
}