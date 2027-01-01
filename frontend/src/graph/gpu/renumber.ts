/** A graph in which the free nodes come first, with the number that each node had before. */
export interface Renumbered {
  free: number
  ids: Uint32Array
  positions: Float32Array
  radii: Float32Array
  links: Int32Array
}

/** Renumbers the nodes of a graph so that the free ones come before the fixed ones, each in their old order. */
export function freeFirst(
  positions: Float32Array,
  radii: Float32Array,
  links: Int32Array,
  fixed: Uint8Array,
): Renumbered {
  const n = radii.length
  const ids = new Uint32Array(n)
  const numbers = new Uint32Array(n)
  let at = 0
  for (const wanted of [0, 1]) {
    for (let i = 0; i < n; i++) {
      if ((fixed[i] ? 1 : 0) !== wanted) continue
      ids[at] = i
      numbers[i] = at++
    }
  }
  const moved = new Float32Array(n * 3)
  for (let k = 0; k < n; k++) {
    for (let axis = 0; axis < 3; axis++) moved[k * 3 + axis] = positions[ids[k] * 3 + axis]
  }
  return {
    free: n - fixed.reduce((sum, mark) => sum + (mark ? 1 : 0), 0),
    ids,
    positions: moved,
    radii: new Float32Array(n).map((_, k) => radii[ids[k]]),
    links: links.map((end) => numbers[end]),
  }
}
