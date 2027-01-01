import type { GraphLink, RawGraphNode } from '../types'

/** Version of the binary graph format this page reads. */
export const FORMAT_VERSION = 1

const MAGIC = 0x4256474e
const HEADER_WORDS = 12
const CHECKSUM_WORD = 3

/** A graph as it arrives, before the page stamps its own fields on the nodes. */
export interface RawGraph {
  nodes: RawGraphNode[]
  links: GraphLink[]
}

/** Builds the error for a reply whose contents do not add up. */
function damaged(what: string): Error {
  return new Error(`The graph reply is damaged (${what}). Try again.`)
}

/** Hashes every word of the reply except the checksum word itself. */
function checksum(words: Uint32Array): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < words.length; i++) {
    if (i !== CHECKSUM_WORD) hash = Math.imul(hash ^ words[i], 0x01000193)
  }
  return hash >>> 0
}

/** Throws unless every index is below `limit`. */
function checkIndices(indices: Uint32Array, limit: number, what: string): void {
  for (let i = 0; i < indices.length; i++) {
    if (indices[i] >= limit) throw damaged(`${what} out of range`)
  }
}

/** Splits one UTF-8 run into strings of the given UTF-16 lengths. */
function splitText(bytes: Uint8Array, lengths: Uint32Array, what: string): string[] {
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    throw damaged(`${what} are not readable text`)
  }
  let total = 0
  for (let i = 0; i < lengths.length; i++) total += lengths[i]
  if (total !== text.length) throw damaged(`${what} have the wrong length`)
  const out = new Array<string>(lengths.length)
  let at = 0
  for (let i = 0; i < lengths.length; i++) {
    out[i] = text.slice(at, at + lengths[i])
    at += lengths[i]
  }
  return out
}

/** Decodes a binary graph reply, or throws without returning any part of it. */
export function decodeGraph(buffer: ArrayBuffer): RawGraph {
  const size = buffer.byteLength
  if (size < HEADER_WORDS * 4) throw new Error('The graph reply was cut off. Try again.')
  const header = new Uint32Array(buffer, 0, HEADER_WORDS)
  const [magic, version, total, sum, n, m, axes, k, idBytes, nameBytes, kindBytes] = header
  if (magic !== MAGIC) throw damaged('it is not a graph')
  if (version !== FORMAT_VERSION) {
    throw new Error(
      `This page reads graph format ${FORMAT_VERSION}, but the server sent format ${version}. ` +
        'Reload the page; if that does not help, the page and the server need the same version.',
    )
  }
  if (size < total) {
    throw new Error(`The graph reply was cut off (${size} of ${total} bytes). Try again.`)
  }
  const padded = (bytes: number) => Math.ceil(bytes / 4) * 4
  const expected =
    (HEADER_WORDS + n * (axes + 5) + m * 3 + k) * 4 +
    padded(idBytes) +
    padded(nameBytes) +
    padded(kindBytes)
  if ((axes !== 2 && axes !== 3) || size !== total || size !== expected) {
    throw damaged('its lengths do not add up')
  }
  if (checksum(new Uint32Array(buffer)) !== sum) throw damaged('its checksum does not match')

  let at = HEADER_WORDS * 4
  const take = (count: number) => {
    const part = new Uint32Array(buffer, at, count)
    at += count * 4
    return part
  }
  const text = (bytes: number) => {
    const part = new Uint8Array(buffer, at, bytes)
    at += padded(bytes)
    return part
  }

  const positions = new Float32Array(buffer, at, n * axes)
  at += n * axes * 4
  const degrees = take(n)
  const labels = take(n)
  const groups = take(n)
  const ends = take(m * 2)
  const types = take(m)
  const idLengths = take(n)
  const nameLengths = take(n)
  const kindLengths = take(k)

  checkIndices(labels, k, 'a label')
  checkIndices(groups, k, 'a group')
  checkIndices(types, k, 'a relationship type')
  checkIndices(ends, n, 'a relationship end')
  const ids = splitText(text(idBytes), idLengths, 'node ids')
  const names = splitText(text(nameBytes), nameLengths, 'node names')
  const kinds = splitText(text(kindBytes), kindLengths, 'type names')

  const nodes = new Array<RawGraphNode>(n)
  for (let i = 0; i < n; i++) {
    nodes[i] = {
      id: ids[i],
      name: names[i],
      label: kinds[labels[i]],
      group: kinds[groups[i]],
      deg: degrees[i],
      x: positions[i * axes],
      y: positions[i * axes + 1],
      z: axes === 3 ? positions[i * axes + 2] : 0,
    }
  }
  const links = new Array<GraphLink>(m)
  for (let j = 0; j < m; j++) {
    links[j] = { source: ids[ends[j * 2]], target: ids[ends[j * 2 + 1]], type: kinds[types[j]] }
  }
  return { nodes, links }
}

/** Returns the body of a successful `/api/graph?format=binary` response, or throws when it is not one. */
export async function readGraph(res: Response): Promise<ArrayBuffer> {
  const type = res.headers.get('content-type') ?? ''
  if (type.startsWith('application/json')) {
    throw new Error(
      'The server is older than this page and cannot send the graph in binary. ' +
        'The page and the server need the same version.',
    )
  }
  if (!type.startsWith('application/octet-stream')) {
    throw new Error(`The server sent ${type || 'an unknown type'} instead of a graph.`)
  }
  return res.arrayBuffer()
}
