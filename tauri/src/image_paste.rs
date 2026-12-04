//! Forward image-only clipboard data after a native paste keystroke on Linux.
use base64::{engine::general_purpose::STANDARD, Engine};
use gtk::{gdk, glib, prelude::*};
use std::time::Duration;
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
