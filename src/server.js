import { join } from 'node:path'
import { createChatServer } from './http.js'
import { openKnowledge, releaseNotes } from './knowledge.js'
import { createStore } from './store.js'
import { providers, embeddingModel } from './providers.js'

process.umask(0o077)
const get = (name) => {
  const value = process.env[name]?.trim()
  if (!value) throw Error('Missing setting ' + name)
  return value
}
const monthly = process.env.MAX_MONTHLY_TURNS !== undefined
const limit = Number(process.env.MAX_MONTHLY_TURNS ?? process.env.MAX_PREVIEW_TURNS ?? 30)
if (!Number.isSafeInteger(limit) || limit < 1) throw Error('Invalid request quota')
const secret = get('BACKEND_API_SECRET')
const openRouterKey = get('OPENROUTER_API_KEY')
const jevKey = get('JEV_API_KEY')
const knowledge = await openKnowledge(get('KNOWLEDGE_DIR'), {
  hash: get('CORPUS_HASH'),
  model: embeddingModel,
  dimensions: 2048,
})
const updates = releaseNotes(process.env.PUBLIC_RELEASE_NOTES)
const evaluation = !process.env.RAILWAY_SERVICE_ID && process.env.LOCAL_EVALUATION === '1'
const store = createStore(join(get('STATE_DIR'), 'sessions.sqlite'), secret, limit, Date.now, evaluation, monthly)
const server = createChatServer({
  secret,
  store,
  knowledge,
  usageDir: process.env.RAG_USAGE_DIR,
  makeProvider: (record) =>
    providers({
      openRouterKey,
      jevKey,
      record,
      catalogue: [...updates, ...knowledge.catalogue],
      capped: process.env.CHAT_ROUTE === 'capped',
    }),
})
server.listen(Number(process.env.PORT || 3103), process.env.RAILWAY_SERVICE_ID ? '0.0.0.0' : '127.0.0.1')
process.once('SIGTERM', () => server.close(() => store.close()))
