# Second Brain V2

A portfolio assistant that answers questions about someone's work, remembers the subject of a follow-up and explains when the evidence runs out. This repository contains the backend and a fictional example. The live portfolio and its knowledge base have separate release cycles.

## Try it offline

Use Node.js 22.22 or later with npm. No provider keys or database download are needed for these commands.

```sh
npm ci
npm run demo
npm test
```

The demo asks about a fictional rain gauge project. A scripted model requests one more search and the graph streams the answer. The tests use loopback HTTP, temporary SQLite and a small real LanceDB index with synthetic vectors. The demo illustrates control flow. It cannot measure language model quality.

## What changed from V1?

The [original code sample](https://github.com/haseeb-zaheer/sb-agentic-rag-public) explores a main agent, a project research subagent and specialised tools. V2 keeps an agent for follow-up research and gives it a smaller job. Every approved question gets both a local fact lookup and a document search. When the evidence is sparse, the model can request one more search before answering.

```mermaid
flowchart TD
    Browser --> Proxy[Portfolio server proxy]
    Proxy --> API[Authenticate, validate, rate limit]
    API --> Gate[Scope check with short session context]
    Gate -->|Clarify or decline| Stream
    Gate -->|Allow| Facts[Look up public facts]
    Facts --> Search[Keyword and vector search]
    Search --> Agent[Answer with evidence]
    Agent -->|One optional follow-up| Search
    Agent --> Stream[Stream answer through proxy]
```

- **Two read-only tools.** A compact catalogue of approved profile, role and project summaries helps distinguish similar projects. Search combines a ranking that prioritises distinctive terms, full-text matches and vector similarity using reciprocal rank fusion. If embedding fails, both keyword rankings remain available. The model can request a text search. It has no access to file paths, database queries or external URLs.
- **Bounded work.** Each allowed turn has at most two generation calls, two searches and a 30-second answering deadline. The scope check is separate. A failed scope check stops the request. Once streaming begins, a failed answer ends in an error event.
- **Memory.** Short follow-ups can use recent questions and the last turn’s catalogue titles. A project explicitly named by the visitor takes priority over an earlier subject. Session context uses a hashed key and expires after eight hours. Hashed visitor counters expire after a day. Browser history is ignored. Only approved knowledge supplies facts. Use a single service instance with a persistent volume.
- **Limits.** In normal mode a visitor gets up to 10 requests per minute and 50 per day. The entire preview has a persistent request allowance, initially 30 turns, including unsuccessful attempts after admission. A new deployment reuses that counter. It is deliberately unsuitable as an unlimited production allowance.

## Run with your own knowledge

Prepare a private directory containing `structured-facts.json` and a `lancedb` directory with `manifest.json` and a `chunks` table. See [the synthetic index test](test/knowledge.test.js) for the shape. Server mode expects the pinned 2,048-dimensional embedding model in [providers.js](src/providers.js), normalised passage vectors, query input mode and a full-text index on `text`. The fixture uses three dimensions to exercise validation offline.

Each record must carry explicit public provenance for every source path. Verify the trusted bundle before transfer. Startup checks the expected corpus identifier, matching timestamps, model, dimensions, row count, provenance and eligibility. These checks do not authenticate untrusted files. Keep the index and source documents outside both Git and the container build. Mount approved artifacts and a separate writable state directory at runtime.

| Server environment | Purpose |
| --- | --- |
| `KNOWLEDGE_DIR`, `CORPUS_HASH` | Approved bundle and its expected corpus identifier |
| `STATE_DIR` | Existing writable SQLite directory |
| `BACKEND_API_SECRET` | Random server-to-server secret of at least 32 characters |
| `JEV_API_KEY`, `OPENROUTER_API_KEY` | Scope classification and inference credentials |
| `PORT` | Defaults to 3103 on loopback. Railway supplies the port and enables container networking |
| `MAX_PREVIEW_TURNS` | Persistent total request ceiling |
| `MAX_MONTHLY_TURNS` | Optional production ceiling across all visitors. Replaces the preview ceiling and renews at the start of each UTC calendar month. Visitor limits still apply |
| `PUBLIC_RELEASE_NOTES` | Optional JSON array of reviewed public updates, up to 4,000 bytes. Each object needs a title, summary and visibility set to public. Use for current project links and cross-project facts. Keep private data out of this field |
| `CHAT_ROUTE` | Default free chat route. Setting `capped` selects a paid model with per-token price limits. Configure a separate provider spending cap |
| `RAG_USAGE_DIR` | Optional private directory for per-request counts and billing metadata |

Set credentials in the server environment. Run `npm start` with the approved bundle mounted. `npm run verify` also checks a bundle offline using `EMBEDDING_MODEL` as the expected model. Free endpoints can return quota or availability errors. The application does not automatically upgrade to paid chat. Scope checks can incur costs on either route. Request counts limit traffic. Configure provider billing controls separately.

## HTTP contract

The browser sends a message to a same-origin portfolio proxy. The proxy supplies the backend secret and a trusted visitor address. Never send credentials to the browser.

- `GET /api/health` reports readiness without exposing data.
- `POST /api/agent-chat` accepts JSON with a non-empty `message` up to 4,000 characters and optional opaque `sessionId` of 16–128 URL-safe characters. Authenticate with the server-only `x-backend-api-secret` header.
- Responses use JSON before streaming. Event streams contain `status`, `delta` with a `text` field, and a final `done` or `error`. When a model can still request a search, the server holds its draft until the model chooses an answer or a tool. Direct answers with sufficient evidence and answers following a tool call stream as they arrive. Clients must handle an interrupted stream.

## Evaluation status

V2 serves the portfolio. Compare versions using the same approved snapshot and model settings, with new sessions per case and separate reporting of provider failures. Measure first visible text, completion time, usage, factual accuracy, follow-up resolution and privacy. Hosting latency is a separate experiment from the agent comparison.
