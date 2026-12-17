import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { connect } from '@lancedb/lancedb'

const terms = (text) => new Set(text.toLowerCase().match(/[\p{L}\p{N}+#]{2,}/gu) ?? [])
const list = (value) => Array.isArray(value) && value.every((x) => typeof x === 'string')
const readJSON = async (file) => JSON.parse(await readFile(file, 'utf8'))

// Validate provenance before opening the index. Never pass source paths to a model.
export function publicFacts(facts, manifest) {
  if (
    facts.schema_version !== 1 ||
    !manifest.corpus_hash ||
    facts.corpus_hash !== manifest.corpus_hash ||
    !manifest.created_at ||
    facts.created_at !== manifest.created_at ||
    !Object.keys(facts.entities).length
  )
    throw Error('Knowledge pair mismatch')
  return Object.entries(facts.entities).map(([id, e]) => {
    const provenance = e.public_provenance
    if (
      e.entity_id !== id ||
      typeof e.title !== 'string' ||
      !list(e.source_paths) ||
      !e.source_paths.length ||
      !Array.isArray(provenance) ||
      !provenance.every((p) => p.visibility === 'public' && e.source_paths.includes(p.source_path)) ||
      !e.source_paths.every((path) => path && provenance.some((p) => p.source_path === path)) ||
      !list(e.technologies) ||
      !list(e.capabilities ?? []) ||
      ![e.public_safe_summary, e.project_type, e.role, e.evidence_level, e.entity_type].every(
        (v) => v == null || typeof v === 'string',
      ) ||
      !list(e.aliases ?? [])
    )
      throw Error('Invalid public record')
    return {
      id,
      title: e.title,
      kind: e.entity_type,
      aliases: e.aliases ?? [],
      technologies: e.technologies,
      summary: e.public_safe_summary ?? '',
      role: e.role ?? '',
      projectType: e.project_type,
      evidenceLevel: e.evidence_level,
      capabilities: e.capabilities,
    }
  })
}

// The corpus is small. Keep summary coverage when a top-k ranking favours similar project names.
export function catalogue(records) {
  const entries = []
  for (const kind of ['profile', 'experience', 'project']) {
    for (const r of records.filter((r) => r.kind === kind && r.summary)) {
      const item = { kind, title: r.title, summary: r.summary }
      if (Buffer.byteLength(JSON.stringify([...entries, item])) <= 5500) entries.push(item)
    }
  }
  return entries
}

export function lookup(records, question) {
  const query = terms(question)
  return records
    .map((record) => {
      const names = [record.title, ...record.aliases]
      const exact = names.some(
        (name) => name.length > 2 && question.toLowerCase().includes(name.toLowerCase()),
      )
      const words = terms([...names, ...record.technologies, record.kind].join(' '))
      const overlap = [...query].filter((word) => words.has(word)).length
      const profile =
        record.kind === 'profile' && /\b(who|haseeb|yourself|background|about you)\b/i.test(question)
      return { record, score: Number(exact) * 8 + overlap + Number(profile) * 5 }
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 4)
    .map((x) => x.record)
}

// Remember only verified catalogue titles. Generated words cannot become evidence.
export function projectFocus(records, answer) {
  const text = answer.toLowerCase()
  const hits = records
    .filter((r) => r.kind === 'project')
    .flatMap((r) =>
      [r.title, ...r.aliases]
        .filter((name) => terms(name).size >= 2 && name.length >= 8)
        .map((name) => ({ title: r.title, at: text.indexOf(name.toLowerCase()), length: name.length }))
        .filter((hit) => hit.at >= 0),
    )
  hits.sort((a, b) => a.at - b.at || b.length - a.length)
  return [...new Set(hits.map((hit) => hit.title.slice(0, 140)))].slice(0, 3)
}

// Reciprocal rank fusion keeps the two orderings comparable without calibrating raw distances.
export function fuse(rankings) {
  const seen = new Map()
  for (const ranking of rankings)
    ranking.forEach((row, i) => {
      if (row.visibility !== 'public' || row.include_in_rag !== true || row.runtime_prompt !== false)
        return
      const result = seen.get(row.id) ?? { row, score: 0 }
      result.score += 1 / (20 + i)
      seen.set(row.id, result)
    })
  const count = new Map()
  return [...seen.values()]
    .sort((a, b) => b.score - a.score)
    .filter(({ row }) => {
      const n = count.get(row.entity_id) ?? 0
      count.set(row.entity_id, n + 1)
      return n < 3
    })
    .slice(0, 6)
    .map(({ row }) => ({ title: row.source_title, excerpt: row.text.slice(0, 1300) }))
}

export async function openKnowledge(root, expected) {
  const dir = join(root, 'lancedb')
  const m = await readJSON(join(dir, 'manifest.json'))
  const facts = await readJSON(join(root, 'structured-facts.json'))
  const records = publicFacts(facts, m)
  if (
    m.embedding_model !== expected.model ||
    m.embedding_dimensions !== expected.dimensions ||
    m.embedding_query_input_type !== 'query' ||
    m.embedding_document_input_type !== 'passage' ||
    m.corpus_hash !== expected.hash ||
    !m.chunk_count
  )
    throw Error('Index configuration mismatch')
  const db = await connect(dir)
  const table = await db.openTable('chunks')
  const flags = ['visibility', 'include_in_rag', 'runtime_prompt']
  const columns = ['id', 'entity_id', 'source_title', 'text', ...flags]
  const rows = await table
    .query()
    .select(['entity_id', 'source_path', ...flags])
    .toArray()
  const vector = (await table.schema()).fields.find((f) => f.name === 'vector')
  if (
    vector?.type.listSize !== expected.dimensions ||
    rows.length !== m.chunk_count ||
    !(await table.listIndices()).some((x) => x.indexType === 'FTS' && x.columns.includes('text')) ||
    !rows.every(
      (r) =>
        r.visibility === 'public' &&
        r.include_in_rag === true &&
        r.runtime_prompt === false &&
        facts.entities[r.entity_id]?.source_paths?.includes(r.source_path),
    )
  )
    throw Error('Invalid index contents')
  return {
    count: rows.length,
    catalogue: catalogue(records),
    focus: (text) => projectFocus(records, text),
    facts: (question) => lookup(records, question),
    async search(question, embed) {
      const text = [...terms(question)]
        .filter((x) => !['or', 'and', 'not'].includes(x))
        .slice(0, 28)
        .join(' ')
      const lexical = text
        ? await table
            .search(text, 'fts')
            .select([...columns, '_score'])
            .limit(16)
            .toArray()
        : []
      const vector = await embed(question)
      if (!vector) return fuse([lexical])
      const semantic = await table
        .vectorSearch(vector)
        .select([...columns, '_distance'])
        .limit(16)
        .toArray()
      return fuse([lexical, semantic])
    },
  }
}
