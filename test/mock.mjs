import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { gunzipSync, zstdDecompressSync } from 'node:zlib'
export const { outputs } = JSON.parse(readFileSync(new URL('./fixtures/dubias-gpt.json', import.meta.url)))
export const ROUTE = 'relay-test/gpt-6.3-astra'
export const PIN = 'relay-test/sample-01'
export const GROUP = 'group/100'
export const CLIENT_RESTRICTION =
  'RELAY-TEST: 本站 OpenAI 模型仅支持最新官方交互式编程客户端使用，请升级客户端至最新版本后重试'
export const routes = [
  GROUP,
  ROUTE,
  'second/gpt-6.2-sol',
  'other/claude-sonnet',
  'other/gemini-lite',
  'relay-test/gpt-5-codex',
]
export async function mockGateway({ hold = false, delay = 0, invalid = false, multi = false } = {}) {
  const behavior = { denial: null, requireDesktop: false }
  const calls = [],
    sessions = new Map(),
    unknown = [],
    requests = []
  let active = 0,
    peakActive = 0
  const srv = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    requests.push(url.pathname)
    function json(obj, code = 200) {
      res.writeHead(code, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(obj))
    }
    if (url.pathname === '/v1/models' && req.method === 'GET')
      return json({
        data: routes.map((id) => ({
          id,
          magpie_label: id === GROUP ? '测试分组 · routing group' : id,
          reasoning_levels: ['low', 'high', 'max'],
        })),
      })
    if (url.pathname === '/v1/magpie/accounts' && req.method === 'GET')
      return json({
        data: [
          {
            provider: 'relay-test',
            providerName: 'Relay Test',
            pin: PIN,
            label: '测试密钥',
            on: true,
            models: ['gpt-6.3-astra'],
          },
          ...(multi
            ? [
                {
                  provider: 'relay-test',
                  providerName: 'Relay Test',
                  pin: 'relay-test/sample-02',
                  label: '第二账号',
                  on: true,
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
              ]
            : []),
          {
            provider: 'relay-test',
            providerName: 'Relay Test',
            pin: 'relay-test/off',
            label: '已禁用',
            on: false,
            models: ['gpt-6.3-astra'],
          },
          {
            provider: 'second',
            providerName: 'Second Relay',
            pin: 'second/unused',
            label: '测试二',
            on: true,
            models: ['gpt-6.2-sol'],
          },
        ],
      })
    if (url.pathname === '/v1/magpie/route' && req.method === 'GET') {
      const session = url.searchParams.get('session')
      return json({ session, route: sessions.get(session) })
    }
    if (url.pathname !== '/v1/responses' || req.method !== 'POST') {
      unknown.push([req.method, url.pathname])
      return json({ error: { message: 'Mock endpoint not implemented' } }, 404)
    }
    active++
    peakActive = Math.max(peakActive, active)
    let released = false,
      call = null
    const release = () => {
      if (released) return
      released = true
      active--
      if (call) call.finishedAt = Date.now()
    }
    res.once('finish', release)
    res.once('close', release)
    const chunks = []
    for await (const b of req) chunks.push(b)
    let buffer = Buffer.concat(chunks)
    if (req.headers['content-encoding'] === 'gzip') buffer = gunzipSync(buffer)
    if (req.headers['content-encoding'] === 'zstd') buffer = zstdDecompressSync(buffer)
    const body = JSON.parse(buffer),
      model = body.model,
      session = req.headers.session_id || req.headers['session-id']
    const pin = req.headers['x-magpie-account']
    const text = invalid ? '3, 5, 7' : outputs[calls.length % 3].text
    const userAgent = req.headers['user-agent'] || '',
      originator = req.headers.originator || '',
      version = req.headers.version || ''
    // What the official Codex Desktop client sends on every turn.
    const desktop =
      originator === 'Codex Desktop' &&
      !!version &&
      userAgent.startsWith('Codex Desktop/' + version + ' ')
    let turnSource = ''
    try {
      turnSource = JSON.parse(req.headers['x-codex-turn-metadata'] || '{}').thread_source || ''
    } catch {}
    call = {
      model,
      pin,
      session,
      effort: body.reasoning?.effort,
      auth: !!req.headers.authorization,
      tools: (body.tools || []).map((t) => t.name || t.type),
      length: buffer.length,
      stream: body.stream,
      challenge: JSON.stringify(body.input).includes('355'),
      agent: /codex/i.test(userAgent),
      desktop,
      originator,
      userAgent,
      version,
      routingHint: req.headers['x-codex-routing-hint'] || '',
      turnSource,
      bodyOriginator: body.client_metadata?.originator || '',
      startedAt: Date.now(),
      finishedAt: null,
      activeAtStart: active,
    }
    calls.push(call)
    if (hold) return
    if (delay) await new Promise((resolve) => setTimeout(resolve, delay))
    const resolved = model === GROUP ? ROUTE : model
    const chosen =
      typeof behavior.denial === 'function'
        ? behavior.denial({ model, pin, session, headers: req.headers })
        : behavior.denial
    const denial =
      chosen ||
      (behavior.requireDesktop && !desktop
        ? { status: 403, type: 'permission_error', message: CLIENT_RESTRICTION }
        : null)
    const status = denial?.status ?? 200
    sessions.set(session, {
      model: resolved,
      asked: model,
      served: denial ? '' : resolved.split('/').at(-1),
      done: true,
      status,
      tries: [{ model: resolved, status, account: pin || PIN, done: true }],
    })
    if (denial) return json({ error: { type: denial.type, message: denial.message } }, status)
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
    const id = 'resp_' + randomUUID(),
      msg = 'msg_' + randomUUID()
    let sequence = 0
    function send(type, data) {
      res.write(
        'event: ' +
          type +
          '\ndata: ' +
          JSON.stringify({ type, sequence_number: sequence++, ...data }) +
          '\n\n',
      )
    }
    const response = {
      id,
      object: 'response',
      created_at: Math.floor(Date.now() / 1000),
      status: 'in_progress',
      model,
      output: [],
    }
    const item = { type: 'message', role: 'assistant', id: msg, status: 'in_progress', content: [] }
    const part = { type: 'output_text', text: '', annotations: [] }
    send('response.created', { response })
    send('response.output_item.added', { output_index: 0, item })
    const pos = { item_id: msg, output_index: 0, content_index: 0 }
    send('response.content_part.added', { ...pos, part })
    send('response.output_text.delta', { ...pos, delta: text })
    send('response.output_text.done', { ...pos, text })
    send('response.content_part.done', { ...pos, part: { ...part, text } })
    const done = { ...item, status: 'completed', content: [{ ...part, text }] }
    send('response.output_item.done', { output_index: 0, item: done })
    send('response.completed', {
      response: {
        ...response,
        status: 'completed',
        output: [done],
        usage: { input_tokens: 200, output_tokens: 500, total_tokens: 700 },
      },
    })
    res.end()
  })
  srv.listen(0, '127.0.0.1')
  await once(srv, 'listening')
  return {
    port: srv.address().port,
    calls,
    sessions,
    unknown,
    requests,
    behavior,
    get active() {
      return active
    },
    get peakActive() {
      return peakActive
    },
    close: () => {
      srv.close()
      srv.closeAllConnections()
    },
  }
}
