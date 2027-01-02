import { computed, markRaw, ref, shallowRef, watch } from 'vue'
import { apiFetch, apiUrl } from '../api'
import { decodeGraph, readGraph } from '../graph/binary'
import { findShelf, openShelf } from '../graph/steady'
import { searchVisible } from './useSearch'
import { dimensions, type Dimensions } from './useViewMode'
import type {
  GraphData,
  GraphLink,
  GraphNode,
  LoadPerf,
  Neighbour,
} from '../types'

// Singleton shared state — every component that calls useGraph() sees the same graph,
// selection, hover, search query, and hidden-label set (no prop drilling for a small app).
//
// `data` is a shallowRef over a markRaw'd payload on purpose: at 25k nodes and 75k links, deep
// reactivity would wrap every one of them in a proxy for no benefit — the renderer reads them
// into typed arrays and never mutates them. The graph is only ever replaced wholesale, so
// identity reactivity is all that is needed.
const data = shallowRef<GraphData>(
  markRaw({ nodes: [], links: [], dimensions: dimensions.value, shelf: '' }),
)
let request: { dims: Dimensions; cancel: AbortController; counts: boolean } | null = null
const loading = ref(false)
const error = ref<string | null>(null)
const hidden = ref<Set<string>>(new Set())
const query = ref('')
/** Timings for the most recent load — the measurement baseline for the performance work. */
const perf = ref<LoadPerf | null>(null)

/** Lets the browser draw and answer input before the work goes on. */
function nextTask(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve))
}

const USUAL_WAIT_S = 10
const LONGEST_WAIT_S = 3600
const HTTP_DATE = /^[A-Z][a-z]+, .+ GMT$/
const layoutWait = ref(0)
let waitTimer: ReturnType<typeof setInterval> | undefined

/** Returns the seconds that a `Retry-After` header asks for, as a number or a date, at most an hour; a missing or unusable one counts as ten. */
function waitAskedBy(header: string | null): number {
  const value = header?.trim() ?? ''
  let seconds = NaN
  if (/^\d+$/.test(value)) seconds = Number(value)
  else if (HTTP_DATE.test(value)) seconds = Math.max(0, (Date.parse(value) - Date.now()) / 1000)
  return Number.isNaN(seconds) ? USUAL_WAIT_S : Math.min(seconds, LONGEST_WAIT_S)
}

/** Counts down the seconds until the server takes the next request for a new layout. */
function awaitLayout(seconds: number) {
  const until = Date.now() + seconds * 1000
  const count = () => {
    layoutWait.value = Math.max(0, Math.ceil((until - Date.now()) / 1000))
    if (layoutWait.value === 0) clearInterval(waitTimer)
  }
  clearInterval(waitTimer)
  waitTimer = setInterval(count, 1000)
  count()
}

/** Ends the countdown, and keeps a request that is still on its way from starting one. */
function endWait() {
  clearInterval(waitTimer)
  layoutWait.value = 0
  if (request) request.counts = false
}

const GROUP_STORAGE_KEY = 'graph-viz.selected-group.v1'

function restoreGroup(): string {
  try {
    return window.localStorage.getItem(GROUP_STORAGE_KEY) || ''
  } catch {
    return ''
  }
}

/** Active table/group. Empty string if no groups exist. Exclusively selects a single group. */
const selectedGroup = ref<string>(restoreGroup())

/**
 * Drawn node radius. Stamped onto each node at load rather than computed per frame, and shared
 * so the canvas paints its hit area from exactly the number it drew.
 */
export const radiusOf = (deg: number) => 2 + Math.sqrt(deg)

// --- interaction state ---------------------------------------------------------------------
// Exactly two inputs drive every highlight in the app:
//   selectedId — sticky; only an explicit click, neighbour jump, or search hit changes it.
//   hoveredId  — transient preview; owned by the canvas. Hit detection is GPU picking now, so
//                a reported hover is simply true — the old machinery that buffered hovers
//                through a camera gesture (against a stale, throttled hit map) is gone.
// Everything visual derives from `focusId`, so a hover that ends falls back to the selection
// instead of dropping the highlight. That is what keeps a clicked node's neighbourhood lit
// through a zoom, a pan, a drag, or the cursor leaving the window.
const selectedId = ref<string | null>(null)
const hoveredId = ref<string | null>(null)

/** One-shot "bring this node into view" intent, consumed by the canvas. */
const revealRequest = ref<{ id: string; seq: number } | null>(null)
let revealSeq = 0

const EMPTY_IDS: ReadonlySet<string> = new Set()
const EMPTY_LINKS: ReadonlySet<GraphLink> = new Set()


/** Resolve a link end to a node id. Endpoints are plain ids now, but the object form is kept
 *  tolerated so a caller passing a resolved node still works. */
function linkEnd(end: string | GraphNode): string {
  return typeof end === 'object' ? end.id : end
}

const nodeById = computed(() => new Map(data.value.nodes.map((n) => [n.id, n])))

/**
 * Incident links per node id, built once per graph load. Hover can fire on every animation
 * frame, so the neighbourhood lookup must not be an O(links) scan.
 */
const linksByNode = computed(() => {
  const m = new Map<string, GraphLink[]>()
  const add = (id: string, l: GraphLink) => {
    const arr = m.get(id)
    if (arr) arr.push(l)
    else m.set(id, [l])
  }
  for (const l of data.value.links) {
    const s = linkEnd(l.source)
    const t = linkEnd(l.target)
    add(s, l)
    if (t !== s) add(t, l)
  }
  return m
})

/** The node the highlight is currently built around: a live hover, else the selection. */
const focusId = computed(() => hoveredId.value ?? selectedId.value)

const focusNode = computed<GraphNode | null>(() =>
  focusId.value ? (nodeById.value.get(focusId.value) ?? null) : null,
)

/** The focused node plus its neighbours — everything outside this set renders dimmed. */
const focusNodeIds = computed<ReadonlySet<string>>(() => {
  const node = focusNode.value
  if (!node) return EMPTY_IDS
  const ids = new Set<string>([node.id])
  for (const l of linksByNode.value.get(node.id) ?? []) {
    ids.add(linkEnd(l.source))
    ids.add(linkEnd(l.target))
  }
  return ids
})

const focusLinks = computed<ReadonlySet<GraphLink>>(() => {
  const node = focusNode.value
  if (!node) return EMPTY_LINKS
  return new Set(linksByNode.value.get(node.id) ?? [])
})

/** True when the focus came from a live hover rather than the selection. */
const focusFromHover = computed(() => hoveredId.value !== null && focusNode.value !== null)

/** Available distinct table/wrapper groups in the loaded graph (e.g. COTGE, HL, MH). */
const availableGroups = computed(() => {
  const set = new Set<string>()
  for (const n of data.value.nodes) {
    if (n.group) set.add(n.group)
  }
  return [...set].sort()
})

/** Nodes that belong to the currently selected table grouping. */
const activeNodes = computed(() => {
  const grp = selectedGroup.value
  if (!grp) return data.value.nodes
  return data.value.nodes.filter((n) => n.group === grp)
})

/** Active node id lookup set. */
const activeNodeIds = computed(() => new Set(activeNodes.value.map((n) => n.id)))

/** Links whose endpoints both belong to the currently selected table grouping. */
const activeLinks = computed(() => {
  const ids = activeNodeIds.value
  return data.value.links.filter(
    (l) => ids.has(linkEnd(l.source)) && ids.has(linkEnd(l.target)),
  )
})

/** `[label, count]` pairs, sorted by count descending (for the legend of the active table). */
const counts = computed(() => {
  const c = new Map<string, number>()
  for (const n of activeNodes.value) c.set(n.label, (c.get(n.label) ?? 0) + 1)
  return [...c.entries()].sort((a, b) => b[1] - a[1])
})

const stats = computed(
  () => `${activeNodes.value.length} nodes · ${activeLinks.value.length} links`,
)

const selectedNode = computed<GraphNode | null>(() =>
  selectedId.value ? (nodeById.value.get(selectedId.value) ?? null) : null,
)

const hoveredNode = computed<GraphNode | null>(() =>
  hoveredId.value ? (nodeById.value.get(hoveredId.value) ?? null) : null,
)

/** A node can hold focus only while it is still on the canvas: it exists, its label is not
 *  hidden, it belongs to the active table, and it survived any active search. */
function focusable(id: string | null): boolean {
  if (!id) return false
  const n = nodeById.value.get(id)
  if (n === undefined) return false
  if (selectedGroup.value && n.group !== selectedGroup.value) return false
  if (hidden.value.has(n.label)) return false
  const visible = searchVisible.value
  return visible === null || visible.has(id)
}

/** Drop any selection/hover that a reload or a legend toggle just invalidated. */
function reconcileFocus() {
  if (!focusable(selectedId.value)) selectedId.value = null
  if (!focusable(hoveredId.value)) hoveredId.value = null
}

// A search changes which nodes are on the canvas, so a selection or hover can be invalidated
// by one. Observing it here keeps the dependency one-way: useSearch knows nothing about us.
watch(searchVisible, () => reconcileFocus())

export function useGraph() {
  /** Fetches the graph for the chosen mode, past the server's cache with `refresh` and laid out again with `newLayout`; a request for the other mode is dropped, and one for this mode is left to finish. */
  async function load(opts: { refresh?: boolean; newLayout?: boolean } = {}) {
    const dims = dimensions.value
    if (request?.dims === dims) return
    request?.cancel.abort()
    const mine = { dims, cancel: new AbortController(), counts: true }
    request = mine
    const wanted = () => request === mine && dims === dimensions.value
    loading.value = true
    error.value = null
    try {
      const t0 = performance.now()
      // The backend lays out per dimensionality — a 3D layout is a genuinely different
      // computation, not a projection — so the mode is part of the request.
      const params: Record<string, string> = { dims: String(dims), format: 'binary' }
      if (opts.refresh) params.refresh = '1'
      if (opts.newLayout) params.layout = 'new'
      const res = await apiFetch('api/graph', params, { signal: mine.cancel.signal })
      if (!wanted()) return
      if (res.status === 429 && opts.newLayout) {
        if (mine.counts) awaitLayout(waitAskedBy(res.headers.get('retry-after')))
        return
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      if (opts.newLayout) endWait()
      const body = await readGraph(res)
      if (!wanted()) return
      const t1 = performance.now()
      const parsed = decodeGraph(body)
      const t2 = performance.now()

      // Stamp the per-frame-constant derived fields once, here, instead of recomputing them for
      // every node on every animation frame.
      const nodes = parsed.nodes as GraphNode[]
      for (const n of nodes) {
        n.nameLower = n.name.toLowerCase()
        n.r = radiusOf(n.deg)
        // World radius is derived from the layout scale in buildBuffers, once it is known.
        n.rw = n.r
        n.z ??= 0
        n.hx = n.x
        n.hy = n.y
        n.hz = n.z
      }
      const shelf = apiUrl('api/graph', { dims: params.dims })
      const found = await findShelf(shelf)
      await nextTask()
      if (!wanted()) return
      openShelf(shelf, nodes, found)
      const t3 = performance.now()

      data.value = markRaw({ nodes, links: parsed.links, dimensions: dims, shelf })

      // Ensure selectedGroup is valid for the loaded data
      const groups = availableGroups.value
      if (groups.length > 0) {
        if (!selectedGroup.value || !groups.includes(selectedGroup.value)) {
          selectedGroup.value = groups.includes('COTGE') ? 'COTGE' : groups[0]
        }
      } else {
        selectedGroup.value = ''
      }

      perf.value = {
        transferMs: t1 - t0,
        parseMs: t2 - t1,
        stampMs: t3 - t2,
        totalMs: t3 - t0,
        bytes: body.byteLength,
        nodes: nodes.length,
        links: parsed.links.length,
      }
      // Spread, not the ref's value: a Vue reactive object logs as `Proxy(Object)` and has to be
      // expanded by hand, which defeats the point of a one-line timing report.
      console.info('[graph] load', { ...perf.value })
      reconcileFocus()
    } catch (e) {
      if (request === mine) error.value = e instanceof Error ? e.message : String(e)
    } finally {
      if (request === mine) {
        request = null
        loading.value = false
      }
    }
  }

  const isHidden = (label: string) => hidden.value.has(label)

  function toggleLabel(label: string) {
    const next = new Set(hidden.value)
    if (next.has(label)) next.delete(label)
    else next.add(label)
    hidden.value = next
    // Hiding a label must not leave the detail panel, the highlight, or the camera pointing at
    // a node that is no longer on the canvas.
    reconcileFocus()
  }

  /**
   * Isolate one label: hide every other type. Re-running it on the already-isolated label
   * restores everything, so the same gesture is its own undo.
   */
  function soloLabel(label: string) {
    const others = counts.value.filter(([l]) => l !== label).map(([l]) => l)
    const alreadySolo =
      others.length === hidden.value.size && others.every((l) => hidden.value.has(l))
    hidden.value = alreadySolo ? new Set() : new Set(others)
    reconcileFocus()
  }

  /** Un-hide every type. */
  function showAllLabels() {
    hidden.value = new Set()
  }

  const visible = (node: GraphNode) => !hidden.value.has(node.label)

  /** Ask the canvas to bring a node into view. Idempotent selections still re-centre. */
  function reveal(id: string) {
    revealRequest.value = { id, seq: ++revealSeq }
  }

  /**
   * Select a node. `reveal` is opt-in because a click on the canvas already has the node under
   * the cursor — moving the camera there would yank the view out from under the user. Jumps
   * that originate off-canvas (neighbour chips, search) pass `reveal: true`.
   */
  function select(node: GraphNode, opts: { reveal?: boolean } = {}) {
    selectedId.value = node.id
    if (opts.reveal) reveal(node.id)
  }

  function clearSelection() {
    selectedId.value = null
  }

  /** Publish a hover. The canvas is the only caller — it owns when a hover is trustworthy. */
  function setHover(id: string | null) {
    hoveredId.value = id !== null && focusable(id) ? id : null
  }

  function setGroup(group: string) {
    if (selectedGroup.value === group) return
    selectedGroup.value = group
    try {
      window.localStorage.setItem(GROUP_STORAGE_KEY, group)
    } catch {
      // Ignore localStorage errors (e.g. storage disabled or private browsing)
    }
    // Reset any label filters when switching table groups so we don't carry stale hidden labels
    hidden.value = new Set()
    reconcileFocus()
  }

  function neighboursOf(node: GraphNode): Neighbour[] {
    const res: Neighbour[] = []
    const grp = selectedGroup.value
    for (const l of linksByNode.value.get(node.id) ?? []) {
      const s = linkEnd(l.source)
      const t = linkEnd(l.target)
      const otherId = s === node.id ? t : s
      const otherNode = nodeById.value.get(otherId)
      if (otherNode && (!grp || otherNode.group === grp)) {
        res.push({
          node: otherNode,
          type: l.type,
          dir: s === node.id ? '→' : '←',
        })
      }
    }
    return res
  }

  return {
    data,
    loading,
    error,
    layoutWait,
    endWait,
    perf,
    selectedGroup,
    availableGroups,
    activeNodes,
    activeLinks,
    setGroup,
    hidden,
    selectedId,
    selectedNode,
    hoveredId,
    hoveredNode,
    focusId,
    focusNode,
    focusNodeIds,
    focusLinks,
    focusFromHover,
    revealRequest,
    nodeById,
    counts,
    stats,
    load,
    isHidden,
    toggleLabel,
    soloLabel,
    showAllLabels,
    visible,
    select,
    clearSelection,
    setHover,
    reveal,
    neighboursOf,
    linkEnd,
  }
}

