# AGENTS.md

Context for AI coding agents working in this repo. Human-readable too — if it disagrees with
the code, the code wins; fix this file.

## What this is

A force-directed viewer for a Neo4j graph. A **Rust/axum backend** reads the graph over Bolt,
**lays it out**, and serves it as `GET /api/graph`; a **Vue 3 component library** renders it on
the GPU with [deck.gl](https://deck.gl).

**There is no standalone web view.** The UI ships only inside the Nuvek Hub (`hub.nuvek.ca`,
at `/apps/graph`), which imports the root package `neo4j-graph-viz-ui` (`package.json` exports
`frontend/src/index.ts` and `graph-viewer.css`, consumed as a source library through a git
dependency pinned to a commit) and calls this backend with its own Auth0 tokens. The backend
serves no HTML or assets; unknown paths get a JSON 404. Do not reintroduce SPA serving, an
`index.html`, a `main.ts`, or a launcher script.

It exists because Neo4j Browser only draws query-result subgraphs and Bloom is Enterprise-only.
This renders a persistent, searchable "map of everything": pan/zoom, hover to highlight a
node's neighbourhood, click for a property panel, filter by label, search by meaning.

Three things about the division of labour matter more than anything else here, because each was
a deliberate move *away* from the obvious design:

1. **The layout runs on the server**, not the client. In-browser d3-force cost ~8 fps for the
   fifteen seconds it took to cool, on every page load, in every tab. Now it is native,
   multicore, and computed once per cache fill.
2. **The client never iterates nodes inside a render loop.** Everything drawn comes from typed
   arrays uploaded to the GPU; interaction state rewrites a buffer in one linear pass. Canvas2d
   drawing cost ~450 ms per repaint at 25k nodes.
3. **Node properties and search both live server-side.** Property bags dominated the payload, so
   they moved to `GET /api/node/{id}` — which in turn is why search had to become
   `GET /api/search` rather than a client-side filter.

## Layout

| Path | What lives there |
| --- | --- |
| `src/main.rs` | Service wiring: config from env, Neo4j connect, router, in-memory cache, bind |
| `src/lib.rs` | `build_router`: auth-gated `/api/*`, health routes, JSON 404 fallback |
| `src/graph/` | Bolt fetch, the `{nodes, links}` transform, the binary reply, CSR adjacency, shaping, and the benchmark fixture |
| `src/layout/` | Force layout: Fruchterman–Reingold, deterministic, and the same bit for bit with any number of threads. `tree` is the Barnes–Hut tree (a quadtree in 2D, an octree in 3D), built on all cores, `steady` adds nodes to a kept layout, `store` keeps layouts in memory and in the optional file |
| `src/search/` | Fuzzy + field-weighted scoring, then score-decay expansion over the graph |
| `src/embed.rs` | Optional semantic tier (`SEARCH_EMBED_URL`); inert unless configured |
| `frontend/src/composables/` | Singleton stores: `useGraph` (data/selection/hover), `useSearch`, `useViewMode` |
| `frontend/src/graph/` | Render modules: `binary` (reads the reply), `buffers`, `camera`, `labels`, `layers`, `share` (how many links a zoom draws), `simulation`, `state`, `steady` (remembers where nodes settled), `around` (finds room for new nodes among them) |
| `frontend/src/graph/gpu/` | The WebGPU settle: `forces.wgsl` compares every pair (small graphs), `tree.wgsl` groups distant nodes (larger graphs, 2D and 3D) |
| `frontend/src/components/` | `GraphCanvas` (deck.gl host), `HudPanel`, `TypeLegend`, `NodeDetail` |
| `frontend/src/index.ts` | Library entry (`GraphViewer`, `configureGraphApi`) consumed by the Hub |
| `Dockerfile` | Rust build → slim runtime serving the API only |

## Configuration — all runtime, none compiled in

**No endpoint, credential, or private identifier may ever be committed or baked into the
image.** `main.rs` uses `required_env` with no compiled default; if you find yourself adding a
fallback host, that's the bug. See `.env.example` for the full list.

Required: `NEO4J_HOST` (full URI — `bolt://`, `neo4j://`, or `neo4j+s://` for TLS/Aura),
`NEO4J_PASSWORD`. Optional: `NEO4J_USER`, `NEO4J_DATABASE`, `BIND`, `PORT`.

Everything the fetch does is `FetchOptions` (`src/graph.rs`), read from env once at startup.
Nothing about the target schema is compiled in:

- `NEO4J_DATABASE` — which database, for multi-database servers.
- `GRAPH_NODE_LABELS` / `GRAPH_REL_TYPES` — allow-lists narrowing what is fetched. Empty by
  default (the whole graph). Applied in Cypher, not after, so they cut query cost too. They are
  passed as query **parameters**, never string-spliced into the Cypher — keep it that way.
- `GRAPH_NAME_KEYS` — property keys tried in order for a node's display name.
- `GRAPH_WRAPPER_LABELS` — labels that namespace a node rather than describe it. Dropped when
  choosing the display label; the first match becomes the node's `group`. Empty by default,
  which is why the viewer works against an unknown schema with no configuration.
- `GRAPH_SKIP_PROPS` — property keys never sent to the browser (default `embedding,vector`).
- `GRAPH_MAX_NODES` / `GRAPH_MAX_RELS` / `GRAPH_MAX_PROP_CHARS` — fetch caps.
- `GRAPH_CACHE_TTL_SECS` — how long a fetched graph is reused (`0` disables the cache).
- `GRAPH_LAYOUT_*` — layout tuning (iterations, theta, scale, gravity, seed).
- `GRAPH_LAYOUT_FILE` — a file that keeps the node positions (ids and coordinates, 2D and 3D) across
  restarts. Unset, nothing is written to disk. Its folder must exist, be writable and, in a container,
  be a volume; one server per file. A file that is missing, damaged, of another version or written with
  other layout tuning is ignored, the graph is laid out from scratch, and the file is replaced.
- `SEARCH_EMBED_*` — the optional semantic-search tier; entirely inert unless `SEARCH_EMBED_URL`
  is set, which is how the published image ships.

The queries use `elementId()`, so **Neo4j 5+** is required; on 4.x that function does not exist.

Frontend build-time (read by the library at the host app's build): `VITE_APP_TITLE` (HUD
heading) and `VITE_DEFAULT_VIEW_MODE` (`2`/`3`).

## Build, run, test

```bash
cp .env.example .env         # then fill in NEO4J_HOST / NEO4J_PASSWORD
cargo run --release          # API on BIND:PORT (default per .env / main.rs)
make bench-layout            # time the server layout alone
make gate                    # fmt + clippy -D warnings + cargo test + frontend typecheck and tests
make verify                  # build image, run it, smoke-test it, tear down
make verify-published        # same, against the image CI actually published
make smoke URL=https://…     # smoke-test a deployed instance
```

`make gate` is what CI runs. Run it before calling any change done — `clippy` is `-D warnings`,
so a warning is a build failure. `make verify` is the stronger check: it proves the *container*
works, which `gate` cannot.

The layout and viewer tests drive an installed Chrome or Chromium (or `CHROME_PATH`), headless and with
software WebGPU. Without one they report themselves as skipped, so read the output before trusting a green run.

Two Makefile conventions worth not breaking:

- **Comments go on their own line.** Make captures trailing whitespace before an inline `#`, so
  `PORT ?= 8902  # note` silently yields `"8902  "` and corrupts anything concatenating it.
- **Only `APP_ENV` keys are forwarded into the container**, never the whole env file — the file
  may hold unrelated secrets, and `--env-file` would inject every one of them.

## Deploy

CI (`.github/workflows/build.yml`) gates then builds on push to the default branch, publishing
to Docker Hub only if a `DOCKER_HUB_USERNAME` secret exists and to GHCR only if the `GHCR_PUSH`
variable is `'true'` (with a `GHCR_TOKEN` secret), so forks build green.
`linux/amd64` only — add platforms to the `platforms:` list if you need them.

Run the image with the environment injected by your orchestrator. The container defaults to
`BIND=0.0.0.0 PORT=8080`; expose it through a reverse proxy rather than directly.

## Constraints an agent must not break

- **Secrets stay server-side.** The browser receives only the graph API's replies — never a Bolt
  endpoint or a credential. Anything that would send connection details to the client is wrong,
  including "helpful" error messages: `main.rs` deliberately reports config failures to the log,
  not the response body.
- **Nothing proportional to node count may run per frame.** Per-node constants are stamped once
  at load; interaction state is a typed-array rewrite, not a per-node callback. If you find
  yourself adding an accessor deck.gl will call for all 25 000 nodes on every frame, stop.
- **The layout is two-stage, and both stages matter.** The server does the structural work
  (Barnes–Hut, native, multicore, deterministic — the seed is fixed on purpose, because a layout
  that changes between refreshes destroys the user's spatial memory). The client then runs a
  *warm-started* `d3-force-3d` pass to resolve the overlaps the approximation leaves. Do not
  make the client cold-start: that is what used to cost ~8 fps for fifteen seconds. Force scale
  must come from the **server** layout (`Buffers.edgeScale`), never the live one, or repeated
  restarts compound the expansion.
- **Nodes the user knows do not move, in both stages.** The server pins every node of the last layout by
  element id and only places the new ones (`src/layout/steady.rs`). It lays everything out again when more
  than 25% of the nodes were placed that way, fewer than half the nodes of the last whole layout are left,
  or the link length per node grew by more than about a fifth. Pinning on the server alone is not enough:
  the browser's settle is chaotic, and 1% more nodes moved others by up to a quarter of the graph's size.
  So the page remembers where each node settled (`frontend/src/graph/steady.ts`, in memory and IndexedDB,
  valid only while the server still has the node in the same place) and settles only the new ones, in the
  worker on the CPU. When more than 25% of the table on screen is new to the page, all of it goes to the GPU;
  the choice is made before that starts. A settle takes hidden types along, so hiding and showing them only
  changes what is drawn. Every restart of the settle (a refresh, another table, a mode switch) keeps known nodes
  pinned; only the force sliders and a whole new layout may move them. `GraphCanvas` puts known nodes in place
  before the first picture of a graph and leaves the camera alone on a refresh or a return to a mode; it fits only
  a graph that is new to the page, a chosen table and a new layout.
  Numbers are in `docs/perf-60k.md`.
- **Graph builds run one at a time**, also when the caller leaves. `GET /api/graph?layout=new` lays
  everything out again with another seed, for every user. Requests that arrive meanwhile share the result;
  after it, the next one gets 429 with `Retry-After` for five times as long as the layout took, and at
  least 10 seconds. Anyone who can read the graph can call it, so keep that limit.
- **The semantic search tier must stay optional.** With `SEARCH_EMBED_URL` unset, no request is
  made and search falls back to fuzzy matching. A hard dependency on an embedding service would
  make the published image useless to anyone who does not run one.
- **`/api/graph` is unauthenticated and returns everything the fetch options admit.** There is
  no authorization layer here by design — put an authenticating proxy in front of it on any
  network where the graph contents are not public, and use `GRAPH_SKIP_PROPS` for sensitive
  properties. If you add auth, it belongs in front of the router in `main.rs`, and this line
  needs updating.
- **The binary graph format has two halves.** `src/graph/binary.rs` writes it and
  `frontend/src/graph/binary.ts` reads it. Any change to the layout raises `FORMAT_VERSION` in both
  and regenerates `frontend/tests/data` with `UPDATE_SAMPLES=1 cargo test --test binary --test steady`. The server
  must be deployed before a page that needs it: an older server answers JSON, which the page refuses.
- **Queries stay `LIMIT`-bounded.** `fetch()` returns the whole graph; an unbounded `MATCH (n)`
  will exhaust server memory and hand the browser a payload no force simulation can lay out.
- **Nothing schema-specific gets hardcoded.** New labels auto-assign a hashed hue
  (`frontend/src/color.ts`) and the legend picks them up. Adding a label should never require a
  code change — only the id/name/degree contract in `graph.rs` justifies one.
- **Nothing deployment-specific gets hardcoded either.** The host app sets the API base through
  `configureGraphApi`; a root-absolute `/api/graph` in the library breaks every path-prefixed
  deployment — don't reintroduce one.
- **Builder and runtime images stay on the same Debian release.** A binary linked against a
  newer glibc than the runtime fails when the *container starts*, not when the image builds, so
  CI goes green and the deploy dies.
- **Keep the SPA reactivity shape.** `useGraph`'s `data` is a `shallowRef` over a `markRaw`'d
  payload because d3-force mutates every node ~60×/s; making it deeply reactive is a large,
  silent performance regression. Same reason `linksByNode` is precomputed rather than scanned.
- **`.claude/` (including the local `.claude/AGENTS.md` overlay), `CLAUDE.md`, and `.env` are
  git-ignored** and may contain deployment-specific
  detail. Never move their content into a tracked file, and never commit them.

## Shared dependencies

Two libraries are consumed by git tag from public repos (no registry, no auth):

- **`nuvek-web`** (`Cargo.toml`) — axum config, telemetry, and health scaffold.
  Provides `config::required_env` / `env_or` and `health::routes` (`/healthz`).
- **`@nuvek/ui`** (`frontend/package.json`) — CSS design tokens + Vue components. All styling
  derives from its tokens; prefer a token over a hardcoded colour or spacing value.

Both need `git` present in the build; the Dockerfile installs it in the rust stage. Changing either dependency's tag is a deliberate, reviewable one-line diff.
