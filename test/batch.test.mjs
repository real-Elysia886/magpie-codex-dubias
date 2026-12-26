import test from 'node:test'
import assert from 'node:assert/strict'
import { buildCatalog, selectTarget } from '../src/gateway.mjs'
import { planBatch, MAX_BATCH } from '../src/jobs.mjs'
import { ROUTE, GROUP, PIN } from './mock.mjs'

const MODELS = [
  { id: ROUTE, reasoning_levels: ['low', 'high', 'max'] },
  { id: 'relay-test/gpt-5-codex', reasoning_levels: ['low'] },
  { id: 'relay-next/gpt-6.3-astra', reasoning_levels: ['low', 'high'] },
  { id: 'second/gpt-6.2-sol', reasoning_levels: ['low'] },
  { id: GROUP, label: '测试分组 · routing group', reasoning_levels: ['low', 'high'] },
]
const ACCOUNTS = [
  {
    provider: 'relay-test',
    providerName: 'Relay Test',
    pin: PIN,
    label: '第一个密钥',
    on: true,
    models: ['gpt-6.3-astra'],
  },
  {
    provider: 'relay-test',
    providerName: 'Relay Test',
    pin: 'relay-test/sample-02',
    label: '第二个密钥',
    on: true,
    models: ['gpt-6.3-astra', 'gpt-5-codex'],
  },
  {
    provider: 'relay-test',
    providerName: 'Relay Test',
    pin: 'relay-test/off',
    label: '已禁用',
    on: false,
    models: ['gpt-6.3-astra'],
  },
  {
    provider: 'relay-next',
    providerName: 'Relay Next',
    pin: 'relay-next/sample-01',
    label: '另一站',
    on: true,
    models: ['gpt-6.3-astra'],
  },
  {
    provider: 'second',
    providerName: 'Second Relay',
    pin: 'second/sample-01',
    label: '测试二',
    on: true,
    models: ['gpt-6.2-sol'],
  },
]
const source = buildCatalog(MODELS, ACCOUNTS)

test('catalog exposes providers and detected GPT models without groups, pins or account labels', () => {
  assert.deepEqual(
    source.view.providers.map((p) => [p.id, p.name, p.models]),
    [
      ['relay-test', 'Relay Test', [ROUTE, 'relay-test/gpt-5-codex']],
      ['relay-next', 'Relay Next', ['relay-next/gpt-6.3-astra']],
      ['second', 'Second Relay', ['second/gpt-6.2-sol']],
    ],
  )
  const group = source.view.routes.find((r) => r.id === GROUP)
  assert.equal(group.group, true)
  assert.equal(group.providerName, '')
  assert.ok(source.view.providers.every((p) => p.models.every((id) => !id.startsWith('group/'))))
  assert.equal(source.view.routes.find((r) => r.id === ROUTE).providerName, 'Relay Test')
  const raw = JSON.stringify(source.view)
  assert.doesNotMatch(raw, /sample-01|relay-test\/sample-02|relay-test\/off/)
  const policy = selectTarget({ route: ROUTE, expected: 'gpt-6.3-astra' }, source, 3425)
  assert.equal(policy.pin, '')
  assert.equal(policy.accountRef, '')
})

test('provider display names reject email, secret-like values and fall back safely', () => {
  const built = buildCatalog(
    [
      { id: 'p1/gpt-6-astra', reasoning_levels: ['low', 'high'] },
      { id: 'p2/gpt-6.2-sol', reasoning_levels: ['low'] },
      { id: 'p3/gpt-5.4', reasoning_levels: ['low'] },
      { id: 'p4/gpt-6.3-astra', reasoning_levels: ['low'] },
      { id: 'p5/gpt-6-astra', reasoning_levels: ['low'] },
      { id: 'auto/gpt-6-astra', reasoning_levels: ['low'] },
      { id: GROUP, reasoning_levels: ['low'] },
    ],
    [
      { provider: 'p1', providerName: '供应商甲', pin: 'p1/a', on: true, models: ['gpt-6-astra'] },
      { provider: 'p2', providerName: 'supplier@example.com', pin: 'p2/a', on: true, models: ['gpt-6.2-sol'] },
      { provider: 'p3', providerName: '供应商甲', pin: 'p3/a', on: true, models: ['gpt-5.4'] },
      { provider: 'p4', providerName: 'sk-abcdefghijklmnop', pin: 'p4/a', on: true, models: ['gpt-6.3-astra'] },
      { provider: 'p5', providerName: 'abcdefghijklmnop', pin: 'p5/a', on: true, models: ['gpt-6-astra'] },
    ],
  )
  assert.deepEqual(
    built.view.providers.map((p) => [p.id, p.name]),
    [
      ['p1', '供应商甲'],
      ['p2', 'p2'],
      ['p3', '供应商甲'],
      ['p4', 'p4'],
      ['p5', 'p5'],
    ],
  )
  for (const route of built.view.routes)
    assert.doesNotMatch(route.providerName, /@|sk-abcdef|abcdefghijklmnop/)
  assert.equal(built.view.routes.find((r) => r.id.startsWith('auto/')).providerName, '')
})

test('batch plan validates every target, dedupes by route/account/effort and propagates concurrency', () => {
  const accounts = source.view.routes.find((r) => r.id === ROUTE).accounts
  assert.equal(accounts.length, 2)
  const items = [
    { route: ROUTE, account: accounts[0].id, expected: 'gpt-6.3-astra', effort: 'low' },
    { route: ROUTE, account: accounts[1].id, expected: 'gpt-6.3-astra', effort: 'low' },
    { route: ROUTE, expected: 'gpt-6.3-astra', effort: 'low' },
    { route: ROUTE, expected: 'gpt-6.3-astra', effort: 'high' },
    { route: 'relay-test/gpt-5-codex', expected: 'gpt-5-codex', effort: 'low' },
    { route: 'relay-next/gpt-6.3-astra', expected: 'gpt-6.3-astra', effort: 'high' },
    { route: 'second/gpt-6.2-sol', expected: 'gpt-6.2-sol', effort: 'low', count: 2, timeout: 300 },
  ]
  const planned = planBatch({ items, concurrency: 4 }, source, 3425)
  assert.equal(planned.length, items.length)
  assert.ok(planned.every((t) => t.mode === 'thread' && t.concurrency === 4 && t.group === false))
  assert.equal(planned[0].pin, PIN)
  assert.notEqual(planned[0].accountRef, planned[0].pin)
  assert.equal(planned[6].count, 2)
  assert.equal(planned[6].timeout, 300)
  const defaults = planBatch({ items: [items[0]] }, source, 3425)
  assert.equal(defaults[0].concurrency, 3)
  assert.throws(
    () => planBatch({ items: [items[0]], concurrency: 7 }, source, 3425),
    /同时对话数应为 1 至 6 的整数/,
  )
  for (const bad of [null, [], {}, { items: [] }, { items: [items[0]], extra: true }])
    assert.throws(() => planBatch(bad, source, 3425), /每批请选择 1 至 20 个目标/)
  assert.throws(
    () => planBatch({ items: Array.from({ length: MAX_BATCH + 1 }, () => ({ ...items[0] })) }, source, 3425),
    /每批请选择 1 至 20 个目标/,
  )
})

test('batch target errors identify the item and reject groups, exec, wrong models and embedded concurrency', () => {
  const base = { route: ROUTE, expected: 'gpt-6.3-astra', effort: 'low' }
  const expectError = (body, pattern) =>
    assert.throws(() => planBatch(body, source, 3425), (e) => pattern.test(e.message))
  expectError({ items: [null] }, /第 1 项无法执行。不支持的检测参数/)
  expectError({ items: [[]] }, /第 1 项无法执行。不支持的检测参数/)
  expectError({ items: [{ ...base, concurrency: 2 }] }, /第 1 项无法执行。并发数请在批量请求中统一设置/)
  expectError({ items: [base, { ...base }] }, /第 2 项无法执行。重复目标，请移除后再开始/)
  expectError({ items: [{ ...base, mode: 'exec' }] }, /第 1 项无法执行。仅支持 Codex 桌面端/)
  expectError({ items: [{ ...base, route: GROUP }] }, /第 1 项无法执行。请选择具体供应商和检测到的 GPT 型号/)
  expectError({ items: [{ ...base, expected: 'gpt-6.2-sol' }] }, /第 1 项无法执行。标称型号必须是/)
  expectError({ items: [{ ...base, expected: 'claude' }] }, /第 1 项无法执行。请选择所选供应商检测到的 GPT 型号/)
  expectError({ items: [{ ...base, extra: 1 }] }, /第 1 项无法执行。不支持的检测参数/)
  expectError(
    { items: [base, { ...base, route: 'second/gpt-6.2-sol', expected: 'gpt-6.2-sol', timeout: 10 }] },
    /第 2 项无法执行。请检查样本数/,
  )
  for (const concurrency of [0, 7, 1.5, '2', null])
    expectError({ items: [base], concurrency }, /同时对话数应为 1 至 6 的整数/)
})
