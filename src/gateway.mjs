import { createHash } from 'node:crypto'
import http from 'node:http'
import {
  currentRoute,
  groupRoute,
  safeRoute,
  modelOf,
  isGPT,
  port,
  EFFORTS,
  DEFAULT_CONCURRENCY,
  MAX_CONCURRENCY,
} from './config.mjs'
import { CheckError } from './runner.mjs'

const clean = (s) =>
  typeof s === 'string'
    ? s
        .replace(/[\x00-\x1f\x7f]/g, '')
        .trim()
        .slice(0, 150)
    : ''
const tag = (pin) => createHash('sha256').update(pin).digest('hex').slice(0, 16)

async function readLocal(gatewayPort, path, signal, timeout = 12000) {
  const limit = AbortSignal.timeout(timeout)
  const res = await new Promise((resolve, reject) => {
    const req = http.get(
      'http://127.0.0.1:' + port(gatewayPort) + '/v1/' + path,
      {
        signal: signal ? AbortSignal.any([limit, signal]) : limit,
        agent: false,
      },
      resolve,
    )
    req.once('error', reject)
  })
  if (res.statusCode !== 200) {
    res.destroy()
    throw new CheckError('Magpie 网关返回 HTTP ' + res.statusCode + '，请检查本机访问权限。')
  }
  let bytes = 0
  const chunks = []
  for await (const next of res) {
    bytes += next.length
    if (bytes > 8 * 1024 * 1024) throw new CheckError('网关目录过大，请缩小模型范围。')
    chunks.push(next)
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

// Keys and login IDs stay on the server. The UI selects accounts using a short opaque reference.
export function buildCatalog(models, accounts, current = '') {
  const routeMap = new Map(),
    pins = new Map(),
    providerNames = new Map()
  for (const a of accounts || []) {
    const provider = typeof a?.provider === 'string' ? a.provider : ''
    if (!provider || providerNames.has(provider)) continue
    const name = clean(a.providerName)
    if (name && !/@|\*|^sk-|^key-|^[a-z0-9_-]{16,}$/i.test(name)) providerNames.set(provider, name)
  }
  function add(id, label, levels) {
    if (!safeRoute(id) || routeMap.has(id)) return
    if (id.startsWith('group/') && /claude|gemini|deepseek|qwen|grok/i.test(id + ' ' + label)) return
    const group = groupRoute(id)
    const provider = group ? '' : id.split('/')[0]
    const efforts = EFFORTS.filter((v) => Array.isArray(levels) && levels.includes(v))
    routeMap.set(id, {
      id,
      label: clean(label) || id,
      group,
      provider,
      providerName: group ? '' : providerNames.get(provider) || provider,
      model: isGPT(modelOf(id)) ? modelOf(id) : '',
      efforts: efforts.length ? efforts : EFFORTS,
      accounts: [],
    })
  }
  for (const m of models) add(m?.id, m?.magpie_label || m?.display_name || m?.name, m?.reasoning_levels)
  for (const a of accounts || []) {
    if (
      a?.on !== true ||
      typeof a.pin !== 'string' ||
      !a.pin.startsWith(a.provider + '/') ||
      a.pin.length > 400 ||
      /[\x00-\x1f\x7f]/.test(a.pin)
    )
      continue
    const id = tag(a.pin)
    const listed = Array.isArray(a.models) ? a.models.filter((x) => typeof x === 'string') : []
    for (const m of listed) {
      const full = isGPT(m) ? a.provider + '/' + m : m
      if (full.startsWith(a.provider + '/') && isGPT(modelOf(full))) add(full, full)
    }
    for (const r of routeMap.values()) {
      if (
        r.group ||
        r.provider !== a.provider ||
        (listed.length && !listed.includes(r.model) && !listed.includes(r.id))
      )
        continue
      const n = r.accounts.length + 1
      let label = clean(a.label)
      if (!label || /@|\*|^sk-|^key-|^[a-z0-9_-]{16,}$/i.test(label))
        label = (a.kind === 'account' ? '账号 ' : '密钥 ') + n
      r.accounts.push({ id, label: label + ' · ' + id.slice(0, 4) })
      pins.set(id, a.pin)
    }
  }
  const routes = [...routeMap.values()]
  const providerMap = new Map()
  for (const r of routes) {
    if (r.group || !r.provider || !r.model) continue
    let provider = providerMap.get(r.provider)
    if (!provider) {
      provider = { id: r.provider, name: r.providerName || r.provider, models: [] }
      providerMap.set(r.provider, provider)
    }
    if (!provider.models.includes(r.id)) provider.models.push(r.id)
  }
  const providers = [...providerMap.values()]
  return {
    view: { routes, providers, current: routeMap.has(current) ? current : '', hasAccounts: !!accounts },
    pins,
  }
}

export async function catalog(gatewayPort, signal) {
  try {
    const [models, accounts] = await Promise.all([
      readLocal(gatewayPort, 'models', signal),
      readLocal(gatewayPort, 'magpie/accounts?models=1', signal).catch(() => null),
    ])
    if (!Array.isArray(models?.data)) throw new CheckError('网关未返回有效模型目录。')
    return buildCatalog(
      models.data,
      Array.isArray(accounts?.data) ? accounts.data : null,
      currentRoute(gatewayPort),
    )
  } catch (e) {
    if (e instanceof CheckError) throw e
    throw new CheckError('连不上本机 Magpie 网关，请检查 Magpie 是否运行以及 gatewayPort 设置。')
  }
}

export function selectTarget(input, source, gatewayPort) {
  if (
    !input ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    Object.keys(input).some(
      (k) =>
        !['route', 'account', 'expected', 'count', 'effort', 'timeout', 'mode', 'concurrency'].includes(k),
    )
  ) {
    throw new CheckError('不支持的检测参数。')
  }
  const {
    route,
    account = '',
    expected,
    count = 3,
    effort = 'low',
    timeout = 180,
    mode = 'thread',
    concurrency = DEFAULT_CONCURRENCY,
  } = input
  if (mode !== 'thread') throw new CheckError('仅支持 Codex 桌面端交互对话检测。')
  const r = source.view.routes.find((row) => row.id === route)
  if (!r) throw new CheckError('路由不在本机 GPT 列表中，请刷新。')
  if (r.group) throw new CheckError('请选择具体供应商和检测到的 GPT 型号。')
  if (!isGPT(expected)) throw new CheckError('请选择所选供应商检测到的 GPT 型号。')
  if (!r.model || r.model.toLowerCase() !== expected.toLowerCase())
    throw new CheckError('标称型号必须是该供应商检测到的 GPT 型号。')
  if (
    !r.efforts.includes(effort) ||
    ![1, 2, 3].includes(count) ||
    !Number.isInteger(timeout) ||
    timeout < 30 ||
    timeout > 600 ||
    !Number.isInteger(concurrency) ||
    concurrency < 1 ||
    concurrency > MAX_CONCURRENCY
  ) {
    throw new CheckError('请检查样本数、推理强度、同时对话数和单条时限。')
  }
  const ref = r.accounts.find((a) => a.id === account)
  if (typeof account !== 'string' || (account && (!ref || !source.pins.has(account))))
    throw new CheckError('所选账号不属于该路由，或已被停用。')
  return {
    route,
    mode: 'thread',
    expected: expected.toLowerCase(),
    count,
    effort,
    timeout,
    concurrency,
    gatewayPort,
    pin: account ? source.pins.get(account) : '',
    accountRef: ref?.id || '',
    group: false,
  }
}

export async function routeTrace(opts, sample, signal) {
  const id = sample.transportSessionId
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{8,100}$/.test(id)) return null
  try {
    const reply = await readLocal(
      opts.gatewayPort,
      'magpie/route?session=' + encodeURIComponent(id),
      signal,
      2500,
    )
    const r = reply?.route
    const successful = Number.isInteger(r?.status) && r.status >= 200 && r.status < 300
    const failed = Number.isInteger(r?.status) && r.status >= 400 && r.status < 600
    if (
      !r ||
      reply.session !== id ||
      r.kind ||
      !r.done ||
      (!successful && (!failed || sample.state !== 'failed')) ||
      !clean(r.model) ||
      !clean(r.asked)
    )
      return null
    const attempts = Array.isArray(r.tries) ? r.tries : []
    const last = attempts.at(-1)
    const account = typeof last?.account === 'string' ? last.account : ''
    return {
      model: clean(r.model),
      served: clean(r.served),
      wire: clean(last?.wire),
      asked: clean(r.asked),
      effort: clean(r.effort),
      httpStatus: r.status,
      matchedRoute: successful,
      tries: attempts.length,
      accountTag: account ? tag(account) : '',
      pinOK: opts.pin && account ? opts.pin === account : null,
    }
  } catch {
    return null
  }
}
