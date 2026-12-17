export const project = {
  id: 'rain',
  title: 'Rain Ledger',
  summary: 'I built a classroom prototype to compare rain gauges. It stayed in the lab.',
  kind: 'project',
  aliases: ['rain gauge'],
  technologies: ['SQLite'],
}
export const knowledge = {
  facts: () => [project],
  search: async () => [
    { title: project.title, excerpt: 'The gauge readings were stored in SQLite for offline use.' },
  ],
}
export function makeProvider() {
  return {
    model: 'offline-fixture',
    decide: async (question) => (/rain|gauge|storage|database/i.test(question) ? 'allow' : 'clarify'),
    async reply({ evidence }, canSearch, signal, output) {
      if (!evidence.length && canSearch) return { query: 'rain gauge storage' }
      output(project.summary + ' ')
      output(evidence[0].excerpt)
    },
  }
}
