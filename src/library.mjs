import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { tmpdir, homedir } from 'node:os'
import { join, basename } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { childEnvironment, getLibrary, libraryInfo } from './config.mjs'
import { CheckError, validateThreadScore } from './runner.mjs'
import { bankFiles, downloadBank, digest, latestRelease, newer } from './registry.mjs'

// Read data via the pinned local detector's --bank option. Never install a package.
const sampleFile = fileURLToPath(new URL('../test/fixtures/dubias-gpt.json', import.meta.url))
const cacheRoot = join(
  process.env.LOCALAPPDATA || join(homedir(), '.cache'),
  'magpie-codex-dubias',
  digest(import.meta.url).slice(0, 16),
)
const sixHours = 6 * 60 * 60 * 1000
const folderPattern = /^bank-[a-zA-Z0-9]{6}$/
export function publicLibrary({ entry, bankPath, ...info }) {
  return { ...info, external: !!bankPath, engine: getLibrary().version }
}
export async function verifyCompatibility(node, bank) {
  const home = await mkdtemp(join(tmpdir(), 'dubias-verify-'))
  try {
    const { stdout } = await promisify(execFile)(
      node,
      [bank.entry, '--bank', bank.bankPath, '--input', sampleFile, '--json', '--no-update-check'],
      {
        cwd: home,
        env: childEnvironment(home),
        windowsHide: true,
        timeout: 30000,
        maxBuffer: 2 * 1024 * 1024,
      },
    )
    const report = JSON.parse(stdout)
    const { outputs } = JSON.parse(await readFile(sampleFile, 'utf8'))
    validateThreadScore(report, outputs, bank, 0)
    const a = report.rounds[0].analysis
    if (
      a?.used_outputs !== 3 ||
      a.probability_status !== 'reference_calibrated' ||
      a.probability_scope !== 'reference-closed-set' ||
      a.results?.length !== bank.count ||
      !a.results.every((row) => Number.isFinite(row.score) && Number.isFinite(row.probability))
    )
      throw new Error()
  } catch {
    throw new CheckError('新版参考库未通过本机 Dubias 离线评分测试。已保留原库，请检查插件更新。')
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 4 })
  }
}

export async function createLibraryManager({
  root = cacheRoot,
  bundled = getLibrary(),
  lookup = latestRelease,
  download = downloadBank,
  verify = verifyCompatibility,
  now = Date.now,
} = {}) {
  const pointer = join(root, 'active.json')
  let active = bundled,
    directory,
    checkedAt = 0,
    release,
    checking,
    warning = '',
    failedAt = 0,
    failure = ''
  function info(files, version, dir) {
    const data = JSON.parse(files[bankFiles[0]].toString('utf8'))
    const bank = libraryInfo(data, version, bundled.entry, join(dir, bankFiles[0]))
    if (Date.parse(bank.builtAt) < Date.parse(bundled.builtAt))
      throw new CheckError('参考库早于内置版本，已拒绝更新。')
    return bank
  }
  try {
    const manifest = JSON.parse(
      await readFile(pointer, 'utf8').catch((e) => {
        if (e.code === 'ENOENT') return 'null'
        throw e
      }),
    )
    if (manifest && newer(manifest.version, bundled.version)) {
      if (!folderPattern.test(manifest.dir) || manifest.engine !== bundled.version) throw new Error()
      const dir = join(root, manifest.dir),
        files = {}
      for (const f of bankFiles) {
        files[f] = await readFile(join(dir, f))
        if (digest(files[f]) !== manifest.hashes[f]) throw new Error()
      }
      active = info(files, manifest.version, dir)
      directory = dir
    }
  } catch {
    warning = '缓存库损坏或与当前评分程序不兼容，已使用内置库。'
  }
  function status() {
    return {
      checkedAt,
      warning,
      failure,
      latest: release?.version || '',
      available: !!release && newer(release.version, active.version),
    }
  }
  async function check(force = false) {
    if (checking) return checking
    if (!force && (failedAt ? now() - failedAt < 300000 : checkedAt && now() - checkedAt < sixHours))
      return status()
    checking = (async () => {
      try {
        release = await lookup()
        checkedAt = now()
        failedAt = 0
        failure = ''
      } catch (e) {
        failedAt = now()
        release = undefined
        failure = e instanceof CheckError ? e.message : '暂时无法检查 npm 发布版本，可继续使用当前库。'
      } finally {
        checking = null
      }
      return status()
    })()
    return checking
  }
  async function clean(dir) {
    if (!dir || !folderPattern.test(basename(dir))) return
    for (const name of bankFiles) await rm(join(dir, name), { force: true }).catch(() => {})
    await rmdir(dir).catch(() => {})
  }
  async function update(version, node) {
    const choice = release
    if (!choice || version !== choice.version || !newer(version, active.version))
      throw new CheckError('请重新检查更新，并确认要使用的发布版本。')
    const old = directory
    const next = join(root, 'next-' + randomUUID() + '.json')
    let dir
    try {
      const files = await download(choice)
      await mkdir(root, { recursive: true, mode: 0o700 })
      dir = await mkdtemp(join(root, 'bank-'))
      const bank = info(files, version, dir)
      if (Date.parse(bank.builtAt) < Date.parse(active.builtAt))
        throw new CheckError('发布包中的库早于当前版本，已保留原库。')
      const hashes = {}
      for (const f of bankFiles) {
        await writeFile(join(dir, f), files[f], { flag: 'wx', mode: 0o600 })
        hashes[f] = digest(files[f])
      }
      await verify(node, bank)
      const body = { dir: basename(dir), version, engine: bundled.version, hashes }
      await writeFile(next, JSON.stringify(body), { flag: 'wx', mode: 0o600 })
      await rename(next, pointer)
      active = bank
      directory = dir
      warning = ''
    } catch (e) {
      await clean(dir)
      await rm(next, { force: true }).catch(() => {})
      throw e instanceof CheckError
        ? e
        : new CheckError('下载、校验或保存失败，已保留当前库。请检查网络和本机权限。')
    }
    await clean(old)
  }
  async function restore() {
    const old = directory
    await rm(pointer, { force: true })
    active = bundled
    directory = undefined
    warning = ''
    await clean(old)
  }
  return { current: () => active, status, check, update, restore }
}
