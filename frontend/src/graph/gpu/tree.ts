import { SpatialOrder } from './order'

const WORKGROUP = 64
const GATHER_WORKGROUP = 256
const LEAF = 8
const MAX_LEVELS = 16
const LEVEL_STRIDE = 256
const MAX_INTERVAL = 4
const STALE_GROWTH = 2

/** The buffers of the loaded graph that the tree passes read and write. */
export interface GraphBuffers {
  pos: GPUBuffer
  vel: GPUBuffer
  radii: GPUBuffer
  offsets: GPUBuffer
  targets: GPUBuffer
  bias: GPUBuffer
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

/** Compiles the tree passes. */
export async function createTreePipelines(
  device: GPUDevice,
  module: GPUShaderModule,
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
    [5, 'read-only-storage'],
    [6, 'uniform'],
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
      compute: { module, entryPoint },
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
    length += Math.sqrt(dx * dx + dy * dy)
  }
  return length
}

/** The tree over one loaded graph. */
export class Tree {
  private last: Uint32Array<ArrayBuffer> | null = null
  private interval = 1
  private age = 1
  private readonly order: SpatialOrder
  private readonly orderBuffer: GPUBuffer
  private readonly counts: number[]
  private readonly owned: GPUBuffer[] = []
  private readonly buildGroup: GPUBindGroup
  private readonly forceGroup: GPUBindGroup
  private readonly levelGroup: GPUBindGroup

  constructor(
    private readonly pipelines: TreePipelines,
    private readonly n: number,
    graph: GraphBuffers,
  ) {
    const { device } = pipelines
    const counts = [Math.ceil(n / LEAF)]
    while (counts[counts.length - 1] > 1) counts.push(Math.ceil(counts[counts.length - 1] / 4))
    this.counts = counts
    this.order = new SpatialOrder(n)

    const table = new Uint32Array(4 + MAX_LEVELS * 4)
    const steps = new Uint32Array((counts.length * LEVEL_STRIDE) / 4)
    table[0] = counts.length - 1
    let first = 0
    let childFirst = 0
    counts.forEach((count, depth) => {
      const row = [first, count, childFirst, depth > 0 ? counts[depth - 1] : 0]
      table.set(row, 4 + depth * 4)
      steps.set(row, (depth * LEVEL_STRIDE) / 4)
      childFirst = first
      first += count
    })

    const storage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    const uniform = GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST
    this.orderBuffer = this.reserve(n * 4, storage)
    const sorted = this.reserve(n * 16, storage)
    const cells = this.reserve(first * 16, storage)
    const mass = this.reserve(first * 16, storage)
    const boxes = this.reserve(first * 16, storage)
    const level = this.reserve(steps.byteLength, uniform)
    const levels = this.reserve(table.byteLength, uniform)
    device.queue.writeBuffer(level, 0, steps)
    device.queue.writeBuffer(levels, 0, table)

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
      [5, graph.bias],
      [6, graph.params],
      [8, sorted],
      [9, cells],
      [10, mass],
    ])
    this.levelGroup = device.createBindGroup({
      layout: pipelines.levelLayout,
      entries: [
        { binding: 0, resource: { buffer: level, size: 16 } },
        { binding: 1, resource: { buffer: levels } },
      ],
    })
  }

  /** Whether the nodes need sorting before the next tick. */
  get stale(): boolean {
    return this.age >= this.interval
  }

  /** Sorts the nodes again from packed xyz positions, and sooner next time if they had moved far. */
  reorder(positions: Float32Array): void {
    const before = this.last ? curveLength(this.last, positions) : Infinity
    this.last = this.order.sort(positions)
    const grown = before > curveLength(this.last, positions) * STALE_GROWTH
    this.interval = grown ? 1 : Math.min(MAX_INTERVAL, this.interval * 2)
    this.age = 0
    this.pipelines.device.queue.writeBuffer(this.orderBuffer, 0, this.last)
  }

  /** Encodes the passes that summarize the current positions, leaves first. */
  encodeBuild(pass: GPUComputePassEncoder): void {
    this.age++
    pass.setBindGroup(0, this.buildGroup)
    pass.setBindGroup(1, this.levelGroup, [0])
    pass.setPipeline(this.pipelines.gather)
    pass.dispatchWorkgroups(Math.ceil(this.n / GATHER_WORKGROUP))
    this.counts.forEach((count, depth) => {
      pass.setBindGroup(1, this.levelGroup, [depth * LEVEL_STRIDE])
      pass.setPipeline(depth === 0 ? this.pipelines.leaves : this.pipelines.parents)
      pass.dispatchWorkgroups(Math.ceil(count / WORKGROUP))
    })
  }

  /** Encodes the forces on `count` nodes, from the start set in the parameters. */
  encodeForces(pass: GPUComputePassEncoder, count: number): void {
    pass.setPipeline(this.pipelines.forces)
    pass.setBindGroup(0, this.forceGroup)
    pass.setBindGroup(1, this.levelGroup, [0])
    pass.dispatchWorkgroups(Math.ceil(count / WORKGROUP))
  }

  /** Frees the tree's buffers. */
  destroy(): void {
    for (const buffer of this.owned) buffer.destroy()
  }

  /** Creates an empty buffer that is freed with the tree. */
  private reserve(size: number, usage: GPUBufferUsageFlags): GPUBuffer {
    const buffer = this.pipelines.device.createBuffer({ size, usage })
    this.owned.push(buffer)
    return buffer
  }
}
