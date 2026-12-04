//! Forward clipboard formats WebKitGTK omits from paste events.
use base64::{engine::general_purpose::STANDARD, Engine};
use gtk::{gdk, glib, prelude::*};
use serde_json::{json, Value};
use std::{path::PathBuf, time::Duration};
use tauri::WebviewWindow;

const MAX_IMAGE_BYTES: usize = 10 * 1024 * 1024;

fn is_chat_origin(window: &WebviewWindow) -> bool {
    window.url().is_ok_and(|url| {
        url.scheme() == "http"
            && url.host_str() == Some("127.0.0.1")
            && url.port() == Some(18790)
            && url.path() == "/"
    })
}

fn send_files(window: &WebviewWindow, files: Result<Vec<Value>, &'static str>) {
    if !is_chat_origin(window) {
        return;
    }
    let detail = match files {
        Ok(files) => json!({ "files": files }),
        Err(error) => json!({ "error": error }),
    };
    let _ = window.eval(&format!(
        "window.dispatchEvent(new CustomEvent('tidepool-native-file-paste', {{ detail: {detail} }}));"
    ));
}

fn forward_clipboard_files(clipboard: &gtk::Clipboard, target: &WebviewWindow) -> bool {
    let Some(targets) = clipboard.wait_for_targets() else {
        return false;
    };
    let offers = |mime: &str| {
        targets
            .iter()
            .any(|atom| atom.name().as_str() == mime)
    };
    let paths: Vec<PathBuf> = if offers("text/uri-list") {
        clipboard
            .wait_for_uris()
            .iter()
            .filter_map(|uri| tauri::Url::parse(uri).ok()?.to_file_path().ok())
            .collect()
    } else if offers("x-special/gnome-copied-files") {
        clipboard
            .wait_for_contents(&gdk::Atom::intern("x-special/gnome-copied-files"))
            .map(|data| {
                String::from_utf8_lossy(&data.data())
                    .lines()
                    .skip(1)
                    .filter_map(|uri| tauri::Url::parse(uri).ok()?.to_file_path().ok())
                    .collect()
            })
            .unwrap_or_default()
    } else {
        Vec::new()
    };
    if !paths.is_empty() {
        let target = target.clone();
        tauri::async_runtime::spawn_blocking(move || {
            send_files(&target, crate::file_drop::read_files(paths))
        });
        return true;
    }
    for (mime, ext) in [
        ("application/pdf", "pdf"),
        (
            "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            "docx",
        ),
        (
            "application/vnd.openxmlformats-officedocument.presentationml.presentation",
            "pptx",
        ),
        (
            "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            "xlsx",
        ),
    ] {
        if !offers(mime) {
            continue;
        }
        let files = clipboard.wait_for_contents(&gdk::Atom::intern(mime))
            .filter(|data| (1..=MAX_IMAGE_BYTES as i32).contains(&data.length()))
            .map(|data| vec![json!({ "name": format!("clipboard.{ext}"), "data": STANDARD.encode(data.data()) })])
            .ok_or("Could not paste the document. Attachments can total up to 10 MB.");
        send_files(target, files);
        return true;
    }
    false
}

pub fn connect(window: &WebviewWindow) -> tauri::Result<()> {
    let native = window.gtk_window()?;
    let window = window.clone();
    native.connect_key_press_event(move |widget, event| {
        let modifiers = event.state();
        let shift = modifiers.contains(gdk::ModifierType::SHIFT_MASK);
        let control = modifiers.contains(gdk::ModifierType::CONTROL_MASK);
        let paste = (control && !shift
            && (event.keyval().to_lower() == gdk::keys::constants::v
                || gdk::Keymap::for_display(&widget.display()).is_some_and(|keymap| {
                    keymap.entries_for_keyval(*gdk::keys::constants::v)
                        .iter()
                        .any(|key| key.keycode() == u32::from(event.hardware_keycode()))
                })))
            || (shift && !control && event.keyval() == gdk::keys::constants::Insert);
        if paste
            && !modifiers.intersects(
                gdk::ModifierType::MOD1_MASK | gdk::ModifierType::SUPER_MASK,
            )
            && is_chat_origin(&window)
        {
            let clipboard =
                gtk::Clipboard::for_display(&widget.display(), &gdk::SELECTION_CLIPBOARD);
            let target = window.clone();
            // Let WebKit handle its normal paste before forwarding the image.
            glib::timeout_add_local_once(Duration::from_millis(100), move || {
                if forward_clipboard_files(&clipboard, &target) { return; }
                clipboard.request_image(move |_, image| {
                    let Some(image) = image else { return };
                    let data = if image.byte_length() <= MAX_IMAGE_BYTES * 4 {
                        image
                            .save_to_bufferv("png", &[])
                            .ok()
                            .filter(|png| png.len() <= MAX_IMAGE_BYTES)
                            .map(|png| STANDARD.encode(png))
                    } else {
                        None
                    };
                    if !is_chat_origin(&target) {
                        return;
                    }
                    if let Ok(data) = serde_json::to_string(&data) {
                        let _ = target.eval(&format!(
                            "window.dispatchEvent(new CustomEvent('tidepool-native-image-paste', {{ detail: {data} }}));"
                        ));
                    }
                });
            });
        }
        glib::Propagation::Proceed
    });
    Ok(())
}
