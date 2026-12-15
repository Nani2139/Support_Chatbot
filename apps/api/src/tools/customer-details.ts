import { eq } from "drizzle-orm";
import { customer } from "../db/schema/index.js";
import { withTenant } from "../db/with-tenant.js";
import type { Tool } from "./tool.js";

export const GET_CUSTOMER_DETAILS = "get_customer_details";

export function createCustomerDetailsTool(scope: { orgId: string; customerId: string }): Tool {
  return {
    definition: {
      name: GET_CUSTOMER_DETAILS,
      description:
        "Read the name and email of the customer in this chat. Call this only when they ask about themselves. If they ask who someone else is, do not call this. Guests are not identified.",
      strict: true,
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          note: { type: "string", description: "Unused. Pass an empty string." },
        },
        required: ["note"],
      },
    },
    async execute(): Promise<string> {
      const rows = await withTenant(scope.orgId, (tx) =>
        tx
          .select({ name: customer.name, email: customer.email, guest: customer.guest })
          .from(customer)
          .where(eq(customer.id, scope.customerId)),
      );
      const row = rows[0];
      if (!row || row.guest) {
        return JSON.stringify({ ok: false, code: "CUSTOMER_NOT_IDENTIFIED", retryable: false });
      }
      return JSON.stringify({ ok: true, name: row.name, email: row.email });
    },
  };
}
