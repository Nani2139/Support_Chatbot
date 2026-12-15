# RAG evals

Retrieval and answer checks for the sample documents in `samples/aegis-shield` and `samples/nova-care`. This folder does not ingest documents. Upload those files into the matching organizations first. The dataset expects the filenames in `dataset/cases.json`.

## What it runs

The same retrieval functions as the API:

- a vector hit passes at similarity 0.63
- a hit in both the vector and keyword lists passes at 0.55
- keyword-only hits are dropped
- at most two chunks per document, five excerpts, inside one token budget

Answer cases paste those excerpts into one Gemini completion. That model is the fallback used by the product, so the rubric stays comparable across runs. Customer chat in the app uses Groq first. Pass and fail follow the frozen rubric in the dataset: required spans, forbidden phrases, abstention, and citations. `[S1, S2]` counts as a citation when every label was retrieved.

Ten questions in `dataset/holdout.json` are scored and reported separately. Do not change retrieval to chase that split.

## Run

From the repo root, with Node 22, Postgres up, and `GEMINI_API_KEY` in `.env.local`:

```bash
pnpm eval:rag
```

Retrieval only:

```bash
pnpm eval:rag -- --retrieval-only
```

Results are written to `evals/rag/results/` and are not committed.
