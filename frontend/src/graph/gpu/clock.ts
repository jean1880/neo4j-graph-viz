const BYTES = 16

/** Measures how long the card itself spends on one compute pass at a time. */
export class StepClock {
  readonly writes: GPUComputePassTimestampWrites
  private readonly set: GPUQuerySet
  private readonly resolved: GPUBuffer
  private readonly staging: GPUBuffer

  constructor(device: GPUDevice) {
    this.set = device.createQuerySet({ type: 'timestamp', count: 2 })
    this.writes = { querySet: this.set, beginningOfPassWriteIndex: 0, endOfPassWriteIndex: 1 }
    this.resolved = device.createBuffer({
      size: BYTES,
      usage: GPUBufferUsage.QUERY_RESOLVE | GPUBufferUsage.COPY_SRC,
    })
    this.staging = device.createBuffer({
      size: BYTES,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    })
  }

  /** Encodes the copy of the two times, after the measured pass has ended. */
  encodeCopy(encoder: GPUCommandEncoder): void {
    encoder.resolveQuerySet(this.set, 0, 2, this.resolved, 0)
    encoder.copyBufferToBuffer(this.resolved, 0, this.staging, 0, BYTES)
  }

  /** Waits for the submitted pass and returns its milliseconds, or null when they are unusable. */
  async read(): Promise<number | null> {
    try {
      await this.staging.mapAsync(GPUMapMode.READ)
      const [from, to] = new BigUint64Array(this.staging.getMappedRange())
      this.staging.unmap()
      return from > 0n && to >= from ? Number(to - from) / 1e6 : null
    } catch {
      return null
    }
  }

  /** Frees the clock's queries and buffers. */
  destroy(): void {
    this.set.destroy()
    this.resolved.destroy()
    this.staging.destroy()
  }
}
