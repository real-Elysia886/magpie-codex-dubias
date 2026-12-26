import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { safeRoute, isGPT } from './config.mjs'

export const MAX_HISTORY = 100
export const historyRoot = join(
  process.env.LOCALAPPDATA || join(homedir(), '.local', 'share'),
  'magpie-codex-dubias',
  'history',
)
const maxBytes = 4 * 1024 * 1024
const fields =
  'id started finished created pluginVersion codexVersion desktopBuild route mode expected count effort pinned accountRef group timeout batchId index total status title detail requested used rank calibrated transport attempted released sessionCount'.split(
    ' ',
  )
const sampleFields = 'valid released anomalous state count expected ms error errorCode httpStatus'.split(' ')
const traceFields = 'model served wire asked effort httpStatus matchedRoute tries pinOK account'.split(' ')
const candFields = 'model name rank probability score'.split(' ')
const bankFields = ['models', 'version', 'hash', 'date']
function pick(source, keys) {
  const out = {}
  for (const key of keys) {
    const v = source?.[key]
    if (v === null || typeof v === 'boolean' || Number.isFinite(v)) out[key] = v
    if (typeof v === 'string') out[key] = v.slice(0, 1024)
  }
  return out
}
// Keep only report fields. Never serialize the transport object or its raw text,
// prompts, processes, headers, gateway pins, or Codex conversation identifiers.
export function historyItem(item) {
  const out = pick(item, fields)
  if (
    !safeRoute(out.route) ||
    !isGPT(out.expected) ||
    !Number.isSafeInteger(out.started) ||
    !Number.isSafeInteger(out.finished) ||
    !Number.isFinite(new Date(out.started).getTime()) ||
    !Number.isFinite(new Date(out.finished).getTime()) ||
    !/^[a-f0-9-]{36}$/.test(out.id) ||
    !['exec', 'thread'].includes(out.mode) ||
    typeof out.title !== 'string' ||
    (out.desktopBuild != null && !/^\d{1,4}\.\d{1,6}\.\d{1,8}$/.test(out.desktopBuild)) ||
    (out.accountRef && !/^[a-f0-9]{16}$/.test(out.accountRef))
  )
    throw new Error('Invalid report')
  if (item.bank) out.bank = pick(item.bank, bankFields)
  if (Array.isArray(item.candidates))
    out.candidates = item.candidates.slice(0, 6).map((c) => pick(c, candFields))
  if (Array.isArray(item.rows))
    out.rows = item.rows
      .slice(0, 3)
      .map((r) => ({ ...pick(r, sampleFields), trace: r?.trace ? pick(r.trace, traceFields) : null }))
  if (Array.isArray(item.warnings))
    out.warnings = item.warnings
      .filter((w) => typeof w === 'string')
      .slice(0, 12)
      .map((w) => w.slice(0, 512))
  return out
}
export async function openHistory(root, port) {
  const file = root && join(root, 'reports-' + port + '.json')
  let history = [],
    warning = '',
    unreadable = false
  if (file) {
    try {
      if ((await stat(file)).size > maxBytes) throw new Error()
      const data = JSON.parse(await readFile(file, 'utf8'))
      if (data?.schema !== 1 || !Array.isArray(data.reports)) throw new Error()
      history = data.reports.slice(0, MAX_HISTORY).map(historyItem)
    } catch (e) {
      if (e.code !== 'ENOENT') {
        unreadable = true
        warning =
          '本机记录无法读取。为保留原文件，新结果暂存于内存。请先备份或修复文件，也可确认清空后重新保存。'
      }
    }
  }
  async function save(items) {
    if (!file) return
    if (!items.length) {
      await rm(file, { force: true })
      unreadable = false
      return
    }
    if (unreadable) throw new Error('History unreadable')
    const bytes = JSON.stringify({ schema: 1, reports: items.slice(0, MAX_HISTORY).map(historyItem) })
    if (Buffer.byteLength(bytes) > maxBytes) throw new Error('History too large')
    await mkdir(root, { recursive: true, mode: 0o700 })
    const temp = join(root, 'reports-' + randomUUID() + '.tmp')
    try {
      await writeFile(temp, bytes, { flag: 'wx', mode: 0o600 })
      await rename(temp, file)
    } finally {
      await rm(temp, { force: true }).catch(() => {})
    }
  }
  const state = {
    active: null,
    history,
    batch: null,
    historyLimit: MAX_HISTORY,
    persistent: !!file,
    historyWarning: warning,
  }
  let writing = Promise.resolve()
  function persist(items = state.history) {
    const job = writing.then(async () => {
      try {
        await save(items)
        state.historyWarning = ''
        return true
      } catch {
        if (!unreadable)
          state.historyWarning = '未能保存本机记录。新结果仅在当前进程中可用，请检查磁盘空间和目录权限。'
        return false
      }
    })
    writing = job.catch(() => {})
    return job
  }
  return { state, persist }
}
