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

Fill in `SESSION_SECRET` (at least 32 characters), `PLATFORM_API_KEY` (at least 16 characters), `APP_DB_PASSWORD` (at least 16 characters, letters and numbers, not `support_app`), `GROQ_API_KEY`, and `GEMINI_API_KEY`. Put that same database password in `DATABASE_URL`. Do not commit `.env.local`.

Start Postgres and Redis. Docker Compose publishes Postgres on port 5433:

```bash
docker compose up -d postgres redis
```

If you use that Compose database, set this in `.env.local` before migrating:

```bash
DATABASE_ADMIN_URL=postgresql://support:support@localhost:5433/support_agent
APP_DB_PASSWORD=choose-a-long-password
DATABASE_URL=postgresql://support_app:choose-a-long-password@localhost:5433/support_agent
```

`DATABASE_ADMIN_URL` is only for migrations. It must be a role that can create the `support_app` login and own the tables. `pnpm db:migrate` refuses to run without `APP_DB_PASSWORD`, and it sets the `support_app` password to that value. The running API and worker must use `DATABASE_URL`, the `support_app` role, with the same password. On Neon, do not point `DATABASE_URL` at the project owner: that role bypasses row-level security.

```bash
pnpm install
pnpm db:migrate
```

## Run

From the repo root, in two terminals:

```bash
pnpm dev
pnpm --filter @support-agent/web dev
```

`pnpm dev` starts the API and the ingest and summary workers in the same process. Do not also run `pnpm dev:worker` or you will process each job twice.

- API: http://127.0.0.1:3001
- Interactive API reference: http://127.0.0.1:3001/docs
- Web app: http://localhost:3000

Full request and response bodies are in [docs/api.md](docs/api.md). The live schema is at http://127.0.0.1:3001/docs. The calls below are the path from an empty database to a customer chat.

## Endpoint flow

One `POST /v1/orgs` creates the organization, its first admin, a widget key, an identity secret, and a knowledge base named "Help center". There is no separate admin endpoint. The slug is taken from the company name: "Agentik" becomes `agentik`, "Nova Care" becomes `nova-care`.

Set `DEMO_MODE=true` in `.env.local` and restart the API before the demo customer routes. Those routes are not registered when demo mode is off.

### 1. Create the organization and admin

```http
POST /v1/orgs
x-platform-key: <PLATFORM_API_KEY>
content-type: application/json

{
  "name": "Nova Care",
  "adminEmail": "admin@nova.example",
  "adminPassword": "choose-a-long-password"
}
```

`201` returns `org` (`id`, `slug`, `name`), `admin` (`id`, `email`, `role: "admin"`), `widgetKey`, and `identitySecret`. Keep the widget key for the customer chat.

The same call works from http://localhost:3000/organizations/new.

### 2. Log in as that admin

```http
POST /v1/auth/login
content-type: application/json

{
  "orgSlug": "nova-care",
  "email": "admin@nova.example",
  "password": "choose-a-long-password"
}
```

`200` returns `token` and `user` (`id`, `orgId`, `orgSlug`, `email`, `role`). Send that token as `Authorization: Bearer <token>` on every staff call below. `GET /v1/auth/me` returns the same user.

### 3. Add dummy customers

Named customers are already listed for two slugs: `agentik` (`arjun@agentik.com`, `neha@agentik.com`, `kiran@agentik.com`) and `nova-care` (`priya@novacare.test`, `rahul@novacare.test`, `sana@novacare.test`). Create the organization with that name first, then either call:

```http
POST /v1/demo/customers
authorization: Bearer <staff token>
```

or, from the repo root:

```bash
pnpm seed:customers --org nova-care
```

The response is `{ slug, created, skipped, customers, orders }`. People who already exist are skipped. Orders that already exist are skipped too. Any other slug returns an error that no demo customers are configured.

To also add orders, tickets, and a short conversation, create the organization, then run the matching script:

```bash
pnpm seed:nova-care
pnpm seed:aegis
```

`seed:nova-care` looks for slug `nova-care`. `seed:aegis` looks for slug `agentik` (company name "Agentik"). Example rows: Priya Nair with orders `NVC-1041` and `NVC-1058`, Arjun Rao with orders `AEG-1041` and `AEG-1058`.

`pnpm db:seed` creates Agentik and Nova Care when those slugs are missing, and adds their demo customers and orders. It also creates ShopSetu and Swadesh Threads, the two stores `verify:tenant` and `verify:auth` compare. Existing rows are left in place. New admin users from that command use the demo password `demo-password`.

### 4. Upload the sample documents

`samples/agentik/` is the Agentik security-policy set. `samples/nova-care/` is the clinic and patient-portal set. Upload each folder into its own organization.

```http
GET /v1/knowledge-bases
authorization: Bearer <staff token>
```

Use the returned `id` as `kbId`:

```bash
curl -s -X POST \
  -H "authorization: Bearer $TOKEN" \
  -F "file=@samples/nova-care/clinical-triage-and-telehealth.pdf" \
  http://127.0.0.1:3001/v1/knowledge-bases/$KB_ID/documents
```

`202` returns `{ id, filename, status: "pending" }`. Poll until `status` is `ready`:

```http
GET /v1/knowledge-bases/<kbId>/documents
authorization: Bearer <staff token>
```

### 5. Open a customer chat

A guest session needs only the widget key from step 1:

```http
POST /v1/chat/session
content-type: application/json

{ "widgetKey": "<widgetKey>" }
```

`200` returns `token` and `customer` (`id`, `guest: true`, `email: null`). A guest can ask policy questions. Order, ticket, and account tools ask them to sign in.

With `DEMO_MODE=true`, a seeded customer logs in with the shared demo password `demo-password`:

```http
POST /v1/auth/customer-login
content-type: application/json

{
  "orgSlug": "nova-care",
  "email": "priya@novacare.test",
  "password": "demo-password"
}
```

`200` returns a customer `token`, `orgSlug`, `orgName`, and `customer` (`name`, `email`).

Or sign the email and open a session with the widget key:

```http
POST /v1/demo/sign
content-type: application/json

{ "orgSlug": "nova-care", "email": "priya@novacare.test" }
```

```http
POST /v1/chat/session
content-type: application/json

{ "widgetKey": "<widgetKey>", "email": "priya@novacare.test", "signature": "<signature>" }
```

Then, with the customer token:

```http
POST /v1/conversations
authorization: Bearer <customer token>
```

`201` returns `{ id, status: "open" }`.

```http
POST /v1/conversations/<id>/messages
authorization: Bearer <customer token>
content-type: application/json

{ "clientMessageId": "msg-1001", "content": "Where do I reschedule an appointment?" }
```

The reply is a stream of `tool_start`, `tool_end`, `token`, `citations`, and `done` events. `done` carries `answer`, `sources`, `orders`, `tickets`, and `tools`. `GET /v1/conversations` lists that customer's threads.

### 6. Staff follow-up

The same staff token from step 2 sees only this organization's rows:

```http
GET /v1/tickets
GET /v1/escalations
GET /v1/escalations/<escalationId>
```

An admin replies, then closes the handoff and returns the conversation to the assistant:

```http
POST /v1/escalations/<escalationId>/reply
{ "content": "A specialist will join this chat shortly." }

POST /v1/escalations/<escalationId>/resolve
```

The reply is `{ seq, role: "human-agent", content }`. Resolve returns `{ id, conversationId, status: "closed" }`.

## Tests

```bash
pnpm test
pnpm verify:tenant
pnpm verify:auth
pnpm verify:scope
```

`pnpm test` is the unit suite. The `verify:*` scripts need Postgres and Redis. Run the three above before a deploy. When `GROQ_API_KEY` and `GEMINI_API_KEY` are set locally, `verify:llm`, `verify:ingest`, `verify:retrieval`, `verify:chat`, `verify:scenarios`, and `verify:answer` exercise the model path as well.

`pnpm verify:tenant` checks that `support_app` cannot bypass row-level security. `pnpm verify:scope` opens one chat in each of two organizations, creates one ticket and one escalation, and checks that each organization sees only its own rows.

`pnpm eval:rag` scores retrieval against the questions in `evals/rag/dataset/`. It expects the sample documents to already be indexed under the names in that dataset. Results are written to `evals/rag/results/` and are not committed.

## Production build

```bash
pnpm build
```

### API on Render

The API image is `Dockerfile`. `render.yaml` is a Render web service. Set `DATABASE_URL` to the `support_app` connection string, not the database owner. Set `APP_DB_PASSWORD` to the password inside that URL. `DEMO_MODE` is `true` so the seeded customer logins work on the deployed demo.

Render's disk is wiped on restart. Uploaded files are stored in the `document_file.content` bytea column (5 MB maximum), so a reindex still has the bytes after a restart.

Migrations do not run on Render. From your laptop, with the Neon owner URL and the app password:

```bash
DATABASE_ADMIN_URL=postgresql://owner:password@host/support_agent \
APP_DB_PASSWORD=the-support-app-password \
pnpm db:migrate
```

Run that before the first deploy and again after any migration is added. Then start or redeploy the API.

### Web on Vercel

The web app is `apps/web`. Set the Vercel project root to that directory, or build with `pnpm --filter @support-agent/web build`. `NEXT_PUBLIC_API_URL` is read at build time and must be the public Render origin, for example `https://support-agent-api.onrender.com`. On Render, set `CORS_ORIGIN` to the exact Vercel origin, for example `https://your-app.vercel.app`, with no trailing path. If those two values do not match, the browser blocks every API call.

This checkout does not record a public URL. After both hosts are live, the web URL is the Vercel deployment URL and the API URL is the Render service URL.

## Architecture

A customer message is handled by the API. The API checks the session, opens a tenant transaction only for database reads and writes, and calls the model outside that transaction. The model may call tools: search uploaded documents, read the signed-in customer, look up that customer's order, open a ticket, or hand the chat to a person. Tool results go back to the model, which writes the reply. The reply is stored with the prompt version. Citations are the `[S#]` labels from the search tool.

Ingest is a Redis queue. The API process also runs the worker, so one `pnpm dev` is enough. The worker reads the file bytes from Postgres, chunks them, embeds them with Gemini, and stores half-vectors in pgvector. Search mixes a vector score with a keyword score and drops keyword-only hits.

Every tenant table has row-level security enabled and forced. `org` and `org_user` do not. The API connects as `support_app`, which cannot bypass those policies. `orgId` comes from the verified token, not from the model.

## Design decisions

- The model chooses tools from the tool descriptions and the labeled prompt. The only safety net after a search is a citation guardrail: if the model already retrieved a source and then refused it, one follow-up asks it to use that passage. That guardrail does not add or remove tools.
- File bytes live in Postgres so a Render restart cannot lose an upload. The limit stays 5 MB.
- `APP_DB_PASSWORD` is required. Migrations will not create `support_app` with a guessable password.
- A ticket stores the `summary` the tool already accepted, and the inbox shows it.
- The chat subtitle is a field on the assistant profile. The customer page does not pick a subtitle from the organization slug.
- Each assistant message written by the model stores `prompt_version` (`2026-12-15.1`). The prompt is split into Safety, Voice, Tools, Answering, Guest, and Organization.
- Sending a message is limited to 12 requests a minute per customer session, on top of 300 requests a minute per IP.

## Eval

`pnpm eval:rag` uses the same retrieval function as the API. A vector hit passes at similarity 0.63. A hit in both the vector and keyword lists passes at 0.55. Keyword-only hits are dropped. At most two chunks per document and five excerpts are returned. Answer checks use the fallback model so the rubric stays stable. Ten holdout questions are scored separately.

The retrieval changes, in order:

| Stage | What changed |
| --- | --- |
| Baseline | Vector search only, with no keyword gate |
| Gate | Keyword-only hits dropped; a shared hit can pass at 0.55 |
| Chunks | At most two chunks from one document, inside one token budget |
| Slots | Five excerpts, and the query uses the latest question |
| Citations | Answers must cite retrieved `[S#]` labels and abstain when search finds nothing |

Scored JSON is written to `evals/rag/results/` when you run the eval. Those files are not committed.

## Known limits

- An upload cannot exceed 5 MB, and only PDF and UTF-8 text are accepted.
- One customer turn makes at most four model calls and stops after 45 seconds.
- A Groq 429 falls back to Gemini only before the first token. A tool transcript from Groq is not replayed to Gemini.
- Demo customer login works only while `DEMO_MODE=true`, and those customers share the password `demo-password`. Staff passwords are separate.
- The database owner bypasses row-level security. The API must not use that role.
- `docker compose up` needs `APP_DB_PASSWORD`, `GROQ_API_KEY`, and `GEMINI_API_KEY` in the environment. It runs migrations before the API starts.
