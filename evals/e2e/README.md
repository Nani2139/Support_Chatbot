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

Results land in `evals/e2e/results/` (`summary.md`, `results.json`, `progress.json`, `e2e_eval_results.csv`). That folder is gitignored. The readable score sheet for the latest 38-question run is [`e2e_eval_results.csv`](e2e_eval_results.csv).

Re-score saved answers after grader tweaks (no API calls):

```bash
pnpm eval:e2e:regrade
```

### Latest run (38 questions)

19 Agentik and 19 Nova Care, scored against the live API. Same numbers as the repository README.

| Slice | Pass rate |
| --- | --- |
| Overall | **31/38 (81.6%)** |
| Agentik | 16/19 (84.2%) |
| Nova Care | 15/19 (78.9%) |
| Retrieval recall / precision | 82.6% / 95.5% |
| Answer correctness | 84.2% |
| Hallucination | 97.2% |
| Tool selection | 14/14 |
| Tenant isolation | 2/2 |

Score sheet: [`e2e_eval_results.csv`](e2e_eval_results.csv). Question ids: [`dataset/subset-38.txt`](dataset/subset-38.txt).

An earlier full-dataset run on 2026-12-15 scored 76/100 (76.0%). That run is not the latest.
