import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { randomBytes, createHash } from 'node:crypto'
import { once } from 'node:events'
import {
  getLibrary,
  localGatewayPort,
  DEFAULT_PORT,
  port,
  PLUGIN_VERSION,
  DEFAULT_CONCURRENCY,
  MAX_CONCURRENCY,
} from './config.mjs'
import { catalog, selectTarget } from './gateway.mjs'
import { runtime, execute, CheckError } from './runner.mjs'
import { summarize, DISPLAY_THRESHOLD } from './report.mjs'

import { createLibraryManager, publicLibrary } from './library.mjs'
import { startJob, planBatch, MAX_BATCH } from './jobs.mjs'
import { openHistory, historyRoot } from './history.mjs'

async function readBody(req, limit = 4096) {
  const chunks = []
  let n = 0
  for await (const chunk of req) {
    n += chunk.length
    if (n > limit) throw new CheckError('请求内容过长。')
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString())
  } catch {
    throw new CheckError('请求格式有误。')
  }
}
function publicMessage(error) {
  return error instanceof CheckError
    ? error.message
    : '本地检测服务异常，请检查依赖、可执行文件与临时目录权限。'
}
function json(res, status, object) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(object))
}
function uiOrigin(origin, host) {
  return (
    !origin ||
    origin === 'null' ||
    origin === 'http://' + host ||
    origin === 'http://wails.localhost' ||
    origin === 'wails://localhost'
  )
}

// During an overlap between Magpie's interactive host and its short-lived CLI host,
// only the host for the same installation and settings may share a listener.
export function serviceId(options) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        PLUGIN_VERSION,
        import.meta.url,
        getLibrary().version,
        options.autoCheckUpdates !== false,
        localGatewayPort(options.gatewayPort),
        options.codexPath || '',
        options.nodePath || '',
      ]),
    )
    .digest('hex')
}

export async function startService(options = {}, deps = {}) {
  const gatewayPort = localGatewayPort(options.gatewayPort)
  const listenPort = options.port === 0 ? 0 : port(options.port, DEFAULT_PORT)
  if (listenPort === gatewayPort) throw new CheckError('插件端口不能与 Magpie 网关端口相同。')
  const token = randomBytes(32).toString('hex')
  const identity = serviceId(options)
  const libraries = deps.libraries || (await createLibraryManager())
  const assets = new Map()
  for (const [name, mime] of [
    ['index.html', 'text/html'],
    ['app.js', 'text/javascript'],
    ['heading.js', 'text/javascript'],
    ['style.css', 'text/css'],
    ['icon.svg', 'image/svg+xml'],
  ]) {
    const dir = name === 'icon.svg' ? 'page' : 'ui'
    const content = await readFile(new URL('../' + dir + '/' + name, import.meta.url), 'utf8')
    assets.set('/' + name, {
      mime,
      body: name === 'index.html' ? content.replace('__SESSION__', token) : content,
    })
  }
  assets.set('/', assets.get('/index.html'))
  const getRuntime = deps.runtime || runtime
  const run = deps.execute || execute
  const load = deps.catalog || catalog
  const report = deps.summarize || summarize
  const storeRoot = deps.historyRoot ?? (listenPort && !deps.demo ? historyRoot : null)
  const { state, persist } = await openHistory(storeRoot, listenPort)
  let busy,
    editing,
    updating,
    closing = false
  const updateInfo = () => ({
    library: publicLibrary(libraries.current()),
    updates: libraries.status(),
    updating: !!updating,
  })
  const server = createServer(async (req, res) => {
    const host = '127.0.0.1:' + server.address()?.port
    const origin = req.headers.origin
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('Cache-Control', 'no-store')
    if (
      ![host, host.replace('127.0.0.1', 'localhost')].includes(req.headers.host) ||
      !uiOrigin(origin, req.headers.host)
    ) {
      return json(res, 403, { error: '仅供本机 Magpie 页面使用。' })
    }
    try {
      const path = new URL(req.url, 'http://' + host).pathname
      const isPage = path === '/' || path === '/index.html'
      // Magpie uses sandbox="allow-scripts". Its frame has an opaque Origin. Do not grant CORS
      // on the HTML holding the page nonce, even to null origins. Every API read/write checks it.
      if (!isPage && origin) {
        res.setHeader('Access-Control-Allow-Origin', origin)
        res.setHeader('Vary', 'Origin')
      }
      if (req.method === 'OPTIONS' && path.startsWith('/api/')) {
        res.writeHead(204, {
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
          'Access-Control-Allow-Headers': 'X-Dubias-Session, X-Dubias-Bank, Content-Type',
          'Access-Control-Max-Age': '600',
        })
        return res.end()
      }
      if (req.method === 'GET' && assets.has(path)) {
        if (isPage) {
          const local = 'http://' + req.headers.host
          res.setHeader(
            'Content-Security-Policy',
            "default-src 'none'; script-src 'self' " +
              local +
              "; style-src 'self' " +
              local +
              "; img-src 'self' " +
              local +
              "; connect-src 'self' " +
              local +
              "; frame-ancestors 'self' http://127.0.0.1:* http://localhost:* http://wails.localhost https://wails.localhost wails://localhost; base-uri 'none'; form-action 'none'",
          )
        }
        const { mime, body } = assets.get(path)
        res.writeHead(200, { 'Content-Type': mime + '; charset=utf-8' })
        return res.end(body)
      }
      if (req.method === 'GET' && path === '/api/health')
        return json(res, 200, {
          service: 'magpie-codex-dubias',
          version: PLUGIN_VERSION,
          transport: 'codex-app-server',
          identity,
        })
      if (req.headers['x-dubias-session'] !== token) return json(res, 403, { error: '页面已过期，请刷新。' })
      if (req.method === 'GET' && path === '/api/bootstrap') {
        const result = {
          gatewayPort,
          pluginVersion: PLUGIN_VERSION,
          ...updateInfo(),
          maxBatch: MAX_BATCH,
          defaultConcurrency: DEFAULT_CONCURRENCY,
          maxConcurrency: MAX_CONCURRENCY,
          autoCheckUpdates: options.autoCheckUpdates !== false && !deps.demo,
          threshold: DISPLAY_THRESHOLD,
          routes: [],
          issues: [],
          demo: deps.demo === true,
        }
        await Promise.all([
          load(gatewayPort)
            .then((source) => Object.assign(result, source.view))
            .catch((e) => result.issues.push(publicMessage(e))),
          getRuntime(options)
            .then(({ nodeVersion, codexVersion }) => Object.assign(result, { nodeVersion, codexVersion }))
            .catch((e) => result.issues.push(publicMessage(e))),
        ])
        return json(res, 200, { ...result, ...state })
      }
      if (req.method === 'GET' && path === '/api/state') return json(res, 200, state)
      if (req.method === 'POST') {
        if (!/^application\/json\b/i.test(req.headers['content-type'] || ''))
          return json(res, 415, { error: '需要 JSON。' })
        const input = await readBody(req, path === '/api/batch' ? 32768 : 4096)
        if (path === '/api/library/check') {
          if (!updating) await libraries.check(input?.force === true)
          return json(res, 200, updateInfo())
        }
        if (path === '/api/library/update' || path === '/api/library/restore') {
          if (closing || busy || updating)
            return json(res, 409, { error: '检测或更新正在进行，请稍后再试。' })
          const restore = path === '/api/library/restore'
          if (!input?.version || (restore && input.version !== libraries.current().version))
            throw new CheckError('参考库状态已变化，请刷新页面。')
          updating = restore
            ? libraries.restore()
            : getRuntime(options).then((bin) => libraries.update(input.version, bin.node))
          try {
            await updating
          } finally {
            updating = null
          }
          return json(res, 200, updateInfo())
        }
        if (path === '/api/run' || path === '/api/batch') {
          if (closing || busy || updating || editing) return json(res, 409, { error: '检测或更新正在进行。' })
          const [source, bin] = await Promise.all([load(gatewayPort), getRuntime(options)])
          const batch = path === '/api/batch'
          const targets = batch
            ? planBatch(input, source, gatewayPort)
            : [selectTarget(input, source, gatewayPort)]
          const bank = libraries.current()
          if (req.headers['x-dubias-bank'] && req.headers['x-dubias-bank'] !== bank.version)
            return json(res, 409, { error: '参考库已变化，请刷新后重新确认。' })
          if (closing || busy || updating || editing || res.destroyed)
            return json(res, 409, { error: '已有检测在执行，或连接已关闭。' })
          const job = startJob({
            state,
            targets,
            items: batch ? input.items : null,
            bin,
            bank,
            run,
            report,
            load,
            publicMessage,
            persist,
          })
          busy = job
          job.done.then(
            () => {
              busy = null
            },
            () => {
              busy = null
            },
          )
          return json(res, 202, job.active)
        }
        if (path === '/api/cancel') {
          if (!busy || input?.id !== state.active?.id) return json(res, 409, { error: '这次检测已结束。' })
          state.active.stopping = true
          busy.controller.abort()
          return json(res, 202, { stopping: true })
        }
        if (path === '/api/clear' || path === '/api/history/remove') {
          if (busy || editing || closing) return json(res, 409, { error: '请等待检测或保存结束。' })
          const one = path === '/api/history/remove'
          const item = one && state.history.find((h) => h.id === input?.id)
          if (one && !item) return json(res, 404, { error: '未找到这条记录，请刷新。' })
          const next = one ? state.history.filter((h) => h !== item) : []
          editing = persist(next)
          try {
            if (!(await editing))
              return json(res, 500, { error: '未能删除本机记录。原记录仍保留，请检查文件权限。' })
            if (!one || item.batchId === state.batch?.id) state.batch = null
            state.history = next
            return json(res, 200, { ok: true })
          } finally {
            editing = null
          }
        }
      }
      json(res, 404, { error: '未知请求。' })
    } catch (e) {
      json(res, e instanceof CheckError ? 400 : 500, { error: publicMessage(e) })
    }
  })
  server.requestTimeout = 15000
  server.listen(listenPort, '127.0.0.1')
  await once(server, 'listening')
  const url = 'http://127.0.0.1:' + server.address().port + '/'
  return {
    url,
    async close() {
      if (closing) return
      closing = true
      const done = busy?.done
      busy?.controller.abort()
      const closed = new Promise((resolve) => server.close(resolve))
      server.closeAllConnections?.()
      await Promise.allSettled([closed, done, updating, editing])
    },
  }
}
