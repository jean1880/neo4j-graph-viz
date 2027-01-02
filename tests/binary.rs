use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::body::{to_bytes, Body};
use axum::http::{header, Request, StatusCode};
use neo4j_graph_viz::build_router;
use neo4j_graph_viz::embed::EmbedOptions;
use neo4j_graph_viz::graph::{
    encode, FetchOptions, GraphData, GraphLink, GraphNode, FORMAT_VERSION,
};
use neo4j_graph_viz::layout::{LayoutOptions, Layouts};
use neo4j_graph_viz::search::SearchOptions;
use neo4j_graph_viz::state::{AppState, Source};
use nuvek_auth::{AuthConfig, Authenticator};
use tokio::sync::RwLock;
use tower::ServiceExt;

/// A small graph with accents, an emoji, an empty name, a self-loop and a repeated link.
fn sample() -> GraphData {
    let node =
        |id: &str, name: &str, label: &str, group: &str, deg, [x, y, z]: [f32; 3]| GraphNode {
            id: id.into(),
            name: name.into(),
            label: label.into(),
            group: group.into(),
            deg,
            props: BTreeMap::from([("note".to_string(), "private-note".to_string())]),
            x,
            y,
            z,
        };
    let link = |source: &str, target: &str, rel: &str| GraphLink {
        source: source.into(),
        target: target.into(),
        rel: rel.into(),
    };
    GraphData::new(
        vec![
            node("4:a:0", "Café 🦉", "Service", "Base", 3, [0.1, -2.5, 7.0]),
            node("4:a:1", "", "Hôte", "", 2, [1e6, 3.25, -0.5]),
            node("4:a:2", "\u{feff}日本", "Service", "", 3, [-0.0, 1e-7, 4.0]),
        ],
        vec![
            link("4:a:0", "4:a:1", "RUNS_ON"),
            link("4:a:2", "4:a:2", "SELF"),
            link("4:a:0", "4:a:1", "RUNS_ON"),
            link("4:a:2", "4:a:0", "Service"),
        ],
    )
}

/// Compares `actual` with a stored file, or rewrites the file when `UPDATE_SAMPLES` is set.
fn assert_stored(name: &str, actual: &[u8]) {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("frontend/tests/data")
        .join(name);
    if std::env::var_os("UPDATE_SAMPLES").is_some() {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, actual).unwrap();
    }
    assert!(
        std::fs::read(&path).unwrap() == actual,
        "{name} changed: raise FORMAT_VERSION on both sides if the format did, then run with UPDATE_SAMPLES=1"
    );
}

#[test]
fn stored_samples_match_what_the_server_sends() {
    let graph = sample();
    assert_stored("sample.json", &serde_json::to_vec(&graph).unwrap());
    assert_stored("graph-2d.bin", &encode(&graph, 2).unwrap());
    assert_stored("graph-3d.bin", &encode(&graph, 3).unwrap());
}

#[test]
fn binary_reply_carries_no_properties() {
    let bytes = encode(&sample(), 2).unwrap();
    let needle = b"private-note";
    assert!(!bytes.windows(needle.len()).any(|w| w == needle));
}

#[test]
fn links_to_missing_nodes_are_dropped_from_both_formats() {
    let mut graph = sample();
    graph.links.push(GraphLink {
        source: "4:a:0".into(),
        target: "gone".into(),
        rel: "RUNS_ON".into(),
    });
    let graph = GraphData::new(graph.nodes, graph.links);
    assert_eq!(graph.links.len(), 4);
    assert_eq!(graph.edge_pairs().len(), 4);
}

#[test]
fn an_empty_graph_encodes() {
    let bytes = encode(&GraphData::new(vec![], vec![]), 2).unwrap();
    assert_eq!(bytes.len(), 48);
}

#[tokio::test]
async fn the_route_answers_each_format() {
    let state = Arc::new(AppState {
        source: Source::Fixture {
            nodes: 12,
            edges_per_node: 2,
            seed: 42,
        },
        opts: FetchOptions::default(),
        layout: LayoutOptions::default(),
        search: SearchOptions::default(),
        embed: EmbedOptions::from_env().unwrap(),
        cache: RwLock::new(HashMap::new()),
        layouts: Arc::new(tokio::sync::Mutex::new(Layouts::open(
            None,
            LayoutOptions::default(),
        ))),
        ttl: Duration::from_secs(60),
        refreshing: Mutex::new(HashSet::new()),
        embeddings: RwLock::new(None),
    });
    let config = AuthConfig::from_lookup("NEO4J_VIZ_", |k| {
        (k == "NEO4J_VIZ_AUTH_MODE").then(|| "off".to_string())
    })
    .unwrap();
    let app = build_router(state, &Authenticator::new(config).unwrap(), false);

    for (query, status, content_type) in [
        ("", StatusCode::OK, "application/json"),
        ("?format=json", StatusCode::OK, "application/json"),
        ("?format=binary", StatusCode::OK, "application/octet-stream"),
        (
            "?format=other",
            StatusCode::BAD_REQUEST,
            "text/plain; charset=utf-8",
        ),
    ] {
        let request = Request::get(format!("/api/graph{query}"))
            .body(Body::empty())
            .unwrap();
        let reply = app.clone().oneshot(request).await.unwrap();
        assert_eq!(reply.status(), status, "{query}");
        assert_eq!(reply.headers()[header::CONTENT_TYPE], content_type);
        if query == "?format=binary" {
            let body = to_bytes(reply.into_body(), usize::MAX).await.unwrap();
            assert_eq!(&body[..4], b"NGVB");
            assert_eq!(body[4..8], FORMAT_VERSION.to_le_bytes());
            assert_eq!(body[8..12], (body.len() as u32).to_le_bytes());
        }
    }
}
