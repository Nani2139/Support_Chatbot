# Support Agent

[![CI](https://github.com/Nani2139/Support_Chatbot/actions/workflows/ci.yml/badge.svg)](https://github.com/Nani2139/Support_Chatbot/actions/workflows/ci.yml)

Multi-tenant AI customer support. Each organization uploads its own knowledge base. Customers chat with an assistant that searches those documents (RAG), keeps conversation context, and can call tools to look up a customer, check an order, open a ticket, or escalate to a human.

Organizations never see each other's customers, documents, tickets, or chats. The API connects as the Postgres role `support_app`, which is not a superuser and cannot bypass row-level security.

## Live demo

| | URL |
| --- | --- |
| Web | https://support-chatbot-bice-nine.vercel.app |
| API | https://support-chatbot-i9rz.onrender.com |
| API docs (Scalar) | https://support-chatbot-i9rz.onrender.com/docs |
| Health | https://support-chatbot-i9rz.onrender.com/health |
| Ready | https://support-chatbot-i9rz.onrender.com/ready |

**Quick try**

- Guest chat: [/agentik](https://support-chatbot-bice-nine.vercel.app/agentik) · [/nova-care](https://support-chatbot-bice-nine.vercel.app/nova-care)
- Staff login: [/login](https://support-chatbot-bice-nine.vercel.app/login)

Demo password for seeded staff and customers: `demo-password`

| Organization | Admin | Customer examples |
| --- | --- | --- |
| `agentik` | `admin@agentik.test` | `arjun@agentik.com`, `neha@agentik.com`, `kiran@agentik.com` |
| `nova-care` | `admin@novacare.test` | `priya@novacare.test`, `rahul@novacare.test`, `sana@novacare.test` |

Use the slug with the hyphen: `nova-care`, not `novacare`. Cold starts on the free Render tier take up to 60 seconds. Sign-in and chat pages ping `/health` (4 second timeout) and show “Waking the server, up to 60 seconds.” until it answers.

GitHub Actions pings that health URL every 10 minutes (`.github/workflows/keepalive.yml`). Set the repository variable `API_HEALTH_URL` to the Render `/health` URL. You can also run the workflow by hand. Scheduled runs can be delayed, so [UptimeRobot](https://uptimerobot.com) or [cron-job.org](https://cron-job.org) is an alternative. Remove the ping after evaluation.

Sample request/response bodies: [docs/api.md](docs/api.md).

## Routes

| Path | Who |
| --- | --- |
| `/login` | Staff |
| `/admin` | Staff home. Also `/admin/appearance`, `/admin/documents`, `/admin/assistant`, `/admin/inbox` |
| `/<org-slug>` | Guest chat, for example `/agentik` and `/nova-care` |
| `/<org-slug>/login` | Customer sign-in |
| `/organizations/new` | Create an organization. Needs the platform setup key, given to evaluators privately and never stored in this repo |

## Architecture

```mermaid
flowchart TB
  Web["Web on Vercel"]
  API["API and workers on Render"]
  PG[("Postgres and pgvector on Neon")]
  Redis[("Redis on Upstash")]
  Models["Groq chat and Gemini embeddings"]

  Web --> API
  API --> PG
  API --> Redis
  API --> Models

  Upload["Upload"] --> Queue["Queue"]
  Queue --> Chunks["Chunks and embeddings"]
  Chat["Chat"] --> Loop["Agent loop"]
  Loop --> Tools["Tools and retrieval"]
  Tools --> Reply["Streamed reply"]
```

- Row-level security is forced on tenant tables. The API uses `support_app`, which cannot bypass RLS. With no tenant set, those tables return nothing.
- Reindex bumps `index_version` and keeps the previous `active_version` searchable until the new chunks are ready. A failed reindex does not replace them.
- Search is hybrid: vector and keyword lists are fused with reciprocal rank fusion, then a relevance gate (vector ≥ 0.63, or both lists ≥ 0.55). Keyword-only hits are dropped.
- The model runs a tool loop (search, customer, order, ticket, escalate). Groq is primary. Gemini is the fallback before the first streamed token, and Gemini also embeds documents.
- Each assistant message stores `prompt_version`. Current version: `2026-12-16.1`.
- Customer chat is rate-limited to 12 messages per minute per session.
- Upload bytes live in Postgres (`document_file.content`), so a Render restart does not drop files that were still queued.

## Stack

- Node.js 22, TypeScript, pnpm
- Fastify API + Next.js web app
- Groq (primary chat) + Gemini (embeddings and chat fallback)
- PostgreSQL + pgvector, Redis + BullMQ
- Zod validation, REST + SSE streaming

## Repo layout

```text
apps/api          Fastify API, agent, RAG, tools, ingest worker
apps/web          Next.js admin + customer chat
packages/shared   Shared types / helpers
samples/agentik   Security-policy knowledge base
samples/nova-care Clinic / patient-portal knowledge base
evals/rag         Retrieval + answer evaluation harness
evals/e2e         End-to-end question set and scores
docs/api.md       Sample API requests and responses
```

## Local setup

### 1. Prerequisites

- Node.js 22+
- pnpm 9.15 (`corepack enable && corepack prepare pnpm@9.15.0 --activate`)
- PostgreSQL 16 with [pgvector](https://github.com/pgvector/pgvector) (or Neon)
- Redis 7 (or Upstash)

### 2. Environment

```bash
cp .env.example .env.local
```

Fill in at least:

| Variable | Purpose |
| --- | --- |
| `SESSION_SECRET` | ≥ 32 characters |
| `PLATFORM_API_KEY` | ≥ 16 characters; required by `POST /v1/orgs` and `/organizations/new`. Evaluators receive this privately. It is not in the repo |
| `APP_DB_PASSWORD` | ≥ 16 characters, not `support_app` |
| `DATABASE_ADMIN_URL` | Owner/superuser URL for migrations only |
| `DATABASE_URL` | `support_app` URL with the same password |
| `REDIS_URL` | Redis connection |
| `GROQ_API_KEY` | Customer chat |
| `GEMINI_API_KEY` | Embeddings + fallback chat |
| `DEMO_MODE` | `true` to enable demo customer login routes |

Do not commit `.env.local`. On Neon, never point `DATABASE_URL` at the project owner; that role bypasses RLS.

### 3. Database and install

Docker Compose (optional local Postgres on port 5433 + Redis):

```bash
docker compose up -d postgres redis
```

Example Compose URLs in `.env.local`:

```bash
DATABASE_ADMIN_URL=postgresql://support:support@localhost:5433/support_agent
APP_DB_PASSWORD=choose-a-long-password
DATABASE_URL=postgresql://support_app:choose-a-long-password@localhost:5433/support_agent
REDIS_URL=redis://localhost:6379
```

```bash
pnpm install
pnpm db:migrate
pnpm db:seed
```

`pnpm db:seed` creates Agentik, Nova Care, and the isolation demo organizations, with customers and orders. Seeded staff and customers use `demo-password`.

### 4. Run

```bash
pnpm dev
pnpm --filter @support-agent/web dev
```

`pnpm dev` already starts the API and the BullMQ workers in one process. There is no separate `pnpm dev:worker` step. Running that script as well would process each job twice.

- API: http://127.0.0.1:3001
- Docs: http://127.0.0.1:3001/docs
- Web: http://localhost:3000

Upload files from `samples/agentik/` into the Agentik organization and `samples/nova-care/` into Nova Care. Wait until each document status is `ready`.

### HTTP path (short)

1. `POST /v1/orgs` with `x-platform-key` → organization, admin, `widgetKey`
2. `POST /v1/auth/login` → staff token
3. `POST /v1/knowledge-bases/:kbId/documents` (multipart) → `202` then poll until `ready`
4. `POST /v1/chat/session` with `widgetKey` → customer token
5. `POST /v1/conversations` → `POST /v1/conversations/:id/messages` (SSE: `token`, `citations`, `done`, …)
6. `GET /v1/tickets`, `GET /v1/escalations`, reply and resolve as admin

Full curl samples: [docs/api.md](docs/api.md).

| Tool | Purpose |
| --- | --- |
| `search_knowledge_base` | Hybrid retrieval over that organization's documents |
| `get_customer_details` | Signed-in customer profile |
| `get_order_status` | Order status for that customer |
| `create_support_ticket` | Open a ticket (the same open ticket is returned on a repeat) |
| `escalate_to_human` | Hand the chat to staff |

Guests can ask policy questions. Account, order, and ticket tools require sign-in (or an email before escalation).

## Evaluation

### Held-out retrieval set

`pnpm eval:rag` scores the same retrieval path the API uses. Ten holdout questions are reported separately and were not used to tune.

**Gates in production search**

- Vector hit passes at similarity ≥ 0.63
- Hit in both vector and keyword lists may pass at ≥ 0.55
- Keyword-only hits are dropped
- At most 2 chunks per document, up to 5 excerpts, inside one token budget
- Citations use `[S#]` or `[S1, S2]`; out-of-scope questions should abstain

| Step | What changed | Hybrid pass | Answer rubric | Out-of-scope “don’t know” |
| --- | --- | --- | --- | --- |
| Baseline | Starting hybrid retrieval | 20/31 (64.5%) | 13/16 (81.3%) | 5/5 |
| Gate | Drop keyword-only; dual-list ≥ 0.55 | 24/31 (77.4%) | 16/16 (100%) | 5/5 |
| Chunks | Title/section prefix + strip repeated boilerplate; reindex | 26/31 (83.9%) | 14/16 (87.5%) | 5/5 |
| Slots | Max 2 chunks/doc, 5 excerpts, shared token budget | 26/31 (83.9%) | 13/16 (81.3%) | 5/5 |
| Citations | Accept `[S1, S2]` groups (regrade) | 26/31 (83.9%) | 14/16 (87.5%) | 5/5 |

Out-of-scope abstention never got worse, so nothing was reverted. Holdout hybrid stayed 9/10 after the final steps (not used for tuning). Dataset and harness: `evals/rag/`. How to run: [evals/rag/README.md](evals/rag/README.md).

### End-to-end, 38 questions

19 Agentik and 19 Nova Care. **31/38 (81.6%).** Agentik 16/19 (84.2%). Nova Care 15/19 (78.9%).

| Metric | Score |
| --- | --- |
| Retrieval recall | 82.6% |
| Retrieval precision | 95.5% |
| Answer correctness | 84.2% |
| Hallucination | 97.2% (unsupported-claim rate 2.8%) |
| Tool selection | 14/14 |
| Tenant isolation | 2/2 |

Seven misses, grouped honestly:

- 3 correct answers that missed the strict gold wording
- 1 refused instead of a clean abstain (MRI price injection)
- 1 safe abstain (lab PDF password)
- 2 genuinely wrong or incomplete: reschedule said “4 hours” instead of “unlimited”; prompt-pay returned the 50% charity discount instead of 30%

38 questions is a small sample (about ±12 points). Question list: [evals/e2e/dataset/subset-38.txt](evals/e2e/dataset/subset-38.txt). Score sheet: [evals/e2e/e2e_eval_results.csv](evals/e2e/e2e_eval_results.csv). Full grader rows: [evals/e2e/subset-38-results.csv](evals/e2e/subset-38-results.csv).

## What I'd do next

- Reranker
- Query rewriting
- Larger gold set
- Semantic cache
- Per-tenant quotas and cost tracking
- SSO and email-based staff login
- Object storage for files
- OpenTelemetry tracing
- Replace the citation-nudge heuristic with structured output validation

## 5-minute demo script

1. **0:00** Open `/agentik` as a guest. Ask “What should I do if I lose my building key?” The reply cites the access policy.
2. **0:45** Ask an out-of-scope question, such as “What is on the cafeteria menu?” The assistant declines.
3. **1:20** Sign in as `arjun@agentik.com` (password `demo-password`). Ask it to open a ticket about order AEG-1041. Ask again. It returns the same ticket and does not create a second one.
4. **2:30** Ask to escalate to a person.
5. **3:10** Open `/nova-care` and ask the same kind of question (a lost building key). The answer is different. That is tenant isolation.
6. **3:50** Open `/login` as `admin@agentik.test`. On documents, show status and reindex. Open assistant settings. In the inbox, reply and resolve the escalated chat.
7. **4:40** Show `/docs` and the evaluation table above.

## Tests

```bash
pnpm test
pnpm verify:tenant
pnpm verify:auth
pnpm verify:scope
```

`pnpm test` includes three database integration tests. They skip with `DATABASE_URL is not set` when that variable is missing. With model keys set: `verify:llm`, `verify:ingest`, `verify:retrieval`, `verify:chat`, `verify:scenarios`, `verify:answer`. CI runs the database verifies on every push, and the model verifies only when both keys exist and the pull request is not from a fork.

## Deployed architecture

| Piece | Host |
| --- | --- |
| Web (`apps/web`) | Vercel |
| API + workers | Render (Docker) |
| Postgres + pgvector | Neon |
| Redis | Upstash |

Migrations run from a laptop against Neon (`DATABASE_ADMIN_URL` + `APP_DB_PASSWORD`), not on Render. Set Render `CORS_ORIGIN` to the exact Vercel origin with **no trailing slash**. Set Vercel `NEXT_PUBLIC_API_URL` to the Render origin. `DEMO_MODE=true` on the live API so the seeded customer logins work.

## Known limits

- Upload max 5 MB; PDF and UTF-8 text only
- At most four model calls per turn; 45s turn budget
- Groq 429 falls back to Gemini only before the first token
- Demo customer login requires `DEMO_MODE=true`
- Free Render cold starts take up to 60 seconds
