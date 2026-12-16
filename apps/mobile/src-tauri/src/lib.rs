//! Android shell of the canonical web client (ADR 0027).
//!
//! The WebView gets no filesystem, dialog, updater or HTTP permission. It can
//! only configure one instance and send the closed Synapse request set; the
//! session token never leaves Rust.

#![forbid(unsafe_code)]

use synapse_instance_bridge::http::{SynapseRequest, SynapseResponse};
use synapse_instance_bridge::{InstanceBridge, TransportPolicy, remembered_session_path};
use tauri::{AppHandle, Manager, State, Url};

/// HTTPS only in release: on a phone any installed app can listen on a
/// loopback port. Debug builds also reach the development API forwarded by
/// `adb reverse`.
pub const TRANSPORT_POLICY: TransportPolicy = if cfg!(debug_assertions) {
    TransportPolicy::MobileDebug
} else {
    TransportPolicy::MobileRelease
};

/// The WebView only ever shows the app itself: a link in a decrypted note
/// must not load a page that could imitate the unlock screen (ADR 0027).
pub fn navigation_allowed(url: &Url) -> bool {
    match (url.scheme(), url.host_str()) {
        ("https", Some("tauri.localhost")) => url.port().is_none(),
        // `tauri android dev` serves the frontend from Vite.
        ("http", Some("127.0.0.1")) => cfg!(debug_assertions) && url.port() == Some(1421),
        _ => false,
    }
}

#[tauri::command]
fn set_instance_url(
    url: String,
    bridge: State<'_, InstanceBridge>,
    app: AppHandle,
) -> Result<String, String> {
    // App-private internal storage, excluded from backups and device
    // transfers by the manifest's data extraction rules.
    let store = app
        .path()
        .app_data_dir()
        .ok()
        .map(|dir| remembered_session_path(&dir));
    bridge.set_instance_url_with_session_store(url, store)
}

#[tauri::command]
async fn synapse_request(
    request: SynapseRequest,
    bridge: State<'_, InstanceBridge>,
) -> Result<SynapseResponse, String> {
    bridge.synapse_request(request).await
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(
            tauri::plugin::Builder::<tauri::Wry>::new("navigation-guard")
                .on_navigation(|_, url| navigation_allowed(url))
                .build(),
        )
        .manage(InstanceBridge::with_policy(TRANSPORT_POLICY))
        .invoke_handler(tauri::generate_handler![set_instance_url, synapse_request])
        .run(tauri::generate_context!())
        .expect("failed to run Synapse mobile application");
}

#[cfg(test)]
mod tests {
    use super::{InstanceBridge, TRANSPORT_POLICY, TransportPolicy, navigation_allowed};
    use tauri::Url;

    #[test]
    fn the_webview_never_leaves_the_app() {
        let allowed = |url: &str| navigation_allowed(&Url::parse(url).unwrap());
        assert!(allowed("https://tauri.localhost/"));
        assert!(allowed("https://tauri.localhost/vault?note=1"));
        for url in [
            "https://evil.example.test/",
            "http://tauri.localhost/",
            "https://tauri.localhost:444/",
            "https://tauri.localhost.evil.test/",
            "javascript:alert(1)",
            "data:text/html,<p>x</p>",
            "file:///data/data/com.borisdemay.synapse/",
            "http://127.0.0.1:3000/",
        ] {
            assert!(!allowed(url), "{url}");
        }
        assert_eq!(
            allowed("http://127.0.0.1:1421/"),
            cfg!(debug_assertions),
            "the Vite dev server only in debug builds"
        );
    }

    #[test]
    fn release_builds_accept_only_https() {
        let policy = if cfg!(debug_assertions) {
            TransportPolicy::MobileDebug
        } else {
            TransportPolicy::MobileRelease
        };
        assert_eq!(TRANSPORT_POLICY, policy);
        let bridge = InstanceBridge::with_policy(TransportPolicy::MobileRelease);
        assert!(
            bridge
                .set_instance_url("http://127.0.0.1:3000".into())
                .is_err()
        );
        assert!(
            bridge
                .set_instance_url("https://notes.example.test".into())
                .is_ok()
        );
    }
}
