import { createHash, verify } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { gunzipSync } from 'node:zlib'
import { CheckError } from './runner.mjs'

// Current key from https://registry.npmjs.org/-/npm/v1/keys. Key rotation
// requires a new plugin. Never import verification keys from a release.
const publicKey = readFileSync(new URL('./npm-registry-public.pem', import.meta.url), 'utf8')
const keyId = 'SHA256:DhQ8wR5APBvFHLF/+Tc+AYvPOdTpcIDqOhxsBHRwC7U'
const registry = 'https://registry.npmjs.org/lmfpd/'
const mb = 1024 * 1024
export const bankFiles = ['unified_bank.json', 'shared_detector.bin']
export const validVersion = (v) => typeof v === 'string' && /^0\.0\.\d{13}$/.test(v)
export const newer = (a, b) => validVersion(a) && validVersion(b) && a > b
export const digest = (data) => createHash('sha256').update(data).digest('hex')

async function download(url, limit, timeout) {
  const r = await fetch(url, { redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(timeout) })
  if (r.status !== 200 || !r.body || Number(r.headers.get('content-length')) > limit) {
    await r.body?.cancel()
    throw new CheckError('无法从 npm 官方仓库读取 Dubias 发布文件。')
  }
  let size = 0
  const blocks = []
  for await (const chunk of r.body) {
    size += chunk.byteLength
    if (size > limit) throw new CheckError('官方发布文件超过大小限制，请检查插件更新。')
    blocks.push(chunk)
  }
  return Buffer.concat(blocks)
}
export function verifiedRelease({ name, version, dist }) {
  if (
    name !== 'lmfpd' ||
    !validVersion(version) ||
    dist?.tarball !== registry + '-/lmfpd-' + version + '.tgz' ||
    !/^sha512-[A-Za-z0-9+/]{86}==$/.test(dist?.integrity) ||
    !Array.isArray(dist.signatures)
  )
    throw new CheckError('Dubias 发布格式有变化，未更新参考库。')
  const signed = Buffer.from('lmfpd@' + version + ':' + dist.integrity)
  const valid = dist.signatures.some(
    (s) =>
      s?.keyid === keyId &&
      typeof s.sig === 'string' &&
      s.sig.length < 256 &&
      verify('sha256', signed, publicKey, Buffer.from(s.sig, 'base64')),
  )
  if (!valid) throw new CheckError('npm 发布签名校验失败。请检查插件版本，当前库未变更。')
  return { version, integrity: dist.integrity, tarball: dist.tarball }
}
export async function latestRelease() {
  const raw = await download(registry + 'latest', 512 * 1024, 12000)
  return verifiedRelease(JSON.parse(raw.toString('utf8')))
}

// Only copy bytes from two exact regular file members. No paths are extracted,
// no symlinks followed and no scripts or JS from the published package are run.
export function unpackData(compressed, integrity) {
  if ('sha512-' + createHash('sha512').update(compressed).digest('base64') !== integrity)
    throw new CheckError('Dubias 压缩包完整性校验失败，未更新参考库。')
  const tar = gunzipSync(compressed, { maxOutputLength: 120 * mb })
  const out = {}
  const bad = () => {
    throw new CheckError('发布包缺少匹配的参考库与检测器，或文件格式不受支持。')
  }
  let end = false
  for (let p = 0; p + 512 <= tar.length;) {
    const h = tar.subarray(p, p + 512)
    if (h.every((x) => x === 0)) {
      end = true
      break
    }
    const sizeField = h.toString('ascii', 124, 136).replace(/\0.*$/, '').trim()
    if (!/^[0-7]{1,12}$/.test(sizeField)) bad()
    const size = parseInt(sizeField, 8)
    const start = p + 512
    if (start + size > tar.length) bad()
    const name = h.toString('utf8', 0, 100).split('\0')[0]
    const file = bankFiles.find((f) => name === 'package/data/' + f)
    if (file) {
      if (out[file] || ![0, 48].includes(h[156]) || h[345] || size < 1 || size > 72 * mb) bad()
      out[file] = tar.subarray(start, start + size)
    }
    p = start + Math.ceil(size / 512) * 512
  }
  if (!end || bankFiles.some((f) => !out[f])) bad()
  return out
}
export async function downloadBank(release) {
  const bytes = await download(release.tarball, 48 * mb, 65000)
  return unpackData(bytes, release.integrity)
}
