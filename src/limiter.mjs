// A small abort-aware counting semaphore shared by every sample in one job.
// Waiting tasks can be cancelled before they ever start a Codex process.
export function createLimiter(limit) {
  if (!Number.isInteger(limit) || limit < 1) throw new RangeError('无效的并发上限')
  let active = 0
  const queue = []
  function pump() {
    while (active < limit && queue.length) {
      const waiter = queue.shift()
      waiter.cleanup()
      if (waiter.signal?.aborted) {
        waiter.resolve(false)
        continue
      }
      active++
      waiter.resolve(true)
    }
  }
  function acquire(signal) {
    if (signal?.aborted) return Promise.resolve(false)
    if (active < limit) {
      active++
      return Promise.resolve(true)
    }
    return new Promise((resolve) => {
      const waiter = { resolve, signal, cleanup: () => {} }
      if (signal) {
        const onAbort = () => {
          const index = queue.indexOf(waiter)
          if (index < 0) return
          queue.splice(index, 1)
          waiter.cleanup()
          resolve(false)
          pump()
        }
        signal.addEventListener('abort', onAbort, { once: true })
        waiter.cleanup = () => signal.removeEventListener('abort', onAbort)
      }
      queue.push(waiter)
    })
  }
  function release() {
    if (active > 0) active--
    pump()
  }
  return {
    acquire,
    release,
    get active() {
      return active
    },
    get waiting() {
      return queue.length
    },
  }
}
