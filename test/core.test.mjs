import test from 'node:test'
import assert from 'node:assert/strict'
import { parse } from 'smol-toml'
import { readFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import {
  isGPT,
  safeRoute,
  makeConfig,
  localGatewayPort,
  getLibrary,
  childEnvironment,
} from '../src/config.mjs'
import { buildArgs, describeError, classifyError, validateReport } from '../src/runner.mjs'
import { buildCatalog, selectTarget } from '../src/gateway.mjs'
import { summarize, referenceId, anomalousDistribution } from '../src/report.mjs'
import { GROUP, ROUTE, PIN } from './mock.mjs'

const options = {
  route: ROUTE,
  expected: 'gpt-6.3-astra',
  effort: 'low',
  pin: PIN,
  gatewayPort: 3413,
  count: 3,
  timeout: 180,
}
const trace = { model: ROUTE, asked: ROUTE, accountTag: 'local-only', pinOK: true, served: options.expected }
const bank = getLibrary()
const file = fileURLToPath(new URL('./fixtures/dubias-gpt.json', import.meta.url))
const report = JSON.parse(
  execFileSync(process.execPath, [bank.entry, '--input', file, '--no-update-check', '--json'], {
    encoding: 'utf8',
    timeout: 20000,
  }),
)
const result = async ({ opts = {}, traces, edit } = {}) => {
  const data = structuredClone(report)
  if (edit) edit(data.rounds[0])
  let i = 0
  return summarize(data, { ...options, ...opts }, undefined, async () => (traces ? traces[i++] : trace))
}

test('plugin metadata points to packaged files and a loopback page service', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url)))
  assert.equal(pkg.magpie.page.service.port, 37651)
  assert.deepEqual(pkg.magpie.permissions, [])
  assert.equal(pkg.dependencies.lmfpd, bank.version)
  for (const f of [
    pkg.main,
    pkg.magpie.page.file,
    pkg.magpie.page.icon,
    'page/boot.js',
    'ui/index.html',
    'ui/app.js',
    'ui/style.css',
  ])
    assert.ok(readFileSync(new URL('../' + f, import.meta.url)).length > 20)
})

test('GPT only. No off-catalog route, combined target, control character or image model', () => {
  assert.ok(isGPT('gpt-5.4-mini'))
  for (const v of ['gpt-image-1', 'deepseek', 'gpt-6\n', 'provider/gpt-6', 'gpt-6,gpt-5', 'gpt-6 --parallel'])
    assert.ok(!isGPT(v))
  for (const v of [GROUP, ROUTE, 'auto/gpt-6.3-astra', '中国/gpt-5.5']) assert.ok(safeRoute(v))
  for (const v of ['group/gpt-5,foo', 'auto/claude-4', '-m/gpt-6', 'x/gemini', 'http://foo/gpt-6'])
    assert.ok(!safeRoute(v))
})

test('gateway always local with valid port', () => {
  assert.equal(localGatewayPort('', '127.0.0.1:8123'), 8123)
  assert.equal(localGatewayPort('', undefined), localGatewayPort(undefined, process.env.MAGPIE_ADDR))
  assert.equal(localGatewayPort(null, ''), 3425)
  assert.equal(localGatewayPort(8000, 'localhost:6000'), 8000)
  assert.throws(() => localGatewayPort('', 'example.com:9000'))
  assert.throws(() => localGatewayPort(65536))
})

test('Codex config is derived from allowlisted fields only. No inherited secrets', () => {
  const c = parse(makeConfig(options))
  const p = c.model_providers.magpie
  assert.equal(p.base_url, 'http://127.0.0.1:3413/v1')
  assert.equal(p.requires_openai_auth, false)
  assert.equal(p.http_headers['X-Magpie-Account'], PIN)
  assert.equal(c.features.shell_tool, false)
  assert.equal(c.history.persistence, 'none')
  assert.equal(c.sandbox_mode, 'read-only')
  const unicode = parse(makeConfig({ ...options, pin: 'relay-test/测试 1' }))
  assert.equal(
    decodeURIComponent(unicode.model_providers.magpie.http_headers['X-Magpie-Account']),
    'relay-test/测试 1',
  )
  assert.throws(() => makeConfig({ ...options, route: GROUP }))
  assert.throws(() => makeConfig({ ...options, pin: PIN + '\nOther' }))
  const env = childEnvironment('/isolated')
  for (const key of [
    'OPENAI_API_KEY',
    'MAGPIE_KEY',
    'NODE_OPTIONS',
    'CODEX_INTERNAL_ORIGINATOR_OVERRIDE',
    'HTTP_PROXY',
    'CODEX_SESSION_ID',
  ])
    assert.equal(env[key], undefined)
  assert.equal(env.CODEX_HOME, '/isolated')
})

test('only one Codex CLI target with no retries or endpoint options', () => {
  const args = buildArgs(options, { codex: 'C:/Program Files/Codex/codex.exe' })
  assert.equal(args[1], '--codex-cli')
  assert.equal(args[2], '--codex-cli-path')
  assert.equal(args[args.indexOf('--model') + 1], ROUTE)
  assert.equal(args[args.indexOf('--retries') + 1], '0')
  assert.equal(args[args.indexOf('--parallel') + 1], '1')
  assert.ok(!args.some((x) => /api-key|base-url|api-url/.test(x)))
  assert.throws(() => buildArgs({ ...options, count: 4 }, { codex: 'codex' }))
  assert.throws(() => buildArgs({ ...options, route: 'group/foo,other' }, { codex: 'codex' }))
})

test('local catalog separates approved accounts by provider and does not return account pins', () => {
  const a = {
    provider: 'relay-test',
    pin: PIN,
    on: true,
    label: 'abc@example.com',
    models: [options.expected],
  }
  const source = buildCatalog(
    [
      { id: GROUP },
      { id: ROUTE, reasoning_levels: ['high'] },
      { id: 'other/gemini-lite' },
      { id: 'auto/claude-haiku' },
    ],
    [a, { ...a, on: false, pin: 'relay-test/off' }, { ...a, provider: 'other', pin: 'relay-test/bad' }],
    GROUP,
  )
  const { routes, current } = source.view
  assert.equal(current, GROUP)
  assert.equal(routes.length, 2)
  assert.equal(routes[0].accounts.length, 0)
  assert.equal(routes[1].accounts.length, 1)
  assert.doesNotMatch(JSON.stringify(source.view), /sample-01|@example/)
  const request = {
    route: ROUTE,
    account: routes[1].accounts[0].id,
    expected: options.expected,
    effort: 'high',
  }
  assert.equal(selectTarget(request, source, 3425).pin, PIN)
  for (const overrides of [
    { account: PIN },
    { route: GROUP },
    { route: 'unknown/gpt-6' },
    { codexPath: 'invalid' },
    { effort: 'low' },
    { count: '3' },
    { timeout: 601 },
    { expected: 'claude' },
    { gatewayPort: 8080 },
    { route: ROUTE + ',others' },
  ]) {
    assert.throws(() => selectTarget({ ...request, ...overrides }, source, 3425))
  }
})

test('genuine FPD offline scoring of official holdout yields known candidate', async () => {
  const r = await result()
  assert.equal(r.status, 'match')
  assert.equal(r.calibrated, true)
  assert.equal(r.rank, 1)
  assert.equal(r.candidates[0].model, options.expected)
  assert.equal(r.used, 3)
  assert.equal(r.rows[0].trace.account, 1)
  assert.doesNotMatch(
    JSON.stringify(r),
    /local-only|rawText|transportSessionId|sample-01|challenge|previousAttempts/,
  )
})

test('Dubias anomalous minimum warning replaces a high-confidence verdict and uses only the scored run', async () => {
  for (const s of ['199,355', '200,20,290', '0,356', '没有整数', '12、88；下一段 220、282', ''])
    assert.equal(anomalousDistribution(s), false, s)
  for (const s of [
    '200,355',
    '220,280,340,0,499',
    '1 到 355，答案是 200, 301, 212',
    '200、250；下一段 1、99',
  ])
    assert.equal(anomalousDistribution(s), true, s)
  const r = await result({
    edit: (round) => {
      round.samples[1].text = '提示中有 1 到 355。' + Array(120).fill('200,301,212').join(',')
    },
  })
  assert.equal(r.calibrated, false)
  assert.equal(r.status, 'uncertain')
  assert.equal(r.title, '样本分布异常')
  assert.ok(r.rows[1].anomalous)
  assert.ok(r.candidates.length > 0 && r.candidates.every((x) => x.probability === null))
  assert.match(r.warnings.join(' '), /第 2 条/)
  assert.doesNotMatch(JSON.stringify(r), /200,301,212/)
})

test('live detector must confirm native CLI transport and the complete requested configuration', () => {
  const r = structuredClone(report)
  r.request = {
    transport: 'codex-cli',
    model: options.route,
    effort: options.effort,
    count: options.count,
    parallel: 1,
    repeat: 1,
    retries: 0,
    timeout_seconds: options.timeout,
    tokenizer: false,
    image: false,
  }
  validateReport(r, options, bank, 0)
  for (const changes of [
    { transport: 'api' },
    { model: 'another/gpt-6' },
    { effort: 'high' },
    { count: 1 },
    { parallel: 3 },
    { repeat: 2 },
    { retries: 1 },
    { timeout_seconds: 0 },
    { tokenizer: true },
    { image: true },
  ]) {
    assert.throws(() => validateReport({ ...r, request: { ...r.request, ...changes } }, options, bank, 0))
  }
  assert.throws(() => validateReport(report, options, bank, 0))
  assert.throws(() => validateReport(r, options, { ...bank, hash: 'unknown' }, 0))
  assert.throws(() => validateReport(r, options, bank, 5))
})

test('a live match needs three independent CLI sessions, never exports the source thread IDs', async () => {
  const r = structuredClone(report)
  r.request = { transport: 'codex-cli' }
  const result = () => summarize(r, options, undefined, async () => trace)
  assert.equal((await result()).status, 'unverified')
  for (const sample of r.rounds[0].samples) sample.transportSessionId = 'duplicate-id'
  const dupe = await result()
  assert.equal(dupe.sessionCount, 1)
  assert.equal(dupe.status, 'unverified')
  assert.equal(dupe.calibrated, false)
  r.rounds[0].samples.forEach((s, i) => (s.transportSessionId = 'unique-session-' + i))
  const ok = await result()
  assert.equal(ok.status, 'match')
  assert.equal(ok.sessionCount, 3)
  assert.doesNotMatch(JSON.stringify(ok), /unique-session/)
})

test('provider model aliases and a different reasoning level are visible separately from the ranking', async () => {
  const override = { ...trace, served: 'gpt-6.3-astra-2026-12', wire: 'internal/model', effort: 'max' }
  const r = await result({ traces: [override, override, override] })
  assert.equal(r.warnings.length, 3)
  assert.equal(r.status, 'match')
  assert.equal(r.status, 'match')
  assert.equal((await result({ traces: [trace, { ...trace, accountTag: '' }, trace] })).status, 'unverified')
  const member = { ...trace, asked: GROUP, pinOK: null }
  const group = { route: GROUP, group: true, pin: '' }
  assert.equal((await result({ opts: group, traces: [member, member, member] })).status, 'match')
  assert.equal(
    (await result({ opts: { ...group, expected: 'gpt-6.2-sol' }, traces: [member, member, member] })).status,
    'route',
  )
})

test('an enabled account may advertise IDs either with or without the provider prefix', () => {
  const source = buildCatalog(
    [],
    [
      {
        provider: 'relay-test',
        pin: PIN,
        on: true,
        models: [ROUTE, 'gpt-4o', 'foreign/gpt-5.4', 'gemini-3'],
      },
    ],
  )
  assert.deepEqual(
    source.view.routes.map((r) => r.id),
    [ROUTE, 'relay-test/gpt-4o'],
  )
  const account = source.view.routes[0].accounts[0].id
  const target = selectTarget({ route: ROUTE, account, expected: 'gpt-6.3-astra' }, source, 3425)
  assert.equal(target.accountRef, account)
  assert.notEqual(target.accountRef, target.pin)
})

test('a different first candidate is a discrepancy. Names are never matched by substring', async () => {
  for (const expected of ['gpt-6.2-sol', 'gpt-5.6-luna']) {
    const r = await result({ opts: { expected } })
    assert.equal(r.status, 'different')
    assert.ok(r.rank > 1)
    assert.ok(r.candidates.some((c) => c.model === expected))
  }
  for (const expected of ['gpt-6.3', 'gpt-6.3-astra-mini', 'gpt-5-codex', 'gpt-6']) {
    assert.equal((await result({ opts: { expected } })).status, 'unknown')
  }
  assert.equal(referenceId('gpt-6.1-sol'), 'gpt-6-astra')
  assert.equal(
    (
      await result({
        opts: { expected: 'gpt-6.1-sol' },
        edit: (r) => {
          r.analysis.results[0].model = 'gpt-6-astra'
        },
      })
    ).status,
    'shared',
  )
})

test('detect mixtures, pin conflict, missing route or unverified account conservatively', async () => {
  for (const change of [{ accountTag: 'different' }, { served: 'other' }, { model: 'b/gpt-6.3-astra' }]) {
    assert.equal((await result({ traces: [trace, trace, { ...trace, ...change }] })).status, 'mixed')
  }
  assert.equal((await result({ traces: [trace, null, trace] })).status, 'unverified')
  assert.equal((await result({ traces: [trace, { ...trace, pinOK: null }, trace] })).status, 'unverified')
  assert.equal((await result({ traces: [trace, { ...trace, pinOK: false }, trace] })).status, 'route')
})

test('HTTP errors disclose a safe, specific diagnosis', () => {
  const detail = 'unexpected status 403 Forbidden: RELAY-TEST: 本站 OpenAI 模型仅支持最新官方交互式编程客户端使用，请升级客户端至最新版本后重试, url: http://127.0.0.1:3425/v1/responses'
  assert.equal(classifyError(detail).httpStatus, 403)
  assert.equal(classifyError(detail).code, 'interactive-client-only')
  assert.match(classifyError(detail).detail, /非交互式 codex exec/)
  assert.doesNotMatch(classifyError(detail).detail, /RELAY-TEST|127\.0\.0\.1/)
  assert.equal(classifyError('request failed', 429).httpStatus, 429)
  assert.equal(classifyError('request failed', 403).code, '')
})

test('partial, unavailable calibration, weak ranking and invalid sequences cannot assert a match', async () => {
  const partial = await result({
    edit: (r) => {
      r.samples.pop()
      r.analysis.used_outputs = 2
      r.analysis.decision = 'partial'
    },
  })
  assert.equal(partial.status, 'partial')
  assert.ok(partial.candidates.every((c) => c.probability == null))
  assert.equal(
    (
      await result({
        edit: (r) => {
          r.analysis.results[0].probability = 0.6
        },
      })
    ).status,
    'uncertain',
  )
  assert.equal(
    (
      await result({
        edit: (r) => {
          r.analysis.probability_status = 'unavailable'
        },
      })
    ).status,
    'uncertain',
  )
  assert.equal(
    (
      await result({
        edit: (r) => {
          r.analysis.decision = 'not_model'
          r.analysis.results = []
        },
      })
    ).status,
    'inconclusive',
  )
  assert.equal(
    (
      await result({
        edit: (r) => {
          delete r.analysis
          r.samples.forEach((s) => {
            s.state = 'failed'
            s.error = '429 sk-example'
          })
        },
      })
    ).status,
    'failed',
  )
  assert.doesNotMatch(describeError('401 Authorization: sk-example'), /sk-example/)
})

test('a client restriction stops before judging a model and hides misleading hints', async () => {
  const raw = structuredClone(report)
  for (const sample of raw.rounds[0].samples) {
    sample.state = 'failed'
    sample.error = 'unexpected status 403 Forbidden: RELAY-TEST: 本站 OpenAI 模型仅支持最新官方交互式编程客户端使用，请升级客户端至最新版本后重试'
    sample.transportSessionId = 'thread_123456789'
  }
  raw.rounds[0].analysis.used_outputs = 0
  raw.rounds[0].analysis.results = []
  raw.rounds[0].analysis.decision = 'unscorable'
  const unavailable = await summarize(raw, options, undefined, async () => ({
    model: ROUTE,
    asked: ROUTE,
    httpStatus: 403,
    matchedRoute: false,
    accountTag: 'local-only',
    pinOK: true,
  }))
  assert.equal(unavailable.title, '上游限制了客户端')
  assert.match(unavailable.detail, /无法判断模型/)
  assert.equal(unavailable.used, 0)
  assert.ok(unavailable.rows.every((row) => row.httpStatus === 403))
  assert.ok(unavailable.rows.every((row) => row.trace?.pinOK === true))
  assert.ok(!unavailable.warnings.some((warning) => warning.includes('推理强度')))
})
