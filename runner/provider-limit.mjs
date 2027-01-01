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

// CLI error-channel detail (errors[] / error) may carry hook, MCP, or tool text.
// Only accept Claude CLI's own API-error shape, a standalone Anthropic error JSON envelope,
// an HTTP 402 status line, or an exact standalone credit-wall phrase.
const API_ERROR_PREFIX_RE = /^API Error:\s*/i;
const ERROR_PREFIX_RE = /^Error:\s*/i;
const LEADING_HTTP_STATUS_RE = /^(?:HTTP(?:\/\d(?:\.\d)?)?\s+)?(\d{3})\b\s*/i;
const LEADING_STATUS_CODE_RE = /^(\d{3})\s+/;
const DURATION_OR_UNIT_PREFIX_RE = /^(?:ms|s|sec|secs|second|seconds|min|mins|minute|minutes|h|hr|hrs|hour|hours|bytes?|kb|mb|gb|chars?|lines?|tokens?|retries|attempts)\b/i;
const DETAIL_402_RE = /^(?:(?:http(?:\/\d(?:\.\d)?)?|status(?: code)?|error)\W{1,6})?402\b(?!\s*(?:ms|s|sec|secs|second|seconds|min|mins|minute|minutes|h|hr|hrs|hour|hours|bytes?|kb|mb|gb|chars?|lines?|tokens?|retries|attempts)\b)(?:\W{0,3}payment required)?(?:[.!?](?:\s|$)|\s*$)/i;
const CREDIT_WALL_PHRASE_RE = /^(?:(?:your\s+)?credit balance is too low(?:\s+to\s+access\s+the\s+(?:anthropic\s+)?api)?|insufficient[ _](?:account[ _])?balance|insufficient_quota|insufficient[ _]credits|(?:you(?:\s+have)?\s+)?exceeded your current quota|opencode go subscription required)(?:\s*[.!?,:;](?:\s+(?:please|add|visit|go to|upgrade|contact|check|see|this account)\b[^\r\n]*)?|\s*[·—–-]\s*(?:please|add|visit|go to|upgrade)\b[^\r\n]*|\s*)$/i;
const CREDIT_WALL_API_RE = CREDIT_WALL_PHRASE_RE;

function jsonErrorMessage(text, { requireTypeError = false } = {}) {
  const s = text.trim();
  if (!s.startsWith('{') || !s.endsWith('}')) return null;
  try {
    const parsed = JSON.parse(s);
    if (!parsed || typeof parsed !== 'object') return null;
    if (requireTypeError && parsed.type !== 'error') return null;
    const msg = parsed?.error?.message;
    return typeof msg === 'string' ? msg.trim() : null;
  } catch {
    return null;
  }
}

function isBillingDetailEntry(entry) {
  if (typeof entry !== 'string') return false;
  let s = entry.trim();
  if (!s) return false;

  if (ERROR_PREFIX_RE.test(s)) {
    s = s.replace(ERROR_PREFIX_RE, '').trim();
    if (!s) return false;
  }

  if (API_ERROR_PREFIX_RE.test(s)) {
    const rest = s.replace(API_ERROR_PREFIX_RE, '').trim();
    if (!rest) return false;
    if (DETAIL_402_RE.test(rest)) return true;
    const statusMatch = LEADING_HTTP_STATUS_RE.exec(rest);
    const body = statusMatch ? rest.slice(statusMatch[0].length).trim() : rest;
    if (statusMatch?.[1] === '402' && !DURATION_OR_UNIT_PREFIX_RE.test(body)) {
      return true;
    }
    const jsonMsg = jsonErrorMessage(body);
    if (jsonMsg !== null) return CREDIT_WALL_API_RE.test(jsonMsg);
    return CREDIT_WALL_API_RE.test(body);
  }

  const statusJsonMatch = LEADING_STATUS_CODE_RE.exec(s);
  if (statusJsonMatch) {
    const is402 = statusJsonMatch[1] === '402';
    const body = s.slice(statusJsonMatch[0].length).trim();
    const opts = { requireTypeError: !is402 };
    let jsonMsg = jsonErrorMessage(body, opts);
    if (jsonMsg === null && is402) {
      const firstLine = body.split(/\r?\n/, 1)[0].trim();
      if (firstLine !== body) jsonMsg = jsonErrorMessage(firstLine, opts);
    }
    if (jsonMsg !== null) {
      return is402 || CREDIT_WALL_API_RE.test(jsonMsg);
    }
  }

  const jsonMsg = jsonErrorMessage(s, { requireTypeError: true });
  if (jsonMsg !== null) return CREDIT_WALL_API_RE.test(jsonMsg);

  if (DETAIL_402_RE.test(s)) return true;
  return CREDIT_WALL_PHRASE_RE.test(s);
}

/**
 * Return true when CLI-provided `detail` (an `errors[]` array or a single string entry)
 * contains a real CLI API billing error or exact credit-wall phrase.
 * Strings are never split on ` | `; adapters classify raw `errors[]` and pass `detailBilling: true`.
 * Tool/hook prose merely quoting a billing phrase does not match.
 */
export function isBillingDetail(detail) {
  if (Array.isArray(detail)) return detail.some(isBillingDetailEntry);
  if (typeof detail !== 'string' || !detail) return false;
  return isBillingDetailEntry(detail);
}

/**
 * Classify a failure as a billing/credit/payment fault from its full message and optional HTTP status / subtype / detail.
 * HTTP 402 always counts. For Claude task-side `error_*` subtypes, `message` may be turn prose so only the explicit
 * CLI-provided `detail` (from `errors[]` / `error`) or pre-truncation `detailBilling` flag is checked. For non-`error_*`
 * error results with an empty result (e.g. `subtype: "success"`, `is_error: true`, empty `result`), `detail` is checked too.
 */
export function isBillingError(message, { status, subtype, detail, isError, detailBilling } = {}) {
  if (status === 402 || status === "402") return true;
  const msg = String(message ?? "");
  const sub = typeof subtype === "string" ? subtype : "";
  if (/^error_/i.test(sub)) {
    return detailBilling === true || isBillingDetail(detail);
  }
  const trimmed = msg.trim();
  const emptyResult = !trimmed || (Boolean(sub) && trimmed === sub) || trimmed === "turn failed";
  if (isError !== false && emptyResult && (detailBilling === true || detail !== undefined)) {
    if (detailBilling === true || isBillingDetail(detail)) return true;
  }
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
