import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { runThreads, execute, classifyError } from '../src/runner.mjs'
import { summarize } from '../src/report.mjs'
import { getLibrary } from '../src/config.mjs'
import { ROUTE, CLIENT_RESTRICTION, outputs } from './mock.mjs'

const bank = getLibrary()
const baseOpts = {
  route: ROUTE,
  expected: 'gpt-6.3-astra',
  effort: 'low',
  count: 3,
  timeout: 60,
  mode: 'thread',
  concurrency: 3,
  gatewayPort: 3413,
  library: bank,
}
const binaries = { codex: process.execPath, codexVersion: 'mock', node: process.execPath }
function sampleHome(cwd) {
  const match = String(cwd).replaceAll('\\', '/').match(/\/sample-(\d+)\/work$/)
  assert.ok(match, 'sample cwd must be inside its isolated temporary home: ' + cwd)
  const home = join(cwd, '..')
  assert.equal(existsSync(join(home, 'config.toml')), true)
  assert.ok(String(cwd).replaceAll('\\', '/').startsWith(home.replaceAll('\\', '/') + '/work'))
  return Number(match[1]) - 1
}
function fixtureSample({ delay = 30, onSample } = {}) {
  const state = { active: 0, peak: 0, started: 0, startedOrder: [], activeAtStart: [] }
  const sample = async ({ cwd, env, opts, signal }) => {
    const n = sampleHome(cwd)
    assert.equal(env.CODEX_HOME, join(cwd, '..'))
    state.active++
    state.started++
    state.peak = Math.max(state.peak, state.active)
    state.startedOrder.push(n)
    state.activeAtStart.push(state.active)
    try {
      if (onSample) return await onSample({ n, signal, state, opts })
      await wait(delay, undefined, { signal })
      return {
        startedAt: Date.now() - delay,
        finishedAt: Date.now(),
        text: outputs[n].text,
        released: true,
        transportSessionId: 'session_00000' + n,
      }
    } finally {
      state.active--
    }
  }
  return { sample, state }
}
function workspace(t) {
  const root = mkdtempSync(join(tmpdir(), 'dubias-test-run-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10 }))
  return root
}

test('execute rejects legacy exec and invalid concurrency before creating temp files', async () => {
  await assert.rejects(execute({ ...baseOpts, mode: 'exec' }, binaries), /仅支持 Codex 桌面端交互对话检测/)
  for (const concurrency of [0, 7, 1.5, '3', null, NaN])
    await assert.rejects(execute({ ...baseOpts, concurrency }, binaries), (e) => /无效的同时对话数|仅支持/.test(e.message))
})

test('runThreads opens up to the shared limit at once, keeps sample order, and cleans each temporary home', async (t) => {
  const root = workspace(t)
  const progress = []
  const { sample, state } = fixtureSample({ delay: 45 })
  const report = await runThreads({
    opts: baseOpts,
    binaries,
    bank,
    root,
    progress: (p) => progress.push(p),
    sample,
  })
  assert.equal(state.peak, 3)
  assert.equal(state.started, 3)
  assert.deepEqual(state.startedOrder.slice().sort(), [0, 1, 2])
  assert.deepEqual(state.activeAtStart.slice().sort(), [1, 2, 3])
  assert.ok(progress.some((p) => p.stage === 'sampling' && p.active === 3))
  assert.ok(progress.some((p) => p.stage === 'scoring' && p.active === 0 && p.done === 3))
  assert.equal(report.sampling.transport, 'codex-app-server')
  assert.equal(report.sampling.planned, 3)
  assert.equal(report.sampling.concurrency, 3)
  const samples = report.rounds[0].samples
  assert.equal(samples.length, 3)
  for (const i of [0, 1, 2]) {
    assert.equal(samples[i].rawText, outputs[i].text)
    assert.equal(samples[i].transportSessionId, 'session_00000' + i)
    assert.equal(samples[i].released, true)
    assert.ok(Number.isInteger(samples[i].startedAt) && Number.isInteger(samples[i].finishedAt))
    assert.equal(existsSync(join(root, 'sample-' + (i + 1))), false)
  }
})

test('runThreads honors a lower limit and holds extra samples until a slot frees', async (t) => {
  const root = workspace(t)
  const { sample, state } = fixtureSample({ delay: 25 })
  const opts = { ...baseOpts, concurrency: 2 }
  await runThreads({ opts, binaries, bank, root, sample })
  assert.equal(state.peak, 2)
  assert.equal(state.started, 3)
  assert.equal(state.activeAtStart.slice().sort().join(','), '1,1,2')
})

test('a failed target stops queued samples at concurrency 1 without retrying', async (t) => {
  const root = workspace(t)
  const raw = 'unexpected status 403 Forbidden: ' + CLIENT_RESTRICTION
  const { sample, state } = fixtureSample({
    onSample: async ({ n, signal }) => {
      await wait(10, undefined, { signal })
      if (n === 0)
        return {
          startedAt: Date.now() - 10,
          finishedAt: Date.now(),
          text: '',
          error: raw,
          released: true,
          transportSessionId: 'session_000000',
        }
      return { text: outputs[n].text, released: true, transportSessionId: 'session_00000' + n }
    },
  })
  const opts = { ...baseOpts, concurrency: 1 }
  const report = await runThreads({ opts, binaries, bank, root, sample })
  assert.equal(state.started, 1)
  assert.equal(state.peak, 1)
  const samples = report.rounds[0].samples
  assert.equal(samples.length, 1)
  assert.equal(samples[0].state, 'failed')
  assert.equal(samples[0].error, raw)
  const summary = await summarize(report, opts, undefined, async () => null)
  assert.equal(summary.status, 'failed')
  assert.equal(summary.title, '上游限制了客户端')
  assert.equal(summary.rows[0].errorCode, 'interactive-client-only')
  assert.equal(summary.attempted, 1)
  assert.equal(summary.released, 1)
  assert.ok(summary.warnings.some((w) => w.includes('2 条未发起')))
  assert.doesNotMatch(JSON.stringify(summary), /RELAY-TEST|codex exec/)
})

test('under concurrency a failed sample aborts in-flight siblings as stopped-early and preserves valid answers', async (t) => {
  const root = workspace(t)
  const raw = 'unexpected status 403 Forbidden: ' + CLIENT_RESTRICTION
  const { sample, state } = fixtureSample({
    onSample: async ({ n, signal }) => {
      if (n === 0) {
        while (state.active < 3) await wait(1)
        await wait(5)
        return {
          startedAt: Date.now(),
          finishedAt: Date.now(),
          text: '',
          error: raw,
          released: true,
          transportSessionId: 'session_000000',
        }
      }
      try {
        await wait(2000, undefined, { signal })
        return { text: outputs[n].text, released: true, transportSessionId: 'session_00000' + n }
      } catch {
        return {
          startedAt: Date.now(),
          finishedAt: Date.now(),
          text: '',
          error: signal.reason === 'stopped-early' ? 'stopped-early' : 'cancelled',
          released: false,
        }
      }
    },
  })
  const opts = { ...baseOpts, concurrency: 3 }
  const report = await runThreads({ opts, binaries, bank, root, sample })
  assert.equal(state.peak, 3)
  assert.equal(state.started, 3)
  const samples = report.rounds[0].samples
  assert.equal(samples.length, 3)
  assert.equal(samples[0].error, raw)
  assert.equal(samples[1].error, 'stopped-early')
  assert.equal(samples[2].error, 'stopped-early')
  assert.equal(samples[1].released, false)
  assert.ok(existsSync(root), 'runThreads leaves target root cleanup to execute')
  const summary = await summarize(report, opts, undefined, async () => null)
  assert.equal(summary.title, '上游限制了客户端')
  assert.equal(summary.rows.length, 3)
  assert.equal(summary.rows[1].errorCode, 'stopped-early')
  assert.equal(summary.rows[2].errorCode, 'stopped-early')
  assert.equal(summary.rows[1].error, classifyError('stopped-early').detail)
  assert.ok(summary.warnings.some((w) => w.includes('第 2、3 条对话因同组另一条样本失败而停止')))
  assert.ok(!summary.warnings.some((w) => w.includes('未发起')))
})

test('a valid answer that already finished stays scored when a sibling later fails under concurrency', async (t) => {
  const root = workspace(t)
  const { sample } = fixtureSample({
    onSample: async ({ n, signal }) => {
      if (n === 0)
        return {
          startedAt: Date.now(),
          finishedAt: Date.now(),
          text: outputs[0].text,
          released: true,
          transportSessionId: 'session_000000',
        }
      if (n === 1) {
        await wait(40)
        return {
          startedAt: Date.now(),
          finishedAt: Date.now(),
          text: '',
          error: 'unexpected status 429 Too Many Requests',
          released: true,
          transportSessionId: 'session_000001',
        }
      }
      try {
        await wait(2000, undefined, { signal })
        return { text: outputs[2].text, released: true, transportSessionId: 'session_000002' }
      } catch {
        return {
          startedAt: Date.now(),
          finishedAt: Date.now(),
          text: '',
          error: 'stopped-early',
          released: false,
        }
      }
    },
  })
  const report = await runThreads({ opts: baseOpts, binaries, bank, root, sample })
  const samples = report.rounds[0].samples
  assert.equal(samples.length, 3)
  assert.equal(samples[0].rawText, outputs[0].text)
  assert.equal(samples[0].state !== 'failed', true)
  assert.equal(samples[1].error, 'unexpected status 429 Too Many Requests')
  assert.equal(samples[2].error, 'stopped-early')
})

test('external cancellation aborts active samples, skips queued ones, and removes their homes', async (t) => {
  const root = workspace(t)
  const abort = new AbortController()
  const state = { active: 0, started: 0 }
  const started = []
  const sample = async ({ cwd, signal }) => {
    const n = sampleHome(cwd)
    state.active++
    state.started++
    started.push(n)
    try {
      await new Promise((resolve, reject) => {
        if (signal.aborted) return reject(new Error('aborted'))
        signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    } catch {
      return {
        startedAt: Date.now(),
        finishedAt: Date.now(),
        text: '',
        error: signal.reason === 'stopped-early' ? 'stopped-early' : 'cancelled',
        released: false,
      }
    } finally {
      state.active--
    }
  }
  const opts = { ...baseOpts, concurrency: 2 }
  const job = runThreads({ opts, binaries, bank, root, signal: abort.signal, sample })
  const expected = assert.rejects(job, /已取消/)
  const end = Date.now() + 1500
  while (state.active < 2 && Date.now() < end) await wait(5)
  assert.equal(state.active, 2)
  abort.abort()
  await expected
  assert.equal(state.started, 2, 'queued third sample must not start after cancellation')
  assert.deepEqual(started.sort(), [0, 1])
  for (const i of [1, 2, 3]) assert.equal(existsSync(join(root, 'sample-' + i)), false)
})

test('a sample setup failure aborts siblings, rejects with a safe error, and cleans temporary homes', async (t) => {
  const root = workspace(t)
  const { sample, state } = fixtureSample({
    onSample: async ({ n, signal }) => {
      if (n === 0) throw new Error('secret local path C:/private')
      try {
        await wait(2000, undefined, { signal })
        return { text: outputs[n].text, released: true, transportSessionId: 'session_00000' + n }
      } catch {
        return { text: '', error: 'stopped-early', released: false }
      }
    },
  })
  const opts = { ...baseOpts, concurrency: 3 }
  await assert.rejects(runThreads({ opts, binaries, bank, root, sample }), (e) => {
    assert.match(e.message, /无法准备或启动 Codex 桌面端对话/)
    assert.doesNotMatch(e.message, /secret local path/)
    return true
  })
  for (const i of [1, 2, 3]) assert.equal(existsSync(join(root, 'sample-' + i)), false)
})
