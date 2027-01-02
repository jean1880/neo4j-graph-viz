<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, toRaw, watch } from "vue";
import {
  AmbientLight,
  Deck,
  DirectionalLight,
  LightingEffect,
  OrbitView,
  OrthographicView,
  type PickingInfo,
} from "@deck.gl/core";
import { useGraph } from "../composables/useGraph";
import { useLayoutSettings } from "../composables/useLayoutSettings";
import { useSearch } from "../composables/useSearch";
import { useViewMode, type Dimensions } from "../composables/useViewMode";
import {
  applyPositions,
  buildBuffers,
  positionAt,
  rescaleNodes,
  restyle,
  syncFromNodes,
  type Buffers,
} from "../graph/buffers";
import {
  centreView,
  easeInOutCubic,
  fitView,
  lerpView,
  overviewZoom,
  viewsClose,
  visibleBounds,
  INITIAL_VIEW,
  type Bounds,
  type ViewState,
} from "../graph/camera";
import { buildLabels, type Label } from "../graph/labels";
import { buildLayers, isNodesLayer, type Ring } from "../graph/layers";
import { linksAt } from "../graph/share";
import { arrange, createSimulation } from "../graph/simulation";
import { isDrawn, type DrawState } from "../graph/state";
import type { GraphData, GraphNode, SearchResponse } from "../types";

/**
 * Coordinator for the canvas. It owns the deck.gl instance, the camera, and the buffers, and
 * wires the store's reactive state to the modules that do the actual work:
 *
 * - `graph/buffers`    the GPU representation, and every state-driven rewrite of it
 * - `graph/simulation` the warm-started force pass
 * - `graph/camera`     view state and framing
 * - `graph/labels`     the label budget
 * - `graph/layers`     the deck.gl layer stack
 *
 * Nothing here iterates nodes inside a render loop; that is the invariant the whole design
 * protects.
 */
const el = ref<HTMLDivElement | null>(null);

const {
  data,
  selectedGroup,
  hidden,
  selectedId,
  hoveredId,
  focusId,
  focusNodeIds,
  revealRequest,
  nodeById,
  counts,
  setHover,
  select,
  clearSelection,
  linkEnd,
  load,
} = useGraph();

const { query, searchResult, searchVisible, runSearch } = useSearch();
const { dimensions } = useViewMode();
const { settings, settingsOf } = useLayoutSettings();
const shownSettings = computed(() => settingsOf(data.value.dimensions));

let deck: Deck<OrbitView | OrthographicView> | null = null;

/**
 * Orbit in 3D, flat ortho in 2D.
 *
 * Memoized deliberately: deck.gl treats a new View *instance* as a view change and reinitialises
 * the viewport, so constructing one per render leaves nothing on screen. It must stay stable
 * until the mode actually changes.
 */
const deckView = computed(() =>
  data.value.dimensions === 3
    ? new OrbitView({ orbitAxis: "Y" })
    : new OrthographicView({}),
);
let buf: Buffers | null = null;
const revision = ref(0);
const view = ref<ViewState>({ ...INITIAL_VIEW });
let userMovedCamera = false;
let handOnCamera = false;
let lastGesture = -Infinity;
const GESTURE_GAP_MS = 300;

/** Tells whether the user is moving the camera; steps of a wheel that follow each other closely count as one move. */
function cameraInHand(): boolean {
  return handOnCamera || performance.now() - lastGesture < GESTURE_GAP_MS;
}

const term = computed(() => query.value.trim().toLowerCase());

/** The one label type still showing, when the legend has narrowed to a single type. */
const isolatedLabel = computed<string | null>(() => {
  const visible = counts.value.filter(([label]) => !hidden.value.has(label));
  return visible.length === 1 ? visible[0][0] : null;
});

/** The single description of what should be on screen, handed to every renderer module. */
function drawState(): DrawState {
  return {
    nodes: data.value.nodes,
    selectedGroup: selectedGroup.value,
    hidden: toRaw(hidden.value),
    surviving: searchVisible.value,
    focusId: focusId.value,
    selectedId: selectedId.value,
    focusNodeIds: focusNodeIds.value,
    term: term.value,
    dimensions: data.value.dimensions,
    isolatedLabel: isolatedLabel.value,
  };
}

// --- labels ------------------------------------------------------------------------------------
// Rebuilding labels costs a pass over every node plus a sort, so the result is cached and only
// recomputed when something that changes it changes — never once per simulation tick.
let labelCache: Label[] = [];
let labelsDirty = true;

function labels(): Label[] {
  if (labelsDirty && buf && el.value) {
    labelCache = buildLabels(
      buf,
      drawState(),
      view.value,
      el.value.clientWidth,
      el.value.clientHeight,
    );
    labelsDirty = false;
  }
  return labelCache;
}

let extent: Bounds | null = null;
const linkPercent = ref(100);

/** Rewrites the style buffers and measures the graph they show. */
function applyStyle(buffers: Buffers) {
  const state = drawState();
  restyle(buffers, state);
  extent = visibleBounds(buffers, state);
  revision.value++;
  labelsDirty = true;
}

/** Returns how many links the current zoom draws, and publishes the percentage for the note. */
function linkCount(buffers: Buffers, canvas: HTMLElement): number {
  const { drawnLinks, baseLinks } = buffers;
  const overview = overviewZoom(extent, canvas.clientWidth, canvas.clientHeight);
  const count = linksAt(drawnLinks, baseLinks, view.value.zoom, overview);
  linkPercent.value = count === drawnLinks ? 100 : Math.floor((count / drawnLinks) * 100);
  return count;
}

// --- render ------------------------------------------------------------------------------------
function selectionRing(): Ring[] {
  if (!buf || !selectedId.value) return [];
  const node = nodeById.value.get(selectedId.value);
  const i = buf.idIndex.get(selectedId.value);
  if (!node || i === undefined) return [];
  return [{ pos: positionAt(buf, i), r: node.rw }];
}

/**
 * Labels, projected to screen coordinates for the DOM overlay.
 *
 * They used to be a deck.gl `TextLayer`. Under `OrbitView`'s perspective projection its pixel
 * sizing is not actually fixed — text shrank as the camera moved in, until only the background
 * plate was left — and the documented cure (clamping `sizeMinPixels`/`sizeMaxPixels`) cost too
 * much performance to keep. Because the label set is budgeted to a couple of hundred, plain DOM
 * is both cheaper and better: native text rendering, genuinely constant size, no SDF artifacts,
 * and it is trivially always on top.
 */
const screenLabels = ref<{ id: string; name: string; x: number; y: number }[]>(
  [],
);

/**
 * Whether deck has finished initialising and has a viewport to project against.
 *
 * `getViewports()` **asserts** rather than returning empty before deck has sized itself against
 * the canvas, and the first scheduled frame can land in exactly that window — which is where the
 * `deck.gl: assertion failed` on every load came from. deck's own `onLoad` is the authoritative
 * signal; a try/catch would swallow the symptom while still paying the throw.
 */
let deckReady = false;

function projectLabels() {
  if (!deckReady) {
    screenLabels.value = [];
    return;
  }
  const viewport = deck?.getViewports()[0];
  if (!viewport) {
    screenLabels.value = [];
    return;
  }
  const out: { id: string; name: string; x: number; y: number }[] = [];
  for (const l of labels()) {
    const p = viewport.project([l.x, l.y, l.z]) as number[];
    // Depth outside the unit range means the point sits behind the camera.
    if (!Number.isFinite(p[0]) || !Number.isFinite(p[1])) continue;
    if (p.length > 2 && (p[2] < 0 || p[2] > 1)) continue;
    out.push({ id: l.id, name: l.name, x: p[0], y: p[1] });
  }
  screenLabels.value = out;
}

/**
 * The frame scheduler.
 *
 * Nothing in this component paints synchronously. Every input that changes the picture — a
 * simulation tick, a hover, a wheel event, a slider, a resize — marks what it invalidated and
 * asks for a frame; `paint` runs **once** per animation frame and does whatever the accumulated
 * flags require.
 *
 * This matters because the events do not arrive at frame rate. A trackpad emits wheel events
 * faster than the display refreshes, deck.gl reports a hover per pointer move, and a legend
 * toggle plus a search plus a settle can all land between two frames. Painting per event meant
 * `setProps` — and, worse, the O(n) `restyle` pass behind it — ran several times to produce one
 * visible image. Coalescing makes that cost per *frame* instead of per *event*, which is the
 * whole point of the typed-array design: the buffers are cheap to rewrite once, not five times.
 *
 * The flags are deliberately separate. A camera move needs no restyle; a hover needs no
 * reprojection of a label set that has not moved. Merging them would hand back the savings.
 */
let frame = 0;
let needsStyle = false;
let needsSync = false;

/**
 * An in-flight camera move.
 *
 * The refit after a settle used to be applied as a single assignment, which is what made it ugly:
 * the graph was in one place and then, one frame later, somewhere else. The framing itself was
 * never the problem — the discontinuity was. Animating the same move over a few hundred
 * milliseconds keeps the viewer's sense of where things are.
 *
 * Driven by our own scheduler rather than deck.gl's `transitionDuration`, because `paint` writes
 * `viewState` on **every** frame: deck treats each of those writes as a new target and restarts
 * (or cancels) its own transition, so its interpolators cannot survive this render loop.
 */
interface CameraTween {
  from: ViewState;
  to: ViewState;
  start: number;
  duration: number;
}
let tween: CameraTween | null = null;

const TWEEN_MS = 550;

/**
 * Animate the camera to `to`, unless the user has taken hold of it.
 *
 * Cancelled by any real interaction — chasing a camera the user is actively driving is worse than
 * never moving it at all.
 */
function animateTo(to: ViewState, duration = TWEEN_MS) {
  if (viewsClose(view.value, to)) {
    view.value = to;
    labelsDirty = true;
    render();
    return;
  }
  tween = { from: view.value, to, start: performance.now(), duration };
  labelsDirty = true;
  render();
}

function cancelTween() {
  tween = null;
}

/** Advance an in-flight camera move. Returns true while the tween still owes frames. */
function stepTween(now: number): boolean {
  if (!tween) return false;
  const t = Math.min(1, (now - tween.start) / tween.duration);
  view.value = lerpView(tween.from, tween.to, easeInOutCubic(t));
  labelsDirty = true;
  if (t >= 1) {
    tween = null;
    return false;
  }
  return true;
}

/** Ask for a frame. Idempotent — repeated calls within one frame collapse into a single paint. */
function render() {
  if (frame) return;
  frame = requestAnimationFrame(paint);
}

/** Mark the style buffers stale and ask for a frame. The entire cost of a hover or a legend
 *  toggle at event time; the buffer pass itself happens in `paint`. */
function restyleAndRender() {
  needsStyle = true;
  render();
}

function paint() {
  frame = 0;
  if (!deck || !buf || !el.value) return;
  // Ask for the next frame *before* drawing this one, so a camera move keeps its own cadence
  // whether or not anything else is invalidating the scene.
  if (stepTween(performance.now())) render();
  if (needsSync) {
    needsSync = false;
    syncAndRescale();
  }
  if (needsStyle) {
    needsStyle = false;
    applyStyle(buf);
  }
  deck.setProps({
    views: deckView.value,
    // deck.gl types viewState per-view; ours deliberately carries both shapes at once so a mode
    // switch never has to reconcile two objects.
    viewState: view.value as unknown as never,
    layers: buildLayers({
      buf,
      revision: revision.value,
      ring: selectionRing(),
      linkCount: linkCount(buf, el.value),
      dimensions: data.value.dimensions,
      linkThickness: shownSettings.value.linkThickness,
      nodeSize: shownSettings.value.nodeSize,
      onHover,
      onClick,
    }),
  });
  projectLabels();
}

/**
 * Move the camera to the centre of what is drawn, **without touching the zoom.**
 *
 * Used for search results: a search already changes what is on screen and where it sits, and
 * re-zooming on top of that is disorienting — the view lurches instead of simply moving to the
 * answer. Keeping the zoom fixed means the result arrives at the scale the user chose.
 */
function centreOnVisible() {
  if (!buf) return;
  const bounds = visibleBounds(buf, drawState());
  if (!bounds) return;
  animateTo(
    centreView(
      view.value,
      (bounds.minX + bounds.maxX) / 2,
      (bounds.minY + bounds.maxY) / 2,
      (bounds.minZ + bounds.maxZ) / 2,
    ),
  );
}

function fitToVisible({ animate = true } = {}) {
  if (!buf || !el.value) return;
  const bounds = visibleBounds(buf, drawState());
  if (!bounds) return;
  const target = fitView(
    view.value,
    bounds,
    el.value.clientWidth,
    el.value.clientHeight,
  );
  // Snapping is for framings whose starting pose describes different content (first load, reload,
  // mode switch); animating is for corrections to a scene already on screen.
  if (!animate) {
    cancelTween();
    view.value = target;
    labelsDirty = true;
    render();
    return;
  }
  animateTo(target);
}

/** Moves the camera to what is drawn now: a search keeps its zoom, and a camera the user has moved stays where it is. */
function followGraph() {
  if (searchResult.value) centreOnVisible();
  else if (!userMovedCamera) fitToVisible();
}

// --- simulation --------------------------------------------------------------------------------
let tickCount = 0;
let following = true;
let settled = false;
let settleTimer: number | undefined;
let relayoutTimer: number | undefined;

/**
 * Mirror the layout into the GPU buffers and re-derive node sizes from it.
 *
 * Node size is a ratio to edge length, and the settling layout changes that length — so it is
 * re-derived on **every** frame the layout moved. Batching it further leaves a visible step,
 * because the layout's scale moves fastest in the first few frames, which is exactly when a
 * batched update lands as one jump. Cheap: two linear passes plus a sampled edge median. Safe
 * mid-flight because the collision radii are frozen (see `simulation.ts`), so it cannot feed back
 * into the layout. Effectively a no-op in 2D, where size does not depend on edge length.
 */
function syncAndRescale() {
  if (!buf) return;
  syncFromNodes(buf, data.value.nodes);
  rescaleNodes(buf, data.value.nodes, data.value.dimensions, shownSettings.value.nodeSize);
}

const sim = createSimulation(
  {
    // A tick moves nodes; it does not paint. The worker posts them faster than the display
    // refreshes — mirroring positions per message would copy 60 000 of them into buffers no one is
    // going to look at. The flag makes the last message before a frame the only one that costs
    // anything.
    onTick: () => {
      needsSync = true;
      needsStyle = true;
      if (++tickCount % 8 === 0) labelsDirty = true;
      render();
    },
    onEnd: () => {
      if (!buf) return;
      // The settled layout is a different scale from the one node sizes were derived from — 3D in
      // particular expands several times over — so re-derive them before framing anything. Done
      // synchronously rather than deferred, because the camera decision below reads the bounds this
      // produces and must not see the previous frame's.
      syncAndRescale();
      needsStyle = true;
      labelsDirty = true;
      // The extent has changed — often by a lot, since a settle at 60k expands the layout well
      // past its starting size — so the framing chosen before the first tick is now wrong.
      //
      // This correction is **animated**, and that distinction is the whole point. Applied as a
      // single assignment it read as the view lurching on its own a second after load; travelled
      // over half a second it reads as the camera following the graph, and the viewer keeps track
      // of where everything went. A camera the user has already taken hold of is left alone.
      settled = true;
      if (following) followGraph();
      render();
    },
  },
  linkEnd,
);

const NO_TYPES: ReadonlySet<string> = new Set();

/** Tells whether the graph on screen belongs to the chosen mode, and not to the one left while its successor loads. */
function inMode(): boolean {
  return data.value.dimensions === dimensions.value;
}

/** Returns the part of the graph that settles together: the chosen table or the search result, with its hidden types. */
function settlingGraph(): GraphData {
  const state = { ...drawState(), hidden: NO_TYPES };
  const nodes = state.nodes.filter((n) => isDrawn(state, n));
  if (nodes.length === state.nodes.length) return data.value;
  const active = new Set(nodes.map((n) => n.id));
  const links = data.value.links.filter(
    (l) => active.has(linkEnd(l.source)) && active.has(linkEnd(l.target)),
  );
  return { ...data.value, nodes, links };
}

/** Settles what is on screen, with the camera following at the end if asked to, unless a graph for the other mode is on its way. */
function settle({ follow = true } = {}) {
  window.clearTimeout(settleTimer);
  if (!buf || !inMode()) return;
  following = follow;
  settled = false;
  // `baseEdgeScale`, never `edgeScale`: the forces must be scaled to the layout the server
  // produced, not to the one they themselves have already expanded.
  sim.start(settlingGraph(), buf.baseEdgeScale, shownSettings.value);
}

/** Puts the nodes of the chosen table where the page remembers them, and tells whether it knew enough of them. */
function arrangeTable(): boolean {
  return arrange(settlingGraph(), shownSettings.value, linkEnd);
}

/** How the user left a graph: its source, the camera, what was shown with it, and where nodes were that no finished settle remembers. */
interface Visit {
  shelf: string;
  view: ViewState;
  moved: boolean;
  group: string;
  search: SearchResponse | null;
  unfinished: Map<string, GraphNode>;
  edgeScale: number;
  settled: boolean;
}
const visits = new Map<Dimensions, Visit>();
const LEAST_KNOWN = 0.75;

/** Remembers how a graph looked that is about to be replaced. */
function leave({ nodes, dimensions: mode, shelf }: GraphData) {
  if (!buf || nodes.length === 0) return;
  const surviving = searchVisible.value;
  const loose = nodes.filter(({ id }) => (surviving ? surviving.has(id) : !settled));
  visits.set(mode, {
    shelf,
    view: tween?.to ?? view.value,
    moved: userMovedCamera,
    group: selectedGroup.value,
    search: searchResult.value,
    unfinished: new Map(loose.map((node) => [node.id, node])),
    edgeScale: buf.baseEdgeScale,
    settled,
  });
}

/** Puts nodes where an unfinished settle or a search had them, and tells whether it could; outside a search the server must still have most of them in the same place. */
function putBack(nodes: GraphNode[], { search, unfinished }: Visit): boolean {
  const pairs: [GraphNode, GraphNode][] = [];
  for (const node of nodes) {
    const old = unfinished.get(node.id);
    if (!old) continue;
    const sameHome = old.hx === node.hx && old.hy === node.hy && old.hz === node.hz;
    if (search || sameHome) pairs.push([node, old]);
  }
  if (!search && pairs.length < nodes.length * LEAST_KNOWN) return false;
  for (const [node, { x, y, z }] of pairs) Object.assign(node, { x, y, z });
  return true;
}

/** Shows the graph that has arrived: with known nodes and the camera where the user left them, or fitted when it is new to the page. */
function arrive(sameMode: boolean) {
  const { nodes, links, dimensions: mode, shelf } = data.value;
  const last = visits.get(mode);
  visits.delete(mode);
  const sameView = last?.group === selectedGroup.value && last.search === searchResult.value;
  const back = sameView && last.shelf === shelf ? last : null;
  const searching = searchResult.value !== null;
  const remembered = !searching && arrangeTable();
  const known = remembered || (back !== null && putBack(nodes, back));
  buf = buildBuffers(nodes, links, linkEnd, mode, shownSettings.value.nodeSize);
  if (searching && back) buf.baseEdgeScale = back.edgeScale;
  applyStyle(buf);

  const kept = known ? back : null;
  const follow = !kept || !(remembered || searching);
  if (!sameMode) {
    cancelTween();
    handOnCamera = false;
    view.value = kept?.view ?? { ...INITIAL_VIEW };
  }
  if (kept) userMovedCamera = kept.moved;
  else {
    userMovedCamera = sameMode && cameraInHand();
    if (!userMovedCamera) fitToVisible({ animate: false });
  }
  render();

  window.clearTimeout(relayoutTimer);
  window.clearTimeout(settleTimer);
  settled = searching && kept?.settled === true;
  if (!settled) settleTimer = window.setTimeout(() => settle({ follow }), 50);
}

// --- interaction -------------------------------------------------------------------------------
function nodeAt(info: PickingInfo): GraphNode | null {
  if (info.index === undefined || info.index < 0) return null;
  if (!isNodesLayer(info.layer?.id)) return null;
  return data.value.nodes[info.index] ?? null;
}

/**
 * Hover, resolved at the deck level rather than per layer.
 *
 * A layer-level `onHover` only fires while that layer owns the pick, which makes "the pointer
 * left the node" dependent on the layer surviving long enough to report it. Deck-level hover
 * fires on every pointer move with the topmost pick — so moving onto empty background is an
 * ordinary event with no layer, and the highlight clears reliably.
 */
let cursor = "";
function onHover(info: PickingInfo) {
  const node = nodeAt(info);
  setHover(node ? node.id : null);
  // Written only when it actually changes. This fires on every pointer move, and assigning an
  // inline style is a synchronous DOM write — cheap once, but not something to do a hundred
  // times a second to set it to the value it already had.
  const want = node ? "pointer" : "";
  if (el.value && want !== cursor) {
    cursor = want;
    el.value.style.cursor = want;
  }
}

function onClick(info: PickingInfo) {
  const node = nodeAt(info);
  if (node) select(node);
  else clearSelection();
}

function onLabelClick(id: string) {
  const node = nodeById.value.get(id);
  if (node) select(node);
}

function onLabelHover(id: string | null) {
  setHover(id);
}

function onContextMenu(e: MouseEvent) {
  e.preventDefault();
  fitToVisible();
}

function onResize() {
  labelsDirty = true;
  render();
}

// --- lifecycle ---------------------------------------------------------------------------------
onMounted(() => {
  if (!el.value) return;
  arrive(false);

  deck = new Deck<OrbitView | OrthographicView>({
    parent: el.value,
    views: deckView.value,
    viewState: view.value as unknown as never,
    controller: { doubleClickZoom: false },
    // Spheres need light to read as spheres. Harmless in 2D, where nothing is lit.
    effects: [
      new LightingEffect({
        ambient: new AmbientLight({ color: [255, 255, 255], intensity: 1.4 }),
        dir: new DirectionalLight({
          color: [255, 255, 255],
          intensity: 1.6,
          direction: [-2, -3, -1],
        }),
      }),
    ],
    layers: [],
    onViewStateChange: ({ viewState, interactionState }) => {
      // **Only a real gesture counts as the user taking the camera.**
      //
      // deck emits this callback for its own reasons too — notably when the View *class* changes,
      // which is exactly what a 2D→3D switch does. Treating that as user input latched
      // `userMovedCamera` right after the reload had cleared it, so the post-load fit was skipped
      // and the camera stayed at the old 2D zoom while the 3D layout sat off-screen: switching to
      // 3D after zooming showed a blank canvas. `interactionState` is what separates a gesture
      // from bookkeeping.
      const gesture =
        interactionState?.isDragging ||
        interactionState?.isPanning ||
        interactionState?.isZooming ||
        interactionState?.isRotating;
      if (gesture) {
        // Genuine input outranks a camera move in flight.
        cancelTween();
        userMovedCamera = true;
        lastGesture = performance.now();
      }
      view.value = viewState as unknown as ViewState;
      labelsDirty = true;
      render();
    },
    onInteractionStateChange: ({ isDragging, isPanning, isZooming, isRotating }) => {
      handOnCamera = Boolean(isDragging || isPanning || isZooming || isRotating);
    },
    // A click that hits no node still has to clear the selection; deck.gl reports that as a
    // pick with no layer rather than a separate background event.
    onClick: (info) => {
      if (!info.layer) clearSelection();
    },
    onHover,
    getCursor: ({ isDragging }) => (isDragging ? "grabbing" : ""),
    // deck is only safe to project against once it reports itself loaded; until then the label
    // pass is skipped rather than allowed to assert.
    onLoad: () => {
      deckReady = true;
      labelsDirty = true;
      render();
    },
  });

  render();

  el.value.addEventListener("contextmenu", onContextMenu);
  window.addEventListener("resize", onResize);
});

watch(data, (_, old) => {
  leave(old);
  sim.stop();
  arrive(old.dimensions === data.value.dimensions);
});

// Highlight-only changes: one buffer pass, no re-settle. Moving the graph because the cursor
// crossed a node would be intolerable.
watch([focusId, selectedId, hoveredId, term], restyleAndRender);

watch(hidden, () => {
  restyleAndRender();
  followGraph();
});

// Switching the active table group: stop the previous force pass, recompute buffer styling,
// unlatch camera so it frames the new table, refit bounds immediately, and run settle.
watch(selectedGroup, () => {
  if (!buf) return;
  sim.stop();
  labelsDirty = true;
  userMovedCamera = false;
  if (!searchResult.value && arrangeTable()) syncAndRescale();
  restyleAndRender();
  fitToVisible({ animate: false });
  settle();
});

// --- settings ----------------------------------------------------------------------------------
// Only one slider is purely cosmetic. Link thickness changes a stroke width and nothing else, so
// it repaints and stops there.
watch(() => settings.value.linkThickness, render);

/**
 * Every other slider re-lays-out, in two phases.
 *
 * **Immediately:** re-derive the radii and repaint, so dragging node size feels like a size
 * control rather than a form you submit.
 *
 * **Debounced:** restart the simulation. This is what makes bigger nodes actually push each
 * other apart — the collision force reads `rw`, and it *snapshots* those radii at start (a live
 * read would close a radius → spacing → radius feedback loop; see the note in `simulation.ts`).
 * A frozen snapshot means growing a node only separates its neighbours on the next start, so
 * without this restart the nodes would simply overlap more. Rescaling before the debounce fires
 * is what puts the new radii into that snapshot.
 *
 * Restarting from the live positions rather than the server's is deliberate: dragging spacing up
 * should expand the layout you are looking at, not throw it away and start over.
 *
 * Debounced because a dragged slider emits a value per pixel of travel, and a simulation restart
 * per pixel would be unusable.
 */
watch(
  () => [
    dimensions.value,
    settings.value.nodeSize,
    settings.value.linkDistance,
    settings.value.repel,
    settings.value.linkForce,
    settings.value.centreForce,
  ],
  ([mode], [oldMode]) => {
    if (!buf || !inMode() || mode !== oldMode) return;
    rescaleNodes(buf, data.value.nodes, dimensions.value, settings.value.nodeSize);
    restyleAndRender();
    window.clearTimeout(relayoutTimer);
    relayoutTimer = window.setTimeout(settle, 160);
  },
);

// A search changes both what is drawn and where: survivors come back laid out among themselves,
// so the camera refits and the subgraph settles.
watch(searchResult, (r) => {
  if (!buf) return;
  sim.stop();
  applyPositions(buf, data.value.nodes, r);
  if (!r && arrangeTable()) syncAndRescale();
  restyleAndRender();
  // Recentre, but keep the zoom the user is at. Clearing the search returns to the whole graph,
  // where a full refit is what you want — a preserved zoom would leave you inside a fragment.
  if (r) centreOnVisible();
  else fitToVisible();
  settle();
  // Follow the top hit, so the detail panel and highlight track the search.
  const top = r?.matches[0];
  if (top) {
    const node = nodeById.value.get(top.id);
    if (node) select(node);
  }
});

watch(dimensions, () => {
  sim.stop();
  void load();
});

// Search → debounced backend query. Debounced because it is a network call that also costs the
// server a layout pass; there is no point issuing one per keystroke.
let searchTimer: number | undefined;
watch(term, (t) => {
  window.clearTimeout(searchTimer);
  if (t === "") {
    void runSearch("");
    return;
  }
  searchTimer = window.setTimeout(() => void runSearch(t), 250);
});

watch(revealRequest, (r) => {
  if (!r || !buf) return;
  const i = buf.idIndex.get(r.id);
  if (i === undefined) return;
  const [x, y] = positionAt(buf, i);
  view.value = centreView(view.value, x, y);
  labelsDirty = true;
  render();
});

onBeforeUnmount(() => {
  // Terminate, not just stop: a worker outlives the component that owns it.
  sim.dispose();
  window.clearTimeout(searchTimer);
  window.clearTimeout(relayoutTimer);
  window.clearTimeout(settleTimer);
  // A frame already requested would otherwise fire after `deck` is finalized.
  if (frame) cancelAnimationFrame(frame);
  frame = 0;
  cancelTween();
  window.removeEventListener("resize", onResize);
  el.value?.removeEventListener("contextmenu", onContextMenu);
  deck?.finalize();
  deck = null;
  buf = null;
});
</script>

<template>
  <div
    ref="el"
    class="absolute inset-0 bg-bg"
    role="img"
    aria-label="Interactive force-directed graph of the Neo4j nodes"
  ></div>
  <p
    v-if="linkPercent < 100"
    class="pointer-events-none absolute top-16 right-4 z-10 max-w-[calc(100%-264px-3rem)] text-right text-sm text-fg-muted"
  >
    {{ linkPercent }}% of links drawn · zoom in for more
  </p>
  <!-- Labels as DOM rather than canvas: constant size at any zoom, crisp at any DPI, and
       always over the graph. The container ignores pointer events so it never steals a drag
       from the canvas; the labels themselves accept them, so clicking a name selects its node. -->
  <!-- The overlay must never intercept a pan or a zoom — only the labels themselves are live.
       Each label is positioned by the inline translate3d; the classes centre it on the node
       (translate is its own property, so it composes with that transform) and lift it clear. -->
  <div class="pointer-events-none absolute inset-0 z-5 overflow-hidden" aria-hidden="true">
    <button
      v-for="l in screenLabels"
      :key="l.id"
      type="button"
      class="pointer-events-auto absolute top-0 left-0 -mt-7 min-h-6 -translate-x-1/2 cursor-pointer rounded-sm bg-bg/88 px-2 py-0.75 text-sm leading-[1.4] whitespace-nowrap text-fg hover:bg-bg hover:text-white"
      :style="{ transform: `translate3d(${l.x}px, ${l.y}px, 0)` }"
      @click.stop="onLabelClick(l.id)"
      @mouseenter="onLabelHover(l.id)"
      @mouseleave="onLabelHover(null)"
    >
      {{ l.name }}
    </button>
  </div>
</template>
