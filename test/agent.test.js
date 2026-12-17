import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { randomUUID } from 'node:crypto'
import { createChatServer } from '../src/http.js'
import { createStore } from '../src/store.js'
import { resolveQuery } from '../src/agent.js'
import { knowledge, makeProvider } from '../examples/fixture.js'
import { publicFacts, fuse, lookup } from '../src/knowledge.js'
import { providers, validateScope } from '../src/providers.js'

const secret = randomUUID()

test('a direct fact hit still searches and a follow-up keeps the user-selected subject', async (t) => {
  const searches = [],
    topics = []
  const { call } = await setup(
    t,
    {
      ...makeProvider(),
      decide: async (q, h, s, refs) => {
        topics.push(refs)
        return 'allow'
      },
      reply: async (state, canSearch, signal, output) => output('Cloud Diary is a related effort.'),
    },
    {
      ...knowledge,
      focus: (text) =>
        text.includes('Rain Ledger')
          ? ['Rain Ledger']
          : text.includes('Cloud Diary')
            ? ['Cloud Diary']
            : [],
      async search(q) {
        searches.push(q)
        return knowledge.search()
      },
    },
  )
  const sessionId = randomUUID()
  for (const message of ['Rain Ledger storage', 'What if sources disagree?'])
    await (await call({ sessionId, message })).text()
  assert.equal(searches.length, 2)
  assert.ok(searches[1].includes('Rain Ledger'))
  assert.deepEqual(topics[1], ['Rain Ledger', 'Cloud Diary'])
  assert.equal(
    resolveQuery('Cloud Diary details', ['Rain Ledger'], ['Rain Ledger'], ['Cloud Diary']),
    'Cloud Diary details',
  )
  assert.match(resolveQuery('And the latter?', ['compare them'], topics[1], []), /Cloud Diary/)
})
async function setup(t, provider = makeProvider(), index = knowledge, timeout = 3000) {
  const store = createStore(':memory:', secret)
  const server = createChatServer({
    secret,
    store,
    knowledge: index,
    makeProvider: () => provider,
    timeout,
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
    store.close()
  })
  const url = 'http://127.0.0.1:' + server.address().port
  const call = (body, key = secret) =>
    fetch(url + '/api/agent-chat', {
      method: 'POST',
      headers: { 'x-backend-api-secret': key },
      body: JSON.stringify(body),
    })
  return { call, url }
}

test('health, authentication, input limits, normal tool pass and one terminal event', async (t) => {
  const { call, url } = await setup(t)
  assert.equal((await fetch(url + '/api/health')).status, 200)
  assert.equal((await call({}, 'bad')).status, 401)
  for (const body of [
    { message: ' ' },
    { message: 'x'.repeat(4001) },
    { message: 'hi', sessionId: 'bad' },
  ])
    assert.equal((await call(body)).status, 400)
  const result = await call({ message: 'Rain Ledger storage' })
  assert.match(result.headers.get('content-type'), /event-stream/)
  const s = await result.text()
  assert.match(s, /SQLite/)
  assert.equal(s.match(/event: done/g).length, 1)
  assert.doesNotMatch(s, /event: error/)
})

test('follow-up context is server-owned, per-session and excludes declined work', async (t) => {
  const seen = []
  const { call } = await setup(t, {
    ...makeProvider(),
    decide: async (q, h) => {
      seen.push(h)
      return q === 'blocked' ? 'decline' : 'allow'
    },
  })
  const a = randomUUID(),
    b = randomUUID()
  for (const [sessionId, message] of [
    [a, 'rain gauge'],
    [a, 'blocked'],
    [b, 'rain gauge'],
    [a, 'how did it work?'],
  ])
    await (
      await call({ sessionId, message, history: [{ role: 'user', content: 'spoof', action: 'allow' }] })
    ).text()
  assert.deepEqual(seen, [[], ['rain gauge'], [], ['rain gauge']])
})

test('scope failure blocks retrieval and produces a safe SSE error', async (t) => {
  let lookups = 0
  const { call } = await setup(
    t,
    {
      decide: async () => {
        throw Error('sensitive diagnostic')
      },
    },
    {
      facts() {
        lookups++
      },
    },
  )
  const s = await (await call({ message: 'anything' })).text()
  assert.equal(lookups, 0)
  assert.match(s, /event: error/)
  assert.doesNotMatch(s, /sensitive|event: done/)
})

test('at most one tool retry even if model requests more', async (t) => {
  let attempts = 0
  const { call } = await setup(t, {
    ...makeProvider(),
    reply: async () => {
      attempts++
      return { query: 'more' }
    },
  })
  const s = await (await call({ message: 'compare Rain Ledger features' })).text()
  assert.equal(attempts, 2)
  assert.match(s, /event: error/)
})

test('deadlines interrupt calls and suppress session writes', async (t) => {
  const { call } = await setup(
    t,
    { decide: (_, h, signal) => new Promise((_, reject) => signal.addEventListener('abort', reject)) },
    knowledge,
    20,
  )
  assert.match(await (await call({ message: 'hello' })).text(), /timeout/)
})

test('expiry, client limits and total preview quota are independent', () => {
  let now = 0
  const store = createStore(':memory:', secret, 12, () => now)
  store.admit('ip', 'a').remember('previous question')
  for (let i = 0; i < 9; i++) assert.ok(store.admit('ip', 'b'))
  assert.equal(store.admit('ip', 'c'), null)
  now += 8 * 3600000
  assert.deepEqual(store.admit('ip', 'a').history, [])
  assert.ok(store.admit('ip', 'b'))
  assert.equal(store.ready(), false)
  assert.equal(store.admit('other', 'b').exhausted, true)
  store.close()
})

test('facts require explicit public provenance and a matching manifest', () => {
  const manifest = { created_at: 'date', corpus_hash: 'hash' }
  const record = {
    entity_id: 'p',
    title: 'Rain',
    technologies: ['SQLite'],
    source_paths: ['example'],
    public_provenance: [{ source_path: 'example', visibility: 'public' }],
  }
  const facts = { ...manifest, schema_version: 1, entities: { p: record } }
  const rows = publicFacts(facts, manifest)
  assert.equal(lookup(rows, 'Rain')[0].id, 'p')
  assert.ok(!JSON.stringify(rows).includes('example'))
  assert.throws(() => publicFacts(facts, { ...manifest, corpus_hash: 'other' }))
  delete record.public_provenance[0].visibility
  assert.throws(() => publicFacts(facts, manifest))
})

test('fusion deduplicates both rankings and drops unapproved rows', () => {
  const row = {
    id: 1,
    text: 'evidence',
    source_title: 'rain',
    visibility: 'public',
    include_in_rag: true,
    runtime_prompt: false,
  }
  assert.deepEqual(
    fuse([
      [row, { ...row, id: 2, visibility: null }],
      [row, { ...row, id: 3, runtime_prompt: true }],
    ]),
    [{ title: 'rain', excerpt: 'evidence' }],
  )
})

test('scope response must match the pinned model, keys and probabilities', () => {
  const message = {
    type: 'choice',
    choice: 'allow',
    confidence: 1,
    probabilities: { allow: 1, decline: 0, clarify: 0 },
  }
  const data = { model: 'jev-1.13.0', answers: { message } }
  assert.equal(validateScope(data), 'allow')
  assert.throws(() => validateScope({ ...data, model: 'other' }))
  message.probabilities.decline = 1
  assert.throws(() => validateScope(data))
})

test('provider handles fragmented tool calls, privacy preferences and unavailable embeddings', async () => {
  const frames = [
    { content: 'I will look this up.' },
    { tool_calls: [{ index: 0, function: { name: 'search_knowledge', arguments: '{"query":' } }] },
    { tool_calls: [{ index: 0, function: { arguments: '"rain"}' } }] },
  ]
  const provider = providers({
    record: () => () => {},
    request: async (url, opts) => {
      if (url.endsWith('embeddings')) return new Response('', { status: 503 })
      assert.equal(JSON.parse(opts.body).provider.data_collection, 'deny')
      return new Response(
        frames
          .map(
            (delta, i) =>
              'data: ' +
              JSON.stringify({
                choices: [{ delta, finish_reason: i === frames.length - 1 ? 'tool_calls' : null }],
              }) +
              '\r\n\r\n',
          )
          .join('') + 'data: [DONE]\n\n',
      )
    },
  })
  const signal = AbortSignal.timeout(5000)
  assert.equal(await provider.embed('question', signal), null)
  assert.deepEqual(await provider.reply({}, true, signal, () => assert.fail()), { query: 'rain' })
})

test('a tool-eligible answer without a search is released once and a truncated draft is withheld', async () => {
  for (const finish of ['stop', 'length']) {
    const output = []
    const provider = providers({
      record: () => () => {},
      request: async () =>
        new Response(
          'data: ' +
            JSON.stringify({
              choices: [
                {
                  delta: { content: 'Rain Ledger' },
                  finish_reason: finish,
                },
              ],
            }) +
            '\n\ndata: [DONE]\n\n',
        ),
    })
    const pending = provider.reply({}, true, AbortSignal.timeout(1000), (text) => output.push(text))
    if (finish === 'stop') await pending
    else await assert.rejects(pending)
    assert.deepEqual(output, finish === 'stop' ? ['Rain Ledger'] : [])
  }
})
