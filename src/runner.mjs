import { spawn, execFile } from 'node:child_process'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { generateChallenges } from './challenges.mjs'
import { sampleThread } from './thread.mjs'
import { createLimiter } from './limiter.mjs'
import {
  childEnvironment,
  desktopClient,
  findCodex,
  findExecutable,
  getLibrary,
  makeConfig,
  DEFAULT_CONCURRENCY,
  MAX_CONCURRENCY,
} from './config.mjs'

const windows = process.platform === 'win32'
const maxBytes = 2 * 1024 * 1024
// Offline lmfpd scoring is CPU-bound; keep a few targets from spawning it all at once.
const scoringSlots = createLimiter(2)
export class CheckError extends Error {}

export function classifyError(value, routeStatus) {
  // Codex can include the entire child stderr, including local file names. Return only fixed messages.
  const text = typeof value === 'string' ? value : ''
  const fromCli = text.match(/(?:\bHTTP(?:\/\d(?:\.\d)?)?\s+|\bstatus(?:\s+code)?[\s:=]+)([45]\d\d)\b/i)?.[1]
  const httpStatus = fromCli ? Number(fromCli) : routeStatus >= 400 && routeStatus < 600 ? routeStatus : null
  const message = (detail, code = '') => ({ detail, code, httpStatus })
  if (text === 'thread-start' || text === 'thread-protocol')
    return message(
      '当前原生 Codex 未完成交互式客户端对话协议，请检查 CLI 版本是否支持隔离的桌面端会话。',
      'thread-protocol',
    )
  if (text === 'thread-isolation')
    return message('无法核实这是独立的桌面端对话，或路由与所选不一致，已停止采样。', text)
  if (text === 'thread-release')
    return message('未收到桌面端对话的释放清理确认。已关闭本次 CLI 进程，未采用这条回答。', text)
  if (text === 'thread-empty') return message('桌面端对话未返回最终回答。', text)
  if (text === 'stopped-early')
    return message('同组另一条样本失败，这条对话已停止，未采用这条回答。', text)
  if (
    httpStatus === 403 &&
    /仅支持[^。\r\n]{0,90}交互式[^。\r\n]{0,35}客户端|(?:only (?:supports?|allows?)|requires?)\s+(?:the\s+)?(?:latest\s+)?(?:official\s+)?interactive (?:coding )?client/i.test(
      text,
    )
  )
    return message(
      '上游要求使用官方交互式编程客户端；本次按 Codex 桌面端身份发起的对话仍被拒绝。',
      'interactive-client-only',
    )
  if (httpStatus === 401) return message('网关或中转站未通过身份验证，请在 Magpie 里检查所选账号的凭据。')
  if (httpStatus === 403 || /unauthori[zs]ed|forbidden|not authenticated/i.test(text))
    return message('网关或中转站拒绝访问，请检查账号、模型权限和供应商的客户端限制。')
  if (httpStatus === 429 || /rate limit|quota|exhausted/i.test(text))
    return message('请求受限或额度不足，可稍后复测、降低同时对话数或检查该账号。')
  if (httpStatus === 404 || /unknown model|model.*not found|unsupported model/i.test(text))
    return message('找不到该路由或型号，请刷新列表并检查供应商。')
  if (httpStatus >= 500) return message('上游不可用或转发失败，请检查 Magpie 及中转站。')
  if (httpStatus === 400 || /bad request/i.test(text))
    return message('上游不支持本次请求，请检查型号和推理强度。')
  return message(otherError(text))
}

export function describeError(text) {
  return classifyError(text).detail
}

function otherError(text) {
  if (/too few valid numbers/i.test(text)) return '有效整数不足，无法采用这条回答。'
  if (
    /strict-config|unknown field|configuration setting|config\.toml|config file|unrecognized.*arg/i.test(text)
  )
    return '当前 Codex CLI 不接受所需的配置或参数，请检查原生 CLI 版本。'
  if (/timed out|timeout|deadline exceeded/i.test(text))
    return '等待 Codex 回答超时，可增加单条时限或减少同时对话数。'
  if (/no such file|enoent|not found.*executable/i.test(text))
    return '找不到原生 Codex 或 Node，请检查插件设置中的路径。'
  if (/unexpected codex cli item/i.test(text)) return 'Codex 产生了额外动作，Dubias 未采用此样本。'
  if (/connect|network|fetch failed|unavailable/i.test(text))
    return '连接失败或上游不可用，请检查 Magpie 及中转站。'
  if (/unsupported/i.test(text)) return '上游不支持本次请求，请检查型号和推理强度。'
  return 'Codex CLI 没有返回可用的数字回答，请检查网关与 CLI 状态。'
}

// Kill only the Codex process tree created for this conversation.
function stopTree(child) {
  if (child.exitCode != null || child.signalCode != null || !child.pid) return
  if (windows) {
    execFile(
      join(process.env.SystemRoot || 'C:/Windows', 'System32', 'taskkill.exe'),
      ['/PID', String(child.pid), '/T', '/F'],
      { windowsHide: true, timeout: 5000 },
      (error) => {
        if (error && child.exitCode == null) child.kill('SIGKILL')
      },
    )
  } else {
    try {
      process.kill(-child.pid, 'SIGKILL')
    } catch {
      child.kill('SIGKILL')
    }
  }
}

function capture(exe, args, { cwd, env, signal, timeout }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new CheckError('已取消。'))
    const child = spawn(exe, args, {
      cwd,
      env,
      windowsHide: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: !windows,
    })
    let problem,
      stdout = '',
      stderr = ''
    const stop = (message) => {
      if (problem) return
      problem = new CheckError(message)
      stopTree(child)
    }
    const abort = () => stop('已取消。')
    const timer = setTimeout(() => stop('进程等待超时，已停止本次检测。'), timeout)
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      if (problem) return
      stdout += chunk
      if (stdout.length > maxBytes) stop('检测器输出超过预期，已停止。')
    })
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-8192)
    })
    child.on('error', () => {
      problem ||= new CheckError('无法启动进程，请检查原生 Codex 与 Node 的路径和权限。')
    })
    child.once('close', (code) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      if (problem) reject(problem)
      else resolve({ code, stdout, stderr })
    })
  })
}

export async function runtime(options = {}) {
  const node = findExecutable('node', options.nodePath)
  const codex = await findCodex(options.codexPath)
  if (!node) throw new CheckError('未找到 Node.js，请安装 Node.js 22+ 或设置 nodePath。')
  if (!codex) throw new CheckError('未找到原生 Codex，请设置 codexPath。Windows 需要 codex.exe。')
  const opt = { cwd: tmpdir(), env: childEnvironment(tmpdir()), timeout: 10000 }
  const [n, c] = await Promise.all([capture(node, ['--version'], opt), capture(codex, ['--version'], opt)])
  if (n.code || !(Number(n.stdout.match(/^v(\d+)/)?.[1]) >= 22))
    throw new CheckError('请配置 Node.js 22 或更高版本。')
  const codexVersion = c.stdout.match(/codex(?:-cli)?\s+([0-9][\w.\-+]*)/i)?.[1]
  if (c.code || !codexVersion) throw new CheckError('无法确认原生 Codex 版本，请检查 codexPath。')
  return { node, codex, nodeVersion: n.stdout.trim(), codexVersion }
}

// Every conversation (and the offline scoring process) gets its own temporary directory.
// Only Codex Desktop app-server conversations are sampled; lmfpd only scores their final text.
export async function execute(opts, binaries, signal, progress, slots) {
  const bank = opts.library || getLibrary()
  if (opts.mode !== undefined && opts.mode !== 'thread')
    throw new CheckError('仅支持 Codex 桌面端交互对话检测。')
  const concurrency = opts.concurrency === undefined ? DEFAULT_CONCURRENCY : opts.concurrency
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > MAX_CONCURRENCY)
    throw new CheckError('无效的同时对话数。')
  const root = await mkdtemp(join(tmpdir(), 'dubias-run-'))
  try {
    return await runThreads({
      opts: { ...opts, concurrency },
      binaries,
      bank,
      signal,
      progress,
      slots,
      root,
    })
  } finally {
    try {
      await rm(root, { recursive: true, force: true, maxRetries: 12, retryDelay: 200 })
    } catch {
      throw new CheckError(
        '无法清理本轮系统临时目录 ' +
          root.slice(root.lastIndexOf('dubias-run-')) +
          '，请检查占用或权限。',
      )
    }
  }
}

// Run up to concurrency ephemeral conversations at once under one shared slot pool.
// A failed conversation stops its target from starting more samples and aborts in-flight siblings.
// No response is retried or substituted; only final messages from isolated threads are scored.
export async function runThreads({
  opts,
  binaries,
  bank,
  signal,
  progress,
  slots,
  root,
  sample = sampleThread,
}) {
  if (!root) throw new CheckError('缺少临时目录。')
  const challenges = generateChallenges(opts.count)
  const client = desktopClient(binaries.codex, binaries.codexVersion)
  const limit = slots || createLimiter(opts.concurrency)
  const stop = new AbortController()
  const targetSignal = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal
  const seen = new Set()
  let activeCount = 0,
    doneCount = 0,
    fatal = null
  const notify = () =>
    progress?.({ stage: 'sampling', done: doneCount, active: activeCount, total: opts.count })

  const runSample = async (challenge, index) => {
    const acquired = await limit.acquire(targetSignal)
    if (!acquired) return null
    let home = '',
      started = false
    try {
      if (targetSignal.aborted) return null
      home = join(root, 'sample-' + (index + 1))
      const work = join(home, 'work')
      await mkdir(home, { mode: 0o700 })
      await mkdir(work, { mode: 0o700 })
      await writeFile(
        join(home, 'config.toml'),
        makeConfig({ ...opts, codexVersion: binaries.codexVersion }),
        { flag: 'wx', mode: 0o600 },
      )
      if (targetSignal.aborted) return null
      const env = { ...childEnvironment(home), TMP: work, TEMP: work, TMPDIR: work }
      started = true
      activeCount++
      notify()
      const sampleResult = await sample({
        codex: binaries.codex,
        cwd: work,
        env,
        opts,
        prompt: challenge.prompt,
        signal: targetSignal,
        seen,
        stopTree,
        client,
      })
      if (sampleResult.error && !stop.signal.aborted && !signal?.aborted) stop.abort('stopped-early')
      return { index, sample: sampleResult }
    } catch (e) {
      if (!signal?.aborted && !stop.signal.aborted) {
        fatal ||=
          e instanceof CheckError
            ? e
            : new CheckError('无法准备或启动 Codex 桌面端对话，请检查临时目录和原生 CLI。')
        stop.abort('stopped-early')
      }
      return null
    } finally {
      if (started) {
        activeCount--
        doneCount++
        notify()
      }
      if (home) await rm(home, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 }).catch(() => {})
      limit.release()
    }
  }

  const settled = await Promise.all(challenges.map((challenge, index) => runSample(challenge, index)))
  if (signal?.aborted) throw new CheckError('已取消。')
  if (fatal) throw fatal
  const entries = settled.filter(Boolean).sort((a, b) => a.index - b.index)
  if (!entries.length) throw new CheckError('没有可评分的桌面端对话。')
  const samples = entries.map((entry) => entry.sample)
  const outputs = entries.map(({ index, sample: s }) => ({
    text: s.text,
    expected_count: challenges[index].expected_count,
  }))

  progress?.({ stage: 'scoring', done: doneCount, active: 0, total: opts.count })
  const scoreHome = join(root, 'score')
  const scoreWork = join(scoreHome, 'work')
  await mkdir(scoreHome, { mode: 0o700 })
  await mkdir(scoreWork, { mode: 0o700 })
  const input = join(scoreHome, 'outputs.json')
  await writeFile(input, JSON.stringify({ outputs }), { flag: 'wx', mode: 0o600 })
  const gotScoreSlot = await scoringSlots.acquire(signal)
  if (!gotScoreSlot) throw new CheckError('已取消。')
  let code, stdout
  try {
    ;({ code, stdout } = await capture(
      binaries.node,
      [
        bank.entry,
        '--input',
        input,
        ...(bank.bankPath ? ['--bank', bank.bankPath] : []),
        '--json',
        '--no-update-check',
      ],
      {
        cwd: scoreWork,
        env: { ...childEnvironment(scoreHome), TMP: scoreWork, TEMP: scoreWork, TMPDIR: scoreWork },
        signal,
        timeout: 35000,
      },
    ))
  } finally {
    scoringSlots.release()
  }
  let report
  try {
    report = JSON.parse(stdout)
  } catch {
    throw new CheckError('Dubias 未返回离线评分结果。')
  }
  validateThreadScore(report, outputs, bank, code)
  const round = report.rounds[0]
  round.samples.forEach((row, i) => {
    const s = samples[i]
    if (s.error) row.error = s.error
    row.transportSessionId = s.transportSessionId
    row.startedAt = s.startedAt
    row.finishedAt = s.finishedAt
    row.released = s.released
  })
  // Keep the plugin's provenance distinct from lmfpd's offline scoring metadata.
  report.sampling = {
    transport: 'codex-app-server',
    planned: opts.count,
    concurrency: opts.concurrency,
    client: client.name,
    build: client.version,
  }
  return report
}

export function validateThreadScore(report, outputs, bank, code) {
  const rows = report?.rounds?.[0]?.samples
  if (
    report?.schema !== 'fpd-detection-v1' ||
    report.request != null ||
    report.cancelled ||
    report.bank?.reference_sha256 !== bank.hash ||
    report.bank.models !== bank.count ||
    report.rounds?.length !== 1 ||
    !Array.isArray(rows) ||
    rows.length !== outputs.length ||
    ![1, 2, 3].includes(rows.length) ||
    ![0, 1].includes(code) ||
    rows.some(
      (row, i) =>
        !['complete', 'truncated', 'failed'].includes(row?.state) ||
        row.expectedCount !== outputs[i].expected_count ||
        row.rawText !== outputs[i].text ||
        (!outputs[i].text && row.state !== 'failed'),
    )
  )
    throw new CheckError('Dubias 离线报告与本次桌面端对话不匹配，已停止判读。')
}
