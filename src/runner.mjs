import { spawn, execFile } from 'node:child_process'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { generateChallenges } from './challenges.mjs'
import { sampleThread } from './thread.mjs'
import {
  childEnvironment,
  desktopClient,
  findCodex,
  findExecutable,
  getLibrary,
  makeConfig,
  EFFORTS,
  safeRoute,
} from './config.mjs'

const windows = process.platform === 'win32'
const maxBytes = 2 * 1024 * 1024
export class CheckError extends Error {}

export function classifyError(value, routeStatus, mode = 'exec') {
  // FPD can include the entire child stderr, including local file names. Return only fixed messages.
  const text = typeof value === 'string' ? value : ''
  const fromCli = text.match(/(?:\bHTTP(?:\/\d(?:\.\d)?)?\s+|\bstatus(?:\s+code)?[\s:=]+)([45]\d\d)\b/i)?.[1]
  const httpStatus = fromCli ? Number(fromCli) : routeStatus >= 400 && routeStatus < 600 ? routeStatus : null
  const message = (detail, code = '') => ({ detail, code, httpStatus })
  if (mode === 'thread') {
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
  }
  if (
    httpStatus === 403 &&
    /仅支持[^。\r\n]{0,90}交互式[^。\r\n]{0,35}客户端|(?:only (?:supports?|allows?)|requires?)\s+(?:the\s+)?(?:latest\s+)?(?:official\s+)?interactive (?:coding )?client/i.test(
      text,
    )
  )
    return message(
      mode === 'thread'
        ? '上游要求使用官方交互式编程客户端；本次按 Codex 桌面端身份发起的对话仍被拒绝。'
        : '上游要求使用官方交互式编程客户端。本次 Dubias 通过非交互式 codex exec 采样，上游未返回模型回答。',
      'interactive-client-only',
    )
  if (httpStatus === 401) return message('网关或中转站未通过身份验证，请在 Magpie 里检查所选账号的凭据。')
  if (httpStatus === 403 || /unauthori[zs]ed|forbidden|not authenticated/i.test(text))
    return message('网关或中转站拒绝访问，请检查账号、模型权限和供应商的客户端限制。')
  if (httpStatus === 429 || /rate limit|quota|exhausted/i.test(text))
    return message('请求受限或额度不足，请检查该账号。')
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
  if (/timed out|timeout|deadline exceeded/i.test(text)) return '等待 Codex 回答超时，可增加单条时限。'
  if (/no such file|enoent|not found.*executable/i.test(text))
    return '找不到原生 Codex 或 Node，请检查插件设置中的路径。'
  if (/unexpected codex cli item/i.test(text)) return 'Codex 产生了额外动作，Dubias 未采用此样本。'
  if (/connect|network|fetch failed|unavailable/i.test(text))
    return '连接失败或上游不可用，请检查 Magpie 及中转站。'
  if (/unsupported/i.test(text)) return '上游不支持本次请求，请检查型号和推理强度。'
  return 'Codex CLI 没有返回可用的数字回答，请检查网关与 CLI 状态。'
}

// Kill only the detector process tree that was created for this run, including any codex exec children.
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

export function buildArgs(opts, env, bank = getLibrary()) {
  const { route, effort, count, timeout } = opts
  if (
    !safeRoute(route) ||
    !EFFORTS.includes(effort) ||
    ![1, 2, 3].includes(count) ||
    !Number.isInteger(timeout) ||
    timeout < 30 ||
    timeout > 600
  )
    throw new CheckError('无效的检测选项。')
  return [
    bank.entry,
    '--codex-cli',
    '--codex-cli-path',
    env.codex,
    '--model',
    route,
    '--effort',
    effort,
    '--count',
    String(count),
    '--parallel',
    '1',
    '--retries',
    '0',
    '--timeout',
    String(timeout),
    ...(bank.bankPath ? ['--bank', bank.bankPath] : []),
    '--no-update-check',
    '--json',
  ]
}

export async function execute(opts, binaries, signal, progress) {
  const bank = opts.library || getLibrary()
  if (opts.mode !== undefined && !['thread', 'exec'].includes(opts.mode))
    throw new CheckError('无效的采样方式。')
  const args = buildArgs(opts, binaries, bank)
  const home = await mkdtemp(join(tmpdir(), 'dubias-run-'))
  const temp = join(home, 'work')
  try {
    await mkdir(temp, { mode: 0o700 })
    await writeFile(
      join(home, 'config.toml'),
      makeConfig({ ...opts, codexVersion: binaries.codexVersion }),
      { flag: 'wx', mode: 0o600 },
    )
    const env = { ...childEnvironment(home), TMP: temp, TEMP: temp, TMPDIR: temp }
    if (opts.mode === 'thread')
      return await runThreads({ opts, binaries, bank, signal, env, home, temp, progress })
    const { code, stdout, stderr } = await capture(binaries.node, args, {
      cwd: home,
      env,
      signal,
      timeout: 1000 * (opts.timeout * opts.count + 35),
    })
    let report
    try {
      report = JSON.parse(stdout)
    } catch {
      throw new CheckError('Dubias 没有返回 JSON。' + describeError(stderr))
    }
    validateReport(report, opts, bank, code)
    return report
  } finally {
    try {
      await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 180 })
    } catch {
      throw new CheckError(
        '无法清理本轮系统临时目录 ' + home.slice(home.lastIndexOf('dubias-run-')) + '，请检查占用或权限。',
      )
    }
  }
}

// Only final messages from fresh, isolated native CLI threads enter Dubias' offline scorer.
// Never substitute a web request, never append a probe to a user's desktop conversation.
async function runThreads({ opts, binaries, bank, signal, env, home, temp, progress }) {
  const challenges = generateChallenges(opts.count)
  const client = desktopClient(binaries.codex, binaries.codexVersion)
  const samples = []
  const seen = new Set()
  for (const challenge of challenges) {
    if (signal?.aborted) throw new CheckError('已取消。')
    progress?.({ stage: 'sampling', index: samples.length + 1 })
    const sample = await sampleThread({
      codex: binaries.codex,
      cwd: temp,
      env,
      opts,
      prompt: challenge.prompt,
      signal,
      seen,
      stopTree,
      client,
    })
    if (signal?.aborted) throw new CheckError('已取消。')
    samples.push(sample)
    // A denied or broken conversation ends the run. Partial replies are never scored.
    if (sample.error) break
  }
  const outputs = samples.map(({ text }, i) => ({ text, expected_count: challenges[i].expected_count }))
  progress?.({ stage: 'scoring', index: samples.length })
  const input = join(home, 'outputs.json')
  await writeFile(input, JSON.stringify({ outputs }), { flag: 'wx', mode: 0o600 })
  const { code, stdout } = await capture(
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
      cwd: home,
      env,
      signal,
      timeout: 35000,
    },
  )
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
  // Keep the plugin's provenance distinct from lmfpd's own --codex-cli metadata.
  report.sampling = {
    transport: 'codex-app-server',
    planned: opts.count,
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

export function validateReport(report, opts, bank, code) {
  const req = report?.request
  if (
    report?.schema !== 'fpd-detection-v1' ||
    req?.transport !== 'codex-cli' ||
    req.model !== opts.route ||
    req.effort !== opts.effort ||
    req.count !== opts.count ||
    req.parallel !== 1 ||
    req.repeat !== 1 ||
    req.retries !== 0 ||
    req.timeout_seconds !== opts.timeout ||
    req.tokenizer ||
    req.image ||
    report.bank?.reference_sha256 !== bank.hash ||
    report.rounds?.length !== 1 ||
    !Array.isArray(report.rounds[0]?.samples) ||
    report.rounds[0].samples.length !== opts.count ||
    report.cancelled ||
    ![0, 1].includes(code)
  ) {
    throw new CheckError('Dubias 报告与本次 CLI 请求或参考库不匹配，已停止判读。')
  }
}
