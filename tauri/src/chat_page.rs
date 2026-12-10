//! URL check shared by native chat clipboard and drag-and-drop entry points.

pub(crate) fn is_chat_url(url: &tauri::Url) -> bool {
    url.scheme() == "http"
        && url.host_str() == Some("127.0.0.1")
        && url.port() == Some(18790)
        && url.path() == "/"
}

#[cfg(test)]
mod tests {
    use super::is_chat_url;
    use tauri::Url;

    #[test]
    fn accepts_only_the_chat_endpoint_with_its_existing_query_and_fragment_rules() {
        for (raw, expected) in [
            ("http://127.0.0.1:18790/", true),
            ("http://127.0.0.1:18790/?key=example#connect", true),
            ("http://localhost:18790/", false),
            ("http://127.0.0.1:18789/", false),
            ("http://127.0.0.1:18790/settings", false),
            ("https://127.0.0.1:18790/", false),
        ] {
            assert_eq!(is_chat_url(&Url::parse(raw).unwrap()), expected, "{raw}");
        }
    }
}
