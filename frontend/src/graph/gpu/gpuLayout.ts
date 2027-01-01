import shader from './forces.wgsl?raw'
import treeShader from './tree.wgsl?raw'
import { StepClock } from './clock'
import { createTreePipelines, Tree, type TreePipelines } from './tree'

/** Layout inputs: packed xyz positions, one radius per node, and two node indices per link. */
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
}

const WORKGROUP = 256
const PARAMS_BYTES = 48
const STEP_TARGET_MS = 4
const MIN_TREE_NODES = 8192
const FIRST_STEP_PAIRS = 6e7
const MAX_STEP_NODES = 131_072
const SLOW_STEP_MS = 16
const SLOW_BUILD_MS = 100
const SLOW_STEPS_ALLOWED = 10

const VELOCITY_DECAY = 0.6
const COLLIDE_STRENGTH = 0.5

const EXACT_LIMIT = 15_000
const LARGEST_INPUT = 1e12
const LARGEST_RADIUS = 65_504

/** The force settle on the GPU, split into short steps so that other programs keep the card. */
export class GpuLayout {
  private constructor(
    private readonly device: GPUDevice,
    private readonly pipelines: {
      forces: GPUComputePipeline
      integrate: GPUComputePipeline
      bindGroupLayout: GPUBindGroupLayout
    },
    private readonly treePipelines: TreePipelines,
  ) {}

  exactLimit = EXACT_LIMIT
  longestStep = 0
  private n = 0
  private epoch = 0
  private clock: StepClock | null = null
  private stepNodes = MIN_TREE_NODES
  private buildApart = false
  private slowSteps = 0
  private reach = 0
  private latest = new Float32Array(0)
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

  /** Compiles the passes, with one bind group layout for those that share a bind group. */
  private static async compile(device: GPUDevice): Promise<GpuLayout> {
    const module = device.createShaderModule({ code: shader + treeShader })
    const info = await module.getCompilationInfo()
    const error = info.messages.find((m) => m.type === 'error')
    if (error) throw new Error(`gpu layout: line ${error.lineNum}: ${error.message}`)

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
    const pipelineOf = (entryPoint: string) =>
      device.createComputePipelineAsync({ layout, compute: { module, entryPoint } })
    const [forces, integrate, treePipelines] = await Promise.all([
      pipelineOf('forces'),
      pipelineOf('integrate'),
      createTreePipelines(device, module),
    ])
    const self = new GpuLayout(device, { forces, integrate, bindGroupLayout }, treePipelines)
    device.onuncapturederror = (e) => {
      self.failure ??= (e as GPUUncapturedErrorEvent).error.message
    }
    device.lost.then(() => {
      self.lost = true
    })
    return self
  }

  get available(): boolean {
    return !this.lost
  }

  /** The last positions that came back usable, or the loaded ones; empty when nothing is loaded. */
  get lastGood(): Float32Array {
    return this.latest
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

  /** Creates the buffers and bind groups of one graph. */
  private upload(input: GpuLayoutInput): void {
    const { device } = this
    const n = input.positions.length / 3
    this.n = n
    this.config = input
    this.longestStep = 0
    this.buildApart = false
    this.slowSteps = 0
    this.reach = furthest(input)
    if (n === 0) return
    if (Math.ceil(n / WORKGROUP) > device.limits.maxComputeWorkgroupsPerDimension) {
      throw new Error(`gpu layout: ${n} nodes are more than one pass can cover`)
    }
    if (device.features.has('timestamp-query')) this.clock = new StepClock(device)
    this.stepNodes = wholeGroups(FIRST_STEP_PAIRS / n, WORKGROUP)
    this.latest = input.positions.slice()

    const packed = new Float32Array(n * 4)
    for (let i = 0; i < n; i++) {
      packed[i * 4] = input.positions[i * 3]
      packed[i * 4 + 1] = input.positions[i * 3 + 1]
      if (input.dimensions === 2) this.latest[i * 3 + 2] = 0
      packed[i * 4 + 2] = this.latest[i * 3 + 2]
    }

    const { offsets, targets, bias } = buildCsr(input.links, n)

    const storage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST
    this.pos = this.make(packed, storage | GPUBufferUsage.COPY_SRC)
    this.vel = this.reserve(n * 16, storage)
    const radii = this.make(input.radii, storage)
    const off = this.make(offsets, storage)
    const tgt = this.make(targets, storage)
    const bs = this.make(bias, storage)
    this.params = this.reserve(PARAMS_BYTES, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST)
    this.staging = this.reserve(n * 16, GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ)

    this.bindGroup = device.createBindGroup({
      layout: this.pipelines.bindGroupLayout,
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
      this.stepNodes = MIN_TREE_NODES
      const graph = {
        pos: this.pos,
        vel: this.vel,
        radii,
        offsets: off,
        targets: tgt,
        params: this.params,
      }
      const reserve = this.reserve.bind(this)
      this.tree = new Tree(this.treePipelines, n, input.dimensions, graph, reserve)
    }
  }

  /** Runs one tick per alpha and returns the positions, or null when another load replaced it. */
  async run(alphas: number[]): Promise<Float32Array | null> {
    if (!this.config) throw new Error('gpu layout: run before load')
    if (this.n === 0) return new Float32Array(0)
    const epoch = this.epoch
    await this.uploaded
    if (epoch !== this.epoch) return null
    this.checkHealth()
    for (let i = 0; i < alphas.length; i++) {
      if (this.tree?.stale) {
        if (i > 0 && !(await this.readBack(epoch))) return null
        this.tree.reorder(this.latest)
      }
      if (!(await this.tick(alphas[i], epoch))) return null
    }
    return (await this.readBack(epoch)) ? this.latest.slice() : null
  }

  /** Throws when the device is gone or has refused any of the work. */
  private checkHealth(): void {
    if (this.lost) throw new Error('gpu layout: device lost')
    if (this.failure !== null) throw new Error(`gpu layout: ${this.failure}`)
  }

  /** Runs one tick in short steps and reports whether the load is still current. */
  private async tick(alpha: number, epoch: number): Promise<boolean> {
    if (this.buildApart && !(await this.step(alpha, 0, 0, epoch))) return false
    for (let start = 0; start < this.n; ) {
      const count = Math.min(this.stepNodes, this.n - start)
      if (!(await this.step(alpha, start, count, epoch))) return false
      start += count
    }
    return true
  }

  /** Runs one step, or only the tree build for no nodes, sizes the next and reports whether the load is still current. */
  private async step(alpha: number, start: number, count: number, epoch: number): Promise<boolean> {
    const from = performance.now()
    this.submitStep(alpha, start, count)
    const onCard = this.clock ? await this.clock.read() : null
    if (onCard === null) await this.device.queue.onSubmittedWorkDone()
    if (epoch !== this.epoch) return false
    this.checkHealth()
    const took = onCard ?? performance.now() - from
    this.longestStep = Math.max(this.longestStep, took)
    this.checkPace(count, took)
    if (count > 0 && (start === 0 || count === this.stepNodes)) this.resize(count, took)
    if (this.tree && start === 0 && took > SLOW_STEP_MS) this.buildApart = true
    return true
  }

  /** Sizes the next step to take the target time, keeping tree steps large unless those are slow. */
  private resize(count: number, took: number): void {
    const scale = Math.min(1.5, Math.max(0.1, STEP_TARGET_MS / Math.max(took, 0.1)))
    const large = this.tree !== null && (took * MIN_TREE_NODES) / count <= SLOW_STEP_MS
    this.stepNodes = wholeGroups(count * scale, large ? MIN_TREE_NODES : WORKGROUP)
  }

  /** Throws when steps that cannot be made shorter have been slow too often. */
  private checkPace(count: number, took: number): void {
    const shortest = count === 0 || this.stepNodes === WORKGROUP
    if (!shortest || took <= (count === 0 ? SLOW_BUILD_MS : SLOW_STEP_MS)) return
    if (++this.slowSteps >= SLOW_STEPS_ALLOWED) {
      throw new Error(`gpu layout: the card is too slow, ${took.toFixed(0)} ms for its shortest step`)
    }
  }

  /** Submits the forces on (tree) or from (exact) one range of nodes, with the tree before the first and the move after the last. */
  private submitStep(alpha: number, start: number, count: number): void {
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
      ],
      4,
    )
    device.queue.writeBuffer(params, 0, words)

    const encoder = device.createCommandEncoder()
    const pass = encoder.beginComputePass({ timestampWrites: clock?.writes })
    if (tree) {
      if (count === 0 || (start === 0 && !this.buildApart)) tree.encodeBuild(pass)
      if (count > 0) tree.encodeForces(pass, count)
    } else {
      pass.setBindGroup(0, bindGroup)
      pass.setPipeline(this.pipelines.forces)
      pass.dispatchWorkgroups(Math.ceil(this.n / WORKGROUP))
    }
    if (start + count >= this.n) {
      pass.setBindGroup(0, bindGroup)
      pass.setPipeline(this.pipelines.integrate)
      pass.dispatchWorkgroups(Math.ceil(this.n / WORKGROUP))
    }
    pass.end()
    clock?.encodeCopy(encoder)
    device.queue.submit([encoder.finish()])
  }

  /** Copies the positions from the GPU into `latest` and reports whether the load is still current, or throws when they are unusable. */
  private async readBack(epoch: number): Promise<boolean> {
    const { device, pos, staging, n, latest } = this
    if (!pos || !staging) return false
    const copy = device.createCommandEncoder()
    copy.copyBufferToBuffer(pos, 0, staging, 0, n * 16)
    device.queue.submit([copy.finish()])
    try {
      await staging.mapAsync(GPUMapMode.READ)
    } catch (err) {
      if (epoch !== this.epoch) return false
      throw err
    }
    if (epoch !== this.epoch) return false
    this.checkHealth()
    const packed = new Float32Array(staging.getMappedRange())
    if (!allWithin(packed, this.reach)) throw new Error('gpu layout: the positions have diverged')
    for (let i = 0; i < n; i++) {
      latest[i * 3] = packed[i * 4]
      latest[i * 3 + 1] = packed[i * 4 + 1]
      latest[i * 3 + 2] = packed[i * 4 + 2]
    }
    staging.unmap()
    return true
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
    this.n = 0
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
