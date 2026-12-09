//! Write a jailed entry to the destination selected on this desktop.
use base64::{engine::general_purpose::STANDARD, Engine};
use std::io::Write;
use tauri::{webview::Webview, Wry};

use crate::file_drop::is_chat_page;

#[tauri::command]
pub async fn save_jail_entry(
    webview: Webview<Wry>,
    suggested_name: String,
    data: String,
) -> Result<Option<String>, String> {
    if !is_chat_page(&webview) {
        return Err("Open the chat to save a jailed entry.".into());
    }
    let name = suggested_name.rsplit(['/', '\\']).next().unwrap_or("entry");
    let mut dialog = rfd::AsyncFileDialog::new();
    if !name.trim().is_empty() && !matches!(name, "." | "..") {
        dialog = dialog.set_file_name(name);
    }
    let Some(file) = dialog.save_file().await else {
        return Ok(None);
    };
    if !is_chat_page(&webview) {
        return Err("The chat was closed before saving.".into());
    }
    let path = file.path().to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        let parent = path.parent().ok_or("Choose a file to save.")?;
        let bytes = STANDARD.decode(data).map_err(|_| "Invalid file content.")?;
        let mut staged = tempfile::NamedTempFile::new_in(parent).map_err(|e| e.to_string())?;
        staged.write_all(&bytes).map_err(|e| e.to_string())?;
        staged.as_file().sync_all().map_err(|e| e.to_string())?;
        staged.persist(&path).map_err(|e| e.to_string())?;
        Ok(Some(path.to_string_lossy().into_owned()))
    })
    .await
    .map_err(|e| e.to_string())?
}
