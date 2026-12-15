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

Full request and response bodies are in [docs/api.md](docs/api.md). The live schema is at http://127.0.0.1:3001/docs. The calls below are the path from an empty database to a customer chat.

## Endpoint flow

One `POST /v1/orgs` creates the organization, its first admin, a widget key, an identity secret, and a knowledge base named "Help center". There is no separate admin endpoint. The slug is taken from the company name: "Agentik" becomes `agentik`, "Nova Care" becomes `nova-care`, "Aegis Shield" becomes `aegis-shield`.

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

Named customers with no orders are already listed for two slugs: `agentik` (`arjun@agentik.com`, `neha@agentik.com`, `kiran@agentik.com`) and `nova-care` (`priya@novacare.test`, `rahul@novacare.test`, `sana@novacare.test`). Create the organization with that name first, then either call:

```http
POST /v1/demo/customers
authorization: Bearer <staff token>
```

or, from the repo root:

```bash
pnpm seed:customers --org nova-care
```

The response is `{ slug, created, skipped, customers, orders }`. People who already exist are skipped. These catalog records have no orders, so `orders` is `0`. Any other slug returns an error that no demo customers are configured.

To also add orders, tickets, and a short conversation, create the organization, then run the matching script:

```bash
pnpm seed:nova-care
pnpm seed:aegis
```

`seed:nova-care` looks for slug `nova-care`. `seed:aegis` looks for slug `aegis-shield` (company name "Aegis Shield"). Example rows: Priya Nair with orders `NVC-1041` and `NVC-1058`, Arjun Rao with orders `AEG-1041` and `AEG-1058`.

`pnpm db:seed` loads `demoOrgs` in `apps/api/src/db/demo-catalog.ts`. That list is empty, so the command creates nothing until you add stores there.

### 4. Upload the sample documents

`samples/aegis-shield/` is the security-policy set. `samples/nova-care/` is the clinic and patient-portal set. Upload each folder into its own organization.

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
```

`pnpm verify:tenant` checks that `support_app` cannot bypass row-level security. `pnpm verify:scope` opens one chat in each of two organizations, creates one ticket and one escalation, and checks that each organization sees only its own rows.

`pnpm eval:rag` scores retrieval against the questions in `evals/rag/dataset/`. It expects the sample documents to already be indexed under the names in that dataset. Results are written to `evals/rag/results/` and are not committed.

## Production build

```bash
pnpm build
```

The API image is `Dockerfile`. `render.yaml` is a Render service definition. Set `DATABASE_URL` there to the `support_app` connection string, not the database owner.
