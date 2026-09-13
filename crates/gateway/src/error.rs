//! Error responses in the shape the inbound protocol expects.
//!
//! Claude Code parses error bodies, so an error we invent must look like one
//! Anthropic would have sent. Transport errors are passed through verbatim
//! instead — the client already knows how to back off on a 429 or 529, and a
//! gateway that reshapes those interferes with retry logic it does not own.

use axum::response::{IntoResponse, Response};
use axum::Json;
use http::StatusCode;
use serde_json::json;

/// An Anthropic-shaped error body.
pub fn api_error(kind: &str, message: &str) -> Json<serde_json::Value> {
    Json(json!({
        "type": "error",
        "error": { "type": kind, "message": message },
    }))
}

pub fn bad_request(message: &str) -> Response {
    (
        StatusCode::BAD_REQUEST,
        api_error("invalid_request_error", message),
    )
        .into_response()
}

/// The caller authenticated fine but may not have what they asked for.
///
/// Distinct from the 401 in `auth`: that one means "we do not know you", this
/// one means "we know you, and this is not yours".
pub fn forbidden(message: &str) -> Response {
    (
        StatusCode::FORBIDDEN,
        api_error("permission_error", message),
    )
        .into_response()
}

pub fn not_found(message: &str) -> Response {
    (StatusCode::NOT_FOUND, api_error("not_found_error", message)).into_response()
}

pub fn not_implemented(message: &str) -> Response {
    (
        StatusCode::NOT_IMPLEMENTED,
        api_error("not_implemented_error", message),
    )
        .into_response()
}

pub fn upstream_unreachable(message: &str) -> Response {
    (StatusCode::BAD_GATEWAY, api_error("api_error", message)).into_response()
}
