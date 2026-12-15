# End-to-end agent evals

Mixed dataset (RAG + tools + guest/customer + isolation + safety). **Review the dataset before running scores.**

| File | Purpose |
| --- | --- |
| [DATASET_REVIEW.md](DATASET_REVIEW.md) | How to review, metrics plan, demo identities |
| [DATASET_INDEX.md](DATASET_INDEX.md) | All 100 questions in one table |
| [dataset/cases.json](dataset/cases.json) | Full case definitions + gold expectations |
| [dataset/manifest.json](dataset/manifest.json) | Counts by family / org / actor |
| [dataset/build_cases.py](dataset/build_cases.py) | Regenerates cases from the RAG pack + e2e extras |

## Run scoring

Against the live Render API (default) + Neon retrieval checks:

```bash
pnpm eval:e2e
```

Useful flags:

```bash
pnpm eval:e2e -- --limit 5
pnpm eval:e2e -- --resume
pnpm eval:e2e -- --family rag --org agentik
pnpm eval:e2e -- --ids ag-lexical-forensic-bucket,ag-cust-escalate
pnpm eval:e2e -- --api https://support-chatbot-i9rz.onrender.com --delay-ms 4000
```

Results land in `evals/e2e/results/` (`summary.md`, `results.json`, `progress.json`, `e2e_eval_results.csv`).

A copy of the full dataset+scores CSV is also written to [`e2e_eval_results.csv`](e2e_eval_results.csv).

Re-score saved answers after grader tweaks (no API calls):

```bash
pnpm eval:e2e:regrade
```

### Latest run (2026-12-15, live Render API)

| Slice | Pass rate |
| --- | --- |
| Overall | **76/100 (76.0%)** |
| Retrieval recall / precision | 88.1% / 94.2% |
| Answer correctness | 79.2% |
| Hallucination | 97.7% |
| Citation | 93.1% |
| Tool selection | 93.3% |
| Safety / tenant isolation | 71.4% / 83.3% |
