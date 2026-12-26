// No remote endpoint, no real provider credentials. Exercise the actual installed binaries.
import assert from 'node:assert/strict'
import { setTimeout as wait } from 'node:timers/promises'
import { readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { runtime, execute } from '../src/runner.mjs'
import { startService } from '../src/service.mjs'
import { summarize } from '../src/report.mjs'
import { mockGateway, PIN, ROUTE, GROUP, CLIENT_RESTRICTION, outputs } from './mock.mjs'

const running = async () => new Set((await readdir(tmpdir())).filter((x) => x.startsWith('dubias-run-')))
const initial = await running()
const bin = await runtime()
const mock = await mockGateway()
const service = await startService({ port: 0, gatewayPort: mock.port })
const cases = []
const abort = new AbortController()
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
  const r = view.routes.find((x) => x.id === ROUTE)
  assert.equal(r.accounts.length, 1)
  assert.equal(JSON.stringify(view).includes(PIN), false)
  const opts = {
    route: ROUTE,
    account: r.accounts[0].id,
    expected: 'gpt-6.3-astra',
    count: 3,
    timeout: 60,
    effort: 'low',
  }
  const job = await api('run', opts, 202)
  const limit = Date.now() + 210000
  let state = await api('state')
  while (state.active && Date.now() < limit) {
    await wait(300)
    state = await api('state')
  }
  const [report] = state.history
  assert.ok(report, 'run must finish')
  assert.equal(job.id, report.id)
  assert.equal(report.status, 'match', JSON.stringify(report))
  assert.equal(report.used, 3)
  assert.equal(report.transport, 'codex-cli')
  assert.equal(report.sessionCount, 3)
  assert.equal(report.accountRef, opts.account)
  assert.equal(report.candidates[0].model, opts.expected)
  assert.ok(report.candidates[0].probability > 0.8)
  assert.ok(report.rows.every((s) => s.trace.pinOK && s.trace.model === ROUTE))
  assert.equal(mock.calls.length, 3)
  assert.equal(mock.sessions.size, 3)
  for (const c of mock.calls) {
    assert.equal(c.model, ROUTE)
    assert.equal(c.effort, 'low')
    assert.equal(c.pin, PIN)
    assert.equal(c.auth, false)
    assert.deepEqual(c.tools, [])
    assert.ok(c.agent && c.stream && c.challenge)
    assert.equal(JSON.stringify(report).includes(c.session), false)
  }
  assert.deepEqual(mock.unknown, [])
  assert.equal(JSON.stringify(report).includes(PIN), false)
  assert.ok(mock.calls.slice(0, 3).every((c) => !c.desktop && c.agent))
  cases.push('official lmfpd → 3 native codex exec calls → pinned route → 3 traces → calibrated ranking')
  // This mock relay now accepts only the official interactive Codex Desktop client.
  mock.behavior.requireDesktop = true
  const threads = await api('run', { ...opts, mode: 'thread' }, 202)
  assert.equal(threads.mode, 'thread')
  const finishJob = async () => {
    const end = Date.now() + 210000
    let state = await api('state')
    while (state.active && Date.now() < end) {
      await wait(250)
      state = await api('state')
    }
    assert.equal(state.active, null)
    return state.history[0]
  }
  const temp = await finishJob()
  assert.equal(temp.id, threads.id)
  assert.equal(temp.status, 'match', JSON.stringify(temp))
  assert.equal(temp.transport, 'codex-app-server')
  assert.equal(temp.sessionCount, 3)
  assert.equal(temp.used, 3)
  assert.equal(temp.attempted, 3)
  assert.equal(temp.released, 3)
  assert.equal(temp.calibrated, true)
  assert.ok(temp.rows.every((row) => row.trace.pinOK && row.trace.model === ROUTE && row.released))
  assert.equal(mock.calls.length, 6)
  assert.equal(mock.sessions.size, 6)
  assert.ok(
    mock.calls
      .slice(3)
      .every(
        (c) =>
          c.pin === PIN &&
          c.model === ROUTE &&
          c.effort === 'low' &&
          c.agent &&
          c.stream &&
          c.challenge &&
          !c.auth &&
          c.tools.length === 0,
      ),
  )
  const desktopCalls = mock.calls.slice(3)
  for (const c of desktopCalls) {
    assert.equal(c.desktop, true)
    assert.equal(c.originator, 'Codex Desktop')
    assert.equal(c.version, bin.codexVersion)
    assert.ok(c.userAgent.startsWith('Codex Desktop/' + bin.codexVersion + ' ('))
    assert.match(c.userAgent, / unknown \(Codex Desktop; \d{1,4}\.\d{1,6}\.\d{1,8}\)$/)
    assert.equal(c.bodyOriginator, 'Codex Desktop')
    assert.equal(c.turnSource, 'user')
    assert.equal(c.routingHint, 'model=' + ROUTE)
  }
  assert.match(temp.desktopBuild, /^\d{1,4}\.\d{1,6}\.\d{1,8}$/)
  assert.equal(
    temp.desktopBuild,
    desktopCalls[0].userAgent.match(/\(Codex Desktop; (\d{1,4}\.\d{1,6}\.\d{1,8})\)$/)[1],
  )
  const safe = JSON.stringify(await api('state'))
  assert.ok(!safe.includes(PIN) && !safe.includes(outputs[0].text.slice(0, 22)))
  assert.ok(mock.calls.every((c) => !safe.includes(c.session)))
  cases.push(
    'desktop-identity interactive conversation accepted by a desktop-only relay → three releases and cleanup → lmfpd offline scoring',
  )
  mock.behavior.denial = { status: 403, type: 'permission_error', message: CLIENT_RESTRICTION }
  await api('run', { ...opts, mode: 'thread' }, 202)
  const denied = await finishJob()
  assert.equal(mock.calls[6].desktop, true)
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
  assert.equal(mock.calls.length, 7)
  assert.deepEqual(mock.unknown, [])
  cases.push(
    '403 on the first interactive conversation → no retries or fallback calls, two samples skipped',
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
    timeout: 45,
    gatewayPort: invalid.port,
  }
  for (const mode of ['exec', 'thread']) {
    const raw = await execute({ ...opts, mode }, bin, abort.signal)
    const report = await summarize(raw, { ...opts, mode })
    assert.equal(report.status, 'failed')
    assert.equal(report.calibrated, false)
    assert.equal(report.used, 0)
    assert.match(report.rows[0].error, /整数不足/)
    assert.doesNotMatch(JSON.stringify(report), /3, 5, 7/)
  }
  assert.equal(invalid.calls.length, 2)
  cases.push('invalid numerical reply → no verdict, no automatic retry')
} finally {
  invalid.close()
}

for (const mode of ['exec', 'thread']) {
  const hanging = await mockGateway({ hold: true })
  const abort = new AbortController()
  try {
    const job = execute(
      { mode, route: GROUP, effort: 'low', count: 3, timeout: 45, gatewayPort: hanging.port },
      bin,
      abort.signal,
    )
    const expectedError = assert.rejects(job, /已取消/)
    const limit = Date.now() + 30000
    while (!hanging.calls.length && Date.now() < limit) await wait(100)
    const t = Date.now()
    abort.abort()
    await expectedError
    assert.equal(hanging.calls.length, 1)
    assert.equal(hanging.calls[0].pin, undefined)
    assert.equal(hanging.calls[0].model, GROUP)
    assert.ok(Date.now() - t < 15000, 'cancel must stop sampler promptly')
    cases.push('cancel in-flight ' + mode + ' run → no extra samples')
  } finally {
    abort.abort()
    hanging.close()
  }
}
assert.deepEqual(
  [...(await running())].filter((x) => !initial.has(x)),
  [],
  'temporary homes must be removed',
)
console.log([bin.nodeVersion, 'Codex ' + bin.codexVersion, ...cases, 'temporary homes cleared'].join('\n✓ '))
