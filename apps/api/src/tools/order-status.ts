import type { Tool } from "./tool.js";

export interface OrderRecord {
  orderNumber: string;
  status: string;
  trackingCode: string;
}

export interface OrderStatusLookup {
  findByOrderNumber(orderNumber: string): OrderRecord | null;
}

export const GET_ORDER_STATUS = "get_order_status";

export function createGetOrderStatusTool(lookup: OrderStatusLookup): Tool {
  return {
    definition: {
      name: GET_ORDER_STATUS,
      description:
        "Look up status and tracking for one order belonging to the current customer. Call this before stating an order status. Do not use the knowledge-base search for an order status.",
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
    execute(argumentsJson: string): string {
      const orderNumber = readOrderNumber(argumentsJson);
      if (!orderNumber) {
        return JSON.stringify({ ok: false, code: "INVALID_ARGUMENTS", retryable: true });
      }
      const order = lookup.findByOrderNumber(orderNumber);
      if (!order) {
        return JSON.stringify({ ok: false, code: "ORDER_NOT_FOUND", retryable: false });
      }
      return JSON.stringify({
        ok: true,
        order_number: order.orderNumber,
        status: order.status,
        tracking_code: order.trackingCode,
      });
    },
  };
}

export function readOrderNumber(argumentsJson: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(argumentsJson);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || !("order_number" in parsed)) {
    return null;
  }
  const orderNumber = parsed.order_number;
  return typeof orderNumber === "string" && orderNumber.length > 0 ? orderNumber : null;
}
