import { runAgent } from '../src/agent.js'
import { knowledge, makeProvider } from './fixture.js'

await runAgent({
  knowledge,
  provider: makeProvider(),
  history: [],
  question: 'Rain Ledger storage',
  signal: AbortSignal.timeout(3000),
  emit(event, data) {
    if (event === 'delta') process.stdout.write(data.text)
  },
})
console.log()
