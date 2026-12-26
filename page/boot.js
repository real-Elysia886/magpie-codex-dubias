;(async () => {
  const status = document.getElementById('status')
  try {
    const api = window.magpie
    const theme = await api?.ready
    const opts = (await api?.options?.get?.()) || {}
    const port = Number(opts.port ?? 37651)
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('请在插件设置中检查服务端口。')
    const target = new URL(api?.service || 'http://127.0.0.1:' + port + '/', location.href)
    if (!['localhost', '127.0.0.1', 'wails.localhost', '[::1]'].includes(target.hostname)) {
      throw new Error('请在运行 Magpie 的本机使用此插件。')
    }
    if (!target.pathname.endsWith('/')) target.pathname += '/'
    if (theme) target.searchParams.set('theme', theme.dark ? 'dark' : 'light')
    const provider = api?.context?.provider?.id
    if (provider) target.searchParams.set('provider', provider)
    document.getElementById('retry').href = target.href
    api?.onAction?.((event) => {
      if (event?.provider?.id) target.searchParams.set('provider', event.provider.id)
      location.replace(target.href)
    })
    location.replace(target.href)
  } catch (error) {
    status.textContent = error.message || '请在 Magpie 中重新启用插件。'
  }
})()
