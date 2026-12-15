const PROVIDER_DUMP =
  /quota exceeded|rate[- ]limit|generativelanguage|googleapis\.com|RESOURCE_EXHAUSTED|"code"\s*:\s*\d+|node_modules|\bat\s+\S+\s+\(|ECONNREFUSED|api[_ ]?key|\bBearer\b|must have required property|must NOT |must be |must match /i;

/** A sentence safe to show in the product. Provider bodies and stack traces stay in the logs. */
export function publicErrorMessage(raw: string, fallback: string): string {
  const message = raw.replace(/\s+/g, " ").trim();
  if (!message || message.length > 200 || PROVIDER_DUMP.test(message) || message.startsWith("{") || message.startsWith("[")) {
    return fallback;
  }
  return message;
}
