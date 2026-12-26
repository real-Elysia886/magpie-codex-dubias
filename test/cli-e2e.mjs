// No remote endpoint, no real provider credentials. Exercise the actual installed binaries.
import assert from 'node:assert/strict'
import { setTimeout as wait } from 'node:timers/promises'
import { readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { runtime, execute } from '../src/runner.mjs'
import { startService } from '../src/service.mjs'
import { summarize } from '../src/report.mjs'
import { mockGateway, PIN, ROUTE, CLIENT_RESTRICTION, outputs } from './mock.mjs'

const running = async () => new Set((await readdir(tmpdir())).filter((x) => x.startsWith('dubias-run-')))
const initial = await running()
const bin = await runtime()
const mock = await mockGateway({ delay: 500 })
const service = await startService({ port: 0, gatewayPort: mock.port })
const cases = []
const abort = new AbortController()
async function waitIdle(api, limit = 180000) {
  const end = Date.now() + limit
  let state = await api('state')
  while (state.active && Date.now() < end) {
    await wait(250)
    state = await api('state')
  }
  assert.equal(state.active, null, 'run must finish')
  return state
}
try {
  const page = await fetch(service.url).then((r) => r.text())
  const token = page.match(/name="dubias-session" content="([a-f0-9]{64})"/)[1]
  const api = async (path, body, code = 200) => {
    const res = await fetch(service.url + 'api/' + path, {
      method: body ? 'POST' : 'GET',
      headers: { 'X-Dubias-Session': token, Origin: 'null', 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    })
    const data = await res.json()
    assert.equal(res.status, code, data.error || path)
    return data
  }
  const view = await api('bootstrap')
  assert.deepEqual(view.issues, [])
  assert.equal(mock.calls.length, 0, 'no sampling before click')
  assert.equal(view.defaultConcurrency, 3)
  assert.equal(view.maxConcurrency, 6)
  assert.deepEqual(
    view.providers.map((p) => p.id),
    ['relay-test', 'second'],
  )
  const r = view.routes.find((x) => x.id === ROUTE)
  assert.equal(r.accounts.length, 1)
  assert.equal(JSON.stringify(view).includes(PIN), false)
  const opts = {
    route: ROUTE,
    account: r.accounts[0].id,
    expected: 'gpt-6.3-astra',
    count: 3,
    timeout: 90,
    effort: 'low',
    concurrency: 3,
  }
  // A mock relay that accepts only the official interactive Codex Desktop client.
  mock.behavior.requireDesktop = true
  const job = await api('run', opts, 202)
  const state = await waitIdle(api)
  const report = state.history[0]
  assert.ok(report, 'run must finish')
  assert.equal(job.id, report.id)
  assert.equal(job.mode, 'thread')
  assert.equal(job.concurrency, 3)
  assert.equal(report.status, 'match', JSON.stringify(report))
  assert.equal(report.used, 3)
  assert.equal(report.attempted, 3)
  assert.equal(report.released, 3)
  assert.equal(report.transport, 'codex-app-server')
  assert.equal(report.sessionCount, 3)
  assert.equal(report.accountRef, opts.account)
  assert.equal(report.candidates[0].model, opts.expected)
  assert.ok(report.candidates[0].probability > 0.8)
  assert.ok(report.rows.every((s) => s.trace.pinOK && s.trace.model === ROUTE && s.released))
  assert.equal(mock.calls.length, 3)
  assert.equal(mock.sessions.size, 3)
  assert.ok(mock.peakActive >= 2, 'three conversations must overlap, peak=' + mock.peakActive)
  assert.ok(
    mock.calls.some((c) => c.activeAtStart >= 2) ||
      mock.calls.some((a, i) => mock.calls.some((b, j) => j > i && b.startedAt < (a.finishedAt || Infinity))),
  )
  for (const c of mock.calls) {
    assert.equal(c.model, ROUTE)
    assert.equal(c.effort, 'low')
    assert.equal(c.pin, PIN)
    assert.equal(c.auth, false)
    assert.deepEqual(c.tools, [])
    assert.ok(c.agent && c.stream && c.challenge)
    assert.equal(c.desktop, true)
    assert.equal(c.originator, 'Codex Desktop')
    assert.equal(c.version, bin.codexVersion)
    assert.ok(c.userAgent.startsWith('Codex Desktop/' + bin.codexVersion + ' ('))
    assert.match(c.userAgent, / unknown \(Codex Desktop; \d{1,4}\.\d{1,6}\.\d{1,8}\)$/)
    assert.equal(c.bodyOriginator, 'Codex Desktop')
    assert.equal(c.turnSource, 'user')
    assert.equal(c.routingHint, 'model=' + ROUTE)
    assert.equal(JSON.stringify(report).includes(c.session), false)
  }
  assert.match(report.desktopBuild, /^\d{1,4}\.\d{1,6}\.\d{1,8}$/)
  assert.equal(
    report.desktopBuild,
    mock.calls[0].userAgent.match(/\(Codex Desktop; (\d{1,4}\.\d{1,6}\.\d{1,8})\)$/)[1],
  )
  assert.deepEqual(mock.unknown, [])
  assert.equal(JSON.stringify(report).includes(PIN), false)
  assert.ok(!JSON.stringify(await api('state')).includes(outputs[0].text.slice(0, 22)))
  cases.push(
    'desktop-identity conversations run concurrently → desktop-only relay accepts all 3 → releases and cleanup → lmfpd offline scoring',
  )
  // With concurrency 1 the first 403 stops the target before any other sample is sent.
  mock.behavior.denial = { status: 403, type: 'permission_error', message: CLIENT_RESTRICTION }
  const deniedJob = await api('run', { ...opts, concurrency: 1 }, 202)
  const deniedState = await waitIdle(api)
  const denied = deniedState.history[0]
  assert.equal(denied.id, deniedJob.id)
  assert.equal(mock.calls[3].desktop, true)
  assert.equal(denied.status, 'failed')
  assert.equal(denied.rows[0].trace.pinOK, true)
  assert.equal(denied.rows[0].errorCode, 'interactive-client-only')
  assert.equal(denied.rows[0].httpStatus, 403)
  assert.equal(denied.used, 0)
  assert.equal(denied.sessionCount, 0)
  assert.equal(denied.released, 1)
  assert.equal(denied.attempted, 1)
  assert.equal(denied.candidates.length, 0)
  assert.ok(denied.warnings.some((w) => w.includes('2 条未发起')))
  assert.doesNotMatch(JSON.stringify(denied), /RELAY-TEST|codex exec|127\.0\.0\.1/)
  assert.equal(mock.calls.length, 4)
  cases.push('403 on the first conversation at concurrency 1 → no retries, fallback or extra samples')
  // Under concurrency 3 siblings may already be in flight; they are aborted as stopped-early.
  const denied3Job = await api('run', { ...opts, concurrency: 3 }, 202)
  const denied3 = (await waitIdle(api)).history[0]
  assert.equal(denied3.id, denied3Job.id)
  assert.equal(denied3.status, 'failed')
  assert.equal(denied3.title, '上游限制了客户端')
  assert.equal(denied3.attempted, 3)
  assert.equal(denied3.rows.length, 3)
  assert.ok(denied3.rows.every((row) => row.state === 'failed'))
  assert.ok(denied3.rows.some((row) => row.errorCode === 'interactive-client-only'))
  assert.ok(denied3.rows.every((row) => ['interactive-client-only', 'stopped-early'].includes(row.errorCode)))
  assert.ok(mock.calls.length >= 5 && mock.calls.length <= 7)
  assert.ok(!JSON.stringify(denied3).includes(CLIENT_RESTRICTION))
  assert.doesNotMatch(JSON.stringify(denied3), /RELAY-TEST|codex exec/)
  cases.push(
    '403 under concurrency 3 → in-flight siblings stopped as stopped-early, no automatic retry or fallback',
  )
  await api('clear', {})
  assert.equal((await api('state')).history.length, 0)
} finally {
  await service.close()
  mock.close()
}

const invalid = await mockGateway({ invalid: true })
try {
  const opts = {
    route: ROUTE,
    expected: 'gpt-6.3-astra',
    effort: 'low',
    count: 1,
    timeout: 60,
    concurrency: 1,
    gatewayPort: invalid.port,
  }
  const raw = await execute(opts, bin, abort.signal)
  const report = await summarize(raw, opts)
  assert.equal(report.status, 'failed')
  assert.equal(report.calibrated, false)
  assert.equal(report.used, 0)
  assert.match(report.rows[0].error, /整数不足/)
  assert.doesNotMatch(JSON.stringify(report), /3, 5, 7/)
  assert.equal(invalid.calls.length, 1)
  cases.push('invalid numerical reply → no verdict, no automatic retry')
} finally {
  invalid.close()
}

for (const concurrency of [1, 3]) {
  const hanging = await mockGateway({ hold: true })
  const cancel = new AbortController()
  try {
    const job = execute(
      {
        route: ROUTE,
        expected: 'gpt-6.3-astra',
        effort: 'low',
        count: 3,
        timeout: 60,
        concurrency,
        gatewayPort: hanging.port,
      },
      bin,
      cancel.signal,
    )
    const expectedError = assert.rejects(job, /已取消/)
    const limit = Date.now() + 30000
    while (hanging.calls.length < concurrency && Date.now() < limit) await wait(100)
    assert.equal(hanging.calls.length, concurrency)
    const t = Date.now()
    cancel.abort()
    await expectedError
    assert.ok(Date.now() - t < 15000, 'cancel must stop sampler promptly')
    assert.equal(hanging.calls.length, concurrency)
    cases.push('cancel ' + concurrency + ' in-flight conversation(s) → no extra samples')
  } finally {
    cancel.abort()
    hanging.close()
  }
}
assert.deepEqual(
  [...(await running())].filter((x) => !initial.has(x)),
  [],
  'temporary homes must be removed',
)
console.log([bin.nodeVersion, 'Codex ' + bin.codexVersion, ...cases, 'temporary homes cleared'].join('\n✓ '))
