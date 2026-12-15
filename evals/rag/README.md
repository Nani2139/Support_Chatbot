# RAG evals

Retrieval and answer checks for the Agentik and Nova Care corpora already indexed in the local database. This folder does not ingest documents and does not change the agent.

## What it runs

Four retrieval methods, on the same query embedding:

- `vector` — cosine neighbors, similarity gate 0.63, top 3, full chunk
- `keyword` — Postgres full text, the same keyword gate as production, top 3, full chunk
- `hybrid` — reciprocal rank fusion, relevance gate, query-overlap reorder, top 3, full chunk
- `production` — `searchKnowledge`, which is hybrid plus the 400-token excerpt the model actually sees

Answer cases paste those production excerpts into one completion with the org system prompt. The answering model is the configured Gemini fallback, because no Groq key is in `.env.local`. The live Gemini tool loop currently errors: the chat client does not return Gemini thought signatures. Pass/fail is a frozen rubric (required spans, forbidden phrases, abstention, citations). A second judge model is not called.

## Run

From the repo root, with Node 22, Postgres up, and `GEMINI_API_KEY` in `.env.local`:

```bash
pnpm eval:rag
```

Retrieval only:

```bash
pnpm eval:rag -- --retrieval-only
```

Results land in `evals/rag/results/`.
