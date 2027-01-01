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

self.addEventListener('message', (event) => {
  if (event.data.type !== 'count') return
  event.stopImmediatePropagation()
  self.postMessage({ type: 'count', made, live: live.size })
})

await import('/src/graph/layout.worker.ts')
self.postMessage({ type: 'ready' })
