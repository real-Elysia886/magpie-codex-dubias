import { accessSync, constants, existsSync, readFileSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { createRequire } from 'node:module'
import { parse, stringify } from 'smol-toml'

export const PLUGIN_VERSION = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
).version
export const DEFAULT_PORT = 37651
export const DEFAULT_GATEWAY = 3425
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max']
export const DEFAULT_CONCURRENCY = 3
export const MAX_CONCURRENCY = 6
// The official Codex Desktop app runs the same `codex app-server` binary over stdio and
// introduces itself with this exact clientInfo name and the app's own build as its version.
// Relays that serve only the official interactive client recognize that identity.
export const DESKTOP_CLIENT = 'Codex Desktop'
// Used only when neither the installed app (owl-app.ini) nor Magpie's record of its last
// turn (codex-app.json) can be read. It is a real desktop build, never the CLI version.
export const DESKTOP_BUILD_FALLBACK = '26.1218.51550'
const desktopBuildRe = /^\d{1,4}\.\d{1,6}\.\d{1,8}$/
const codexVersionRe = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]{1,40})?(?:\+[0-9A-Za-z.]{1,40})?$/
const releaseOf = (v) => (typeof v === 'string' ? v.match(/^\d+\.\d+\.\d+/)?.[0] || '' : '')
export const isGPT = (s) => typeof s === 'string' && /^gpt-[0-9][a-z0-9._-]{0,79}$/i.test(s)
export const groupRoute = (id) => /^(?:group|auto)\//i.test(id)
export const modelOf = (id) => id.slice(id.lastIndexOf('/') + 1)
export const safeRoute = (id) =>
  typeof id === 'string' &&
  id.length <= 160 &&
  /^[\p{L}\p{N}_.-]+(?:\/[\p{L}\p{N}_.-]+)*$/u.test(id) &&
  !id.startsWith('-') &&
  (isGPT(modelOf(id)) || /^group\/[^/]+$/i.test(id))
export function port(value, fallback) {
  const n = Number(value ?? fallback)
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error('端口应为 1 至 65535 的整数')
  return n
}

export function localGatewayPort(option, addr = process.env.MAGPIE_ADDR) {
  if (option !== '' && option != null) return port(option)
  if (!addr) return DEFAULT_GATEWAY
  const match = /^(?:127\.0\.0\.1|0\.0\.0\.0|localhost|\[::\]|\[::1\])?:(\d{1,5})$/i.exec(addr)
  if (!match) throw new Error('本插件只支持本机的 Magpie 网关。')
  return port(match[1])
}

// Only read the active Magpie route. Never inherit provider credentials or desktop tools.
export function currentRoute(gatewayPort, home = process.env.CODEX_HOME || join(homedir(), '.codex')) {
  try {
    const config = parse(readFileSync(join(home, 'config.toml'), 'utf8'))
    const base = String(config.model_providers?.magpie?.base_url || '').replace(/\/$/, '')
    if (
      config.model_provider === 'magpie' &&
      ['127.0.0.1', 'localhost'].some((host) => base === 'http://' + host + ':' + gatewayPort + '/v1') &&
      safeRoute(config.model)
    )
      return config.model
  } catch {
    /* Manual selection is available even without a desktop config. */
  }
  return ''
}

function executable(p) {
  if (!p || !isAbsolute(p)) return false
  try {
    accessSync(p, constants.X_OK)
    return true
  } catch {
    return false
  }
}
export function findExecutable(name, custom = '') {
  const win = process.platform === 'win32'
  const file = name + (win ? '.exe' : '')
  const valid = (p) => executable(p) && basename(p).toLowerCase() === file
  if (custom) return valid(custom) ? custom : ''
  const candidates = []
  if (name === 'node' && !process.versions.bun) candidates.push(process.execPath)
  if (name === 'codex') candidates.push(process.env.CODEX_CLI_PATH, process.env.CODEX_CLI)
  const dirs = (process.env.PATH || process.env.Path || '')
    .split(delimiter)
    .map((p) => p.replace(/^"|"$/g, ''))
    .filter(isAbsolute)
  for (const dir of dirs) candidates.push(join(dir, file))
  if (win && name === 'codex') {
    const arch = process.arch === 'arm64' ? 'aarch64' : 'x86_64'
    const vendor = join('vendor', arch + '-pc-windows-msvc', 'codex', file)
    const target = 'codex-win32-' + process.arch
    for (const dir of [...dirs, join(process.env.APPDATA || '', 'npm')]) {
      const pkg = join(dir, 'node_modules', '@openai', 'codex')
      candidates.push(
        join(pkg, vendor),
        join(pkg, 'node_modules', '@openai', target, vendor),
        join(dir, 'node_modules', '@openai', target, vendor),
      )
    }
    candidates.push(join(homedir(), '.codex', 'bin', file), join(homedir(), '.local', 'bin', file))
  }
  return candidates.find(valid) || ''
}

let storePackage
export async function findCodex(custom) {
  const native = findExecutable('codex', custom)
  if (custom || native || process.platform !== 'win32') return native
  if (executable(storePackage)) return storePackage
  // WindowsApps need not be listable. Query the current user's registered desktop package.
  const shell = join(
    process.env.SystemRoot || 'C:/Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  )
  const query =
    '[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-AppxPackage -Name OpenAI.Codex | Sort-Object Version -Descending | Select-Object -First 1 -ExpandProperty InstallLocation'
  try {
    const { stdout } = await promisify(execFile)(
      shell,
      ['-NoProfile', '-NonInteractive', '-Command', query],
      {
        windowsHide: true,
        timeout: 8000,
        maxBuffer: 4096,
        encoding: 'utf8',
      },
    )
    const dir = stdout.trim()
    if (!isAbsolute(dir) || !/^OpenAI\.Codex_[\d.]+_\w+__2p2nqsd0c76g0$/i.test(basename(dir))) return ''
    storePackage = findExecutable('codex', join(dir, 'app', 'resources', 'codex.exe'))
    return storePackage
  } catch {
    return ''
  }
}

function desktopBuildBeside(codexPath) {
  if (!codexPath) return ''
  const dir = dirname(codexPath)
  for (const file of [join(dir, 'owl-app.ini'), join(dir, 'resources', 'owl-app.ini')]) {
    try {
      const match = readFileSync(file, 'utf8').match(/^\s*AppVersion\s*=\s*([^\s#;]+)/m)
      if (match && desktopBuildRe.test(match[1])) return match[1]
    } catch {
      /* A plain CLI install has no desktop app version file. */
    }
  }
  return ''
}

function desktopBuildFromMagpie(codexVersion, env = process.env, home = homedir()) {
  const dirs = []
  if (env.XDG_CONFIG_HOME) dirs.push(join(env.XDG_CONFIG_HOME, 'magpie'))
  dirs.push(join(home, '.config', 'magpie'))
  for (const dir of dirs) {
    try {
      const seen = JSON.parse(readFileSync(join(dir, 'codex-app.json'), 'utf8'))
      if (
        desktopBuildRe.test(seen?.build || '') &&
        releaseOf(seen?.version) &&
        releaseOf(seen.version) === releaseOf(codexVersion)
      )
        return seen.build
    } catch {
      /* Magpie may not have seen a desktop turn yet. */
    }
  }
  return ''
}

// Client identity the Codex Desktop app gives its own app-server. The build comes from the
// installed app next to codex.exe, then from Magpie's record of the same release, then a known
// desktop build. Only identity metadata is borrowed; no login, config or chat of the app is used.
export function desktopClient(codexPath = '', codexVersion = '', env = process.env, home = homedir()) {
  const version =
    desktopBuildBeside(codexPath) ||
    desktopBuildFromMagpie(codexVersion, env, home) ||
    DESKTOP_BUILD_FALLBACK
  return { name: DESKTOP_CLIENT, title: DESKTOP_CLIENT, version }
}

let library
export function getLibrary() {
  if (library) return library
  const path = createRequire(import.meta.url).resolve('lmfpd/package.json')
  const dir = dirname(path)
  const pkg = JSON.parse(readFileSync(path, 'utf8'))
  const data = JSON.parse(readFileSync(join(dir, 'data', 'unified_bank.json'), 'utf8'))
  const entry = resolve(dir, pkg.bin.fpd)
  if (!existsSync(entry) || !existsSync(join(dir, 'data', 'shared_detector.bin')))
    throw new Error('Dubias 文件不完整，请重新安装插件依赖')
  library = libraryInfo(data, pkg.version, entry)
  return library
}

export function libraryInfo(data, version, entry, bankPath) {
  if (
    data?.schema !== 'robust-number-fingerprint-bank' ||
    data.recommended_queries !== 3 ||
    !/^[a-f0-9]{64}$/.test(data.reference_sha256) ||
    !Number.isFinite(Date.parse(data.built_at)) ||
    !Array.isArray(data.models) ||
    data.models.length > 2048 ||
    new Set(data.models.map((m) => m.id)).size !== data.models.length ||
    data.models.some(
      (m) =>
        typeof m.id !== 'string' ||
        !m.id ||
        m.id.length > 160 ||
        typeof m.display_name !== 'string' ||
        m.display_name.length > 160,
    )
  )
    throw new Error('Invalid bank')
  const models = data.models
    .filter((m) => isGPT(m.id))
    .map((m) => ({
      id: m.id,
      name: m.display_name,
      efforts: (m.reference_efforts || []).map((x) => x.effort).filter(Boolean),
    }))
  if (!models.length) throw new Error('Missing GPT references')
  return {
    entry,
    version,
    bankPath,
    builtAt: data.built_at,
    date: data.built_at.slice(0, 10),
    hash: data.reference_sha256,
    count: data.models.length,
    models,
  }
}

export function makeConfig({ gatewayPort, route, pin, effort, mode = 'thread', codexVersion = '' }) {
  if (mode !== 'thread') throw new Error('仅支持 Codex 桌面端对话')
  if (!safeRoute(route) || !EFFORTS.includes(effort)) throw new Error('无效的 Codex 参数')
  const headers = {}
  if (pin) {
    if (groupRoute(route) || !pin.startsWith(route.split('/')[0] + '/') || /[\x00-\x1f\x7f]/.test(pin))
      throw new Error('账号与供应商不对应')
    headers['X-Magpie-Account'] = /^[\x20-\x7e]+$/.test(pin) ? pin : encodeURIComponent(pin)
  }
  // The Codex Desktop app adds these two headers to every turn it sends. Relays that accept
  // only the interactive desktop client may look for them alongside its originator and UA.
  if (codexVersionRe.test(codexVersion)) headers.version = codexVersion
  if (/^[\x20-\x7e]+$/.test(route)) headers['x-codex-routing-hint'] = 'model=' + route
  return stringify({
    model: route,
    model_provider: 'magpie',
    model_reasoning_effort: effort,
    web_search: 'disabled',
    sandbox_mode: 'read-only',
    check_for_update_on_startup: false,
    history: { persistence: 'none' },
    analytics: { enabled: false },
    features: { shell_tool: false },
    model_providers: {
      magpie: {
        name: 'Magpie',
        base_url: 'http://127.0.0.1:' + port(gatewayPort) + '/v1',
        wire_api: 'responses',
        requires_openai_auth: false,
        supports_websockets: false,
        request_max_retries: 0,
        stream_max_retries: 0,
        http_headers: headers,
      },
    },
  })
}

// Do not pass API keys, auth shims, NODE_OPTIONS or agent context into the sampling process.
export function childEnvironment(home) {
  const allowed =
    /^(?:path|pathext|systemroot|windir|comspec|temp|tmp|tmpdir|home|userprofile|homedrive|homepath|programdata|programfiles(?:\(x86\))?|programw6432|appdata|localappdata|username|userdomain|lang|lc_all|systemdrive|number_of_processors|processor_architecture)$/i
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => allowed.test(k)))
  return {
    ...env,
    CODEX_HOME: home,
    NO_PROXY: '127.0.0.1,localhost,::1',
    FPD_NO_UPDATE_CHECK: '1',
    NO_COLOR: '1',
  }
}
