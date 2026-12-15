import { desc, eq } from "drizzle-orm";
import { readCapabilities } from "./agent/capabilities.js";
import { customerSystemPrompt, LATEST_QUESTION_FOCUS } from "./agent/prompt.js";
import { runCustomerTurn } from "./agent/customer-turn.js";
import { shapeCustomerAnswer } from "./chat/send-message.js";
import { loadLlmConfig } from "./config/llm-config.js";
import { closeDb, getDb } from "./db/client.js";
import { agentProfile, conversation, customer, org } from "./db/schema/index.js";
import { withTenant } from "./db/with-tenant.js";
import { GeminiChatClient } from "./llm/gemini-chat-client.js";
import { GeminiEmbeddingClient } from "./llm/gemini-embedding-client.js";
import { GroqChatClient } from "./llm/groq-chat-client.js";
import type { ChatMessage } from "./llm/types.js";
import { searchKnowledge } from "./retrieval/vector-search.js";
import { createCustomerDetailsTool } from "./tools/customer-details.js";
import { createCustomerOrderTool } from "./tools/customer-order-status.js";
import { createEscalationTool } from "./tools/escalate.js";
import { createKnowledgeSearchTool } from "./tools/knowledge-search.js";
import { createSupportTicketTool } from "./tools/support-ticket.js";

const QUESTION = "Is there a discount if I don't have insurance?";
const EARLIER = "Do you offer installment plans?";

const llm = loadLlmConfig();
const embeddings = new GeminiEmbeddingClient({
  apiKey: llm.geminiApiKey,
  model: llm.embeddingModel,
  dimensions: llm.embeddingDimensions,
});
const primary = new GroqChatClient({ apiKey: llm.groqApiKey, model: llm.groqModel });
const fallback = new GeminiChatClient({ apiKey: llm.geminiApiKey, model: llm.fallbackModel });

const found = (await getDb().select({ id: org.id, name: org.name }).from(org).where(eq(org.slug, "nova-care")))[0];
if (!found) throw new Error("Organization not found: nova-care");

const profile = await withTenant(found.id, (tx) =>
  tx.select({ instructions: agentProfile.instructions, capabilities: agentProfile.capabilities })
    .from(agentProfile)
    .orderBy(desc(agentProfile.version))
    .limit(1),
);
const person = await withTenant(found.id, (tx) =>
  tx.select({ id: customer.id }).from(customer).where(eq(customer.email, "priya@novacare.test")).limit(1),
);
const customerId = person[0]?.id;
if (!customerId) throw new Error("Customer not found: priya@novacare.test");
const thread = await withTenant(found.id, (tx) =>
  tx.insert(conversation).values({ orgId: found.id, customerId, status: "open" }).returning({ id: conversation.id }),
);
const conversationId = thread[0]?.id;
if (!conversationId) throw new Error("conversation was not created");

try {
  const search = await searchKnowledge(found.id, QUESTION, embeddings);
  console.log("--- retrieved chunks ---");
  for (const source of search.sources) {
    console.log(`${source.label} ${source.documentName} page ${source.pageNumber ?? "none"} similarity ${source.similarity.toFixed(3)}`);
    console.log(source.content.slice(0, 500));
    console.log("");
  }

  const capabilities = readCapabilities(profile[0]?.capabilities);
  const system = customerSystemPrompt(profile[0]?.instructions ?? `You are the ${found.name} support agent.`, capabilities);
  const tools = [
    createKnowledgeSearchTool({ orgId: found.id, embeddings }),
    createCustomerDetailsTool({ orgId: found.id, customerId }),
    createCustomerOrderTool({ orgId: found.id, customerId }),
    createSupportTicketTool({ orgId: found.id, customerId, conversationId }),
    createEscalationTool({ orgId: found.id, conversationId }),
  ];

  const alone = await ask([{ role: "system", content: system }, { role: "user", content: QUESTION }], tools);
  console.log("--- raw model output (question alone) ---");
  console.log(alone.raw);
  console.log("--- customer answer (question alone) ---");
  console.log(alone.answer);
  checkDiscount("question alone", alone.answer, alone.sources);

  const earlier = await ask([{ role: "system", content: system }, { role: "user", content: EARLIER }], tools);
  const followup = await ask([
    { role: "system", content: system },
    { role: "user", content: EARLIER },
    { role: "assistant", content: earlier.answer, toolCalls: [] },
    { role: "system", content: LATEST_QUESTION_FOCUS },
    { role: "user", content: QUESTION },
  ], tools);
  console.log("--- raw model output (after an installment question) ---");
  console.log(followup.raw);
  console.log("--- customer answer (after an installment question) ---");
  console.log(followup.answer);
  checkDiscount("after an installment question", followup.answer, followup.sources);
  console.log("eval:answer passed");
} finally {
  await withTenant(found.id, (tx) => tx.delete(conversation).where(eq(conversation.id, conversationId)));
  await closeDb();
}

async function ask(
  messages: ChatMessage[],
  tools: Parameters<typeof runCustomerTurn>[0]["tools"],
): Promise<{ raw: string; answer: string; sources: { label: string; documentName: string; pageNumber: number | null }[] }> {
  const turn = await runCustomerTurn({ primary, fallback, tools, messages });
  console.log("--- tool retrieval ---");
  for (const item of turn.transcriptBeforeAnswer) {
    if (item.role === "assistant") {
      for (const call of item.toolCalls) console.log(`${call.name} ${call.argumentsJson}`);
    }
    if (item.role !== "tool") continue;
    const parsed: unknown = JSON.parse(item.content);
    if (!parsed || typeof parsed !== "object" || !("sources" in parsed) || !Array.isArray(parsed.sources)) continue;
    for (const source of parsed.sources) {
      if (!source || typeof source !== "object") continue;
      const row = source as { label?: unknown; document_name?: unknown; page_number?: unknown; content?: unknown };
      const content = typeof row.content === "string" ? row.content : "";
      console.log(`${String(row.label)} ${String(row.document_name)} page ${String(row.page_number)} contains 30%: ${content.includes("30%")}`);
      const at = content.toLowerCase().indexOf("prompt-pay");
      console.log(at >= 0 ? content.slice(Math.max(0, at - 80), at + 120) : content.slice(0, 240));
    }
  }
  const shaped = shapeCustomerAnswer(turn.answer, turn.transcriptBeforeAnswer);
  return { raw: turn.answer, answer: shaped.answer, sources: shaped.sources };
}

function checkDiscount(
  label: string,
  answer: string,
  sources: { label: string; documentName: string; pageNumber: number | null }[],
): void {
  const opening = answer.slice(0, 180);
  if (/installment|zero-interest|\bemi\b/i.test(opening)) {
    throw new Error(`${label} opens with another passage:\n${answer}`);
  }
  if (!/30%/.test(answer) || !/prompt-pay/i.test(answer)) {
    throw new Error(`${label} missed the direct discount:\n${answer}`);
  }
  if (sources.length === 0) throw new Error(`${label} has no citation`);
  for (const source of sources) {
    if (!source.documentName) throw new Error(`${label} citation is missing a document name`);
    if (source.pageNumber === null) throw new Error(`${label} citation is missing a page`);
    console.log(`citation ${source.label} · ${source.documentName} · Page ${source.pageNumber}`);
  }
}
