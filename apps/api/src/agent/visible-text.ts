const TOOL_NAME = [
  "getOrderStatus",
  "searchKnowledgeBase",
  "getCustomerDetails",
  "createSupportTicket",
  "escalateToHuman",
  "get_order_status",
  "search_knowledge_base",
  "get_customer_details",
  "create_support_ticket",
  "escalate_to_human",
].join("|");

const TOOL_CALL = new RegExp(
  String.raw`\b(?:${TOOL_NAME})\s*(?::\s*|\()\s*\{(?:[^{}]|\{[^{}]*\})*\}\s*\)?`,
  "g",
);

const OPEN_CALL = new RegExp(
  String.raw`\b(?:${TOOL_NAME})\s*(?::\s*|\()\s*\{`,
);

/** Removes tool-call text the model sometimes writes into the customer reply. */
export function stripToolSyntax(text: string): string {
  return text
    .replace(TOOL_CALL, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Holds back a tool-call fragment until it is complete, then drops it. */
export class ToolSyntaxFilter {
  private pending = "";

  push(text: string): string {
    this.pending += text;
    this.pending = this.pending.replace(TOOL_CALL, "");
    const hold = holdFrom(this.pending);
    if (hold < 0) {
      const ready = this.pending;
      this.pending = "";
      return ready;
    }
    const ready = this.pending.slice(0, hold);
    this.pending = this.pending.slice(hold);
    return ready;
  }

  flush(): string {
    const rest = stripToolSyntax(this.pending);
    this.pending = "";
    return rest;
  }
}

function holdFrom(text: string): number {
  const open = OPEN_CALL.exec(text);
  OPEN_CALL.lastIndex = 0;
  if (open && open.index >= 0 && !closedObject(text.slice(open.index))) return open.index;
  const tail = /[A-Za-z_]{3,}$/.exec(text);
  if (!tail || tail.index === undefined) return -1;
  const names = TOOL_NAME.split("|");
  const word = tail[0];
  if (names.some((name) => name.startsWith(word))) return tail.index;
  return -1;
}

function closedObject(text: string): boolean {
  const start = text.indexOf("{");
  if (start < 0) return false;
  let depth = 0;
  for (let index = start; index < text.length; index += 1) {
    if (text[index] === "{") depth += 1;
    else if (text[index] === "}") depth -= 1;
    if (depth === 0) return true;
  }
  return false;
}
