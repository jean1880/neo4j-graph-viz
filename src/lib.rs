//! Rust/axum backend for the Neo4j graph viewer.

pub mod api;
pub mod config;
pub mod embed;
pub mod graph;
pub mod layout;
pub mod search;
pub mod state;
pub mod util;

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result};
use axum::{
    extract::State,
    http::{header, HeaderMap, HeaderValue, StatusCode, Uri},
    response::{Html, IntoResponse, Response},
    routing::get,
    Extension, Json, Router,
};
use neo4rs::query;
use nuvek_auth::{csp, Authenticator};
use nuvek_web::{health, serve};
use serde_json::json;
use tower_http::compression::CompressionLayer;
use tower_http::services::ServeDir;

use crate::state::{AppState, Source};

/// Env prefix for `nuvek-auth` configuration (`NEO4J_VIZ_AUTH_MODE`, etc.).
pub const AUTH_ENV_PREFIX: &str = "NEO4J_VIZ_";

#[derive(Clone)]
struct SpaShell {
    index_path: PathBuf,
    csp: HeaderValue,
    auth: Authenticator,
}

/// Builds the HTTP router with `nuvek-auth` gating all graph API routes and serving the SPA
/// with a strict Content-Security-Policy.
pub fn build_router(
    state: Arc<AppState>,
    auth: &Authenticator,
    dist_dir: Option<PathBuf>,
    compression: bool,
) -> Result<Router> {
    let csp_header = HeaderValue::from_str(&csp::spa_policy(auth.issuer()))
        .context("invalid Content-Security-Policy header")?;

    let protected = Router::new()
        .route("/api/graph", get(api::handler_graph))
        .route("/api/node/{id}", get(api::handler_node))
        .route("/api/search", get(api::handler_search))
        .layer(Extension(Arc::clone(&state)))
        .layer(auth.require_user());

    let assets = match dist_dir {
        Some(dir) => serve::SpaAssets::new(dir),
        None => serve::SpaAssets::detect(&["/app/dist", "frontend/dist"]),
    };

    let shell = Arc::new(SpaShell {
        index_path: assets.index_path,
        csp: csp_header,
        auth: auth.clone(),
    });

    let mut app = Router::new()
        .merge(health::routes())
        .route("/readyz", get(readyz).with_state(state))
        .merge(nuvek_auth::routes(auth.clone()))
        .merge(protected)
        .nest_service("/assets", ServeDir::new(assets.dist_dir.join("assets")))
        .fallback(spa_fallback)
        .layer(Extension(shell));

    if compression {
        app = app.layer(CompressionLayer::new());
    }
    Ok(app)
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

async fn spa_fallback(
    Extension(shell): Extension<Arc<SpaShell>>,
    headers: HeaderMap,
    uri: Uri,
) -> Response {
    let path = uri.path();
    if path == "/api" || path.starts_with("/api/") {
        if let Err(e) = shell.auth.authenticate(&headers).await {
            return e.into_response();
        }
        return (
            StatusCode::NOT_FOUND,
            Json(json!({ "error": "NOT_FOUND", "message": "unknown api route" })),
        )
            .into_response();
    }

    let mut resp = match tokio::fs::read_to_string(&shell.index_path).await {
        Ok(html) => Html(html).into_response(),
        Err(_) => (StatusCode::NOT_FOUND, "frontend not built").into_response(),
    };
    resp.headers_mut()
        .insert(header::CONTENT_SECURITY_POLICY, shell.csp.clone());
    resp.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("no-cache, no-store, must-revalidate"),
    );
    resp
}
