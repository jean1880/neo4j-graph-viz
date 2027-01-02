import type { Layer, PickingInfo } from '@deck.gl/core'
import { LineLayer, ScatterplotLayer } from '@deck.gl/layers'
import { SimpleMeshLayer } from '@deck.gl/mesh-layers'
import { SphereGeometry } from '@luma.gl/engine'
import type { Buffers } from './buffers'

/**
 * Sphere mesh for 3D nodes.
 *
 * Built once and instanced across every node, so the segment count is paid once in memory and
 * 25 000 times in triangles — kept deliberately low, because at this instance count geometry
 * detail costs far more than it shows. A disc would be cheaper still, but a billboard stays
 * flat however you orbit it, which defeats the point of the mode.
 */
const SPHERE = new SphereGeometry({ radius: 1, nlat: 8, nlong: 12 })

/** A single point carrying the selection ring. */
export interface Ring {
  pos: [number, number, number]
  r: number
}

/**
 * Stable layer ids.
 *
 * These must NOT vary with state. deck.gl tracks "what is currently hovered" *per layer id*, so
 * an id that changes when the highlight changes destroys that tracking: the old layer is gone
 * before it can report the pointer leaving, and the hover sticks forever. Re-uploading is
 * signalled by `data` object identity instead, which changes with every revision of the buffers.
 */
/**
 * The two node layers are different deck.gl layer *types*, so they must not share an id: given
 * one id, deck.gl tries to update the scatterplot into a mesh and carries over accessors the
 * mesh has never heard of (`getRadius`). Distinct ids, each stable across state changes.
 */
const NODES_LAYER_ID_2D = 'nodes-2d'
const NODES_LAYER_ID_3D = 'nodes-3d'

/** Whether a picked layer id belongs to the nodes — the only pickable thing on the canvas. */
export function isNodesLayer(id: string | undefined): boolean {
  return id === NODES_LAYER_ID_2D || id === NODES_LAYER_ID_3D
}

export interface LayerParams {
  buf: Buffers
  /** Bumped whenever a buffer is rewritten. Only used to keep the `data` objects below fresh,
   *  which is what tells deck.gl to re-read the (mutated) typed arrays. */
  revision: number
  ring: Ring[]
  linkCount: number
  /** 3 renders spheres through a mesh layer; 2 renders flat discs. */
  dimensions: 2 | 3
  /** Edge stroke width in pixels, from the display sliders. */
  linkThickness: number
  /** The node-size slider. Scales the 2D pixel floor as well as the world radius — see below. */
  nodeSize: number
  onHover: (info: PickingInfo) => void
  onClick: (info: PickingInfo) => void
}

/** Typed arrays for one layer, by accessor name. */
interface BinaryData {
  length: number
  attributes: Record<string, { value: Float32Array | Uint8Array; size: number }>
}

/** The binary data of every layer for one revision of the buffers. */
interface LayerData {
  revision: number
  links: BinaryData
  pinned: BinaryData
  discs: BinaryData
  spheres: BinaryData
}

const cache = new WeakMap<Buffers, LayerData>()

/** Wraps link buffers as data for a line layer. */
function linkData(
  length: number,
  source: Float32Array,
  target: Float32Array,
  colour: Uint8Array,
): BinaryData {
  return {
    length,
    attributes: {
      getSourcePosition: { value: source, size: 3 },
      getTargetPosition: { value: target, size: 3 },
      getColor: { value: colour, size: 4 },
    },
  }
}

/** Returns the same data objects until the buffers are rewritten, so that camera moves upload nothing. */
function layerData(buf: Buffers, revision: number, linkCount: number): LayerData {
  let data = cache.get(buf)
  if (data?.revision !== revision) {
    const getPosition = { value: buf.positions, size: 3 }
    const colour = { value: buf.colour, size: 4 }
    const radius = { value: buf.radius, size: 1 }
    const getScale = { value: buf.scale, size: 3 }
    const { count, source, target, colour: pinnedColour } = buf.pinned
    data = {
      revision,
      links: linkData(linkCount, buf.linkSource, buf.linkTarget, buf.linkColour),
      pinned: linkData(count, source, target, pinnedColour),
      discs: {
        length: buf.n,
        attributes: { getPosition, getRadius: radius, getFillColor: colour },
      },
      spheres: { length: buf.n, attributes: { getPosition, getScale, getColor: colour } },
    }
    cache.set(buf, data)
  }
  if (data.links.length !== linkCount) data.links = { ...data.links, length: linkCount }
  return data
}

/**
 * Build the deck.gl layer stack.
 *
 * Nodes and links are fed as **binary attributes** — no per-node accessor, so deck.gl never
 * calls back into JavaScript 25 000 times to find out what to draw. The two small layers
 * (selection ring, labels) use ordinary accessors because their data is a handful of items.
 */
export function buildLayers(p: LayerParams): Layer[] {
  const { buf } = p
  const data = layerData(buf, p.revision, p.linkCount)
  return [
    new LineLayer({
      id: 'links',
      data: data.links,
      widthUnits: 'pixels',
      // Width is the other half of legibility: a thicker stroke reads at a lower opacity than a
      // hairline does, which is what lets the density scaling stay conservative. The 3D default
      // is higher, because an angled edge covers fewer pixels than the same edge face-on — see
      // `DEFAULT_SETTINGS`, which is where both defaults now live.
      getWidth: p.linkThickness,
      pickable: false,
    }),
    data.pinned.length > 0 &&
      new LineLayer({
        id: 'pinned-links',
        data: data.pinned,
        widthUnits: 'pixels',
        getWidth: p.linkThickness,
        pickable: false,
      }),
    p.dimensions === 3
      ? new SimpleMeshLayer({
          id: NODES_LAYER_ID_3D,
          data: data.spheres,
          mesh: SPHERE,
          // The magnitude lives here, in a plain prop, precisely because a binary `getScale`
          // deck.gl declines to consume fails silently — see the note on `Buffers.scale`.
          sizeScale: buf.meshSizeScale,
          // Lit so depth actually reads: an unlit sphere is a flat circle again.
          material: { ambient: 0.45, diffuse: 0.7, shininess: 24, specularColor: [50, 50, 55] },
          pickable: true,
          onHover: p.onHover,
          onClick: p.onClick,
        })
      : new ScatterplotLayer({
          id: NODES_LAYER_ID_2D,
          data: data.discs,
          radiusUnits: 'common',
          // A big layout viewed whole makes world-unit radii sub-pixel; without a floor the
          // nodes vanish and only the edges render.
          //
          // The floor **scales with the size slider**, and has to. Zoomed out on a large graph
          // every node is already clamped here, so a slider that only changed the world radius
          // moved a number the floor then overrode — the control looked broken precisely when
          // the whole graph was on screen, which is when you reach for it.
          radiusMinPixels: 2 * p.nodeSize,
          pickable: true,
          onHover: p.onHover,
          onClick: p.onClick,
        }),
    // The selection ring is its own one-point layer — far cheaper than giving every node a
    // stroke it almost never uses.
    new ScatterplotLayer({
      id: 'selection',
      data: p.ring,
      getPosition: (d: Ring) => d.pos,
      getRadius: (d: Ring) => d.r * 1.35,
      radiusUnits: 'common',
      radiusMinPixels: 3,
      stroked: true,
      filled: false,
      getLineColor: [255, 255, 255, 235],
      lineWidthUnits: 'pixels',
      getLineWidth: 2,
      pickable: false,
    }),
  ].filter(Boolean) as Layer[]
}
