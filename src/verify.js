import { openKnowledge } from './knowledge.js'
const { KNOWLEDGE_DIR, CORPUS_HASH, EMBEDDING_MODEL } = process.env
const knowledge = await openKnowledge(KNOWLEDGE_DIR, {
  hash: CORPUS_HASH,
  model: EMBEDDING_MODEL,
  dimensions: 2048,
})
console.log('Validated public chunks:', knowledge.count)
