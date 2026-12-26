import { randomUUID } from 'node:crypto'
import { PLUGIN_VERSION } from './config.mjs'
import { selectTarget } from './gateway.mjs'
import { CheckError } from './runner.mjs'
import { MAX_HISTORY } from './history.mjs'

export const MAX_BATCH = 20
export function planBatch(input, source, port) {
  if (
    !Array.isArray(input?.items) ||
    Object.keys(input).length !== 1 ||
    !input.items.length ||
    input.items.length > MAX_BATCH
  )
    throw new CheckError('每批请选择 1 至 ' + MAX_BATCH + ' 个目标。')
  const seen = new Set()
  return input.items.map((item, i) => {
    try {
      const opts = selectTarget(item, source, port)
      const key = JSON.stringify([opts.route, opts.accountRef, opts.mode, opts.effort])
      if (seen.has(key)) throw new CheckError('重复目标，请移除后再开始。')
      seen.add(key)
      return opts
    } catch (e) {
      if (e instanceof CheckError) throw new CheckError('第 ' + (i + 1) + ' 项无法执行。' + e.message)
      throw e
    }
  })
}
function describe(opts) {
  return {
    route: opts.route,
    mode: opts.mode,
    expected: opts.expected,
    count: opts.count,
    effort: opts.effort,
    pinned: !!opts.pin,
    accountRef: opts.accountRef,
    group: opts.group,
    timeout: opts.timeout,
  }
}
export function startJob({ state, targets, items, bin, bank, run, report, load, publicMessage, persist }) {
  const controller = new AbortController()
  const { signal } = controller
  const id = randomUUID(),
    started = Date.now()
  const plan = items ? targets.map(describe) : null
  const meta = { id, started, pluginVersion: PLUGIN_VERSION, codexVersion: bin.codexVersion }
  const active = { ...meta, ...describe(targets[0]), ...(plan ? { plan, index: 1 } : {}) }
  state.active = active
  state.batch = plan
    ? { id, started, total: plan.length, samples: plan.reduce((sum, t) => sum + t.count, 0), completed: 0 }
    : null
  const done = Promise.resolve()
    .then(async () => {
      for (let i = 0; i < targets.length && !signal.aborted; i++) {
        let opts = targets[i]
        Object.assign(active, describe(opts), { progress: null }, plan ? { index: i + 1 } : {})
        const row = {
          ...meta,
          ...describe(opts),
          started: Date.now(),
          ...(plan ? { id: randomUUID(), batchId: id, index: i + 1, total: plan.length } : {}),
        }
        let result
        try {
          // Recheck the catalog just before sending, never silently unpin an account.
          if (i > 0) opts = selectTarget(items[i], await load(opts.gatewayPort, signal), opts.gatewayPort)
          signal.throwIfAborted()
          opts = { ...opts, library: bank }
          const raw = await run(opts, bin, signal, (progress) => {
            active.progress = progress
          })
          result = await report(raw, opts, signal)
        } catch (e) {
          result = { status: 'failed', title: '检测未完成', detail: publicMessage(e) }
        }
        if (signal.aborted)
          result = {
            status: 'cancelled',
            title: '已取消',
            detail: '已停止本地采样。上游可能仍对已经收到的请求计费。',
          }
        state.history.unshift({ ...row, ...result, finished: Date.now() })
        state.history.length = Math.min(state.history.length, MAX_HISTORY)
        if (plan && !signal.aborted) state.batch.completed++
        await persist()
      }
    })
    .finally(() => {
      if (state.batch) Object.assign(state.batch, { cancelled: signal.aborted, finished: Date.now() })
      state.active = null
    })
  return { active, controller, done }
}
