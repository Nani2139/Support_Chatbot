export interface AgentCapabilities {
  search: boolean;
  customer: boolean;
  orders: boolean;
  tickets: boolean;
  handoff: boolean;
}

export const DEFAULT_CAPABILITIES: AgentCapabilities = {
  search: true,
  customer: true,
  orders: true,
  tickets: true,
  handoff: true,
};

export function readCapabilities(value: unknown): AgentCapabilities {
  if (!value || typeof value !== "object") return { ...DEFAULT_CAPABILITIES };
  const record = value as Record<string, unknown>;
  return {
    search: record.search !== false,
    customer: record.customer !== false,
    orders: record.orders !== false,
    tickets: record.tickets !== false,
    handoff: record.handoff !== false,
  };
}

export function turnedOffTools(capabilities: AgentCapabilities): string[] {
  return [
    capabilities.search ? "" : "search_knowledge_base",
    capabilities.customer ? "" : "get_customer_details",
    capabilities.orders ? "" : "get_order_status",
    capabilities.tickets ? "" : "create_support_ticket",
    capabilities.handoff ? "" : "escalate_to_human",
  ].filter((name) => name !== "");
}
