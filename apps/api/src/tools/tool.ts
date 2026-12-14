import type { ToolCall, ToolDefinition } from "../llm/types.js";

export interface Tool {
  definition: ToolDefinition;
  execute(argumentsJson: string): string | Promise<string>;
}

export async function executeToolCall(call: ToolCall, tools: readonly Tool[]): Promise<string> {
  const tool = tools.find((candidate) => candidate.definition.name === call.name);
  if (!tool) {
    return JSON.stringify({ ok: false, code: "UNKNOWN_TOOL", retryable: false });
  }
  try {
    return await tool.execute(call.argumentsJson);
  } catch {
    return JSON.stringify({ ok: false, code: "TOOL_FAILED", retryable: true });
  }
}
