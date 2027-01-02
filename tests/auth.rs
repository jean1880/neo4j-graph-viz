use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::Body;
use axum::http::{header, Request, StatusCode};
use neo4j_graph_viz::build_router;
use neo4j_graph_viz::embed::EmbedOptions;
use neo4j_graph_viz::graph::FetchOptions;
use neo4j_graph_viz::layout::{LayoutOptions, Layouts};
use neo4j_graph_viz::search::SearchOptions;
use neo4j_graph_viz::state::{AppState, Source};
use nuvek_auth::{AuthConfig, Authenticator};
use tokio::sync::RwLock;
use tower::ServiceExt;

const TEST_TOKEN: &str = "tttttttttttttttttttttttttttttttt";

fn test_state() -> Arc<AppState> {
    Arc::new(AppState {
        source: Source::Fixture {
            nodes: 12,
            edges_per_node: 2,
            seed: 42,
        },
        opts: FetchOptions::default(),
        layout: LayoutOptions::default(),
        search: SearchOptions::default(),
        embed: EmbedOptions::from_env().expect("embed"),
        cache: RwLock::new(HashMap::new()),
        layouts: Arc::new(tokio::sync::Mutex::new(Layouts::open(
            None,
            LayoutOptions::default(),
        ))),
        ttl: Duration::from_secs(60),
        refreshing: Mutex::new(HashSet::new()),
        embeddings: RwLock::new(None),
    })
}

fn token_auth() -> Authenticator {
    let vars = HashMap::from([
        ("NEO4J_VIZ_AUTH_MODE".to_string(), "token".to_string()),
        (
            "NEO4J_VIZ_PUBLIC_ORIGIN".to_string(),
            "https://graph.example.com".to_string(),
        ),
        ("NEO4J_VIZ_API_TOKEN".to_string(), TEST_TOKEN.to_string()),
    ]);
    let cfg = AuthConfig::from_lookup("NEO4J_VIZ_", |k| vars.get(k).cloned()).expect("config");
    Authenticator::new(cfg).expect("authenticator")
}

#[test]
fn deny_labels_default_blocks_secret_and_memory() {
    let opts = FetchOptions::default();
    assert_eq!(opts.deny_labels, vec!["Secret", "Memory"]);
    let from_env = FetchOptions::from_env().expect("from_env");
    assert_eq!(from_env.deny_labels, vec!["Secret", "Memory"]);
}

#[tokio::test]
async fn graph_routes_require_auth_while_health_readyz_and_config_are_public() {
    let auth = token_auth();
    let app = build_router(test_state(), &auth, false);

    for public in ["/healthz", "/readyz", "/api/auth/config"] {
        let resp = app
            .clone()
            .oneshot(Request::get(public).body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK, "public {public}");
    }

    for path in [
        "/api",
        "/api/graph",
        "/api/node/1",
        "/api/search?q=test",
        "/api/unknown",
    ] {
        let anon = app
            .clone()
            .oneshot(Request::get(path).body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(anon.status(), StatusCode::UNAUTHORIZED, "anonymous {path}");
    }

    let wrong_method = app
        .clone()
        .oneshot(Request::post("/api/graph").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(wrong_method.status(), StatusCode::UNAUTHORIZED);

    let authed = app
        .clone()
        .oneshot(
            Request::get("/api/graph")
                .header("authorization", format!("Bearer {TEST_TOKEN}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(authed.status(), StatusCode::OK);

    let unknown_authed = app
        .oneshot(
            Request::get("/api/unknown")
                .header("authorization", format!("Bearer {TEST_TOKEN}"))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(unknown_authed.status(), StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn root_serves_no_html_shell() {
    let auth = token_auth();
    let app = build_router(test_state(), &auth, false);

    for path in ["/", "/index.html", "/assets/index.js", "/some/page"] {
        let resp = app
            .clone()
            .oneshot(Request::get(path).body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::NOT_FOUND, "anonymous {path}");
        let content_type = resp
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("");
        assert!(
            !content_type.starts_with("text/html"),
            "{path} returned {content_type}"
        );
        assert!(
            resp.headers()
                .get(header::CONTENT_SECURITY_POLICY)
                .is_none(),
            "{path} carries a shell CSP"
        );
    }
}
