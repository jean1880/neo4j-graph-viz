import shader from './forces.wgsl?raw'
import treeShader from './tree.wgsl?raw'
import { StepClock } from './clock'
import { freeFirst } from './renumber'
import { createTreePipelines, Tree, type TreePipelines } from './tree'

/** Layout inputs: packed xyz positions, one radius per node, two node indices per link, and a mark for each node that must not move, if any. */
export interface GpuLayoutInput {
  positions: Float32Array
  radii: Float32Array
  links: Int32Array
  dimensions: 2 | 3
  dist: number
  charge: number
  linkDist: number
  linkStrength: number
  centre: number
  distanceMax: number
  fixed?: Uint8Array
}

const WORKGROUP = 256
const PARAMS_BYTES = 64
const STEP_TARGET_MS = 4
const MIN_TREE_NODES = 8192
const FIRST_TREE_NODES = 2048
const FIRST_STEP_PAIRS = 6e7
const MAX_STEP_NODES = 131_072
const SLOW_STEP_MS = 16
const SLOW_BUILD_MS = 100
const SLOW_SLICES_ALLOWED = 10
const SLOW_BUILDS_ALLOWED = 2

const VELOCITY_DECAY = 0.6
const COLLIDE_STRENGTH = 0.5
const SAFE_STIFFNESS = 1
const NO_LIMIT = 1e30

const EXACT_LIMIT = 15_000
const LARGEST_INPUT = 1e12
const LARGEST_RADIUS = 65_504

/** The passes for one kind of graph: with fixed nodes, or without. */
interface Pipelines {
  forces: GPUComputePipeline
  integrate: GPUComputePipeline
  bindGroupLayout: GPUBindGroupLayout
  tree: TreePipelines
}

/** Compiles the passes for graphs with or without fixed nodes, with one bind group layout for those that share a bind group. */
async function createPipelines(
  device: GPUDevice,
  module: GPUShaderModule,
  someFixed: boolean,
): Promise<Pipelines> {
  const visibility = GPUShaderStage.COMPUTE
  const bindGroupLayout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility, buffer: { type: 'storage' } },
      { binding: 1, visibility, buffer: { type: 'storage' } },
      { binding: 2, visibility, buffer: { type: 'read-only-storage' } },
      { binding: 3, visibility, buffer: { type: 'read-only-storage' } },
      { binding: 4, visibility, buffer: { type: 'read-only-storage' } },
      { binding: 5, visibility, buffer: { type: 'read-only-storage' } },
      { binding: 6, visibility, buffer: { type: 'uniform' } },
    ],
  })
  const layout = device.createPipelineLayout({ bindGroupLayouts: [bindGroupLayout] })
  const constants: Record<string, number> = someFixed ? { SOME_FIXED: 1 } : {}
  const pipelineOf = (entryPoint: string) =>
    device.createComputePipelineAsync({ layout, compute: { module, entryPoint, constants } })
  const [forces, integrate, tree] = await Promise.all([
    pipelineOf('forces'),
    pipelineOf('integrate'),
    createTreePipelines(device, module, constants),
  ])
  return { forces, integrate, bindGroupLayout, tree }
}

/** The force settle on the GPU, split into short steps so that other programs keep the card. */
export class GpuLayout {
  private constructor(
    private readonly device: GPUDevice,
    private readonly module: GPUShaderModule,
    private readonly allFree: Pipelines,
  ) {
    this.pipelines = allFree
  }

  private pipelines: Pipelines
  private someFixed: Pipelines | null = null
  exactLimit = EXACT_LIMIT
  longestStep = 0
  private n = 0
  private free = 0
  private whole: { positions: Float32Array; ids: Uint32Array } | null = null
  private maxSpeed = 0
  private epoch = 0
  private clock: StepClock | null = null
  private stepNodes = FIRST_TREE_NODES
  private untimed = true
  private buildApart = false
  private slowSlices = 0
  private slowBuilds = 0
  private reach = 0
  private maxStiffness = NO_LIMIT
  private latest = new Float32Array(0)
  private latestAlpha: number | null = null
  private config: GpuLayoutInput | null = null
  private tree: Tree | null = null
  private bindGroup: GPUBindGroup | null = null
  private pos: GPUBuffer | null = null
  private vel: GPUBuffer | null = null
  private params: GPUBuffer | null = null
  private staging: GPUBuffer | null = null
  private owned: GPUBuffer[] = []
  private uploaded: Promise<void> = Promise.resolve()
  private failure: string | null = null
  private lost = false

  /** Acquires a device and compiles the passes, or returns null when the CPU has to do the work. */
  static async create(): Promise<GpuLayout | null> {
    let device: GPUDevice | null = null
    try {
      const gpu = (globalThis.navigator as Navigator | undefined)?.gpu
      const adapter = await gpu?.requestAdapter({ powerPreference: 'high-performance' })
      if (!adapter) return null
      const { maxBufferSize, maxStorageBufferBindingSize } = adapter.limits
      device = await adapter.requestDevice({
        requiredFeatures: adapter.features.has('timestamp-query') ? ['timestamp-query'] : [],
        requiredLimits: { maxBufferSize, maxStorageBufferBindingSize },
      })
      return await GpuLayout.compile(device)
    } catch (err) {
      console.warn('[gpu] could not start, falling back to CPU', err)
      device?.destroy()
      return null
    }
  }

  /** Compiles the passes for graphs without fixed nodes. */
  private static async compile(device: GPUDevice): Promise<GpuLayout> {
    const module = device.createShaderModule({ code: shader + treeShader })
    const info = await module.getCompilationInfo()
    const error = info.messages.find((m) => m.type === 'error')
    if (error) throw new Error(`gpu layout: line ${error.lineNum}: ${error.message}`)

    const self = new GpuLayout(device, module, await createPipelines(device, module, false))
    device.onuncapturederror = (e) => {
      self.failure ??= (e as GPUUncapturedErrorEvent).error.message
    }
    device.lost.then(() => {
      self.lost = true
    })
    return self
  }

  /** Compiles the passes for graphs with fixed nodes, which have to be there before such a graph is loaded. */
  async allowFixed(): Promise<void> {
    this.someFixed ??= await createPipelines(this.device, this.module, true)
  }

  get available(): boolean {
    return !this.lost
  }

  /** The last usable positions with the alpha of their last tick, which is null for the loaded ones; empty when nothing is loaded. */
  get lastGood(): { positions: Float32Array; alpha: number | null } {
    return { positions: this.whole ? this.result() : this.latest, alpha: this.latestAlpha }
  }

  /** Returns a copy of the last usable positions of all nodes, in the order they were given. */
  private result(): Float32Array {
    const { whole, latest, free } = this
    if (!whole) return latest.slice()
    const positions = whole.positions.slice()
    for (let k = 0; k < free; k++) {
      for (let axis = 0; axis < 3; axis++) positions[whole.ids[k] * 3 + axis] = latest[k * 3 + axis]
    }
    return positions
  }

  /** Replaces the loaded graph and resets velocities, or throws when the GPU cannot lay it out. */
  load(input: GpuLayoutInput): void {
    this.release()
    this.failure = null
    this.checkHealth()
    checkInput(input)
    const { device } = this
    device.pushErrorScope('validation')
    device.pushErrorScope('out-of-memory')
    try {
      this.upload(input)
    } catch (err) {
      this.release()
      throw err
    } finally {
      const epoch = this.epoch
      const scopes = [device.popErrorScope(), device.popErrorScope()]
      this.uploaded = Promise.all(scopes).then(
        (errors) => {
          const error = errors.find((found) => found !== null)
          if (error && epoch === this.epoch) this.failure = error.message
        },
        () => {},
      )
    }
  }

  /** Creates the buffers and bind groups of one graph, with its free nodes before the fixed ones. */
  private upload(given: GpuLayoutInput): void {
    const { device } = this
    const n = given.positions.length / 3
    const pipelines = given.fixed ? this.someFixed : this.allFree
    if (!pipelines) throw new Error('gpu layout: fixed nodes before allowFixed')
    this.pipelines = pipelines
    const sorted = given.fixed ? freeFirst(given.positions, given.radii, given.links, given.fixed) : null
    const input = sorted ? { ...given, ...sorted } : given
    const free = sorted?.free ?? n
    this.n = n
    this.free = free
    this.whole = sorted && { positions: given.positions.slice(), ids: sorted.ids }
    this.maxSpeed = sorted ? input.linkDist : 0
    this.config = input
    this.longestStep = 0
    this.untimed = true
    this.buildApart = false
    this.slowSlices = 0
    this.slowBuilds = 0
    this.maxStiffness = NO_LIMIT
    this.reach = furthest(input)
    if (free === 0) return
    if (Math.ceil(n / WORKGROUP) > device.limits.maxComputeWorkgroupsPerDimension) {
      throw new Error(`gpu layout: ${n} nodes are more than one pass can cover`)
    }
    if (device.features.has('timestamp-query')) this.clock = new StepClock(device)
    this.stepNodes = wholeGroups(FIRST_STEP_PAIRS / free, WORKGROUP)
    const positions = input.positions.slice()
    if (input.dimensions === 2) for (let i = 0; i < n; i++) positions[i * 3 + 2] = 0
    this.latest = sorted ? positions.slice(0, free * 3) : positions

    const { offsets, targets, bias } = buildCsr(input.links, n)

    const storage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    this.pos = this.reserve((n + 1) * 16, storage | GPUBufferUsage.COPY_SRC)
    device.queue.writeBuffer(this.pos, 0, pack(positions))
    this.vel = this.reserve(free * 16, storage)
    const radii = this.make(input.radii, storage)
    const off = this.make(offsets, storage)
    const tgt = this.make(targets, storage)
    const bs = this.make(bias, storage)
    this.params = this.reserve(PARAMS_BYTES, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST)
    this.staging = this.reserve((free + 1) * 16,GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ)

    this.bindGroup = device.createBindGroup({
      layout: pipelines.bindGroupLayout,
      entries: [
        { binding: 0, resource: { buffer: this.pos } },
        { binding: 1, resource: { buffer: this.vel } },
        { binding: 2, resource: { buffer: radii } },
        { binding: 3, resource: { buffer: off } },
        { binding: 4, resource: { buffer: tgt } },
        { binding: 5, resource: { buffer: bs } },
        { binding: 6, resource: { buffer: this.params } },
      ],
    })

    if (n > this.exactLimit) {
      this.stepNodes = FIRST_TREE_NODES
      const graph = {
        pos: this.pos,
        vel: this.vel,
        radii,
        offsets: off,
        targets: tgt,
        params: this.params,
      }
      const reserve = this.reserve.bind(this)
      const fixed = positions.subarray(free * 3)
      this.tree = new Tree(pipelines.tree, n, free, input.dimensions, fixed, graph, reserve)
    }
  }

  /** Runs one tick per alpha and returns the positions, or null when another load replaced it. */
  async run(alphas: number[]): Promise<Float32Array | null> {
    if (!this.config) throw new Error('gpu layout: run before load')
    if (this.free === 0) return this.result()
    const epoch = this.epoch
    await this.uploaded
    if (epoch !== this.epoch) return null
    this.checkHealth()
    let done = 0
    let saved = 0
    while (saved < alphas.length) {
      if (done > saved && (done === alphas.length || this.tree?.stale)) {
        const usable = await this.readBack(alphas[done - 1], epoch)
        if (usable === null) return null
        if (usable) saved = done
        else this.retreat()
        done = saved
        continue
      }
      if (this.tree?.stale) this.tree.reorder(this.latest)
      if (!(await this.tick(alphas[done], epoch))) return null
      done++
    }
    return this.result()
  }

  /** Puts the last usable positions back on the card, at rest and with limited links, or throws when they were limited already. */
  private retreat(): void {
    const { device, pos, vel, latest, free } = this
    if (!pos || !vel || this.maxStiffness === SAFE_STIFFNESS) {
      throw new Error('gpu layout: the positions have diverged')
    }
    this.maxStiffness = SAFE_STIFFNESS
    device.queue.writeBuffer(pos, 0, pack(latest))
    device.queue.writeBuffer(pos, this.n * 16, new Float32Array(4))
    device.queue.writeBuffer(vel, 0, new Float32Array(free * 4))
  }

  /** Throws when the device is gone or has refused any of the work. */
  private checkHealth(): void {
    if (this.lost) throw new Error('gpu layout: device lost')
    if (this.failure !== null) throw new Error(`gpu layout: ${this.failure}`)
  }

  /** The number of nodes that the steps of one tick have to cover. */
  private get span(): number {
    return this.tree ? this.free : this.n
  }

  /** Runs one tick in short steps and reports whether the load is still current. */
  private async tick(alpha: number, epoch: number): Promise<boolean> {
    let build = this.tree !== null
    if (build && (this.untimed || this.buildApart)) {
      if (!(await this.step(alpha, 0, 0, true, epoch))) return false
      build = false
    }
    for (let start = 0; start < this.span; ) {
      const count = Math.min(this.stepNodes, this.span - start)
      if (!(await this.step(alpha, start, count, build, epoch))) return false
      build = false
      start += count
    }
    return true
  }

  /** Runs one step, sizes the next and reports whether the load is still current. */
  private async step(
    alpha: number,
    start: number,
    count: number,
    build: boolean,
    epoch: number,
  ): Promise<boolean> {
    const from = performance.now()
    this.submitStep(alpha, start, count, build)
    const onCard = this.clock ? await this.clock.read() : null
    if (onCard === null) await this.device.queue.onSubmittedWorkDone()
    if (epoch !== this.epoch) return false
    this.checkHealth()
    const took = onCard ?? performance.now() - from
    this.longestStep = Math.max(this.longestStep, took)
    this.untimed = false
    if (onCard !== null) this.checkPace(count, build, onCard)
    if (count > 0 && (start === 0 || count === this.stepNodes)) this.resize(count, took)
    if (build && took > SLOW_STEP_MS) this.buildApart = true
    return true
  }

  /** Sizes the next step to take the target time, keeping tree steps large unless those are slow. */
  private resize(count: number, took: number): void {
    const scale = Math.min(1.5, Math.max(0.1, STEP_TARGET_MS / Math.max(took, 0.1)))
    const large = this.tree !== null && (took * MIN_TREE_NODES) / count <= SLOW_STEP_MS
    this.stepNodes = wholeGroups(count * scale, large ? MIN_TREE_NODES : WORKGROUP)
  }

  /** Throws when the card needed too long for several tree builds, or several steps of the smallest size, in a row. */
  private checkPace(count: number, build: boolean, took: number): void {
    if (build) this.slowBuilds = took > SLOW_BUILD_MS ? this.slowBuilds + 1 : 0
    if (count > 0) {
      const slow = this.stepNodes === WORKGROUP && took > SLOW_STEP_MS
      this.slowSlices = slow ? this.slowSlices + 1 : 0
    }
    if (this.slowBuilds >= SLOW_BUILDS_ALLOWED || this.slowSlices >= SLOW_SLICES_ALLOWED) {
      throw new Error(`gpu layout: the card is too slow, ${took.toFixed(0)} ms for its shortest step`)
    }
  }

  /** Submits the tree build if asked, the forces on (tree) or from (exact) one range of nodes, and the move after the last. */
  private submitStep(alpha: number, start: number, count: number, build: boolean): void {
    const { device, config, params, bindGroup, tree, clock } = this
    if (!config || !params || !bindGroup) throw new Error('gpu layout: run before load')
    const words = new ArrayBuffer(PARAMS_BYTES)
    new Uint32Array(words).set([this.n, config.dimensions, start, start + count])
    new Float32Array(words).set(
      [
        alpha,
        config.charge,
        config.linkDist,
        config.linkStrength,
        config.centre,
        config.distanceMax,
        VELOCITY_DECAY,
        COLLIDE_STRENGTH,
        this.maxStiffness,
        this.maxSpeed,
      ],
      4,
    )
    new Uint32Array(words)[14] = this.free
    device.queue.writeBuffer(params, 0, words)

    const encoder = device.createCommandEncoder()
    const pass = encoder.beginComputePass({ timestampWrites: clock?.writes })
    if (tree) {
      if (build) tree.encodeBuild(pass)
      if (count > 0) tree.encodeForces(pass, count)
    } else {
      pass.setBindGroup(0, bindGroup)
      pass.setPipeline(this.pipelines.forces)
      pass.dispatchWorkgroups(Math.ceil(this.free / WORKGROUP))
    }
    if (start + count >= this.span) {
      pass.setBindGroup(0, bindGroup)
      pass.setPipeline(this.pipelines.integrate)
      pass.dispatchWorkgroups(Math.ceil(this.free / WORKGROUP))
    }
    pass.end()
    clock?.encodeCopy(encoder)
    device.queue.submit([encoder.finish()])
  }

  /** Saves the positions on the GPU with their alpha and reports whether they were usable, or null for a replaced load; throws when the card left its bounds. */
  private async readBack(alpha: number, epoch: number): Promise<boolean | null> {
    const { device, pos, staging, free, latest } = this
    if (!pos || !staging) return null
    const copy = device.createCommandEncoder()
    copy.copyBufferToBuffer(pos, 0, staging, 0, free * 16)
    copy.copyBufferToBuffer(pos, this.n * 16, staging, free * 16, 16)
    device.queue.submit([copy.finish()])
    try {
      await staging.mapAsync(GPUMapMode.READ)
    } catch (err) {
      if (epoch !== this.epoch) return null
      throw err
    }
    if (epoch !== this.epoch) return null
    this.checkHealth()
    const packed = new Float32Array(staging.getMappedRange())
    const [broken, useless] = packed.subarray(free * 4)
    if (broken !== 0) throw new Error('gpu layout: the card read a value that is out of bounds')
    const usable = useless === 0 && allWithin(packed, this.reach)
    if (usable) {
      this.latestAlpha = alpha
      for (let i = 0; i < free; i++) {
        latest[i * 3] = packed[i * 4]
        latest[i * 3 + 1] = packed[i * 4 + 1]
        latest[i * 3 + 2] = packed[i * 4 + 2]
      }
    }
    staging.unmap()
    return usable
  }

  /** Frees everything held for the loaded graph, but not the device and the pipelines. */
  release(): void {
    this.epoch++
    this.clock?.destroy()
    this.clock = null
    for (const b of this.owned) b.destroy()
    this.owned = []
    this.tree = null
    this.bindGroup = null
    this.pos = null
    this.vel = null
    this.params = null
    this.staging = null
    this.config = null
    this.latest = new Float32Array(0)
    this.latestAlpha = null
    this.whole = null
    this.n = 0
    this.free = 0
  }

  destroy(): void {
    this.release()
    this.device.destroy()
  }

  /** Creates a buffer that holds the given data and is freed with the graph. */
  private make(data: Float32Array | Uint32Array, usage: GPUBufferUsageFlags): GPUBuffer {
    const buffer = this.reserve(data.byteLength, usage)
    this.device.queue.writeBuffer(buffer, 0, data as unknown as ArrayBufferView<ArrayBuffer>)
    return buffer
  }

  /** Creates an empty buffer that is freed with the graph, or throws when it exceeds the device's limits. */
  private reserve(size: number, usage: GPUBufferUsageFlags): GPUBuffer {
    const { maxBufferSize, maxStorageBufferBindingSize } = this.device.limits
    const bound = usage & GPUBufferUsage.STORAGE ? maxStorageBufferBindingSize : maxBufferSize
    if (size > Math.min(bound, maxBufferSize)) {
      throw new Error(`gpu layout: a buffer of ${size} bytes is more than the device allows`)
    }
    const buffer = this.device.createBuffer({ size, usage })
    this.owned.push(buffer)
    return buffer
  }
}

/** Throws unless every number is finite and small enough for its square to be summed, and every radius for a half. */
function checkInput(input: GpuLayoutInput): void {
  const { charge, linkDist, linkStrength, centre, distanceMax } = input
  const usable = (value: number) => Math.abs(value) <= LARGEST_INPUT
  const fits = (radius: number) => radius >= 0 && radius <= LARGEST_RADIUS
  const settings = [charge, linkDist, linkStrength, centre, distanceMax]
  if (!settings.every(usable) || !input.positions.every(usable) || !input.radii.every(fits)) {
    throw new Error('gpu layout: the input has a number that is missing or too large')
  }
}

/** Returns a distance from the origin that no node of a sound settle gets to. */
function furthest({ positions, radii, distanceMax, linkDist, charge }: GpuLayoutInput): number {
  const start = positions.reduce((most, at) => Math.max(most, Math.abs(at)), 0)
  const widest = radii.reduce((most, radius) => Math.max(most, radius), 0)
  const row = radii.length * (distanceMax + linkDist + 2 * widest)
  return 10 * start + row + 1e4 * Math.abs(charge)
}

/** Returns packed xyz positions with a fourth, empty number after each. */
function pack(positions: Float32Array): Float32Array<ArrayBuffer> {
  const n = positions.length / 3
  const packed = new Float32Array(n * 4)
  for (let i = 0; i < n; i++) {
    packed[i * 4] = positions[i * 3]
    packed[i * 4 + 1] = positions[i * 3 + 1]
    packed[i * 4 + 2] = positions[i * 3 + 2]
  }
  return packed
}

/** Returns whether every number is finite and no further from zero than the limit. */
function allWithin(values: Float32Array, limit: number): boolean {
  for (let i = 0; i < values.length; i++) if (!(Math.abs(values[i]) <= limit)) return false
  return true
}

/** Rounds a node count to whole workgroups, within the given minimum and the largest step. */
function wholeGroups(nodes: number, least: number): number {
  const rounded = Math.round(nodes / WORKGROUP) * WORKGROUP
  return Math.min(MAX_STEP_NODES, Math.max(least, rounded))
}

/** Lists each node's links in one run, with the share of every correction that moves that node. */
function buildCsr(links: Int32Array, n: number) {
  const m = links.length / 2
  const degree = new Uint32Array(n)
  for (let e = 0; e < m; e++) {
    degree[links[e * 2]]++
    degree[links[e * 2 + 1]]++
  }

  const offsets = new Uint32Array(n + 1)
  for (let i = 0; i < n; i++) offsets[i + 1] = offsets[i] + degree[i]

  const total = offsets[n]
  const targets = new Uint32Array(Math.max(1, total))
  const bias = new Float32Array(Math.max(1, total))
  const cursor = offsets.slice(0, n)

  for (let e = 0; e < m; e++) {
    const s = links[e * 2]
    const t = links[e * 2 + 1]
    const ds = degree[s]
    const dt = degree[t]
    const sum = ds + dt || 1
    targets[cursor[s]] = t
    bias[cursor[s]] = dt / sum
    cursor[s]++
    targets[cursor[t]] = s
    bias[cursor[t]] = ds / sum
    cursor[t]++
  }

  return { offsets, targets, bias }
}
