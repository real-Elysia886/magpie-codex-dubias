import { serviceId, startService } from './src/service.mjs'
import { port, DEFAULT_PORT } from './src/config.mjs'

async function acquire(options) {
  const p = port(options.port, DEFAULT_PORT)
  const url = 'http://127.0.0.1:' + p + '/'
  let owned,
    closed = false,
    checking = false,
    timer
  async function check() {
    if (owned || closed || checking) return
    checking = true
    try {
      try {
        owned = await startService({ ...options, port: p })
      } catch (error) {
        if (error.code !== 'EADDRINUSE') throw error
        let peer
        try {
          const r = await fetch(url + 'api/health', { signal: AbortSignal.timeout(1500), redirect: 'error' })
          if (r.ok && Number(r.headers.get('content-length') || 0) < 4096) peer = await r.json()
        } catch {}
        if (peer?.service !== 'magpie-codex-dubias' || peer.identity !== serviceId(options)) {
          throw new Error('Codex Dubias 端口 ' + p + ' 已被占用，请更改插件设置中的 port。')
        }
      }
      if (owned) {
        clearInterval(timer)
        if (closed) await owned.close()
      }
    } finally {
      checking = false
    }
  }
  await check()
  if (!owned) {
    timer = setInterval(() => {
      check().catch(() => {})
    }, 3500)
    timer.unref?.()
  }
  return {
    async close() {
      closed = true
      clearInterval(timer)
      await owned?.close()
    },
  }
}

let active
export default {
  id: 'magpie-codex-dubias',
  async server(_input, options = {}) {
    const fingerprint = JSON.stringify([
      options?.port,
      options?.gatewayPort,
      options?.codexPath,
      options?.nodePath,
      options?.autoCheckUpdates,
    ])
    if (active?.key !== fingerprint) {
      if (active) await (await active.service).close()
      active = { key: fingerprint, service: acquire(options || {}) }
    }
    try {
      await active.service
    } catch (error) {
      active = undefined
      throw error
    }
    return {}
  },
}
