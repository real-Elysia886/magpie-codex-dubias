import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { setTimeout as wait } from 'node:timers/promises'
import { startService } from '../src/service.mjs'
import { PLUGIN_VERSION } from '../src/config.mjs'
import { mockGateway, ROUTE, PIN } from './mock.mjs'
const request = { route: ROUTE, expected: 'gpt-6.3-astra', effort: 'low', count: 3, timeout: 180 }
async function fixture(t, deps = {}) {
  const mock = await mockGateway()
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
  return { mock, get, api, token, service }
}

test('sandbox can load the page and bootstrap without starting a run or exposing credentials', async (t) => {
  const { mock, get, api, token } = await fixture(t)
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
  assert.match(await page.text(), /value="thread" selected/)
  assert.match(await get('app.js').then((r) => r.text()), /mode: value\('mode'\)/)
  assert.equal(data.routes.length, 4)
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
  assert.equal((await api('run', { ...request, codexPath: 'unexpected' })).status, 400)
  assert.equal((await api('run', { ...request, expected: 'x'.repeat(4200) })).status, 400)
  assert.equal((await api('run', { ...request, account: 'unknown' })).status, 400)
  assert.equal((await api('run', { ...request, mode: 'api' })).status, 400)
  assert.equal(runs, 0)
})

test('racing starts create a single job; only matching id cancels it', async (t) => {
  let runs = 0
  const { api } = await fixture(t, {
    execute: async (o, b, signal) => {
      runs++
      await once(signal, 'abort')
      throw new Error('cancelled')
    },
  })
  const replies = await Promise.all([api('run', request), api('run', request)])
  assert.deepEqual(replies.map((r) => r.status).sort(), [202, 409])
  assert.equal(runs, 1)
  const job = await replies.find((r) => r.status === 202).json()
  assert.equal((await api('cancel', { id: 'old' })).status, 409)
  assert.equal((await api('cancel', { id: job.id })).status, 202)
  await wait(5)
  const { active, history } = await api('state').then((r) => r.json())
  assert.equal(active, null)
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
