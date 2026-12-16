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
        // The phone binds its local profile to one origin (ADR 0027): an
        // instance below a path would share it with its neighbours.
        if self != Self::Desktop && base.path() != "/" {
            return Err("instance url must be the root of its origin".to_owned());
        }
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

/// Logout error: the server confirmed the logout, but this device could not
/// remove its remembered session copy.
pub const LOGOUT_FORGET_FAILED: &str = "unable to forget the remembered session";
/// Logout error: the remembered copy could not be removed, and the server did
/// not confirm the logout either.
pub const LOGOUT_FORGET_AND_REVOKE_FAILED: &str =
    "unable to forget the remembered session or confirm the logout";

/// Which session cookie a request presents.
#[derive(Clone, Copy)]
enum Credentials<'a> {
    /// The current session; a `Set-Cookie` in the response replaces it.
    Current,
    /// A session token captured once for a whole bridge request, so the 401
    /// handling forgets exactly the token that was sent. A `Set-Cookie` in
    /// the response still replaces it.
    Session(Option<&'a str>),
    /// A session already forgotten locally (logout). The response cannot
    /// install a new one.
    Forgotten(Option<&'a str>),
}

/// One bridge request: every relay inside it presents the same session.
#[derive(Clone, Copy)]
struct Call<'a> {
    client: &'a InstanceClient,
    credentials: Credentials<'a>,
}

impl Call<'_> {
    async fn relay(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<&[u8]>,
        json: bool,
        csrf: bool,
    ) -> Result<SynapseResponse, String> {
        self.client
            .relay_with(method, path, body, json, csrf, self.credentials)
            .await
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
}

/// Serializes every read-modify-write of remembered session files, so two
/// clients of the same origin cannot interleave a check and a removal.
static SESSION_FILES: Mutex<()> = Mutex::new(());

fn session_files() -> std::sync::MutexGuard<'static, ()> {
    SESSION_FILES
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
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
            let _ = forget_remembered_session(Some(&path));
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
        let _files = session_files();
        let _ = forget_remembered_session(self.session_store.as_deref());
    }

    /// Forget the session in memory and on disk, returning the token so a
    /// last request (logout) can still present it, and whether the remembered
    /// copy is really gone.
    fn take_session(&self) -> (Option<String>, std::io::Result<()>) {
        // Hold the memory lock across the file update, and leave a file that
        // a concurrent sign-in already rewrote with another session.
        let mut session = self
            .session
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let token = session.take();
        let _files = session_files();
        let origin = self.base.origin().ascii_serialization();
        let forgotten = match self.session_store.as_deref() {
            Some(path) => match load_remembered_session(path, &origin) {
                Some(stored) if token.is_some() && Some(stored.as_str()) != token.as_deref() => {
                    Ok(())
                }
                _ => forget_remembered_session(Some(path)),
            },
            None => Ok(()),
        };
        drop(session);
        (token, forgotten)
    }

    fn current_token(&self) -> Option<String> {
        self.session.lock().ok().and_then(|session| session.clone())
    }

    /// Forget the session only if it is still `token`: a late 401 from an
    /// older request must not erase a session opened in the meantime.
    fn forget_session_if(&self, token: &str) {
        let Ok(mut session) = self.session.lock() else {
            return;
        };
        if session.as_deref() != Some(token) {
            return;
        }
        *session = None;
        // Another client of the same origin may have remembered a newer
        // session in the same file since; only remove the rejected one.
        let origin = self.base.origin().ascii_serialization();
        let _files = session_files();
        if let Some(path) = self.session_store.as_deref()
            && load_remembered_session(path, &origin).as_deref() == Some(token)
        {
            let _ = forget_remembered_session(Some(path));
        }
    }

    fn persist_current_session(&self) {
        let Some(path) = self.session_store.as_deref() else {
            return;
        };
        let Ok(guard) = self.session.lock() else {
            return;
        };
        if let Some(token) = guard.as_deref() {
            let _files = session_files();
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

    fn headers(&self, json: bool, csrf: bool, cookie: Option<String>) -> HeaderMap {
        let mut headers = HeaderMap::new();
        if json {
            headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        }
        if csrf && let Ok(origin) = HeaderValue::from_str(&self.origin()) {
            headers.insert(ORIGIN, origin);
        }
        if let Some(cookie) = cookie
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
        self.send_with(method, path, body, json, csrf, Credentials::Current)
            .await
    }

    async fn send_with(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<&[u8]>,
        json: bool,
        csrf: bool,
        credentials: Credentials<'_>,
    ) -> Result<reqwest::Response, String> {
        let url = self.join(path)?;
        let body = body.map(ToOwned::to_owned);
        // One cookie for every attempt: a retry must not present a session
        // opened while this request was in flight.
        let cookie = match credentials {
            Credentials::Current => self.cookie_header(),
            Credentials::Session(token) | Credentials::Forgotten(token) => {
                token.map(|token| format!("session={token}"))
            }
        };
        for attempt in 0..4 {
            let mut request = self
                .client
                .request(method.clone(), url.clone())
                .headers(self.headers(json, csrf, cookie.clone()));
            if let Some(body) = body.as_deref() {
                request = request.body(body.to_owned());
            }
            match request.send().await {
                Ok(response) => {
                    // A 401 never installs or clears a cookie here: the
                    // bridge forgets only the session it presented.
                    if !matches!(credentials, Credentials::Forgotten(_))
                        && response.status() != StatusCode::UNAUTHORIZED
                    {
                        self.capture_session(response.headers());
                    }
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

    async fn relay_with(
        &self,
        method: reqwest::Method,
        path: &str,
        body: Option<&[u8]>,
        json: bool,
        csrf: bool,
        credentials: Credentials<'_>,
    ) -> Result<SynapseResponse, String> {
        let response = self
            .send_with(method, path, body, json, csrf, credentials)
            .await?;
        let status = response.status().as_u16();
        if status == 401 {
            // The status alone tells the client its session is gone; an
            // unreadable body must not turn it into a transport error.
            let body = response
                .bytes()
                .await
                .ok()
                .and_then(|bytes| serde_json::from_slice(&bytes).ok());
            return Ok(SynapseResponse { body, status });
        }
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

    /// Execute the closed API contract used by the shared Vue client.
    ///
    /// Keeping this mapping here avoids granting the webview an arbitrary
    /// network primitive while preserving the web client's response semantics.
    pub async fn bridge_request(&self, request: SynapseRequest) -> Result<SynapseResponse, String> {
        // On these routes a 401 can only mean that the session is gone
        // (revoked or expired). Login, signup, password change and account
        // deletion also answer 401 to a wrong password, which must not log out.
        let session_route = matches!(
            request,
            SynapseRequest::Session
                | SynapseRequest::StorageHealth
                | SynapseRequest::Sessions
                | SynapseRequest::RevokeOtherSessions
                | SynapseRequest::RevokeSession { .. }
                | SynapseRequest::ListVaults
                | SynapseRequest::CreateVault
                | SynapseRequest::GetEnvelope { .. }
                | SynapseRequest::PutEnvelope { .. }
                | SynapseRequest::Pull { .. }
                | SynapseRequest::Push { .. }
        );
        let presented = self.current_token();
        let call = Call {
            client: self,
            credentials: Credentials::Session(presented.as_deref()),
        };
        let response = self.dispatch(call, request).await;
        if session_route
            && matches!(&response, Ok(response) if response.status == 401)
            && let Some(token) = presented.as_deref()
        {
            self.forget_session_if(token);
        }
        response
    }

    async fn dispatch(
        &self,
        call: Call<'_>,
        request: SynapseRequest,
    ) -> Result<SynapseResponse, String> {
        match request {
            SynapseRequest::Session => {
                call.relay(reqwest::Method::GET, "v1/session", None, false, false)
                    .await
            }
            SynapseRequest::PublicSignup => {
                call.relay(reqwest::Method::GET, "auth/signup", None, false, false)
                    .await
            }
            SynapseRequest::StorageHealth => {
                call.relay(reqwest::Method::GET, "health/storage", None, false, false)
                    .await
            }
            SynapseRequest::Signup { body } => {
                call.relay_json(reqwest::Method::POST, "auth/signup", &body, false)
                    .await
            }
            SynapseRequest::Login { body } => {
                let remember = body.remember_device;
                let response = call
                    .relay_json(reqwest::Method::POST, "auth/login", &body, false)
                    .await?;
                if response.status == 204 {
                    if remember {
                        self.persist_current_session();
                    } else {
                        let _files = session_files();
                        let _ = forget_remembered_session(self.session_store.as_deref());
                    }
                }
                Ok(response)
            }
            SynapseRequest::Logout => {
                // Forget the local copy first: an app killed while the request
                // is in flight must not resume the session on its next start.
                let (token, forgotten) = self.take_session();
                let response = self
                    .relay_with(
                        reqwest::Method::POST,
                        "auth/logout",
                        None,
                        false,
                        true,
                        Credentials::Forgotten(token.as_deref()),
                    )
                    .await;
                // The server revocation is still attempted, but a copy left on
                // disk must be reported rather than silently kept, together
                // with whether the server confirmed the logout.
                if forgotten.is_err() {
                    // A 401 confirms only when a session was presented: without
                    // one the server answers 401 before looking at anything.
                    let confirmed = matches!(
                        &response,
                        Ok(response) if (200..300).contains(&response.status)
                            || (response.status == 401 && token.is_some())
                    );
                    return Err(if confirmed {
                        LOGOUT_FORGET_FAILED
                    } else {
                        LOGOUT_FORGET_AND_REVOKE_FAILED
                    }
                    .to_owned());
                }
                response
            }
            SynapseRequest::ChangePassword { body } => {
                call.relay_json(reqwest::Method::POST, "auth/password", &body, true)
                    .await
            }
            SynapseRequest::Sessions => {
                call.relay(reqwest::Method::GET, "auth/sessions", None, false, false)
                    .await
            }
            SynapseRequest::RevokeOtherSessions => {
                call.relay(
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
                call.relay(
                    reqwest::Method::POST,
                    &format!("auth/sessions/{session_id}/revoke"),
                    None,
                    false,
                    true,
                )
                .await
            }
            SynapseRequest::DeleteAccount { body } => {
                let response = call
                    .relay_json(reqwest::Method::POST, "auth/account/delete", &body, true)
                    .await;
                // A wrong password (401) or an unavailable server keeps the
                // session: only a confirmed deletion ends it.
                if matches!(&response, Ok(response) if (200..300).contains(&response.status)) {
                    self.clear_session();
                }
                response
            }
            SynapseRequest::ListVaults => {
                call.relay(reqwest::Method::GET, "v1/vaults", None, false, false)
                    .await
            }
            SynapseRequest::CreateVault => {
                call.relay_json(
                    reqwest::Method::POST,
                    "vaults",
                    &serde_json::json!({}),
                    true,
                )
                .await
            }
            SynapseRequest::GetEnvelope { vault_id } => {
                validate_vault_id(&vault_id)?;
                call.relay(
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
                call.relay_json(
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
                call.relay(reqwest::Method::GET, &path, None, false, false)
                    .await
            }
            SynapseRequest::Push { vault_id, body } => {
                validate_vault_id(&vault_id)?;
                if body.vault_id != vault_id {
                    return Err("operation vault does not match request vault".to_owned());
                }
                call.relay_json(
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

fn forget_remembered_session(path: Option<&Path>) -> std::io::Result<()> {
    match path.map(std::fs::remove_file) {
        Some(Err(error)) if error.kind() != std::io::ErrorKind::NotFound => Err(error),
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::{
        InstanceClient, forget_remembered_session, load_remembered_session, parse_session_cookie,
        persist_remembered_session,
    };

    /// Reads one full HTTP request: headers, then its `Content-Length` body.
    async fn read_request(stream: &mut tokio::net::TcpStream) -> String {
        use tokio::io::AsyncReadExt;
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
                return String::from_utf8(request).unwrap();
            }
        }
    }

    /// Serves one canned HTTP response and returns the full raw request it
    /// received.
    async fn one_shot_server(response: &'static str) -> (String, tokio::task::JoinHandle<String>) {
        use tokio::io::AsyncWriteExt;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = format!("http://{}", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let request = read_request(&mut stream).await;
            stream.write_all(response.as_bytes()).await.unwrap();
            request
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
    fn mobile_policies_require_an_instance_at_the_root_of_its_origin() {
        // The phone binds its local profile to one origin: two paths of the
        // same origin must not share it (ADR 0027).
        for policy in [
            super::TransportPolicy::MobileRelease,
            super::TransportPolicy::MobileDebug,
        ] {
            assert!(
                InstanceClient::connect_with_policy("https://notes.example.test/", None, policy)
                    .is_ok()
            );
            assert_eq!(
                InstanceClient::connect_with_policy(
                    "https://notes.example.test/team-a/",
                    None,
                    policy
                )
                .err()
                .as_deref(),
                Some("instance url must be the root of its origin")
            );
        }
        assert!(
            InstanceClient::connect_with_policy(
                "https://notes.example.test/team-a/",
                None,
                super::TransportPolicy::Desktop
            )
            .is_ok()
        );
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

    const TOKEN: &str = "synthetic-session-token";

    /// A client bound to `address` whose remembered session is `TOKEN`.
    fn remembered_client(
        address: &str,
        directory: &std::path::Path,
    ) -> (InstanceClient, std::path::PathBuf) {
        let client = InstanceClient::connect_with_session_store(
            address,
            Some(directory.join("remembered-session")),
        )
        .unwrap();
        *client.session.lock().unwrap() = Some(TOKEN.into());
        client.persist_current_session();
        let stored = client.session_store.clone().unwrap();
        assert!(load_remembered_session(&stored, &client.origin()).is_some());
        (client, stored)
    }

    #[tokio::test]
    async fn a_rejected_session_is_forgotten_without_a_set_cookie() {
        let directory = tempfile::tempdir().unwrap();
        let (address, server) = one_shot_server(
            "HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        )
        .await;
        let (client, stored) = remembered_client(&address, directory.path());
        let response = client
            .bridge_request(super::SynapseRequest::Session)
            .await
            .unwrap();
        assert_eq!(response.status, 401);
        server.await.unwrap();
        assert!(client.cookie_header().is_none());
        assert!(!stored.exists());
    }

    #[tokio::test]
    async fn a_wrong_current_password_keeps_the_session() {
        let directory = tempfile::tempdir().unwrap();
        let (address, server) = one_shot_server(
            "HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        )
        .await;
        let (client, stored) = remembered_client(&address, directory.path());
        let request = serde_json::from_value(serde_json::json!({
            "kind": "change-password",
            "body": { "current_password": "wrong", "new_password": "next" },
        }))
        .unwrap();
        let response = client.bridge_request(request).await.unwrap();
        assert_eq!(response.status, 401);
        server.await.unwrap();
        assert_eq!(client.cookie_header(), Some(format!("session={TOKEN}")));
        assert!(stored.exists());
    }

    #[tokio::test]
    async fn logout_forgets_the_local_session_before_the_server_answers() {
        use tokio::io::AsyncWriteExt;
        let directory = tempfile::tempdir().unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = format!("http://{}", listener.local_addr().unwrap());
        let (client, stored) = remembered_client(&address, directory.path());
        let watched = stored.clone();
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let request = read_request(&mut stream).await;
            // An app killed now must not find a session to resume.
            let forgotten_before_answer = !watched.exists();
            stream
                .write_all(
                    b"HTTP/1.1 204 No Content\r\nSet-Cookie: session=unexpected-new-session-token; Path=/\r\nConnection: close\r\n\r\n",
                )
                .await
                .unwrap();
            (forgotten_before_answer, request)
        });
        let response = client
            .bridge_request(super::SynapseRequest::Logout)
            .await
            .unwrap();
        assert_eq!(response.status, 204);
        let (forgotten_before_answer, request) = server.await.unwrap();
        assert!(forgotten_before_answer);
        assert!(request.contains(&format!("cookie: session={TOKEN}")));
        // The logout answer cannot install a session again.
        assert!(client.cookie_header().is_none());
        assert!(!stored.exists());
    }

    #[tokio::test]
    async fn logout_without_a_session_in_memory_still_removes_the_remembered_file() {
        let directory = tempfile::tempdir().unwrap();
        let (address, server) = one_shot_server(
            "HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        )
        .await;
        let (client, stored) = remembered_client(&address, directory.path());
        *client.session.lock().unwrap() = None;
        let response = client
            .bridge_request(super::SynapseRequest::Logout)
            .await
            .unwrap();
        assert_eq!(response.status, 401);
        assert!(
            !server
                .await
                .unwrap()
                .to_ascii_lowercase()
                .contains("cookie:")
        );
        assert!(!stored.exists());
    }

    #[tokio::test]
    async fn logout_reports_a_remembered_session_it_could_not_forget() {
        let directory = tempfile::tempdir().unwrap();
        let (address, server) =
            one_shot_server("HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n").await;
        let (client, stored) = remembered_client(&address, directory.path());
        std::fs::remove_file(&stored).unwrap();
        std::fs::create_dir(&stored).unwrap();
        let result = client.bridge_request(super::SynapseRequest::Logout).await;
        assert_eq!(
            result.unwrap_err(),
            "unable to forget the remembered session"
        );
        // The server revocation was still attempted with the session.
        assert!(
            server
                .await
                .unwrap()
                .contains(&format!("cookie: session={TOKEN}"))
        );
        assert!(client.cookie_header().is_none());
    }

    #[tokio::test]
    async fn logout_reports_both_failures_when_the_server_does_not_confirm() {
        let directory = tempfile::tempdir().unwrap();
        let (address, server) = one_shot_server(
            "HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        )
        .await;
        let (client, stored) = remembered_client(&address, directory.path());
        std::fs::remove_file(&stored).unwrap();
        std::fs::create_dir(&stored).unwrap();
        let result = client.bridge_request(super::SynapseRequest::Logout).await;
        assert_eq!(
            result.unwrap_err(),
            "unable to forget the remembered session or confirm the logout"
        );
        server.await.unwrap();
    }

    #[tokio::test]
    async fn an_anonymous_401_does_not_confirm_a_logout() {
        let directory = tempfile::tempdir().unwrap();
        let (address, server) = one_shot_server(
            "HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        )
        .await;
        let (client, stored) = remembered_client(&address, directory.path());
        *client.session.lock().unwrap() = None;
        std::fs::remove_file(&stored).unwrap();
        std::fs::create_dir(&stored).unwrap();
        let result = client.bridge_request(super::SynapseRequest::Logout).await;
        assert_eq!(
            result.unwrap_err(),
            "unable to forget the remembered session or confirm the logout"
        );
        server.await.unwrap();
    }

    #[tokio::test]
    async fn a_401_to_a_presented_session_confirms_the_logout() {
        let directory = tempfile::tempdir().unwrap();
        let (address, server) = one_shot_server(
            "HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        )
        .await;
        let (client, stored) = remembered_client(&address, directory.path());
        std::fs::remove_file(&stored).unwrap();
        std::fs::create_dir(&stored).unwrap();
        let result = client.bridge_request(super::SynapseRequest::Logout).await;
        assert_eq!(
            result.unwrap_err(),
            "unable to forget the remembered session"
        );
        server.await.unwrap();
    }

    #[tokio::test]
    async fn a_rejected_session_with_an_unreadable_body_is_still_forgotten() {
        let directory = tempfile::tempdir().unwrap();
        let (address, server) = one_shot_server(
            "HTTP/1.1 401 Unauthorized\r\nContent-Type: text/html\r\nContent-Length: 10\r\nConnection: close\r\n\r\n<h1>no</h1",
        )
        .await;
        let (client, stored) = remembered_client(&address, directory.path());
        let response = client
            .bridge_request(super::SynapseRequest::ListVaults)
            .await
            .unwrap();
        assert_eq!(response.status, 401);
        assert!(response.body.is_none());
        server.await.unwrap();
        assert!(client.cookie_header().is_none());
        assert!(!stored.exists());
    }

    #[tokio::test]
    async fn a_late_rejection_keeps_a_session_opened_in_the_meantime() {
        use tokio::io::AsyncWriteExt;
        let directory = tempfile::tempdir().unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = format!("http://{}", listener.local_addr().unwrap());
        let (client, stored) = remembered_client(&address, directory.path());
        let (received, request_seen) = tokio::sync::oneshot::channel();
        let (answer, answer_now) = tokio::sync::oneshot::channel::<()>();
        let server = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            read_request(&mut stream).await;
            received.send(()).unwrap();
            answer_now.await.unwrap();
            stream
                .write_all(
                    b"HTTP/1.1 401 Unauthorized\r\nSet-Cookie: session=; Path=/; Max-Age=0\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                )
                .await
                .unwrap();
        });
        let newer = "newer-synthetic-session-token";
        let (response, ()) = tokio::join!(
            client.bridge_request(super::SynapseRequest::Session),
            async {
                request_seen.await.unwrap();
                *client.session.lock().unwrap() = Some(newer.into());
                client.persist_current_session();
                answer.send(()).unwrap();
            }
        );
        assert_eq!(response.unwrap().status, 401);
        server.await.unwrap();
        assert_eq!(client.cookie_header(), Some(format!("session={newer}")));
        assert_eq!(
            load_remembered_session(&stored, &client.origin()).as_deref(),
            Some(newer)
        );
    }

    #[tokio::test]
    async fn a_rejection_on_a_replaced_client_keeps_the_newer_remembered_session() {
        let directory = tempfile::tempdir().unwrap();
        let (address, server) = one_shot_server(
            "HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        )
        .await;
        let (older, stored) = remembered_client(&address, directory.path());
        // The bridge was reconfigured on the same origin and signed in again.
        let newer = InstanceClient::connect_with_session_store(
            &address,
            Some(directory.path().join("remembered-session")),
        )
        .unwrap();
        *newer.session.lock().unwrap() = Some("newer-synthetic-session-token".into());
        newer.persist_current_session();
        let response = older
            .bridge_request(super::SynapseRequest::Session)
            .await
            .unwrap();
        assert_eq!(response.status, 401);
        server.await.unwrap();
        assert!(older.cookie_header().is_none());
        assert_eq!(
            load_remembered_session(&stored, &older.origin()).as_deref(),
            Some("newer-synthetic-session-token")
        );
    }

    #[tokio::test]
    async fn a_rejected_session_with_a_truncated_body_is_still_forgotten() {
        let directory = tempfile::tempdir().unwrap();
        let (address, server) = one_shot_server(
            "HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: 64\r\nConnection: close\r\n\r\n{\"error\"",
        )
        .await;
        let (client, stored) = remembered_client(&address, directory.path());
        let response = client
            .bridge_request(super::SynapseRequest::Session)
            .await
            .unwrap();
        assert_eq!(response.status, 401);
        server.await.unwrap();
        assert!(client.cookie_header().is_none());
        assert!(!stored.exists());
    }

    #[tokio::test]
    async fn account_deletion_keeps_the_session_after_a_wrong_password() {
        let directory = tempfile::tempdir().unwrap();
        let (address, server) = one_shot_server(
            "HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        )
        .await;
        let (client, stored) = remembered_client(&address, directory.path());
        let request = serde_json::from_value(serde_json::json!({
            "kind": "delete-account",
            "body": { "password": "wrong" },
        }))
        .unwrap();
        assert_eq!(client.bridge_request(request).await.unwrap().status, 401);
        server.await.unwrap();
        assert_eq!(client.cookie_header(), Some(format!("session={TOKEN}")));
        assert!(stored.exists());
    }

    #[tokio::test]
    async fn a_confirmed_account_deletion_forgets_the_session() {
        let directory = tempfile::tempdir().unwrap();
        let (address, server) =
            one_shot_server("HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n").await;
        let (client, stored) = remembered_client(&address, directory.path());
        let request = serde_json::from_value(serde_json::json!({
            "kind": "delete-account",
            "body": { "password": "right" },
        }))
        .unwrap();
        assert_eq!(client.bridge_request(request).await.unwrap().status, 204);
        server.await.unwrap();
        assert!(client.cookie_header().is_none());
        assert!(!stored.exists());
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
        forget_remembered_session(Some(&path)).unwrap();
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
