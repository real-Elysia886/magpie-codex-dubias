// Same field and rounding as Dubias' ResultPanel and zh-CN number formatter.
const percentage = new Intl.NumberFormat('zh-CN', {
  style: 'percent', minimumFractionDigits: 1, maximumFractionDigits: 1,
})
const valid = (p) => Number.isFinite(p) && p >= 0 && p <= 1
export function percent(p) {
  return valid(p) ? percentage.format(p) : '—'
}
export function displayTarget(item) {
  let target = item.route
  if (!item.group && /[/]gpt-[0-9][a-z0-9._-]*$/i.test(target))
    target = target.slice(0, target.lastIndexOf('/'))
  return target + (item.accountRef ? ' · ' + item.accountRef.slice(0, 4) : '')
}
export function historyHeading(item) {
  const first = item.candidates?.[0]
  const declared = item.candidates?.find((x) => x.rank === item.rank)
  const name = first?.name || first?.model
  const target = displayTarget(item)
  const notes = []
  if (!item.group && item.route.includes('/') && !item.route.toLowerCase().endsWith('/' + item.expected))
    notes.push('请求 ' + item.route.slice(item.route.lastIndexOf('/') + 1))
  let model = item.expected
  let score = '未计算'
  let measured = false
  if (item.status === 'cancelled') score = '已取消'
  else if (item.status === 'failed') score = '未计算'
  else if (['route', 'mixed', 'unverified'].includes(item.status)) score = '待核实'
  else if (item.used < 3) score = '样本不足'
  else if (item.calibrated && item.used === 3 && first?.rank === 1 && name && valid(first.probability)) {
    measured = true
    score = percent(first.probability)
    if (item.rank !== 1) {
      model += ' → 首位 ' + name
      if (declared && valid(declared.probability))
        notes.push('标称第 ' + declared.rank + ' 名 · ' + percent(declared.probability))
      else notes.push('标称型号未收录')
    } else if (item.status === 'shared' || first.model !== item.expected || name.includes('/')) {
      model = name + '（共用指纹）'
      notes.push('标称 ' + item.expected)
    }
  }
  if (!measured && name && item.rank !== 1) notes.push('首位 ' + name)
  return { target, model, score, measured, notes }
}
