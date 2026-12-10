//! Clipboard writes for Linux webviews that do not expose the async clipboard API.
use base64::{engine::general_purpose::STANDARD, Engine};
use gtk::{gdk, Clipboard, TargetEntry, TargetFlags};
use tauri::{webview::Webview, Wry};

#[tauri::command]
pub fn copy_chat_response(
    webview: Webview<Wry>,
    text: String,
    image: Option<String>,
) -> Result<(), String> {
    if !crate::file_drop::is_chat_page(&webview) {
        return Err("Open the chat to copy a response.".into());
    }
    let clipboard = Clipboard::get(&gdk::SELECTION_CLIPBOARD);
    let Some(image) = image else {
        clipboard.set_text(&text);
        return Ok(());
    };
    let (header, data) = image.split_once(',').ok_or("Invalid image.")?;
    let mime = match header {
        "data:image/png;base64" => "image/png",
        "data:image/jpeg;base64" => "image/jpeg",
        "data:image/webp;base64" => "image/webp",
        _ => return Err("Unsupported clipboard image.".into()),
    };
    if data.len() > crate::MAX_ATTACHMENT_BYTES.div_ceil(3) * 4 {
        return Err("Image too large.".into());
    }
    let bytes = STANDARD.decode(data).map_err(|_| "Invalid image.")?;
    let mut targets = vec![TargetEntry::new(mime, TargetFlags::empty(), 0)];
    if !text.is_empty() {
        for kind in ["UTF8_STRING", "text/plain;charset=utf-8", "text/plain"] {
            targets.push(TargetEntry::new(kind, TargetFlags::empty(), 1));
        }
    }
    let written = clipboard.set_with_data(&targets, move |_, selection, info| {
        if info == 0 {
            selection.set(&gdk::Atom::intern(mime), 8, &bytes);
        } else {
            selection.set_text(&text);
        }
    });
    written
        .then_some(())
        .ok_or_else(|| "Clipboard unavailable.".into())
}
