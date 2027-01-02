use std::collections::{BTreeMap, HashMap, HashSet};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use axum::body::{to_bytes, Body};
use axum::http::{header, Request, StatusCode};
use axum::Router;
use neo4j_graph_viz::build_router;
use neo4j_graph_viz::embed::EmbedOptions;
use neo4j_graph_viz::graph::{encode, fixture, FetchOptions, GraphData, GraphLink, GraphNode};
use neo4j_graph_viz::layout::{rest_after, Kept, LayoutOptions, Layouts, SEED_STEP};
use neo4j_graph_viz::search::SearchOptions;
use neo4j_graph_viz::state::{AppState, Source};
use nuvek_auth::{AuthConfig, Authenticator};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::RwLock;
use tower::ServiceExt;

const MOVE_LIMIT: f32 = 0.001;
const NEAR_LIMIT: f32 = 2.0;
const PATIENCE: Duration = Duration::from_secs(120);

/// Returns options that lay a small graph out quickly.
fn quick() -> LayoutOptions {
    LayoutOptions {
        iterations: 120,
        ..LayoutOptions::default()
    }
}

/// Returns a graph whose first nodes and links are the same for every size.
fn graph(nodes: usize) -> GraphData {
    fixture(nodes, 3, 42, &FetchOptions::default())
}

/// Returns a graph with these links on top of those it has, adding the nodes they name.
fn with_links(graph: GraphData, links: &[(&str, &str)]) -> GraphData {
    let mut nodes = graph.nodes;
    let mut all = graph.links;
    for (source, target) in links {
        for id in [source, target] {
            if !nodes.iter().any(|n| n.id == **id) {
                nodes.push(GraphNode {
                    id: id.to_string(),
                    name: String::new(),
                    label: "Service".into(),
                    group: String::new(),
                    deg: 1,
                    props: BTreeMap::new(),
                    x: 0.0,
                    y: 0.0,
                    z: 0.0,
                });
            }
        }
        all.push(GraphLink {
            source: source.to_string(),
            target: target.to_string(),
            rel: "LINKS_TO".into(),
        });
    }
    GraphData::new(nodes, all)
}

/// Returns the distance between two nodes.
fn apart(a: &GraphNode, b: &GraphNode) -> f32 {
    ((a.x - b.x).powi(2) + (a.y - b.y).powi(2) + (a.z - b.z).powi(2)).sqrt()
}

/// Returns the largest distance along one axis.
fn size(graph: &GraphData) -> f32 {
    let span = |of: fn(&GraphNode) -> f32| {
        let all = graph.nodes.iter().map(of);
        all.clone().fold(f32::MIN, f32::max) - all.fold(f32::MAX, f32::min)
    };
    span(|n| n.x).max(span(|n| n.y)).max(span(|n| n.z))
}

/// Returns the farthest that any node of both graphs moved, as a share of the size of the first.
fn moved(before: &GraphData, after: &GraphData) -> f32 {
    let farthest = before
        .nodes
        .iter()
        .filter_map(|n| Some(apart(n, &after.nodes[after.index_of(&n.id)?])))
        .fold(0.0, f32::max);
    farthest / size(before)
}

/// Returns the median link length.
fn link_length(graph: &GraphData) -> f32 {
    let nodes = &graph.nodes;
    let mut all: Vec<f32> = graph
        .edge_pairs()
        .iter()
        .map(|&(s, t)| apart(&nodes[s as usize], &nodes[t as usize]))
        .collect();
    all.sort_by(f32::total_cmp);
    all[all.len() / 2]
}

/// Returns the distance from a node to its nearest neighbour.
fn nearest_link(graph: &GraphData, i: usize) -> f32 {
    let near = graph.neighbours(i).iter();
    near.map(|&j| apart(&graph.nodes[i], &graph.nodes[j as usize]))
        .fold(f32::MAX, f32::min)
}

/// Lays out a graph of 2,000 nodes and returns it with the layout to keep.
fn first(dimensions: u8) -> (GraphData, Kept) {
    let mut before = graph(2000);
    let kept = before.apply_layout(&quick(), dimensions, None);
    (before, kept)
}

#[test]
fn known_nodes_stay_when_nodes_are_added_and_new_ones_are_near_their_neighbours() {
    for dimensions in [2, 3] {
        let (before, kept) = first(dimensions);
        for nodes in [2020, 2100, 2400] {
            let mut after = graph(nodes);
            after.apply_layout(&quick(), dimensions, Some(&kept));
            let share = moved(&before, &after);
            assert!(share <= MOVE_LIMIT, "{dimensions}D, {nodes} nodes: {share}");
            let usual = link_length(&before);
            for i in 2000..nodes {
                let far = nearest_link(&after, i) / usual;
                assert!(far < NEAR_LIMIT, "{dimensions}D, node {i}: {far}");
            }
        }
    }
}

#[test]
fn the_rest_stays_when_nodes_are_removed() {
    for dimensions in [2, 3] {
        let (before, kept) = first(dimensions);
        let nodes: Vec<_> = before.nodes.iter().skip(1).step_by(10).cloned().collect();
        let gone: HashSet<_> = nodes.into_iter().map(|n| n.id).collect();
        let mut left = before.nodes.clone();
        left.retain(|n| !gone.contains(&n.id));
        let mut after = GraphData::new(left, before.links.clone());
        after.apply_layout(&quick(), dimensions, Some(&kept));
        assert_eq!((after.nodes.len(), moved(&before, &after)), (1800, 0.0));
    }
}

#[test]
fn nothing_drifts_or_piles_up_over_many_refreshes() {
    let (before, first_kept) = first(2);
    let mut kept = first_kept;
    let mut after = graph(2000);
    for step in 1..=24 {
        after = graph(2000 + step * 20);
        kept = after.apply_layout(&quick(), 2, Some(&kept));
    }
    assert_eq!(moved(&before, &after), 0.0);

    let mut whole = graph(2480);
    whole.apply_layout(&quick(), 2, None);
    let longer = link_length(&after) / link_length(&whole);
    assert!((0.8..1.2).contains(&longer), "links {longer}");
    let usual = |graph: &GraphData| {
        let mut all: Vec<f32> = (0..graph.nodes.len())
            .map(|i| nearest_link(graph, i))
            .collect();
        all.sort_by(f32::total_cmp);
        all[all.len() / 2]
    };
    let closer = usual(&after) / usual(&whole);
    assert!((0.7..1.4).contains(&closer), "nearest neighbours {closer}");
}

#[test]
fn nodes_that_come_and_go_never_force_a_whole_new_layout() {
    let (before, mut kept) = first(2);
    for round in 0..40 {
        let names: Vec<String> = (0..60).map(|i| format!("visit:{round}:{i}")).collect();
        let links: Vec<_> = names.iter().map(|n| (n.as_str(), "fixture:5")).collect();
        let mut after = with_links(graph(2000), &links);
        kept = after.apply_layout(&quick(), 2, Some(&kept));
        assert_eq!(moved(&before, &after), 0.0, "round {round}");
    }
}

#[test]
fn a_change_that_is_too_large_lays_everything_out_again() {
    let (before, kept) = first(2);
    let fresh = |mut graph: GraphData| {
        graph.apply_layout(&quick(), 2, None);
        graph
    };
    let strangers: Vec<(String, String)> = (0..4000)
        .map(|i| {
            let other = (i * 7919 + 13) % 2000;
            (format!("fixture:{}", i % 2000), format!("fixture:{other}"))
        })
        .collect();
    let strangers: Vec<(&str, &str)> = strangers
        .iter()
        .map(|(s, t)| (s.as_str(), t.as_str()))
        .collect();
    let few = GraphData::new(before.nodes[..900].to_vec(), before.links.clone());
    for (name, mut after) in [
        ("a third is new", graph(3000)),
        ("more than half is gone", few),
        (
            "links between strangers",
            with_links(graph(2000), &strangers),
        ),
    ] {
        let whole = fresh(GraphData::new(after.nodes.clone(), after.links.clone()));
        after.apply_layout(&quick(), 2, Some(&kept));
        assert_eq!(moved(&whole, &after), 0.0, "{name}");
    }
}

#[test]
fn a_new_group_linked_only_to_itself_stays_together_and_in_view() {
    for dimensions in [2, 3] {
        let (before, kept) = first(dimensions);
        let links = [("new:0", "new:1"), ("new:1", "new:2"), ("new:2", "new:0")];
        let mut after = with_links(graph(2000), &links);
        after.apply_layout(&quick(), dimensions, Some(&kept));
        assert_eq!(moved(&before, &after), 0.0);
        assert!(size(&after) < 1.5 * size(&before), "{}", size(&after));
        for i in 2000..2003 {
            let far = nearest_link(&after, i);
            assert!(far > 0.0 && far < NEAR_LIMIT * kept.spacing * 2.0, "{far}");
        }
    }
}

#[test]
fn nodes_in_one_place_are_parted() {
    let (_, mut kept) = first(2);
    let at = kept.spots["fixture:7"].at;
    for i in 8..20 {
        kept.spots.get_mut(&format!("fixture:{i}")).unwrap().at = at;
    }
    let mut after = graph(2000);
    after.apply_layout(&quick(), 2, Some(&kept));
    let places: HashSet<_> = after
        .nodes
        .iter()
        .map(|n| (n.x.to_bits(), n.y.to_bits()))
        .collect();
    assert_eq!(places.len(), 2000);
}

#[test]
fn a_first_layout_is_the_same_with_and_without_memory() {
    for dimensions in [2, 3] {
        let (before, _) = first(dimensions);
        let empty = GraphData::new(vec![], vec![]).apply_layout(&quick(), dimensions, None);
        let mut after = graph(2000);
        after.apply_layout(&quick(), dimensions, Some(&empty));
        assert_eq!(moved(&before, &after), 0.0);
    }
}

/// A folder that is removed with everything in it at the end of a test.
struct Folder(PathBuf);

impl Folder {
    fn new(name: &str) -> Self {
        let path = std::env::temp_dir().join(format!("steady-{name}-{}", std::process::id()));
        std::fs::create_dir_all(&path).unwrap();
        Self(path)
    }

    fn file(&self) -> PathBuf {
        self.0.join("layout.json")
    }
}

impl Drop for Folder {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Keeps the layouts of a graph in both numbers of dimensions in a file.
fn stored(path: &Path) -> Vec<Kept> {
    let mut layouts = Layouts::open(Some(path.into()), quick());
    [2, 3]
        .into_iter()
        .map(|dimensions| {
            let kept = first(dimensions).1;
            layouts.keep(dimensions, kept.clone());
            kept
        })
        .collect()
}

#[test]
fn positions_survive_a_restart_exactly() {
    let folder = Folder::new("restart");
    let kept = stored(&folder.file());
    let again = Layouts::open(Some(folder.file()), quick());
    assert!(again.get(2) == Some(&kept[0]) && again.get(3) == Some(&kept[1]));
    assert_eq!(std::fs::read_dir(&folder.0).unwrap().count(), 1);
}

#[test]
fn an_unusable_file_is_ignored_and_then_replaced() {
    let folder = Folder::new("damaged");
    let kept = stored(&folder.file());
    let good = std::fs::read_to_string(folder.file()).unwrap();
    let mut value: serde_json::Value = serde_json::from_str(&good).unwrap();
    let mut change = |path: &str, new: serde_json::Value| {
        let old = std::mem::replace(value.pointer_mut(path).unwrap(), new);
        let text = value.to_string();
        *value.pointer_mut(path).unwrap() = old;
        text
    };
    let spot = "/layouts/2/spots/fixture:3/at";
    let cases = [
        ("empty", String::new()),
        ("cut short", good[..good.len() / 2].to_string()),
        ("not an object", "[1, 2]".to_string()),
        ("other version", change("/version", 2.into())),
        (
            "no number",
            change(spot, serde_json::json!([null, 1.0, 0.0])),
        ),
        (
            "too large",
            change(spot, serde_json::json!([1e30, 1.0, 0.0])),
        ),
        (
            "infinite",
            change(spot, serde_json::json!([1e300, 1.0, 0.0])),
        ),
        ("two axes", change(spot, serde_json::json!([1.0, 1.0]))),
        (
            "flat with depth",
            change(spot, serde_json::json!([1.0, 1.0, 5.0])),
        ),
        ("spacing", change("/layouts/2/spacing", 0.0.into())),
        ("pull", change("/layouts/2/pull", (-1.0).into())),
        ("other options", change("/options/scale", 2.0.into())),
    ];
    for (name, text) in cases {
        std::fs::write(folder.file(), text).unwrap();
        let mut layouts = Layouts::open(Some(folder.file()), quick());
        assert!(
            layouts.get(2).is_none() && layouts.get(3).is_none(),
            "{name}"
        );
        layouts.keep(2, kept[0].clone());
        let again = Layouts::open(Some(folder.file()), quick());
        assert!(again.get(2) == Some(&kept[0]), "{name}");
    }
}

#[test]
fn a_file_that_cannot_be_used_does_not_stop_anything() {
    let folder = Folder::new("blocked");
    let kept = first(2).1;
    for path in [folder.0.clone(), folder.0.join("missing/layout.json")] {
        let mut layouts = Layouts::open(Some(path), quick());
        assert!(layouts.get(2).is_none());
        layouts.keep(2, kept.clone());
        assert!(layouts.get(2) == Some(&kept));
    }
}

/// Returns a server for a synthetic graph that keeps its positions in `file`.
fn server(nodes: usize, file: Option<PathBuf>) -> (Router, Arc<AppState>) {
    let source = Source::Fixture {
        nodes,
        edges_per_node: 3,
        seed: 42,
    };
    server_of(source, file)
}

/// Returns a server for the graph of `source` that keeps its positions in `file`.
fn server_of(source: Source, file: Option<PathBuf>) -> (Router, Arc<AppState>) {
    let state = Arc::new(AppState {
        source,
        opts: FetchOptions::default(),
        layout: quick(),
        search: SearchOptions::default(),
        embed: EmbedOptions::from_env().unwrap(),
        cache: RwLock::new(HashMap::new()),
        layouts: Arc::new(tokio::sync::Mutex::new(Layouts::open(file, quick()))),
        ttl: Duration::from_secs(60),
        refreshing: Mutex::new(HashSet::new()),
        embeddings: RwLock::new(None),
    });
    let config = AuthConfig::from_lookup("NEO4J_VIZ_", |k| {
        (k == "NEO4J_VIZ_AUTH_MODE").then(|| "off".to_string())
    })
    .unwrap();
    let app = build_router(
        Arc::clone(&state),
        &Authenticator::new(config).unwrap(),
        false,
    );
    (app, state)
}

/// Waits for something that has to happen soon, or fails the test.
async fn soon<T>(wanted: impl Future<Output = T>) -> T {
    tokio::time::timeout(PATIENCE, wanted).await.unwrap()
}

/// Asks the server for the graph and returns the status, the seconds to wait and the reply.
async fn ask(app: &Router, query: &str) -> (StatusCode, Option<u64>, Vec<u8>) {
    let request = Request::get(format!("/api/graph?format=binary{query}"))
        .body(Body::empty())
        .unwrap();
    let reply = soon(app.clone().oneshot(request)).await.unwrap();
    let wait = reply.headers().get(header::RETRY_AFTER);
    let wait = wait.map(|v| v.to_str().unwrap().parse().unwrap());
    let status = reply.status();
    let body = soon(to_bytes(reply.into_body(), usize::MAX)).await.unwrap();
    (status, wait, body.to_vec())
}

#[tokio::test]
async fn a_refresh_and_a_restart_keep_the_picture() {
    let folder = Folder::new("server");
    for dimensions in ["", "&dims=3"] {
        let (app, _) = server(500, Some(folder.file()));
        let (_, _, before) = ask(&app, dimensions).await;
        let (_, _, after) = ask(&app, &format!("{dimensions}&refresh=1")).await;
        assert!(before == after, "refresh{dimensions}");

        let (_, _, renewed) = ask(&app, &format!("{dimensions}&layout=new")).await;
        let (restarted, _) = server(500, Some(folder.file()));
        let (_, _, again) = ask(&restarted, dimensions).await;
        assert!(renewed == again, "restart{dimensions}");
        assert!(before != again, "new layout{dimensions}");
    }
}

#[tokio::test]
async fn a_new_layout_is_shared_and_then_has_to_wait() {
    let (app, _) = server(500, None);
    let (_, _, before) = ask(&app, "").await;
    let asked = Instant::now();
    let (one, two, three) = tokio::join!(
        ask(&app, "&layout=new"),
        ask(&app, "&layout=new"),
        ask(&app, "&layout=new"),
    );
    let longest = rest_after(asked.elapsed()).as_secs() + 1;
    assert_eq!(one.0, StatusCode::OK);
    assert!(one.2 != before);
    assert!(one == two && two == three);

    for query in ["&layout=new", "&layout=new&dims=3"] {
        let (status, wait, _) = ask(&app, query).await;
        assert_eq!(status, StatusCode::TOO_MANY_REQUESTS);
        assert!(
            wait.is_some_and(|s| (1..=longest).contains(&s)),
            "{wait:?} {longest}"
        );
    }
    let (status, _, after) = ask(&app, "").await;
    assert_eq!(status, StatusCode::OK);
    assert!(after == one.2);
    assert_eq!(ask(&app, "&layout=other").await.0, StatusCode::BAD_REQUEST);
}

#[test]
fn a_slow_new_layout_earns_a_longer_rest() {
    for (took, rest) in [(0, 10), (2, 10), (3, 15), (60, 300)] {
        let [took, rest] = [took, rest].map(Duration::from_secs);
        assert_eq!(rest_after(took), rest);
        let mut layouts = Layouts::open(None, quick());
        layouts.start_rest(2, took);
        let left = layouts.rest().unwrap();
        assert!(left <= rest && left > rest - Duration::from_secs(5));
    }
}

#[tokio::test]
async fn a_caller_who_leaves_does_not_free_the_way_for_a_second_layout() {
    let (app, state) = server(3000, None);
    let (_, _, before) = ask(&app, "").await;
    let left = tokio::time::timeout(Duration::from_millis(5), ask(&app, "&layout=new")).await;
    assert!(left.is_err());
    assert!(state.layouts.try_lock().is_err());
    let (status, _, after) = ask(&app, "&layout=new").await;
    assert_eq!(status, StatusCode::OK);
    assert!(after != before && after == ask(&app, "").await.2);
    let seed = soon(state.layouts.lock()).await.get(2).unwrap().seed;
    assert_eq!(seed, quick().seed + SEED_STEP);
}

const BOLT_RUN: u8 = 0x10;
const BOLT_VERSION: [u8; 4] = [0, 0, 1, 4];
const BOLT_DONE: &[u8] = b"\xb1\x70\xa0";
const BOLT_REFUSED: &[u8] =
    b"\xb1\x7f\xa2\x84code\xd0\x25Neo.ClientError.Statement.SyntaxError\x87message\x80";

/// Answers one client of the database, counting its queries and refusing each after a moment.
async fn refuse_queries(mut socket: TcpStream, queries: &AtomicUsize) -> std::io::Result<()> {
    socket.read_exact(&mut [0; 20]).await?;
    socket.write_all(&BOLT_VERSION).await?;
    loop {
        let mut message = vec![0; socket.read_u16().await?.into()];
        socket.read_exact(&mut message).await?;
        socket.read_u16().await?;
        let is_query = message.get(1) == Some(&BOLT_RUN);
        if is_query {
            queries.fetch_add(1, Ordering::SeqCst);
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        let reply = if is_query { BOLT_REFUSED } else { BOLT_DONE };
        socket.write_u16(reply.len().try_into().unwrap()).await?;
        socket.write_all(reply).await?;
        socket.write_u16(0).await?;
    }
}

/// Starts a database that refuses every query, and returns its address and the number of queries it got.
async fn refusing_database() -> (String, Arc<AtomicUsize>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = format!("bolt://{}", listener.local_addr().unwrap());
    let queries = Arc::new(AtomicUsize::new(0));
    let counted = Arc::clone(&queries);
    tokio::spawn(async move {
        while let Ok((socket, _)) = listener.accept().await {
            let counted = Arc::clone(&counted);
            tokio::spawn(async move { refuse_queries(socket, &counted).await });
        }
    });
    (address, queries)
}

#[tokio::test]
async fn a_failed_new_layout_is_shared_with_those_who_waited_but_not_with_later_callers() {
    let (address, queries) = refusing_database().await;
    let graph = soon(neo4rs::Graph::new(address, "", "")).await.unwrap();
    let (app, _) = server_of(Source::Neo4j(graph), None);

    let replies = tokio::join!(
        ask(&app, "&layout=new"),
        ask(&app, "&layout=new"),
        ask(&app, "&layout=new&dims=3"),
    );
    for (status, wait, _) in [replies.0, replies.1, replies.2] {
        assert_eq!((status, wait), (StatusCode::BAD_GATEWAY, None));
    }
    assert_eq!(queries.load(Ordering::SeqCst), 1);

    assert_eq!(ask(&app, "&layout=new").await.0, StatusCode::BAD_GATEWAY);
    assert_eq!(queries.load(Ordering::SeqCst), 2);
}

/// Compares `actual` with a stored file, or rewrites the file when `UPDATE_SAMPLES` is set.
fn assert_stored(name: &str, actual: &[u8]) {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("frontend/tests/data")
        .join(name);
    if std::env::var_os("UPDATE_SAMPLES").is_some() {
        std::fs::write(&path, actual).unwrap();
    }
    assert!(
        std::fs::read(&path).unwrap() == actual,
        "{name} changed: run with UPDATE_SAMPLES=1"
    );
}

#[test]
fn the_page_is_tested_with_what_the_server_sends() {
    for dimensions in [2, 3] {
        let mut before = graph(1000);
        let kept = before.apply_layout(&quick(), dimensions, None);
        let mut after = graph(1010);
        after.apply_layout(&quick(), dimensions, Some(&kept));
        for (name, graph) in [("before", before), ("after", after)] {
            let bytes = encode(&graph, dimensions).unwrap();
            assert_stored(&format!("steady-{dimensions}d-{name}.bin"), &bytes);
        }
    }
}
