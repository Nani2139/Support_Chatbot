import { agentProfile, document, documentChunk, documentFile, knowledgeBase } from "./knowledge.js";
import { customer, customerOrder } from "./commerce.js";
import {
  conversation,
  escalation,
  llmUsage,
  message,
  orgCounter,
  supportTicket,
} from "./conversation.js";
import { org, orgUser } from "./identity.js";

export { EMBEDDING_DIMENSIONS } from "./knowledge.js";
export { TENANT_TABLES } from "./tenant.js";
export { org, orgUser } from "./identity.js";
export {
  agentProfile,
  document,
  documentChunk,
  documentFile,
  knowledgeBase,
} from "./knowledge.js";
export { customer, customerOrder } from "./commerce.js";
export {
  conversation,
  escalation,
  llmUsage,
  message,
  orgCounter,
  supportTicket,
} from "./conversation.js";
export type { StoredActivity, StoredCitation } from "./conversation.js";

export const schema = {
  org,
  orgUser,
  knowledgeBase,
  document,
  documentFile,
  documentChunk,
  agentProfile,
  customer,
  customerOrder,
  conversation,
  message,
  supportTicket,
  escalation,
  orgCounter,
  llmUsage,
};
