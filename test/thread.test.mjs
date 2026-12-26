import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse } from 'smol-toml'
import { checkThread } from '../src/thread.mjs'
import { generateChallenges } from '../src/challenges.mjs'
import {
  getLibrary,
  desktopClient,
  makeConfig,
  DESKTOP_CLIENT,
  DESKTOP_BUILD_FALLBACK,
} from '../src/config.mjs'
import { validateThreadScore, classifyError } from '../src/runner.mjs'
import { summarize } from '../src/report.mjs'
import { ROUTE, GROUP, CLIENT_RESTRICTION } from './mock.mjs'

const opts = { route: ROUTE, effort: 'medium', mode: 'thread', count: 3, expected: 'gpt-6.3-astra' }
const bank = getLibrary()
test('fresh app-server conversations require isolated tools, no history, exact route and distinct sessions', () => {
  const create = (patch = {}, rp = {}) => ({
    model: ROUTE,
    modelProvider: 'magpie',
    reasoningEffort: 'medium',
    isolatedDynamicTools: true,
    ...rp,
    thread: {
      id: 'thread_1234567',
      sessionId: 'session_123456789',
      model: ROUTE,
      modelProvider: 'magpie',
      ephemeral: true,
      turns: [],
      ...patch,
    },
  })
  const seen = new Set()
  assert.equal(checkThread(create(), opts, seen), true)
  assert.equal(checkThread(create({ id: 'thread_7654321' }), opts, seen), false)
  assert.equal(checkThread(create({ sessionId: 'session_987654321' }), opts, seen), false)
  for (const patch of [
    { ephemeral: false },
    { path: 'C:/thread.jsonl' },
    { parentThreadId: 'parent_123' },
    { turns: [{}] },
    { model: GROUP },
    { sessionId: null },
  ])
    assert.equal(checkThread(create(patch), opts, new Set()), false)
  for (const patch of [
    { model: 'other/gpt-6' },
    { modelProvider: 'other' },
    { reasoningEffort: 'low' },
    { isolatedDynamicTools: false },
  ])
    assert.equal(checkThread(create({}, patch), opts, new Set()), false)
})

test('prompt generator matches the pinned Dubias module and returns independent challenges', () => {
  const source = (path) => readFileSync(new URL(path, import.meta.url), 'utf8').replaceAll('\r', '')
  const upstream = source('../node_modules/lmfpd/bin/fpd-hyeq2036.js')
    .split('// shared/challenge-browser.js')[1]
    .split('// shared/detect-run.ts')[0]
    .trim()
  assert.ok(source('../src/challenges.mjs').includes(upstream))
  for (const count of [1, 2, 3]) {
    const probes = generateChallenges(count)
    assert.equal(new Set(probes.map((p) => p.id)).size, count)
    assert.equal(new Set(probes.map((p) => p.expected_count)).size, count)
    assert.ok(
      probes.every((p) => p.expected_count >= 292 && p.expected_count <= 332 && p.prompt.includes('355')),
    )
  }
})

test('offline thread score must match answer text, counts, and reference bank', () => {
  const outputs = [
    { text: '247, 83, 319, 156', expected_count: 312 },
    { text: '', expected_count: 314 },
  ]
  const make = () => ({
    schema: 'fpd-detection-v1',
    cancelled: false,
    bank: { reference_sha256: bank.hash, models: bank.count },
    rounds: [
      {
        samples: [
          { state: 'failed', rawText: outputs[0].text, expectedCount: 312 },
          { state: 'failed', rawText: '', expectedCount: 314 },
        ],
      },
    ],
  })
  assert.doesNotThrow(() => validateThreadScore(make(), outputs, bank, 0))
  for (const mutate of [
    (r) => {
      r.rounds[0].samples[0].rawText = 'changed'
    },
    (r) => {
      r.bank.reference_sha256 = 'changed'
    },
    (r) => {
      r.request = { transport: 'api' }
    },
    (r) => {
      r.rounds[0].samples[1].state = 'complete'
    },
    (r) => {
      r.rounds[0].samples.pop()
    },
  ]) {
    const changed = make()
    mutate(changed)
    assert.throws(() => validateThreadScore(changed, outputs, bank, 0))
  }
})

test('interactive desktop failure is attributed to the correct mode without unsafe text or false claims', () => {
  const denial = classifyError('unexpected status 403 Forbidden: ' + CLIENT_RESTRICTION, null, 'thread')
  assert.equal(denial.code, 'interactive-client-only')
  assert.match(denial.detail, /桌面端/)
  assert.match(denial.detail, /仍被拒绝/)
  assert.doesNotMatch(denial.detail, /RELAY-TEST|codex exec/)
  for (const code of ['thread-release', 'thread-isolation', 'thread-protocol'])
    assert.equal(classifyError(code, null, 'thread').code, code)
})

test('desktop client identity uses the installed Codex app build, never the CLI version', () => {
  const root = mkdtempSync(join(tmpdir(), 'dubias-desktop-'))
  try {
    const resources = join(root, 'resources')
    const exe = join(resources, 'codex.exe')
    const home = join(root, 'home')
    mkdirSync(resources, { recursive: true })
    mkdirSync(home)
    writeFileSync(
      join(resources, 'owl-app.ini'),
      '[Owl]\nUserDataDirectoryName=Codex\nAppVersion=26.1231.7\n',
    )
    const env = { XDG_CONFIG_HOME: join(root, 'empty-config') }
    assert.deepEqual(desktopClient(exe, '0.180.0-alpha.5.1', env, home), {
      name: DESKTOP_CLIENT,
      title: DESKTOP_CLIENT,
      version: '26.1231.7',
    })
    // Plain CLI install: Magpie's record of the same Codex release supplies the app build.
    const bin = join(root, 'bin')
    const cli = join(bin, 'codex.exe')
    const cfg = join(root, 'xdg', 'magpie')
    mkdirSync(bin)
    mkdirSync(cfg, { recursive: true })
    writeFileSync(cli, '')
    const xdg = { XDG_CONFIG_HOME: join(root, 'xdg') }
    writeFileSync(
      join(cfg, 'codex-app.json'),
      JSON.stringify({ version: '0.180.0-alpha.5.1', build: '26.1201.42' }),
    )
    assert.equal(desktopClient(cli, '0.180.0-alpha.5.1', xdg, home).version, '26.1201.42')
    // A record of another release is ignored; so is anything that is not a desktop build.
    writeFileSync(join(cfg, 'codex-app.json'), JSON.stringify({ version: '0.179.0', build: '26.1101.1' }))
    assert.equal(desktopClient(cli, '0.180.0-alpha.5.1', xdg, home).version, DESKTOP_BUILD_FALLBACK)
    assert.equal(desktopClient(cli, '0.180.0-alpha.5.1', {}, home).version, DESKTOP_BUILD_FALLBACK)
    writeFileSync(join(resources, 'owl-app.ini'), 'AppVersion=../not-a-build\n')
    assert.equal(desktopClient(exe, '0.180.0-alpha.5.1', env, home).version, DESKTOP_BUILD_FALLBACK)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('interactive mode sends the desktop version and routing hint headers only through its isolated config', () => {
  const headers = (cfg) => parse(cfg).model_providers.magpie.http_headers
  const version = '0.180.0-alpha.5.1'
  const thread = headers(makeConfig({ ...opts, pin: '', gatewayPort: 3413, codexVersion: version }))
  assert.equal(thread.version, version)
  assert.equal(thread['x-codex-routing-hint'], 'model=' + ROUTE)
  for (const patch of [{ mode: 'exec' }, { codexVersion: '0.180.0\nX-Injected: yes' }]) {
    const other = headers(
      makeConfig({ ...opts, pin: '', gatewayPort: 3413, codexVersion: version, ...patch }),
    )
    assert.equal(other.version, undefined)
  }
  const exec = headers(makeConfig({ ...opts, mode: 'exec', pin: '', gatewayPort: 3413, codexVersion: version }))
  assert.equal(exec.version, undefined)
  assert.equal(exec['x-codex-routing-hint'], undefined)
  const unicode = headers(
    makeConfig({
      ...opts,
      pin: '',
      gatewayPort: 3413,
      route: '中国/gpt-5.5',
      codexVersion: version,
    }),
  )
  assert.equal(unicode.version, version)
  assert.equal(unicode['x-codex-routing-hint'], undefined)
})

test('unverified release or repeated session suppresses calibrated ranking', async () => {
  const analysis = {
    results: [{ model: opts.expected, probability: 0.99 }],
    used_outputs: 3,
    decision: 'model',
    probability_status: 'reference_calibrated',
    probability_scope: 'reference-closed-set',
  }
  for (const patch of [{ released: false }, { transportSessionId: 'sample_001' }]) {
    const samples = [1, 2, 3].map((id) => ({
      state: 'complete',
      text: '1,2',
      released: true,
      transportSessionId: 'sample_00' + id,
    }))
    Object.assign(samples[2], patch)
    const out = await summarize(
      { sampling: { transport: 'codex-app-server' }, rounds: [{ analysis, samples }] },
      opts,
      undefined,
      async () => ({ model: ROUTE }),
    )
    assert.equal(out.calibrated, false)
    assert.equal(out.status, 'unverified')
    assert.equal(out.candidates[0].probability, null)
  }
})
