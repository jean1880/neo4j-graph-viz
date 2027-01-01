const live = new Set()
let made = 0

const { createBuffer } = GPUDevice.prototype
/** Creates a buffer and counts it until it is destroyed. */
GPUDevice.prototype.createBuffer = function (options) {
  const buffer = createBuffer.call(this, options)
  made++
  live.add(buffer)
  return buffer
}

const { destroy } = GPUBuffer.prototype
/** Destroys a buffer and stops counting it. */
GPUBuffer.prototype.destroy = function () {
  live.delete(this)
  destroy.call(this)
}

let goodResults = Infinity
const { getMappedRange } = GPUBuffer.prototype
/** Returns what the card wrote, or for positions only useless numbers once the good results are used up. */
GPUBuffer.prototype.getMappedRange = function () {
  const range = getMappedRange.call(this)
  if (this.size === 16 || goodResults-- > 0) return range
  return new Float32Array(this.size / 4).fill(NaN).buffer
}

self.addEventListener('message', (event) => {
  const { type } = event.data
  if (type !== 'count' && type !== 'spoil') return
  event.stopImmediatePropagation()
  if (type === 'spoil') goodResults = event.data.goodResults
  else self.postMessage({ type: 'count', made, live: live.size })
})

await import('/src/graph/layout.worker.ts')
self.postMessage({ type: 'ready' })
