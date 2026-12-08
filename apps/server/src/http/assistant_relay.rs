//! Opt-in relay from a signed-in web client to the ChatGPT Codex backend
//! (ADR 0026). `chatgpt.com` refuses cross-origin browser calls, so a web
//! client signed in with a ChatGPT subscription cannot reach it directly.
//!
//! The relay is off unless the operator sets `SYNAPSE_CHATGPT_RELAY=true`. It
//! only reaches two fixed upstream routes, forwards an allowlist of headers,
//! never stores or logs a request, a response or a token, and requires a
//! Synapse session so the instance is not an open proxy.

use std::{sync::Arc, time::Duration};

use axum::{
    Json,
    body::Body,
    extract::{RawQuery, State},
    http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode, header},
    response::{IntoResponse, Response},
};
use futures_util::StreamExt;
use serde::Serialize;
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use url::Url;

use crate::{AppState, auth::session};

pub const MAX_REQUEST_BYTES: usize = 8 * 1024 * 1024;

const CHATGPT_ORIGIN: &str = "https://chatgpt.com";
const MODELS_PATH: &str = "/backend-api/codex/models";
const RESPONSES_PATH: &str = "/backend-api/codex/responses";
const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(600);
const MAX_CLIENT_VERSION_LEN: usize = 32;
/// Upstream requests in flight at once across the instance; more get 429.
const DEFAULT_MAX_CONCURRENT_REQUESTS: usize = 8;
/// Time a client gets to upload a request body once it holds a slot.
const DEFAULT_BODY_READ_TIMEOUT: Duration = Duration::from_secs(60);
/// Upstream content types passed through; anything else is served as bytes.
const RELAYED_CONTENT_TYPES: [&str; 2] = ["application/json", "text/event-stream"];

/// Headers a client may send to the upstream. Cookies, Origin, forwarding
/// headers and anything else stay on the Synapse side.
const FORWARDED_HEADERS: [&str; 5] = [
    "accept",
    "chatgpt-account-id",
    "openai-beta",
    "originator",
    "version",
];

/// Operator configuration: which ChatGPT origin the relay reaches.
#[derive(Clone, Debug)]
pub struct ChatgptRelayConfig {
    body_read_timeout: Duration,
    max_concurrent_requests: usize,
    upstream_origin: Url,
}

impl ChatgptRelayConfig {
    /// The production upstream, `https://chatgpt.com`.
    pub fn chatgpt() -> Self {
        Self::with_upstream_origin(CHATGPT_ORIGIN).expect("the ChatGPT origin is a valid origin")
    }

    /// A bare `http(s)://host[:port]` origin, for tests against a local
    /// upstream. Paths, queries, fragments and credentials are refused.
    pub fn with_upstream_origin(origin: &str) -> Option<Self> {
        let url = Url::parse(origin).ok()?;
        let bare = matches!(url.scheme(), "http" | "https")
            && url.host_str().is_some()
            && url.username().is_empty()
            && url.password().is_none()
            && url.path() == "/"
            && url.query().is_none()
            && url.fragment().is_none();
        bare.then_some(Self {
            body_read_timeout: DEFAULT_BODY_READ_TIMEOUT,
            max_concurrent_requests: DEFAULT_MAX_CONCURRENT_REQUESTS,
            upstream_origin: url,
        })
    }

    /// Bounds the upload of a request body once its slot is taken.
    pub fn with_body_read_timeout(mut self, timeout: Duration) -> Self {
        self.body_read_timeout = timeout;
        self
    }

    /// Caps the upstream requests in flight at once (at least one).
    pub fn with_max_concurrent_requests(mut self, limit: usize) -> Self {
        self.max_concurrent_requests = limit.max(1);
        self
    }

    /// `Some` only when `SYNAPSE_CHATGPT_RELAY` is exactly `true`.
    pub fn from_env() -> Option<Self> {
        Self::from_switch(std::env::var("SYNAPSE_CHATGPT_RELAY").ok().as_deref())
    }

    fn from_switch(value: Option<&str>) -> Option<Self> {
        (value == Some("true")).then(Self::chatgpt)
    }
}

pub(crate) struct ChatgptRelay {
    body_read_timeout: Duration,
    client: reqwest::Client,
    in_flight: Arc<Semaphore>,
    models_url: Url,
    responses_url: Url,
}

impl ChatgptRelay {
    pub(crate) fn new(config: &ChatgptRelayConfig) -> Self {
        let client = reqwest::Client::builder()
            .connect_timeout(CONNECT_TIMEOUT)
            .timeout(REQUEST_TIMEOUT)
            // The upstream is fixed: never follow it elsewhere, and never let
            // an ambient proxy variable redirect the bearer token.
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .build()
            .expect("the relay HTTP client configuration is valid");
        let join = |path| {
            config
                .upstream_origin
                .join(path)
                .expect("a fixed relay path joins a bare origin")
        };
        Self {
            body_read_timeout: config.body_read_timeout,
            client,
            in_flight: Arc::new(Semaphore::new(config.max_concurrent_requests)),
            models_url: join(MODELS_PATH),
            responses_url: join(RESPONSES_PATH),
        }
    }
}

/// Marks a refusal produced by the relay itself, so the client can tell it
/// apart from an answer of the upstream (an expired Synapse session is not an
/// expired ChatGPT token).
pub const RELAY_ERROR_HEADER: &str = "synapse-relay-error";

pub struct RelayError(StatusCode);

impl From<StatusCode> for RelayError {
    fn from(status: StatusCode) -> Self {
        Self(status)
    }
}

impl IntoResponse for RelayError {
    fn into_response(self) -> Response {
        let mut response = self.0.into_response();
        response.headers_mut().insert(
            HeaderName::from_static(RELAY_ERROR_HEADER),
            HeaderValue::from_static("1"),
        );
        no_store(response)
    }
}

#[derive(Serialize)]
pub struct RelayStatus {
    enabled: bool,
}

/// Lets a signed-in client discover that this instance relays ChatGPT calls.
pub async fn status(
    State(state): State<AppState>,
    headers: HeaderMap,
) -> Result<Response, RelayError> {
    relay(&state)?;
    authenticate(&state, &headers).await?;
    Ok(no_store(
        Json(RelayStatus { enabled: true }).into_response(),
    ))
}

pub async fn models(
    State(state): State<AppState>,
    method: Method,
    RawQuery(query): RawQuery,
    headers: HeaderMap,
) -> Result<Response, RelayError> {
    let relay = relay(&state)?;
    // axum also routes HEAD here; it must not trigger an upstream GET.
    if method != Method::GET {
        return Err(StatusCode::METHOD_NOT_ALLOWED.into());
    }
    authenticate(&state, &headers).await?;
    let client_version = client_version(query.as_deref()).ok_or(StatusCode::BAD_REQUEST)?;
    let forwarded = forwarded_headers(&headers)?;
    let mut url = relay.models_url.clone();
    url.query_pairs_mut()
        .append_pair("client_version", client_version);
    let permit = in_flight_permit(relay)?;
    let request = relay.client.get(url).headers(forwarded);
    Ok(relay_response(request.send().await, permit))
}

/// The body is read only after the Origin, the session and a slot are
/// checked, within a size and time bound: an anonymous client cannot make the
/// server buffer anything.
pub async fn responses(
    State(state): State<AppState>,
    headers: HeaderMap,
    body: Body,
) -> Result<Response, RelayError> {
    let relay = relay(&state)?;
    if !crate::http::security::required_origin_allowed(&headers, &state.allowed_origins) {
        return Err(StatusCode::FORBIDDEN.into());
    }
    authenticate(&state, &headers).await?;
    let mut forwarded = forwarded_headers(&headers)?;
    forwarded.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    let declared_length = headers
        .get(header::CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<usize>().ok());
    if declared_length.is_some_and(|length| length > MAX_REQUEST_BYTES) {
        return Err(StatusCode::PAYLOAD_TOO_LARGE.into());
    }
    let permit = in_flight_permit(relay)?;
    let body = tokio::time::timeout(
        relay.body_read_timeout,
        axum::body::to_bytes(body, MAX_REQUEST_BYTES),
    )
    .await
    .map_err(|_| StatusCode::REQUEST_TIMEOUT)?
    .map_err(|_| StatusCode::PAYLOAD_TOO_LARGE)?;
    let request = relay
        .client
        .post(relay.responses_url.clone())
        .headers(forwarded)
        .body(body);
    Ok(relay_response(request.send().await, permit))
}

fn relay(state: &AppState) -> Result<&Arc<ChatgptRelay>, StatusCode> {
    // Routes are only mounted when the relay is configured; this is a guard.
    state.chatgpt_relay.as_ref().ok_or(StatusCode::NOT_FOUND)
}

/// A slot among the bounded upstream requests, held until the relayed body
/// ends or is dropped.
fn in_flight_permit(relay: &ChatgptRelay) -> Result<OwnedSemaphorePermit, StatusCode> {
    relay
        .in_flight
        .clone()
        .try_acquire_owned()
        .map_err(|_| StatusCode::TOO_MANY_REQUESTS)
}

async fn authenticate(state: &AppState, headers: &HeaderMap) -> Result<(), StatusCode> {
    let pool = state.pool.as_ref().ok_or(StatusCode::SERVICE_UNAVAILABLE)?;
    let token = crate::http::vaults::session_token(headers).ok_or(StatusCode::UNAUTHORIZED)?;
    session::user_for(pool, &token, state.clock.now())
        .await
        .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?
        .ok_or(StatusCode::UNAUTHORIZED)
        .map(|_| ())
}

/// The only accepted query is `client_version=<digits and dots>`.
fn client_version(query: Option<&str>) -> Option<&str> {
    let value = query?.strip_prefix("client_version=")?;
    let valid = !value.is_empty()
        && value.len() <= MAX_CLIENT_VERSION_LEN
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || byte == b'.');
    valid.then_some(value)
}

/// Copies the allowlisted headers plus a well-formed bearer token.
fn forwarded_headers(headers: &HeaderMap) -> Result<HeaderMap, StatusCode> {
    let authorization = headers
        .get(header::AUTHORIZATION)
        .filter(|value| {
            value
                .to_str()
                .ok()
                .and_then(|value| value.strip_prefix("Bearer "))
                .is_some_and(|token| !token.trim().is_empty())
        })
        .ok_or(StatusCode::BAD_REQUEST)?;
    let mut authorization = authorization.clone();
    authorization.set_sensitive(true);
    let mut forwarded = HeaderMap::new();
    forwarded.insert(header::AUTHORIZATION, authorization);
    for name in FORWARDED_HEADERS {
        if let Some(value) = headers.get(name) {
            forwarded.insert(HeaderName::from_static(name), value.clone());
        }
    }
    Ok(forwarded)
}

/// Passes the upstream status, content type and body through, streaming the
/// body. Upstream cookies and other headers are dropped; failures carry no
/// upstream detail.
fn relay_response(
    result: Result<reqwest::Response, reqwest::Error>,
    permit: OwnedSemaphorePermit,
) -> Response {
    let Ok(upstream) = result else {
        return RelayError(StatusCode::BAD_GATEWAY).into_response();
    };
    let status =
        StatusCode::from_u16(upstream.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    let content_type = upstream
        .headers()
        .get(header::CONTENT_TYPE)
        .filter(|value| {
            value.to_str().is_ok_and(|value| {
                let essence = value.split(';').next().unwrap_or("").trim();
                RELAYED_CONTENT_TYPES
                    .iter()
                    .any(|allowed| essence.eq_ignore_ascii_case(allowed))
            })
        })
        .cloned()
        .unwrap_or_else(|| HeaderValue::from_static("application/octet-stream"));
    let body = upstream.bytes_stream().map(move |chunk| {
        let _held = &permit;
        chunk
    });
    let mut response = Response::new(Body::from_stream(body));
    *response.status_mut() = status;
    response
        .headers_mut()
        .insert(header::CONTENT_TYPE, content_type);
    no_store(response)
}

fn no_store(mut response: Response) -> Response {
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    response
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_an_exact_true_switch_enables_the_relay() {
        assert!(ChatgptRelayConfig::from_switch(Some("true")).is_some());
        for off in [None, Some("false"), Some("TRUE"), Some("1"), Some(" true")] {
            assert!(ChatgptRelayConfig::from_switch(off).is_none(), "{off:?}");
        }
    }

    #[test]
    fn client_version_accepts_only_a_dotted_version() {
        assert_eq!(
            client_version(Some("client_version=0.155.0")),
            Some("0.155.0")
        );
        for rejected in [
            None,
            Some(""),
            Some("client_version="),
            Some("client_version=0.1&x=1"),
            Some("client_version=%2e%2e"),
            Some("x=1&client_version=0.1"),
        ] {
            assert_eq!(client_version(rejected), None, "{rejected:?}");
        }
    }

    #[test]
    fn forwarded_headers_require_a_bearer_token() {
        let mut headers = HeaderMap::new();
        assert_eq!(forwarded_headers(&headers), Err(StatusCode::BAD_REQUEST));
        headers.insert(header::AUTHORIZATION, HeaderValue::from_static("Basic abc"));
        assert_eq!(forwarded_headers(&headers), Err(StatusCode::BAD_REQUEST));
        headers.insert(header::AUTHORIZATION, HeaderValue::from_static("Bearer  "));
        assert_eq!(forwarded_headers(&headers), Err(StatusCode::BAD_REQUEST));
        headers.insert(header::AUTHORIZATION, HeaderValue::from_static("Bearer t"));
        headers.insert(header::COOKIE, HeaderValue::from_static("session=s"));
        let forwarded = forwarded_headers(&headers).unwrap();
        assert_eq!(forwarded.len(), 1);
        assert_eq!(forwarded.get(header::AUTHORIZATION).unwrap(), "Bearer t");
    }
}
