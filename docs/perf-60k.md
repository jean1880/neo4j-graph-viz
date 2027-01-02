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
| 5 | Edge LOD / subsampling by zoom | 180k alpha-blended lines is a fill-rate problem | planned |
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

**The card settles the new nodes too.** They come first in its numbering, and the forces, the movement and
the copy back cover only them, so no pass can write a known position. Above 15 000 nodes the known ones get
a tree of their own, built once. Time in the page until the last position, headless Chromium, RTX 4080, load
near 3, medians of three (at 1 000 000 before, one run):

| Added | d3, before | Card, now | Card time | A whole settle |
|---|---|---|---|---|
| 1% at 60 000, 2D | 0.33 s | **0.29 s** | 0.03 s | 0.69 s |
| 20% at 60 000, 2D | 6.3 s | **0.34 s** | 0.04 s | 0.69 s |
| 1% at 60 000, 3D | 0.37 s | **0.29 s** | 0.08 s | 0.89 s |
| 20% at 60 000, 3D | 7.3 s | **0.35 s** | 0.11 s | 0.89 s |
| 1% at 1 000 000, 2D | 12.1 s | **0.78 s** | 0.06 s | 15 s |
| 1% at 1 000 000, 3D | 13.0 s | **0.79 s** | 0.16 s | 16 s |

On the laptop's integrated Intel GPU, 20% at 60 000 nodes went from 6.7 s to 0.8 s in 2D and from 7.8 s to
1.1 to 1.5 s in 3D. 1% varies there from 0.4 to 0.8 s with d3 and takes about 0.6 s on the card. The known
nodes are on screen, with the new ones near their neighbours, after 10 ms at 60 000 nodes and 90 ms at
1 000 000. New links end up as long as they did with d3.

Forces on the new nodes against all pairs at 60 000 nodes, packed into six places: 1.1% RMS error and 2.1% at
the 99th percentile in 2D, 2.1% and 6.4% in 3D.

**Up to 300 new nodes stay with d3** (`FEW_FREE` in `layout.worker.ts`), because the card has a fixed cost in
sorting and copies. Medians of five, d3 / card:

| New nodes | 300 | 600 |
|---|---|---|
| RTX 4080, 10 000 nodes, 2D | 288 / 306 ms | 490 / 266 ms |
| RTX 4080, 10 000 nodes, 3D | 163 / 262 ms | 349 / 270 ms |
| RTX 4080, 60 000 nodes, 2D | 214 / 346 ms | 459 / 387 ms |
| RTX 4080, 60 000 nodes, 3D | 247 / 367 ms | 553 / 385 ms |
| Intel, 60 000 nodes, 2D | 206 / 390 ms | 398 / 395 ms |
| Intel, 60 000 nodes, 3D | 240 / 398 ms | 446 / 395 ms |

100 new nodes take d3 48 to 90 ms and the card 264 to 398 ms on the RTX 4080.

A graph without known nodes runs the same passes as before: its shaders are compiled without the parts for
fixed nodes. The results are the same to the bit on both GPUs, and the card time at 60 000 nodes is the same
(53 ms in 2D and 221 ms in 3D on the RTX 4080).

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
