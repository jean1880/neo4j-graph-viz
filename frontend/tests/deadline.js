const PATIENCE_MS = 120_000

/** Waits for a promise, or fails with what was waited for once that takes too long. */
export async function soon(what, promise, ms = PATIENCE_MS) {
  let timer
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`waited too long for ${what}`)), ms)
  })
  try {
    return await Promise.race([promise, late])
  } finally {
    clearTimeout(timer)
  }
}
