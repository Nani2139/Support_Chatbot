import { and, eq } from "drizzle-orm";
import { closeDb, getDb } from "./client.js";
import { customer, org } from "./schema/index.js";
import { seedActivity, type ActivityCustomer } from "./seed-activity.js";
import { withTenant } from "./with-tenant.js";

const AEGIS_SLUGS = ["aegisshield", "aegis-shield", "aegisshield-security"];
const AEGIS_NAME = "aegisshield security";
const ANCHOR_EMAIL = "arjun@agentik.com";

const CUSTOMERS: ActivityCustomer[] = [
  {
    email: "arjun@agentik.com",
    name: "Arjun Rao",
    orders: [
      { number: "AEG-1041", status: "delivered", daysAgo: 4 },
      { number: "AEG-1058", status: "processing", daysAgo: 1 },
    ],
    tickets: [
      {
        number: "TKT-AEG-201",
        category: "MFA / Hardware Key",
        status: "open",
        orderNumber: "AEG-1041",
      },
      {
        number: "TKT-AEG-204",
        category: "Access & RBAC",
        status: "closed",
      },
    ],
    conversationStatus: "open",
    summary: "YubiKey 5C backup key times out during WebAuthn registration. The other key enrolled.",
    messages: [
      {
        role: "user",
        content:
          "Hi, I received my YubiKey 5C pack (#AEG-1041), one key enrolled fine but the backup key gives a WebAuthn timeout.",
      },
      {
        role: "assistant",
        content:
          "I can help with FIDO2 hardware key enrollment. Per our Zero Trust policy, admins need at least two FIDO2 keys registered. Let me open a high-priority ticket for Identity Ops.",
      },
    ],
  },
  {
    email: "neha@agentik.com",
    name: "Neha Sharma",
    orders: [{ number: "AEG-1062", status: "shipped", daysAgo: 2 }],
    tickets: [
      {
        number: "TKT-AEG-209",
        category: "Vulnerability & Patch SLA",
        status: "open",
        orderNumber: "AEG-1062",
      },
    ],
    conversationStatus: "closed",
    summary: "Asked how long a Risk Exception Waiver can last for a staging vulnerability.",
    messages: [
      {
        role: "user",
        content: "What is the max duration for a Risk Exception Waiver on a staging vulnerability?",
      },
      {
        role: "assistant",
        content:
          "Standard Risk Exception Waivers require compensating controls and CISO sign-off, capped at 30 to 60 calendar days depending on severity.",
      },
    ],
  },
  {
    email: "kiran@agentik.com",
    name: "Kiran Das",
    orders: [
      { number: "AEG-1071", status: "shipped", daysAgo: 2 },
      { number: "AEG-1033", status: "cancelled", daysAgo: 6 },
    ],
    tickets: [
      {
        number: "TKT-AEG-215",
        category: "Secrets & Leak Prevention",
        status: "open",
      },
      {
        number: "TKT-AEG-218",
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
          "I'm escalating this immediately to our on-duty SOC analyst (P1/P2 triage SLA is 15 minutes) to verify and revoke active IdP sessions.",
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
  const lines = await withTenant(found.id, (tx) => seedActivity(tx, found.id, CUSTOMERS, "seed:aegis"));
  console.log(`org ${found.slug} (${found.name})`);
  if (!found.named) {
    console.log(
      `note: no organization row is named AegisShield Security; seeded ${found.slug}, which owns ${ANCHOR_EMAIL}`,
    );
  }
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

async function findOrganization(): Promise<{ id: string; slug: string; name: string; named: boolean }> {
  const rows = await getDb().select({ id: org.id, slug: org.slug, name: org.name }).from(org);
  const named = rows.filter(
    (row) => AEGIS_SLUGS.includes(row.slug) || row.name.trim().toLowerCase() === AEGIS_NAME,
  );
  if (named.length > 1) {
    throw new Error(
      `Organization not unique: AegisShield Security matches ${named.map((row) => row.slug).join(", ")}`,
    );
  }
  if (named[0]) return { ...named[0], named: true };

  for (const row of rows) {
    const ownsAnchor = await withTenant(row.id, async (tx) => {
      const match = await tx
        .select({ id: customer.id })
        .from(customer)
        .where(and(eq(customer.orgId, row.id), eq(customer.email, ANCHOR_EMAIL), eq(customer.guest, false)))
        .limit(1);
      return Boolean(match[0]);
    });
    if (ownsAnchor) return { ...row, named: false };
  }

  const listed = rows.map((row) => `${row.slug} (${row.name})`).join(", ") || "none";
  throw new Error(
    `Organization not found: AegisShield Security. Looked up slugs ${AEGIS_SLUGS.join(", ")} and name "AegisShield Security". No organization owns ${ANCHOR_EMAIL}. Existing organizations: ${listed}.`,
  );
}
