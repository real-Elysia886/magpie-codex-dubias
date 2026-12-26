import { startService } from './service.mjs'
const server = await startService({
  port: process.env.PORT,
  gatewayPort: process.env.MAGPIE_GATEWAY_PORT,
  nodePath: process.env.DUBIAS_NODE,
  codexPath: process.env.DUBIAS_CODEX,
})
console.log('Codex Dubias · ' + server.url)
for (const event of ['SIGINT', 'SIGTERM'])
  process.once(event, async () => {
    await server.close()
  })
