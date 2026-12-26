// Optional integration with Magpie's own host (from a Magpie source checkout) and its bundled Bun.
// Run with: node test/host-smoke.mjs <bun> <magpie/internal/plugin/host.js> [target directory]
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { mockGateway, ROUTE } from './mock.mjs'
import { childEnvironment } from '../src/config.mjs'
const [bun, host, root = '.'] = process.argv.slice(2)
if (!bun || !host) throw new Error('Pass Bun and Magpie host.js paths.')
const target = resolve(root)
const mock = await mockGateway()
const temp = await mkdtemp(join(tmpdir(), 'dubias-host-test-'))
const probe = createServer()
probe.listen(0, '127.0.0.1')
await once(probe, 'listening')
const port = probe.address().port
await new Promise((resolve) => probe.close(resolve))
const service = 'http://127.0.0.1:' + port
const proc = spawn(bun, ['run', '--preload', join(dirname(host), 'opens.js'), host], {
  cwd: temp,
  windowsHide: true,
  env: { ...childEnvironment(temp), LOCALAPPDATA: temp, MAGPIE_ADDR: '127.0.0.1:' + mock.port },
  stdio: ['pipe', 'pipe', 'inherit'],
})
const closed = once(proc, 'close')
const lines = createInterface({ input: proc.stdout })
const loaded = new Promise((resolve, reject) => {
  lines.on('line', (s) => {
    const message = JSON.parse(s)
    if (message.id === 1) resolve(message)
  })
  proc.once('close', () => reject(new Error('Magpie host exited before init')))
})
const limit = AbortSignal.timeout(18000)
try {
  const params = {
    directory: temp,
    authPath: join(temp, 'empty.json'),
    plugins: [{ spec: target, target, path: true, options: { port } }],
  }
  proc.stdin.write(JSON.stringify({ id: 1, method: 'init', params }) + '\n')
  const reply = await Promise.race([
    loaded,
    once(limit, 'abort').then(() => {
      throw new Error('Magpie host init timeout')
    }),
  ])
  assert.ok(!reply.error, reply.error?.message)
  assert.ok(
    reply.result.plugins.find((p) => p.spec === target && !p.error),
    JSON.stringify(reply.result.plugins).slice(0, 300),
  )
  const html = await fetch(service).then((r) => r.text())
  const token = html.match(/name="dubias-session" content="([a-f0-9]{64})"/)[1]
  const api = async (path, body) => {
    const res = await fetch(service + '/api/' + path, {
      method: body ? 'POST' : 'GET',
      headers: { 'X-Dubias-Session': token, Origin: 'null', 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(25000),
    })
    assert.ok(res.ok, 'API ' + path + ' failed with HTTP ' + res.status)
    return res.json()
  }
  const data = await api('bootstrap')
  assert.equal(data.gatewayPort, mock.port)
  assert.deepEqual(mock.requests.slice().sort(), ['/v1/magpie/accounts', '/v1/models'])
  assert.deepEqual(data.issues, [])
  assert.equal(mock.calls.length, 0)
  const r = data.routes.find((x) => x.id === ROUTE)
  assert.ok(r)
  const job = await api('run', {
    route: ROUTE,
    account: r.accounts[0].id,
    expected: r.model,
    count: 1,
    timeout: 45,
    effort: 'low',
  })
  const stop = Date.now() + 60000
  let status = await api('state')
  while (status.active && Date.now() < stop) {
    await wait(180)
    status = await api('state')
  }
  const out = status.history[0]
  assert.equal(job.id, out.id)
  assert.equal(out.status, 'partial', JSON.stringify(out))
  assert.equal(out.rows[0].trace.pinOK, true)
  assert.equal(mock.calls.length, 1)
  console.log(
    '✓ Magpie host.js → Bun plugin → Node lmfpd → native Codex → local fixture. Account verified; one sample, no probability.',
  )
} finally {
  lines.close()
  proc.stdin.end()
  const timer = setTimeout(() => proc.kill(), 4000)
  await closed
  clearTimeout(timer)
  mock.close()
  await rm(temp, { force: true, recursive: true, maxRetries: 5, retryDelay: 150 })
}
