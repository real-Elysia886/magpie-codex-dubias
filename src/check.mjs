import { execFileSync } from 'node:child_process'
import { getLibrary, childEnvironment, localGatewayPort } from './config.mjs'
import { runtime, CheckError } from './runner.mjs'
import { catalog } from './gateway.mjs'
import { tmpdir } from 'node:os'

try {
  const bank = getLibrary(),
    bin = await runtime({ nodePath: process.env.DUBIAS_NODE, codexPath: process.env.DUBIAS_CODEX })
  console.log('Node ' + bin.nodeVersion + ' · Codex ' + bin.codexVersion + ' · Dubias ' + bank.version)
  const help = execFileSync(bin.node, [bank.entry, '--help', '--no-update-check'], {
    cwd: tmpdir(),
    env: childEnvironment(tmpdir()),
    windowsHide: true,
    encoding: 'utf8',
    timeout: 15000,
  })
  if (!help.includes('--input') || !help.includes('--json') || !help.includes('--no-update-check'))
    throw new CheckError('检测器版本没有提供所需的离线评分参数。')
  console.log(
    '已识别原生 Codex CLI。参考库 ' +
      bank.date +
      ' · ' +
      bank.count +
      ' 个候选 · ' +
      bank.models.length +
      ' 个 GPT 条目。',
  )
  if (!process.argv.includes('--offline')) {
    const gatewayPort = localGatewayPort(process.env.MAGPIE_GATEWAY_PORT)
    try {
      const { view } = await catalog(gatewayPort)
      console.log(
        'Magpie 端口 ' +
          gatewayPort +
          ' · ' +
          view.providers.length +
          ' 家供应商 · ' +
          view.providers.reduce((n, p) => n + p.models.length, 0) +
          ' 个 GPT 型号 · 当前路由 ' +
          (view.current || '请在页面选择'),
      )
      if (!view.hasAccounts) console.log('暂时无法读取账号列表，可按供应商策略分配。')
    } catch (e) {
      console.warn(e instanceof CheckError ? e.message : '无法读取 Magpie 目录，稍后在插件中刷新。')
    }
  }
  console.log('CLI 自检通过，未发送模型请求。')
} catch (e) {
  console.error(
    e instanceof CheckError ? e.message : '插件自检失败，请检查 Node、Codex CLI 和完整的插件依赖。',
  )
  process.exitCode = 1
}
