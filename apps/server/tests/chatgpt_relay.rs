//! Opt-in ChatGPT relay (ADR 0026): the routes exist only when the operator
//! enables them, require a Synapse session, reach one fixed upstream and pass
//! through only the allowlisted headers.

use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
};

use axum::{
    Router,
    body::{Body, Bytes, to_bytes},
    extract::State,
    http::{HeaderMap, Method, Request, StatusCode, Uri, header},
    response::IntoResponse,
    routing::any,
};
use sqlx::postgres::PgPoolOptions;
use synapse_server::{
    RouterSettings,
    auth::{mail::RecordingMailer, session::SystemClock},
    http::assistant_relay::{ChatgptRelayConfig, RELAY_ERROR_HEADER},
};
use tower::ServiceExt;
use uuid::Uuid;

mod common;

const ORIGIN: &str = "https://synapse.local";

#[derive(Clone, Debug)]
struct Recorded {
    body: Bytes,
    headers: HeaderMap,
    method: Method,
    uri: Uri,
}

#[derive(Clone, Default)]
struct Upstream {
    requests: Arc<Mutex<Vec<Recorded>>>,
    /// Answer with a redirect instead of a body.
    redirect: Arc<AtomicBool>,
    /// Answer with an HTML page, like a Cloudflare challenge.
    html: Arc<AtomicBool>,
    /// When set, hold every answer until notified.
    hold: Arc<Mutex<Option<Arc<tokio::sync::Notify>>>>,
}

impl Upstream {
    fn requests(&self) -> Vec<Recorded> {
        self.requests.lock().unwrap().clone()
    }
}

async fn upstream_handler(
    State(upstream): State<Upstream>,
    method: Method,
    uri: Uri,
    headers: HeaderMap,
    body: Bytes,
) -> impl IntoResponse {
    let path = uri.path().to_owned();
    upstream.requests.lock().unwrap().push(Recorded {
        body,
        headers,
        method,
        uri,
    });
    let hold = upstream.hold.lock().unwrap().clone();
    if let Some(hold) = hold {
        hold.notified().await;
    }
    if upstream.html.load(Ordering::SeqCst) {
        return (
            StatusCode::FORBIDDEN,
            [(header::CONTENT_TYPE, "text/html; charset=utf-8")],
            "<html><script>challenge()</script></html>",
        )
            .into_response();
    }
    if upstream.redirect.load(Ordering::SeqCst) {
        return (
            StatusCode::TEMPORARY_REDIRECT,
            [(header::LOCATION, "/backend-api/codex/elsewhere")],
        )
            .into_response();
    }
    let set_cookie = (header::SET_COOKIE, "__cf_bm=upstream; Path=/");
    match path.as_str() {
        "/backend-api/codex/models" => (
            StatusCode::OK,
            [(header::CONTENT_TYPE, "application/json"), set_cookie],
            r#"{"models":[{"slug":"gpt-test"}]}"#,
        )
            .into_response(),
        "/backend-api/codex/responses" => (
            StatusCode::OK,
            [(header::CONTENT_TYPE, "text/event-stream"), set_cookie],
            "data: {\"type\":\"response.completed\"}\n\n",
        )
            .into_response(),
        _ => StatusCode::IM_A_TEAPOT.into_response(),
    }
}

async fn spawn_upstream() -> (Upstream, String) {
    let upstream = Upstream::default();
    let app = Router::new()
        .fallback(any(upstream_handler))
        .with_state(upstream.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    (upstream, format!("http://{address}"))
}

fn settings(
    pool: Option<sqlx::PgPool>,
    mailer: Arc<RecordingMailer>,
    chatgpt_relay: Option<ChatgptRelayConfig>,
) -> RouterSettings {
    RouterSettings {
        allow_public_signup: true,
        blob_store: None,
        chatgpt_relay,
        clock: Arc::new(SystemClock),
        cookie_secure: false,
        csrf_origin: ORIGIN.to_owned(),
        enable_hsts: false,
        mailer,
        pool,
        public_origin: ORIGIN.to_owned(),
    }
}

/// Returns a relay-enabled router, a valid session cookie and the upstream log.
async fn signed_in_relay() -> (common::TestDatabaseLock, Router, String, Upstream) {
    signed_in_relay_with(|origin| {
        ChatgptRelayConfig::with_upstream_origin(origin).expect("upstream origin")
    })
    .await
}

async fn signed_in_relay_with(
    config: impl FnOnce(&str) -> ChatgptRelayConfig,
) -> (common::TestDatabaseLock, Router, String, Upstream) {
    let lock = common::test_database_lock().await;
    let pool = PgPoolOptions::new()
        .max_connections(1)
        .connect("postgres://postgres@127.0.0.1:55432/synapse_test")
        .await
        .unwrap();
    reset_schema(&pool).await;
    synapse_server::run_migrations(&pool).await.unwrap();

    let (upstream, upstream_origin) = spawn_upstream().await;
    let mailer = Arc::new(RecordingMailer::default());
    let app = synapse_server::router_with_settings(settings(
        Some(pool),
        mailer.clone(),
        Some(config(&upstream_origin)),
    ));

    let email = format!("relay-{}@example.test", Uuid::new_v4());
    let credentials = format!(r#"{{"email":"{email}","password":"a secure password"}}"#);
    let signup = app
        .clone()
        .oneshot(json_post("/auth/signup", credentials.clone()))
        .await
        .unwrap();
    assert!(signup.status().is_success(), "signup {}", signup.status());
    let token = mailer.activation_token().expect("activation mail");
    let activated = app
        .clone()
        .oneshot(json_post(
            "/auth/activate",
            format!(r#"{{"token":"{token}"}}"#),
        ))
        .await
        .unwrap();
    assert_eq!(activated.status(), StatusCode::NO_CONTENT);
    let login = app
        .clone()
        .oneshot(json_post("/auth/login", credentials))
        .await
        .unwrap();
    assert_eq!(login.status(), StatusCode::NO_CONTENT);
    let cookie = login
        .headers()
        .get_all(header::SET_COOKIE)
        .iter()
        .find_map(|value| {
            let value = value.to_str().ok()?;
            value
                .starts_with("session=")
                .then(|| value.split(';').next().unwrap_or(value).to_owned())
        })
        .expect("session cookie");
    (lock, app, cookie, upstream)
}

fn json_post(uri: &str, body: String) -> Request<Body> {
    Request::builder()
        .method("POST")
        .uri(uri)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Body::from(body))
        .unwrap()
}

fn models_request(cookie: &str, query: &str) -> Request<Body> {
    Request::builder()
        .method("GET")
        .uri(format!("/v1/assistant/chatgpt/models{query}"))
        .header(header::COOKIE, cookie)
        .header(header::AUTHORIZATION, "Bearer chatgpt-access-token")
        .header("ChatGPT-Account-ID", "account-123")
        .header("originator", "codex_cli_rs")
        .header("version", "0.155.0")
        .header(header::ACCEPT, "application/json")
        .header("x-forwarded-for", "198.51.100.7")
        .header("x-unlisted", "must-not-leave")
        .body(Body::empty())
        .unwrap()
}

fn responses_request(cookie: &str, origin: &str, body: impl Into<Body>) -> Request<Body> {
    Request::builder()
        .method("POST")
        .uri("/v1/assistant/chatgpt/responses")
        .header(header::COOKIE, cookie)
        .header(header::ORIGIN, origin)
        .header(header::CONTENT_TYPE, "application/json")
        .header(header::AUTHORIZATION, "Bearer chatgpt-access-token")
        .header(header::ACCEPT, "text/event-stream")
        .header("OpenAI-Beta", "responses=experimental")
        .header("originator", "codex_cli_rs")
        .header("version", "0.155.0")
        .body(body.into())
        .unwrap()
}

async fn body_text(response: axum::response::Response) -> String {
    String::from_utf8(
        to_bytes(response.into_body(), 1024 * 1024)
            .await
            .unwrap()
            .to_vec(),
    )
    .unwrap()
}

#[tokio::test]
async fn relay_routes_do_not_exist_unless_the_operator_enables_them() {
    let app = synapse_server::router_with_settings(settings(
        None,
        Arc::new(RecordingMailer::default()),
        None,
    ));
    for request in [
        Request::get("/v1/assistant/chatgpt/relay")
            .body(Body::empty())
            .unwrap(),
        Request::get("/v1/assistant/chatgpt/models")
            .body(Body::empty())
            .unwrap(),
        responses_request("session=x", ORIGIN, "{}"),
    ] {
        let response = app.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::NOT_FOUND);
    }
}

#[tokio::test]
async fn relay_refuses_requests_without_a_synapse_session() {
    let (_lock, app, _cookie, upstream) = signed_in_relay().await;
    let status = app
        .clone()
        .oneshot(
            Request::get("/v1/assistant/chatgpt/relay")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(status.status(), StatusCode::UNAUTHORIZED);
    let models = app
        .clone()
        .oneshot(models_request("session=not-a-session", ""))
        .await
        .unwrap();
    assert_eq!(models.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(models.headers().get(RELAY_ERROR_HEADER).unwrap(), "1");
    let responses = app
        .oneshot(responses_request("session=not-a-session", ORIGIN, "{}"))
        .await
        .unwrap();
    assert_eq!(responses.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(responses.headers().get(RELAY_ERROR_HEADER).unwrap(), "1");
    assert!(upstream.requests().is_empty());
}

#[tokio::test]
async fn relay_status_is_announced_to_a_signed_in_client() {
    let (_lock, app, cookie, upstream) = signed_in_relay().await;
    let response = app
        .oneshot(
            Request::get("/v1/assistant/chatgpt/relay")
                .header(header::COOKIE, &cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        response.headers().get(header::CACHE_CONTROL).unwrap(),
        "no-store"
    );
    assert_eq!(body_text(response).await, r#"{"enabled":true}"#);
    assert!(upstream.requests().is_empty());
}

#[tokio::test]
async fn models_reach_the_fixed_upstream_with_allowlisted_headers_only() {
    let (_lock, app, cookie, upstream) = signed_in_relay().await;
    let response = app
        .oneshot(models_request(&cookie, "?client_version=0.155.0"))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        response.headers().get(header::CONTENT_TYPE).unwrap(),
        "application/json"
    );
    assert_eq!(
        response.headers().get(header::CACHE_CONTROL).unwrap(),
        "no-store"
    );
    let upstream_cookies: Vec<_> = response
        .headers()
        .get_all(header::SET_COOKIE)
        .iter()
        .collect();
    assert!(upstream_cookies.is_empty(), "{upstream_cookies:?}");
    assert_eq!(
        body_text(response).await,
        r#"{"models":[{"slug":"gpt-test"}]}"#
    );

    let requests = upstream.requests();
    assert_eq!(requests.len(), 1);
    let forwarded = &requests[0];
    assert_eq!(forwarded.method, Method::GET);
    assert_eq!(
        forwarded.uri.to_string(),
        "/backend-api/codex/models?client_version=0.155.0"
    );
    assert_eq!(
        forwarded.headers.get(header::AUTHORIZATION).unwrap(),
        "Bearer chatgpt-access-token"
    );
    assert_eq!(
        forwarded.headers.get("chatgpt-account-id").unwrap(),
        "account-123"
    );
    assert_eq!(forwarded.headers.get("originator").unwrap(), "codex_cli_rs");
    assert_eq!(forwarded.headers.get("version").unwrap(), "0.155.0");
    for absent in [
        header::COOKIE.as_str(),
        "x-forwarded-for",
        "x-unlisted",
        header::ORIGIN.as_str(),
    ] {
        assert!(
            forwarded.headers.get(absent).is_none(),
            "{absent} must not be forwarded"
        );
    }
    assert!(forwarded.body.is_empty());
}

#[tokio::test]
async fn models_reject_an_unexpected_query_before_contacting_the_upstream() {
    let (_lock, app, cookie, upstream) = signed_in_relay().await;
    for query in [
        "",
        "?client_version=../../x",
        "?client_version=0.155.0&target=https://evil.example",
        "?client_version=",
    ] {
        let response = app
            .clone()
            .oneshot(models_request(&cookie, query))
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST, "query {query}");
    }
    assert!(upstream.requests().is_empty());
}

#[tokio::test]
async fn relay_requires_a_bearer_token_for_the_upstream() {
    let (_lock, app, cookie, upstream) = signed_in_relay().await;
    let response = app
        .oneshot(
            Request::get("/v1/assistant/chatgpt/models?client_version=0.155.0")
                .header(header::COOKIE, &cookie)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    assert!(upstream.requests().is_empty());
}

#[tokio::test]
async fn responses_require_the_allowlisted_origin() {
    let (_lock, app, cookie, upstream) = signed_in_relay().await;
    let response = app
        .oneshot(responses_request(&cookie, "https://evil.example", "{}"))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    assert!(upstream.requests().is_empty());
}

#[tokio::test]
async fn responses_are_relayed_unchanged_in_both_directions() {
    let (_lock, app, cookie, upstream) = signed_in_relay().await;
    let payload = r#"{"model":"gpt-test","stream":true,"store":false}"#;
    let response = app
        .oneshot(responses_request(&cookie, ORIGIN, payload))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(
        response.headers().get(header::CONTENT_TYPE).unwrap(),
        "text/event-stream"
    );
    assert!(response.headers().get(header::SET_COOKIE).is_none());
    assert_eq!(
        body_text(response).await,
        "data: {\"type\":\"response.completed\"}\n\n"
    );

    let requests = upstream.requests();
    assert_eq!(requests.len(), 1);
    let forwarded = &requests[0];
    assert_eq!(forwarded.method, Method::POST);
    assert_eq!(forwarded.uri.to_string(), "/backend-api/codex/responses");
    assert_eq!(forwarded.body, payload.as_bytes());
    assert_eq!(
        forwarded.headers.get(header::CONTENT_TYPE).unwrap(),
        "application/json"
    );
    assert_eq!(
        forwarded.headers.get("openai-beta").unwrap(),
        "responses=experimental"
    );
    assert!(forwarded.headers.get(header::COOKIE).is_none());
    assert!(forwarded.headers.get(header::ORIGIN).is_none());
}

#[tokio::test]
async fn upstream_redirects_are_returned_without_being_followed() {
    let (_lock, app, cookie, upstream) = signed_in_relay().await;
    upstream.redirect.store(true, Ordering::SeqCst);
    let response = app
        .oneshot(models_request(&cookie, "?client_version=0.155.0"))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::TEMPORARY_REDIRECT);
    assert!(response.headers().get(RELAY_ERROR_HEADER).is_none());
    assert!(response.headers().get(header::LOCATION).is_none());
    assert_eq!(upstream.requests().len(), 1);
}

#[tokio::test]
async fn an_unreachable_upstream_answers_502_without_detail() {
    let closed = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let closed_origin = format!("http://{}", closed.local_addr().unwrap());
    drop(closed);
    let (_lock, app, cookie, _upstream) = signed_in_relay_with(|_| {
        ChatgptRelayConfig::with_upstream_origin(&closed_origin).expect("closed origin")
    })
    .await;
    let response = app
        .oneshot(responses_request(&cookie, ORIGIN, "{}"))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::BAD_GATEWAY);
    assert_eq!(response.headers().get(RELAY_ERROR_HEADER).unwrap(), "1");
    assert_eq!(body_text(response).await, "");
}

#[tokio::test]
async fn oversized_request_bodies_are_refused_before_the_upstream() {
    let (_lock, app, cookie, upstream) = signed_in_relay().await;
    let oversized = vec![b'a'; synapse_server::http::assistant_relay::MAX_REQUEST_BYTES + 1];
    let response = app
        .oneshot(responses_request(&cookie, ORIGIN, oversized))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE);
    assert!(upstream.requests().is_empty());
}

#[tokio::test]
async fn in_flight_upstream_requests_are_bounded() {
    let (_lock, app, cookie, upstream) = signed_in_relay_with(|origin| {
        ChatgptRelayConfig::with_upstream_origin(origin)
            .expect("upstream origin")
            .with_max_concurrent_requests(1)
    })
    .await;
    let release = Arc::new(tokio::sync::Notify::new());
    *upstream.hold.lock().unwrap() = Some(release.clone());

    let first = tokio::spawn(
        app.clone()
            .oneshot(models_request(&cookie, "?client_version=0.155.0")),
    );
    while upstream.requests().is_empty() {
        tokio::task::yield_now().await;
    }
    let second = app
        .clone()
        .oneshot(models_request(&cookie, "?client_version=0.155.0"))
        .await
        .unwrap();
    assert_eq!(second.status(), StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(second.headers().get(RELAY_ERROR_HEADER).unwrap(), "1");

    release.notify_one();
    let first = first.await.unwrap().unwrap();
    assert_eq!(first.status(), StatusCode::OK);
    *upstream.hold.lock().unwrap() = None;
    assert_eq!(
        body_text(first).await,
        r#"{"models":[{"slug":"gpt-test"}]}"#
    );

    let third = app
        .oneshot(models_request(&cookie, "?client_version=0.155.0"))
        .await
        .unwrap();
    assert_eq!(third.status(), StatusCode::OK);
}

fn endless_body() -> Body {
    Body::from_stream(futures_util::stream::pending::<Result<Bytes, std::io::Error>>())
}

#[tokio::test]
async fn bodies_are_not_read_before_the_origin_and_session_checks() {
    let (_lock, app, cookie, upstream) = signed_in_relay().await;
    for (cookie, origin, expected) in [
        ("session=not-a-session", ORIGIN, StatusCode::UNAUTHORIZED),
        (
            cookie.as_str(),
            "https://evil.example",
            StatusCode::FORBIDDEN,
        ),
    ] {
        let response = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            app.clone()
                .oneshot(responses_request(cookie, origin, endless_body())),
        )
        .await
        .expect("refused without waiting for the body")
        .unwrap();
        assert_eq!(response.status(), expected);
    }
    assert!(upstream.requests().is_empty());
}

#[tokio::test]
async fn a_stalled_upload_times_out_and_frees_its_slot() {
    let (_lock, app, cookie, upstream) = signed_in_relay_with(|origin| {
        ChatgptRelayConfig::with_upstream_origin(origin)
            .expect("upstream origin")
            .with_max_concurrent_requests(1)
            .with_body_read_timeout(std::time::Duration::from_millis(200))
    })
    .await;
    let stalled = app
        .clone()
        .oneshot(responses_request(&cookie, ORIGIN, endless_body()))
        .await
        .unwrap();
    assert_eq!(stalled.status(), StatusCode::REQUEST_TIMEOUT);
    assert_eq!(stalled.headers().get(RELAY_ERROR_HEADER).unwrap(), "1");
    let next = app
        .oneshot(responses_request(&cookie, ORIGIN, "{}"))
        .await
        .unwrap();
    assert_eq!(next.status(), StatusCode::OK);
    assert_eq!(upstream.requests().len(), 1);
}

#[tokio::test]
async fn oversized_streamed_bodies_without_a_length_are_refused() {
    let (_lock, app, cookie, upstream) = signed_in_relay().await;
    let chunk = Bytes::from(vec![b'a'; 1024 * 1024]);
    let chunks = (0..9).map(move |_| Ok::<_, std::io::Error>(chunk.clone()));
    let response = app
        .oneshot(responses_request(
            &cookie,
            ORIGIN,
            Body::from_stream(futures_util::stream::iter(chunks)),
        ))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::PAYLOAD_TOO_LARGE);
    assert!(upstream.requests().is_empty());
}

#[tokio::test]
async fn head_requests_never_reach_the_upstream() {
    let (_lock, app, cookie, upstream) = signed_in_relay().await;
    let mut request = models_request(&cookie, "?client_version=0.155.0");
    *request.method_mut() = Method::HEAD;
    let response = app.oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::METHOD_NOT_ALLOWED);
    assert!(upstream.requests().is_empty());
}

#[tokio::test]
async fn unexpected_upstream_content_types_are_served_as_bytes() {
    let (_lock, app, cookie, upstream) = signed_in_relay().await;
    upstream.html.store(true, Ordering::SeqCst);
    let response = app
        .oneshot(models_request(&cookie, "?client_version=0.155.0"))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::FORBIDDEN);
    assert_eq!(
        response.headers().get(header::CONTENT_TYPE).unwrap(),
        "application/octet-stream"
    );
    assert!(response.headers().get(RELAY_ERROR_HEADER).is_none());
}

#[tokio::test]
async fn relay_without_a_database_answers_503() {
    let app = synapse_server::router_with_settings(settings(
        None,
        Arc::new(RecordingMailer::default()),
        Some(ChatgptRelayConfig::chatgpt()),
    ));
    let response = app
        .oneshot(
            Request::get("/v1/assistant/chatgpt/relay")
                .header(header::COOKIE, "session=x")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(response.headers().get(RELAY_ERROR_HEADER).unwrap(), "1");
}

#[derive(Clone, Default)]
struct CapturedLogs(Arc<Mutex<Vec<u8>>>);

impl std::io::Write for CapturedLogs {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

#[tokio::test]
async fn relayed_tokens_and_notes_never_reach_the_logs() {
    let (_lock, app, cookie, upstream) = signed_in_relay().await;
    let logs = CapturedLogs::default();
    let writer = logs.clone();
    let subscriber = tracing_subscriber::fmt()
        .with_max_level(tracing::Level::TRACE)
        .with_writer(move || writer.clone())
        .finish();
    let _guard = tracing::subscriber::set_default(subscriber);
    // reqwest and hyper log through the `log` crate; capture those records too.
    let _ = tracing_log::LogTracer::init();

    let note = r##"{"input":[{"content":"# Journal intime relayé"}]}"##;
    let response = app
        .oneshot(responses_request(&cookie, ORIGIN, note))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    body_text(response).await;
    assert_eq!(upstream.requests().len(), 1);

    let captured = String::from_utf8(logs.0.lock().unwrap().clone()).unwrap();
    assert!(
        captured.contains("/v1/assistant/chatgpt/responses"),
        "the request log was not captured: {captured}"
    );
    for secret in [
        "chatgpt-access-token",
        "Journal intime",
        cookie.trim_start_matches("session="),
    ] {
        assert!(!captured.contains(secret), "{secret} leaked into the logs");
    }
}

#[test]
fn the_upstream_origin_must_be_a_bare_http_origin() {
    for rejected in [
        "ftp://chatgpt.com",
        "https://chatgpt.com/backend-api",
        "https://chatgpt.com?x=1",
        "https://user@chatgpt.com",
        "not a url",
    ] {
        assert!(
            ChatgptRelayConfig::with_upstream_origin(rejected).is_none(),
            "{rejected} must be rejected"
        );
    }
    assert!(ChatgptRelayConfig::with_upstream_origin("https://chatgpt.com").is_some());
}

async fn reset_schema(pool: &sqlx::PgPool) {
    // Wipes synapse_test only. Interactive local accounts must use synapse_dev.
    sqlx::query("DROP SCHEMA public CASCADE")
        .execute(pool)
        .await
        .unwrap();
    sqlx::query("CREATE SCHEMA public")
        .execute(pool)
        .await
        .unwrap();
}
