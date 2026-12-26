import { getLibrary, modelOf } from './config.mjs'
import { classifyError } from './runner.mjs'
import { routeTrace } from './gateway.mjs'

// This is a display rule, not a Dubias calibration threshold or probability of authenticity.
export const DISPLAY_THRESHOLD = 0.8
export function referenceId(expected, bank = getLibrary()) {
  return expected.toLowerCase() === 'gpt-6.1-sol' && !bank.models.some((m) => m.id === 'gpt-6.1-sol')
    ? 'gpt-6-astra'
    : expected.toLowerCase()
}
function valid(s) {
  return ['complete', 'truncated'].includes(s.state)
}

// Reproduce the warning in Dubias' terminal UI, absent from its --json report.
// Adapted from shared/sample-distribution.ts and shared/fingerprint-core.js,
// Ikaleio/dubias @ fec1f13, MIT © 2026 xqy2006 (see docs/Dubias-LICENSE.txt).
// As in Dubias, use the first longest run, skipping out-of-range values and
// starting a new run on letters. Do not retain or export the source numbers.
export function anomalousDistribution(text) {
  if (typeof text !== 'string') return false
  let end = 0,
    n = 0,
    minimum = Infinity,
    longest = 0,
    lowest = Infinity
  for (const m of text.matchAll(/\d+/g)) {
    if (n && /\p{L}/u.test(text.slice(end, m.index))) {
      n = 0
      minimum = Infinity
    }
    end = m.index + m[0].length
    const value = Number(m[0])
    if (value < 1 || value > 355) continue
    minimum = Math.min(minimum, value)
    if (++n > longest) {
      longest = n
      lowest = minimum
    }
  }
  return longest > 0 && lowest >= 200
}

function verdict(status, title, detail) {
  return { status, title, detail }
}

export function assess({ opts, analysis, rows, reference, rank, top, calibrated, sessionsVerified = true }) {
  const traces = rows.filter((s) => s.valid).map((s) => s.trace)
  const seen = traces.filter(Boolean)
  const distinct = (values) => new Set(values.filter(Boolean)).size > 1
  const target = opts.expected
  if (!traces.length) {
    if (rows.some((row) => row.errorCode === 'interactive-client-only'))
      return verdict(
        'failed',
        '上游限制了客户端',
        'HTTP 403。上游要求官方交互式编程客户端；本次按 Codex 桌面端身份发起的对话仍被拒绝，无法判断模型。请向供应商确认其允许的客户端和版本。',
      )
    const errors = new Set(rows.map((row) => row.error))
    const detail = errors.size === 1 && rows[0].error ? rows[0].error : '请查看各条样本的失败原因。'
    return verdict('failed', '没有有效样本', detail)
  }
  if (
    seen.some(
      (t) =>
        t.matchedRoute !== false &&
        (t.pinOK === false || (t.asked && t.asked !== opts.route && t.asked !== modelOf(opts.route))),
    )
  ) {
    return verdict('route', '路由记录与选择不符', '账号或请求型号与检测设置不一致，不对所选中转站下结论。')
  }
  if (
    distinct(seen.map((t) => t.model)) ||
    distinct(seen.map((t) => t.accountTag)) ||
    distinct(seen.map((t) => t.served)) ||
    distinct(seen.map((t) => t.wire)) ||
    distinct(seen.map((t) => t.effort))
  ) {
    return verdict(
      'mixed',
      '样本来自不同路由或配置',
      '合并排名不能归给某个站点。请选择具体供应商并固定账号后复测。',
    )
  }
  if (!opts.group && opts.route.includes('/') && seen.some((t) => t.model !== opts.route)) {
    return verdict('route', '网关转发目标有变化', '请在采样明细中核对转发型号和上游自报型号。')
  }
  if (opts.group && seen.some((t) => modelOf(t.model).toLowerCase() !== target)) {
    return verdict(
      'route',
      '路由组转发到了其他型号',
      'Magpie 实际转发到 ' +
        seen[0].model +
        '，与填写的 ' +
        target +
        ' 不一致。请检查路由组成员或别名后再判断中转站。',
    )
  }
  if (!sessionsVerified)
    return verdict('unverified', '独立会话未核实', '有效回答缺少独立的 Codex 会话记录，保留排名供排查。')
  if (analysis?.decision === 'not_model')
    return verdict(
      'inconclusive',
      '数字序列不适合判读',
      'Dubias 没有生成排名。程序生成、排序或打乱的序列也可能触发此结果。',
    )
  if (!top || !analysis || analysis.decision === 'unscorable')
    return verdict('inconclusive', '无法评分', 'Dubias 未返回有效候选，请查看各条样本。')
  if (rows.some((r) => r.anomalous))
    return verdict(
      'uncertain',
      '样本分布异常',
      '本轮排名不可靠。建议固定账号重新检测，让 Dubias 抽取新题目。',
    )
  if (!reference || !rank)
    return verdict(
      'unknown',
      '参考库未单独收录该型号',
      target + ' 没有对应的参考条目。排名仅显示库内相近候选，不能据此判断是否替换。',
    )
  if (analysis.used_outputs !== 3 || traces.length !== 3 || analysis.decision === 'partial') {
    return verdict(
      'partial',
      '仅供初筛',
      '只有 ' + analysis.used_outputs + ' 条有效样本。Dubias 需要 3 条才能计算库内概率。',
    )
  }
  if (
    seen.length !== 3 ||
    (opts.pin && seen.some((t) => t.pinOK !== true)) ||
    (seen.some((t) => t.accountTag) && seen.some((t) => !t.accountTag))
  ) {
    return verdict('unverified', '路由记录不完整', '保留指纹排名，但无法逐条确认这些样本来自所选站点或账号。')
  }
  if (!calibrated || top.probability < DISPLAY_THRESHOLD)
    return verdict(
      'uncertain',
      '候选证据不足',
      '首位候选的库内概率不足 80% 或未校准。请保持同一站点和推理强度复测。',
    )
  if (reference.id === top.model) {
    if (reference.id === 'gpt-6-astra' && referenceId('gpt-6.1-sol', opts.library) === 'gpt-6-astra')
      return verdict(
        'shared',
        '接近共用指纹',
        'GPT-6 Astra 和 GPT-6.1 Sol 共用一条参考指纹，无法进一步区分。',
      )
    return verdict(
      'match',
      '指纹与标称型号相符',
      '三条有效样本合并后，首位候选为 ' + target + '。指纹只能说明这次回答的行为相近。',
    )
  }
  return verdict(
    'different',
    '指纹与标称型号有差异',
    '最接近 ' + top.name + '，标称型号排第 ' + rank + '。建议固定账号再测，单轮结果无法证明换模。',
  )
}

export async function summarize(report, opts, signal, readTrace = routeTrace) {
  const bank = opts.library || getLibrary()
  const round = report.rounds[0]
  const a = round.analysis
  const id = referenceId(opts.expected, bank)
  const reference = bank.models.find((m) => m.id === id)
  const results = Array.isArray(a?.results) ? a.results : []
  const rank = results.findIndex((r) => r.model === reference?.id) + 1
  const good = round.samples.filter(valid)
  const sessions = new Set(
    good
      .map((s) => s.transportSessionId)
      .filter((id) => typeof id === 'string' && /^[a-zA-Z0-9_-]{8,100}$/.test(id)),
  )
  const thread = report.sampling?.transport === 'codex-app-server'
  const desktopBuild = thread && typeof report.sampling?.build === 'string' ? report.sampling.build : ''
  const live = thread || report.request?.transport === 'codex-cli'
  const sessionsVerified =
    !live || (sessions.size === good.length && (!thread || good.every((s) => s.released === true)))
  const abnormal = round.samples.map((s) => valid(s) && anomalousDistribution(s.text))
  const calibrated =
    sessionsVerified &&
    !abnormal.includes(true) &&
    a?.decision !== 'partial' &&
    a?.probability_status === 'reference_calibrated' &&
    a?.probability_scope === 'reference-closed-set' &&
    a?.used_outputs === 3 &&
    good.length === 3 &&
    results.length > 0 &&
    results.every((r) => Number.isFinite(r.probability) && r.probability >= 0 && r.probability <= 1)
  function candidate(r, i) {
    return {
      model: r.model,
      name: r.display_name || r.model,
      rank: i + 1,
      probability: calibrated ? r.probability : null,
      score: Number.isFinite(r.score) ? r.score : null,
    }
  }
  const candidates = results.slice(0, 5).map(candidate)
  if (rank > 5) candidates.push(candidate(results[rank - 1], rank - 1))
  const rows = await Promise.all(
    round.samples.map(async (s, i) => {
      const trace = await readTrace(opts, s, signal)
      const failure = valid(s) ? null : classifyError(s.error, trace?.httpStatus)
      return {
        valid: valid(s),
        released: thread ? s.released === true : undefined,
        anomalous: abnormal[i],
        state: s.state,
        count: s.count,
        expected: s.expectedCount,
        ms: Math.max(0, (s.finishedAt || 0) - (s.startedAt || 0)),
        error: failure?.detail || '',
        errorCode: failure?.code || '',
        httpStatus: failure?.httpStatus ?? null,
        trace,
      }
    }),
  )
  const decision = assess({
    opts,
    analysis: a,
    rows,
    reference,
    rank,
    top: candidates[0],
    calibrated,
    sessionsVerified,
  })
  // Keep self-reported names separate from the numerical evidence. Aliases and versions vary.
  const warnings = []
  if (thread && rows.length < opts.count)
    warnings.push(
      '已提前停止。计划 ' +
        opts.count +
        ' 条，尝试 ' +
        rows.length +
        ' 条，其余 ' +
        (opts.count - rows.length) +
        ' 条未发起。',
    )
  const stopped = rows.flatMap((r, i) => (r.errorCode === 'stopped-early' ? [i + 1] : []))
  if (stopped.length)
    warnings.push('第 ' + stopped.join('、') + ' 条对话因同组另一条样本失败而停止，未采用其回答。')
  const marked = abnormal.flatMap((x, i) => (x ? [i + 1] : []))
  if (marked.length)
    warnings.push(
      '第 ' + marked.join('、') + ' 条样本的有效整数全部不小于 200。提示词可能导致分布异常，本轮不展示概率。',
    )
  const seen = rows.filter((s) => s.valid && s.trace).map((s) => s.trace)
  const differs = (s) => s && modelOf(s).toLowerCase() !== opts.expected
  if (seen.some((t) => t.matchedRoute !== false && differs(t.wire)))
    warnings.push('网关发出的型号与标称名称不同，请核对供应商别名。')
  if (seen.some((t) => differs(t.served)))
    warnings.push('上游自报型号与标称名称不同，可能涉及版本后缀或别名。请结合下方明细复核。')
  if (seen.some((t) => t.effort && t.effort !== opts.effort))
    warnings.push('网关实际采用的推理强度与所选设置不同。')
  if (candidates.length && reference?.efforts.length && !reference.efforts.includes(opts.effort))
    warnings.push('该型号的参考样本使用 ' + reference.efforts.join('、') + '，推理强度差异可能影响排名。')
  const aliases = new Map()
  for (const row of rows) {
    if (!row.trace) continue
    const { accountTag, ...trace } = row.trace
    if (accountTag && !aliases.has(accountTag)) aliases.set(accountTag, aliases.size + 1)
    row.trace = { ...trace, account: aliases.get(accountTag) || null }
  }
  return {
    ...decision,
    route: opts.route,
    group: opts.group,
    pinned: !!opts.pin,
    expected: opts.expected,
    effort: opts.effort,
    requested: opts.count,
    used: a?.used_outputs ?? rows.filter((r) => r.valid).length,
    rank: rank || null,
    calibrated,
    transport: thread ? 'codex-app-server' : (report.request?.transport ?? 'offline'),
    attempted: rows.length,
    released: thread ? rows.filter((row) => row.released).length : undefined,
    ...(desktopBuild ? { desktopBuild } : {}),
    sessionCount: live ? sessions.size : null,
    warnings,
    created: report.created_at,
    rows,
    candidates,
    bank: { models: bank.count, version: bank.version, hash: bank.hash, date: bank.date },
  }
}
