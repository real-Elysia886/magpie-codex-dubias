import { randomUUID } from 'node:crypto'
import { PLUGIN_VERSION, DEFAULT_CONCURRENCY, MAX_CONCURRENCY } from './config.mjs'
import { selectTarget } from './gateway.mjs'
import { CheckError } from './runner.mjs'
import { MAX_HISTORY } from './history.mjs'
import { createLimiter } from './limiter.mjs'

export const MAX_BATCH = 20
export function planBatch(input, source, port) {
  if (
    !input ||
    typeof input !== 'object' ||
    Array.isArray(input) ||
    Object.keys(input).some((k) => k !== 'items' && k !== 'concurrency') ||
    !Array.isArray(input.items) ||
    !input.items.length ||
    input.items.length > MAX_BATCH
  )
    throw new CheckError('每批请选择 1 至 ' + MAX_BATCH + ' 个目标。')
  const concurrency = input.concurrency === undefined ? DEFAULT_CONCURRENCY : input.concurrency
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > MAX_CONCURRENCY)
    throw new CheckError('同时对话数应为 1 至 ' + MAX_CONCURRENCY + ' 的整数。')
  const seen = new Set()
  return input.items.map((item, i) => {
    try {
      if (!item || typeof item !== 'object' || Array.isArray(item))
        throw new CheckError('不支持的检测参数。')
      if (Object.hasOwn(item, 'concurrency')) throw new CheckError('并发数请在批量请求中统一设置。')
      const opts = selectTarget({ ...item, concurrency }, source, port)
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
    concurrency: opts.concurrency,
  }
}
export function startJob({ state, targets, items, bin, bank, run, report, load, publicMessage, persist }) {
  const controller = new AbortController()
  const { signal } = controller
  const id = randomUUID(),
    started = Date.now()
  const concurrency = targets[0]?.concurrency ?? DEFAULT_CONCURRENCY
  const plan = items ? targets.map(describe) : null
  const meta = { id, started, pluginVersion: PLUGIN_VERSION, codexVersion: bin.codexVersion }
  const targetStates = targets.map((opts, i) => ({
    index: i + 1,
    ...describe(opts),
    state: 'waiting',
    progress: null,
    startedAt: null,
    finishedAt: null,
  }))
  const active = {
    ...meta,
    mode: 'thread',
    ...describe(targets[0]),
    concurrency,
    targets: targetStates,
    ...(plan ? { plan, index: 1 } : {}),
  }
  state.active = active
  state.batch = plan
    ? {
        id,
        started,
        total: plan.length,
        samples: plan.reduce((sum, t) => sum + t.count, 0),
        completed: 0,
        concurrency,
      }
    : null
  const limiter = createLimiter(concurrency)
  let saving = Promise.resolve()
  const save = () => {
    const next = saving.then(() => persist())
    saving = next.catch(() => {})
    return next
  }
  // One catalog re-read is shared by every target when a batch starts.
  let freshCatalog
  const recheck = () => (freshCatalog ||= load(targets[0].gatewayPort, signal))
  const cancellation = {
    status: 'cancelled',
    title: '已取消',
    detail: '已停止本地采样。上游可能仍对已经收到的请求计费。',
  }
  async function commit(i, opts, target, result, launchAt) {
    const finished = Date.now()
    const { concurrency: _concurrency, ...details } = describe(opts)
    const row = {
      ...meta,
      ...details,
      started: target.startedAt || launchAt,
      ...(plan ? { id: randomUUID(), batchId: id, index: i + 1, total: plan.length } : {}),
    }
    state.history.unshift({ ...row, ...result, finished })
    state.history.length = Math.min(state.history.length, MAX_HISTORY)
    target.finishedAt = finished
    target.state =
      result.status === 'failed' ? 'failed' : result.status === 'cancelled' ? 'cancelled' : 'done'
    if (plan && !signal.aborted) state.batch.completed++
    await save()
  }
  async function runTarget(i) {
    const target = targetStates[i]
    const launchAt = Date.now()
    let opts = targets[i],
      sampled = false,
      skip = false,
      result = null
    try {
      // Recheck the catalog just before sending, never silently unpin an account.
      if (plan)
        opts = selectTarget(
          { ...items[i], concurrency: opts.concurrency },
          await recheck(),
          opts.gatewayPort,
        )
      signal.throwIfAborted()
      opts = { ...opts, library: bank }
      const raw = await run(
        opts,
        bin,
        signal,
        (progress) => {
          if (progress?.stage === 'sampling' && (progress.active > 0 || progress.done > 0)) {
            if (!sampled) {
              sampled = true
              target.startedAt = launchAt
            }
            target.state = 'running'
          } else if (progress?.stage === 'scoring') {
            target.state = 'scoring'
          }
          target.progress = progress
          if (targets.length === 1) active.progress = progress
        },
        limiter,
      )
      signal.throwIfAborted()
      target.state = 'scoring'
      result = await report(raw, opts, signal)
      if (signal.aborted) result = cancellation
    } catch (e) {
      if (signal.aborted) {
        if (!sampled) skip = true
        else result = cancellation
      } else {
        result = { status: 'failed', title: '检测未完成', detail: publicMessage(e) }
      }
    }
    if (skip) {
      // A target still waiting for a free conversation slot never started; do not record it.
      target.state = 'skipped'
      target.finishedAt = Date.now()
      return
    }
    await commit(i, opts, target, result, launchAt)
  }
  const done = Promise.resolve()
    .then(async () => {
      await Promise.all(targets.map((_, i) => runTarget(i)))
    })
    .finally(async () => {
      await saving.catch(() => {})
      if (state.batch) Object.assign(state.batch, { cancelled: signal.aborted, finished: Date.now() })
      state.active = null
    })
  return { active, controller, done }
}
