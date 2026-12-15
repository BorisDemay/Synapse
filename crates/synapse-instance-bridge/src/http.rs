use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use reqwest::StatusCode;
use reqwest::header::{CONTENT_TYPE, COOKIE, HeaderMap, HeaderValue, ORIGIN, SET_COOKIE};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use synapse_core::VaultId;
use synapse_protocol::v1::{EncryptedPushOperation, PullRequest, SyncCursor};
use url::Url;

#[derive(Debug, Deserialize, Serialize)]
pub struct SessionInfo {
    pub user_id: String,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct SessionListItem {
    pub created_at: String,
    pub current: bool,
    pub id: String,
}

#[derive(Debug, Deserialize, Serialize)]
pub struct SessionList {
    pub email: String,
    pub sessions: Vec<SessionListItem>,
}

/// Closed request set exposed to the native webviews.  This deliberately is
/// not a generic HTTP proxy: every variant maps to one documented Synapse API
/// operation and credentials remain in this Rust process.
#[derive(Debug, Deserialize, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum SynapseRequest {
    Session,
    PublicSignup,
    StorageHealth,
    Signup {
        body: SignupBody,
    },
    Login {
        body: LoginBody,
    },
    Logout,
    ChangePassword {
        body: ChangePasswordBody,
    },
    Sessions,
    RevokeOtherSessions,
    RevokeSession {
        session_id: String,
    },
    DeleteAccount {
        body: DeleteAccountBody,
    },
    ListVaults,
    CreateVault,
    GetEnvelope {
        vault_id: String,
    },
    PutEnvelope {
        vault_id: String,
        body: EnvelopeBody,
    },
    Pull {
        vault_id: String,
        query: String,
    },
    Push {
        vault_id: String,
        body: EncryptedPushOperation,
    },
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct LoginBody {
    email: String,
    password: String,
    #[serde(default)]
    remember_device: bool,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct SignupBody {
    email: String,
    invitation_token: Option<String>,
    password: String,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct ChangePasswordBody {
    current_password: String,
    new_password: String,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct DeleteAccountBody {
    password: String,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct EnvelopeBody {
    bytes: Vec<u8>,
}

#[derive(Debug, Serialize)]
pub struct SynapseResponse {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub body: Option<serde_json::Value>,
    pub status: u16,
}

/// Which instance URLs a native shell may reach.
///
/// The policy is enforced here, in Rust: Android's network security config
/// governs the WebView and Java stacks, not this `reqwest` client.
/// There is no default: each shell names its policy explicitly.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum TransportPolicy {
    /// HTTPS, or plain HTTP to `localhost` or `127.0.0.1` for a local instance.
    Desktop,
    /// HTTPS only: on a phone, any installed app can listen on a loopback
    /// port and would receive credentials and serve forged envelopes.
    MobileRelease,
    /// HTTPS, or exactly `http://127.0.0.1:3000`, the development API that
    /// `adb reverse` forwards from the workstation.
    MobileDebug,
}

impl TransportPolicy {
    fn check(self, base: &Url) -> Result<(), String> {
        if base.scheme() == "https" {
            return Ok(());
        }
        let host = base.host_str().unwrap_or_default();
        let http = base.scheme() == "http";
        match self {
            Self::Desktop if http && (host == "127.0.0.1" || host == "localhost") => Ok(()),
            Self::Desktop => Err("instance url must be https (or http on localhost)".to_owned()),
            Self::MobileDebug
                if http
                    && host == "127.0.0.1"
                    && base.port() == Some(3000)
                    && base.path() == "/" =>
            {
                Ok(())
            }
            Self::MobileDebug | Self::MobileRelease => Err("instance url must be https".to_owned()),
        }
    }
}

pub struct InstanceClient {
    client: reqwest::Client,
    base: Url,
    session: Mutex<Option<String>>,
    session_store: Option<PathBuf>,
}

impl InstanceClient {
    pub fn connect(raw: &str) -> Result<Self, String> {
        Self::connect_with_session_store(raw, None)
    }

    pub fn connect_with_session_store(raw: &str, store: Option<PathBuf>) -> Result<Self, String> {
        Self::connect_with_policy(raw, store, TransportPolicy::Desktop)
    }

    pub fn connect_with_policy(
        raw: &str,
        store: Option<PathBuf>,
        policy: TransportPolicy,
    ) -> Result<Self, String> {
        let base = Url::parse(raw.trim()).map_err(|_| "invalid instance url".to_owned())?;
        if !base.username().is_empty()
            || base.password().is_some()
            || base.query().is_some()
            || base.fragment().is_some()
            || base.host_str().is_none()
        {
            return Err("invalid instance url".into());
        }
        policy.check(&base)?;
        let origin = base.origin().ascii_serialization();
        let store = store.map(|path| {
            // Legacy unbound tokens are never reused. Each origin owns its file,
            // so a delayed response from another instance cannot erase it.
            forget_remembered_session(Some(&path));
            path.with_extension(format!(
                "{}.json",
                synapse_core::ContentHash::from_bytes(origin.as_bytes())
            ))
        });
        let restored = store
            .as_deref()
            .and_then(|path| load_remembered_session(path, &origin));
        Ok(Self {
            client: reqwest::Client::builder()
                .redirect(reqwest::redirect::Policy::none())
                .connect_timeout(Duration::from_secs(5))
                .timeout(Duration::from_secs(20))
                .build()
                .map_err(|_| "unable to build http client".to_owned())?,
            base,
            session: Mutex::new(restored),
            session_store: store,
        })
    }

    pub fn origin(&self) -> String {
        let mut origin = format!(
            "{}://{}",
            self.base.scheme(),
            self.base.host_str().unwrap_or("")
        );
        if let Some(port) = self.base.port() {
            origin.push(':');
            origin.push_str(&port.to_string());
        }
        origin
    }

    pub fn clear_session(&self) {
        if let Ok(mut session) = self.session.lock() {
            *session = None;
        }
        forget_remembered_session(self.session_store.as_deref());
    }

    fn persist_current_session(&self) {
        let Some(path) = self.session_store.as_deref() else {
            return;
        };
        let Ok(guard) = self.session.lock() else {
            return;
        };
        if let Some(token) = guard.as_deref() {
            let _ =
                persist_remembered_session(path, &self.base.origin().ascii_serialization(), token);
        }
    }

    fn cookie_header(&self) -> Option<String> {
        self.session
            .lock()
            .ok()
            .and_then(|session| session.clone())
            .map(|token| format!("session={token}"))
    }

    fn capture_session(&self, headers: &HeaderMap) {
        let Some(value) = headers
            .get(SET_COOKIE)
            .and_then(|value| value.to_str().ok())
        else {
            return;
        };
        let Some(token) = value
            .split(';')
            .next()
            .and_then(|part| part.strip_prefix("session="))
        else {
            return;
        };
        if token.is_empty() {
            self.clear_session();
            return;
        }
        if let Ok(mut session) = self.session.lock() {
            *session = Some(token.to_owned());
        }
    }

    fn headers(&self, json: bool, csrf: bool) -> HeaderMap {
        let mut headers = HeaderMap::new();
        if json {
            headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        }
        if csrf && let Ok(origin) = HeaderValue::from_str(&self.origin()) {
            headers.insert(ORIGIN, origin);
        }
        if let Some(cookie) = self.cookie_header()
            && let Ok(value) = HeaderValue::from_str(&cookie)
        {
            headers.insert(COOKIE, value);
        }
        headers
    }

    fn join(&self, path: &str) -> Result<Url, String> {
        self.base
            .join(path.trim_start_matches('/'))
            .map_err(|_| "invalid instance url".to_owned())
    }

    async fn send(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<&[u8]>,
        json: bool,
        csrf: bool,
    ) -> Result<reqwest::Response, String> {
        let url = self.join(path)?;
        let body = body.map(ToOwned::to_owned);
        for attempt in 0..4 {
            let mut request = self
                .client
                .request(method.clone(), url.clone())
                .headers(self.headers(json, csrf));
            if let Some(body) = body.as_deref() {
                request = request.body(body.to_owned());
            }
            match request.send().await {
                Ok(response) => {
                    self.capture_session(response.headers());
                    return Ok(response);
                }
                Err(_) if attempt < 3 => {
                    tokio::time::sleep(Duration::from_millis(150 * (attempt + 1))).await;
                }
                Err(_) => return Err("instance is unreachable".to_owned()),
            }
        }
        Err("instance is unreachable".to_owned())
    }

    async fn send_json<T: Serialize>(
        &self,
        method: reqwest::Method,
        path: &str,
        body: &T,
        csrf: bool,
    ) -> Result<reqwest::Response, String> {
        let bytes = serde_json::to_vec(body).map_err(|_| "unable to encode request".to_owned())?;
        self.send(method, path, Some(&bytes), true, csrf).await
    }

    async fn relay(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<&[u8]>,
        json: bool,
        csrf: bool,
    ) -> Result<SynapseResponse, String> {
        let response = self.send(method, path, body, json, csrf).await?;
        let status = response.status().as_u16();
        let bytes = response
            .bytes()
            .await
            .map_err(|_| "instance returned an invalid body".to_owned())?;
        let body = if bytes.is_empty() {
            None
        } else {
            Some(
                serde_json::from_slice(&bytes)
                    .map_err(|_| "instance returned an invalid body".to_owned())?,
            )
        };
        Ok(SynapseResponse { body, status })
    }

    async fn relay_json<T: Serialize>(
        &self,
        method: reqwest::Method,
        path: &str,
        body: &T,
        csrf: bool,
    ) -> Result<SynapseResponse, String> {
        let bytes = serde_json::to_vec(body).map_err(|_| "unable to encode request".to_owned())?;
        self.relay(method, path, Some(&bytes), true, csrf).await
    }

    /// Execute the closed API contract used by the shared Vue client.
    ///
    /// Keeping this mapping here avoids granting the webview an arbitrary
    /// network primitive while preserving the web client's response semantics.
    pub async fn bridge_request(&self, request: SynapseRequest) -> Result<SynapseResponse, String> {
        match request {
            SynapseRequest::Session => {
                self.relay(reqwest::Method::GET, "v1/session", None, false, false)
                    .await
            }
            SynapseRequest::PublicSignup => {
                self.relay(reqwest::Method::GET, "auth/signup", None, false, false)
                    .await
            }
            SynapseRequest::StorageHealth => {
                self.relay(reqwest::Method::GET, "health/storage", None, false, false)
                    .await
            }
            SynapseRequest::Signup { body } => {
                self.relay_json(reqwest::Method::POST, "auth/signup", &body, false)
                    .await
            }
            SynapseRequest::Login { body } => {
                let remember = body.remember_device;
                let response = self
                    .relay_json(reqwest::Method::POST, "auth/login", &body, false)
                    .await?;
                if response.status == 204 {
                    if remember {
                        self.persist_current_session();
                    } else {
                        forget_remembered_session(self.session_store.as_deref());
                    }
                }
                Ok(response)
            }
            SynapseRequest::Logout => {
                let response = self
                    .relay(reqwest::Method::POST, "auth/logout", None, false, true)
                    .await;
                self.clear_session();
                response
            }
            SynapseRequest::ChangePassword { body } => {
                self.relay_json(reqwest::Method::POST, "auth/password", &body, true)
                    .await
            }
            SynapseRequest::Sessions => {
                self.relay(reqwest::Method::GET, "auth/sessions", None, false, false)
                    .await
            }
            SynapseRequest::RevokeOtherSessions => {
                self.relay(
                    reqwest::Method::POST,
                    "auth/sessions/revoke-others",
                    None,
                    false,
                    true,
                )
                .await
            }
            SynapseRequest::RevokeSession { session_id } => {
                if !is_uuid(&session_id) {
                    return Err("invalid session id".to_owned());
                }
                self.relay(
                    reqwest::Method::POST,
                    &format!("auth/sessions/{session_id}/revoke"),
                    None,
                    false,
                    true,
                )
                .await
            }
            SynapseRequest::DeleteAccount { body } => {
                let response = self
                    .relay_json(reqwest::Method::POST, "auth/account/delete", &body, true)
                    .await;
                self.clear_session();
                response
            }
            SynapseRequest::ListVaults => {
                self.relay(reqwest::Method::GET, "v1/vaults", None, false, false)
                    .await
            }
            SynapseRequest::CreateVault => {
                self.relay_json(
                    reqwest::Method::POST,
                    "vaults",
                    &serde_json::json!({}),
                    true,
                )
                .await
            }
            SynapseRequest::GetEnvelope { vault_id } => {
                validate_vault_id(&vault_id)?;
                self.relay(
                    reqwest::Method::GET,
                    &format!("v1/vaults/{vault_id}/envelope"),
                    None,
                    false,
                    false,
                )
                .await
            }
            SynapseRequest::PutEnvelope { vault_id, body } => {
                validate_vault_id(&vault_id)?;
                self.relay_json(
                    reqwest::Method::PUT,
                    &format!("v1/vaults/{vault_id}/envelope"),
                    &body,
                    true,
                )
                .await
            }
            SynapseRequest::Pull { vault_id, query } => {
                validate_vault_id(&vault_id)?;
                let request = pull_request(&vault_id, &query)?;
                let mut path = format!("v1/vaults/{vault_id}/operations?limit={}", request.limit);
                if let Some(cursor) = request.cursor {
                    path.push_str("&cursor=");
                    path.push_str(cursor.as_str());
                }
                self.relay(reqwest::Method::GET, &path, None, false, false)
                    .await
            }
            SynapseRequest::Push { vault_id, body } => {
                validate_vault_id(&vault_id)?;
                if body.vault_id != vault_id {
                    return Err("operation vault does not match request vault".to_owned());
                }
                self.relay_json(
                    reqwest::Method::POST,
                    &format!("v1/vaults/{vault_id}/operations"),
                    &body,
                    true,
                )
                .await
            }
        }
    }

    async fn parse_json<T: DeserializeOwned>(response: reqwest::Response) -> Result<T, String> {
        if !response.status().is_success() {
            return Err("instance request failed".to_owned());
        }
        response
            .json()
            .await
            .map_err(|_| "instance returned an invalid body".to_owned())
    }

    pub async fn public_signup(&self) -> Result<bool, String> {
        let response = self
            .send(reqwest::Method::GET, "auth/signup", None, false, false)
            .await?;
        let body: serde_json::Value = Self::parse_json(response).await?;
        Ok(body.get("public_signup") == Some(&serde_json::Value::Bool(true)))
    }

    pub async fn login(&self, email: &str, password: &str) -> Result<(), String> {
        let response = self
            .send_json(
                reqwest::Method::POST,
                "auth/login",
                &serde_json::json!({ "email": email, "password": password }),
                false,
            )
            .await?;
        if response.status() != StatusCode::NO_CONTENT && !response.status().is_success() {
            return Err("authentication failed".to_owned());
        }
        if self.cookie_header().is_none() {
            return Err("authentication failed".to_owned());
        }
        Ok(())
    }

    pub async fn signup(
        &self,
        email: &str,
        password: &str,
        invitation_token: Option<&str>,
    ) -> Result<(), String> {
        let mut body = serde_json::json!({ "email": email, "password": password });
        if let Some(token) = invitation_token.filter(|token| !token.is_empty()) {
            body["invitation_token"] = serde_json::Value::String(token.to_owned());
        }
        let response = self
            .send_json(reqwest::Method::POST, "auth/signup", &body, false)
            .await?;
        if !response.status().is_success() {
            return Err("registration failed".to_owned());
        }
        self.login(email, password).await
    }

    pub async fn logout(&self) -> Result<(), String> {
        let response = self
            .send(reqwest::Method::POST, "auth/logout", None, false, true)
            .await?;
        self.clear_session();
        if response.status() != StatusCode::NO_CONTENT && !response.status().is_success() {
            return Err("logout failed".to_owned());
        }
        Ok(())
    }

    pub async fn session(&self) -> Result<SessionInfo, String> {
        let response = self
            .send(reqwest::Method::GET, "v1/session", None, false, false)
            .await?;
        Self::parse_json(response).await
    }

    pub async fn change_password(
        &self,
        current_password: &str,
        new_password: &str,
    ) -> Result<(), String> {
        let response = self
            .send_json(
                reqwest::Method::POST,
                "auth/password",
                &serde_json::json!({
                    "current_password": current_password,
                    "new_password": new_password
                }),
                true,
            )
            .await?;
        if !response.status().is_success() {
            return Err("password change failed".to_owned());
        }
        Ok(())
    }

    pub async fn list_sessions(&self) -> Result<SessionList, String> {
        let response = self
            .send(reqwest::Method::GET, "auth/sessions", None, false, false)
            .await?;
        Self::parse_json(response).await
    }

    pub async fn revoke_session(&self, session_id: &str) -> Result<(), String> {
        let response = self
            .send(
                reqwest::Method::POST,
                &format!("auth/sessions/{session_id}/revoke"),
                None,
                false,
                true,
            )
            .await?;
        if !response.status().is_success() {
            return Err("unable to revoke session".to_owned());
        }
        Ok(())
    }

    pub async fn revoke_other_sessions(&self) -> Result<(), String> {
        let response = self
            .send(
                reqwest::Method::POST,
                "auth/sessions/revoke-others",
                None,
                false,
                true,
            )
            .await?;
        if !response.status().is_success() {
            return Err("unable to revoke sessions".to_owned());
        }
        Ok(())
    }

    pub async fn delete_account(&self, password: &str) -> Result<(), String> {
        let response = self
            .send_json(
                reqwest::Method::POST,
                "auth/account/delete",
                &serde_json::json!({ "password": password }),
                true,
            )
            .await?;
        self.clear_session();
        if !response.status().is_success() {
            return Err("account deletion failed".to_owned());
        }
        Ok(())
    }

    pub async fn list_vaults(&self) -> Result<Vec<String>, String> {
        let response = self
            .send(reqwest::Method::GET, "v1/vaults", None, false, false)
            .await?;
        let body: serde_json::Value = Self::parse_json(response).await?;
        Ok(body
            .get("vaults")
            .and_then(|value| value.as_array())
            .into_iter()
            .flatten()
            .filter_map(|value| value.get("id")?.as_str().map(ToOwned::to_owned))
            .collect())
    }

    pub async fn create_vault(&self) -> Result<String, String> {
        let response = self
            .send_json(
                reqwest::Method::POST,
                "vaults",
                &serde_json::json!({}),
                true,
            )
            .await?;
        if response.status() != StatusCode::CREATED && !response.status().is_success() {
            return Err("unable to create vault".to_owned());
        }
        let body: serde_json::Value = response
            .json()
            .await
            .map_err(|_| "instance returned an invalid body".to_owned())?;
        body.get("id")
            .and_then(|value| value.as_str())
            .map(ToOwned::to_owned)
            .ok_or_else(|| "unable to create vault".to_owned())
    }

    pub async fn get_envelope(&self, vault_id: &str) -> Result<Vec<u8>, String> {
        let response = self
            .send(
                reqwest::Method::GET,
                &format!("v1/vaults/{vault_id}/envelope"),
                None,
                false,
                false,
            )
            .await?;
        let body: serde_json::Value = Self::parse_json(response).await?;
        body.get("bytes")
            .and_then(|value| value.as_array())
            .map(|bytes| {
                bytes
                    .iter()
                    .filter_map(|value| value.as_u64().map(|byte| byte as u8))
                    .collect()
            })
            .filter(|bytes: &Vec<u8>| !bytes.is_empty())
            .ok_or_else(|| "unable to load vault envelope".to_owned())
    }

    pub async fn put_envelope(&self, vault_id: &str, bytes: &[u8]) -> Result<(), String> {
        let response = self
            .send_json(
                reqwest::Method::PUT,
                &format!("v1/vaults/{vault_id}/envelope"),
                &serde_json::json!({ "bytes": bytes }),
                true,
            )
            .await?;
        if response.status() != StatusCode::NO_CONTENT && !response.status().is_success() {
            return Err("unable to store vault envelope".to_owned());
        }
        Ok(())
    }
}

fn validate_vault_id(vault_id: &str) -> Result<(), String> {
    if VaultId::parse(vault_id).is_err() {
        return Err("invalid vault id".to_owned());
    }
    Ok(())
}

fn is_uuid(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 36
        && [8, 13, 18, 23]
            .into_iter()
            .all(|index| bytes[index] == b'-')
        && bytes
            .iter()
            .enumerate()
            .all(|(index, byte)| [8, 13, 18, 23].contains(&index) || byte.is_ascii_hexdigit())
}

fn pull_request(vault_id: &str, query: &str) -> Result<PullRequest, String> {
    let query = query.trim_start_matches('?');
    let mut cursor = None;
    let mut limit = None;
    for (key, value) in url::form_urlencoded::parse(query.as_bytes()) {
        match key.as_ref() {
            "cursor" if cursor.is_none() => {
                cursor = Some(
                    SyncCursor::new(value.into_owned())
                        .map_err(|_| "invalid sync cursor".to_owned())?,
                );
            }
            "limit" if limit.is_none() => {
                limit = Some(
                    value
                        .parse::<u32>()
                        .map_err(|_| "invalid pull limit".to_owned())?,
                );
            }
            _ => return Err("invalid pull query".to_owned()),
        }
    }
    let limit = limit.ok_or_else(|| "missing pull limit".to_owned())?;
    serde_json::from_value(serde_json::json!({
        "protocol_version": 1,
        "vault_id": vault_id,
        "cursor": cursor,
        "limit": limit,
    }))
    .map_err(|_| "invalid pull request".to_owned())
}

pub fn parse_session_cookie(set_cookie: &str) -> Option<&str> {
    set_cookie
        .split(';')
        .next()
        .and_then(|part| part.strip_prefix("session="))
        .filter(|token| !token.is_empty())
}

fn opaque_session_token(value: &str) -> bool {
    let trimmed = value.trim();
    (16..=128).contains(&trimmed.len())
        && trimmed
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || matches!(character, '-' | '_'))
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct RememberedSession {
    version: u8,
    origin: String,
    token: String,
}

fn persist_remembered_session(path: &Path, origin: &str, token: &str) -> Result<(), String> {
    use std::io::Write;
    if !opaque_session_token(token) || token != token.trim() {
        return Err("invalid session token".into());
    }
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|_| "unable to persist session")?;
    }
    let bytes = serde_json::to_vec(&RememberedSession {
        version: 1,
        origin: origin.to_owned(),
        token: token.to_owned(),
    })
    .map_err(|_| "unable to persist session")?;
    let temporary = path.with_extension(format!("{}.pending", synapse_core::VaultId::new()));
    let mut options = std::fs::OpenOptions::new();
    options.create_new(true).write(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options
        .open(&temporary)
        .map_err(|_| "unable to persist session")?;
    let result = (|| {
        file.write_all(&bytes)
            .and_then(|()| file.sync_all())
            .map_err(|_| "unable to persist session")?;
        drop(file);
        std::fs::rename(&temporary, path).map_err(|_| "unable to persist session")?;
        #[cfg(unix)]
        if let Some(parent) = path.parent() {
            std::fs::File::open(parent)
                .and_then(|directory| directory.sync_all())
                .map_err(|_| "unable to persist session")?;
        }
        Ok(())
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&temporary);
    }
    result
}

fn load_remembered_session(path: &Path, origin: &str) -> Option<String> {
    let bytes = std::fs::read(path).ok()?;
    if bytes.len() > 1024 {
        return None;
    }
    let record: RememberedSession = serde_json::from_slice(&bytes).ok()?;
    if record.version != 1
        || record.origin != origin
        || Url::parse(&record.origin)
            .ok()?
            .origin()
            .ascii_serialization()
            != record.origin
        || !opaque_session_token(&record.token)
        || record.token != record.token.trim()
    {
        return None;
    }
    Some(record.token)
}

fn forget_remembered_session(path: Option<&Path>) {
    if let Some(path) = path {
        let _ = std::fs::remove_file(path);
    }
}

#[cfg(test)]
mod tests {
    use super::{
        InstanceClient, forget_remembered_session, load_remembered_session, parse_session_cookie,
        persist_remembered_session,
    };

    /// Serves one canned HTTP response and returns the full raw request
    /// (headers and `Content-Length` body) it received.
    async fn one_shot_server(response: &'static str) -> (String, tokio::task::JoinHandle<String>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            let mut chunk = [0_u8; 1024];
            loop {
                let read = stream.read(&mut chunk).await.unwrap();
                assert_ne!(read, 0, "client closed before sending a full request");
                request.extend_from_slice(&chunk[..read]);
                let Some(end) = request.windows(4).position(|window| window == b"\r\n\r\n") else {
                    continue;
                };
                let headers = String::from_utf8_lossy(&request[..end]).to_ascii_lowercase();
                let body_length = headers
                    .lines()
                    .find_map(|line| line.strip_prefix("content-length:"))
                    .map_or(0, |value| value.trim().parse().unwrap());
                if request.len() >= end + 4 + body_length {
                    break;
                }
            }
            stream.write_all(response.as_bytes()).await.unwrap();
            String::from_utf8(request).unwrap()
        });
        (address, server)
    }

    const VAULT: &str = "0190a6b2-7c3d-7e4f-8a1b-2c3d4e5f6a7b";
    const OTHER_VAULT: &str = "0190a6b2-7c3d-7e4f-8a1b-2c3d4e5f6a7c";
    const CURSOR: &str = "0190a6b2-7c3d-7e4f-8a1b-2c3d4e5f6a7d";

    fn push_operation(vault_id: &str) -> super::EncryptedPushOperation {
        serde_json::from_value(serde_json::json!({
            "protocol_version": 1,
            "operation_id": "0190a6b2-7c3d-7e4f-8a1b-2c3d4e5f6a7e",
            "vault_id": vault_id,
            "note_id": "0190a6b2-7c3d-7e4f-8a1b-2c3d4e5f6a7f",
            "base_revision": 3,
            "ciphertext": vec![7_u8; 16],
            "nonce": vec![1_u8; 24],
            "aad_version": 1,
            "ciphertext_hash": "a".repeat(64),
        }))
        .unwrap()
    }

    #[tokio::test]
    async fn pull_forwards_the_cursor_and_limit_to_the_operations_route() {
        let (address, server) = one_shot_server(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}",
        )
        .await;
        let client = InstanceClient::connect(&address).unwrap();
        let response = client
            .bridge_request(super::SynapseRequest::Pull {
                vault_id: VAULT.into(),
                query: format!("?cursor={CURSOR}&limit=50"),
            })
            .await
            .unwrap();
        assert_eq!(response.status, 200);
        let request = server.await.unwrap();
        assert!(request.starts_with(&format!(
            "GET /v1/vaults/{VAULT}/operations?limit=50&cursor={CURSOR} HTTP/1.1"
        )));
    }

    #[tokio::test]
    async fn pull_rejects_unknown_or_incomplete_queries_without_a_request() {
        let client = InstanceClient::connect("http://127.0.0.1:9").unwrap();
        for (query, expected) in [
            ("?limit=50&extra=1".to_owned(), "invalid pull query"),
            (
                "?cursor=not-a-cursor&limit=50".to_owned(),
                "invalid sync cursor",
            ),
            (format!("?cursor={CURSOR}"), "missing pull limit"),
            ("?limit=fifty".to_owned(), "invalid pull limit"),
        ] {
            let result = client
                .bridge_request(super::SynapseRequest::Pull {
                    vault_id: VAULT.into(),
                    query: query.clone(),
                })
                .await;
            assert_eq!(result.unwrap_err(), expected, "{query} must be rejected");
        }
        let invalid_vault = client
            .bridge_request(super::SynapseRequest::Pull {
                vault_id: "../admin".into(),
                query: "?limit=50".into(),
            })
            .await;
        assert_eq!(invalid_vault.unwrap_err(), "invalid vault id");
    }

    #[tokio::test]
    async fn push_rejects_an_operation_for_another_vault() {
        let client = InstanceClient::connect("http://127.0.0.1:9").unwrap();
        let result = client
            .bridge_request(super::SynapseRequest::Push {
                vault_id: VAULT.into(),
                body: push_operation(OTHER_VAULT),
            })
            .await;
        assert_eq!(
            result.unwrap_err(),
            "operation vault does not match request vault"
        );
    }

    #[tokio::test]
    async fn push_relays_a_conflict_status_and_body() {
        let (address, server) = one_shot_server(
            "HTTP/1.1 409 Conflict\r\nContent-Type: application/json\r\nContent-Length: 28\r\nConnection: close\r\n\r\n{\"current_revision\":4,\"x\":1}",
        )
        .await;
        let client = InstanceClient::connect(&address).unwrap();
        let response = client
            .bridge_request(super::SynapseRequest::Push {
                vault_id: VAULT.into(),
                body: push_operation(VAULT),
            })
            .await
            .unwrap();
        assert_eq!(response.status, 409);
        assert_eq!(
            response.body,
            Some(serde_json::json!({ "current_revision": 4, "x": 1 }))
        );
        let request = server.await.unwrap();
        assert!(request.starts_with(&format!("POST /v1/vaults/{VAULT}/operations HTTP/1.1")));
        assert!(request.contains(&format!("\"vault_id\":\"{VAULT}\"")));
    }

    #[test]
    fn desktop_policy_keeps_https_and_local_http() {
        use super::TransportPolicy::Desktop;
        for url in [
            "https://notes.example.test",
            "http://127.0.0.1:3000",
            "http://localhost:8080",
        ] {
            assert!(
                InstanceClient::connect_with_policy(url, None, Desktop).is_ok(),
                "{url}"
            );
        }
        assert!(
            InstanceClient::connect_with_policy("http://notes.example.test", None, Desktop)
                .is_err()
        );
        assert!(InstanceClient::connect("http://127.0.0.1:3000").is_ok());
    }

    #[test]
    fn mobile_release_policy_refuses_every_plain_http_instance() {
        use super::TransportPolicy::MobileRelease;
        assert!(
            InstanceClient::connect_with_policy("https://notes.example.test", None, MobileRelease)
                .is_ok()
        );
        for url in [
            "http://127.0.0.1:3000",
            "http://localhost:3000",
            "http://[::1]:3000",
            "http://notes.example.test",
        ] {
            assert_eq!(
                InstanceClient::connect_with_policy(url, None, MobileRelease)
                    .err()
                    .as_deref(),
                Some("instance url must be https"),
                "{url}"
            );
        }
    }

    #[test]
    fn mobile_debug_policy_allows_only_the_forwarded_development_port() {
        use super::TransportPolicy::MobileDebug;
        for url in ["https://notes.example.test", "http://127.0.0.1:3000"] {
            assert!(
                InstanceClient::connect_with_policy(url, None, MobileDebug).is_ok(),
                "{url}"
            );
        }
        for url in [
            "http://127.0.0.1:3001",
            "http://127.0.0.1",
            "http://localhost:3000",
            "http://10.0.2.2:3000",
            "http://127.0.0.1:3000/prefix/",
        ] {
            assert!(
                InstanceClient::connect_with_policy(url, None, MobileDebug).is_err(),
                "{url}"
            );
        }
    }

    #[test]
    fn a_mobile_bridge_rejects_plain_http_before_any_session_is_restored() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("remembered-session");
        // Accepting a URL first deletes the legacy unbound file at `path`, then
        // reads the origin-bound one. A rejected URL must touch neither.
        std::fs::write(&path, "legacy-sentinel").unwrap();
        let bound = path.with_extension(format!(
            "{}.json",
            synapse_core::ContentHash::from_bytes(b"http://127.0.0.1:3000")
        ));
        persist_remembered_session(&bound, "http://127.0.0.1:3000", "synthetic-session-token")
            .unwrap();
        let bridge = crate::InstanceBridge::with_policy(super::TransportPolicy::MobileRelease);
        assert!(
            bridge
                .set_instance_url_with_session_store(
                    "http://127.0.0.1:3000".into(),
                    Some(path.clone())
                )
                .is_err()
        );
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "legacy-sentinel");
        assert_eq!(
            load_remembered_session(&bound, "http://127.0.0.1:3000").as_deref(),
            Some("synthetic-session-token")
        );
        assert_eq!(
            bridge.instance_origin().unwrap_err(),
            "instance url is not configured"
        );
    }

    #[test]
    fn session_cookie_parser_keeps_only_the_opaque_token() {
        assert_eq!(
            parse_session_cookie("session=opaque-token; Path=/; HttpOnly; SameSite=Strict"),
            Some("opaque-token")
        );
        assert_eq!(
            parse_session_cookie("session=; Path=/; HttpOnly; Max-Age=0"),
            None
        );
    }

    #[tokio::test]
    async fn remembered_session_never_crosses_an_http_origin() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("remembered-session");
        let source = InstanceClient::connect_with_session_store(
            "http://127.0.0.1:13991",
            Some(path.clone()),
        )
        .unwrap();
        *source.session.lock().unwrap() = Some("synthetic-origin-token".into());
        source.persist_current_session();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let target = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut bytes = vec![0; 4096];
            let count = stream.read(&mut bytes).await.unwrap();
            stream
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}")
                .await
                .unwrap();
            String::from_utf8(bytes[..count].to_vec()).unwrap()
        });
        let changed = InstanceClient::connect_with_session_store(&target, Some(path)).unwrap();
        changed
            .bridge_request(super::SynapseRequest::Session)
            .await
            .unwrap();
        let request = server.await.unwrap();
        assert!(!request.to_ascii_lowercase().contains("cookie:"));
    }

    #[test]
    fn unbound_sessions_and_unsafe_instance_urls_are_rejected() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("session");
        std::fs::write(&path, "synthetic-unbound-token").unwrap();
        let client =
            InstanceClient::connect_with_session_store("https://example.test", Some(path.clone()))
                .unwrap();
        assert!(client.cookie_header().is_none());
        for value in [
            "https://user:secret@example.test",
            "https://example.test/?query=secret",
            "https://example.test/#secret",
        ] {
            assert!(InstanceClient::connect(value).is_err());
        }
        let scoped = client.session_store.unwrap();
        std::fs::write(&scoped, br#"{"version":1,"origin":"https://example.test@evil.test","token":"synthetic-session-token"}"#).unwrap();
        assert!(load_remembered_session(&scoped, "https://example.test").is_none());
    }

    #[test]
    fn delayed_old_origin_logout_preserves_the_new_origin_session() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("session");
        let old = InstanceClient::connect_with_session_store(
            "https://old.example.test",
            Some(path.clone()),
        )
        .unwrap();
        *old.session.lock().unwrap() = Some("old-synthetic-token".into());
        old.persist_current_session();
        let next = InstanceClient::connect_with_session_store(
            "https://new.example.test",
            Some(path.clone()),
        )
        .unwrap();
        *next.session.lock().unwrap() = Some("new-synthetic-token".into());
        next.persist_current_session();
        old.clear_session();
        let reopened = InstanceClient::connect_with_session_store(
            "https://new.example.test:443",
            Some(path.clone()),
        )
        .unwrap();
        assert_eq!(
            reopened.cookie_header().as_deref(),
            Some("session=new-synthetic-token")
        );
        for url in [
            "http://127.0.0.1:3001",
            "https://new.example.test:444",
            "https://other.example.test",
        ] {
            assert!(
                InstanceClient::connect_with_session_store(url, Some(path.clone()))
                    .unwrap()
                    .cookie_header()
                    .is_none()
            );
        }
    }

    #[test]
    fn remembered_native_session_survives_a_new_client() {
        let directory = tempfile::tempdir().expect("tempdir");
        let path = directory.path().join("remembered-session");
        let first =
            InstanceClient::connect_with_session_store("http://127.0.0.1:3000", Some(path.clone()))
                .unwrap();
        *first.session.lock().unwrap() = Some("opaque-session-token".into());
        first.persist_current_session();
        let client =
            InstanceClient::connect_with_session_store("http://127.0.0.1:3000", Some(path.clone()))
                .unwrap();
        let path = client.session_store.clone().unwrap();
        assert_eq!(
            client.cookie_header(),
            Some("session=opaque-session-token".to_owned())
        );
        client.clear_session();
        assert!(load_remembered_session(&path, "http://127.0.0.1:3000").is_none());
        assert!(!path.exists());
    }

    #[test]
    fn forgetting_the_device_removes_the_native_session_file() {
        let directory = tempfile::tempdir().expect("tempdir");
        let path = directory.path().join("remembered-session");
        persist_remembered_session(&path, "http://127.0.0.1:3000", "opaque-session-token")
            .expect("persist");
        forget_remembered_session(Some(&path));
        assert!(!path.exists());
        let client =
            InstanceClient::connect_with_session_store("http://127.0.0.1:3000", Some(path))
                .expect("client");
        assert_eq!(client.cookie_header(), None);
    }

    #[test]
    fn remembered_session_file_is_not_world_readable() {
        let directory = tempfile::tempdir().expect("tempdir");
        let path = directory.path().join("remembered-session");
        persist_remembered_session(&path, "http://127.0.0.1:3000", "opaque-session-token")
            .expect("persist");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path)
                .expect("metadata")
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        let stored = std::fs::read_to_string(&path).expect("file");
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&stored).unwrap()["token"],
            "opaque-session-token"
        );
        assert!(!stored.contains("vault"));
    }
}
