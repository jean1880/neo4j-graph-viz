//! Shared server state, and the cache it guards.
//!
//! One graph snapshot backs every endpoint, so they can never disagree about which version of
//! the world they are describing. Everything expensive — the Bolt fetch, the layout, the
//! optional embedding pass — is orchestrated from here and kept off the request path.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use neo4rs::Graph;
use tokio::sync::{OwnedMutexGuard, RwLock};

use crate::embed::{self, EmbedOptions};
use crate::graph::{self, FetchOptions, GraphData};
use crate::layout::{LayoutOptions, Layouts, SEED_STEP};
use crate::search::SearchOptions;

/// Where the graph comes from. The fixture arm exists so benchmarks and CI can drive the whole
/// pipeline at any scale with **no database and no credentials** — a benchmark that depends on
/// the live graph's current contents cannot be compared against itself a week later.
pub enum Source {
    Neo4j(Graph),
    Fixture {
        nodes: usize,
        edges_per_node: usize,
        seed: u64,
    },
}

impl Source {
    async fn fetch(&self, opts: &FetchOptions) -> Result<GraphData> {
        match self {
            Source::Neo4j(g) => graph::fetch(g, opts).await,
            Source::Fixture {
                nodes,
                edges_per_node,
                seed,
            } => Ok(graph::fixture(*nodes, *edges_per_node, *seed, opts)),
        }
    }
}

const FETCH_LIMIT: Duration = Duration::from_secs(300);

/// A laid-out graph, when its fetch began and when it was ready.
pub struct Snapshot {
    fetched: Instant,
    built: Instant,
    data: Arc<GraphData>,
}

/// Fetches the graph, lays it out and caches it, in a task that ends even when nobody waits for it.
async fn build_graph(
    state: &Arc<AppState>,
    dimensions: u8,
    renew: bool,
    layouts: OwnedMutexGuard<Layouts>,
) -> Result<Arc<GraphData>> {
    let state = Arc::clone(state);
    tokio::spawn(async move { build_locked(&state, dimensions, renew, layouts).await })
        .await
        .context("build task panicked")?
}

/// Does the work of [`build_graph`] while it holds the layouts, which allows one build at a time.
async fn build_locked(
    state: &Arc<AppState>,
    dimensions: u8,
    renew: bool,
    mut layouts: OwnedMutexGuard<Layouts>,
) -> Result<Arc<GraphData>> {
    let fetched = Instant::now();
    let found = tokio::time::timeout(FETCH_LIMIT, state.source.fetch(&state.opts))
        .await
        .context("the graph fetch took too long")
        .flatten();
    if renew && found.is_err() {
        layouts.note_failure();
    }
    let mut data = found?;
    let mut opts = state.layout;
    let (data, mut layouts) = tokio::task::spawn_blocking(move || {
        let mut previous = layouts.get(dimensions);
        if renew {
            if let Some(kept) = previous.take() {
                opts.seed = kept.seed.wrapping_add(SEED_STEP);
            }
        }
        let kept = data.apply_layout(&opts, dimensions, previous);
        if !data.nodes.is_empty() {
            layouts.keep(dimensions, kept);
        }
        (Arc::new(data), layouts)
    })
    .await
    .context("layout task panicked")?;

    let snapshot = Snapshot {
        fetched,
        built: Instant::now(),
        data: Arc::clone(&data),
    };
    state.cache.write().await.insert(dimensions, snapshot);
    if renew {
        layouts.start_rest(dimensions, fetched.elapsed());
    }
    spawn_embed(state, Arc::clone(&data));
    Ok(data)
}

/// Returns the cached graph, whatever its age.
async fn last_graph(state: &AppState, dimensions: u8) -> Option<Arc<GraphData>> {
    let cache = state.cache.read().await;
    cache.get(&dimensions).map(|s| Arc::clone(&s.data))
}

/// Lays the graph out from scratch for everyone who asked by now, who also share a failure, or returns how long that has to wait.
pub async fn new_layout(
    state: &Arc<AppState>,
    dimensions: u8,
) -> Result<Option<Arc<GraphData>>, Duration> {
    let asked = Instant::now();
    let layouts = Arc::clone(&state.layouts).lock_owned().await;
    if layouts.renewed_since(dimensions, asked) {
        return Ok(last_graph(state, dimensions).await);
    }
    if layouts.failed_since(asked) {
        return Ok(None);
    }
    if let Some(left) = layouts.rest() {
        return Err(left);
    }
    match build_graph(state, dimensions, true, layouts).await {
        Ok(data) => Ok(Some(data)),
        Err(e) => {
            tracing::error!(error = ?e, "new layout failed");
            Ok(None)
        }
    }
}

/// Per-node embedding vectors for the whole cached graph. `None` in a slot means that node was
/// not embedded (below the degree cut, or its batch failed) — search reads that as "no semantic
/// opinion" rather than as a zero score.
type Corpus = Arc<Vec<Option<Vec<f32>>>>;

/// Shared server state: the graph source plus an in-memory cache.
/// The cached graph is `Arc`-wrapped so a cache hit is a refcount bump, not a full deep clone
/// of the whole node/link payload on every request.
pub struct AppState {
    pub source: Source,
    pub opts: FetchOptions,
    pub layout: LayoutOptions,
    pub search: SearchOptions,
    pub embed: EmbedOptions,
    /// One snapshot per dimensionality (2D / 3D). They are different layouts of the same graph,
    /// so the 3D one is only ever computed if a client actually asks for it — a deployment that
    /// never leaves 2D never pays for it.
    pub cache: RwLock<HashMap<u8, Snapshot>>,
    pub layouts: Arc<tokio::sync::Mutex<Layouts>>,
    pub ttl: Duration,
    /// Dimensionalities with a refresh in flight, so a burst of requests arriving after the TTL
    /// lapses triggers **one** recompute each rather than one per request.
    pub refreshing: Mutex<HashSet<u8>>,
    /// Per-node embeddings for the optional semantic tier, keyed to the currently cached graph.
    /// Populated in the background after a graph build; `None` until (and unless) that lands.
    pub embeddings: RwLock<Option<Corpus>>,
}

/// The cached graph, refetching when the TTL has expired (or when `force`). Returns `None` only
/// when a fetch failed *and* there is no previous snapshot to fall back on.
///
/// Both endpoints share this so they can never disagree about which snapshot they are serving —
/// a detail request that refetched independently could describe a node the map does not show.
pub async fn cached_graph(
    state: &Arc<AppState>,
    force: bool,
    dimensions: u8,
) -> Option<Arc<GraphData>> {
    let asked = Instant::now();
    if !force {
        let cached = {
            let guard = state.cache.read().await;
            guard
                .get(&dimensions)
                .map(|s| (s.built, Arc::clone(&s.data)))
        };
        if let Some((at, data)) = cached {
            if at.elapsed() < state.ttl {
                return Some(data);
            }
            // Expired but present. Building a replacement means a fetch plus a layout that takes
            // seconds at this scale, and making a user wait for it — to be handed a map that is
            // at most an hour out of date — is the wrong trade. Serve what we have and refresh
            // behind them.
            spawn_refresh(state, dimensions);
            return Some(data);
        }
    }

    // Cold start (or an explicit ?refresh=1): there is nothing to serve but the real thing.
    let layouts = Arc::clone(&state.layouts).lock_owned().await;
    let meanwhile = {
        let cache = state.cache.read().await;
        cache
            .get(&dimensions)
            .filter(|s| !force || s.fetched > asked)
            .map(|s| Arc::clone(&s.data))
    };
    if meanwhile.is_some() {
        return meanwhile;
    }
    match build_graph(state, dimensions, false, layouts).await {
        Ok(data) => Some(data),
        Err(e) => {
            tracing::error!(error = ?e, "graph build failed");
            // Stale-if-error: serve the last good snapshot rather than a hard failure.
            last_graph(state, dimensions).await
        }
    }
}

/// Embed the freshly-cached graph, in the background.
///
/// Never blocks a request and never fails a request: on error the previous corpus is dropped and
/// search silently falls back to fuzzy matching, which is a perfectly serviceable answer.
fn spawn_embed(state: &Arc<AppState>, data: Arc<GraphData>) {
    if !state.embed.enabled() {
        return;
    }
    let state = Arc::clone(state);
    tokio::spawn(async move {
        match embed::embed_corpus(&state.embed, &data).await {
            Ok(vectors) => *state.embeddings.write().await = Some(Arc::new(vectors)),
            Err(e) => {
                tracing::warn!(error = ?e, "corpus embedding failed; search stays lexical");
                *state.embeddings.write().await = None;
            }
        }
    });
}

/// Rebuild the cached graph in the background, at most one at a time.
fn spawn_refresh(state: &Arc<AppState>, dimensions: u8) {
    // Claim the slot before spawning: two requests arriving in the same instant must not both
    // win the race and both start a multi-second layout.
    {
        let mut inflight = match state.refreshing.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        if !inflight.insert(dimensions) {
            return;
        }
    }

    let state = Arc::clone(state);
    tokio::spawn(async move {
        let asked = Instant::now();
        let layouts = Arc::clone(&state.layouts).lock_owned().await;
        let replaced = {
            let cache = state.cache.read().await;
            cache.get(&dimensions).is_some_and(|s| s.fetched > asked)
        };
        if !replaced {
            match build_graph(&state, dimensions, false, layouts).await {
                Ok(_) => tracing::info!(dimensions, "background graph refresh complete"),
                // The stale snapshot stays in the cache and keeps being served; the next expiry
                // will try again.
                Err(e) => {
                    tracing::error!(error = ?e, dimensions, "background graph refresh failed");
                }
            }
        }
        if let Ok(mut inflight) = state.refreshing.lock() {
            inflight.remove(&dimensions);
        }
    });
}
