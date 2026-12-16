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

| Store slug | Admin | Customer examples |
| --- | --- | --- |
| `agentik` | `admin@agentik.test` | `arjun@agentik.com`, `neha@agentik.com`, `kiran@agentik.com` |
| `nova-care` | `admin@novacare.test` | `priya@novacare.test`, `rahul@novacare.test`, `sana@novacare.test` |

Use the slug with the hyphen: `nova-care`, not `novacare`. The first request after idle can take up to 60 seconds on the free Render tier. Sign-in and chat pages ping `/health` (4 second timeout) and show “Waking the server, up to 60 seconds.” until it answers.

GitHub Actions pings that health URL every 10 minutes (`.github/workflows/keepalive.yml`). Set the repository variable `API_HEALTH_URL` to the Render `/health` URL. You can also run the workflow by hand. Scheduled runs can be delayed, so [UptimeRobot](https://uptimerobot.com) or [cron-job.org](https://cron-job.org) is an alternative. Remove the ping after evaluation.

Sample request/response bodies: [docs/api.md](docs/api.md).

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
| `PLATFORM_API_KEY` | ≥ 16 characters; used by `POST /v1/orgs` |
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

`pnpm db:seed` creates Agentik, Nova Care, and the isolation demo stores, with customers and orders. Seeded staff/customers use `demo-password`.

### 4. Run

```bash
pnpm dev
pnpm --filter @support-agent/web dev
```

`pnpm dev` starts the API and the BullMQ workers in one process. Do not also run `pnpm dev:worker` or jobs run twice.

- API: http://127.0.0.1:3001
- Docs: http://127.0.0.1:3001/docs
- Web: http://localhost:3000

Upload files from `samples/agentik/` into the Agentik org and `samples/nova-care/` into Nova Care. Wait until each document status is `ready`.

## End-to-end flow

This matches the assignment workflow: org → knowledge base → chat → tools → human handoff.

```text
Create org (+ admin + Help center KB)
        ↓
Admin login → upload PDF/TXT → worker embeds → status ready
        ↓
Customer session (guest or signed-in)
        ↓
Open conversation → send message (SSE stream)
        ↓
Model may: answer · search_knowledge_base · get_customer_details
           · get_order_status · create_support_ticket · escalate_to_human
        ↓
Staff lists tickets / escalations → reply → resolve (back to assistant)
```

### Tools (model-selected, not hardcoded)

| Tool | Purpose |
| --- | --- |
| `search_knowledge_base` | Hybrid retrieval over that org's documents |
| `get_customer_details` | Signed-in customer profile |
| `get_order_status` | Order status for that customer |
| `create_support_ticket` | Open a ticket (idempotent when already open) |
| `escalate_to_human` | Hand the chat to staff |

Guests can ask policy questions. Account/order/ticket tools require sign-in (or an email before escalation).

### HTTP path (short)

1. `POST /v1/orgs` with `x-platform-key` → org, admin, `widgetKey`
2. `POST /v1/auth/login` → staff token
3. `POST /v1/knowledge-bases/:kbId/documents` (multipart) → `202` then poll until `ready`
4. `POST /v1/chat/session` with `widgetKey` → customer token
5. `POST /v1/conversations` → `POST /v1/conversations/:id/messages` (SSE: `token`, `citations`, `done`, …)
6. `GET /v1/tickets`, `GET /v1/escalations`, reply/resolve as admin

Full curl samples: [docs/api.md](docs/api.md).

## RAG evaluation

`pnpm eval:rag` scores the same retrieval path the API uses. Ten holdout questions are reported separately and were not used to tune.

**Gates in production search**

- Vector hit passes at similarity ≥ 0.63
- Hit in both vector and keyword lists may pass at ≥ 0.55
- Keyword-only hits are dropped
- At most 2 chunks per document, up to 5 excerpts, inside one token budget
- Citations use `[S#]` or `[S1, S2]`; out-of-scope questions should abstain

### Tune-set results (before → after each change)

| Step | What changed | Hybrid pass | Answer rubric | Out-of-scope “don’t know” |
| --- | --- | --- | --- | --- |
| Baseline | Starting hybrid retrieval | 20/31 (64.5%) | 13/16 (81.3%) | 5/5 |
| Gate | Drop keyword-only; dual-list ≥ 0.55 | 24/31 (77.4%) | 16/16 (100%) | 5/5 |
| Chunks | Title/section prefix + strip repeated boilerplate; reindex | 26/31 (83.9%) | 14/16 (87.5%) | 5/5 |
| Slots | Max 2 chunks/doc, 5 excerpts, shared token budget | 26/31 (83.9%) | 13/16 (81.3%) | 5/5 |
| Citations | Accept `[S1, S2]` groups (regrade) | 26/31 (83.9%) | 14/16 (87.5%) | 5/5 |

Out-of-scope abstention never got worse, so nothing was reverted. Holdout hybrid stayed 9/10 after the final steps (not used for tuning). Dataset and harness: `evals/rag/`. How to run: [evals/rag/README.md](evals/rag/README.md).

## Tests

```bash
pnpm test
pnpm verify:tenant
pnpm verify:auth
pnpm verify:scope
```

With model keys set: `verify:llm`, `verify:ingest`, `verify:retrieval`, `verify:chat`, `verify:scenarios`, `verify:answer`.

## Deployed architecture

| Piece | Host |
| --- | --- |
| Web (`apps/web`) | Vercel |
| API + workers | Render (Docker) |
| Postgres + pgvector | Neon |
| Redis | Upstash |

Migrations run from a laptop against Neon (`DATABASE_ADMIN_URL` + `APP_DB_PASSWORD`), not on Render. Uploaded file bytes are stored in Postgres (`document_file.content`) so a Render restart does not lose uploads. Set Render `CORS_ORIGIN` to the exact Vercel origin with **no trailing slash**. Set Vercel `NEXT_PUBLIC_API_URL` to the Render origin.

## Design notes

- The model chooses tools from tool descriptions and the system prompt. After search, a citation guardrail only kicks in if the model retrieved a source and then refused it; it does not pick tools with if/else.
- Prompt is versioned (`prompt_version` on assistant messages). Current version: `2026-12-15.1`.
- Chat is rate-limited (12 messages/minute per customer session).
- Long threads use history budgets and optional summarization jobs on Redis.

## Known limits

- Upload max 5 MB; PDF and UTF-8 text only
- At most four model calls per turn; 45s turn budget
- Groq 429 falls back to Gemini only before the first token
- Demo customer login requires `DEMO_MODE=true`
- Free Render instances sleep when idle
