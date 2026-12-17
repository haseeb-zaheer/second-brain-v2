import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { connect, Index } from '@lancedb/lancedb'
import { openKnowledge, projectFocus, catalogue, lexicalIndex, releaseNotes } from '../src/knowledge.js'
import { answerContext } from '../src/providers.js'
import { project } from '../examples/fixture.js'
import { createStore } from '../src/store.js'

test('rare terms outweigh generic overlap and compact product names can carry context', () => {
  const rank = lexicalIndex([
    { text: 'Review the project', source_title: 'Project' },
    { text: 'Pressure gauge calibration', source_title: 'Gauge' },
  ])
  assert.equal(rank('did you review the calibration gauge?')[0].source_title, 'Gauge')
  assert.deepEqual(projectFocus([{ ...project, title: 'CloudDiary' }], 'CloudDiary stores notes.'), [
    'CloudDiary',
  ])
})

test('only explicitly public release details reach answers and survive catalogue truncation', () => {
  const note = { title: 'Weather', summary: 'Runs locally.', source: 'hidden' }
  assert.throws(() => releaseNotes(JSON.stringify([note])))
  assert.throws(() => releaseNotes(JSON.stringify([{ ...note, visibility: 'private' }])))
  assert.throws(() => releaseNotes(' '.repeat(4001)))
  const updates = releaseNotes(JSON.stringify([{ ...note, visibility: 'public' }]))
  const ctx = answerContext({ question: 'Where?' }, [...updates, { title: 'x'.repeat(22000) }])
  assert.deepEqual(ctx.publicUpdates, [{ kind: 'update', title: 'Weather', summary: 'Runs locally.' }])
  assert.deepEqual(ctx.catalogue, [])
  assert.deepEqual(releaseNotes(), [])
})

test('general questions retain the verified overview even if search ranked another project first', () => {
  const other = {
    kind: 'project',
    title: 'Cloud Diary',
    summary: 'A separate weather journal.',
    source_path: 'private',
  }
  const profile = { kind: 'profile', title: 'About', summary: 'A volunteer teacher.' }
  const list = catalogue([other, project, profile])
  assert.deepEqual(
    list.map((r) => r.title),
    ['About', 'Cloud Diary', 'Rain Ledger'],
  )
  assert.doesNotMatch(JSON.stringify(list), /private/)
  const evidence = Array.from({ length: 8 }, () => ({ excerpt: 'x'.repeat(4000) }))
  const context = answerContext({ question: 'What did you build?', facts: [other], evidence }, list)
  assert.equal(evidence.length, 8)
  assert.ok(context.evidence.length < 8)
  assert.deepEqual(context.catalogue, list)
  assert.ok(Buffer.byteLength(JSON.stringify(context)) <= 21200)
})

test('production allowance renews at UTC month boundary, independently of visitor and preview limits', () => {
  let now = Date.UTC(2026, 11, 31, 23, 59)
  const store = createStore(':memory:', 'test-only', 2, () => now, false, true)
  assert.ok(store.ready())
  assert.ok(store.admit('a', 'first').history)
  assert.ok(store.admit('b', 'second').history)
  assert.equal(store.admit('c', 'third').exhausted, true)
  assert.equal(store.ready(), false)
  now += 60000
  assert.ok(store.ready())
  assert.ok(store.admit('c', 'third').history)
  store.close()
})

test('catalogue focus excludes model inventions and expires with the guest session', () => {
  let now = 1
  const store = createStore(':memory:', 'test-only', 25, () => now)
  const turn = store.admit('a', 'one')
  const names = projectFocus([project], 'Rain Ledger and some entirely imaginary tool')
  assert.deepEqual(names, ['Rain Ledger'])
  turn.remember('What did you build?', names)
  assert.deepEqual(store.admit('a', 'one').references, names)
  assert.deepEqual(store.admit('a', 'two').references, [])
  now += 8 * 3600000
  assert.deepEqual(store.admit('a', 'one').references, [])
  store.close()
})

test('hybrid retrieval against a real offline fixture validates both public sources and vector dimensions', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'sample-index-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  const dir = join(root, 'lancedb')
  const db = await connect(dir)
  const table = await db.createTable('chunks', [
    {
      id: '1',
      entity_id: 'rain',
      source_path: 'demo',
      visibility: 'public',
      include_in_rag: true,
      runtime_prompt: false,
      source_title: 'Rain Ledger',
      text: 'Gauge readings stored in SQLite',
      vector: [1, 0, 0],
    },
  ])
  await table.createIndex('text', { config: Index.fts() })
  const pair = { created_at: 'sample-date', corpus_hash: 'fixture' }
  await writeFile(
    join(dir, 'manifest.json'),
    JSON.stringify({
      ...pair,
      embedding_model: 'test',
      embedding_dimensions: 3,
      embedding_query_input_type: 'query',
      embedding_document_input_type: 'passage',
      chunk_count: 1,
    }),
  )
  const entry = {
    entity_id: 'rain',
    title: 'Rain Ledger',
    source_paths: ['demo'],
    technologies: ['SQLite'],
    public_provenance: [{ source_path: 'demo', visibility: 'public' }],
  }
  await writeFile(
    join(root, 'structured-facts.json'),
    JSON.stringify({ ...pair, schema_version: 1, entities: { rain: entry } }),
  )
  const conf = { hash: 'fixture', model: 'test', dimensions: 3 }
  const index = await openKnowledge(root, conf)
  assert.equal((await index.search('SQLite', async () => [1, 0, 0])).length, 1)
  assert.equal((await index.search('gauge', async () => null))[0].title, 'Rain Ledger')
  await assert.rejects(openKnowledge(root, { ...conf, hash: 'other' }))
  await assert.rejects(openKnowledge(root, { ...conf, dimensions: 2 }))
  await table.update({ values: { visibility: 'private' } })
  await assert.rejects(openKnowledge(root, conf))
})
