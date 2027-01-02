# Performance work — 60k nodes

Continues `performance-plan.md`, which took the renderer to 17.4 ms p95 at 25k. This file tracks
the next tier, aimed at ~60 000 nodes / ~180 000 edges.

Everything here is measured against the synthetic fixture (`make bench BENCH_NODES=60000`), so it
needs no Neo4j and no credentials, and the numbers are reproducible against a graph that has not
changed shape between runs.

## The ranked list

| # | Change | Why | Status |
|---|---|---|---|
| 2 | CPU picking (spatial index) instead of deck.gl's picking pass | deck re-renders the whole scene into a picking framebuffer on every pointer move | **dropped — measured free** |
| 1 | Indexed edges — endpoints as indices, positions sampled in the shader | `linkSource`/`linkTarget` duplicate positions and are rewritten every frame (~4.3 MB/frame at 60k) | planned |
| 3 | Split static colour from a 1-byte interaction-state attribute | a hover rewrites ~960 KB of RGBA to change a highlight | planned |
| 4 | Sphere impostors in 3D | 96 tris/node × 60k = 5.8M triangles per frame | planned |
| 5 | Edge LOD / subsampling by zoom | not a problem at 180k, but the slowest part of a frame at a million | **done** |
| 6 | Settle in a Web Worker | O(n log n) × ~100 ticks blocks the main thread for seconds | **done** |
| 2b | WebGPU compute settle | the worker fixed responsiveness, not wall time | **done** |
| 7 | Binary transport | the JSON reply is 19.5 MB, and cannot be read at all past about 1.6M nodes | **done** |
| 8 | Settle without comparing every pair | 16 s at 250k, and about 4 minutes at 1M by extrapolation | **done** |

## Baseline — 60k fixture, and why the ranking above was wrong

Measured on the 60 000-node fixture (`GRAPH_FIXTURE_NODES=60000 GRAPH_FIXTURE_EDGES=3`), Chromium,
RTX 4080, 2560×1265 canvas.

| | |
|---|---|
| `/api/graph` payload | **19.5 MB** JSON |
| First request (incl. server layout) | 2.01 s |
| Cached request, loopback | 39 ms |
| **Frames during the settle** | **median 423 ms, p95 451 ms — 2.4 fps** |
| Long tasks during a 30 s settle | **70 tasks, 29.7 s total** — the main thread is ~100% blocked |
| Frames post-settle, idle | 6.9 ms (display cadence; nothing repaints) |
| Frames post-settle, **hover storm** | **6.9 ms** — unchanged |

**The renderer is not the problem, and neither is picking.** A hover storm (200 synthetic pointer
moves, tooltip confirmed resolving on every one) did not move frame time at all — so deck.gl's
picking pass, the `restyle` buffer rewrite, and the ~6 MB/frame upload together cost **under 7 ms**
at 60k. Items 1, 2 and 3 in the table above were ranked on arithmetic, not measurement, and the
arithmetic was beside the point.

**The client force settle is the entire problem.** ~423 ms per tick × ~100 ticks, all on the main
thread. That is where the 30 s of blocking goes, and it is why the page is unusable while it
happens. Item 6 was ranked last and should have been first.

Revised order: **6 (worker) → re-measure → everything else only if it then shows up.**

## Done — the settle moved to a Web Worker

`src/graph/layout.worker.ts` runs the force pass; `src/graph/simulation.ts` became a thin driver
with the same `SimulationHandle` API, so the canvas barely changed. Transport is positions in,
positions out: `Float32Array` of xyz plus `Int32Array` index pairs, **transferred** rather than
cloned, so a 60k update is a pointer hand-off. No ids, no objects, nothing from the store crosses
the boundary.

| 60k fixture | Before | After |
|---|---|---|
| Frame time during settle | 423 ms median / 451 ms p95 | **16.6 ms median / 16.7 ms p95** |
| Effective frame rate | 2.4 fps | **60 fps, vsync-locked** |
| Long tasks over 30 s | 70, totalling **29.7 s** | **0** |
| Frames rendered in 30 s | 72 | **2 114** |

### Two traps this hit, both worth remembering

**A `postMessage` of a Vue reactive object throws `DataCloneError` — and the failure is silent.**
`settings` is a `reactive()` Proxy; structured clone refuses it, the message is never delivered,
and the settle simply never happens. The page looks *fine* (it shows the server's layout forever)
and every frame-time metric reports a triumph: the first "after" measurement came back at 16.7 ms
with zero long tasks purely because nothing was running. Settings are now copied field by field.

**A synthetic-event probe is not proof.** The follow-up check — dispatching `MouseEvent`s and
counting tooltips — returned 0 hits out of 120 and looked like the worker had blanked the canvas.
It hadn't: a screenshot showed the graph rendering correctly. The probe had stopped reaching
deck.gl's pointer handling after the tab was resized. **Verify with an artefact you can look at**
(a screenshot, a byte hash of two frames) before believing an instrument you wrote five minutes
ago.

## Done — the settle moved to the GPU (WebGPU compute)

`src/graph/gpu/forces.wgsl` + `src/graph/gpu/gpuLayout.ts`. The worker tries WebGPU first and
falls back to d3 on any failure, so nothing above the worker knows which ran. One line of console
output says which did, and what it cost:

```
[layout] gpu · 60000 nodes · 89 ticks · 1218 ms
```

**Repulsion compared every pair.** That is exact, and it is still what small graphs use; see
the last two sections for larger ones. Collision becomes a symmetric velocity impulse
instead of d3's iterative positional pass, which also removes its dependence on node ordering.

| Full settle, 60k | Wall time | UI during |
|---|---|---|
| d3, main thread (original) | ~30 s | 2.4 fps, frozen |
| d3, worker | ~30 s | 60 fps |
| **WebGPU compute** | **1.2 s** | **60 fps** |

Scaling, with ~60 ms of fixed readback overhead: 30k → 450 ms, 60k → 1218 ms, i.e. ~3.0× for 4×
the pairs. Quadratic in the compute term, as it should be. 3D verified separately — real
volumetric layout, not a flattened one.

### The bug that made the first GPU number a lie

The first run reported **68 ms** at 60k, and 75 ms at *120k* — four times the pairs for 10% more
time, which is not physically possible. The cause was `layout: 'auto'` on both compute pipelines.
With `auto`, each pipeline derives a bind group layout from the bindings its own entry point
touches, and `integrate` touches only pos/vel/params. The two layouts are then incompatible, so
binding one group and switching pipelines mid-pass is a validation error — and WebGPU validation
errors are asynchronous and go nowhere by default, so the dispatch was **silently dropped**.

Fixed with an explicit shared `GPUBindGroupLayout`, plus a `device.onuncapturederror` handler so
the next one is not silent. 68 ms → 1218 ms, which is what doing the work actually costs.

**Impossible-looking scaling is the tell.** Both times a GPU number looked too good, the work was
not happening. Check that timings scale the way the algorithm says they must before believing
them.

### Framing at this size — resolved by animating it

At 60k the settle expands the layout well past its starting size, so the framing chosen before the
first tick is badly wrong by the end. The post-settle refit had been removed because it *snapped*:
the graph was in one place and, one frame later, somewhere else.

The framing was never the problem — the discontinuity was. The refit is back, travelled over
550 ms with an ease-in-out, and cancelled the moment the user touches the camera. Verified by
hashing the canvas frame by frame during a fit: 9 distinct frames with the last change at exactly
550 ms, where a snap gives 2 distinct frames and stops at ~16 ms.

Driven by our own scheduler rather than deck.gl's `transitionDuration`, because `paint` writes
`viewState` every frame — deck treats each write as a new target and restarts its own transition,
so its interpolators cannot survive this render loop. Zoom is interpolated in log2 units (a lerp
of the linear scale crawls at the wide end and stampedes at the close end) and `rotationOrbit`
takes the short way round.


## Bug — switching to 3D while zoomed in rendered nothing

Symptom: zoom in far in 2D, click 3D, get a blank canvas. It stayed blank indefinitely. From the
default framing (no prior zoom) 3D was fine, which is what made it look intermittent.

Cause, from deck's own log: `Pixel project matrix not invertible`. 2D clamps at `maxZoom: 12`, and
handing a scale of 2^12 to `OrbitView` collapses its near/far planes into a degenerate projection,
so deck draws nothing. **An orthographic `zoom` and an orbit `zoom` are not the same quantity** —
carrying one across the switch was never meaningful, and there is nothing to preserve anyway since
the two modes are different layouts in different coordinates.

Fixed by resetting the camera to `INITIAL_VIEW` in the dimension watcher, letting the post-load fit
frame the new layout from a neutral pose.

Two wrong diagnoses came first, both worth recording because each *looked* confirmed:

1. **"The tween flies through empty space."** A mid-transition screenshot was blank, which fit the
   theory that interpolating across a content replacement is meaningless. That reasoning is
   correct and the reload path does now snap deliberately — but it was not the bug: the canvas was
   still blank with the tween removed.
2. **"`userMovedCamera` is latched by deck's own view-class change."** Also real — deck emits
   `onViewStateChange` for its own bookkeeping, and gating on `interactionState` (isDragging /
   isPanning / isZooming / isRotating) is a genuine correctness fix that was kept. But it did not
   fix the blank canvas either.

The console warning was there the whole time and named the cause exactly. Both wrong turns came
from reasoning about the symptom before reading what the library was already saying.

## Done: the graph travels in binary

`GET /api/graph?format=binary` (`src/graph/binary.rs`, read by `frontend/src/graph/binary.ts`). The
page asks for it; the JSON form stays the default for every other caller.

60 000 nodes, loopback, no compression, headless Chromium on the RTX 4080, settle switched off, six
alternating pairs with the load between 20 and 26 on 16 cores. Times are medians.

| | JSON | Binary |
|---|---|---|
| Reply | 19 499 810 B | **5 400 368 B** |
| Reply, gzip | 2 091 993 B | **1 405 842 B** |
| Reply, brotli | 2 377 133 B | **1 278 775 B** |
| Request to first picture | 476 ms | **401 ms** (faster in all six pairs) |
| JavaScript heap after load | 31.1 MB | **25.7 MB** |

The final screenshots were byte-identical. At 1 000 000 nodes the reply is 92 MB against 335 MB. At
1 700 000 the JSON text exceeds the longest string the browser can hold and fails to load; the 158 MB
binary reply decodes (checked in Node, not drawn in a browser).

Two traps here as well. Headless Chromium picked the integrated GPU, or software WebGPU, without
saying so: check the renderer name. And a web server left over from an earlier run answered for both
pages, so the first comparison measured binary against itself: check the byte count of each run.

## Done: the 2D settle no longer compares every pair

`frontend/src/graph/gpu/tree.wgsl` and `tree.ts`. The worker sorts the nodes along a Hilbert curve.
Each run of eight nodes is a cell, each four cells make a larger one, and the card refreshes the cells
every tick. A node takes a distant cell as one body (a cell reaching less than half its distance, or a
fifth near the repulsion cut-off). Because the cells hold equal numbers of nodes, a graph with most of
its nodes in a few places costs no more than a spread-out one.

Forces at 60 000 nodes against all pairs, as a share of the root mean square force
(`frontend/tests/layout.test.mjs`, which allows 3% and 6%):

| | RMS error | 99th percentile |
|---|---|---|
| Spread out | 0.9% | 2.1% |
| Nine nodes in ten in six places | 0.9% | 2.4% |

Full settle, 89 ticks, headless Chromium, RTX 4080. Medians of three or more runs with the load
between 4 and 36 on 16 cores. Wall times vary with the load, by a third or more at the larger sizes.

Card time comes from GPU timestamps, but it is not steady either: runs of one size fall into a fast
and a slow group, as much as twice apart (250 000 spread nodes: 0.23 to 0.55 s). The slow runs take
more steps. The version before the last fixes does the same, and the cause was not found. To compare
two versions, take several runs of each in turns.

| Nodes | Every pair | Tree | Card time, tree | Longest step on the card |
|---|---|---|---|---|
| 60 000 | 1.5 s | **0.7 s** | 0.05 s | 1.0 to 1.3 ms |
| 250 000 | 17 s (one run) | **3.2 s** | 0.31 s | 6.5 to 11 ms |
| 1 000 000 | not run | **15 s** | 2.5 s | 9.5 to 27 ms |
| 250 000, in six places | not run | **2.9 s** | 0.18 s | 2.5 to 3.5 ms |
| 1 000 000, in six places | not run | **12 s** | 0.64 s | 5.1 to 6.9 ms |

From 60 000 to 1 000 000 nodes the time grows about 22 times; the square would be 278 times. Most of it is
now the sort and the copies on the CPU, in the worker: the page kept drawing with no gap over 27 ms
while a million nodes settled. That page drew no graph. The viewer itself still writes every position
back into its node objects after each update, which is slow at a million nodes. The server layout for
the 1 000 000 row used 60 iterations instead of 300.

**Where it switches: 15 000 nodes.** With the load between 25 and 30, medians of five:

| Nodes | Every pair | Tree | Card time, every pair | Card time, tree |
|---|---|---|---|---|
| 10 000 | 261 ms | 381 ms | 89 ms | 30 ms |
| 15 000 | 271 ms | 411 ms | 137 ms | 35 ms |
| 20 000 | 383 ms | 434 ms | 204 ms | 36 ms |
| 30 000 | 487 ms | 560 ms | 303 ms | 40 ms |

On this card the clock favours every pair up to somewhere between 30 000 and 60 000 nodes. The switch
is lower because the cost of every pair is card time, which a slower card multiplies, and the tree
needs far less of it.

**The work is split into steps** so that other programs get the card in between. Each step is timed on
the card where the browser allows it, by the clock otherwise, and the next is sized to take about 4 ms.

Tree steps keep at least 8 192 nodes while those take up to 16 ms, one frame at 60 Hz. An integrated Intel
GPU needs 4 to 6 ms for them, 14 ms at worst, and would only lose time with shorter ones. Above 16 ms the
steps shrink, to 256 nodes if need be, and the tree is built in a step of its own. A graph's first step is
always the tree alone and its second covers 2 048 nodes, so that a slow card shows itself early.

The CPU goes on from the last positions after ten steps of 256 nodes in a row over 16 ms, about nine times
slower than d3 in the worker, or after two builds in a row over 100 ms. Only times from the card count
here: by the clock, a busy computer looks like a slow card.

**Positions can come back useless**, which means not a number or further out than all nodes in a row could
push each other. All links pull at once here, where d3 applies them one after the other, so a very dense
graph can swing further out with every tick. The card then starts again from the last good positions with
the summed link strength of each node limited to 1. If that fails too, the CPU goes on from there. Other
graphs never meet the limit.

Two traps. Sizing the steps by the clock shrank them whenever the computer was busy, and a million
nodes went from 15 seconds to more than 90. And an old sort is worse than none: when a dense graph bursts apart
in its first ticks, sorting every fourth tick took 14 s at 60 000 nodes. Sorting as soon as the order
has decayed, with steps of at least 8 192 nodes so that the card stays full, takes 0.8 s.

## Done: the same tree in 3D

The same cells, over a Hilbert curve through the volume. Forces at 60 000 nodes against all pairs: 2.3%
RMS error spread out and 1.9% packed into six places, with 99th percentiles of 5.1% and 4.5%.

Same measurement as in 2D. The load was between 25 and 30 up to 20 000 nodes, between 5 and 12 for
60 000 and for every pair at 250 000, and between 13 and 36 for the other rows.

| Nodes | Every pair | Tree | Card time, every pair | Card time, tree | Longest step on the card |
|---|---|---|---|---|---|
| 10 000 | 263 ms | 374 ms | 89 ms | 133 ms | 2.0 ms |
| 15 000 | 261 ms | 388 ms | 138 ms | 144 ms | 2.4 ms |
| 20 000 | 372 ms | 502 ms | 204 ms | 151 ms | 2.5 ms |
| 60 000 | 1.5 s | **0.9 s** | 1.12 s | 0.24 s | 3.8 ms |
| 250 000 | 17 s (one run) | **4.0 s** | 14.5 s | 1.0 s | 6.8 ms |
| 1 000 000 | not run | **17 s** | not run | 3.8 s | 7.4 to 8.1 ms |
| 250 000, in six places | not run | **4.4 s** | not run | 0.99 s | 6.5 to 9.1 ms |
| 1 000 000, in six places | not run | **15 s** | not run | 2.1 s | 7 to 10 ms |

Both methods cost the card the same at 15 000 nodes, so the switch stays there in 3D too.

Three things differ from 2D. A cell may reach further for its distance (0.7, and 0.3 near the cut-off),
because a strict limit opens far more cells in a volume: the 2D limits cost the card eight times as
much at 60 000 nodes. A cell pushes slightly less than one body at its centre would, by an amount that
depends on its spread; in a plane that correction is exactly zero. And the nodes are sorted again
sooner, because an ageing order costs more.

## Done: known nodes stay when the graph changes

`src/layout/steady.rs` on the server, `frontend/src/graph/steady.ts` and `around.ts` in the page. Measured
with the fixture on a four-thread laptop, the page's code running in Node with d3. Movement of the nodes
that were there before, as a share of the graph's diameter (the middle 99% of its nodes), as median / 99th
percentile / largest:

| 10 000 nodes, added | Server | Page, only the server pinned | Page, now |
|---|---|---|---|
| 1%, 2D | 0 / 0 / 0 | 1.0% / 6.5% / 22% | **0 / 0 / 0** |
| 5%, 2D | 0 / 0 / 0 | 1.7% / 13% / 31% | **0 / 0 / 0** |
| 20%, 2D | 0 / 0 / 0 | 4.3% / 21% / 34% | **0 / 0 / 0** |
| 1%, 3D | 0 / 0 / 0 | 1.2% / 7.5% / 28% | **0 / 0 / 0** |
| 5%, 3D | 0 / 0 / 0 | 2.3% / 15% / 29% | **0 / 0 / 0** |
| 20%, 3D | 0 / 0 / 0 | 5.1% / 21% / 35% | **0 / 0 / 0** |

At 60 000 nodes both stages also give 0 / 0 / 0 for 1%, 5% and 20%, in 2D and 3D. The middle column is the
trap: the settle expands the layout several times over and amplifies any difference in its input.

Placing 1% at 60 000 nodes takes the server 0.6 s instead of 4 s.

**The page settles new nodes on the CPU**, in the worker, with or without a graphics card. Only a graph
of which more than a quarter is new goes to the card, as does a whole new layout. Time until the last position, for the
worker alone on the desktop's CPU, medians of three (at 1 000 000 one run):

| Added | 2D | 3D |
|---|---|---|
| 1% at 60 000 | 0.33 s | 0.37 s |
| 20% at 60 000 | 6.3 s | 7.3 s |
| 1% at 1 000 000 | 12 s | 13 s |

In those runs the server's places came from a whole layout of all nodes. It takes several times as long when
the server itself has placed the new nodes among kept ones, as it does in use. The whole viewer, on the
four-thread laptop with its integrated Intel GPU, 2D, one run each, after a restart of the server with more
nodes:

| Added | Known nodes in place | Settled | Frames, median / 95th percentile | Longest gap |
|---|---|---|---|---|
| 1% at 60 000 | 20 ms | 2.4 s | 17 / 23 ms | 80 ms |
| 20% at 60 000 | 32 ms | 25 s | 17 / 17 ms | 63 ms |
| 20% at 60 000, without WebGPU | 37 ms | 29 s | 17 / 19 ms | 61 ms |
| 1% at 1 000 000 | 0.2 s | 87 s | 17 / 17 ms | 1.5 s |

The gaps in that table were measured from the arrival of the graph on, so they leave out the longest one, in
which the page reads the reply and builds the picture. From the click on, 1% added at 60 000 nodes, on the same
laptop at 1920×1080, each number one run:

| Longest gap between frames | Server's places shown first, fitted view | Known nodes in place at once, zoomed in | The same, fitted view |
|---|---|---|---|
| Refresh, 2D | 1.01, 1.12 s | **0.43, 0.48 s** | 0.76 s |
| Refresh, 3D | 0.60, 0.63 s | **0.38, 0.40 s** | 0.31 s |

In the run of 0.76 s everything took about twice as long, the settle in the worker too.

The second in 2D was not the page's own work. The camera had been fitted to the server's small layout and then
stood inside the much larger remembered one, where the card draws huge nodes on top of each other. What is left
is one task of the page: putting the nodes in place, building the buffers and styling them. It is about 50 to
100 ms longer than before, because the nodes are now in place before the picture and not after it. Reading the
reply is a task of its own, 0.09 to 0.16 s.

**What the user sees meanwhile:** the old picture until the new one is ready, then the known nodes where they
were and the new ones near their neighbours, at once. The camera stays where it was, also when the settle ends.
A mode that was visited before comes back with its own camera, and the picture of the mode that is left stays
until then. Only a graph the page does not know, a table choice and a new layout are fitted. Then only the new ones shift, in small steps, and the page can be used. With reduced motion there are
no steps between the first picture and the last.

The steps come at least 50 ms apart, or 10 ms for every 1 000 nodes where that is more, because the page writes
every position back into its node objects and draws everything again: about 0.9 s at 1 000 000 nodes. Sending
each tick blocked the page there for 86 of 108 s. Now it is 10 of 87 s, a stall of about a second in every ten.

**What starts a settle again:** another table, a search and its end, a refresh, a change between 2D and 3D,
and a force slider. Hiding, showing or isolating types does not: a settle always takes the whole table, hidden
types included, so a hidden type leaves its space empty and comes back where it was. Another table settles by
itself. Known nodes stay through a restart, also when new ones were still settling; those start again from
their neighbours. Only a force slider and a whole new layout move everything, and a search arranges what it
finds for as long as it lasts. A result is remembered under the mode and the forces it was settled with, and
nothing settles while the graph of the other mode is on its way.

**The page's own limit:** when more than a quarter of a table is new to the page, the whole table is laid out on
the card, known nodes included. It is the server's limit for the whole graph, and it bounds the work on the CPU.
Where many new nodes crowd together a tick still takes long, so the worker looks for a stop several times
during one, at least every million comparisons or so.

**Reading the remembered places** of 1 000 000 nodes takes 92 to 215 ms, and of 60 000 nodes 6 to 13 ms. The
page waits a second for them at most. Places that took longer are never overwritten.

**The limits.** Mean link length per node on the server against a whole new layout, 10 000 nodes:

| Change | 2D | 3D |
|---|---|---|
| 20% added | +7% | +4% |
| 25% added | +9% | +5% |
| 33% added | +12% | +7% |
| 20% of the links rewired | +19% | +20% |
| 40% of the links rewired | +38% | +40% |

25% added is the limit: links stay within a tenth of a new layout, and after the page's settle their mean
length is the same as in a new one. Refreshes that each add 1% end up where one large step does, and the 34th
lays everything out again. Rewired links are laid out again once the length per node has grown by a fifth
and one ideal link length. Removing nodes never stretches anything; below half, what is left is scattered
over the space of a graph twice its size, so it is laid out again.

## Done: a large graph draws a share of its links

At a million links drawing is the slow part, unlike at 60 000 nodes: an overview frame took 472 to
526 ms, and 21 to 29 ms with the links left out. The links also merged into solid pale sheets
between the clusters.

`frontend/src/graph/share.ts` puts the links in one fixed order and the zoom decides how many of them,
from the front, are drawn. The overview draws 200 000 links, and every zoom level closer draws twice as
many, which keeps the ink on the screen about level. A million links are all drawn from 2.3 levels in
(five times closer). A graph with up to 200 000 visible links is drawn whole, in the order it arrived.

- **The order** comes from a hash of the two node ids and the type, so it is the same on every load.
  Each node gets its first link before any node gets a second, and the overview never draws fewer than
  those first links. A node that has links therefore always shows one. A chain can still show gaps.
  At a million links this takes the main thread 80 to 104 ms for the hash, once per load, and 57 to
  112 ms for the order, on load and after every filter, group or search change that leaves more than
  200 000 links (seven runs each in Chrome, on the laptop's processor).
- **A filter or search** orders only the links it leaves, so a small result is always drawn whole.
- **The hovered and the selected node** have their links in a layer of their own, at every zoom.
- **A note** in the corner gives the percentage drawn, because a missing line otherwise reads as
  "not connected".

Frame time in ms while dragging the map, 250 000 nodes and 1 000 000 links in 2D, 1920×1080. Integrated
Intel graphics, headless Chrome 159 without a frame limit, renderer `ANGLE (Intel, Mesa Intel(R)
Graphics (WCL), OpenGL ES 3.2)`, each frame read back so that the card has finished. Load 2 to 7.
Each pair of numbers is the median of two alternating runs. "Off" is the code before this change.

| Zoom levels in | Links drawn | Clusters far apart, off | on | Clusters, settled, off | on | Fixture, settled, off (one run) | on |
|---|---|---|---|---|---|---|---|
| 0 (overview) | 20% | 526, 472 | **142, 127** | 184, 187 | **54, 59** | 1422 | **416, 398** |
| 1 | 40% | 645, 565 | **277, 262** | 431, 458 | **199, 213** | 3390 | **1572, 1515** |
| 2 | 80% | 322, 268 | 231, 218 | 453, 465 | 350, 359 | 4189 | 3386, 3251 |
| 3 | 100% | 194, 186 | 181, 180 | 297, 314 | 281, 301 | 3392 | 3257, 3807 |
| 5 | 100% | 183, 173 | 177, 190 | 193, 203 | 178, 190 | 1292 | 1273, 1564 |

From three levels in there is no gain, because everything is drawn. On the fixture the nodes cover the
links in the overview, so only the time improves there, not the picture.

At 25 000 and 60 000 nodes with three links each, in 2D and 3D, at three zooms, with a thicker line and
with a node hovered, all 24 screenshots were byte-identical to those of the code before.

Three traps. Every frame used to wrap the buffers in new objects, which makes deck.gl upload all of them
again, so the same objects are now kept until a buffer changes. deck.gl shifts the depth of each layer
by its place in the list, so an empty extra layer changed 3D pictures; the layer for highlighted links
exists only while it has links. And a slow page does not take every wheel step: set the zoom directly,
or the two sides of a comparison show different views.


## Done: the server layout uses all cores

`src/layout/tree.rs`. At 1 000 000 nodes and 3 000 000 links a layout kept between one and three of 16
threads busy. Clocks around each step, one run in 2D with 300 iterations, before the change:

| Step | Time | Threads |
|---|---|---|
| Tree: put the nodes in, one after the other | **42.3 s** | 1 |
| Tree: centres of mass | **8.7 s** | 1 |
| Forces on every node | 7.7 s | all |
| Tree: bounds of the graph | 0.1 s | 1 |
| Everything else (list of links, freeing the tree, link lengths, places by id) | about 0.3 s | 1 |
| Whole layout | 59 s | |

So 87% of the time was the tree, on one core. With the same clocks after the change: tree 3.8 s, forces
4.8 s, whole layout 8.8 s.

**The tree is now built from the top down.** The nodes of a square are sorted into its quarters, and the
quarters are built at the same time. The cells lie in memory in the order in which they are visited, each with
the number of cells inside it, so a visit is one pass forward that skips what is far away. Nodes close
together are handled one after the other, because they visit nearly the same cells.

Before and after on the same computer (Ryzen 7 9800X3D, 8 cores and 16 threads) in turns, 300 iterations,
three links per node. Other builds ran meanwhile, with the load between 8 and 22, and the old code suffered
most from them. Measured with `make bench-layout`, its program copied into the old version for the comparison:

| Nodes | Before | After | Processor time, before | after |
|---|---|---|---|---|
| 1 000 000, 2D, three runs each | 56, 85, 115 s | **10, 12, 14 s** | 151 to 216 s | 112 to 120 s |
| 1 000 000, 3D, two runs each | 93, 110 s | **11, 13 s** | 217 to 232 s | 118 to 126 s |
| 60 000, 2D, median of five | 1.90 s | **0.54 s** | 7.2 s | 6.9 s |
| 60 000, 3D, median of five | 2.04 s | **0.52 s** | 8.8 s | 7.3 s |

After the change 8 to 11 threads were busy on average at 1 000 000 nodes, next to the other builds. By the
number of threads (`RAYON_NUM_THREADS`), 2D, one run each:

| Threads | 60 000, before | 60 000, after | 1 000 000, after |
|---|---|---|---|
| 1 | 5.09 s | 3.30 s | 86 s |
| 4 | 2.48 s | 0.92 s | 23 s |
| 16 | 1.91 s | 0.54 s | 10 to 14 s |

**No node moves.** Every position is the same to the last bit as before, in 2D and 3D, at both sizes and with
1, 4 and 16 threads, so stored layouts stay valid. Sums of rounded numbers depend on their order, so each
cell still adds up its nodes in the order of the graph. That holds for an oddity too: a cell that is divided
leaves its first node out of its mass and its centre. Correcting that would move every node
once. The tests compare with fingerprints taken from the old code.
