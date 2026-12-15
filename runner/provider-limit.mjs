// Only for provider error channels. Prefer proof of a spent window over the
// transport status. A retry-after duration alone is ordinary throttling.
const RATE = /\b429\b|\btoo many requests\b|\brate[ _-]?limit(?:ed|ing|s)?\b|\brate_limit_exceeded\b/i;
const WINDOW = /\bresets?\s+(?:in|after|at|on|\d)|\b(?:daily|weekly|monthly|5[- ]?hour)\b|\bupgrade (?:to|your)\b/i;
const EXHAUSTED = /\b(?:RESOURCE_EXHAUSTED|TerminalQuotaError|insufficient_quota)\b|\bquota (?:reached|exhausted|exceeded)|\bexhausted your capacity|\bresource has been exhausted/i;
const PLAN = /\b(?:plan|subscription|usage)[ _-]limit[ _-](?:reached|exceeded)|\b(?:hit|reached|exceeded) your (?:current )?(?:plan limit|quota|usage limit)/i;
export const PAYMENT_REQUIRED = /(?:^\s*|\b(?:http(?:\/\d(?:\.\d)?)?|status(?: code)?|error|after)\W{1,6})402\b|\b402\W{0,3}payment required/i;

export function providerLimitKind(message) {
  const msg = String(message ?? '');
  const rate = RATE.test(msg);
  if (PAYMENT_REQUIRED.test(msg) || EXHAUSTED.test(msg) || PLAN.test(msg) ||
      ((rate || /\b(?:plan|usage|subscription) limit\b/i.test(msg)) && WINDOW.test(msg))) {
    return 'confirmed-quota-exhausted';
  }
  return rate ? 'transient-rate-limit' : null;
}
