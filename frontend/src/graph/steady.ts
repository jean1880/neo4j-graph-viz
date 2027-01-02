import type { GraphData, GraphNode } from '../types'
import type { Anchors } from './around'
import type { LayoutSettings } from './settings'

/** Where nodes ended up on screen: six numbers per id, first the server's position and then the settled one. */
export interface Shelf {
  forces: string
  ids: string[]
  numbers: Float32Array
}

/** What a settle starts from: packed positions, and the nodes that have to stay there, if any. */
export interface Plan {
  positions: Float32Array
  anchors: Anchors | null
}

const STRIDE = 6
const LEAST_KNOWN = 0.5
const STORE = 'settled'
const DATABASE = 'graph-viz.settled.v1'
const PATIENCE_MS = 1000

const shelves = new Map<string, Shelf>()
const overdue = new Map<string, Promise<boolean>>()
const begun = new WeakSet<GraphNode>()

/** Names the forces that shaped a layout, so that positions from other forces are not mixed in. */
export function forcesOf(settings: LayoutSettings): string {
  const { nodeSize, linkDistance, repel, linkForce, centreForce } = settings
  return [nodeSize, linkDistance, repel, linkForce, centreForce].join(' ')
}

/** Tells whether slot `i` of a shelf was filled while the server had the node where it has it now. */
function sameHome(shelf: Shelf, i: number, node: GraphNode): boolean {
  const at = i * STRIDE
  const { numbers } = shelf
  return numbers[at] === node.hx && numbers[at + 1] === node.hy && numbers[at + 2] === node.hz
}

/** Keeps only the shelf entries that `keep` accepts. */
function pick(shelf: Shelf, keep: (id: string, i: number) => boolean): Shelf {
  const slots = shelf.ids.map((_, i) => i).filter((i) => keep(shelf.ids[i], i))
  const numbers = new Float32Array(slots.length * STRIDE)
  slots.forEach((from, to) => {
    numbers.set(shelf.numbers.subarray(from * STRIDE, (from + 1) * STRIDE), to * STRIDE)
  })
  return { forces: shelf.forces, ids: slots.map((i) => shelf.ids[i]), numbers }
}

/** Opens the shelf called `name` for a graph that just arrived, and drops what no longer applies to it. */
export async function openShelf(name: string, nodes: GraphNode[]): Promise<void> {
  const stored = shelves.has(name) ? null : await readShelf(name)
  const shelf = shelves.get(name) ?? stored
  if (!shelf) return
  const byId = new Map(nodes.map((node) => [node.id, node]))
  shelves.set(
    name,
    pick(shelf, (id, i) => {
      const node = byId.get(id)
      return node !== undefined && sameHome(shelf, i, node)
    }),
  )
}

/** Returns where each node starts, and which of them stay because the user has seen them there; a graph that is mostly new on its first settle is laid out whole. */
export function planSettle({ nodes, dimensions, shelf: name }: GraphData, forces: string | null): Plan {
  const flat = dimensions === 2
  const positions = new Float32Array(nodes.length * 3)
  nodes.forEach(({ x, y, z = 0 }, i) => positions.set([x, y, flat ? 0 : z], i * 3))
  if (forces === null) return { positions, anchors: null }

  const arrived = !nodes.some((node) => begun.has(node))
  for (const node of nodes) begun.add(node)
  const shelf = shelves.get(name)
  if (!shelf || shelf.forces !== forces) return { positions, anchors: null }

  const slots = new Map(shelf.ids.map((id, i) => [id, i]))
  const fixed = new Uint8Array(nodes.length)
  const homes = new Float32Array(nodes.length * 3)
  const places = positions.slice()
  let known = 0
  nodes.forEach((node, i) => {
    const { id, x, y, z = 0, hx = x, hy = y, hz = z } = node
    homes.set([hx, hy, flat ? 0 : hz], i * 3)
    const slot = slots.get(id)
    if (slot === undefined || !sameHome(shelf, slot, node)) return
    known++
    fixed[i] = 1
    const at = slot * STRIDE + 3
    places.set(shelf.numbers.subarray(at, at + 3), i * 3)
  })
  if (arrived && known < LEAST_KNOWN * nodes.length) {
    const ids = new Set(nodes.map((node) => node.id))
    shelves.set(name, pick(shelf, (id) => !ids.has(id)))
    known = 0
  }
  if (known === 0) return { positions, anchors: null }
  return { positions: places, anchors: { fixed, homes } }
}

/** Remembers where a settle under these forces left the nodes of a graph. */
export function shelve({ nodes, shelf: name }: GraphData, forces: string): void {
  if (nodes.some((node) => node.hx === undefined)) return
  const ids = nodes.map((node) => node.id)
  const settled = new Set(ids)
  const old = shelves.get(name)
  const others = old?.forces === forces ? pick(old, (id) => !settled.has(id)) : null
  const numbers = new Float32Array((ids.length + (others?.ids.length ?? 0)) * STRIDE)
  nodes.forEach((node, i) => {
    const { hx = 0, hy = 0, hz = 0, x, y, z = 0 } = node
    numbers.set([hx, hy, hz, x, y, z], i * STRIDE)
  })
  if (others) numbers.set(others.numbers, ids.length * STRIDE)
  const shelf = { forces, ids: ids.concat(others?.ids ?? []), numbers }
  shelves.set(name, shelf)
  void writeShelf(name, shelf)
}

/** Opens the browser's database, or returns null where there is none. */
function openDatabase(): Promise<IDBDatabase | null> {
  return new Promise((resolve) => {
    try {
      const request = indexedDB.open(DATABASE, 1)
      request.onupgradeneeded = () => request.result.createObjectStore(STORE)
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => resolve(null)
      request.onblocked = () => resolve(null)
    } catch {
      resolve(null)
    }
  })
}

/** Returns whether a stored value is a whole shelf with usable numbers. */
function isShelf(value: unknown): value is Shelf {
  const shelf = value as Partial<Shelf> | undefined
  return (
    typeof shelf?.forces === 'string' &&
    Array.isArray(shelf.ids) &&
    shelf.numbers instanceof Float32Array &&
    shelf.numbers.length === shelf.ids.length * STRIDE &&
    shelf.numbers.every(Number.isFinite)
  )
}

/** Reads a shelf that an earlier page stored; gives up rather than hold up the graph, and then protects what is stored. */
async function readShelf(name: string): Promise<Shelf | null> {
  const reading = fetchShelf(name)
  const late = new Promise<'late'>((resolve) => setTimeout(() => resolve('late'), PATIENCE_MS))
  const found = await Promise.race([late, reading])
  if (found !== 'late') return found
  overdue.set(name, reading.then((shelf) => shelf !== null))
  return null
}

/** Reads a shelf from the database, or returns null when there is no usable one. */
async function fetchShelf(name: string): Promise<Shelf | null> {
  const database = await openDatabase()
  if (!database) return null
  return new Promise((resolve) => {
    try {
      const request = database.transaction(STORE).objectStore(STORE).get(name)
      request.onsuccess = () => resolve(isShelf(request.result) ? request.result : null)
      request.onerror = () => resolve(null)
    } catch {
      resolve(null)
    }
  }).then((found) => {
    database.close()
    return found as Shelf | null
  })
}

/** Stores a shelf for later pages, unless an older one came too late for this page; without a database the positions last as long as this page. */
async function writeShelf(name: string, shelf: Shelf): Promise<void> {
  if (await overdue.get(name)) return
  const database = await openDatabase()
  if (!database) return
  try {
    const transaction = database.transaction(STORE, 'readwrite')
    transaction.objectStore(STORE).put(shelf, name)
    transaction.oncomplete = () => database.close()
    transaction.onabort = () => database.close()
  } catch {
    database.close()
  }
}
