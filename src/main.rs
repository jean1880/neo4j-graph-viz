//! Binary entrypoint for `neo4j-graph-viz`.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::{Context, Result};
use nuvek_auth::{AuthConfig, Authenticator};
use nuvek_web::{config as web_config, telemetry};
use tokio::sync::RwLock;

use neo4j_graph_viz::embed::EmbedOptions;
use neo4j_graph_viz::graph::FetchOptions;
use neo4j_graph_viz::layout::Layouts;
use neo4j_graph_viz::search::SearchOptions;
use neo4j_graph_viz::state::AppState;
use neo4j_graph_viz::{build_router, config, util, AUTH_ENV_PREFIX};

#[tokio::main]
async fn main() -> Result<()> {
    telemetry::init();

    let auth_cfg = AuthConfig::from_env(AUTH_ENV_PREFIX)?;
    let auth = Authenticator::new(auth_cfg)?;

    let ttl_secs: u64 = web_config::env_or("GRAPH_CACHE_TTL_SECS", "3600")
        .parse()
        .context("GRAPH_CACHE_TTL_SECS must be a non-negative integer")?;
    let bind = web_config::env_or("BIND", "127.0.0.1");
    let port = web_config::env_or("PORT", "8901");

    let opts = FetchOptions::from_env()?;
    let layout = config::layout_options_from_env()?;
    let layouts = Layouts::open(config::layout_file_from_env(), layout);
    let source = config::build_source().await?;

    let embed_opts = EmbedOptions::from_env()?;
    if embed_opts.enabled() {
        tracing::info!(
            model = %embed_opts.model,
            max_nodes = embed_opts.max_nodes,
            "semantic search enabled (SEARCH_EMBED_URL is set)"
        );
    }

    let state = Arc::new(AppState {
        source,
        opts,
        layout,
        search: SearchOptions::default(),
        embed: embed_opts,
        cache: RwLock::new(HashMap::new()),
        layouts: Arc::new(tokio::sync::Mutex::new(layouts)),
        ttl: Duration::from_secs(ttl_secs),
        refreshing: Mutex::new(HashSet::new()),
        embeddings: RwLock::new(None),
    });

    let compression = util::truthy(&web_config::env_or("GRAPH_COMPRESSION", "1"));
    if !compression {
        tracing::info!("response compression disabled (GRAPH_COMPRESSION=0)");
    }

    let app = build_router(state, &auth, compression);

    let addr = format!("{bind}:{port}");
    tracing::info!("neo4j-graph-viz listening on http://{addr}");
    let listener = tokio::net::TcpListener::bind(&addr)
        .await
        .with_context(|| format!("failed to bind {addr}"))?;
    axum::serve(listener, app).await.context("server error")?;
    Ok(())
}
