import { Annotation, END, START, StateGraph } from '@langchain/langgraph'

const State = Annotation.Root({
  question: Annotation(),
  history: Annotation(),
  facts: Annotation(),
  evidence: Annotation(),
  query: Annotation(),
  searches: Annotation(),
  next: Annotation(),
})

export function resolveQuery(question, history, references, explicit) {
  if (!history.length || explicit.length) return question
  const recent = history.slice(-2).map((q) => q.slice(0, 180))
  const focus = /\b(latter|second one)\b/i.test(question) ? references[1] : references[0]
  const followUp =
    /\b(it|that|those|this|they|there|these|them|its|their|which one|the other|former|latter|then|what if)\b/i.test(
      question,
    )
  if (!followUp && question.split(/\s+/).length > 12) return question
  return [question, focus, ...recent].filter(Boolean).join(' ').slice(0, 4500)
}

// A graph instance lasts for one request. Only the two closures below can access the index.
export async function runAgent({
  knowledge,
  provider,
  question,
  history,
  references = [],
  signal,
  emit,
}) {
  const graph = new StateGraph(State)
    .addNode('lookup', ({ question, history }) => {
      signal.throwIfAborted()
      const query = resolveQuery(question, history, references, knowledge.focus?.(question) ?? [])
      const facts = knowledge.facts(query)
      return {
        facts,
        query,
      }
    })
    .addNode('search', async ({ query, evidence, searches }) => {
      signal.throwIfAborted()
      emit('status', { label: 'Checking project evidence' })
      const rows = await knowledge.search(query, (text) => provider.embed(text, signal))
      signal.throwIfAborted()
      return { searches: searches + 1, evidence: [...rows, ...evidence].slice(0, 8) }
    })
    .addNode('answer', async (state) => {
      signal.throwIfAborted()
      // Once a focused lookup and search both return evidence, stream directly.
      const needsResearch =
        !state.facts.length ||
        !state.evidence.length ||
        /\b(compare|contrast|across|differences?)\b/i.test(question)
      const canSearch = needsResearch && state.searches < 2 && state.next !== 'retry'
      const result = await provider.reply({ ...state, references }, canSearch, signal, (text) =>
        emit('delta', { text }),
      )
      if (!result?.query) return { next: 'done' }
      if (!canSearch || typeof result.query !== 'string' || !result.query.trim())
        throw Error('Invalid research request')
      return { query: result.query.slice(0, 400), next: 'retry' }
    })
    .addEdge(START, 'lookup')
    .addEdge('lookup', 'search')
    .addEdge('search', 'answer')
    .addConditionalEdges('answer', (state) => state.next, { retry: 'search', done: END })
    .compile()
  await graph.invoke({ question, history, searches: 0, evidence: [] }, { signal, recursionLimit: 7 })
}
