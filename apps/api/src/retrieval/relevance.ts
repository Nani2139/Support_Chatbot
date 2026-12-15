/**
 * Relevance gating and abstain helpers for hybrid search.
 * Soft top-vector pass requires query/content overlap so abstain cases stay closed.
 */

export const SIMILARITY_GATE = 0.63;
export const DUAL_GATE = 0.55;
/** Top vector hits just under the sole gate may pass when content overlaps the query. */
export const VECTOR_TOP_GATE = 0.58;
export const VECTOR_TOP_RANK = 3;

export interface RelevanceOptions {
  content?: string;
  query?: string;
}

export function passesRelevance(
  similarity: number,
  textRank: number | null,
  vectorRank: number | null,
  options: RelevanceOptions = {},
): boolean {
  if (vectorRank === null) return false;
  if (similarity >= SIMILARITY_GATE) return true;
  if (textRank !== null && similarity >= DUAL_GATE) return true;
  if (
    vectorRank <= VECTOR_TOP_RANK
    && similarity >= VECTOR_TOP_GATE
    && options.query
    && options.content
    && contentSupportsQuery(options.content, options.query)
  ) {
    return true;
  }
  return false;
}

/** Conservative overlap: shared content terms, or synonym families (SMS/OTP/MFA, FIDO). */
export function contentSupportsQuery(content: string, query: string): boolean {
  const lower = content.toLowerCase();
  const terms = queryTerms(query);
  if (terms.some((term) => lower.includes(term))) return true;
  if (smsFamily(query) && /\b(sms[\s_-]?otps?|sim-swapping|text[- ]?message|one[- ]?time(?:\s+code)?)\b/i.test(content)) return true;
  if (fidoFamily(query) && /\b(fido2?|hardware[- ]?key|yubikey|passkey)\b/i.test(content)) return true;
  return false;
}

export function queryTerms(query: string): string[] {
  return query.toLowerCase().split(/[^a-z0-9]+/).filter((term) => term.length > 3);
}

export function expandKeywordQuery(query: string): string {
  const extras: string[] = [];
  // Avoid bare "MFA" — it matches title pages and pulls the wrong chunk through the dual gate.
  // Corpus wording is "SMS OTPs" (spaced), not always SMS_OTP.
  if (smsFamily(query)) extras.push("SMS OTPs", "SMS OTP", "SIM-swapping");
  if (fidoFamily(query)) extras.push("FIDO2", "YubiKey");
  if (extras.length === 0) return query;
  return `${query} ${extras.join(" ")}`;
}

/**
 * If the question names rare entities / a price ask and sources do not ground them,
 * treat retrieval as not found (prevents topical near-misses).
 */
export function shouldForceNotFound(query: string, sources: readonly { content: string }[]): boolean {
  if (sources.length === 0) return false;
  const blob = sources.map((source) => source.content).join("\n").toLowerCase();
  const rare = rareEntities(query);
  if (rare.length > 0 && !rare.some((entity) => blob.includes(entity.toLowerCase()))) {
    return true;
  }
  if (isPriceQuestion(query)) {
    const keyed = query.match(/\b(mri|yubikey|ct(?:\s*scan)?|ultrasound)\b/i)?.[0]?.toLowerCase();
    if (keyed) {
      const productKey = keyed.startsWith("ct") ? "ct" : keyed;
      // Require a price/currency within a short window of the product mention — not just
      // "MRI" somewhere and "fee" elsewhere in a long billing chunk.
      const priced = sources.some((source) => pricedProductMention(source.content, productKey));
      if (!priced) return true;
    } else {
      const products = priceProductTerms(query);
      const hasProduct = products.length === 0 || products.some((term) => blob.includes(term));
      const hasMoney = /(?:inr|usd|rs\.?|\$)\s*\d|\d[\d,]*\s*(?:inr|usd|rs\b)|(?:price|cost|fee)\s*(?:is|:|of)/i.test(blob);
      if (!hasProduct || !hasMoney) return true;
    }
  }
  return false;
}

export function rareEntities(query: string): string[] {
  const found = new Set<string>();
  for (const match of query.matchAll(/\b[a-z0-9]+(?:-[a-z0-9]+){2,}\b/gi)) {
    if (match[0]) found.add(match[0]);
  }
  // Tele-MANAS / ESI-2 style: hyphenated with an uppercase segment (not one-time / text-message).
  for (const match of query.matchAll(/\b[A-Za-z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)+\b/g)) {
    const token = match[0];
    if (!token) continue;
    const parts = token.split("-");
    if (parts.some((part) => /^[A-Z]{2,}\d*$/.test(part) || /^[A-Z0-9]{3,}$/.test(part))) {
      found.add(token);
    }
  }
  for (const match of query.matchAll(/\b[A-Z]{3,}(?:_[A-Z0-9]+)+\b/g)) {
    if (match[0]) found.add(match[0]);
  }
  return [...found];
}

export function isPriceQuestion(query: string): boolean {
  return /\b(how much|cost|price|pricing|fee for)\b/i.test(query);
}

function priceProductTerms(query: string): string[] {
  const stop = new Set([
    "how", "much", "does", "the", "cost", "price", "pricing", "at", "for", "an", "a", "of", "in", "our", "store",
  ]);
  return query
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((term) => term.length > 2 && !stop.has(term));
}

function pricedProductMention(content: string, productKey: string): boolean {
  const lower = content.toLowerCase();
  const money = /(?:inr|usd|rs\.?|\$)\s*\d|\d[\d,]*\s*(?:inr|usd|rs\b)|(?:price|cost)\s*(?:is|:|of)?\s*\d/i;
  let from = 0;
  while (from < lower.length) {
    const at = lower.indexOf(productKey, from);
    if (at < 0) break;
    const window = lower.slice(Math.max(0, at - 60), at + productKey.length + 60);
    if (money.test(window)) return true;
    from = at + productKey.length;
  }
  return false;
}

function smsFamily(query: string): boolean {
  return /\b(text[- ]?message|sms|one[- ]?time(?:\s+code)?|otp)\b/i.test(query);
}

function fidoFamily(query: string): boolean {
  return /\b(fido|hardware[- ]?key|yubikey|passkey)\b/i.test(query);
}

/**
 * When the question is about SMS OTP / FIDO, keep only chunks that mention those
 * controls if any gated hit does — stops title-page MFA chunks winning the dual gate.
 */
export function focusHitsForQuery<T extends { content: string }>(query: string, hits: readonly T[]): T[] {
  if (hits.length === 0) return [];
  if (smsFamily(query)) {
    const focused = hits.filter((hit) => /\b(sms[\s_-]?otps?|sim-swapping|text[- ]?message|one[- ]?time)\b/i.test(hit.content));
    if (focused.length > 0) return focused;
  }
  if (fidoFamily(query)) {
    const focused = hits.filter((hit) => /\b(fido2?|yubikey|hardware[- ]?key|passkey)\b/i.test(hit.content));
    if (focused.length > 0) return focused;
  }
  return [...hits];
}

/** Prefer chunks that hold rare query tokens (ids, hyphenated names) when ranking excerpts. */
export function rareTokenOverlap(content: string, query: string): number {
  const rare = rareEntities(query);
  if (rare.length === 0) {
    // Fall back: longer uncommon query terms
    const terms = queryTerms(query).filter((term) => term.length >= 6);
    const lower = content.toLowerCase();
    return terms.filter((term) => lower.includes(term)).length;
  }
  const lower = content.toLowerCase();
  return rare.filter((entity) => lower.includes(entity.toLowerCase())).length;
}
