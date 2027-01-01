import type { GraphLink, RawGraphNode } from '../types'

export const FORMAT_VERSION = 1

const MAGIC = 0x4256474e
const HEADER_WORDS = 12
const HEADER_BYTES = HEADER_WORDS * 4
const CHECKSUM_WORD = 3

/** A graph as it arrives, before the page stamps its own fields on the nodes. */
export interface RawGraph {
  nodes: RawGraphNode[]
  links: GraphLink[]
}

/** The sizes a reply declares in its first bytes. */
interface Header {
  total: number
  sum: number
  nodes: number
  links: number
  axes: number
  kinds: number
  idBytes: number
  nameBytes: number
  kindBytes: number
}

/** Builds the error for a reply whose contents do not add up. */
function damaged(what: string): Error {
  return new Error(`The graph reply is damaged (${what}). Try again.`)
}

/** Builds the error for a reply that ended early. */
function cutOff(size: number, total: number): Error {
  return new Error(`The graph reply was cut off (${size} of ${total} bytes). Try again.`)
}

/** Rounds a byte count up to a whole word. */
function padded(bytes: number): number {
  return Math.ceil(bytes / 4) * 4
}

/** Reads the header and throws unless its counts fit the size it declares. */
function readHeader(words: Uint32Array): Header {
  const [magic, version, total, sum, nodes, links, axes, kinds, idBytes, nameBytes, kindBytes] =
    words
  if (magic !== MAGIC) throw damaged('it is not a graph')
  if (version !== FORMAT_VERSION) {
    throw new Error(
      `This page reads graph format ${FORMAT_VERSION}, but the server sent format ${version}. ` +
        'Reload the page; if that does not help, the page and the server need the same version.',
    )
  }
  const expected =
    (HEADER_WORDS + nodes * (axes + 5) + links * 3 + kinds) * 4 +
    padded(idBytes) +
    padded(nameBytes) +
    padded(kindBytes)
  if ((axes !== 2 && axes !== 3) || total !== expected) throw damaged('its lengths do not add up')
  return { total, sum, nodes, links, axes, kinds, idBytes, nameBytes, kindBytes }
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
  if (size < HEADER_BYTES) throw cutOff(size, HEADER_BYTES)
  const header = readHeader(new Uint32Array(buffer, 0, HEADER_WORDS))
  const { nodes: n, links: m, axes, kinds: k } = header
  if (size < header.total) throw cutOff(size, header.total)
  if (size > header.total) throw damaged('it is longer than it says')
  if (checksum(new Uint32Array(buffer)) !== header.sum) {
    throw damaged('its checksum does not match')
  }

  let at = HEADER_BYTES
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

  for (let i = 0; i < positions.length; i++) {
    if (!Number.isFinite(positions[i])) throw damaged('a position is not a number')
  }
  checkIndices(labels, k, 'a label')
  checkIndices(groups, k, 'a group')
  checkIndices(types, k, 'a relationship type')
  checkIndices(ends, n, 'a relationship end')
  const ids = splitText(text(header.idBytes), idLengths, 'node ids')
  const names = splitText(text(header.nameBytes), nameLengths, 'node names')
  const kinds = splitText(text(header.kindBytes), kindLengths, 'type names')
  if (new Set(ids).size !== n) throw damaged('two nodes have the same id')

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

/** Collects a reply, stopping at the first byte beyond the size its header declares. */
async function collect(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<ArrayBuffer> {
  const head = new Uint8Array(HEADER_BYTES)
  let body: Uint8Array<ArrayBuffer> | null = null
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    let chunk = value
    if (!body) {
      const part = chunk.subarray(0, HEADER_BYTES - size)
      head.set(part, size)
      size += part.length
      chunk = chunk.subarray(part.length)
      if (size < HEADER_BYTES) continue
      body = new Uint8Array(readHeader(new Uint32Array(head.buffer)).total)
      body.set(head)
    }
    if (size + chunk.length > body.length) throw damaged('it is longer than it says')
    body.set(chunk, size)
    size += chunk.length
  }
  if (!body || size < body.length) throw cutOff(size, body?.length ?? HEADER_BYTES)
  return body.buffer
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
  if (!res.body) throw cutOff(0, HEADER_BYTES)
  const reader = res.body.getReader()
  try {
    return await collect(reader)
  } catch (error) {
    void reader.cancel().catch(() => {})
    throw error
  }
}
