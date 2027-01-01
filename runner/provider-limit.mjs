// Only for provider error channels. Prefer proof of a spent window over the
// transport status. A retry-after duration alone is ordinary throttling.
const RATE = /\b429\b|\btoo many requests\b|\brate[ _-]?limit(?:ed|ing|s)?\b|\brate_limit_exceeded\b/i;
const WINDOW = /\bresets?\s+(?:in|after|at|on|\d)|\b(?:daily|weekly|monthly|5[- ]?hour)\b|\bupgrade (?:to|your)\b/i;
const EXHAUSTED = /\b(?:RESOURCE_EXHAUSTED|TerminalQuotaError|insufficient_quota)\b|\bquota (?:reached|exhausted|exceeded)|\bexhausted your capacity|\bresource has been exhausted/i;
const PLAN = /\b(?:plan|subscription|usage)[ _-]limit[ _-](?:reached|exceeded)|\b(?:hit|reached|exceeded) your (?:current )?(?:plan limit|quota|usage limit)/i;
export const PAYMENT_REQUIRED = /(?:^\s*|\b(?:http(?:\/\d(?:\.\d)?)?|status(?: code)?|error)\W{1,6}|\bafter:\s*)402\b(?!\s*(?:ms|s|sec|secs|second|seconds|min|mins|minute|minutes|h|hr|hrs|hour|hours|bytes?|kb|mb|gb|chars?|lines?|tokens?|retries|attempts)\b)|\b402\W{0,3}payment required/i;
// DeepSeek: "Internal error: Insufficient Balance" (an `error` event, the agent stays parked); OpenAI/Anthropic/OpenRouter wordings alike.
// A bare "payment required" is any HTTP-402 discussion; only the status line form ("402 Payment Required") counts.
// opencode-go G1 r2: the Go 403 "OpenCode Go subscription required." is an entitlement error (no timed cap fits), so it reads as a balance fault.
export const BALANCE_ERROR_RE = /insufficient[ _](account[ _])?balance|insufficient_quota|\binsufficient[ _]credits\b|credit balance is too low|exceeded your current quota|\b402\W{0,3}payment required|\bopencode go subscription required\b/i;

/**
 * Classify a failure as a billing/credit/payment fault from its full message and optional HTTP status / subtype / detail.
 * HTTP 402 always counts; for Claude task-side `error_*` subtypes, `message` may be turn prose so only the explicit
 * CLI-provided `detail` (from `errors[]` / `error`) is checked.
 */
export function isBillingError(message, { status, subtype, detail } = {}) {
  if (status === 402 || status === "402") return true;
  if (typeof subtype === "string" && /^error_/i.test(subtype)) {
    const cliDetail = typeof detail === "string" ? detail : "";
    return cliDetail ? BALANCE_ERROR_RE.test(cliDetail) || PAYMENT_REQUIRED.test(cliDetail) : false;
  }
  const msg = String(message ?? "");
  return BALANCE_ERROR_RE.test(msg) || PAYMENT_REQUIRED.test(msg);
}

export function providerLimitKind(message) {
  const msg = String(message ?? '');
  const rate = RATE.test(msg);
  if (PAYMENT_REQUIRED.test(msg) || EXHAUSTED.test(msg) || PLAN.test(msg) ||
      ((rate || /\b(?:plan|usage|subscription) limit\b/i.test(msg)) && WINDOW.test(msg))) {
    return 'confirmed-quota-exhausted';
  }
  return rate ? 'transient-rate-limit' : null;
}
