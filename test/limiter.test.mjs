import test from 'node:test'
import assert from 'node:assert/strict'
import { createLimiter } from '../src/limiter.mjs'

test('limiter rejects invalid limits', () => {
  for (const bad of [0, -1, 1.5, NaN, Infinity, '2', null, undefined]) assert.throws(() => createLimiter(bad))
})

test('limiter is an abort-aware FIFO counting semaphore', async () => {
  const limiter = createLimiter(2)
  assert.equal(limiter.active, 0)
  assert.equal(limiter.waiting, 0)
  assert.equal(await limiter.acquire(), true)
  assert.equal(await limiter.acquire(), true)
  assert.equal(limiter.active, 2)
  const order = []
  const third = limiter.acquire().then((ok) => {
    if (ok) {
      order.push('third')
      limiter.release()
    }
    return ok
  })
  const abort = new AbortController()
  const fourth = limiter.acquire(abort.signal)
  const fifth = limiter.acquire().then((ok) => {
    if (ok) {
      order.push('fifth')
      limiter.release()
    }
    return ok
  })
  assert.equal(limiter.waiting, 3)
  abort.abort()
  assert.equal(await fourth, false)
  assert.equal(limiter.waiting, 2)
  limiter.release()
  assert.equal(await third, true)
  assert.equal(await fifth, true)
  assert.deepEqual(order, ['third', 'fifth'])
  assert.equal(limiter.active, 1)
  limiter.release()
  assert.equal(limiter.active, 0)
  assert.equal(limiter.waiting, 0)
})

test('aborted acquisition does not consume a slot and extra release is ignored', async () => {
  const limiter = createLimiter(1)
  const abort = new AbortController()
  abort.abort('cancelled')
  assert.equal(await limiter.acquire(abort.signal), false)
  assert.equal(limiter.active, 0)
  assert.equal(limiter.waiting, 0)
  assert.equal(await limiter.acquire(), true)
  limiter.release()
  limiter.release()
  assert.equal(limiter.active, 0)
  const waiting = limiter.acquire()
  const abort2 = new AbortController()
  const queued = limiter.acquire(abort2.signal)
  assert.equal(limiter.waiting, 1)
  abort2.abort()
  assert.equal(await queued, false)
  assert.equal(limiter.active, 1)
  limiter.release()
  assert.equal(await waiting, true)
  limiter.release()
  assert.equal(limiter.active, 0)
})
