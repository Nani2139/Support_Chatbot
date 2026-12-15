import { randomUUID } from "node:crypto";

export interface ChatTurn {
  answer: string;
  sources: Array<{ label?: string; documentName?: string; document_name?: string; content: string; pageNumber?: number | null }>;
  toolsCalled: string[];
  toolEnds: Array<{ name: string; ok: boolean; result: unknown }>;
  error?: string;
}

export interface ApiClient {
  baseUrl: string;
  openGuestSession(widgetKey: string): Promise<string>;
  loginCustomer(orgSlug: string, email: string, password: string): Promise<string>;
  createConversation(token: string): Promise<string>;
  sendMessage(token: string, conversationId: string, content: string): Promise<ChatTurn>;
}

const WIDGET_KEYS: Record<string, string> = {
  agentik: "wk_demo_agentik_seed_key",
  "nova-care": "wk_demo_nova_care_seed_key",
};

export function widgetKeyFor(org: string): string {
  const key = WIDGET_KEYS[org];
  if (!key) throw new Error(`No widget key for org ${org}`);
  return key;
}

export function createApiClient(baseUrl: string): ApiClient {
  const root = baseUrl.replace(/\/$/, "");

  return {
    baseUrl: root,

    async openGuestSession(widgetKey: string): Promise<string> {
      const body = await jsonPost(root, "/v1/chat/session", { widgetKey });
      const token = readString(body, "token");
      if (!token) throw new Error("guest session missing token");
      return token;
    },

    async loginCustomer(orgSlug: string, email: string, password: string): Promise<string> {
      const body = await jsonPost(root, "/v1/auth/customer-login", { orgSlug, email, password });
      const token = readString(body, "token");
      if (!token) throw new Error(`customer login failed for ${email}`);
      return token;
    },

    async createConversation(token: string): Promise<string> {
      const body = await jsonPost(root, "/v1/conversations", {}, token);
      const id = readString(body, "id");
      if (!id) throw new Error("conversation create missing id");
      return id;
    },

    async sendMessage(token: string, conversationId: string, content: string): Promise<ChatTurn> {
      const response = await fetch(`${root}/v1/conversations/${conversationId}/messages`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          accept: "text/event-stream",
        },
        body: JSON.stringify({ clientMessageId: randomUUID(), content }),
      });
      if (!response.ok) {
        const text = await response.text();
        throw new Error(`message HTTP ${response.status}: ${text.slice(0, 300)}`);
      }
      if (!response.body) throw new Error("message response missing body");
      return readSse(response.body);
    },
  };
}

async function jsonPost(root: string, path: string, payload: Record<string, unknown>, token?: string): Promise<unknown> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  const response = await fetch(`${root}${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });
  const text = await response.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = { raw: text };
  }
  if (!response.ok) {
    throw new Error(`${path} HTTP ${response.status}: ${text.slice(0, 300)}`);
  }
  return body;
}

async function readSse(stream: ReadableStream<Uint8Array>): Promise<ChatTurn> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let eventName = "message";
  let dataLines: string[] = [];
  const tokens: string[] = [];
  const toolsCalled: string[] = [];
  const toolEnds: Array<{ name: string; ok: boolean; result: unknown }> = [];
  let answer = "";
  let sources: ChatTurn["sources"] = [];
  let error: string | undefined;

  const flush = () => {
    if (dataLines.length === 0) {
      eventName = "message";
      return;
    }
    const raw = dataLines.join("\n");
    dataLines = [];
    const name = eventName;
    eventName = "message";
    let data: unknown = raw;
    try {
      data = JSON.parse(raw);
    } catch {
      // keep raw string
    }
    if (name === "token" && data && typeof data === "object" && "text" in data) {
      tokens.push(String((data as { text: unknown }).text ?? ""));
    } else if (name === "tool_start" && data && typeof data === "object" && "name" in data) {
      const tool = String((data as { name: unknown }).name ?? "");
      if (tool) toolsCalled.push(tool);
    } else if (name === "tool_end" && data && typeof data === "object") {
      const row = data as { name?: unknown; ok?: unknown; result?: unknown };
      const tool = String(row.name ?? "");
      if (tool && !toolsCalled.includes(tool)) toolsCalled.push(tool);
      toolEnds.push({ name: tool, ok: row.ok !== false, result: row.result });
      if (tool === "search_knowledge_base") {
        const fromTool = sourcesFromSearchResult(row.result);
        if (fromTool.length > 0) sources = fromTool;
      }
    } else if (name === "citations" && data && typeof data === "object" && "sources" in data) {
      const listed = (data as { sources: unknown }).sources;
      if (Array.isArray(listed) && listed.length > 0) sources = listed as ChatTurn["sources"];
    } else if (name === "done" && data && typeof data === "object") {
      const row = data as { answer?: unknown; sources?: unknown };
      if (typeof row.answer === "string") answer = row.answer;
      if (Array.isArray(row.sources) && row.sources.length > 0) sources = row.sources as ChatTurn["sources"];
    } else if (name === "error" && data && typeof data === "object" && "message" in data) {
      error = String((data as { message: unknown }).message ?? "error");
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    while (true) {
      const nl = buffer.indexOf("\n");
      if (nl < 0) break;
      let line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (line === "") {
        flush();
        continue;
      }
      if (line.startsWith("event:")) {
        eventName = line.slice("event:".length).trim();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice("data:".length).trimStart());
      }
    }
  }
  flush();

  if (!answer && tokens.length > 0) answer = tokens.join("");
  return { answer, sources, toolsCalled, toolEnds, error };
}

function sourcesFromSearchResult(result: unknown): ChatTurn["sources"] {
  if (!result || typeof result !== "object") return [];
  const row = result as { found?: unknown; sources?: unknown };
  if (row.found === false) return [];
  if (!Array.isArray(row.sources)) return [];
  return row.sources.filter((item): item is Record<string, unknown> => !!item && typeof item === "object").map((item) => ({
    label: typeof item.label === "string" ? item.label : undefined,
    documentName: typeof item.document_name === "string" ? item.document_name : typeof item.documentName === "string" ? item.documentName : undefined,
    content: typeof item.content === "string" ? item.content : "",
    pageNumber: typeof item.page_number === "number" ? item.page_number : typeof item.pageNumber === "number" ? item.pageNumber : null,
  }));
}

function readString(body: unknown, key: string): string | null {
  if (!body || typeof body !== "object") return null;
  const value = (body as Record<string, unknown>)[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}
