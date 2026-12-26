// Optional Windows integration. Only a fresh Magpie config and a dummy local provider are used.
// node test/magpie-e2e.mjs <path/to/magpie.com> <path/to/magpie-bun.exe>
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline/promises'
import { createServer } from 'node:net'
import { promisify } from 'node:util'
import { setTimeout as wait } from 'node:timers/promises'
import { mkdtemp, rm, mkdir, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, resolve, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { childEnvironment, findCodex, findExecutable } from '../src/config.mjs'
import { mockGateway, ROUTE, CLIENT_RESTRICTION } from './mock.mjs'

const [consolePath, bunPath, mode] = process.argv.slice(2)
if (process.platform !== 'win32' || !consolePath || !bunPath)
  throw new Error('Requires Windows, magpie.com and Magpie Bun.')
const native = await findCodex()
const node = findExecutable('node')
assert.ok(native && node)
const command = resolve(consolePath),
  bun = resolve(bunPath)
const folder = fileURLToPath(new URL('../', import.meta.url))
const target = resolve(folder)
const root = await mkdtemp(join(tmpdir(), 'dubias-magpie-'))
const mock = await mockGateway()
let running, closed
async function freePort() {
  const s = createServer()
  s.listen(0, '127.0.0.1')
  await once(s, 'listening')
  const p = s.address().port
  await new Promise((resolve) => s.close(resolve))
  return p
}
const [gatewayPort, webPort, pagePort] = await Promise.all([freePort(), freePort(), freePort()])
assert.equal(new Set([gatewayPort, webPort, pagePort]).size, 3)
const local = (port) => '127.0.0.1:' + port
const base = (port) => 'http://' + local(port)
const dirs = {
  USERPROFILE: 'home',
  HOME: 'home',
  APPDATA: 'roaming',
  LOCALAPPDATA: 'local',
  CODEX_HOME: 'codex',
  XDG_CONFIG_HOME: 'config',
  XDG_CACHE_HOME: 'cache',
  XDG_DATA_HOME: 'data',
  XDG_STATE_HOME: 'state',
  TMP: 'tmp',
  TEMP: 'tmp',
  TMPDIR: 'tmp',
}
const env = {
  ...childEnvironment(root),
  MAGPIE_ADDR: local(gatewayPort),
  MAGPIE_BUN: bun,
  MAGPIE_NO_ACCOUNTS: '1',
}
for (const [key, sub] of Object.entries(dirs)) {
  env[key] = join(root, sub)
  await mkdir(env[key], { recursive: true })
}
const procOptions = { windowsHide: true, env, cwd: root }
const cli = async (...args) => {
  const { stdout } = await promisify(execFile)(command, args, {
    ...procOptions,
    timeout: 45000,
    encoding: 'utf8',
  })
  return stdout
}
async function ready(url) {
  const end = Date.now() + 45000
  while (Date.now() < end) {
    if (running.exitCode != null) throw new Error('Isolated Magpie exited with code ' + running.exitCode)
    try {
      const r = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(3500) })
      if (r.ok) return r
    } catch {}
    await wait(250)
  }
  throw new Error('Isolated Magpie did not answer ' + url)
}
try {
  // Refuse to modify a profile unless Magpie confirms both isolated directories.
  const paths = await cli('data')
  assert.ok(paths.includes(env.XDG_CONFIG_HOME) && paths.includes(env.XDG_CACHE_HOME))
  const model = ROUTE.split('/').at(-1)
  await cli(
    'provider',
    'add',
    'Relay Test',
    'responses=' + base(mock.port) + '/v1',
    'models=' + model,
    'key=local-dummy',
    'list=off',
  )
  await cli('group', 'add', 'Test Group', 'models=' + ROUTE)
  await cli('plugin', 'add', target)
  await cli(
    'plugin',
    'options',
    target,
    JSON.stringify({ port: pagePort, nodePath: node, codexPath: native }),
  )
  // Use this profile's desktop executable with its documented command, and no browser launch.
  running = spawn(join(dirname(command), 'magpie.exe'), ['serve', '--web=' + local(webPort)], {
    ...procOptions,
    stdio: mode === '--browser' ? ['ignore', 'inherit', 'inherit'] : 'ignore',
  })
  closed = once(running, 'close')
  const list = await ready(base(gatewayPort) + '/v1/models').then((r) => r.json())
  assert.ok(
    list.data.some((m) => m.id === ROUTE),
    'Dummy provider missing from isolated Magpie',
  )
  const page = await ready(base(pagePort) + '/').then((r) => r.text())
  const token = page.match(/name="dubias-session" content="([a-f0-9]{64})"/)[1]
  const api = async (path, body) => {
    const res = await fetch(base(pagePort) + '/api/' + path, {
      method: body ? 'POST' : 'GET',
      headers: { 'X-Dubias-Session': token, Origin: 'null', 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30000),
    })
    const data = await res.json()
    assert.ok(res.ok, data.error)
    return data
  }
  const catalog = await api('bootstrap')
  assert.deepEqual(catalog.issues, [])
  assert.equal(catalog.gatewayPort, gatewayPort)
  const single = catalog.routes.find((r) => r.id === ROUTE),
    group = catalog.routes.find((r) => r.id.startsWith('group/'))
  assert.equal(single.accounts.length, 1)
  assert.ok(group)
  assert.ok(
    catalog.providers.some((p) => p.id === 'relay-test' && p.models.includes(ROUTE)),
    JSON.stringify(catalog.providers),
  )
  assert.ok(catalog.providers.every((p) => p.models.every((id) => !id.startsWith('group/'))))
  assert.ok(!catalog.providers.some((p) => p.id === group.id || p.models.includes(group.id)))
  assert.equal(mock.calls.length, 0)
  console.log(
    '✓ Real Magpie loaded the local plugin, only read the catalog, and found the dummy provider, key and detected GPT model.',
  )
  const groupReply = await fetch(base(pagePort) + '/api/run', {
    method: 'POST',
    headers: {
      'X-Dubias-Session': token,
      Origin: 'null',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      route: group.id,
      expected: model,
      count: 1,
      timeout: 45,
      effort: 'low',
      concurrency: 1,
    }),
  })
  assert.equal(groupReply.status, 400)
  assert.match((await groupReply.json()).error, /请选择具体供应商和检测到的 GPT 型号/)
  assert.equal(mock.calls.length, 0)
  if (mode === '--browser') {
    const readline = createInterface({ input: process.stdin, output: process.stdout })
    try {
      await readline.question(
        'Isolated Magpie, simulated relay: ' + base(webPort) + '/   Press Enter to finish. ',
      )
    } finally {
      readline.close()
    }
    console.log('Local fixture calls from UI: ' + mock.calls.length)
  } else await verifyRuns()
  async function verifyRuns() {
    async function run(route, account, count, concurrency = 1) {
      const job = await api('run', {
        route,
        account,
        expected: model,
        count,
        timeout: 45,
        effort: 'low',
        concurrency,
      })
      const end = Date.now() + 180000
      let state = await api('state')
      while (state.active && Date.now() < end) {
        await wait(250)
        state = await api('state')
      }
      const out = state.history[0]
      assert.equal(out.id, job.id)
      assert.equal(job.mode, 'thread')
      assert.equal(job.concurrency, concurrency)
      assert.equal(out.mode, 'thread')
      assert.equal(out.transport, 'codex-app-server', JSON.stringify(out))
      return out
    }
    const full = await run(ROUTE, single.accounts[0].id, 3, 3)
    assert.equal(
      full.status,
      'match',
      JSON.stringify({ result: full.title, rows: full.rows, requests: mock.requests }),
    )
    assert.equal(full.used, 3)
    assert.equal(full.attempted, 3)
    assert.equal(full.released, 3)
    assert.ok(full.rows.every((r) => r.trace?.pinOK && r.trace.model === ROUTE && r.released))
    assert.equal(mock.calls.length, 3)
    assert.ok(mock.calls.every((c) => c.model === model && c.pin === undefined && c.challenge && c.auth))
    console.log(
      '✓ Three concurrent native Codex Desktop conversations via the actual Magpie gateway. Magpie stripped the account pin and verified all three traces.',
    )
    mock.behavior.denial = { status: 403, type: 'permission_error', message: CLIENT_RESTRICTION }
    const denied = await run(ROUTE, single.accounts[0].id, 3, 1)
    assert.equal(denied.status, 'failed', JSON.stringify(denied))
    assert.equal(denied.title, '上游限制了客户端')
    assert.equal(denied.used, 0)
    assert.equal(denied.attempted, 1)
    assert.equal(denied.released, 1)
    assert.equal(denied.rows.length, 1)
    assert.equal(denied.rows[0].state, 'failed')
    assert.equal(denied.rows[0].errorCode, 'interactive-client-only')
    assert.equal(denied.rows[0].httpStatus, 403)
    assert.equal(denied.rows[0].trace?.model, ROUTE)
    assert.equal(denied.rows[0].trace?.pinOK, true)
    assert.equal(denied.rows[0].trace?.matchedRoute, false)
    assert.equal(denied.rows[0].trace?.asked, ROUTE)
    assert.ok(denied.warnings.some((w) => w.includes('2 条未发起')))
    assert.equal(mock.calls.length, 4)
    assert.equal(mock.calls[3].desktop, true)
    assert.equal(mock.calls[3].originator, 'Codex Desktop')
    assert.doesNotMatch(JSON.stringify(denied), /RELAY-TEST|codex exec/)
    console.log(
      '✓ Desktop chat via Magpie at concurrency 1: 403 identified as interactive client restriction, confirmed route and pin, one release, two unsent probes.',
    )
    mock.behavior.denial = null
    // The relay now rejects anything that is not the Codex Desktop client. Only Magpie's
    // pass-through of originator, User-Agent and Version lets the desktop conversation through.
    mock.behavior.requireDesktop = true
    const chats = await run(ROUTE, single.accounts[0].id, 3, 3)
    assert.equal(chats.status, 'match', JSON.stringify(chats))
    assert.equal(chats.sessionCount, 3)
    assert.equal(chats.released, 3)
    assert.equal(chats.used, 3)
    assert.match(chats.desktopBuild, /^\d{1,4}\.\d{1,6}\.\d{1,8}$/)
    assert.ok(chats.rows.every((r) => r.trace?.pinOK && r.trace.model === ROUTE && r.released))
    assert.equal(mock.calls.length, 7)
    assert.ok(
      mock.calls
        .slice(-3)
        .every(
          (c) =>
            c.model === model &&
            !c.pin &&
            c.challenge &&
            c.auth &&
            c.tools.length === 0 &&
            c.desktop &&
            c.originator === 'Codex Desktop' &&
            c.version &&
            c.userAgent.startsWith('Codex Desktop/' + c.version + ' ') &&
            c.routingHint === 'model=' + ROUTE &&
            c.turnSource === 'user' &&
            c.bodyOriginator === 'Codex Desktop',
        ),
    )
    mock.behavior.requireDesktop = false
    console.log(
      '✓ Three concurrent desktop-identity ephemeral conversations in real Magpie → desktop-only relay accepted, three pinned routes, three releases and cleanup, local Dubias ranking.',
    )
    const state=await api('state')
    assert.equal(state.historyWarning,'')
    assert.equal(state.persistent,true)
    const file=join(env.LOCALAPPDATA,'magpie-codex-dubias','history','reports-'+pagePort+'.json')
    const disk=await readFile(file,'utf8')
    const saved=JSON.parse(disk).reports
    assert.equal(saved.length,3)
    assert.equal(saved[0].id,chats.id)
    assert.equal(saved[0].started,chats.started)
    assert.deepEqual(saved[0].candidates,chats.candidates)
    assert.equal(saved[1].rows[0].httpStatus,403)
    assert.doesNotMatch(disk,/local-dummy|RELAY-TEST|transportSessionId|accountTag/)
    assert.ok(mock.calls.every(c=>!c.session || !disk.includes(c.session)))
    await api('history/remove',{id:chats.id})
    assert.equal(JSON.parse(await readFile(file,'utf8')).reports.length,2)
    await api('clear',{})
    await assert.rejects(readFile(file),{code:'ENOENT'})
    assert.equal(mock.calls.length,7)
    console.log('✓ Three timestamped reports on disk; single removal and clear persisted. No more samples sent.')
  }
} finally {
  if (running) {
    running.kill()
    await closed
  }
  mock.close()
  await rm(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 150 })
}
