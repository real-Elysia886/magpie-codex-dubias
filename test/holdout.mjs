// Optional offline check. Provide an existing Dubias checkout's holdout/samples.jsonl.
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { getLibrary, isGPT, childEnvironment } from '../src/config.mjs'
import { referenceId, summarize } from '../src/report.mjs'

const file = process.argv[2]
if (!file) throw new Error('Pass the path to holdout/samples.jsonl')
const groups = new Map()
for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
  if (!line.trim()) continue
  const x = JSON.parse(line)
  if (x.purpose !== 'holdout' || x.status !== 'accepted' || !isGPT(x.model)) continue
  const key = [x.model, x.group_id].join('|')
  if (!groups.has(key)) groups.set(key, { model: x.model, group: x.group_id, results: new Map() })
  const bucket = groups.get(key)
  if (!bucket.results.has(x.challenge_id))
    bucket.results.set(x.challenge_id, { text: x.text, expected_count: x.expected_count })
}
const samples = [...groups.values()]
  .filter((e) => e.results.size >= 3)
  .sort((a, b) => a.model.localeCompare(b.model) || a.group.localeCompare(b.group))
assert.ok(samples.length)
const tmp = mkdtempSync(join(tmpdir(), 'dubias-replay-'))
try {
  const bank = getLibrary()
  const input = join(tmp, 'replay.json')
  writeFileSync(
    input,
    JSON.stringify({ rounds: samples.map((g) => ({ outputs: [...g.results.values()].slice(0, 3) })) }),
  )
  const text = execFileSync(process.execPath, [bank.entry, '--input', input, '--json', '--no-update-check'], {
    cwd: tmp,
    env: childEnvironment(tmp),
    encoding: 'utf8',
    timeout: 120000,
    maxBuffer: 16 * 1024 * 1024,
    windowsHide: true,
  })
  const report = JSON.parse(text)
  assert.equal(report.bank.reference_sha256, bank.hash)
  assert.equal(report.rounds.length, samples.length)
  const rows = []
  for (const [i, g] of samples.entries()) {
    const opts = {
      route: 'offline/' + g.model,
      expected: g.model,
      effort: 'low',
      pin: '',
      group: false,
      count: 3,
    }
    const result = await summarize({ rounds: [report.rounds[i]] }, opts, undefined, async () => ({
      model: opts.route,
      asked: opts.route,
    }))
    assert.equal(result.transport, 'offline')
    assert.equal(result.used, 3)
    const top = result.candidates[0]
    rows.push({
      model: g.model,
      group: g.group,
      top: top?.model,
      expectedRank: result.rank,
      withinBank: top?.probability,
      closest: top?.model === referenceId(g.model),
      status: result.status,
      title: result.title,
      anomalous: result.rows.flatMap((row, j) => (row.anomalous ? [j + 1] : [])),
    })
  }
  const status = Object.fromEntries(
    [...new Set(rows.map((x) => x.status))].map((k) => [k, rows.filter((r) => r.status === k).length]),
  )
  console.log(
    JSON.stringify(
      {
        version: bank.version,
        groups: rows.length,
        models: new Set(rows.map((x) => x.model)).size,
        top1: rows.filter((x) => x.closest).length,
        anomalousGroups: rows.filter((x) => x.anomalous.length > 0).length,
        status,
        details: rows.filter((x) => x.status !== 'match'),
      },
      null,
      2,
    ),
  )
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
