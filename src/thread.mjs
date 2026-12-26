import { spawn } from 'node:child_process'
import { DESKTOP_CLIENT, DESKTOP_BUILD_FALLBACK } from './config.mjs'

// A dedicated stdio process for a single ephemeral conversation. This is the same
// `codex app-server --stdio` the Codex Desktop app runs, initialized with the desktop
// client identity (clientInfo name/title/build, threadSource user) so relays that serve
// only the official interactive client accept it. It never connects to the desktop daemon
// or uses the desktop profile: the thread is ephemeral (never written to disk), released
// with thread/unsubscribe when the turn ends, and the runner removes its temp CODEX_HOME.
const validId = (id) => typeof id === 'string' && /^[a-zA-Z0-9_-]{8,100}$/.test(id)
const maxOutput = 4 * 1024 * 1024
const maxReply = 64 * 1024
const permittedItems = new Set(['userMessage', 'reasoning', 'agentMessage'])

export function checkThread(result, opts, seen) {
  const thread = result?.thread
  if (
    !validId(thread?.id) ||
    !validId(thread.sessionId) ||
    seen.has(thread.sessionId) ||
    seen.has(thread.id) ||
    thread.ephemeral !== true || thread.path || thread.parentThreadId || thread.forkedFromId ||
    !Array.isArray(thread.turns) || thread.turns.length !== 0 ||
    result.isolatedDynamicTools !== true ||
    result.model !== opts.route || result.modelProvider !== 'magpie' || thread.modelProvider !== 'magpie' ||
    (thread.model && thread.model !== opts.route) ||
    (result.reasoningEffort && result.reasoningEffort !== opts.effort)
  ) return false
  seen.add(thread.id)
  seen.add(thread.sessionId)
  return true
}

export function sampleThread({ codex, cwd, env, opts, prompt, signal, seen, stopTree, client }) {
  const sample = { startedAt: Date.now(), text: '', error: '', released: false }
  const identity =
    client && typeof client.name === 'string' && typeof client.version === 'string'
      ? client
      : { name: DESKTOP_CLIENT, title: DESKTOP_CLIENT, version: DESKTOP_BUILD_FALLBACK }
  return new Promise((resolve) => {
    const abortReason = () => (signal?.reason === 'stopped-early' ? 'stopped-early' : 'cancelled')
    if (signal?.aborted) return resolve({ ...sample, error: abortReason() })
    const child = spawn(codex, ['app-server', '--stdio', '--strict-config'], {
      cwd, env, windowsHide: true, shell: false, detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'ignore'],
    })
    let threadId, turnId, phase = 'init', answer = '', failure = '', received = 0, buffer = ''
    let shutdown, killing = false
    const deadline = setTimeout(() => stop('timeout'), opts.timeout * 1000)
    const abort = () => stop(abortReason())
    function kill() {
      if (killing) return
      killing = true
      stopTree(child)
    }
    function stop(error = '') {
      if (error) {
        sample.text = ''
        sample.error ||= error
      }
      if (phase === 'closing') return
      phase = 'closing'
      clearTimeout(deadline)
      clearTimeout(shutdown)
      child.stdin.end()
      if (error) kill()
      else shutdown = setTimeout(kill, 1500)
    }
    function send(method, params, id) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    }
    function receive({ id, method, params, result, error }) {
      if (phase === 'closing') return
      // Only our four fixed RPCs are permitted. Reject incoming tool/approval requests.
      if (method && id != null) return stop('Unexpected Codex CLI item')
      if (error) return stop(phase === 'release' ? 'thread-release' : 'thread-protocol')
      if (phase === 'init' && id === 1 && result) {
        phase = 'start'
        send('initialized', {})
        send('thread/start', {
          cwd, model: opts.route, modelProvider: 'magpie', allowProviderModelFallback: false,
          ephemeral: true, isolatedDynamicTools: true, dynamicTools: [], environments: [],
          threadSource: 'user',
          baseInstructions: 'Answer the numerical task directly. Do not use tools.',
          developerInstructions: 'Return only the requested integers.',
          approvalPolicy: 'never', sandbox: 'read-only',
        }, 2)
        return
      }
      if (phase === 'start' && id === 2) {
        if (!checkThread(result, opts, seen)) return stop('thread-isolation')
        threadId = result.thread.id
        sample.transportSessionId = result.thread.sessionId
        phase = 'submit'
        send('turn/start', { threadId, effort: opts.effort, input: [{ type: 'text', text: prompt }] }, 3)
        return
      }
      if (phase === 'submit' && id === 3) {
        if (!validId(result?.turn?.id)) return stop('thread-protocol')
        turnId = result.turn.id
        phase = 'turn'
        return
      }
      if (phase === 'release' && id === 4) {
        if (!['unsubscribed', 'notLoaded'].includes(result?.status)) return stop('thread-release')
        sample.released = true
        return stop()
      }
      if (id != null) return stop('thread-protocol')
      if (phase !== 'turn' || !['error', 'item/started', 'item/completed', 'turn/completed'].includes(method)) return
      if (params?.threadId !== threadId || (params.turnId ?? params.turn?.id) !== turnId)
        return stop('thread-isolation')
      if (method === 'error') {
        failure = String(params.error?.message || 'thread-failed').slice(0, 2048)
        if (params.willRetry) stop(failure)
      } else if (method === 'turn/completed') {
        if (params.turn.id !== turnId) return stop('thread-isolation')
        if (params.turn.status !== 'completed' || params.turn.error || failure)
          sample.error = String(params.turn.error?.message || failure || 'thread-failed').slice(0, 2048)
        else if (answer.trim()) sample.text = answer
        else sample.error = 'thread-empty'
        phase = 'release'
        clearTimeout(deadline)
        shutdown = setTimeout(() => stop('thread-release'), 4000)
        send('thread/unsubscribe', { threadId }, 4)
      } else {
        const item = params.item
        if (!permittedItems.has(item?.type)) return stop('Unexpected Codex CLI item')
        if (method === 'item/completed' && item.type === 'agentMessage') {
          if (typeof item.text !== 'string' || item.text.length > maxReply) return stop('thread-protocol')
          if (item.phase == null || item.phase === 'final_answer') answer = item.text
        }
      }
    }
    signal?.addEventListener('abort', abort, { once: true })
    child.on('error', () => stop('thread-start'))
    child.stdin.on('error', () => { if (phase !== 'closing') stop('thread-protocol') })
    child.stdout.on('error', () => stop('thread-protocol'))
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      if (phase === 'closing') return
      received += chunk.length
      if (received > maxOutput) return stop('thread-protocol')
      buffer += chunk
      let end
      while ((end = buffer.indexOf('\n')) >= 0 && phase !== 'closing') {
        const line = buffer.slice(0, end).trim()
        buffer = buffer.slice(end + 1)
        if (!line) continue
        try { receive(JSON.parse(line)) } catch { return stop('thread-protocol') }
      }
    })
    child.once('close', () => {
      clearTimeout(deadline)
      clearTimeout(shutdown)
      signal?.removeEventListener('abort', abort)
      if (!sample.released) {
        sample.text = ''
        sample.error ||= phase === 'release' ? 'thread-release' : 'thread-protocol'
      }
      sample.finishedAt = Date.now()
      resolve(sample)
    })
    if (signal?.aborted) return abort()
    send('initialize', {
      clientInfo: {
        name: identity.name,
        title: typeof identity.title === 'string' && identity.title ? identity.title : identity.name,
        version: identity.version,
      },
      capabilities: { experimentalApi: true },
    }, 1)
  })
}
