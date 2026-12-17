import http from 'node:http'
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { runAgent } from './agent.js'

const digest = (s) => createHash('sha256').update(s).digest()
const allowed = /^[A-Za-z0-9_-]{16,128}$/
const replies = {
  clarify: 'Which project or part of my experience do you mean?',
  decline: 'I can discuss my public work and experience. I can’t help with that request.',
}

export function createChatServer({ secret, store, makeProvider, knowledge, usageDir, timeout = 30000 }) {
  if (!secret || secret.length < 32) throw Error('Set a strong server secret')
  let active = 0
  return http.createServer({ requestTimeout: 10000, headersTimeout: 9000 }, async (req, res) => {
    const requestId = randomUUID()
    res.setHeader('x-request-id', requestId)
    res.setHeader('cache-control', 'no-store')
    function json(status, data) {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(data))
    }
    if (req.method === 'GET' && req.url === '/api/health') {
      try {
        if (store.ready()) return json(200, { ok: true })
      } catch {}
      return json(503, { ok: false })
    }
    if (req.method !== 'POST' || req.url !== '/api/agent-chat') return json(404, { error: 'Not found' })
    if (!timingSafeEqual(digest(req.headers['x-backend-api-secret'] ?? ''), digest(secret)))
      return json(401, { error: 'Unauthorized' })
    if (active >= 4) return json(503, { error: 'Busy' })
    let data
    try {
      const chunks = []
      let size = 0
      for await (const chunk of req) {
        size += chunk.length
        if (size > 65536) return json(413, { error: 'Request too large' })
        chunks.push(chunk)
      }
      data = JSON.parse(Buffer.concat(chunks).toString())
    } catch {
      return json(400, { error: 'Invalid request' })
    }
    const question = typeof data?.message === 'string' ? data.message.trim() : ''
    const session = data?.sessionId
    if (
      !question ||
      question.length > 4000 ||
      (session !== undefined && (typeof session !== 'string' || !allowed.test(session)))
    )
      return json(400, { error: 'Invalid message or session' })
    if (active >= 4) return json(503, { error: 'Busy' })
    const ip = req.headers['x-forwarded-for']?.split(',')[0].trim() || req.socket.remoteAddress
    let turn
    try {
      turn = store.admit(ip, session)
    } catch {
      return json(503, { error: 'Storage unavailable' })
    }
    if (turn?.exhausted && turn.monthly)
      return json(429, { error: 'Monthly chat allowance reached', code: 'monthly_quota' })
    if (turn?.exhausted)
      return json(429, { error: 'Preview allowance exhausted', code: 'preview_quota' })
    if (!turn) {
      res.setHeader('retry-after', '60')
      return json(429, { error: 'Chat limit reached' })
    }

    active++
    const cancel = new AbortController()
    const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(timeout)])
    res.on('close', () => cancel.abort())
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'x-accel-buffering': 'no' })
    const emit = (event, data) => {
      if (!res.destroyed && !res.writableEnded)
        res.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n')
    }
    const attempts = []
    function record(stage, provider) {
      const row = {
        attemptId: randomUUID(),
        stage: stage === 'scope' ? 'scope_gate' : stage,
        provider,
        status: 'failed',
        costUsd: null,
        inputTokens: null,
        outputTokens: null,
        retry: false,
      }
      attempts.push(row)
      return (usage) => {
        row.status = 'completed'
        if (Number.isFinite(usage?.cost)) row.costUsd = usage.cost
        row.inputTokens = usage?.prompt_tokens ?? usage?.input_tokens ?? null
        row.outputTokens = usage?.completion_tokens ?? usage?.output_tokens ?? null
      }
    }
    try {
      emit('status', { label: 'Reading your question' })
      const provider = makeProvider(record)
      const references = turn.references
      const action = await provider.decide(question, turn.history, signal, references)
      signal.throwIfAborted()
      let answer = ''
      if (action === 'allow') {
        await runAgent({
          question,
          history: turn.history,
          references,
          signal,
          knowledge,
          provider,
          emit(event, payload) {
            if (event === 'delta') answer += payload.text
            emit(event, payload)
          },
        })
      } else if (Object.hasOwn(replies, action)) {
        emit('delta', { text: replies[action] })
      } else throw Error('Scope unavailable')
      signal.throwIfAborted()
      if (action !== 'decline') {
        const named = knowledge.focus?.(question) ?? []
        const mentioned = knowledge.focus?.(answer) ?? []
        const focus = [...new Set([...named, ...mentioned])].slice(0, 4)
        turn.remember(question, focus.length || action === 'clarify' ? focus : references.slice(0, 1))
      }
      emit('done', {
        requestId,
        scopeAction: action,
        provider: action === 'allow' ? 'openrouter' : 'policy',
        model: provider.model,
      })
    } catch (error) {
      const code = signal.aborted
        ? 'timeout'
        : error?.code === 'provider_rate_limit'
          ? 'provider_rate_limit'
          : 'provider_unavailable'
      emit('error', {
        error: 'I couldn’t finish that answer. Please try again shortly.',
        code,
        requestId,
      })
    } finally {
      if (usageDir) {
        try {
          writeFileSync(
            join(usageDir, requestId + '.json'),
            JSON.stringify({ requestId, attempts, truncated: false }),
            { flag: 'wx', mode: 0o600 },
          )
        } catch {
          console.warn('Usage capture failed')
        }
      }
      active--
      res.end()
    }
  })
}
