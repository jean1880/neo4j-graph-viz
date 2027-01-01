import { SpatialOrder } from './order'

const WORKGROUP = 64
const GATHER_WORKGROUP = 256
const LEAF = 8
const MAX_LEVELS = 16
const LEVEL_STRIDE = 256
const MAX_INTERVAL = 4
const GROWTH = { 2: { fresh: 2, stale: 2 }, 3: { fresh: 1.2, stale: 1.5 } }

/** The buffers of the loaded graph that the tree passes read and write. */
export interface GraphBuffers {
  pos: GPUBuffer
  vel: GPUBuffer
  radii: GPUBuffer
  offsets: GPUBuffer
  targets: GPUBuffer
  params: GPUBuffer
}

/** The tree passes and the explicit bind group layouts they share. */
export interface TreePipelines {
  device: GPUDevice
  buildLayout: GPUBindGroupLayout
  forceLayout: GPUBindGroupLayout
  levelLayout: GPUBindGroupLayout
  gather: GPUComputePipeline
  leaves: GPUComputePipeline
  parents: GPUComputePipeline
  forces: GPUComputePipeline
}

/** Compiles the tree passes with the given shader constants. */
export async function createTreePipelines(
  device: GPUDevice,
  module: GPUShaderModule,
  constants: Record<string, number>,
): Promise<TreePipelines> {
  const visibility = GPUShaderStage.COMPUTE
  const layoutOf = (types: [number, GPUBufferBindingType][]) =>
    device.createBindGroupLayout({
      entries: types.map(([binding, type]) => ({ binding, visibility, buffer: { type } })),
    })
  const buildLayout = layoutOf([
    [0, 'storage'],
    [2, 'read-only-storage'],
    [6, 'uniform'],
    [7, 'read-only-storage'],
    [8, 'storage'],
    [9, 'storage'],
    [10, 'storage'],
    [11, 'storage'],
  ])
  const forceLayout = layoutOf([
    [0, 'storage'],
    [1, 'storage'],
    [3, 'read-only-storage'],
    [4, 'read-only-storage'],
    [6, 'uniform'],
    [7, 'read-only-storage'],
    [8, 'storage'],
    [9, 'storage'],
    [10, 'storage'],
  ])
  const levelLayout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility, buffer: { type: 'uniform', hasDynamicOffset: true } },
      { binding: 1, visibility, buffer: { type: 'uniform' } },
    ],
  })
  const pipeline = (first: GPUBindGroupLayout, entryPoint: string) =>
    device.createComputePipelineAsync({
      layout: device.createPipelineLayout({ bindGroupLayouts: [first, levelLayout] }),
      compute: { module, entryPoint, constants },
    })
  const [gather, leaves, parents, forces] = await Promise.all([
    pipeline(buildLayout, 'gather'),
    pipeline(buildLayout, 'leaves'),
    pipeline(buildLayout, 'parents'),
    pipeline(forceLayout, 'treeForces'),
  ])
  return { device, buildLayout, forceLayout, levelLayout, gather, leaves, parents, forces }
}

/** Returns the length of the path through all nodes in the given order. */
function curveLength(order: Uint32Array, positions: Float32Array): number {
  let length = 0
  for (let k = 1; k < order.length; k++) {
    const a = order[k - 1] * 3
    const b = order[k] * 3
    const dx = positions[a] - positions[b]
    const dy = positions[a + 1] - positions[b + 1]
    const dz = positions[a + 2] - positions[b + 2]
    length += Math.sqrt(dx * dx + dy * dy + dz * dz)
  }
  return length
}

/** The levels of the tree over one run of slots: cells per level, place among all levels, and what the shader reads of them. */
interface Part {
  counts: number[]
  firstLevel: number
  table: Uint32Array<ArrayBuffer>
}

/** Returns how many cells each level has over a number of nodes, leaves first. */
function levelsOver(nodes: number): number[] {
  const counts = [Math.ceil(nodes / LEAF)]
  while (counts[counts.length - 1] > 1) counts.push(Math.ceil(counts[counts.length - 1] / 4))
  return counts
}

/** The tree over the free nodes of one loaded graph, and the one over the fixed nodes that follow them, which is built once. */
export class Tree {
  private last: Uint32Array<ArrayBuffer> | null = null
  private interval = 1
  private age = 1
  private fixedBuilt = false
  private readonly order: SpatialOrder
  private readonly orderBuffer: GPUBuffer
  private readonly parts: Part[]
  private readonly buildGroup: GPUBindGroup
  private readonly forceGroup: GPUBindGroup
  private readonly levelGroups: GPUBindGroup[]

  constructor(
    private readonly pipelines: TreePipelines,
    private readonly n: number,
    private readonly free: number,
    private readonly dimensions: 2 | 3,
    fixedPositions: Float32Array,
    graph: GraphBuffers,
    reserve: (size: number, usage: GPUBufferUsageFlags) => GPUBuffer,
  ) {
    const { device } = pipelines
    this.order = new SpatialOrder(free, dimensions)
    const runs = free < n ? [[0, free], [free, n]] : [[0, n]]
    const levelCounts = runs.map(([start, end]) => levelsOver(end - start))

    const steps = new Uint32Array((levelCounts.flat().length * LEVEL_STRIDE) / 4)
    let first = 0
    let firstLevel = 0
    this.parts = levelCounts.map((counts, at) => {
      const table = new Uint32Array(4 + MAX_LEVELS * 4)
      table.set([counts.length - 1, ...runs[at], at])
      let childFirst = 0
      counts.forEach((count, depth) => {
        const row = [first, count, childFirst, depth > 0 ? counts[depth - 1] : 0]
        table.set(row, 4 + depth * 4)
        steps.set(row, ((firstLevel + depth) * LEVEL_STRIDE) / 4)
        childFirst = first
        first += count
      })
      const part = { counts, firstLevel, table }
      firstLevel += counts.length
      return part
    })

    const storage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    const uniform = GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    this.orderBuffer = reserve(n * 4, storage)
    const sorted = reserve(n * 16, storage)
    const cells = reserve(first * 16, storage)
    const mass = reserve(first * 16, storage)
    const boxes = reserve(first * 32, storage)
    const level = reserve(steps.byteLength, uniform)
    device.queue.writeBuffer(level, 0, steps)
    if (free < n) {
      const fixed = new SpatialOrder(n - free, dimensions).sort(fixedPositions)
      device.queue.writeBuffer(this.orderBuffer, free * 4, fixed.map((slot) => slot + free))
    }

    const group = (layout: GPUBindGroupLayout, buffers: [number, GPUBuffer][]) =>
      device.createBindGroup({
        layout,
        entries: buffers.map(([binding, buffer]) => ({ binding, resource: { buffer } })),
      })
    this.buildGroup = group(pipelines.buildLayout, [
      [0, graph.pos],
      [2, graph.radii],
      [6, graph.params],
      [7, this.orderBuffer],
      [8, sorted],
      [9, cells],
      [10, mass],
      [11, boxes],
    ])
    this.forceGroup = group(pipelines.forceLayout, [
      [0, graph.pos],
      [1, graph.vel],
      [3, graph.offsets],
      [4, graph.targets],
      [6, graph.params],
      [7, this.orderBuffer],
      [8, sorted],
      [9, cells],
      [10, mass],
    ])
    this.levelGroups = this.parts.map(({ table }) => {
      const levels = reserve(table.byteLength, uniform)
      device.queue.writeBuffer(levels, 0, table)
      return device.createBindGroup({
        layout: pipelines.levelLayout,
        entries: [
          { binding: 0, resource: { buffer: level, size: 16 } },
          { binding: 1, resource: { buffer: levels } },
        ],
      })
    })
  }

  /** Whether the free nodes need sorting before the next tick. */
  get stale(): boolean {
    return this.age >= this.interval
  }

  /** Sorts the free nodes again from their packed xyz positions, and sooner next time if they had moved far. */
  reorder(positions: Float32Array): void {
    const before = this.last ? curveLength(this.last, positions) : Infinity
    this.last = this.order.sort(positions)
    const growth = before / Math.max(curveLength(this.last, positions), Number.MIN_VALUE)
    const { fresh, stale } = GROWTH[this.dimensions]
    if (growth > stale) this.interval = 1
    else if (growth <= fresh) this.interval = Math.min(MAX_INTERVAL, this.interval * 2)
    this.age = 0
    this.pipelines.device.queue.writeBuffer(this.orderBuffer, 0, this.last)
  }

  /** Encodes the passes that summarize the current positions, leaves first. */
  encodeBuild(pass: GPUComputePassEncoder): void {
    this.age++
    pass.setBindGroup(0, this.buildGroup)
    pass.setBindGroup(1, this.levelGroups[0], [0])
    pass.setPipeline(this.pipelines.gather)
    pass.dispatchWorkgroups(Math.ceil((this.fixedBuilt ? this.free : this.n) / GATHER_WORKGROUP))
    const parts = this.fixedBuilt ? this.parts.slice(0, 1) : this.parts
    parts.forEach(({ counts, firstLevel }, at) => {
      counts.forEach((count, depth) => {
        pass.setBindGroup(1, this.levelGroups[at], [(firstLevel + depth) * LEVEL_STRIDE])
        pass.setPipeline(depth === 0 ? this.pipelines.leaves : this.pipelines.parents)
        pass.dispatchWorkgroups(Math.ceil(count / WORKGROUP))
      })
    })
    this.fixedBuilt = true
  }

  /** Encodes the forces on `count` free nodes, from the start set in the parameters, those from fixed nodes first. */
  encodeForces(pass: GPUComputePassEncoder, count: number): void {
    pass.setPipeline(this.pipelines.forces)
    pass.setBindGroup(0, this.forceGroup)
    for (let at = this.levelGroups.length - 1; at >= 0; at--) {
      pass.setBindGroup(1, this.levelGroups[at], [0])
      pass.dispatchWorkgroups(Math.ceil(count / WORKGROUP))
    }
  }
}
