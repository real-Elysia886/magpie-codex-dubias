// Manual UI check. Uses native Codex and a loopback-only, deterministic dummy provider.
import { createServer } from 'node:http'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { mockGateway } from './mock.mjs'
import { startService } from '../src/service.mjs'
const m = await mockGateway({ delay: 350, multi: true })
const service = await startService({ port: 0, gatewayPort: m.port }, { demo: true })
const bridge = process.argv[2] ? await readFile(process.argv[2], 'utf8') : null
const assets = bridge
  ? new Map([
      ['/page/index.html', ['text/html', await readFile(new URL('../page/index.html', import.meta.url))]],
      ['/page/boot.js', ['text/javascript', await readFile(new URL('../page/boot.js', import.meta.url))]],
      ['/page/_magpie/bridge.js', ['text/javascript', bridge]],
    ])
  : null
const parent = createServer((req, res) => {
  if (req.url === '/favicon.ico') {
    res.writeHead(204)
    res.end()
    return
  }
  if (assets?.has(req.url)) {
    const [type, data] = assets.get(req.url)
    res.writeHead(200, {
      'Content-Type': type + '; charset=utf-8',
      'Content-Security-Policy':
        "sandbox allow-scripts; default-src 'none'; script-src http://" +
        req.headers.host +
        "/page/; style-src 'unsafe-inline'; frame-ancestors 'self'",
    })
    res.end(data)
    return
  }
  const theme = req.url.includes('dark') ? 'dark' : 'light'
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
  const src = bridge ? '/page/index.html' : service.url + '?provider=relay-test&theme=' + theme
  const init = bridge
    ? '<script>addEventListener("message",e=>{const m=e.data;if(!m?.magpie||!m.method)return;const post=data=>e.source.postMessage({magpie:1,...data},"*");' +
      'if(m.method==="hello"){post({id:m.id,result:{dark:' +
      (theme === 'dark') +
      ',lang:"zh",context:{},service:""}});post({event:"action",data:{id:"codex-dubias",provider:{id:"relay-test"}}})}' +
      'if(m.method==="options.get")post({id:m.id,result:{port:' +
      new URL(service.url).port +
      '}})})</script>'
    : ''
  res.end(
    '<!doctype html><html><title>Codex Dubias · 本机模拟网关</title><body style="margin:0">' +
      init +
      '<iframe title="GPT 指纹" sandbox="allow-scripts" referrerpolicy="no-referrer" style="border:none;display:block;width:100%;height:100vh;" src="' +
      src +
      '"></iframe></body></html>',
  )
})
parent.listen(0, '127.0.0.1')
await once(parent, 'listening')
console.log('http://127.0.0.1:' + parent.address().port + '/')
for (const event of ['SIGINT', 'SIGTERM'])
  process.once(event, async () => {
    parent.close()
    parent.closeAllConnections()
    await service.close()
    m.close()
  })
