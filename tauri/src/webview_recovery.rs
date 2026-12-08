use std::{
    cell::Cell,
    time::{Duration, Instant},
};

use gtk::glib::{self, prelude::ObjectExt};
use tauri::{Url, WebviewWindow};
use webkit2gtk::WebViewExt;

use crate::session_key;

pub fn connect(window: &WebviewWindow) -> tauri::Result<()> {
    window.with_webview(|platform| {
        let last_reload = Cell::new(None::<Instant>);
        platform
            .inner()
            .connect_web_process_terminated(move |view, reason| {
                eprintln!("Tidepool web process terminated: {reason:?}");
                let now = Instant::now();
                if last_reload
                    .get()
                    .is_some_and(|last| now.duration_since(last) < Duration::from_secs(3))
                {
                    return;
                }
                last_reload.set(Some(now));
                let view = view.downgrade();
                glib::idle_add_local_once(move || {
                    let Some(view) = view.upgrade() else { return };
                    let Ok(key) = session_key::read_session_key() else {
                        view.reload();
                        return;
                    };
                    let mut url =
                        Url::parse("http://127.0.0.1:18790/").expect("valid Tidepool URL");
                    if let Some(previous) = view.uri().and_then(|uri| Url::parse(&uri).ok()) {
                        url.set_fragment(previous.fragment());
                    }
                    url.query_pairs_mut()
                        .append_pair("key", &key)
                        .append_pair("canvasRecovery", "1");
                    view.load_uri(url.as_str());
                });
            });
    })
}
