# Support agent

Multi-tenant customer support. Each organization uploads its own documents, and a customer chats with an assistant that searches that knowledge base, remembers the conversation, and can look up an order, open a ticket, or hand the chat to a person.

Organizations do not see each other's customers, documents, tickets, or chats. The API connects as the `support_app` database role, which is not a superuser and cannot bypass row-level security.

## What you need

- Node.js 22 or newer
- pnpm 9.15 (`corepack enable && corepack prepare pnpm@9.15.0 --activate`)
- PostgreSQL 16 with [pgvector](https://github.com/pgvector/pgvector)
- Redis 7

A Groq API key answers customer messages. A Gemini API key embeds documents and is the fallback chat model.

## Setup

```bash
cp .env.example .env.local
```

Fill in `SESSION_SECRET` (at least 32 characters), `PLATFORM_API_KEY` (at least 16 characters), `GROQ_API_KEY`, and `GEMINI_API_KEY`. Do not commit `.env.local`.

Start Postgres and Redis. Docker Compose publishes Postgres on port 5433:

```bash
docker compose up -d postgres redis
```

If you use that Compose database, set this in `.env.local` before migrating:

```bash
DATABASE_ADMIN_URL=postgresql://support:support@localhost:5433/support_agent
DATABASE_URL=postgresql://support_app:support_app@localhost:5433/support_agent
```

`DATABASE_ADMIN_URL` is only for migrations. It must be a role that can create the `support_app` login and own the tables. The running API and worker must use `DATABASE_URL`, the `support_app` role. On Neon, do not point `DATABASE_URL` at the project owner: that role bypasses row-level security.

```bash
pnpm install
pnpm db:migrate
```

## Run

In three terminals, from the repo root:

```bash
pnpm dev:worker
pnpm dev
pnpm --filter @support-agent/web dev
```

- API: http://127.0.0.1:3001
- Interactive API reference: http://127.0.0.1:3001/docs
- Web app: http://localhost:3000

The worker must be running before you upload a document. Ingest jobs are queued in Redis and will not be processed otherwise.

Create an organization from http://localhost:3000/organizations/new, or with `POST /v1/orgs` (see [docs/api.md](docs/api.md)). Creating an organization also creates a knowledge base named "Help center". Upload a file from `samples/`, wait until its status is `ready`, then open the storefront chat. Name the organizations **Aegis Shield** and **Nova Care** if you want the seed commands below to find them.

## Sample documents and mock customers

`samples/aegis-shield/` is a security-policy knowledge base. `samples/nova-care/` is a clinic and patient-portal knowledge base. Upload each folder into its own organization.

After those organizations exist, these commands add mock customers, orders, tickets, and a short conversation:

```bash
pnpm seed:aegis
pnpm seed:nova-care
```

`pnpm db:seed` loads the demo catalog. That catalog is empty until you add stores in `apps/api/src/db/demo-catalog.ts`.

## Tests

```bash
pnpm test
```

`pnpm verify:tenant` checks that `support_app` cannot bypass row-level security. `pnpm verify:scope` opens one chat in each of two organizations, creates one ticket and one escalation, and checks that each organization sees only its own rows.

`pnpm eval:rag` scores retrieval against the questions in `evals/rag/dataset/`. It expects the sample documents to already be indexed under the names in that dataset. Results are written to `evals/rag/results/` and are not committed.

## Production build

```bash
pnpm build
```

The API image is `Dockerfile`. `render.yaml` is a Render service definition. Set `DATABASE_URL` there to the `support_app` connection string, not the database owner.
