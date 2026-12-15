const PROVIDER_DUMP =
  /quota exceeded|rate[- ]limit|generativelanguage|googleapis\.com|RESOURCE_EXHAUSTED|"code"\s*:\s*\d+|node_modules|\bat\s+\S+\s+\(|ECONNREFUSED|api[_ ]?key|\bBearer\b|must have required property|must NOT |must be |must match /i;

/** A sentence safe to show. Raw provider JSON and stack traces are replaced. */
export function publicErrorMessage(raw: string, fallback: string): string {
  const message = raw.replace(/\s+/g, " ").trim();
  if (!message || message.length > 200 || PROVIDER_DUMP.test(message) || message.startsWith("{") || message.startsWith("[")) {
    return fallback;
  }
  return message;
}

export function messageForStatus(status: number, raw: string): string {
  if (status === 429) return "Too many requests. Wait a minute and try again.";
  if (status >= 500) return "Something went wrong. Try again.";
  if (status === 401) return publicErrorMessage(raw, "Sign in to continue.");
  if (status === 403) return publicErrorMessage(raw, "You do not have permission to do that.");
  if (status === 404) return publicErrorMessage(raw, "That could not be found.");
  if (status === 413) return "That file is over 5 MB.";
  return publicErrorMessage(raw, "That request could not be completed.");
}

export function shownError(error: unknown, fallback: string): string {
  if (error instanceof TypeError) return "Check your connection and try again.";
  if (error instanceof Error && "status" in error && typeof error.status === "number") {
    return messageForStatus(error.status, error.message);
  }
  if (error instanceof Error) return publicErrorMessage(error.message, fallback);
  return fallback;
}
