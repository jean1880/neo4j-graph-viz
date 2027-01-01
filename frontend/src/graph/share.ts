/** How many links a whole graph in view may always draw. */
export const OVERVIEW_LINKS = 200_000

/** The links to draw, most important first, and how many of them every view draws. */
export interface LinkOrder {
  order: Uint32Array
  base: number
}

/** Hashes a text to 32 bits. */
function hashText(text: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193)
  return hash >>> 0
}

/** Mixes a value into a hash so that similar inputs end far apart. */
function mix(hash: number, value: number): number {
  let h = Math.imul(hash ^ value, 0x9e3779b1)
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b)
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35)
  return (h ^ (h >>> 16)) >>> 0
}

/** Sorts indices by 16 bits of their keys, keeping the order of equal ones. */
function sortByHalf(indices: Uint32Array, keys: Uint32Array, shift: number): Uint32Array {
  const starts = new Uint32Array(0x10001)
  for (let i = 0; i < keys.length; i++) starts[((keys[i] >>> shift) & 0xffff) + 1]++
  for (let i = 1; i < starts.length; i++) starts[i] += starts[i - 1]
  const out = new Uint32Array(indices.length)
  for (const index of indices) out[starts[(keys[index] >>> shift) & 0xffff]++] = index
  return out
}

/** Returns all links in an evenly mixed order that depends only on what each link connects. */
export function mixedOrder(ids: string[], types: string[], ends: Int32Array): Uint32Array {
  const nodeHash = Uint32Array.from(ids, hashText)
  const typeHash = new Map<string, number>()
  const keys = new Uint32Array(types.length)
  for (let j = 0; j < types.length; j++) {
    let type = typeHash.get(types[j])
    if (type === undefined) typeHash.set(types[j], (type = hashText(types[j])))
    const source = nodeHash[ends[j * 2]] ?? 0
    const target = nodeHash[ends[j * 2 + 1]] ?? 0
    keys[j] = mix(mix(mix(0, source), target), type)
  }
  const indices = Uint32Array.from(keys, (_, j) => j)
  return sortByHalf(sortByHalf(indices, keys, 0), keys, 16)
}

/** Orders the visible links so that each node gets its first link before any node gets a second. */
export function orderLinks(
  ends: Int32Array,
  nodeShown: Uint8Array,
  mixed: () => Uint32Array,
  limit = OVERVIEW_LINKS,
): LinkOrder {
  const shown = (j: number) => nodeShown[ends[j * 2]] === 1 && nodeShown[ends[j * 2 + 1]] === 1
  const m = ends.length / 2
  let count = 0
  for (let j = 0; j < m; j++) if (shown(j)) count++
  const order = new Uint32Array(count)
  if (count <= limit) {
    for (let j = 0, at = 0; j < m; j++) if (shown(j)) order[at++] = j
    return { order, base: count }
  }

  const seen = new Uint32Array(nodeShown.length)
  const ranks = new Uint32Array(m)
  const sizes: number[] = []
  const sequence = mixed()
  for (const j of sequence) {
    if (!shown(j)) continue
    const rank = Math.min(seen[ends[j * 2]]++, seen[ends[j * 2 + 1]]++)
    ranks[j] = rank
    sizes[rank] = (sizes[rank] ?? 0) + 1
  }
  const starts: number[] = []
  let total = 0
  for (const size of sizes) {
    starts.push(total)
    total += size ?? 0
  }
  for (const j of sequence) if (shown(j)) order[starts[ranks[j]]++] = j
  return { order, base: Math.max(limit, sizes[0]) }
}

/** Returns how many links a zoom draws: the base in the overview, twice as many per level closer. */
export function linksAt(count: number, base: number, zoom: number, overview: number): number {
  if (base >= count) return count
  return Math.min(count, Math.ceil(base * 2 ** Math.max(0, zoom - overview)))
}
