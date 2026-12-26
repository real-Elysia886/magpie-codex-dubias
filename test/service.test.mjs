import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { setTimeout as wait } from 'node:timers/promises'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startService } from '../src/service.mjs'
import { PLUGIN_VERSION } from '../src/config.mjs'
import { mockGateway, ROUTE, PIN, GROUP } from './mock.mjs'
const request = { route: ROUTE, expected: 'gpt-6.3-astra', effort: 'low', count: 3, timeout: 180 }
const SECOND = 'second/gpt-6.2-sol'
async function fixture(t, deps = {}) {
  const mock = await mockGateway({ multi: true })
  const service = await startService(
    { port: 0, gatewayPort: mock.port },
    { runtime: async () => ({ codexVersion: 'mock', nodeVersion: 'test' }), ...deps },
  )
  t.after(async () => {
    await service.close()
    mock.close()
  })
  const get = (path = '', opts) => fetch(service.url + path, opts)
  const html = await get().then((r) => r.text())
  const token = html.match(/name="dubias-session" content="([a-f0-9]{64})"/)[1]
  const api = (path, body, overrides = {}) =>
    get('api/' + path, {
      method: body ? 'POST' : 'GET',
      headers: {
        Origin: 'null',
        'X-Dubias-Session': token,
        'Content-Type': 'application/json',
        ...overrides,
      },
      body: body ? JSON.stringify(body) : undefined,
    })
  async function finish(limit = 1500) {
    const end = Date.now() + limit
    let state = await api('state').then((r) => r.json())
    while (state.active && Date.now() < end) {
      await wait(10)
      state = await api('state').then((r) => r.json())
    }
    assert.equal(state.active, null, 'job must finish')
    return state
  }
  return { mock, get, api, token, service, finish, html }
}
function summary(overrides = {}) {
  return async (raw, opts) => ({
    status: 'match',
    title: '指纹与标称型号相符',
    detail: '模拟评分',
    expected: opts.expected,
    effort: opts.effort,
    requested: opts.count,
    used: opts.count,
    attempted: opts.count,
    calibrated: false,
    rank: 1,
    sessionCount: 3,
    released: 3,
    transport: 'codex-app-server',
    group: false,
    pinned: !!opts.pin,
    route: opts.route,
    candidates: [{ model: opts.expected, name: opts.expected, rank: 1, probability: null, score: 0.9 }],
    rows: [],
    warnings: [],
    created: new Date().toISOString(),
    bank: { models: 89, version: 'test', hash: 'test', date: '2026-12-22' },
    ...overrides,
  })
}

test('sandbox can load the page and bootstrap without starting a run or exposing credentials', async (t) => {
  const { mock, get, api, token, html } = await fixture(t)
  const page = await get('', { headers: { Origin: 'null' } })
  assert.equal(page.status, 200)
  assert.equal(page.headers.has('access-control-allow-origin'), false)
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors/)
  for (const asset of ['style.css', 'app.js', 'icon.svg']) assert.equal((await get(asset)).status, 200)
  for (const p of ['config.toml', 'package.json', 'src/service.mjs']) assert.equal((await get(p)).status, 403)
  const res = await api('bootstrap')
  assert.equal(res.headers.get('access-control-allow-origin'), 'null')
  const data = await res.json()
  assert.equal(data.pluginVersion, PLUGIN_VERSION)
  assert.doesNotMatch(html, /id="mode"|customModel|value="exec"/)
  assert.match(html, /id="concurrency"/)
  assert.match(html, /<option value="3" selected>/)
  const app = await get('app.js').then((r) => r.text())
  assert.doesNotMatch(app, /mode: value\('mode'\)|customModel|addOne/)
  assert.match(app, /function pickCandidates/)
  assert.match(app, /concurrency: Number|concurrency,/)
  assert.equal(data.routes.length, 5)
  assert.deepEqual(
    data.providers.map((p) => [p.id, p.name, p.models]),
    [
      ['relay-test', 'Relay Test', [ROUTE, 'relay-test/gpt-5-codex']],
      ['second', 'Second Relay', [SECOND]],
      ['relay-next', 'Relay Next', ['relay-next/gpt-6.3-astra']],
    ],
  )
  assert.equal(data.defaultConcurrency, 3)
  assert.equal(data.maxConcurrency, 6)
  assert.equal(data.maxBatch, 20)
  assert.equal(data.history.length, 0)
  assert.ok(data.routes.every((x) => !x.id.includes('claude') && !x.id.includes('gemini')))
  assert.ok(!JSON.stringify(data).includes(PIN))
  assert.ok(!JSON.stringify(data).includes(token))
  assert.ok(!data.library.entry)
  assert.equal(mock.calls.length, 0)
  const options = await get('api/run', { method: 'OPTIONS', headers: { Origin: 'null' } })
  assert.equal(options.status, 204)
  assert.match(options.headers.get('access-control-allow-headers'), /X-Dubias-Session/)
})

test('foreign pages, wrong content types, stale nonces and arbitrary parameters cannot start work', async (t) => {
  let runs = 0
  const { api, get } = await fixture(t, {
    execute: async () => {
      runs++
    },
  })
  assert.equal((await get('api/state')).status, 403)
  assert.equal((await api('run', request, { 'X-Dubias-Session': 'other' })).status, 403)
  assert.equal((await api('run', request, { Origin: 'https://example.org' })).status, 403)
  assert.equal((await api('run', request, { 'Content-Type': 'text/plain' })).status, 415)
  for (const bad of [
    { ...request, codexPath: 'unexpected' },
    { ...request, expected: 'x'.repeat(4200) },
    { ...request, account: 'unknown' },
    { ...request, mode: 'api' },
    { ...request, mode: 'exec' },
    { ...request, route: GROUP },
    { ...request, route: 'unknown/gpt-6' },
    { ...request, expected: 'gpt-6.2-sol' },
    { ...request, expected: 'claude' },
    { ...request, concurrency: 0 },
    { ...request, concurrency: 7 },
    { ...request, concurrency: 2.5 },
    { ...request, concurrency: '3' },
    { ...request, extra: true },
  ])
    assert.equal((await api('run', bad)).status, 400, JSON.stringify(bad))
  assert.equal(runs, 0)
})

test('racing starts create a single job; only matching id cancels it', async (t) => {
  let runs = 0
  const { api, finish } = await fixture(t, {
    execute: async (o, b, signal, progress) => {
      runs++
      progress?.({ stage: 'sampling', done: 0, active: 1, total: o.count })
      await once(signal, 'abort')
      throw new Error('cancelled')
    },
  })
  const replies = await Promise.all([api('run', request), api('run', request)])
  assert.deepEqual(replies.map((r) => r.status).sort(), [202, 409])
  assert.equal(runs, 1)
  const job = await replies.find((r) => r.status === 202).json()
  assert.equal(job.mode, 'thread')
  assert.equal(job.concurrency, 3)
  assert.equal((await api('cancel', { id: 'old' })).status, 409)
  assert.equal((await api('cancel', { id: job.id })).status, 202)
  const { history } = await finish()
  assert.equal(history[0].status, 'cancelled')
  assert.equal(history[0].id, job.id)
  assert.equal((await api('clear', {})).status, 200)
  assert.equal((await api('state').then((r) => r.json())).history.length, 0)
})

test('failed job stays local, reports no raw error and does not block retry', async (t) => {
  const { api } = await fixture(t, {
    execute: async () => {
      throw new Error('secret-path-or-content')
    },
  })
  for (let i = 0; i < 22; i++) assert.equal((await api('run', request)).status, 202)
  const { active, history } = await api('state').then((r) => r.json())
  assert.equal(active, null)
  assert.equal(history.length, 22)
  assert.ok(history.every((h) => h.status === 'failed'))
  assert.doesNotMatch(JSON.stringify(history), /secret-path-or-content/)
})

test('a failed runtime check never falls back to HTTP model requests', async (t) => {
  const { api, mock } = await fixture(t, {
    runtime: async () => {
      throw new Error('internal detail')
    },
  })
  assert.equal((await api('bootstrap').then((r) => r.json())).issues.length, 1)
  assert.equal((await api('run', request)).status, 500)
  assert.deepEqual(mock.calls, [])
})

test('batch and single runs pass concurrency to one shared conversation limiter across providers', async (t) => {
  const seen = []
  let active = 0,
    peak = 0
  const { api, finish } = await fixture(t, {
    summarize: summary(),
    execute: async (opts, bin, signal, progress, slots) => {
      seen.push({ route: opts.route, effort: opts.effort, concurrency: opts.concurrency })
      if (!(await slots.acquire(signal))) throw new Error('cancelled')
      active++
      peak = Math.max(peak, active)
      let done = 0
      progress?.({ stage: 'sampling', done, active, total: opts.count })
      try {
        await wait(35, undefined, { signal })
        done++
        return { ok: true }
      } finally {
        active--
        progress?.({ stage: 'sampling', done, active, total: opts.count })
        slots.release()
      }
    },
  })
  const single = await api('run', { ...request, concurrency: 2 })
  assert.equal(single.status, 202)
  const singleJob = await single.json()
  assert.equal(singleJob.concurrency, 2)
  await finish()
  assert.equal(seen.length, 1)
  assert.equal(seen[0].concurrency, 2)
  assert.equal(peak, 1)
  seen.length = 0
  active = 0
  peak = 0
  const items = [
    { ...request, expected: 'gpt-6.3-astra' },
    { ...request, expected: 'gpt-6.2-sol', route: SECOND, effort: 'low' },
    { ...request, expected: 'gpt-6.3-astra', route: 'relay-next/gpt-6.3-astra', effort: 'low' },
    { ...request, expected: 'gpt-6.3-astra', effort: 'high' },
  ]
  const reply = await api('batch', { items, concurrency: 2 })
  assert.equal(reply.status, 202)
  const job = await reply.json()
  assert.equal(job.plan.length, 4)
  assert.equal(job.concurrency, 2)
  assert.equal(job.targets.length, 4)
  assert.ok(job.targets.every((x) => x.state === 'waiting'))
  const state = await finish()
  assert.equal(seen.length, 4)
  assert.ok(seen.every((x) => x.concurrency === 2))
  assert.equal(peak, 2, 'shared limit must cap concurrent conversations at 2')
  assert.equal(state.history.length, 5)
  const batchRows = state.history.filter((h) => h.batchId === state.batch.id)
  assert.equal(batchRows.length, 4)
  assert.equal(state.batch.total, 4)
  assert.equal(state.batch.completed, 4)
  assert.equal(state.batch.samples, 12)
  assert.equal(state.batch.cancelled, false)
  assert.equal(state.batch.concurrency, 2)
  assert.equal(new Set(state.history.map((h) => h.id)).size, 5)
  assert.deepEqual(
    batchRows.map((h) => h.index).sort((a, b) => a - b),
    [1, 2, 3, 4],
  )
  assert.ok(batchRows.every((h) => h.mode === 'thread'))
  assert.deepEqual(
    batchRows.map((h) => h.route).sort(),
    items.map((x) => x.route).sort(),
  )
})

test('batch validates every target before starting and one failed target does not stop the rest', async (t) => {
  let runs = 0
  const { api, finish } = await fixture(t, {
    summarize: summary(),
    execute: async (opts, bin, signal, progress, slots) => {
      runs++
      if (!(await slots.acquire(signal))) throw new Error('cancelled')
      try {
        progress?.({ stage: 'sampling', done: 0, active: 1, total: opts.count })
        await wait(15, undefined, { signal })
        if (opts.route === SECOND) throw new Error('simulated provider failure')
        return { ok: true }
      } finally {
        slots.release()
      }
    },
  })
  const good = { ...request, route: SECOND, expected: 'gpt-6.2-sol' }
  const badPayloads = [
    {},
    { items: [] },
    { items: [request], extra: true },
    { items: [request], concurrency: 0 },
    { items: [request], concurrency: 7 },
    { items: [{ ...request, concurrency: 2 }] },
    { items: [request, { ...request }] },
    { items: [request, { ...request, effort: 'high' }, { ...request, effort: 'high' }] },
    { items: [{ ...request, route: GROUP }] },
    { items: [{ ...request, expected: 'gpt-6.2-sol' }] },
    { items: Array.from({ length: 21 }, () => ({ ...request })) },
  ]
  for (const body of badPayloads) {
    const r = await api('batch', body)
    assert.equal(r.status, 400, JSON.stringify(body))
    assert.ok((await r.json()).error)
  }
  assert.equal(runs, 0)
  const reply = await api('batch', { items: [request, good], concurrency: 2 })
  assert.equal(reply.status, 202)
  const state = await finish()
  assert.equal(runs, 2)
  assert.equal(state.history.length, 2)
  const failed = state.history.find((h) => h.index === 2)
  const ok = state.history.find((h) => h.index === 1)
  assert.equal(failed.status, 'failed')
  assert.equal(failed.title, '检测未完成')
  assert.match(failed.detail, /本地检测服务异常|检查/)
  assert.equal(ok.status, 'match')
  assert.equal(state.batch.completed, 2)
  assert.equal(state.batch.cancelled, false)
})

test('cancelling a batch stops active targets and skips unstarted targets without recording rows', async (t) => {
  let active = 0
  const { api, finish } = await fixture(t, {
    summarize: summary(),
    execute: async (opts, bin, signal, progress, slots) => {
      if (!(await slots.acquire(signal))) throw new Error('cancelled')
      active++
      progress?.({ stage: 'sampling', done: 0, active, total: opts.count })
      try {
        await new Promise((resolve, reject) => {
          if (signal.aborted) return reject(new Error('aborted'))
          signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
        })
        return {}
      } finally {
        active--
        slots.release()
      }
    },
  })
  const items = [
    request,
    { ...request, route: SECOND, expected: 'gpt-6.2-sol' },
    { ...request, route: 'relay-next/gpt-6.3-astra' },
  ]
  const reply = await api('batch', { items, concurrency: 2 })
  assert.equal(reply.status, 202)
  const job = await reply.json()
  const end = Date.now() + 1500
  while (active < 2 && Date.now() < end) await wait(10)
  assert.equal(active, 2)
  assert.equal((await api('cancel', { id: job.id })).status, 202)
  const state = await finish()
  assert.equal(state.batch.cancelled, true)
  assert.equal(state.batch.completed, 0)
  assert.equal(state.history.length, 2)
  assert.ok(state.history.every((h) => h.status === 'cancelled' && h.batchId === job.id))
  assert.deepEqual(
    state.history.map((h) => h.index).sort(),
    [1, 2],
  )
})

test('concurrent batch completions persist serially and reload with the same reports', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'magpie-dubias-service-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }))
  const { api, finish } = await fixture(t, {
    historyRoot: dir,
    summarize: summary(),
    execute: async (opts, bin, signal, progress, slots) => {
      if (!(await slots.acquire(signal))) throw new Error('cancelled')
      try {
        progress?.({ stage: 'sampling', done: 0, active: 1, total: opts.count })
        await wait(opts.route === ROUTE ? 30 : 5, undefined, { signal })
        return { ok: true }
      } finally {
        slots.release()
      }
    },
  })
  const reply = await api('batch', {
    items: [request, { ...request, route: SECOND, expected: 'gpt-6.2-sol' }],
    concurrency: 2,
  })
  assert.equal(reply.status, 202)
  const state = await finish()
  assert.equal(state.history.length, 2)
  assert.equal(state.history[0].index, 1, 'the slower first target finishes last and stays newest')
  assert.equal(state.persistent, true)
  const saved = JSON.parse(await readFile(join(dir, 'reports-0.json'), 'utf8'))
  assert.equal(saved.schema, 1)
  assert.deepEqual(saved.reports, state.history)
  assert.equal(state.batch.completed, 2)
  assert.ok(state.history.every((r) => r.batchId === state.batch.id))
})
