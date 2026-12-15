import { and, eq, sql } from "drizzle-orm";
import { customerOrder } from "../db/schema/index.js";
import { withTenant } from "../db/with-tenant.js";
import { GET_ORDER_STATUS, readOrderNumber } from "./order-status.js";
import type { Tool } from "./tool.js";

export function createCustomerOrderTool(scope: { orgId: string; customerId: string }): Tool {
  return {
    definition: {
      name: GET_ORDER_STATUS,
      description:
        "Look up the status of one order that belongs to the current customer. Call this before stating an order status. If the message has no order number, do not call this; ask for the number. Do not use the knowledge-base search for an order status.",
      strict: true,
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          order_number: {
            type: "string",
            description: "Order number supplied by the customer.",
          },
        },
        required: ["order_number"],
      },
    },
    async execute(argumentsJson: string): Promise<string> {
      const orderNumber = readOrderNumber(argumentsJson);
      if (!orderNumber) {
        return JSON.stringify({ ok: false, code: "INVALID_ARGUMENTS", retryable: true });
      }
      const rows = await withTenant(scope.orgId, (tx) =>
        tx
          .select({ orderNumber: customerOrder.orderNumber, status: customerOrder.status })
          .from(customerOrder)
          .where(
            and(
              eq(customerOrder.customerId, scope.customerId),
              sql`lower(${customerOrder.orderNumber}) = lower(${orderNumber})`,
            ),
          ),
      );
      const order = rows[0];
      if (!order) {
        return JSON.stringify({ ok: false, code: "ORDER_NOT_FOUND", retryable: false });
      }
      return JSON.stringify({
        ok: true,
        order_number: order.orderNumber,
        status: order.status,
      });
    },
  };
}
