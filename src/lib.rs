//! Rust/axum backend for the Neo4j graph viewer.

pub mod api;
pub mod config;
pub mod embed;
pub mod graph;
pub mod layout;
pub mod search;
pub mod state;
pub mod util;

use std::sync::Arc;
use std::time::Duration;

use axum::{
    extract::State,
    http::{HeaderMap, StatusCode, Uri},
    response::{IntoResponse, Response},
    routing::get,
    Extension, Json, Router,
};
use neo4rs::query;
use nuvek_auth::Authenticator;
use nuvek_web::health;
use serde_json::json;
use tower_http::compression::CompressionLayer;

use crate::state::{AppState, Source};

/// Env prefix for `nuvek-auth` configuration (`NEO4J_VIZ_AUTH_MODE`, etc.).
pub const AUTH_ENV_PREFIX: &str = "NEO4J_VIZ_";

/// Builds the HTTP router: `nuvek-auth` gates the graph API routes. The UI is not served
/// from here; it ships inside the host app that embeds this API.
pub fn build_router(state: Arc<AppState>, auth: &Authenticator, compression: bool) -> Router {
    let protected = Router::new()
        .route("/api/graph", get(api::handler_graph))
        .route("/api/node/{id}", get(api::handler_node))
        .route("/api/search", get(api::handler_search))
        .layer(Extension(Arc::clone(&state)))
        .layer(auth.require_user());

    let mut app = Router::new()
        .merge(health::routes())
        .route("/readyz", get(readyz).with_state(state))
        .merge(nuvek_auth::routes(auth.clone()))
        .merge(protected)
        .fallback(not_found)
        .layer(Extension(auth.clone()));

    if compression {
        app = app.layer(CompressionLayer::new());
    }
    app
}

async fn readyz(State(state): State<Arc<AppState>>) -> impl IntoResponse {
    let ready = match &state.source {
        Source::Fixture { .. } => true,
        Source::Neo4j(graph) => tokio::time::timeout(Duration::from_secs(2), async {
            let mut rows = graph.execute(query("RETURN 1")).await.ok()?;
            rows.next().await.ok().flatten()
        })
        .await
        .ok()
        .flatten()
        .is_some(),
    };
    if ready {
        (StatusCode::OK, Json(json!({ "status": "ok" })))
    } else {
        (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({ "status": "unavailable" })),
        )
    }
}

/// Unknown paths: `/api` routes answer 401 to anonymous callers (so their existence is not
/// revealed) and a JSON 404 once signed in; everything else is a JSON 404.
async fn not_found(
    Extension(auth): Extension<Authenticator>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    let path = uri.path();
    if path == "/api" || path.starts_with("/api/") {
        if let Err(e) = auth.authenticate(&headers).await {
            return e.into_response();
        }
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "NOT_FOUND", "message": "unknown api route" })),
        )
            .into_response();
    }
    (
        StatusCode::NOT_FOUND,
        Json(json!({ "error": "NOT_FOUND", "message": "not found" })),
    )
        .into_response()
}
