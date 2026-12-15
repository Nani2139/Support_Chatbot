# API samples

The live reference, with request and response schemas, is `GET /docs` (Scalar) once the API is running. These samples show the same routes with example bodies. Replace the ids, keys, and tokens with the values from your own responses.

Base URL: `http://127.0.0.1:3001`

Staff and customer calls send `Authorization: Bearer <token>`. Creating an organization sends `x-platform-key` instead.

## Health

```http
GET /health
```

```json
{ "status": "ok" }
```

```http
GET /ready
```

```json
{ "status": "ok" }
```

`/ready` returns 503 when Postgres or Redis is down.

## Create an organization

`PLATFORM_API_KEY` from `.env.local` is the `x-platform-key` header. The slug is derived from the company name.

```http
POST /v1/orgs
x-platform-key: local-dev-platform-key
content-type: application/json

{
  "name": "Aegis Shield",
  "adminEmail": "admin@aegis.example",
  "adminPassword": "choose-a-long-password"
}
```

```json
{
  "org": {
    "id": "bdf1242f-0f10-480e-9a65-cab98d3df915",
    "slug": "aegis-shield",
    "name": "Aegis Shield"
  },
  "admin": {
    "id": "6c1b1a2e-1111-4444-8888-aaaaaaaaaaaa",
    "email": "admin@aegis.example",
    "role": "admin"
  },
  "widgetKey": "wk_example_widget_key",
  "identitySecret": "example_identity_secret"
}
```

Keep `widgetKey` for the customer chat and `identitySecret` for signed customer logins. A knowledge base named "Help center" is created with the organization.

## Staff login

```http
POST /v1/auth/login
content-type: application/json

{
  "orgSlug": "aegis-shield",
  "email": "admin@aegis.example",
  "password": "choose-a-long-password"
}
```

```json
{
  "token": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.example",
  "user": {
    "id": "6c1b1a2e-1111-4444-8888-aaaaaaaaaaaa",
    "orgId": "bdf1242f-0f10-480e-9a65-cab98d3df915",
    "orgSlug": "aegis-shield",
    "email": "admin@aegis.example",
    "role": "admin"
  }
}
```

A wrong password returns 401:

```json
{
  "error": {
    "code": "UNAUTHORIZED",
    "message": "Invalid email or password",
    "details": null,
    "requestId": "req-1"
  }
}
```

If the same email belongs to more than one organization and `orgSlug` is omitted, the response lists those organizations and does not return a token.

## Knowledge base and upload

```http
GET /v1/knowledge-bases
authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.example
```

```json
{
  "knowledgeBases": [
    {
      "id": "8a0c2d10-2222-4444-8888-bbbbbbbbbbbb",
      "name": "Help center"
    }
  ]
}
```

Upload is multipart and admin-only. The worker must be running. Status starts at `pending` and becomes `ready` after chunking and embedding.

```bash
curl -s -X POST \
  -H "authorization: Bearer $TOKEN" \
  -F "file=@samples/aegis-shield/incident-response-playbook.pdf" \
  http://127.0.0.1:3001/v1/knowledge-bases/$KB_ID/documents
```

```json
{
  "id": "c3e19f00-3333-4444-8888-cccccccccccc",
  "filename": "incident-response-playbook.pdf",
  "status": "pending"
}
```

```http
GET /v1/knowledge-bases/8a0c2d10-2222-4444-8888-bbbbbbbbbbbb/documents
authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.example
```

```json
{
  "documents": [
    {
      "id": "c3e19f00-3333-4444-8888-cccccccccccc",
      "filename": "incident-response-playbook.pdf",
      "status": "ready",
      "error": null,
      "indexVersion": 1,
      "activeVersion": 1
    }
  ]
}
```

`status` is `pending`, `processing`, `ready`, `failed`, or `deleting`. Reindex with `POST /v1/documents/{documentId}/reindex` (202). Delete with `DELETE /v1/documents/{documentId}`.

Search is also admin or staff, and is scoped to the caller's organization:

```http
POST /v1/knowledge-bases/8a0c2d10-2222-4444-8888-bbbbbbbbbbbb/search
authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.example
content-type: application/json

{ "query": "What is the forensic evidence bucket?" }
```

```json
{
  "found": true,
  "bestSimilarity": 0.74,
  "sources": [
    {
      "label": "S1",
      "documentName": "incident-response-playbook.pdf",
      "content": "the immutable forensic S3 bucket ( aegis-dfir-vault-worm ) with SHA-256 manifest",
      "pageNumber": 4,
      "similarity": 0.74,
      "rrf": 0.032,
      "vectorRank": 1,
      "textRank": 1
    }
  ]
}
```

When nothing clears the relevance gate, `found` is `false` and `sources` is empty.

## Customer chat

```http
POST /v1/chat/session
content-type: application/json

{ "widgetKey": "wk_example_widget_key" }
```

```json
{
  "token": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.customer",
  "customer": {
    "id": "d4f20a11-4444-4444-8888-dddddddddddd",
    "guest": true,
    "email": null
  }
}
```

```http
POST /v1/conversations
authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.customer
```

```json
{
  "id": "e5a31b22-5555-4444-8888-eeeeeeeeeeee",
  "status": "open"
}
```

Sending a message streams server-sent events. The model decides whether to search, call a tool, or answer directly.

```http
POST /v1/conversations/e5a31b22-5555-4444-8888-eeeeeeeeeeee/messages
authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.customer
content-type: application/json

{
  "clientMessageId": "msg-1001",
  "content": "Where do you store forensic evidence?"
}
```

```text
event: tool_start
data: {"name":"search_knowledge_base"}

event: tool_end
data: {"name":"search_knowledge_base","ok":true,"result":{"ok":true,"found":true,"sources":[{"label":"S1","document_name":"incident-response-playbook.pdf","content":"the immutable forensic S3 bucket ( aegis-dfir-vault-worm )","page_number":4}]}}

event: token
data: {"text":"Forensic evidence is stored in the bucket aegis-dfir-vault-worm. [S1]"}

event: citations
data: {"sources":[{"label":"S1","documentName":"incident-response-playbook.pdf","content":"the immutable forensic S3 bucket ( aegis-dfir-vault-worm )","pageNumber":4}]}

event: done
data: {"answer":"Forensic evidence is stored in the bucket aegis-dfir-vault-worm. [S1]","sources":[{"label":"S1","documentName":"incident-response-playbook.pdf","content":"the immutable forensic S3 bucket ( aegis-dfir-vault-worm )","pageNumber":4}],"orders":[],"tickets":[],"tools":[{"name":"search_knowledge_base","detail":"Searched help documents"}]}
```

A grouped citation such as `[S1, S2]` is kept when every label was actually retrieved.

An order question from a signed-in customer can call `get_order_status`. The `done` payload then includes the order:

```json
{
  "answer": "Order AEG-1041 is delivered.",
  "sources": [],
  "orders": [{ "orderNumber": "AEG-1041", "status": "delivered" }],
  "tickets": [],
  "tools": [{ "name": "get_order_status", "detail": "Checked order AEG-1041" }]
}
```

Asking for a ticket calls `create_support_ticket`. A second request for the same open ticket does not create another one:

```json
{
  "answer": "Ticket TCK-000001 is already open. I did not open a new one.",
  "sources": [],
  "orders": [],
  "tickets": [{ "ticketNumber": "TCK-000001", "category": "order", "alreadyExists": true }],
  "tools": [{ "name": "create_support_ticket", "detail": "Ticket TCK-000001 is already open" }]
}
```

Asking for a person calls `escalate_to_human`. A guest without an email is asked for one first. After the handoff:

```json
{
  "answer": "A person from the support team will reply in this chat.",
  "sources": [],
  "orders": [],
  "tickets": [],
  "tools": [{ "name": "escalate_to_human", "detail": "Handed over to a person" }]
}
```

```http
GET /v1/conversations
authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.customer
```

```json
{
  "conversations": [
    {
      "id": "e5a31b22-5555-4444-8888-eeeeeeeeeeee",
      "status": "open",
      "title": "Where do you store forensic evidence?",
      "createdAt": "2026-12-15T11:30:00.000Z"
    }
  ]
}
```

A customer token from another organization receives 404 for this conversation.

## Tickets and escalations

Staff only. Both lists are limited to the caller's organization.

```http
GET /v1/tickets
authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.example
```

```json
{
  "tickets": [
    {
      "id": "f6b42c33-6666-4444-8888-ffffffffffff",
      "ticketNumber": "TCK-000001",
      "conversationId": "e5a31b22-5555-4444-8888-eeeeeeeeeeee",
      "category": "order",
      "status": "open",
      "requesterEmail": "guest-a@scope.test",
      "orderNumber": null
    }
  ]
}
```

```http
GET /v1/escalations
authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.example
```

```json
{
  "escalations": [
    {
      "id": "9eb1f732-315e-4fd1-a85f-956738167d1e",
      "conversationId": "566ee605-5079-4745-bd0d-85ba0790eb28",
      "reason": "Customer asked for a person",
      "priority": "normal",
      "summary": "Hand this chat to support",
      "status": "open",
      "createdAt": "2026-12-15T11:40:00.000Z",
      "customerName": "Guest",
      "customerEmail": "guest-b@scope.test"
    }
  ]
}
```

Reading another organization's escalation returns 404.

An admin replies, then resolves the handoff:

```http
POST /v1/escalations/9eb1f732-315e-4fd1-a85f-956738167d1e/reply
authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.example
content-type: application/json

{ "content": "A specialist will join this chat shortly." }
```

```json
{
  "seq": 4,
  "role": "human-agent",
  "content": "A specialist will join this chat shortly."
}
```

```http
POST /v1/escalations/9eb1f732-315e-4fd1-a85f-956738167d1e/resolve
authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.example
```

```json
{
  "id": "9eb1f732-315e-4fd1-a85f-956738167d1e",
  "conversationId": "566ee605-5079-4745-bd0d-85ba0790eb28",
  "status": "closed"
}
```

The conversation status returns to `open`, and the assistant takes the next customer message.

## Agent instructions

Admin only. Saving creates a new profile version. Older versions stay stored.

```http
PUT /v1/agent-profile
authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.example
content-type: application/json

{
  "instructions": "You answer only from Aegis Shield security policies. If a fact is not in the documents, say you do not know.",
  "name": "Aegis",
  "greeting": "Ask me about our security policies.",
  "tone": "direct",
  "starters": ["Where is forensic evidence stored?", "What is the critical patch window?"],
  "capabilities": {
    "search": true,
    "customer": true,
    "orders": true,
    "tickets": true,
    "handoff": true
  }
}
```

```json
{
  "id": "aa11bb22-8888-4444-8888-222222222222",
  "version": 2,
  "instructions": "You answer only from Aegis Shield security policies. If a fact is not in the documents, say you do not know.",
  "name": "Aegis",
  "greeting": "Ask me about our security policies.",
  "tone": "direct",
  "starters": ["Where is forensic evidence stored?", "What is the critical patch window?"],
  "capabilities": {
    "search": true,
    "customer": true,
    "orders": true,
    "tickets": true,
    "handoff": true
  },
  "createdAt": "2026-12-15T11:45:00.000Z"
}
```
