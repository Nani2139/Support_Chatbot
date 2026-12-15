import { closeDb, getDb } from "./client.js";
import { org } from "./schema/index.js";
import { seedActivity, type ActivityCustomer } from "./seed-activity.js";
import { withTenant } from "./with-tenant.js";

const CUSTOMERS: ActivityCustomer[] = [
  {
    email: "priya@novacare.test",
    name: "Priya Nair",
    orders: [
      { number: "NVC-1041", status: "delivered", daysAgo: 4 },
      { number: "NVC-1058", status: "processing", daysAgo: 1 },
    ],
    tickets: [
      {
        number: "TKT-NVC-201",
        category: "Badge / Access",
        status: "open",
        orderNumber: "NVC-1041",
      },
      {
        number: "TKT-NVC-204",
        category: "Access & RBAC",
        status: "closed",
      },
    ],
    conversationStatus: "open",
    summary: "Second staff badge from the delivered kit fails door-reader enrollment. The first badge works.",
    messages: [
      {
        role: "user",
        content:
          "Hi, I received my staff badge kit (#NVC-1041). One badge enrolled fine, but the backup badge times out at the door reader.",
      },
      {
        role: "assistant",
        content:
          "I can help with staff badge enrollment. Site policy asks for two working badges on an admin account. I will open a high-priority access ticket for the backup badge.",
      },
    ],
  },
  {
    email: "rahul@novacare.test",
    name: "Rahul Verma",
    orders: [{ number: "NVC-1062", status: "shipped", daysAgo: 2 }],
    tickets: [
      {
        number: "TKT-NVC-209",
        category: "Policy Exception",
        status: "open",
        orderNumber: "NVC-1062",
      },
    ],
    conversationStatus: "closed",
    summary: "Asked how long a staging policy exception can last.",
    messages: [
      {
        role: "user",
        content: "What is the max duration for a policy exception on a staging system?",
      },
      {
        role: "assistant",
        content:
          "A standard policy exception needs a compensating control and an owner sign-off, and it is capped at 30 to 60 calendar days depending on severity.",
      },
    ],
  },
  {
    email: "sana@novacare.test",
    name: "Sana Sheikh",
    orders: [
      { number: "NVC-1071", status: "shipped", daysAgo: 2 },
      { number: "NVC-1033", status: "cancelled", daysAgo: 6 },
    ],
    tickets: [
      {
        number: "TKT-NVC-215",
        category: "Secrets & Leak Prevention",
        status: "open",
      },
      {
        number: "TKT-NVC-218",
        category: "Incident Escalation",
        status: "open",
      },
    ],
    conversationStatus: "escalated",
    summary: "Impossible-travel alert RULE-AUTH-401: Frankfurt shortly after a login from Bengaluru.",
    messages: [
      {
        role: "user",
        content:
          "I just saw an impossible-travel alert on my admin account from Frankfurt 20 minutes after logging in from Bengaluru.",
      },
      {
        role: "assistant",
        content:
          "I'm escalating this immediately to the on-duty analyst (P1/P2 triage SLA is 15 minutes) to verify the alert and revoke active sign-in sessions.",
      },
    ],
    escalation: {
      reason: "Suspected impossible-travel login alert RULE-AUTH-401",
      summary: "Possible impossible-travel alert RULE-AUTH-401 on admin console",
      priority: "high",
    },
  },
];

try {
  const found = await findOrganization();
  const lines = await withTenant(found.id, (tx) => seedActivity(tx, found.id, CUSTOMERS, "seed:nova-care"));
  console.log(`org ${found.slug} (${found.name})`);
  console.log(
    "status map: in_transit stored as shipped; ticket resolved stored as closed; conversation active stored as open; conversation resolved stored as closed; waiting_human stored as conversation escalated plus an open high-priority escalation",
  );
  for (const line of lines) console.log(line);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await closeDb();
}

async function findOrganization(): Promise<{ id: string; slug: string; name: string }> {
  const rows = await getDb().select({ id: org.id, slug: org.slug, name: org.name }).from(org);
  const found = rows.find((row) => row.slug === "nova-care");
  if (found) return found;
  const listed = rows.map((row) => `${row.slug} (${row.name})`).join(", ") || "none";
  throw new Error(`Organization not found: nova-care. Existing organizations: ${listed}.`);
}
