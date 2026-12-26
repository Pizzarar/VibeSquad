export const MODEL_UNAVAILABLE_RE = /\bmodel unavailable: [\w.-]+ does not offer "[^"\r\n]+"/i;
export const REGION_BLOCKED_RE = /hosted outside (?:europe|the united states)|allow models hosted in china|\bregion[- ](?:gate(?:d)?|blocked)\b/i;

export const DEFAULT_REDACT_MAX_CHARS = 4096;
const REDACT_RAW_MARGIN = 4096;
const REDACT_RAW_CAP = 65536;
const REDACTED_MARKER = '[redacted]';

// A pure-number value of a count/limit field (max_tokens: 4096, input_tokens=120) is not a secret; password/secret/key/token VALUES still are.
const NUMERIC_FIELD_RE = /tokens$|(?:^|_)(?:max|min|num|count|limit|size|length|total)(?:_|$)/i;
const SECRET_NAME_RE = /TOKEN|KEY|SECRET|PASSWORD/i;
const SECRET_KEY_RE = /["']?\b([A-Za-z0-9_]+)(["']?)\s*([=:])/gi;
const SECRET_VAL_RE = /\s*(["']?)([^\s"',}]+)["']?/y;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const SK_RE = /\bsk-[A-Za-z0-9_-]{8,}/g;
const JWT_TAIL_RE = /[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/y;
const JWT_HEAD_RE = /\beyJ[A-Za-z0-9_-]{8,}$/;
const B64_RE = /\b[A-Za-z0-9+/_-]{40,}={0,2}/g;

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

// Replace matches of a global regex while tracking a discard boundary `mark` (when >= 0).
function replaceTracking(str, re, repl, mark, mode) {
  if (mark < 0) return { text: str.replace(re, repl), mark: -1 };
  let out = '';
  let pos = 0;
  let nextMark = mark;
  re.lastIndex = 0;
  for (let m; (m = re.exec(str)); ) {
    const start = m.index;
    const len = m[0].length;
    const end = start + len;
    out += str.slice(pos, start) + repl;
    if (end <= mark) nextMark += repl.length - len;
    else if (start < mark) nextMark = mode === 'head' ? out.length - repl.length : out.length;
    pos = end;
  }
  return { text: pos === 0 ? str : out + str.slice(pos), mark: nextMark };
}

// Linear-time replacement for NAME=value, NAME: value and quoted JSON ("access_token":"abc").
// A bare `:` followed by a plain word is ordinary error text ("invalid api_key: missing"):
// only a value with a digit, 20+ chars, or in quotes is redacted there; `=` always is.
function redactKeyValues(str, mark = -1, mode = 'head') {
  let out = '';
  let pos = 0;
  let nextMark = mark;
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
      : (sep === '=' || nq || vq || /\d/.test(val) || val.length >= 20 ? `${name}=${REDACTED_MARKER}` : all);
    const start = m.index;
    const end = start + all.length;
    out += str.slice(pos, start) + masked;
    if (mark >= 0 && masked !== all) {
      if (end <= mark) nextMark += masked.length - all.length;
      else if (start < mark) nextMark = mode === 'head' ? out.length - masked.length : out.length;
    }
    pos = end;
    SECRET_KEY_RE.lastIndex = pos;
  }
  return { text: pos === 0 ? str : out + str.slice(pos), mark: nextMark };
}

// Strictly linear-time JWT redaction equivalent to /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g.
function isJwtChar(c) {
  return (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 45;
}
function redactJwt(str, mark, mode) {
  let search = 0;
  let pos = 0;
  let out = '';
  let nextMark = mark;
  let floor = 0;
  while (search < str.length) {
    const dot = str.indexOf('.', search);
    if (dot === -1) break;
    JWT_TAIL_RE.lastIndex = dot + 1;
    const tail = JWT_TAIL_RE.exec(str);
    if (!tail) {
      search = dot + 1;
      floor = search;
      continue;
    }
    let segStart = dot;
    while (segStart > floor && isJwtChar(str.charCodeAt(segStart - 1))) segStart--;
    const headStr = str.slice(segStart, dot);
    const hm = JWT_HEAD_RE.exec(headStr);
    if (!hm) {
      search = dot + 1;
      floor = search;
      continue;
    }
    const start = segStart + hm.index;
    const end = dot + 1 + tail[0].length;
    out += str.slice(pos, start) + REDACTED_MARKER;
    if (mark >= 0) {
      if (end <= mark) nextMark += REDACTED_MARKER.length - (end - start);
      else if (start < mark) nextMark = mode === 'head' ? out.length - REDACTED_MARKER.length : out.length;
    }
    pos = end;
    search = end;
    floor = end;
  }
  return { text: pos === 0 ? str : out + str.slice(pos), mark: nextMark };
}

function redactRaw(str, mark, mode) {
  let cur = replaceTracking(str, BEARER_RE, `Bearer ${REDACTED_MARKER}`, mark, mode);
  cur = redactKeyValues(cur.text, cur.mark, mode);
  cur = replaceTracking(cur.text, SK_RE, REDACTED_MARKER, cur.mark, mode);
  cur = redactJwt(cur.text, cur.mark, mode);
  cur = replaceTracking(cur.text, B64_RE, REDACTED_MARKER, cur.mark, mode);
  return cur;
}

// Token-like strings out of agent stderr before it is quoted in an error (Bearer, sk-, *_TOKEN/KEY/SECRET= values, JWTs, long base64).
// Always redacts before clipping; when an outer safety cap cuts huge raw input, a generous margin beside the cut is discarded after redaction.
export function redactStderr(line, { maxChars = DEFAULT_REDACT_MAX_CHARS, keep = 'head' } = {}) {
  const raw = String(line);
  const targetMax = maxChars > 0 ? maxChars : DEFAULT_REDACT_MAX_CHARS;
  const rawCap = Math.max(REDACT_RAW_CAP, targetMax + REDACT_RAW_MARGIN * 2);
  let s = raw;
  if (s.length > rawCap) {
    // Collapse multi-char whitespace runs before any outer cut so a whitespace run longer than the margin
    // can never separate a key/Bearer prefix from its value across the cut.
    s = s.replace(/\s{2,}/g, ' ');
  }
  if (s.length <= rawCap) {
    const { text } = redactRaw(s, -1, keep);
    return clipRedacted(text, maxChars, keep);
  }
  if (keep === 'tail') {
    const slice = s.slice(-rawCap);
    let mark = REDACT_RAW_MARGIN;
    const hadWsBeforeMargin = /\s/.test(slice.slice(0, REDACT_RAW_MARGIN));
    while (mark < slice.length && !/\s/.test(slice[mark])) mark++;
    if (!hadWsBeforeMargin && mark < slice.length) {
      // A single cut-crossing token extended past the margin (could be an overlong key name); skip past any separator + value after it too.
      for (let skip = 0; skip < 2 && mark < slice.length; skip++) {
        while (mark < slice.length && /\s/.test(slice[mark])) mark++;
        while (mark < slice.length && !/\s/.test(slice[mark])) mark++;
      }
    }
    const { text, mark: outMark } = redactRaw(slice, mark, 'tail');
    const safe = text.slice(outMark).replace(/^\s+/, '');
    return safe ? clipRedacted(safe, maxChars, 'tail') : REDACTED_MARKER;
  }
  const slice = s.slice(0, rawCap);
  let mark = slice.length - REDACT_RAW_MARGIN;
  while (mark > 0 && !/\s/.test(slice[mark - 1])) mark--;
  const { text, mark: outMark } = redactRaw(slice, mark, 'head');
  const safe = text.slice(0, outMark).replace(/\s+$/, '');
  return safe ? clipRedacted(safe, maxChars, 'head') : REDACTED_MARKER;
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
