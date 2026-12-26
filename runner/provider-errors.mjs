import { boundHeadText, boundTailText, redactSecrets } from './redact-secrets.mjs';

export const MODEL_UNAVAILABLE_RE = /\bmodel unavailable: [\w.-]+ does not offer "[^"\r\n]+"/i;
export const REGION_BLOCKED_RE = /hosted outside (?:europe|the united states)|allow models hosted in china|\bregion[- ](?:gate(?:d)?|blocked)\b/i;

export const DEFAULT_REDACT_MAX_CHARS = 4096;
const REDACT_RAW_CAP = 32768;
const REDACT_RAW_MARGIN = 2048;
const REDACTED_MARKER = '[redacted]';

// Clip already-redacted text to maxChars without splitting a `[redacted]` marker in half.
export function clipRedacted(str, maxChars = DEFAULT_REDACT_MAX_CHARS, keep = 'head') {
  const s = String(str);
  if (!(maxChars > 0) || s.length <= maxChars) return s;
  const mLen = REDACTED_MARKER.length;
  if (keep === 'tail') {
    let cut = s.length - maxChars;
    const idx = s.indexOf(REDACTED_MARKER, Math.max(0, cut - mLen + 1));
    if (idx !== -1 && idx < cut && idx + mLen > cut) cut = idx + mLen;
    return s.slice(cut);
  }
  let end = maxChars;
  const idx = s.indexOf(REDACTED_MARKER, Math.max(0, end - mLen + 1));
  if (idx !== -1 && idx < end && idx + mLen > end) end = idx;
  return s.slice(0, end);
}

// Token-like strings out of agent stderr before it is quoted in an error (PEM, URL creds, Bearer, flags, Cookie, sk-/ghp_/github_pat_, *_TOKEN/KEY/SECRET/PASS= values, JWTs, long base64).
// Bounds huge inputs safely on a token/PEM/trigger boundary so no cut can split a secret or block the event loop.
export function redactStderr(line, { maxChars = DEFAULT_REDACT_MAX_CHARS, keep = 'head' } = {}) {
  const raw = String(line);
  const targetMax = maxChars > 0 ? maxChars : DEFAULT_REDACT_MAX_CHARS;
  const rawCap = Math.max(REDACT_RAW_CAP, targetMax + REDACT_RAW_MARGIN * 2);
  const bounded = keep === 'tail'
    ? boundTailText(raw, rawCap, { margin: REDACT_RAW_MARGIN, mask: REDACTED_MARKER })
    : boundHeadText(raw, rawCap, { margin: REDACT_RAW_MARGIN, mask: REDACTED_MARKER });
  if (bounded.early !== null) return bounded.early;
  const text = redactSecrets(bounded.text, {
    mask: REDACTED_MARKER,
    includePem: true,
    includeProse: false,
    stderrMode: true,
    includeBase64: true,
  });
  return clipRedacted(text, maxChars, keep);
}

// Redact each line before joining and clipping so a tail cut can never leave a secret fragment or partial marker.
export function formatStderrTail(lines, maxChars = 600) {
  if (!Array.isArray(lines) || !lines.length) return '';
  const joined = lines
    .slice(-20)
    .map((l) => String(l ?? '').trim())
    .filter(Boolean)
    .map((l) => redactStderr(l, { keep: 'tail', maxChars: Math.max(maxChars, DEFAULT_REDACT_MAX_CHARS) }))
    .join(' | ');
  return clipRedacted(joined, maxChars, 'tail');
}
