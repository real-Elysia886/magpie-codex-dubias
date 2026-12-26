import { displayTarget, historyHeading, percent } from './heading.js'
const $ = (id) => document.getElementById(id)
const params = new URLSearchParams(location.search)
const session = document.querySelector('meta[name="dubias-session"]').content
const preferDark = matchMedia('(prefers-color-scheme:dark)')
function color() {
  document.documentElement.dataset.theme = params.get('theme') || (preferDark.matches ? 'dark' : 'light')
}
color()
preferDark.addEventListener('change', color)
const ui = {
  data: null,
  providers: [],
  picks: new Map(),
  queue: [],
  batch: null,
  bankBusy: '',
  bankMessage: '',
  count: 3,
  concurrency: 3,
  history: [],
  active: null,
  selected: null,
  loading: false,
  timer: null,
  poll: null,
}
const set = (id, text) => {
  $(id).textContent = text
}
const show = (id, on) => {
  $(id).hidden = !on
}
const value = (id) => $(id).value
function el(type, text, cls) {
  const n = document.createElement(type)
  if (text != null) n.textContent = text
  if (cls) n.className = cls
  return n
}
function options(id, list) {
  $(id).replaceChildren(...list.map(([v, l]) => new Option(l, v)))
}
function err(message = '') {
  set('error', message)
  show('error', !!message)
}
function note(text) {
  set('announce', text)
}
function buildProviders(routes) {
  const map = new Map()
  for (const r of routes || []) {
    if (r.group || !r.provider || !r.model) continue
    let p = map.get(r.provider)
    if (!p) {
      p = {
        id: r.provider,
        baseName: String(r.providerName || r.provider).trim() || r.provider,
        routes: [],
      }
      map.set(r.provider, p)
    }
    if (!p.routes.some((x) => x.id === r.id)) p.routes.push(r)
  }
  const providers = [...map.values()]
  const counts = new Map()
  for (const p of providers) counts.set(p.baseName, (counts.get(p.baseName) || 0) + 1)
  for (const p of providers) p.name = counts.get(p.baseName) > 1 ? p.baseName + ' · ' + p.id : p.baseName
  return providers
}
function provider(id = value('route')) {
  return ui.providers.find((p) => p.id === id)
}
function providerName(id) {
  return ui.providers.find((p) => p.id === id)?.name || id
}
function route() {
  const r = ui.data?.routes.find((x) => x.id === value('expected'))
  return r && !r.group && r.model && r.provider === value('route') ? r : undefined
}
function expectedModel() {
  return (route()?.model || '').toLowerCase()
}
function listModels(providerId, preferred = '') {
  const select = $('expected')
  const p = provider(providerId)
  if (!p?.routes.length) {
    select.replaceChildren(new Option('请先选择供应商', ''))
    return null
  }
  select.replaceChildren()
  const known = new Set(ui.data.library.models.map((m) => m.id.toLowerCase()))
  if (known.has('gpt-6-astra')) known.add('gpt-6.1-sol')
  for (const r of p.routes) {
    const marks = []
    if (r.id === ui.data.current) marks.push('当前')
    if (!known.has(r.model.toLowerCase())) marks.push('参考库未收录')
    select.append(new Option(r.model + (marks.length ? ' · ' + marks.join(' · ') : ''), r.id))
  }
  const wanted = String(preferred || '').toLowerCase()
  const picked =
    p.routes.find((r) => r.id.toLowerCase() === wanted || r.model.toLowerCase() === wanted) ||
    p.routes.find((r) => r.id === ui.data.current) ||
    p.routes[0]
  if (picked) select.value = picked.id
  return picked
}
function localTime(ms) {
  const d = new Date(ms)
  const pad = (n) => String(n).padStart(2, '0')
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + timeString(ms)
}
function formatDuration(ms) {
  const sec = Math.max(0, Math.floor(ms / 1000))
  return Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0')
}
function timeString(ms) {
  return new Date(ms).toLocaleTimeString('zh-CN', {
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  })
}
function tone(s) {
  return s === 'match'
    ? 'good'
    : s === 'failed'
      ? 'bad'
      : ['cancelled', 'partial', 'unverified', 'inconclusive', 'unknown'].includes(s)
        ? ''
        : 'warn'
}
function accountText(item) {
  return item.accountRef ? '指定账号 · ' + item.accountRef.slice(0, 4) : '按策略分配'
}
function modeLabel(mode) {
  return mode === 'exec' ? '旧版 codex exec' : 'Codex 桌面端对话'
}
function traceLabel(t) {
  if (t?.matchedRoute) return '转发 ' + t.model
  if (t?.model && t.httpStatus >= 400) return '请求 ' + t.model + '（失败）'
  return '未核实转发路由'
}
function evidence(item) {
  const parts = [
    'Codex CLI ' + item.codexVersion,
    item.mode === 'thread'
      ? '交互式对话（Codex Desktop' + (item.desktopBuild ? ' ' + item.desktopBuild : '') + '）'
      : '旧版采样（codex exec）',
  ]
  if (item.sessionCount != null) parts.push(item.sessionCount + ' 个有效独立会话')
  if (item.released != null) parts.push('已释放并清理 ' + item.released + '/' + item.attempted + ' 条临时对话')
  if (item.bank) parts.push('参考库 ' + item.bank.date + ' (' + item.bank.version + ')')
  return parts.join(' · ')
}
function drawPrint() {
  const svg = $('pattern'),
    ns = 'http://www.w3.org/2000/svg'
  function shape(tag, attrs) {
    const t = document.createElementNS(ns, tag)
    for (const k in attrs) t.setAttribute(k, attrs[k])
    svg.append(t)
  }
  for (let i = 0; i < 23; i++)
    for (let j = 0; j < 12; j++) {
      const x = 9 + 11 * i,
        y = 10 + 11 * j
      shape('circle', { cx: x, cy: y, r: 1.1, fill: 'currentColor', opacity: 0.16 })
    }
  for (let i = 0; i < 8; i++) {
    const r = 5 + 6 * i,
      cx = 130,
      cy = 63
    const d = [
      'M',
      cx - r - 5 - i,
      75 + 3 * i,
      'Q',
      cx - r,
      cy + 8,
      cx - r,
      cy,
      'a',
      r,
      r,
      0,
      0,
      1,
      r * 2,
      0,
      'q',
      0,
      25,
      -(13 + i),
      33 + 2 * i,
    ].join(' ')
    shape('path', {
      d,
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': 2.4,
      'stroke-linecap': 'round',
      opacity: 1 - i * 0.045,
      'stroke-dasharray': i % 3 ? '38 5 63 5 32 4' : '15 5 37 5 58 5',
    })
  }
  for (let i = 0; i < 6; i++)
    shape('path', {
      d: 'M' + (91 + i * 6) + ' ' + (101 + i * 2) + 'q 5 -5 9 -14',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': 2.4,
      'stroke-linecap': 'round',
    })
  for (const d of ['M64 43V20h23', 'M173 20h23v23', 'M64 97v23h23', 'M173 120h23V97'])
    shape('path', { d, fill: 'none', stroke: 'currentColor', 'stroke-width': 1.5, opacity: 0.42 })
}
drawPrint()

async function api(path, body) {
  const headers = { 'X-Dubias-Session': session }
  if (['run', 'batch'].includes(path) && ui.data) headers['X-Dubias-Bank'] = ui.data.library.version
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  let res
  try {
    res = await fetch('./api/' + path, {
      headers,
      method: body ? 'POST' : 'GET',
      body: body ? JSON.stringify(body) : undefined,
      credentials: 'omit',
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(path === 'library/update' ? 135000 : 30000),
    })
  } catch {
    throw new Error('连接本地服务失败。请刷新页面确认检测状态，避免重复启动。')
  }
  const data = await res.json()
  if (!res.ok) throw new Error(data.error || '本地服务请求失败。')
  return data
}

function targetInput() {
  return {
    route: route()?.id || '',
    account: value('account'),
    expected: expectedModel(),
    effort: value('effort'),
    count: ui.count,
    timeout: Number(value('timeout')),
  }
}
function currentConcurrency() {
  const n = Number(value('concurrency'))
  const max = ui.data?.maxConcurrency || 6
  return Number.isInteger(n) && n >= 1 && n <= max
    ? n
    : ui.data?.defaultConcurrency || ui.concurrency || 3
}
function pickRoute(providerId, routeId) {
  return provider(providerId)?.routes.find((r) => r.id === routeId)
}
function defaultPickAccount(r) {
  return r && r.accounts.length === 1 ? r.accounts[0].id : ''
}
function defaultPickRoute(p, effort = value('effort')) {
  const top = route()
  if (top && top.provider === p.id && p.routes.includes(top) && top.efforts.includes(effort)) return top
  return p.routes.find((r) => r.efforts.includes(effort)) || p.routes[0]
}
function normalizePicks() {
  const effort = value('effort')
  for (const p of ui.providers) {
    let pick = ui.picks.get(p.id)
    let r = pick && pickRoute(p.id, pick.routeId)
    if (!pick) {
      r = defaultPickRoute(p, effort)
      pick = { checked: false, routeId: r.id, account: defaultPickAccount(r), touched: false }
      ui.picks.set(p.id, pick)
    } else if (!r) {
      r = defaultPickRoute(p, effort)
      pick.routeId = r.id
      pick.account = defaultPickAccount(r)
    }
    if (!pick.touched && !r.efforts.includes(effort)) {
      const next = defaultPickRoute(p, effort)
      if (next && next.id !== r.id) {
        r = next
        pick.routeId = r.id
        pick.account = defaultPickAccount(r)
      }
    }
    if (!r.efforts.includes(effort)) pick.checked = false
    if (pick.account !== '__all__' && pick.account && !r.accounts.some((a) => a.id === pick.account))
      pick.account = defaultPickAccount(r)
    if (pick.account === '__all__' && r.accounts.length < 2) pick.account = defaultPickAccount(r)
  }
  for (const id of [...ui.picks.keys()]) if (!provider(id)) ui.picks.delete(id)
}
function syncCurrentPick() {
  const r = route()
  if (!r) return
  const pick = ui.picks.get(r.provider)
  if (!pick || pick.touched) return
  pick.routeId = r.id
  pick.account = value('account') || defaultPickAccount(r)
}
function fillPickAccounts(select, r, wanted) {
  const items = [
    ['', '按 Magpie 策略分配'],
    ...r.accounts.map((a) => [a.id, a.label]),
  ]
  if (r.accounts.length > 1) items.push(['__all__', '全部账号（' + r.accounts.length + ' 项）'])
  select.replaceChildren(...items.map(([v, l]) => new Option(l, v)))
  select.value =
    wanted === '__all__' && r.accounts.length > 1
      ? '__all__'
      : r.accounts.some((a) => a.id === wanted)
        ? wanted
        : defaultPickAccount(r)
  if (!Array.from(select.options).some((o) => o.value === select.value)) select.value = ''
  select.disabled = !r.accounts.length
}
function pickCandidates(effort = value('effort'), timeout = Number(value('timeout')), count = ui.count) {
  const items = []
  for (const p of ui.providers) {
    const pick = ui.picks.get(p.id)
    if (!pick?.checked) continue
    const r = pickRoute(p.id, pick.routeId)
    if (!r || !r.efforts.includes(effort)) continue
    const accounts =
      pick.account === '__all__' && r.accounts.length > 1
        ? r.accounts.map((a) => a.id)
        : [pick.account || '']
    for (const account of accounts)
      items.push({
        route: r.id,
        account,
        expected: r.model.toLowerCase(),
        effort,
        count,
        timeout,
      })
  }
  return items
}
function updatePickSummary() {
  if (!ui.data) return
  const max = ui.data.maxBatch || 20
  const checked = ui.providers.filter((p) => ui.picks.get(p.id)?.checked).length
  const add = pickCandidates().length
  const total = ui.queue.length + add
  set(
    'pickSummary',
    (checked
      ? '已选 ' + checked + ' 家供应商，将加入 ' + add + ' 项'
      : '勾选供应商后加入待测列表') +
      ' · 待测列表 ' +
      ui.queue.length +
      ' / ' +
      max +
      ' 项' +
      (checked && total > max ? ' · 超出每批上限 ' + max + ' 项' : ''),
  )
}
function renderPicks() {
  normalizePicks()
  syncCurrentPick()
  normalizePicks()
  const root = $('picks')
  if (!root) return
  root.replaceChildren()
  if (!ui.providers.length) {
    root.append(el('p', '没有检测到可批量检测的 GPT 供应商。', 'hint'))
    updatePickSummary()
    return
  }
  const effort = value('effort')
  ui.providers.forEach((p, idx) => {
    const pick = ui.picks.get(p.id)
    const r = pickRoute(p.id, pick.routeId)
    const supported = r.efforts.includes(effort)
    const row = el('div', null, 'pickRow')
    const head = el('div', null, 'pickHead')
    const checkbox = el('input')
    checkbox.type = 'checkbox'
    checkbox.id = 'pick-' + idx
    checkbox.checked = supported && pick.checked
    checkbox.disabled = !supported
    checkbox.setAttribute('aria-describedby', 'pick-meta-' + idx)
    const label = el('label', p.name, 'pickName')
    label.htmlFor = checkbox.id
    const chip = el('span', supported ? '' : '不支持 ' + effort, 'chip warn')
    chip.id = 'pick-meta-' + idx
    chip.hidden = supported
    head.append(checkbox, label, chip)
    const fields = el('div', null, 'pickFields')
    const modelSelect = el('select')
    modelSelect.setAttribute('aria-label', p.name + ' 检测到的 GPT 型号')
    const known = new Set(ui.data.library.models.map((m) => m.id.toLowerCase()))
    if (known.has('gpt-6-astra')) known.add('gpt-6.1-sol')
    for (const x of p.routes)
      modelSelect.append(
        new Option(
          x.model + (known.has(x.model.toLowerCase()) ? '' : ' · 参考库未收录'),
          x.id,
        ),
      )
    modelSelect.value = pick.routeId
    const accountSelect = el('select')
    accountSelect.setAttribute('aria-label', p.name + ' 账号')
    fillPickAccounts(accountSelect, r, pick.account)
    checkbox.onchange = () => {
      pick.checked = checkbox.checked
      pick.touched = true
      updatePickSummary()
      sync()
    }
    modelSelect.onchange = () => {
      const next = pickRoute(p.id, modelSelect.value)
      const prev = pick.account
      pick.routeId = next.id
      pick.touched = true
      pick.account =
        prev === '__all__' && next.accounts.length > 1
          ? '__all__'
          : next.accounts.some((a) => a.id === prev)
            ? prev
            : defaultPickAccount(next)
      const ok = next.efforts.includes(effort)
      checkbox.disabled = !ok
      checkbox.checked = ok && pick.checked
      if (!ok) pick.checked = false
      chip.textContent = ok ? '' : '不支持 ' + effort
      chip.hidden = ok
      fillPickAccounts(accountSelect, next, pick.account)
      updatePickSummary()
      sync()
    }
    accountSelect.onchange = () => {
      pick.account = accountSelect.value
      pick.touched = true
      updatePickSummary()
      sync()
    }
    fields.append(modelSelect, accountSelect)
    row.append(head, fields)
    root.append(row)
  })
  updatePickSummary()
}
function addPicks() {
  if (ui.active || ui.loading || !ui.data || !route()) return
  const candidates = pickCandidates()
  if (!candidates.length) {
    set('queueHint', '请先勾选至少一家可检测的供应商。')
    return
  }
  const key = (t) => [t.route, t.account, t.effort].join('|')
  const seen = new Set(ui.queue.map(key))
  const add = candidates.filter((t) => !seen.has(key(t)) && seen.add(key(t)))
  const duplicates = candidates.length - add.length
  if (ui.queue.length + add.length > ui.data.maxBatch) {
    set(
      'queueHint',
      '每批最多 ' +
        ui.data.maxBatch +
        ' 项：待测列表已有 ' +
        ui.queue.length +
        ' 项，本次选择会新增 ' +
        add.length +
        ' 项。请减少勾选后重试，当前未加入任何项。',
    )
    return
  }
  if (!add.length) {
    set('queueHint', '这些目标已在待测列表中，已排除重复项。')
    return
  }
  ui.queue.push(...add)
  const suppliers = new Set(add.map((t) => t.route.slice(0, t.route.indexOf('/')))).size
  set(
    'queueHint',
    ['新增 ' + add.length + ' 项（' + suppliers + ' 家供应商）', duplicates && '已排除重复 ' + duplicates + ' 项']
      .filter(Boolean)
      .join(' · '),
  )
  renderQueue()
  note('已加入 ' + add.length + ' 项待测目标')
}
function pickSameModel() {
  const top = route()
  if (!top || !ui.data) return
  const effort = value('effort')
  let matched = 0,
    skipped = 0
  for (const p of ui.providers) {
    const candidates = p.routes.filter((r) => r.model.toLowerCase() === top.model.toLowerCase())
    const ok = candidates.find((r) => r.efforts.includes(effort))
    if (!ok) {
      if (candidates.length) skipped++
      continue
    }
    const pick = ui.picks.get(p.id)
    pick.routeId = ok.id
    pick.checked = true
    pick.touched = true
    pick.account =
      p.id === top.provider && ok.id === top.id
        ? value('account') || defaultPickAccount(ok)
        : defaultPickAccount(ok)
    matched++
  }
  renderPicks()
  set(
    'queueHint',
    matched
      ? '已勾选 ' +
          matched +
          ' 家检测到 ' +
          top.model +
          ' 的供应商' +
          (skipped ? '；' + skipped + ' 家不支持当前推理强度' : '') +
          '。可按需调整后加入所选。'
      : '没有其他供应商检测到 ' + top.model + ' 或支持所选推理强度。',
  )
  sync()
}
function pickAll() {
  const effort = value('effort')
  normalizePicks()
  let picked = 0
  for (const p of ui.providers) {
    const pick = ui.picks.get(p.id)
    let r = pickRoute(p.id, pick.routeId)
    if (!r?.efforts.includes(effort)) {
      r = defaultPickRoute(p, effort)
      if (!r.efforts.includes(effort)) continue
      pick.routeId = r.id
      pick.account = defaultPickAccount(r)
    }
    pick.checked = true
    picked++
  }
  renderPicks()
  set('queueHint', picked ? '已勾选全部支持当前推理强度的供应商。' : '没有支持当前推理强度的供应商。')
  sync()
}
function pickClear() {
  for (const pick of ui.picks.values()) {
    pick.checked = false
    pick.touched = false
  }
  renderPicks()
  set('queueHint', '')
  sync()
}
function clearPicks() {
  for (const pick of ui.picks.values()) {
    pick.checked = false
    pick.touched = false
  }
}
function targetLabel(t) {
  const routeId = t.route || ''
  const slash = routeId.indexOf('/')
  const providerId = t.provider || (slash > 0 ? routeId.slice(0, slash) : routeId)
  const model =
    t.expected || (routeId.lastIndexOf('/') >= 0 ? routeId.slice(routeId.lastIndexOf('/') + 1) : routeId)
  const place = t.group ? routeId : providerName(providerId)
  return [place, model, accountText({ accountRef: t.accountRef || t.account })].join(' · ')
}
function renderQueue() {
  set('queued', ui.queue.length + ' 项')
  show('emptyQueue', !!ui.queue.length)
  $('queue').replaceChildren()
  ui.queue.forEach((t, i) => {
    const row = el('div', null, 'planRow')
    const info = el('div')
    info.append(
      el('strong', i + 1 + '. ' + targetLabel(t)),
      el('p', [t.effort, t.count + ' 条', t.timeout + ' 秒'].join(' · '), 'hint'),
    )
    const remove = el('button', '移除', 'textbtn')
    remove.type = 'button'
    remove.setAttribute('aria-label', '移除第 ' + (i + 1) + ' 项')
    remove.onclick = () => {
      ui.queue.splice(i, 1)
      set('queueHint', '')
      renderQueue()
    }
    row.append(info, remove)
    $('queue').append(row)
  })
  sync()
}
function batchItems() {
  return ui.history.filter((t) => ui.batch && t.batchId === ui.batch.id).sort((a, b) => a.index - b.index)
}
function batchTargetStatus(target, state, result) {
  if (result) return result.title
  if (state === 'scoring') return '评分中'
  if (state === 'running') return '进行中'
  if (state === 'waiting') return '等待中'
  if (state === 'skipped') return '未开始'
  return '等待中'
}
function renderBatch() {
  const batch = ui.batch
  show('batch', !!batch)
  if (!batch) return
  const items = batchItems(),
    plan = ui.active?.plan,
    states = ui.active?.targets || [],
    done = items.length
  const failed = items.filter((r) => r.status === 'failed').length
  const runningCount = states.filter((t) => ['running', 'scoring'].includes(t.state)).length
  const waitingActive = states.filter((t) => t.state === 'waiting').length
  const skipped = states.filter((t) => t.state === 'skipped').length
  const waiting = plan ? waitingActive : Math.max(0, batch.total - items.length)
  const concurrency = ui.active?.concurrency || batch.concurrency || ''
  set(
    'batchTitle',
    batch.cancelled
      ? '批量已取消'
      : plan
        ? ui.active?.stopping
          ? '正在取消批量检测'
          : '批量检测中'
        : '批量结果',
  )
  set(
    'batchHint',
    [
      '已完成 ' + done + ' / ' + batch.total + ' 项',
      failed && '其中失败 ' + failed + ' 项',
      plan && runningCount && '进行中 ' + runningCount + ' 项',
      plan && concurrency && '同时对话上限 ' + concurrency + ' 条',
      waiting > 0 && (plan ? '等待 ' + waiting + ' 项' : '未开始 ' + waiting + ' 项'),
      skipped && '已跳过 ' + skipped + ' 项',
      '计划 ' + batch.samples + ' 条样本',
    ]
      .filter(Boolean)
      .join(' · '),
  )
  $('batchMeter').max = batch.total
  $('batchMeter').value = Math.min(batch.total, done)
  show('copyBatch', !plan && items.length)
  show('batchFallback', false)
  const list = $('batchList')
  list.replaceChildren()
  for (const [i, target] of (plan || items).entries()) {
    const result = items.find((x) => x.index === i + 1)
    const st = states.find((x) => x.index === i + 1)
    const active = !!plan && ['running', 'scoring', 'waiting'].includes(st?.state)
    const row = el('button', null, 'planRow')
    row.type = 'button'
    row.disabled = !!ui.active || !result
    const info = el('div')
    info.append(el('strong', i + 1 + '. ' + targetLabel(target)))
    const best = result?.candidates?.[0]
    info.append(
      el(
        'p',
        [
          target.effort,
          result?.used != null ? '有效 ' + result.used + '/' + target.count : target.count + ' 条',
          best && '首位 ' + best.name + (result.calibrated ? ' ' + percent(best.probability) : ''),
          st?.progress?.stage === 'sampling' && st.state === 'running' && st.progress.active > 1
            ? '进行中 ' + st.progress.active + ' 条'
            : null,
        ]
          .filter(Boolean)
          .join(' · '),
        'hint',
      ),
    )
    const chip = batchTargetStatus(target, st?.state, result)
    row.append(
      info,
      el(
        'span',
        chip,
        'chip ' + (result ? tone(result.status) : active && st?.state !== 'waiting' ? 'good' : ''),
      ),
    )
    row.onclick = () => {
      if (result) {
        renderReport(result)
        $('report').scrollIntoView({ block: 'nearest' })
      }
    }
    list.append(row)
  }
}
async function copyBatch() {
  const items = batchItems()
  if (!items.length) return
  const text = [
    (ui.data?.demo ? '【模拟网关】' : '') +
      'GPT 批量检测 · ' +
      new Date(ui.batch.started).toLocaleString('zh-CN'),
    $('batchHint').textContent + (ui.batch.cancelled ? ' · 已取消' : ''),
    ...items.map((r) =>
      [
        r.index + '. ' + targetLabel(r),
        localTime(r.started),
        '标称 ' + r.expected,
        r.effort,
        r.title,
        r.used != null && '有效 ' + r.used + '/' + r.count,
        r.bank && '特征库 ' + r.bank.date + ' (' + r.bank.version + ')',
        r.candidates?.[0] &&
          '首位 ' + r.candidates[0].name + (r.calibrated ? ' ' + percent(r.candidates[0].probability) : ''),
        r.detail,
        ...(r.warnings || []),
      ]
        .filter(Boolean)
        .join(' · '),
    ),
    '仅供排查，无法单独证明模型身份。',
  ].join('\n')
  try {
    await navigator.clipboard.writeText(text)
    set('copyBatch', '已复制')
    setTimeout(() => set('copyBatch', '复制整批摘要'), 1800)
  } catch {
    show('batchFallback', true)
    $('batchText').value = text
    $('batchText').select()
  }
}
function renderBank() {
  if (!ui.data) return
  const { library: b, updates: u, autoCheckUpdates } = ui.data
  set(
    'bankInfo',
    (b.external ? '更新库' : '内置库') +
      ' · ' +
      b.date +
      ' · ' +
      b.models.length +
      ' 个 GPT / ' +
      b.count +
      ' 个候选',
  )
  const status =
    u.failure ||
    (u.available
      ? '发现新版发布 ' + u.latest + '，库内容可能与当前相同。'
      : u.checkedAt
        ? '已检查 ' + timeString(u.checkedAt) + ' · 未发现更高版本'
        : '当前发布版本 ' + b.version)
  set('updateStatus', ui.bankMessage || [u.warning, status].filter(Boolean).join(' '))
  set(
    'updatePolicy',
    (autoCheckUpdates ? '打开页面时检查 npm，6 小时内复用结果。' : '自动检查已关闭。') +
      '确认更新后才下载，评分在本机完成。',
  )
  show('bankActions', u.available || b.external)
  show('installBank', u.available)
  show('restoreBank', b.external)
}
async function manageBank(action, force = false) {
  if (!ui.data || ui.bankBusy || (action !== 'check' && (ui.active || ui.loading))) return
  ui.bankBusy = action
  ui.bankMessage =
    action === 'check'
      ? '正在检查 npm 官方发布…'
      : action === 'restore'
        ? '正在恢复内置库…'
        : '正在下载、核验并用公开样本离线试跑…'
  renderBank()
  sync()
  let changed = false
  try {
    const data = await api(
      'library/' + action,
      action === 'check'
        ? { force }
        : { version: action === 'restore' ? ui.data.library.version : ui.data.updates.latest },
    )
    changed = data.library.version !== ui.data.library.version
    if (!changed) Object.assign(ui.data, data)
    ui.bankMessage = data.updating ? '其他页面正在更新，请稍后刷新。' : ''
  } catch (e) {
    ui.bankMessage = e.message
  } finally {
    ui.bankBusy = ''
    renderBank()
    sync()
  }
  if (changed && !ui.active) await refresh()
}

function sync() {
  const busy = !!ui.active,
    frozen = ui.bankBusy && ui.bankBusy !== 'check',
    queued = ui.queue.length,
    invalid = !route()
  const base = busy || ui.loading || !!frozen || !ui.data || !!ui.data.issues.length
  $('choices').disabled = base
  $('run').disabled = base || (!queued && invalid)
  $('refresh').disabled = busy || ui.loading || !!ui.bankBusy
  $('checkBank').disabled = ui.loading || !ui.data || !!ui.bankBusy
  $('installBank').disabled = $('restoreBank').disabled = busy || $('checkBank').disabled
  const candidates = ui.data ? pickCandidates() : []
  const anyChecked = [...ui.picks.values()].some((p) => p.checked)
  $('addPicked').disabled = base || !candidates.length
  $('pickSameModel').disabled = base || !route()
  $('pickAll').disabled =
    base || !ui.providers.some((p) => p.routes.some((r) => r.efforts.includes(value('effort'))))
  $('pickClear').disabled = base || !anyChecked
  set('runText', queued ? '开始批量检测 · ' + queued + ' 项' : '开始检测')
  $('cancel').disabled = !!ui.active?.stopping
  set('cancel', ui.active?.stopping ? '正在停止…' : ui.active?.plan ? '取消整批' : '取消本次检测')
  show('run', !busy)
  show('cancel', busy)
  show('clear', (ui.history.length > 0 || !!ui.historyWarning) && !busy)
  if (busy) show('clearConfirm', false)
  reportHeading()
  if (ui.data) updatePickSummary()
  const concurrency = currentConcurrency()
  if (busy) {
    const active = ui.active
    const planned = active.plan ? active.plan.reduce((n, t) => n + t.count, 0) : active.count
    set(
      'cost',
      '本轮计划采样 ' +
        planned +
        ' 条，同时最多 ' +
        (active.concurrency || concurrency) +
        ' 条对话。已发出的请求仍可能计费。',
    )
  } else if (queued) {
    set(
      'cost',
      '按列表检测 ' +
        queued +
        ' 项，计划采样 ' +
        ui.queue.reduce((n, t) => n + t.count, 0) +
        ' 条，同时最多 ' +
        concurrency +
        ' 条对话，消耗各自供应商额度。单项失败继续下一项。',
    )
  } else {
    set(
      'cost',
      '计划采样 ' +
        ui.count +
        ' 条，同时最多 ' +
        Math.min(concurrency, ui.count) +
        ' 条对话，消耗所选供应商额度。' +
        (ui.count < 3 ? '仅显示排名，不计算概率。' : '对话被拒绝时停止该目标的后续采样。'),
    )
  }
  for (const button of document.querySelectorAll('[data-count]'))
    button.setAttribute('aria-pressed', Number(button.dataset.count) === ui.count ? 'true' : 'false')
}
function reportHeading() {
  const item = ui.history.find((r) => r.id === ui.selected)
  if (ui.data) set('bank', (item?.bank?.models || ui.data.library.count) + ' 个候选')
  set('sampling', modeLabel(ui.active?.mode || item?.mode || 'thread'))
  const selectedRoute = route()?.id || ''
  const different =
    item &&
    (item.mode !== 'thread' ||
      item.route !== selectedRoute ||
      item.expected !== expectedModel() ||
      item.count !== ui.count ||
      item.effort !== value('effort') ||
      (item.accountRef || '') !== (value('account') || '') ||
      item.timeout !== Number(value('timeout')) ||
      item.id !== ui.history[0]?.id)
  set('reportTitle', different ? '历史报告 · ' + timeString(item.started) : '指纹报告')
}
function referenceHint() {
  if (!ui.data) return
  const r = route()
  const model = expectedModel()
  const models = ui.data.library.models
  const shared = !models.some((x) => x.id === 'gpt-6.1-sol')
  const ref = models.find((x) => x.id === (shared && model === 'gpt-6.1-sol' ? 'gpt-6-astra' : model))
  const hint = !r
    ? value('route')
      ? '该供应商没有检测到可用的 GPT 型号，请选择其他供应商。'
      : '请先选择供应商。'
    : !ref
      ? '参考库未收录此型号，仅显示相近候选。'
      : shared && ref.id === 'gpt-6-astra'
        ? '该型号与另一个 GPT 版本共用参考指纹。'
        : ref.efforts.length && !ref.efforts.includes(value('effort'))
          ? '参考样本的推理强度为 ' + ref.efforts.join('、') + '。'
          : ''
  set('expectedHint', hint)
  show('expectedHint', !!hint)
  $('expectedHint').classList.toggle('warn', !!r && !ref)
  renderPicks()
  sync()
}
function syncRouteOptions(restore = null) {
  const r = route()
  const prevAccount = restore && 'account' in restore ? restore.account : value('account')
  const prevEffort = restore && 'effort' in restore ? restore.effort : value('effort')
  show('accountBox', !!r)
  if (!r) {
    options('account', [])
    options('effort', [])
    set('accountHint', '')
    show('accountHint', false)
    set(
      'routeHint',
      value('route') ? '该供应商没有检测到可用的 GPT 型号，请选择其他供应商。' : '未找到可用 GPT 供应商',
    )
    set('routeType', value('route') ? 'GPT' : '单站检测')
    referenceHint()
    return
  }
  const items = r.accounts.map((a) => [a.id, a.label])
  options('account', [['', '按 Magpie 策略分配'], ...items])
  if (prevAccount && r.accounts.some((a) => a.id === prevAccount)) $('account').value = prevAccount
  else if (items.length === 1) $('account').value = items[0][0]
  else $('account').value = ''
  set('accountHint', !items.length ? '没有可指定的账号，将按供应商策略分配。' : '')
  show('accountHint', !items.length)
  options(
    'effort',
    r.efforts.map((e) => [e, e]),
  )
  if (r.efforts.includes(prevEffort)) $('effort').value = prevEffort
  const p = provider(r.provider)
  set('routeHint', providerName(r.provider) + ' · 检测到 ' + p.routes.length + ' 个 GPT 型号。')
  set('routeType', '单站检测')
  referenceHint()
}
function chooseProvider() {
  listModels(value('route'))
  syncRouteOptions()
}
function chooseModel() {
  syncRouteOptions()
}
async function refresh() {
  if (ui.loading || ui.active) return
  const previousProvider = value('route'),
    oldRoute = route()?.id || '',
    oldEffort = value('effort'),
    oldAccount = value('account')
  const firstLoad = !ui.data
  ui.loading = true
  sync()
  err()
  set('connection', '正在检查环境')
  $('connection').className = 'badge'
  try {
    const data = await api('bootstrap')
    ui.data = data
    ui.providers = buildProviders(data.routes)
    ui.bankMessage = ''
    renderBank()
    if (!ui.providers.length && !data.issues.length)
      data.issues.push('未找到可用的 GPT 供应商。请先在 Magpie 中启用带 GPT 型号的供应商。')
    if (firstLoad) {
      $('concurrency').value = String(data.defaultConcurrency || 3)
      ui.concurrency = currentConcurrency()
    }
    const wanted = params.get('provider')
    const wantedMissing = !previousProvider && wanted && !ui.providers.some((p) => p.id === wanted)
    const currentProvider = ui.providers.find((p) => p.routes.some((r) => r.id === data.current))
    const preferred = wantedMissing
      ? null
      : ui.providers.find((p) => p.id === previousProvider) ||
        ui.providers.find((p) => p.id === wanted) ||
        currentProvider ||
        ui.providers[0]
    options(
      'route',
      ui.providers.map((p) => [
        p.id,
        p.name + (p.routes.some((r) => r.id === data.current) ? ' · 当前' : ''),
      ]),
    )
    if (wantedMissing) {
      $('route').prepend(new Option('未找到该供应商的 GPT 路由，请手动选择', ''))
      $('route').value = ''
    } else if (preferred) $('route').value = preferred.id
    else $('route').value = ''
    const same = previousProvider === preferred?.id
    listModels(value('route'), same ? oldRoute : '')
    syncRouteOptions({ account: same ? oldAccount : '', effort: oldEffort })
    set('bank', data.library.count + ' 个候选')
    set(
      'versions',
      '插件 ' +
        data.pluginVersion +
        ' · Dubias ' +
        data.library.engine +
        ' · 发布 ' +
        data.library.version +
        ' · 参考库 ' +
        data.library.date +
        ' · Codex ' +
        (data.codexVersion || '未找到') +
        ' · Node ' +
        (data.nodeVersion || '未找到') +
        ' · 127.0.0.1:' +
        data.gatewayPort,
    )
    set('connection', data.issues.length ? '待检查' : data.demo ? '模拟网关' : '环境就绪')
    $('connection').className = 'badge ' + (data.issues.length ? 'warn' : 'ok')
    err(data.issues.join(' '))
    applyState(data)
    if (data.autoCheckUpdates && !data.updating) void manageBank('check')
  } catch (e) {
    ui.data = null
    ui.providers = []
    set('connection', '未连接')
    err(e.message)
  } finally {
    ui.loading = false
    sync()
  }
}

function renderReport(item) {
  ui.selected = item?.id
  reportHeading()
  show('copyFallback', false)
  show('copy', !!item)
  show('summary', !!item)
  show('empty', !item && !ui.active)
  show('running', !!ui.active)
  if (!item) return
  const root = $('summary')
  root.replaceChildren()
  reportBody(item, root)
}
function reportBody(item, root) {
  const stamp = el(
    'time',
    '检测时间 ' + localTime(item.started) + ' · 用时 ' + formatDuration(item.finished - item.started),
    'stamp',
  )
  stamp.dateTime = new Date(item.started).toISOString()
  root.append(stamp)
  const verdict = el('div', null, 'verdict ' + tone(item.status))
  verdict.append(el('h3', item.title), el('p', item.detail))
  root.append(verdict)
  const meta = el('div', null, 'meta')
  const place = item.group ? item.route : providerName((item.route || '').split('/')[0])
  meta.append(
    '供应商 ',
    el('strong', place),
    ' · 标称 ',
    el('strong', item.expected),
    ' · ' + item.effort + ' · ' + accountText(item),
  )
  root.append(meta)
  root.append(el('p', evidence(item), 'hint'))
  for (const warning of item.warnings || []) root.append(el('p', warning, 'hint warn'))
  if (item.candidates?.length) {
    const line = el('div', null, 'line')
    line.append('候选排名', el('small', item.calibrated ? '置信度（库内概率）' : '排序分数 · 无概率'))
    root.append(line)
    const rows = el('div')
    for (const r of item.candidates) {
      const row = el('div', null, 'candidate' + (item.rank === r.rank ? ' chosen' : ''))
      const meter = el('progress')
      meter.max = 1
      meter.value = r.probability ?? 0
      meter.setAttribute('aria-label', r.name + ' 库内概率')
      row.append(
        el('span', r.rank, 'position'),
        el('span', r.name + (item.rank === r.rank ? ' · 标称' : ''), 'name'),
        item.calibrated ? meter : el('span'),
        el('span', item.calibrated ? percent(r.probability) : (r.score?.toFixed(3) ?? '—'), 'value'),
      )
      rows.append(row)
    }
    root.append(rows, el('p', '候选只覆盖参考库内的模型，无法单独证明真实身份。', 'hint'))
  }
  if (item.rows?.length) {
    const details = el('details')
    details.open = true
    details.append(el('summary', '采样与路由明细 · ' + item.used + ' / ' + item.attempted + ' 条有效'))
    item.rows.forEach((row, i) => {
      const li = el('div', null, 'sample'),
        trace = row.trace
      const box = el('div')
      box.append(el('code', traceLabel(trace)))
      box.append(
        el(
          'p',
          [
            row.valid ? '有效整数 ' + row.count + ' / ' + row.expected : '无效样本',
            row.httpStatus ? 'HTTP ' + row.httpStatus : null,
            row.released === true ? '对话已释放' : row.released === false ? '未收到释放回执' : null,
            (row.ms / 1000).toFixed(1) + ' 秒',
            row.state === 'truncated' ? '已截取' : null,
            row.anomalous ? '分布异常' : null,
            trace?.tries > 1 ? '网关尝试 ' + trace.tries + ' 次' : null,
            trace?.account ? '本轮账号 ' + trace.account : null,
            trace?.effort && trace.effort !== item.effort ? '实际强度 ' + trace.effort : null,
            trace?.pinOK === true ? '账号已核对' : trace?.pinOK === false ? '账号不符' : null,
          ]
            .filter(Boolean)
            .join(' · '),
          'hint',
        ),
      )
      if (trace?.served || trace?.wire)
        box.append(
          el(
            'p',
            [trace.wire ? '发出型号 ' + trace.wire : null, trace.served ? '上游自报 ' + trace.served : null]
              .filter(Boolean)
              .join(' · '),
            'hint',
          ),
        )
      if (row.error) box.append(el('p', row.error, 'hint warn'))
      li.append(el('span', i + 1, 'index' + (row.valid ? '' : ' failed')), box)
      details.append(li)
    })
    root.append(details)
  }
}
function changeTab(history) {
  for (const [id, selected] of [
    ['history', history],
    ['detect', !history],
  ]) {
    show(id + 'Page', selected)
    $(id + 'Tab').setAttribute('aria-selected', String(selected))
    $(id + 'Tab').tabIndex = selected ? 0 : -1
  }
  show('clearConfirm', false)
  if (history) renderHistory(true)
}
function actionButton(label, fn) {
  const b = el('button', label, 'textbtn')
  b.type = 'button'
  b.onclick = fn
  return b
}
function loadSettings(item, message) {
  if (ui.active || ui.loading || ui.bankBusy || ui.queue.length) {
    message.textContent = '请先等任务结束，并清空或完成待测列表。'
    return
  }
  const r = ui.data?.routes.find((x) => x.id === item.route)
  const p = r && !r.group && r.model ? provider(r.provider) : null
  if (!p || !p.routes.some((x) => x.id === r.id)) {
    message.textContent = '旧记录的供应商或型号已不在当前检测列表中，请手动选择。'
    return
  }
  if (r.model.toLowerCase() !== String(item.expected || '').toLowerCase()) {
    message.textContent = '旧记录的标称型号与当前检测到的型号不同，无法直接载入。'
    return
  }
  if (
    !r.efforts.includes(item.effort) ||
    (item.pinned && !r.accounts.some((a) => a.id === item.accountRef)) ||
    ![1, 2, 3].includes(item.count) ||
    !Array.from($('timeout').options).some((o) => Number(o.value) === item.timeout)
  ) {
    message.textContent = '原账号或参数已不可用，请刷新并手动选择。'
    return
  }
  $('route').value = p.id
  listModels(p.id, r.id)
  syncRouteOptions({ account: item.pinned ? item.accountRef : '', effort: item.effort })
  $('account').value = item.pinned ? item.accountRef : ''
  $('effort').value = item.effort
  $('timeout').value = item.timeout
  ui.count = item.count
  sync()
  renderReport(item)
  changeTab(false)
  $('route').focus()
  if (item.mode === 'exec') {
    message.textContent = '旧记录使用旧版 codex exec 采样；已载入其余设置，当前仅支持 Codex 桌面端对话。'
    note('已载入其余设置。当前仅支持 Codex 桌面端对话。')
  } else {
    message.textContent = '已载入设置。确认后点击开始检测。'
    note('已载入设置。确认后点击开始检测。')
  }
}
function expandHistory(entry, item) {
  const pane = entry.querySelector('.savedReport')
  if (pane.childElementCount) return
  const actions = el('div', null, 'recordActions')
  const prompt = el('p', '', 'hint')
  prompt.setAttribute('role', 'status')
  const fallback = el('textarea')
  fallback.readOnly = true
  fallback.hidden = true
  fallback.rows = 6
  fallback.setAttribute('aria-label', '已选中摘要，可按 Ctrl+C 复制')
  const copyButton = actionButton('复制摘要', () => copy(item, copyButton, fallback, prompt))
  const use = actionButton('载入设置', () => loadSettings(item, prompt))
  const del = actionButton('删除记录', () => {
    confirm.hidden = false
  })
  const confirm = el('div', null, 'confirmBox')
  confirm.hidden = true
  confirm.append(
    '确认删除这条本机记录？',
    actionButton('确认删除', () => deleteHistory(item.id)),
    actionButton('取消', () => {
      confirm.hidden = true
    }),
  )
  use.disabled = del.disabled = !!ui.active
  del.classList.add('danger')
  actions.append(use, copyButton, del)
  const body = el('div', null, 'savedContent')
  pane.append(actions, prompt, confirm, fallback, body)
  reportBody(item, body)
}
function historyEntry(item) {
  const entry = el('details', null, 'historyEntry')
  entry.dataset.id = item.id
  const label = el('summary')
  const title = el('span', null, 'historyMain')
  const heading = historyHeading(item)
  if (!item.group) {
    const place = providerName((item.route || '').split('/')[0])
    if (place) heading.target = place + (item.accountRef ? ' · ' + item.accountRef.slice(0, 4) : '')
  }
  title.append(
    el('strong', heading.target + ' − ' + heading.model + ' − '),
    el('b', heading.score, heading.measured ? 'score' : 'noScore'),
  )
  const meta = el('span', null, 'historyMeta')
  const when = el('time', localTime(item.started))
  when.dateTime = new Date(item.started).toISOString()
  meta.append(when, ' · ' + modeLabel(item.mode) + ' · ' + item.effort)
  if (item.batchId) meta.append(' · 批量 ' + item.index + '/' + item.total)
  for (const text of heading.notes) meta.append(' · ' + text)
  const info = el('span', null, 'historyInfo')
  info.append(title, meta)
  label.append(info, el('span', item.title, 'chip ' + tone(item.status)))
  entry.append(label, el('div', null, 'savedReport'))
  entry.ontoggle = () => {
    if (entry.open) expandHistory(entry, item)
  }
  return entry
}
function renderHistory(force = false) {
  set('historyCount', ui.history.length)
  const list = $('history')
  set('historyWarning', ui.historyWarning || '')
  show('historyWarning', !!ui.historyWarning)
  set(
    'historyPolicy',
    (ui.persistent ? '本机保存最近 ' + ui.historyLimit + ' 项。' : '本次预览仅保留临时记录。') +
      '标题按“检测目标 − 模型 − 置信度”显示。箭头从标称型号指向首位候选，百分比是首位在 Dubias 库内的相对概率。点击标题展开报告。',
  )
  const query = value('findHistory').trim().toLowerCase(),
    filter = value('historyFilter')
  const key = [query, filter, !!ui.active, ...ui.history.map((r) => r.id)].join('|')
  if (!force && ui.historyKey === key) return
  ui.historyKey = key
  const prior = new Map(
    Array.from(list.children)
      .filter((x) => x.dataset.id)
      .map((x) => [x.dataset.id, x]),
  )
  const matches = ui.history.filter((r) => {
    const category = ['match', 'different', 'failed', 'cancelled'].includes(r.status) ? r.status : 'other'
    return (
      (!filter || filter === category) &&
      (!query ||
        [
          r.route,
          providerName((r.route || '').split('/')[0]),
          r.expected,
          displayTarget(r),
          r.title,
          localTime(r.started),
          r.candidates?.[0]?.name,
          r.effort,
          modeLabel(r.mode),
        ]
          .join(' ')
          .toLowerCase()
          .includes(query))
    )
  })
  list.replaceChildren(
    ...matches.map((item) => {
      const entry = prior.get(item.id) || historyEntry(item)
      for (const b of entry.querySelectorAll('.recordActions button'))
        if (b.textContent === '载入设置' || b.textContent === '删除记录') b.disabled = !!ui.active
      if (ui.active && entry.querySelector('.confirmBox')) entry.querySelector('.confirmBox').hidden = true
      return entry
    }),
  )
  set(
    'found',
    !ui.history.length
      ? '暂无检测记录。完成检测后可在这里查看。'
      : matches.length
        ? '显示 ' + matches.length + ' / ' + ui.history.length + ' 项，按检测时间从新到旧排列。'
        : '没有符合条件的记录。',
  )
}
async function deleteHistory(id) {
  if (ui.active || ui.loading) return
  ui.loading = true
  sync()
  try {
    await api(id ? 'history/remove' : 'clear', id ? { id } : {})
    show('clearConfirm', false)
    if (!id) {
      $('findHistory').value = ''
      $('historyFilter').value = ''
    }
    err()
    applyState(await api('state'))
  } catch (e) {
    err(e.message)
  } finally {
    ui.loading = false
    sync()
  }
}
function updateClock() {
  if (ui.active) set('elapsed', '已用时 ' + formatDuration(Date.now() - ui.active.started))
}
function applyState(data) {
  const last = ui.active
  if (data.historyLimit) {
    ui.historyLimit = data.historyLimit
    ui.historyWarning = data.historyWarning
    ui.persistent = data.persistent
  }
  ui.active = data.active
  ui.history = data.history
  ui.batch = data.batch || null
  renderBatch()
  clearTimeout(ui.poll)
  clearInterval(ui.timer)
  renderHistory()
  sync()
  if (ui.active) {
    renderReport(null)
    const active = ui.active
    const targets = active.targets || []
    const plan = active.plan
    const running = targets.filter((t) => t.state === 'running')
    const scoring = targets.filter((t) => t.state === 'scoring')
    const activeSamples = running.reduce((n, t) => n + (t.progress?.active || 0), 0)
    if (active.stopping) set('jobTitle', '正在停止采样')
    else if (plan) {
      const done = ui.history.filter((x) => x.batchId === active.id).length
      set(
        'jobTitle',
        scoring.length && !running.length
          ? 'Dubias 本地评分中'
          : running.length
            ? '批量检测中 · 同时进行 ' + activeSamples + ' 条对话'
            : '批量检测中 · 已完成 ' + done + ' / ' + plan.length,
      )
    } else {
      const t = targets[0] || active
      const p = t.progress
      set(
        'jobTitle',
        t.state === 'scoring' || p?.stage === 'scoring'
          ? 'Dubias 本地评分中'
          : p?.stage === 'sampling'
            ? '桌面端对话 · 已完成 ' +
              p.done +
              ' / ' +
              t.count +
              (p.active > 1 ? ' · 进行中 ' + p.active + ' 条' : '')
            : 'Codex 桌面端对话采样中',
      )
    }
    if (plan) {
      const busyTargets = targets.filter((t) => t.state === 'running' || t.state === 'scoring')
      set(
        'jobTarget',
        busyTargets.length
          ? '同时进行：' +
              busyTargets
                .slice(0, 3)
                .map((t) =>
                  [providerName((t.route || '').split('/')[0]), t.expected, accountText(t)].join(' · '),
                )
                .join('、') +
              (busyTargets.length > 3 ? ' 等 ' + busyTargets.length + ' 项' : '') +
              ' · 进行中 ' +
              activeSamples +
              ' 条对话 / 上限 ' +
              active.concurrency +
              ' 条'
          : '共 ' +
              plan.length +
              ' 项 · 同时对话上限 ' +
              active.concurrency +
              ' 条 · 等待空闲对话',
      )
    } else {
      const t = targets[0] || active
      set(
        'jobTarget',
        [
          providerName((t.route || '').split('/')[0]),
          '标称 ' + t.expected,
          t.count + ' 条样本',
          t.effort,
          accountText(t),
        ].join(' · '),
      )
    }
    updateClock()
    ui.timer = setInterval(updateClock, 1000)
    ui.poll = setTimeout(poll, 1200)
  } else {
    const item = (!last && ui.history.find((x) => x.id === ui.selected)) || ui.history[0]
    renderReport(item)
    if (last && item) {
      note(item.title)
      if (matchMedia('(max-width:715px)').matches) $('report').scrollIntoView({ block: 'start' })
    }
  }
}
async function poll() {
  try {
    const state = await api('state')
    err()
    applyState(state)
  } catch (e) {
    err(e.message)
    ui.poll = setTimeout(poll, 4500)
  }
}
async function run() {
  if (ui.active || ui.loading || $('run').disabled) return
  ui.loading = true
  sync()
  err()
  try {
    const batch = ui.queue.length > 0
    const concurrency = currentConcurrency()
    const job = batch
      ? await api('batch', { items: ui.queue, concurrency })
      : await api('run', { ...targetInput(), concurrency })
    if (batch) {
      ui.queue = []
      set('queueHint', '')
      clearPicks()
      renderPicks()
      $('builder').open = false
      renderQueue()
    }
    applyState({
      active: job,
      history: ui.history,
      batch: job.plan
        ? {
            id: job.id,
            started: job.started,
            total: job.plan.length,
            samples: job.plan.reduce((n, t) => n + t.count, 0),
            completed: 0,
            concurrency: job.concurrency,
          }
        : null,
    })
    note('检测已开始')
    if (matchMedia('(max-width:715px)').matches) $('report').scrollIntoView({ block: 'nearest' })
  } catch (e) {
    err(e.message)
    try {
      applyState(await api('state'))
    } catch {}
  } finally {
    ui.loading = false
    sync()
  }
}
async function cancel() {
  if (!ui.active) return
  $('cancel').disabled = true
  try {
    await api('cancel', { id: ui.active.id })
    if (ui.active) ui.active.stopping = true
    sync()
  } catch (e) {
    err(e.message)
    sync()
  }
}
async function copy(
  r = ui.history.find((r) => r.id === ui.selected),
  button = $('copy'),
  fallback = $('copyText'),
  prompt = null,
) {
  if (!r) return
  const place = r.group ? r.route : providerName((r.route || '').split('/')[0])
  const lines = [
    (ui.data?.demo ? '【模拟网关】' : '') + 'GPT 指纹检测 · ' + localTime(r.started),
    evidence(r),
    '供应商 ' +
      place +
      ' · 标称 ' +
      r.expected +
      ' · 强度 ' +
      r.effort +
      ' · ' +
      (r.pinned ? '指定账号' : '按策略分配'),
    r.title,
    r.detail,
    ...(r.warnings || []),
  ]
  if (r.bank)
    lines.push(
      '有效样本 ' +
        r.used +
        '/' +
        r.attempted +
        ' · 参考库 ' +
        r.bank.date +
        ' · ' +
        r.bank.models +
        ' 个候选',
    )
  for (const x of r.candidates || [])
    lines.push(
      x.rank +
        '. ' +
        x.name +
        ' ' +
        (r.calibrated ? '库内概率 ' + percent(x.probability) : '分数 ' + x.score?.toFixed(3)),
    )
  for (const [i, row] of (r.rows || []).entries()) {
    const t = row.trace
    lines.push(
      [
        '样本 ' + (i + 1),
        traceLabel(t),
        row.httpStatus ? 'HTTP ' + row.httpStatus : null,
        row.released === true ? '对话已释放' : row.released === false ? '未收到释放回执' : null,
        row.error || '有效整数 ' + row.count,
        t?.wire ? '发出型号 ' + t.wire : null,
        '上游自报 ' + (t?.served || '未提供'),
        t?.effort ? '实际强度 ' + t.effort : null,
        t?.account ? '本轮账号 ' + t.account : null,
        t?.pinOK === true ? '账号已核对' : t?.pinOK === false ? '账号不符' : null,
      ]
        .filter(Boolean)
        .join(' · '),
    )
  }
  lines.push('仅供排查，无法单独证明模型身份。')
  const text = lines.join('\n')
  try {
    await navigator.clipboard.writeText(text)
    button.textContent = '已复制'
    setTimeout(() => {
      button.textContent = '复制摘要'
    }, 1800)
  } catch {
    if (prompt) prompt.textContent = '摘要已选中，可按 Ctrl+C 复制。'
    else show('copyFallback', true)
    fallback.hidden = false
    fallback.value = text
    fallback.select()
  }
}
$('addPicked').onclick = addPicks
$('pickSameModel').onclick = pickSameModel
$('pickAll').onclick = pickAll
$('pickClear').onclick = pickClear
$('emptyQueue').onclick = () => {
  ui.queue = []
  set('queueHint', '')
  renderQueue()
}
$('copyBatch').onclick = copyBatch
$('checkBank').onclick = () => manageBank('check', true)
$('installBank').onclick = () => manageBank('update')
$('restoreBank').onclick = () => manageBank('restore')
$('route').onchange = chooseProvider
$('expected').onchange = chooseModel
$('effort').onchange = referenceHint
$('account').onchange = () => {
  syncCurrentPick()
  renderPicks()
  reportHeading()
  sync()
}
$('timeout').onchange = reportHeading
$('concurrency').onchange = () => {
  ui.concurrency = currentConcurrency()
  sync()
}
for (const b of document.querySelectorAll('[data-count]'))
  b.onclick = () => {
    ui.count = Number(b.dataset.count)
    sync()
  }
$('run').onclick = run
$('cancel').onclick = cancel
$('refresh').onclick = refresh
$('copy').onclick = () => copy()
$('clear').onclick = () => show('clearConfirm', true)
$('confirmClear').onclick = () => deleteHistory()
$('keepAll').onclick = () => show('clearConfirm', false)
$('findHistory').oninput = () => renderHistory()
$('historyFilter').onchange = () => renderHistory()
for (const id of ['historyTab', 'detectTab']) {
  $(id).onclick = () => changeTab(id === 'historyTab')
  $(id).onkeydown = (e) => {
    if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) {
      e.preventDefault()
      const history = e.key === 'End' || (e.key !== 'Home' && id !== 'historyTab')
      changeTab(history)
      $(history ? 'historyTab' : 'detectTab').focus()
    }
  }
}
// After the Magpie boot page navigates, the parent can still send its documented page events.
// Only update local display/selection. A run always requires the start button.
addEventListener('message', (event) => {
  if (parent === window || event.source !== parent || event.data?.magpie !== 1) return
  const { event: kind, data } = event.data
  if (kind === 'theme' && typeof data?.dark === 'boolean') {
    params.set('theme', data.dark ? 'dark' : 'light')
    color()
  }
  if (kind !== 'action' || data?.id !== 'codex-dubias' || !data.provider?.id || ui.active) return
  changeTab(false)
  const id = data.provider.id
  params.set('provider', id)
  if (!ui.data || ui.loading) return
  const p = ui.providers.find((x) => x.id === id)
  if (!p) {
    err('该供应商没有检测到可用的 GPT 型号，请手动选择。')
    $('route').value = ''
    listModels('')
    syncRouteOptions()
    return
  }
  err()
  $('route').value = p.id
  listModels(p.id)
  syncRouteOptions()
})
refresh()
