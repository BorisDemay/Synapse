//! Closed native bridge between the Synapse web client and one validated
//! instance, shared by the native shells of the web client (ADR 0011).
//!
//! The webview has no filesystem or arbitrary HTTP permission. It can only
//! configure one validated Synapse instance and invoke the closed request enum
//! from [`http`]. The session cookie stays in Rust; a remembered device may
//! persist that opaque token in the application data directory, never in Vue.

#![forbid(unsafe_code)]

pub mod bridge;
pub mod http;

pub use bridge::{InstanceBridge, remembered_session_path};
pub use http::TransportPolicy;
