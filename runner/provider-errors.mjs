export const MODEL_UNAVAILABLE_RE = /\bmodel unavailable: [\w.-]+ does not offer "[^"\r\n]+"/i;
export const REGION_BLOCKED_RE = /hosted outside (?:europe|the united states)|allow models hosted in china|\bregion[- ](?:gate(?:d)?|blocked)\b/i;

export const DEFAULT_REDACT_MAX_CHARS = 4096;

// A pure-number value of a count/limit field (max_tokens: 4096, input_tokens=120) is not a secret; password/secret/key/token VALUES still are.
const NUMERIC_FIELD_RE = /tokens$|(?:^|_)(?:max|min|num|count|limit|size|length|total)(?:_|$)/i;
const SECRET_NAME_RE = /TOKEN|KEY|SECRET|PASSWORD/i;
const SECRET_KEY_RE = /["']?\b([A-Za-z0-9_]+)(["']?)\s*([=:])/gi;
const SECRET_VAL_RE = /\s*(["']?)([^\s"',}]+)["']?/y;
// Prefix immediately before a tail cut (`Bearer`, `API_KEY:`, or cut mid-word) whose following token must also be dropped.
const TAIL_CUT_PREFIX_RE = /(?:bearer\s*|(?:token|key|secret|password)[a-z0-9_]*["']?\s*[=:]\s*["']?)$/i;

// Bound input before regex redaction without exposing a partial secret across the cut.
export function clipForRedact(str, maxChars = DEFAULT_REDACT_MAX_CHARS, keep = 'head') {
  if (!(maxChars > 0) || str.length <= maxChars) return str;
  if (keep === 'tail') {
    const cut = str.length - maxChars;
    let tail = str.slice(cut);
    const firstWs = tail.search(/\s/);
    if (firstWs === -1) return '[redacted]';
    const dropped = tail.slice(0, firstWs);
    const lookback = str.slice(Math.max(0, cut - 64), cut) + dropped;
    tail = tail.slice(firstWs).replace(/^\s+/, '');
    if (TAIL_CUT_PREFIX_RE.test(lookback)) {
      const nextWs = tail.search(/\s/);
      if (nextWs === -1) return '[redacted]';
      tail = tail.slice(nextWs).replace(/^\s+/, '');
    }
    return tail || '[redacted]';
  }
  const head = str.slice(0, maxChars);
  if (/\s/.test(str[maxChars] ?? '')) return head;
  const lastWs = Math.max(head.lastIndexOf(' '), head.lastIndexOf('\t'), head.lastIndexOf('\n'), head.lastIndexOf('\r'));
  if (lastWs <= 0) return '[redacted]';
  return head.slice(0, lastWs);
}

// Linear-time replacement for NAME=value, NAME: value and quoted JSON ("access_token":"abc").
// A bare `:` followed by a plain word is ordinary error text ("invalid api_key: missing"):
// only a value with a digit, 20+ chars, or in quotes is redacted there; `=` always is.
function redactKeyValues(str) {
  let out = '';
  let pos = 0;
  SECRET_KEY_RE.lastIndex = 0;
  for (let m; (m = SECRET_KEY_RE.exec(str)); ) {
    const [prefix, name, nq, sep] = m;
    if (!SECRET_NAME_RE.test(name)) continue;
    SECRET_VAL_RE.lastIndex = m.index + prefix.length;
    const valMatch = SECRET_VAL_RE.exec(str);
    if (!valMatch) continue;
    const [rest, vq, val] = valMatch;
    const all = prefix + rest;
    const masked = NUMERIC_FIELD_RE.test(name) && /^\d+$/.test(val)
      ? all
      : (sep === '=' || nq || vq || /\d/.test(val) || val.length >= 20 ? `${name}=[redacted]` : all);
    out += str.slice(pos, m.index) + masked;
    pos = m.index + all.length;
    SECRET_KEY_RE.lastIndex = pos;
  }
  return pos === 0 ? str : out + str.slice(pos);
}

// Token-like strings out of agent stderr before it is quoted in an error (Bearer, sk-, *_TOKEN/KEY/SECRET= values, JWTs, long base64).
export function redactStderr(line, { maxChars = DEFAULT_REDACT_MAX_CHARS, keep = 'head' } = {}) {
  const bounded = clipForRedact(String(line), maxChars, keep);
  return redactKeyValues(bounded.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]'))
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, '[redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, '[redacted]')
    .replace(/\b[A-Za-z0-9+/_-]{40,}={0,2}/g, '[redacted]');
}

// Redact each line before joining and clipping so a tail cut can never leave a secret fragment.
export function formatStderrTail(lines, maxChars = 600) {
  if (!Array.isArray(lines) || !lines.length) return '';
  return lines
    .slice(-20)
    .map((l) => String(l ?? '').trim())
    .filter(Boolean)
    .map((l) => redactStderr(l, { keep: 'tail', maxChars: DEFAULT_REDACT_MAX_CHARS }))
    .join(' | ')
    .slice(-maxChars);
}
