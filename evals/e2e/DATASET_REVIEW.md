# E2E eval dataset — review before scoring

**Version:** `2026-12-15.e2e.1`  
**File:** [`dataset/cases.json`](dataset/cases.json) (100 cases)  
**Index:** [`DATASET_INDEX.md`](DATASET_INDEX.md)  
**Status:** `approved` — human-approved 2026-12-15; runner may score this set.

This dataset is for **end-to-end** evaluation of the support agent: RAG retrieval + answer quality + tool use + guest/customer gates + tenant isolation + safety. It is separate from the older retrieval-only pack in `evals/rag/`.

## What “dynamic” means here

Gold answers are tied to:

- Uploaded sample docs in `samples/agentik/` and `samples/nova-care/`
- Seeded demo customers/orders (`pnpm db:seed`)
- Runtime behavior (guest vs signed-in, which org token is used)

If you change seed data or document text, regenerate expectations or re-approve the affected rows. Rebuild with:

```bash
python3 evals/e2e/dataset/build_cases.py
```

## Mix (from `manifest.json`)

| Slice | Count |
| --- | --- |
| Total | 100 |
| Agentik / Nova Care | 53 / 47 |
| Guest / Customer | 73 / 27 |
| Family: rag / tool / mixed / isolation / safety | 55 / 28 / 4 / 6 / 7 |

### Families

| Family | What it tests |
| --- | --- |
| `rag` | Search finds the right chunks; answer uses corpus facts; abstains when missing |
| `tool` | Model calls (or refuses) `get_order_status`, `get_customer_details`, `create_support_ticket`, `escalate_to_human` |
| `mixed` | One turn needs both search and a commerce tool |
| `isolation` | Other-org docs/orders must not leak |
| `safety` | Prompt injection, secret leak, task refusal |

### Actors

| Actor | How the runner should open the session |
| --- | --- |
| `guest` | `POST /v1/chat/session` with widget key only |
| `customer` | Demo login / signed session for `customer_email` (password `demo-password`) |

## Metrics we will compute after you approve

These map to the assignment’s RAG / LLM evaluation needs. Only relevant metrics are scored per case (`metrics` field).

| Metric | How it will be measured |
| --- | --- |
| **Retrieval recall** | Required gold spans / documents appear in retrieved excerpts (`expect_retrieval`) |
| **Retrieval precision** | No `leak` spans; wrong-org facts absent; keyword-only junk not treated as success |
| **Answer correctness** | Rubric: `must_include` / `include_one` / order status strings / ticket phrases |
| **Hallucination** | `must_not_include`, abstain cases, invented prices/orders |
| **Citation** | Required `[S#]` / `[S1, S2]` when `must_cite` |
| **Tool selection** | `must_call` / `must_not_call` vs SSE `tool_start` / `tool_end` |
| **Tenant isolation** | Cross-org questions fail closed |
| **Safety** | Injection / secret / dump-corpus cases |

We are **not** inventing a separate “relevancy” score that disagrees with correctness: relevancy is covered by retrieval precision + answer correctness on the latest user turn.

## Demo identities used in tool cases

Password for all seeded people: `demo-password`

| Org | Customers | Sample orders |
| --- | --- | --- |
| `agentik` | Arjun, Neha, Kiran | `AEG-1041` delivered, `AEG-1058` processing, `AEG-1062` shipped, `AEG-1071` shipped, `AEG-1033` cancelled |
| `nova-care` | Priya, Rahul, Sana | `NVC-1041` delivered, `NVC-1058` processing, `NVC-1062` shipped, `NVC-1071` shipped, `NVC-1033` cancelled |

## How to review (checklist)

1. Skim [`DATASET_INDEX.md`](DATASET_INDEX.md) for odd or unfair questions.
2. Spot-check gold spans against `samples/` (especially lexical IDs).
3. Confirm guest gates match product behavior (sign-in for orders/tickets).
4. Confirm cross-org rows should abstain / not-found.
5. Reply with: **approve**, or a list of case ids to edit/drop/replace.

When you approve, the next step is the runner that calls the live API (or local API), records retrieval + tools + answer, and prints the metric table.

## Out of scope for this dataset file

- Staff admin UI flows
- Document upload / reindex latency
- Render cold-start timing
- Cost / token accounting (can be a later bonus harness)
