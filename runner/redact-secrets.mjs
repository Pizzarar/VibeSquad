// Shared linear-time span-based secret redactor used across runner/ and server/
// (runner/provider-errors.mjs, server/backend/runner-backend.mjs, server/redact-host-paths.mjs).
// Every rule finds [start, end) spans on the original input; overlapping/touching spans
// are merged and replaced once so no rule ever sees another rule's output.
// Zero external/node-builtin dependencies so both runner and server closures can import it cleanly.

const PEM_BEGIN_RE = /-{4,5}BEGIN (?:[A-Z0-9]+ ){0,4}PRIVATE KEY(?: BLOCK)?-{4,5}/g;
const PEM_ORPHAN_END_RE = /-{4,5}END (?:[A-Z0-9]+ ){0,4}PRIVATE KEY(?: BLOCK)?-{4,5}/g;
const URL_SCHEME_RE = /(?:(?<![a-zA-Z0-9+.-])|(?<=(?<![a-zA-Z0-9])-[a-zA-Z]))([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)/g;
export const URL_USERINFO_RE = /(?:(?<![a-zA-Z0-9+.-])|(?<=(?<![a-zA-Z0-9])-[a-zA-Z]))([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)(?:[^/\s?#"'`<>,;:}]+:[^\s/]+|[^/\s?#"'`<>,;}]+)@/g;
export const AUTH_HEADER_RE = /(?<![A-Za-z0-9])(Authorization\s*:\s*(?:(?:Bearer|token|Basic)\s+)+)([^\s"']+)/gi;
const AUTH_HEADER_PREFIX_RE = /(?<![A-Za-z0-9])(Authorization\s*:\s*(?:(?:Bearer|token|Basic)\s+)+)/gi;
export const FLAG_SECRET_EQ_RE = /()(?<![A-Za-z0-9_-])(--(?:password|token|api-key|secret))=(?:"[^"\r\n]*"|'[^'\r\n]*'|\S+)/gi;
export const FLAG_SECRET_SP_RE = /()(?<![A-Za-z0-9_-])(--(?:password|token|api-key|secret))(\s+)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s"'-][^\s"']*)/gi;
const FLAG_RE = /(?<![A-Za-z0-9_-])(--(?:password|token|api-key|secret))/gi;
const LOGIN_CMD_RE = /(?<![A-Za-z0-9_-])(?:docker|podman|nerdctl|skopeo|oras|crane\s+auth|helm\s+registry)\s+login(?=$|[\s"'`])/gi;
export const SET_COOKIE_HEADER_RE = /(?<![A-Za-z0-9])(Set-Cookie\s*:[ \t]*)([^\r\n]+)/gi;
export const COOKIE_HEADER_RE = /(?<![A-Za-z0-9])(?<!Set-)(Cookie\s*:[ \t]*)([^\r\n]+)/gi;
const STANDALONE_AUTH_PREFIX_RE = /(?<![A-Za-z0-9])(Bearer|Basic)(\s+)(?!Bearer(?:\s|$)|Basic(?:\s|$))/gi;
export const TOKEN_PREFIX_RE = /(?<![A-Za-z0-9])(?:gh[pousr]_[A-Za-z0-9_-]+|github_pat_[A-Za-z0-9_-]{8,}|glpat-[A-Za-z0-9_.-]{8,}|xox[baprs]-[A-Za-z0-9_-]{8,}|(?:sk|pk|rk)[-_](?:live|test)[-_][A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{8,}|(?:AKIA|ASIA)[0-9A-Za-z]{16,}|AIza[0-9A-Za-z_-]{16,}|ya29\.[A-Za-z0-9._-]{8,}|xai-[A-Za-z0-9]{16,}|hvs\.[A-Za-z0-9._-]{8,}|npm_[A-Za-z0-9]{16,}|hf_[A-Za-z0-9]{16,})/g;
const QUERY_RE = /([?&])([A-Za-z_][A-Za-z0-9_-]{0,40})=(?!>)/g;
const KV_KEY_RE = /(?:(?<![A-Za-z0-9_])|(?<=\x1b\[[0-9;]{0,20}m))([A-Za-z_][A-Za-z0-9_-]*)((?:(?<!\\)\\+["'`]|["'`])?\s*(?:=>|⇒|->|→|[:=])\s*)/g;
const PHRASE_PREFIX_RE = /(?<![A-Za-z0-9])((?:(?:the\s+)?(password|passwd|passphrase|api[- ]?key|secret|key)\s+is(?::)?|(?:use|with)\s+(?:the\s+)?(password|passwd|passphrase|api[- ]?key|secret|key))\s+)/gi;
const B64_RE = /\b[A-Za-z0-9+/_-]{40,}={0,2}/g;

const ENV_SECRET_NAME_RE = /^[A-Za-z_]\w*(?:TOKEN|KEY|SECRET|PASSWORD|PASS)\w*$/i;
const STDERR_SECRET_NAME_RE = /TOKEN|KEY|SECRET|PASSWORD/i;
const STDERR_NUMERIC_FIELD_RE = /tokens$|(?:^|_)(?:max|min|num|count|limit|size|length|total)(?:_|$)/i;
const NPMRC_AUTH_KEY_RE = /^_auth$/i;
const KV_EQ_SEP_RE = /^(?:\\*["'`])?\s*=>?\s*$/;
const KV_COLON_SEP_RE = /^(?:\\*["'`])?\s*:\s*$/;
const TAIL_TRIGGER_RE = /(?:=>|⇒|->|→|[:=]|\b(?:Bearer|Basic|token|password|passwd|passphrase|secret|api[- ]?key|key)(?:\s+is)?|--(?:password|token|api-key|secret))$/i;
const REPEAT_CHAIN_WORD_RE = /^(?:(?:[A-Za-z0-9_-]*(?:TOKEN|KEY|SECRET|PASSWORD|PASS)[A-Za-z0-9_-]*|auth|pwd|pw|sig|code|sid|cookie|authorization)(?:=>|⇒|->|→|[:=])|=>|⇒|->|→|[:=]|Bearer|Basic|token|password|passwd|passphrase|secret|api[- ]?key|authorization|is|use|with|the|--(?:password|token|api-key|secret))$/i;
const STANDALONE_SCHEME_ANY_RE = /Bearer|Basic/i;
const STANDALONE_SCHEME_PREFIX_RE = /(?:^|[\s;|&(])(Bearer|Basic)$/i;
const EXPLICIT_SECRET_EXACT_RE = /^(?:api[-_]?key|private[-_]?key|secret[-_]?key|access[-_]?key|signing[-_]?key|session[-_]?id|set[-_]?cookie|cookie|secret|password|passwd|passphrase|token|credentials?|authorization)$/i;
const EXPLICIT_SECRET_SUFFIX_RE = /(?:^|[_-])(?:api[-_]?key|private[-_]?key|secret[-_]?key|access[-_]?key|signing[-_]?key|session[-_]?id|set[-_]?cookie|cookie|secret|password|passwd|passphrase|token|credentials?)$/i;
const EXPLICIT_SECRET_CAMEL_RE = /[a-z0-9](?:ApiKey|PrivateKey|SecretKey|AccessKey|SigningKey|SessionId|SetCookie|Cookie|Secret|Password|Passwd|Passphrase|Token|Credentials?)$/;
const SHORT_SECRET_KEY_RE = /^(?:pass|pwd|pw|auth|sig|code|sid)$/i;
const QUERY_SHORT_KEY_RE = /^(?:pass|pwd|pw|auth|sig|code|sid|key)$/i;
const QUERY_PASSWORD_KEY_RE = /^(?:pass|pwd|pw)$/i;
const NUMERIC_TOKEN_RE = /(?:^|[_-])(?:max|min|num|count|limit|size|length|total|input|output|context|cache|prompt|completion)[_-]tokens$|^tokens$/i;
const JWT_TAIL_RE = /[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/y;
const JWT_HEAD_RE = /(?<![A-Za-z0-9])eyJ[A-Za-z0-9_-]{8,}$/;

const NON_CREDENTIAL_WORDS = new Set([
  "a", "an", "the", "to", "in", "on", "at", "of", "for", "from", "with", "by", "as", "is", "are", "was", "were", "be", "been",
  "or", "and", "not", "no", "yes", "true", "false", "null", "none", "nil", "empty", "blank", "unset", "set", "unknown", "redacted",
  "ok", "okay", "pass", "passed", "fail", "failed", "failure", "error", "err", "denied", "rejected", "refused", "accepted",
  "missing", "invalid", "valid", "expired", "revoked", "required", "optional", "needed", "enabled", "disabled", "active", "inactive",
  "locked", "unlocked", "wrong", "incorrect", "correct", "bad", "good", "old", "new", "reset", "changed", "updated", "rotated",
  "unauthorized", "unauthenticated", "authenticated", "authorization", "authentication", "forbidden", "mismatch", "configured",
  "available", "unavailable", "found", "lost", "stored", "saved", "loaded", "read", "written", "sent", "used", "kept", "dropped",
  "blocked", "pending", "done", "ready", "setup", "idea", "basic", "bearer", "token", "tokens", "auth", "oauth", "oauth2", "oauth2.0",
  "saml", "oidc", "sso", "mfa", "totp", "jwt", "api", "key", "keys", "password", "passphrase", "secret", "user", "admin", "retry",
  "split", "check", "test", "debug", "manager", "resets", "also", "already", "http", "https", "http2", "tls", "tls1.2", "tls1.3",
  "ssl", "ssh", "utf8", "utf-8", "sha256", "json", "text", "string", "number", "bool", "boolean", "object", "array", "timeout",
  "canceled", "cancelled", "aborted", "closed", "open", "idle", "running", "starting", "stopped", "here", "there", "this", "that",
  "these", "those", "it", "its", "your", "our", "my", "his", "her", "their", "you", "we", "they", "not-set", "not_set", "n/a",
  "na", "tbd", "todo", "xxx", "too", "short", "weak", "strong", "different", "same", "mandatory",
]);

const isExplicitSecretKey = (k) => EXPLICIT_SECRET_EXACT_RE.test(k) || EXPLICIT_SECRET_SUFFIX_RE.test(k) || EXPLICIT_SECRET_CAMEL_RE.test(k);
const isEnvSecretAssignment = (k, sep) => KV_EQ_SEP_RE.test(sep) && (ENV_SECRET_NAME_RE.test(k) || NPMRC_AUTH_KEY_RE.test(k));
const isStderrSecretKey = (k, isEq) => STDERR_SECRET_NAME_RE.test(k) || isExplicitSecretKey(k) || (isEq && (ENV_SECRET_NAME_RE.test(k) || NPMRC_AUTH_KEY_RE.test(k)));
const isHardDelim = (c) => c === 59 || c === 44 || c === 41 || c === 93 || c === 125 || c === 38 || c === 124; // ; , ) ] } & |
const isQuoteChar = (c) => c === 34 || c === 39 || c === 96; // " ' `
const isDelimOrQuote = (c) => isHardDelim(c) || isQuoteChar(c);
const isJwtChar = (c) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 45;
const skipWsForward = (s, i) => { while (i < s.length && isWsAt(s, i)) i++; return i; };
const skipWsBackward = (s, i) => { while (i > 0 && isWsAt(s, i - 1)) i--; return i; };
const charClasses = (v) => (/[a-z]/.test(v) ? 1 : 0) + (/[A-Z]/.test(v) ? 1 : 0) + (/\d/.test(v) ? 1 : 0) + (/[^A-Za-z0-9]/.test(v) ? 1 : 0);

function isOnlyMask(s, mask) {
  if (!s) return true;
  for (const m of [mask, "***", "[REDACTED]", "[redacted]"]) {
    if (m && (s === m || (s.length > m.length && s.length % m.length === 0 && s === m.repeat(s.length / m.length)))) return true;
  }
  return (s.includes("***") || s.includes("<host-path>")) && /^(?:\\|<host-path>|<repo-root>|<worktree:[^>]+>|\*\*\*|\[REDACTED\]|\[redacted\])+$/.test(s);
}
const isPlaceholderValue = (s, mask) => { const t = String(s ?? "").trim(); return !t || isOnlyMask(t, mask) || t === "..." || /^<[^>]*>$/.test(t); };

function isWsAt(s, idx) {
  const c = s.charCodeAt(idx);
  if (c <= 32) return c === 32 || (c >= 9 && c <= 13);
  if (c < 160) return false;
  return c === 160 || c === 0x1680 || c === 0xFEFF || c === 0x3000 || c === 0x202F || c === 0x205F || c === 0x2028 || c === 0x2029 || (c >= 0x2000 && c <= 0x200A);
}

function lineEndFrom(s, start, cache = null) {
  if (!cache) {
    const nl = s.indexOf("\n", start), cr = s.indexOf("\r", start);
    return nl >= 0 && cr >= 0 ? Math.min(nl, cr) : (nl >= 0 ? nl : (cr >= 0 ? cr : s.length));
  }
  if (start < cache.nlFrom || start > cache.nl) {
    cache.nlFrom = start;
    const i = s.indexOf("\n", start);
    cache.nl = i >= 0 ? i : s.length;
  }
  if (start < cache.crFrom || start > cache.cr) {
    cache.crFrom = start;
    const i = s.indexOf("\r", start);
    cache.cr = i >= 0 ? i : s.length;
  }
  return cache.nl < cache.cr ? cache.nl : cache.cr;
}

function advanceShellQuoteState(s, st, target) {
  while (st.pos < target) {
    const c = s.charCodeAt(st.pos);
    if (c === 10 || c === 13) { st.quote = ""; st.bs = 0; }
    else if (st.quote === "'") { if (c === 39) st.quote = ""; st.bs = 0; }
    else if (st.quote === "`") { if (c === 96 && (st.bs & 1) === 0) st.quote = ""; st.bs = c === 92 ? st.bs + 1 : 0; }
    else if (c === 92) st.bs++;
    else {
      if ((st.bs & 1) === 0) {
        if (c === 34) st.quote = st.quote === '"' ? "" : '"';
        else if (c === 39 && !st.quote) st.quote = "'";
        else if (c === 96 && !st.quote) st.quote = "`";
      }
      st.bs = 0;
    }
    st.pos++;
  }
}

function findClosingQuote(s, start, limit, opener, { shellSingle = false } = {}) {
  const ch = opener[opener.length - 1];
  const bs = opener.length - 1;
  let i = start;
  while (i < limit) {
    if (s.charCodeAt(i) === 92 && !(shellSingle && ch === "'" && bs === 0)) {
      let j = i;
      while (j < limit && s.charCodeAt(j) === 92) j++;
      if (j < limit && s[j] === ch) {
        if (bs === 0 ? (ch === "`" || ((j - i) & 1) === 0) : j - i === bs) {
          return { closeStart: bs === 0 ? j : i, closeEnd: j + 1 };
        }
        i = j + 1;
        continue;
      }
      i = j;
      continue;
    }
    if (s[i] === ch && bs === 0) return { closeStart: i, closeEnd: i + 1 };
    i++;
  }
  return null;
}

function enclosingQuoteFor(s, idx, sq, commandMode) {
  const direct = findEnclosingQuote(s, idx);
  if (!commandMode) return direct;
  if (direct && direct.length > 1) return direct;
  advanceShellQuoteState(s, sq, idx);
  return sq.quote;
}

function advanceQueryState(s, st, target) {
  while (st.pos < target) {
    const c = s.charCodeAt(st.pos);
    if (c === 63) st.lastQ = st.pos;
    else if (c <= 32 && (c === 32 || (c >= 9 && c <= 13))) st.lastWs = st.pos;
    st.pos++;
  }
}

function advanceBacktickState(s, st, target) {
  while (st.pos < target) {
    const c = s.charCodeAt(st.pos);
    if (c === 10 || c === 13) { st.odd = false; st.bs = 0; }
    else if (c === 92) st.bs++;
    else { if (c === 96 && (st.bs & 1) === 0) st.odd = !st.odd; st.bs = 0; }
    st.pos++;
  }
}

function readQuoteRun(s, i) {
  let j = i;
  while (j < s.length && s.charCodeAt(j) === 92) j++;
  if (j >= s.length || !isQuoteChar(s.charCodeAt(j))) return null;
  return { bs: j - i, ch: s[j], len: j - i + 1, raw: s.slice(i, j + 1) };
}

function findEnclosingQuote(s, idx) {
  let i = idx;
  while (i > 0 && s.charCodeAt(i - 1) === 45) i--;
  if (i === 0 || !isQuoteChar(s.charCodeAt(i - 1))) return "";
  let b = i - 1;
  while (b > 0 && s.charCodeAt(b - 1) === 92) b--;
  return s.slice(b, i);
}

function matchOwnMaskPrefix(s, valStart, mask) {
  for (const m of [mask, "***", "[REDACTED]", "[redacted]"]) {
    if (!m || !s.startsWith(m, valStart)) continue;
    const after = valStart + m.length;
    if (after < s.length && isHardDelim(s.charCodeAt(after))) return after;
  }
  return -1;
}

/** Single value reader: quoted (any backslash-quote run opens/closes on same line), unclosed (to EOL), bare (to ws/delim). */
function readValue(s, valStart, { queryParam = false, wholeWord = false, encQuote = "", backtickOpen = false, queryCache = null, lineCache = null, commandMode = false, mask = "***" } = {}) {
  if (valStart >= s.length) return null;
  const qr = readQuoteRun(s, valStart);
  if (qr) {
    const { bs, ch, len, raw: opener } = qr;
    if (bs === 0 && (
      valStart + 1 >= s.length
      || (((ch === "`" && (backtickOpen || encQuote === opener)) || (ch !== "`" && encQuote === opener))
        && (isWsAt(s, valStart + 1) || isHardDelim(s.charCodeAt(valStart + 1))))
    )) return null;
    const innerStart = valStart + len, limit = lineEndFrom(s, innerStart, lineCache);
    const cq = findClosingQuote(s, innerStart, limit, opener, { shellSingle: commandMode });
    const closed = cq !== null, closeStart = closed ? cq.closeStart : limit, closeEnd = closed ? cq.closeEnd : limit;
    const innerEnd = closeStart;
    let gluedEnd = closeEnd;
    if (closed && !queryParam) {
      while (gluedEnd < limit) {
        if (s.startsWith("[REDACTED]", gluedEnd) || s.startsWith("[redacted]", gluedEnd)) { gluedEnd += 10; continue; }
        if (isWsAt(s, gluedEnd) || isDelimOrQuote(s.charCodeAt(gluedEnd))) break;
        gluedEnd++;
      }
    }
    return {
      quoted: true, closed, opener, innerStart, innerEnd, closeStart: innerEnd, closeEnd, gluedEnd,
      inner: s.slice(innerStart, innerEnd), glued: gluedEnd > closeEnd ? s.slice(closeEnd, gluedEnd) : "",
    };
  }
  const ownMaskEnd = matchOwnMaskPrefix(s, valStart, mask);
  if (ownMaskEnd > valStart) {
    return { quoted: false, closed: false, opener: "", innerStart: valStart, innerEnd: ownMaskEnd, closeStart: ownMaskEnd, closeEnd: ownMaskEnd, gluedEnd: ownMaskEnd, inner: s.slice(valStart, ownMaskEnd), glued: "" };
  }
  let end = valStart;
  if (queryParam) {
    if (queryCache && valStart < queryCache.rawEnd) {
      end = queryCache.rawEnd;
    } else {
      while (end < s.length) {
        if (s.startsWith("[REDACTED]", end) || s.startsWith("[redacted]", end)) { end += 10; continue; }
        const c = s.charCodeAt(end);
        if (isWsAt(s, end) || c === 38 || c === 34 || c === 39) break;
        end++;
      }
      if (queryCache) queryCache.rawEnd = end;
    }
  } else if (commandMode && encQuote) {
    const qCh = encQuote[encQuote.length - 1];
    const qBs = encQuote.length - 1;
    let bsRun = 0;
    if (valStart > 0 && s.charCodeAt(valStart - 1) === 92) {
      let b = valStart;
      while (b > 0 && s.charCodeAt(b - 1) === 92) b--;
      bsRun = valStart - b;
    }
    while (end < s.length && !isWsAt(s, end)) {
      const c = s.charCodeAt(end);
      if (c === 92) { bsRun++; end++; continue; }
      if (s[end] === qCh) {
        const closes = qBs === 0
          ? ((qCh === "'" || qCh === "`") || (bsRun & 1) === 0)
          : bsRun === qBs;
        const afterClose = end + 1;
        if (closes && (afterClose >= s.length || isWsAt(s, afterClose) || isHardDelim(s.charCodeAt(afterClose)))) {
          end -= qBs;
          break;
        }
      }
      bsRun = 0;
      end++;
    }
  } else {
    while (end < s.length && !isWsAt(s, end)) {
      const c = s.charCodeAt(end);
      if (encQuote ? (encQuote.length === 1 ? s[end] === encQuote : s.startsWith(encQuote, end)) : (!wholeWord && (c === 34 || c === 39))) break;
      end++;
    }
  }
  while (end > valStart && isHardDelim(s.charCodeAt(end - 1))) {
    if (s.charCodeAt(end - 1) === 93 && (s.endsWith("[REDACTED]", end) || s.endsWith("[redacted]", end))) break;
    end--;
  }
  if (end <= valStart) return null;
  return { quoted: false, closed: false, opener: "", innerStart: valStart, innerEnd: end, closeStart: end, closeEnd: end, gluedEnd: end, inner: s.slice(valStart, end), glued: "" };
}

function addValueSpans(addSpan, parsed, mask, { includeClosingQuoteOnGlue = false, stripQuotes = false, s = "", encQuote = "" } = {}) {
  const hideInner = !isPlaceholderValue(parsed.inner, mask);
  const hideGlued = parsed.glued.length > 0 && !isPlaceholderValue(parsed.glued, mask);
  if (hideInner) {
    const canStrip = stripQuotes && parsed.quoted && parsed.closed && parsed.gluedEnd === parsed.closeEnd
      && (parsed.closeEnd >= s.length || isWsAt(s, parsed.closeEnd) || isHardDelim(s.charCodeAt(parsed.closeEnd))
        || (encQuote && s.startsWith(encQuote, parsed.closeEnd)));
    addSpan(canStrip ? parsed.innerStart - parsed.opener.length : parsed.innerStart, canStrip ? parsed.closeEnd : parsed.innerEnd);
  }
  if (hideGlued) addSpan(includeClosingQuoteOnGlue ? parsed.closeStart : parsed.closeEnd, parsed.gluedEnd);
  return hideInner || hideGlued;
}

/** Bound a huge input string from the head on a whitespace boundary without splitting a secret. */
export function boundHeadText(text, maxChars, { margin = 2048, mask = "***" } = {}) {
  const s = String(text ?? "");
  if (s.length <= maxChars) return { text: s, early: null };
  let end = Math.max(0, maxChars - margin);
  while (end > 0 && !isWsAt(s, end - 1)) end--;
  return end === 0 ? { text: "", early: mask } : { text: s.slice(0, end), early: null };
}

/** Bound a huge input string from the tail on a safe boundary (open PEM, token, secret trigger or repeat-key chain). */
export function boundTailText(text, maxChars, { margin = 2048, mask = "***" } = {}) {
  const s = String(text ?? "");
  if (s.length <= maxChars) return { text: s, early: null };
  const cut = s.length - maxChars, searchLimit = Math.min(s.length, cut + margin);
  const firstBegin = s.indexOf("----BEGIN ");
  if (firstBegin >= 0 && firstBegin <= searchLimit) {
    const lastBegin = s.lastIndexOf("----BEGIN ", searchLimit);
    if (lastBegin > s.lastIndexOf("----END ", searchLimit)) {
      let qPos = lastBegin - 1;
      while (qPos >= 0 && s[qPos] === "-") qPos--;
      const openQuote = qPos >= 0 && isQuoteChar(s.charCodeAt(qPos)) ? s[qPos] : "";
      const endIdx = s.indexOf("----END ", lastBegin + 10);
      let closeIdx = -1;
      if (endIdx >= 0) {
        const dashes = s.indexOf("----", endIdx + 8);
        if (dashes >= 0 && dashes - endIdx <= 64) closeIdx = dashes + (s[dashes + 4] === "-" ? 5 : 4);
      }
      if (openQuote) {
        const qIdx = s.indexOf(openQuote, lastBegin + 10);
        if (qIdx >= 0 && (closeIdx < 0 || qIdx < closeIdx)) closeIdx = qIdx;
      }
      if (closeIdx < 0 || closeIdx >= s.length) return { text: "", early: mask };
      if (closeIdx >= cut) return { text: s.slice(closeIdx), early: null };
    }
  }
  let pos = Math.min(s.length, cut + margin);
  while (pos < s.length && !isWsAt(s, pos)) pos++;
  pos = skipWsForward(s, pos);
  if (pos >= s.length) {
    if (!STANDALONE_SCHEME_ANY_RE.test(s)) return { text: "", early: mask };
    let wordStart = cut;
    while (wordStart > 0 && !isWsAt(s, wordStart - 1)) wordStart--;
    const prevEnd = skipWsBackward(s, wordStart);
    const sm = prevEnd > 0 ? STANDALONE_SCHEME_PREFIX_RE.exec(s.slice(Math.max(0, prevEnd - 16), prevEnd)) : null;
    return { text: "", early: sm ? `${sm[1]} ${mask}` : mask };
  }
  for (let prevEnd = skipWsBackward(s, pos); prevEnd > 0 && pos < s.length; prevEnd = pos, pos = skipWsForward(s, pos)) {
    if (!TAIL_TRIGGER_RE.test(s.slice(Math.max(0, prevEnd - 96), prevEnd))) break;
    const tokStart = pos;
    if (isQuoteChar(s.charCodeAt(tokStart))) {
      const qClose = s.indexOf(s[tokStart], tokStart + 1);
      if (qClose < 0) return { text: "", early: mask };
      pos = qClose + 1;
    } else while (pos < s.length && !isWsAt(s, pos)) pos++;
    if (!REPEAT_CHAIN_WORD_RE.test(s.slice(tokStart, pos))) break;
  }
  return pos >= s.length ? { text: "", early: mask } : { text: s.slice(pos), early: null };
}

function isAuthCredential(scheme, raw, mask) {
  const val = raw.replace(/[.,;:!?]+$/, "");
  if (isPlaceholderValue(val, mask) || NON_CREDENTIAL_WORDS.has(val.toLowerCase())) return false;
  if (/^[A-Za-z0-9._~+/=-]{8,}/.test(raw)) return true;
  if (val.length < 8 && /^[A-Za-z][a-z]*$/.test(val)) return false;
  if (scheme.toLowerCase() === "basic") return (val.length >= 4 && /^[A-Za-z0-9+/]+={1,2}$/.test(val)) || (val.length >= 6 && charClasses(val) >= 2);
  return (val.length >= 6 && charClasses(val) >= 2) || (val.length >= 8 && /^\d+$/.test(val)) || val.length >= 16;
}

function isCredentialLikeValue(raw, { quoted = false, mask = "***", allowCodeExceptions = false } = {}) {
  const val = raw.trim();
  if (isPlaceholderValue(val, mask) || NON_CREDENTIAL_WORDS.has(val.toLowerCase()) || /^\d{1,3}$/.test(val)) return false;
  if (allowCodeExceptions && (/^\d{1,3}\/\d{1,3}$/.test(val) || (/^[A-Z][A-Z_]+$/.test(val) && (val.includes("_") || val.length <= 8)) || val === "E2BIG" || (/^E[A-Z][A-Z0-9_]*$/.test(val) && !/\d/.test(val)))) return false;
  if (/^\d{4,}$/.test(val) || /^[0-9a-f]{8,}$/i.test(val) || charClasses(val) >= 2 || (!allowCodeExceptions && /^[A-Z]{6,}$/.test(val))) return true;
  return quoted && val.length >= 4 && (!allowCodeExceptions || !/^[A-Z_]+$/.test(val) || (!val.includes("_") && val.length > 8));
}

function isQueryShortCredential(key, val, mask) {
  const low = key.toLowerCase();
  if (isCredentialLikeValue(val, { mask, allowCodeExceptions: low === "code" })) return true;
  if (isPlaceholderValue(val, mask) || NON_CREDENTIAL_WORDS.has(val.toLowerCase())) return false;
  if (low === "code" && (/^\d{1,3}(?:\/\d{1,3})?$/.test(val) || /^[A-Z]+_[A-Z_]+$/.test(val) || /^E(?:2BIG|[A-Z]{2,})$/.test(val))) return false;
  return val.length >= 6 && /^[A-Za-z0-9_-]+$/.test(val);
}

function collectPemSpans(s, addSpan) {
  if (!s.includes("----BEGIN ") && !s.includes("----END ")) return;
  PEM_BEGIN_RE.lastIndex = 0;
  const firstBeginMatch = PEM_BEGIN_RE.exec(s);
  const firstBegin = firstBeginMatch ? firstBeginMatch.index : s.length;
  let cursor = 0;
  if (s.includes("----END ")) {
    let lastOrphanEnd = -1, om;
    PEM_ORPHAN_END_RE.lastIndex = 0;
    while ((om = PEM_ORPHAN_END_RE.exec(s)) !== null && om.index < firstBegin) lastOrphanEnd = om.index + om[0].length;
    if (lastOrphanEnd > 0) { addSpan(0, lastOrphanEnd); cursor = lastOrphanEnd; }
  }
  if (!firstBeginMatch) return;
  let nextEnd = s.indexOf("----END ", cursor), m;
  const nextQuote = { '"': -2, "'": -2, "`": -2 };
  PEM_BEGIN_RE.lastIndex = Math.max(cursor, firstBegin);
  while ((m = PEM_BEGIN_RE.exec(s)) !== null) {
    if (m.index < cursor) continue;
    const bodyStart = m.index + m[0].length;
    const openQuote = m.index > 0 && isQuoteChar(s.charCodeAt(m.index - 1)) ? s[m.index - 1] : "";
    let quoteIdx = -1;
    if (openQuote) {
      if (nextQuote[openQuote] === -2 || (nextQuote[openQuote] >= 0 && nextQuote[openQuote] < bodyStart)) nextQuote[openQuote] = s.indexOf(openQuote, bodyStart);
      quoteIdx = nextQuote[openQuote];
    }
    while (nextEnd >= 0 && nextEnd < bodyStart) nextEnd = s.indexOf("----END ", nextEnd + 8);
    let maskEnd = quoteIdx >= 0 ? quoteIdx : s.length;
    if (nextEnd >= bodyStart && (quoteIdx < 0 || nextEnd < quoteIdx)) {
      const closeIdx = s.indexOf("----", nextEnd + 8);
      if (closeIdx >= 0 && closeIdx - nextEnd <= 64) { maskEnd = closeIdx + (s[closeIdx + 4] === "-" ? 5 : 4); nextEnd = s.indexOf("----END ", maskEnd); }
    }
    addSpan(m.index, maskEnd);
    cursor = maskEnd;
    PEM_BEGIN_RE.lastIndex = cursor;
  }
}

function collectJwtSpans(s, addSpan) {
  if (!s.includes("eyJ")) return;
  for (let search = 0, floor = 0; search < s.length; ) {
    const dot = s.indexOf(".", search);
    if (dot === -1) break;
    JWT_TAIL_RE.lastIndex = dot + 1;
    const tail = JWT_TAIL_RE.exec(s);
    if (!tail) { search = floor = dot + 1; continue; }
    let segStart = dot;
    while (segStart > floor && isJwtChar(s.charCodeAt(segStart - 1))) segStart--;
    const hm = JWT_HEAD_RE.exec(s.slice(segStart, dot));
    if (!hm) { search = floor = dot + 1; continue; }
    const end = dot + 1 + tail[0].length;
    addSpan(segStart + hm.index, end);
    search = floor = end;
  }
}

function collectUrlUserinfoSpans(s, addSpan, mask) {
  if (!s.includes("://") || !s.includes("@")) return;
  URL_SCHEME_RE.lastIndex = 0;
  for (let m; (m = URL_SCHEME_RE.exec(s)) !== null; ) {
    const authStart = m.index + m[0].length;
    let lastAt = -1, sawColon = false;
    for (let i = authStart; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (c === 47 || isWsAt(s, i)) break;
      if (c === 64) { lastAt = i; continue; }
      if (c === 58) { sawColon = true; continue; }
      if (!sawColon && (c === 63 || c === 35 || c === 34 || c === 39 || c === 96 || c === 60 || c === 62 || c === 44 || c === 59 || c === 125)) break;
    }
    if (lastAt > authStart && !isPlaceholderValue(s.slice(authStart, lastAt), mask)) addSpan(authStart, lastAt);
  }
}

function collectRegexSpans(s, re, addSpan, mask, { commandMode = false } = {}) {
  re.lastIndex = 0;
  for (let m; (m = re.exec(s)) !== null; ) {
    if (!m[0].length || isPlaceholderValue(m[0], mask)) continue;
    // In commandMode, skip hyphenated identifiers like `my-sk-1234567890` where `sk-`/`pk-`/`rk-` follows `<alnum>-`.
    if (commandMode && m.index >= 2 && s.charCodeAt(m.index - 1) === 45 && /[A-Za-z0-9]/.test(s[m.index - 2]) && /^(?:sk|pk|rk)[-_]/.test(m[0])) continue;
    addSpan(m.index, m.index + m[0].length);
  }
}

function collectAuthHeaderSpans(s, addSpan, mask, { commandMode = false, lineCache = null } = {}) {
  const sq = { pos: 0, quote: "", bs: 0 };
  let maxBareEnd = -1;
  AUTH_HEADER_PREFIX_RE.lastIndex = 0;
  for (let m; (m = AUTH_HEADER_PREFIX_RE.exec(s)) !== null; ) {
    const valStart = m.index + m[1].length;
    if (valStart < maxBareEnd) continue;
    const encQuote = enclosingQuoteFor(s, m.index, sq, commandMode);
    const parsed = readValue(s, valStart, { wholeWord: true, encQuote, lineCache, commandMode, mask });
    if (parsed && addValueSpans(addSpan, parsed, mask) && !parsed.quoted && !encQuote && parsed.innerEnd > maxBareEnd) maxBareEnd = parsed.innerEnd;
  }
}

function collectFlagSpans(s, addSpan, mask, { commandMode = false, lineCache = null } = {}) {
  const bt = { pos: 0, odd: false, bs: 0 };
  const sq = { pos: 0, quote: "", bs: 0 };
  let maxBareEnd = -1;
  FLAG_RE.lastIndex = 0;
  for (let m; (m = FLAG_RE.exec(s)) !== null; ) {
    const afterFlag = m.index + m[0].length;
    if (afterFlag >= s.length) continue;
    const ch = s[afterFlag], encQuote = enclosingQuoteFor(s, m.index, sq, commandMode);
    if (ch === "=" || isWsAt(s, afterFlag)) {
      const valStart = ch === "=" ? afterFlag + 1 : skipWsForward(s, afterFlag);
      if (valStart >= s.length || (ch === "=" ? isWsAt(s, valStart) : s[valStart] === "-") || valStart < maxBareEnd) continue;
      if (s[valStart] === "`") advanceBacktickState(s, bt, valStart);
      const parsed = readValue(s, valStart, { wholeWord: true, encQuote, backtickOpen: bt.odd, lineCache, commandMode, mask });
      if (parsed && addValueSpans(addSpan, parsed, mask, { stripQuotes: commandMode, s, encQuote }) && !parsed.quoted && !encQuote && parsed.innerEnd > maxBareEnd) maxBareEnd = parsed.innerEnd;
      continue;
    }
    const closeQr = readQuoteRun(s, afterFlag);
    if (closeQr && encQuote === closeQr.raw) {
      const i = skipWsForward(s, afterFlag + closeQr.len);
      if (i < s.length && s.charCodeAt(i) === 44) {
        const valStart = skipWsForward(s, i + 1);
        if (readQuoteRun(s, valStart)) {
          const parsed = readValue(s, valStart, { wholeWord: false, lineCache, commandMode, mask });
          if (parsed) addValueSpans(addSpan, parsed, mask);
        }
      }
    }
  }
}

function collectLoginShortPassSpans(s, addSpan, mask, { commandMode = false, lineCache = null } = {}) {
  if (!s.includes("-p")) return;
  let cursor = 0;
  LOGIN_CMD_RE.lastIndex = 0;
  for (let m; (m = LOGIN_CMD_RE.exec(s)) !== null; ) {
    if (m.index < cursor) continue;
    const encQuote = findEnclosingQuote(s, m.index);
    const limit = lineEndFrom(s, m.index + m[0].length, lineCache);
    let i = m.index + m[0].length, q = "";
    while (i < limit) {
      const ch = s[i];
      if (encQuote && !q && s.startsWith(encQuote, i)) break;
      if (!q && (ch === ";" || ch === "|" || ch === "&")) break;
      if (ch === "\\" && q !== "'") { i += 2; continue; }
      if (q) { if (ch === q) q = ""; i++; continue; }
      if (ch === '"' || ch === "'") { q = ch; i++; continue; }
      if (ch === "-" && i + 1 < limit && s[i + 1] === "p" && (i === 0 || isWsAt(s, i - 1) || isQuoteChar(s.charCodeAt(i - 1)))) {
        const after = i + 2;
        if (after < limit && (s[after] === "=" || isWsAt(s, after))) {
          const valStart = s[after] === "=" ? after + 1 : skipWsForward(s, after);
          if (valStart < limit && (s[after] === "=" ? !isWsAt(s, valStart) : s[valStart] !== "-")) {
            const parsed = readValue(s, valStart, { wholeWord: true, encQuote, lineCache, commandMode, mask });
            if (parsed) {
              addValueSpans(addSpan, parsed, mask, { stripQuotes: commandMode, s, encQuote });
              i = parsed.gluedEnd;
              continue;
            }
          }
        }
      }
      i++;
    }
    cursor = i;
  }
}

function collectCookieSpans(s, addSpan, mask, { commandMode = false, lineCache = null } = {}) {
  for (const re of [SET_COOKIE_HEADER_RE, COOKIE_HEADER_RE]) {
    const sq = { pos: 0, quote: "", bs: 0 };
    let maxEnd = -1;
    re.lastIndex = 0;
    for (let m; (m = re.exec(s)) !== null; ) {
      const start = m.index + m[1].length;
      if (start < maxEnd) continue;
      let end = lineEndFrom(s, start, lineCache);
      if (commandMode) {
        const encQuote = enclosingQuoteFor(s, m.index, sq, commandMode);
        if (encQuote) {
          const cq = findClosingQuote(s, start, end, encQuote, { shellSingle: true });
          if (cq && (cq.closeEnd >= end || isWsAt(s, cq.closeEnd) || isHardDelim(s.charCodeAt(cq.closeEnd)))) end = cq.closeStart;
        }
      }
      if (end > start && !isPlaceholderValue(s.slice(start, end), mask)) {
        addSpan(start, end);
        if (end > maxEnd) maxEnd = end;
      }
    }
  }
}

function collectStandaloneAuthSpans(s, addSpan, mask, { alwaysMaskBearer = false, commandMode = false, lineCache = null } = {}) {
  STANDALONE_AUTH_PREFIX_RE.lastIndex = 0;
  for (let m; (m = STANDALONE_AUTH_PREFIX_RE.exec(s)) !== null; ) {
    const scheme = m[1], valStart = m.index + m[0].length;
    if (valStart >= s.length) continue;
    const parsed = readValue(s, valStart, { wholeWord: false, lineCache, mask });
    if (!parsed) continue;
    if (commandMode && !parsed.quoted && parsed.innerEnd < s.length && isQuoteChar(s.charCodeAt(parsed.innerEnd))) {
      let b = parsed.innerEnd;
      while (b > parsed.innerStart && s.charCodeAt(b - 1) === 92) b--;
      if (((parsed.innerEnd - b) & 1) === 1) {
        parsed.innerEnd = b; parsed.closeStart = b; parsed.closeEnd = b; parsed.gluedEnd = b;
        parsed.inner = s.slice(parsed.innerStart, b);
      }
    }
    if ((alwaysMaskBearer && scheme.toLowerCase() === "bearer") || isAuthCredential(scheme, parsed.inner, mask) || (parsed.glued && isAuthCredential(scheme, parsed.inner + parsed.glued, mask))) {
      addValueSpans(addSpan, parsed, mask);
    }
  }
}

function collectQuerySpans(s, addSpan, mask) {
  if (!s.includes("?")) return;
  const qs = { pos: 0, lastQ: -1, lastWs: -1 };
  const queryCache = { rawEnd: -1 };
  let maxQueryMaskedEnd = -1;
  QUERY_RE.lastIndex = 0;
  for (let m; (m = QUERY_RE.exec(s)) !== null; ) {
    const [, sep, key] = m;
    const isExplicit = isExplicitSecretKey(key);
    const isPass = !isExplicit && QUERY_PASSWORD_KEY_RE.test(key);
    const isShort = !isExplicit && !isPass && QUERY_SHORT_KEY_RE.test(key);
    if (!isExplicit && !isPass && !isShort) continue;
    advanceQueryState(s, qs, m.index);
    if (sep === "&" && qs.lastQ <= qs.lastWs) continue;
    const valStart = m.index + m[0].length;
    if (valStart < maxQueryMaskedEnd && !readQuoteRun(s, valStart)) continue;
    const parsed = readValue(s, valStart, { queryParam: true, queryCache, mask });
    if (!parsed || isPlaceholderValue(parsed.inner, mask)) continue;
    const maskIt = isExplicit
      ? !(NUMERIC_TOKEN_RE.test(key) && /^\d+$/.test(parsed.inner))
      : isPass
        ? !NON_CREDENTIAL_WORDS.has(parsed.inner.toLowerCase())
        : isQueryShortCredential(key, parsed.inner, mask);
    if (maskIt) {
      addSpan(parsed.innerStart, parsed.innerEnd);
      if (!parsed.quoted && parsed.innerEnd > maxQueryMaskedEnd) maxQueryMaskedEnd = parsed.innerEnd;
    }
  }
}

function collectKvSpans(s, addSpan, mask, { stderrMode = false, commandMode = false, rewrites = null, lineCache = null } = {}) {
  const qs = { pos: 0, lastQ: -1, lastWs: -1 }, bt = { pos: 0, odd: false, bs: 0 };
  const sq = { pos: 0, quote: "", bs: 0 };
  const queryCache = { rawEnd: -1 };
  let maxBareEnd = -1, maxQueryMaskedEnd = -1;
  KV_KEY_RE.lastIndex = 0;
  for (let m; (m = KV_KEY_RE.exec(s)) !== null; ) {
    const [prefix, key, sep] = m, keyStart = m.index, valStart = keyStart + prefix.length;
    let qStart = keyStart;
    if (keyStart > 0 && isQuoteChar(s.charCodeAt(keyStart - 1))) {
      qStart = keyStart - 1;
      while (qStart > 0 && s.charCodeAt(qStart - 1) === 92) qStart--;
    }
    const open = s.slice(qStart, keyStart);
    if (commandMode && !open && keyStart > 0 && (s.charCodeAt(keyStart - 1) === 47 || s.charCodeAt(keyStart - 1) === 92)) continue;
    const isEq = KV_EQ_SEP_RE.test(sep), isColon = !isEq && KV_COLON_SEP_RE.test(sep);
    advanceQueryState(s, qs, keyStart);
    const isQueryParam = !open && sep === "=" && keyStart > 0 && (s[keyStart - 1] === "?" || (s[keyStart - 1] === "&" && qs.lastQ > qs.lastWs));
    if (!isQueryParam && valStart < maxBareEnd) continue;
    if (isQueryParam && valStart < maxQueryMaskedEnd && !readQuoteRun(s, valStart)) continue;

    const isExplicit = !stderrMode && (isExplicitSecretKey(key) || isEnvSecretAssignment(key, sep));
    const isShort = !stderrMode && !isExplicit && SHORT_SECRET_KEY_RE.test(key);
    if (stderrMode ? !isStderrSecretKey(key, isEq) : (!isExplicit && !isShort)) continue;

    if (valStart < s.length && s[valStart] === "`") advanceBacktickState(s, bt, valStart);
    const encQuote = (commandMode || !open) && isEq ? enclosingQuoteFor(s, keyStart, sq, commandMode) : "";
    const wholeWord = !isQueryParam && (stderrMode || isEq);
    const parsed = readValue(s, valStart, { wholeWord, queryParam: isQueryParam, encQuote, backtickOpen: bt.odd, queryCache: isQueryParam ? queryCache : null, lineCache, commandMode, mask });
    if (!parsed) continue;
    if (key.toLowerCase() === "authorization" && isColon && /^(?:bearer|basic|token)$/i.test(parsed.inner)) continue;

    const keyQuoted = open.length > 0 || /^\\*["'`]/.test(sep);
    if (stderrMode) {
      if (isPlaceholderValue(parsed.inner, mask) && (!parsed.glued || isPlaceholderValue(parsed.glued, mask))) continue;
      if (STDERR_NUMERIC_FIELD_RE.test(key) && /^\d+$/.test(parsed.inner)) continue;
      if (isColon && !keyQuoted && !parsed.quoted && !/\d/.test(parsed.inner) && parsed.inner.length < 20) continue;
    } else {
      if (isExplicit && NUMERIC_TOKEN_RE.test(key) && /^\d+$/.test(parsed.inner.replace(/[,;)\]}]+$/, ""))) continue;
      if (isShort && !isCredentialLikeValue(parsed.inner, { quoted: parsed.quoted, mask, allowCodeExceptions: key.toLowerCase() === "code" })) continue;
    }

    const isCliFlag = keyStart >= 2 && s.charCodeAt(keyStart - 1) === 45 && s.charCodeAt(keyStart - 2) === 45;
    const afterClose = parsed.closeEnd < s.length ? s.charCodeAt(parsed.closeEnd) : 32;
    const safeStripQuotes = !parsed.quoted || (parsed.closed && parsed.gluedEnd === parsed.closeEnd && (parsed.closeEnd >= s.length || isWsAt(s, parsed.closeEnd) || afterClose === 44 || afterClose === 59 || afterClose === 41 || afterClose === 93 || afterClose === 125));
    const stripStderrQuotes = stderrMode && !isCliFlag && safeStripQuotes;
    const stripCmdQuotes = commandMode && isEq && !keyQuoted && !isCliFlag;
    if (addValueSpans(addSpan, parsed, mask, { stripQuotes: stripCmdQuotes, s, encQuote })) {
      if (wholeWord && !parsed.quoted && !encQuote && parsed.innerEnd > maxBareEnd) maxBareEnd = parsed.innerEnd;
      if (isQueryParam && !parsed.quoted && parsed.innerEnd > maxQueryMaskedEnd) maxQueryMaskedEnd = parsed.innerEnd;
      if (stripStderrQuotes && rewrites) {
        const rwStart = open.length > 0 && sep.startsWith(open) ? qStart : keyStart;
        const want = `${key}=`, prefixEnd = parsed.quoted ? parsed.innerStart : valStart;
        const hasOpen = s.slice(rwStart, prefixEnd) !== want;
        const hasClose = parsed.quoted && parsed.closed && parsed.gluedEnd === parsed.closeEnd;
        if (hasOpen && hasClose) rewrites.push([[rwStart, prefixEnd, want], [parsed.closeStart, parsed.closeEnd, ""]]);
        else if (hasOpen) rewrites.push([rwStart, prefixEnd, want]);
        else if (hasClose) rewrites.push([parsed.closeStart, parsed.closeEnd, ""]);
      }
    }
  }
}

function collectProseSpans(s, addSpan, mask, { lineCache = null } = {}) {
  PHRASE_PREFIX_RE.lastIndex = 0;
  for (let m; (m = PHRASE_PREFIX_RE.exec(s)) !== null; ) {
    const [, prefix, nounIs, nounUse] = m;
    const parsed = readValue(s, m.index + prefix.length, { wholeWord: false, lineCache, mask });
    if (!parsed) continue;
    const noun = (nounIs || nounUse || "").toLowerCase();
    const check = parsed.quoted ? parsed.inner : parsed.inner.replace(/[.,;:]+$/, "");
    const endTrim = parsed.quoted ? parsed.innerEnd : parsed.innerStart + check.length;
    if (isPlaceholderValue(check, mask) || NON_CREDENTIAL_WORDS.has(check.toLowerCase())) continue;
    if (!isCredentialLikeValue(check, { quoted: parsed.quoted, mask }) && !(parsed.glued.length > 0 && isCredentialLikeValue(parsed.glued, { mask })) && !(noun !== "key" && check.length >= 4 && !/^\d{1,3}$/.test(check))) continue;
    addSpan(parsed.innerStart, endTrim);
    if (parsed.glued && !isPlaceholderValue(parsed.glued, mask)) addSpan(parsed.closeEnd, parsed.gluedEnd);
  }
}

/** Collect all secret value [start, end) spans on the original input without modifying it. */
export function collectSecretSpans(text, { mask = "***", includePem = true, includeProse = true, stderrMode = false, commandMode = false, includeBase64 = false, rewrites = null } = {}) {
  const s = String(text ?? ""), spans = [];
  if (!s) return spans;
  const lineCache = { nlFrom: 0, nl: -1, crFrom: 0, cr: -1 };
  const addSpan = (a, b) => { if (b > a) spans.push([a, b]); };
  if (includePem) collectPemSpans(s, addSpan);
  collectUrlUserinfoSpans(s, addSpan, mask);
  collectAuthHeaderSpans(s, addSpan, mask, { commandMode, lineCache });
  collectFlagSpans(s, addSpan, mask, { commandMode, lineCache });
  if (commandMode) collectLoginShortPassSpans(s, addSpan, mask, { commandMode, lineCache });
  collectCookieSpans(s, addSpan, mask, { commandMode, lineCache });
  collectStandaloneAuthSpans(s, addSpan, mask, { alwaysMaskBearer: stderrMode, commandMode, lineCache });
  collectJwtSpans(s, addSpan);
  collectRegexSpans(s, TOKEN_PREFIX_RE, addSpan, mask, { commandMode });
  collectQuerySpans(s, addSpan, mask);
  collectKvSpans(s, addSpan, mask, { stderrMode, commandMode, rewrites, lineCache });
  if (includeProse) collectProseSpans(s, addSpan, mask, { lineCache });
  if (includeBase64) collectRegexSpans(s, B64_RE, addSpan, mask);
  return spans;
}

/** Merge overlapping/touching secret spans and replace once; optional cosmetic rewrites apply only outside secret spans. */
export function applySpans(text, spans, mask, rewrites = null) {
  const s = String(text ?? "");
  if (!spans.length) return s;
  spans.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged = [];
  let [curStart, curEnd] = spans[0];
  for (let i = 1; i < spans.length; i++) {
    const [start, end] = spans[i];
    if (start <= curEnd) { if (end > curEnd) curEnd = end; }
    else { merged.push([curStart, curEnd]); curStart = start; curEnd = end; }
  }
  merged.push([curStart, curEnd]);
  const ops = merged.map(([start, end]) => [start, end, mask]);
  if (rewrites && rewrites.length) {
    const overlaps = (rs, re) => {
      if (re <= rs) return false;
      let lo = 0, hi = merged.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (merged[mid][1] <= rs) lo = mid + 1;
        else if (merged[mid][0] >= re) hi = mid - 1;
        else return true;
      }
      return false;
    };
    for (const rw of rewrites) {
      if (Array.isArray(rw[0])) {
        if (!rw.some(([rs, re]) => overlaps(rs, re))) for (const item of rw) ops.push(item);
      } else if (!overlaps(rw[0], rw[1])) ops.push(rw);
    }
    ops.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  }
  let out = "", cursor = 0;
  for (const [start, end, repl] of ops) {
    if (start < cursor) continue;
    out += s.slice(cursor, start) + repl;
    cursor = end;
  }
  return out + s.slice(cursor);
}

export const maskPemBlocks = (text, { mask = "***" } = {}) => { const s = String(text ?? ""), sp = []; collectPemSpans(s, (a, b) => { if (b > a) sp.push([a, b]); }); return applySpans(s, sp, mask); };
export const redactJwt = (str, mask = "***") => { const s = String(str ?? ""), sp = []; collectJwtSpans(s, (a, b) => { if (b > a) sp.push([a, b]); }); return applySpans(s, sp, mask); };
export const redactAuthHeaders = (text, mask) => { const s = String(text ?? ""), sp = []; collectAuthHeaderSpans(s, (a, b) => { if (b > a) sp.push([a, b]); }, mask); return applySpans(s, sp, mask); };
export const redactFlagSecrets = (text, mask) => { const s = String(text ?? ""), sp = []; collectFlagSpans(s, (a, b) => { if (b > a) sp.push([a, b]); }, mask); return applySpans(s, sp, mask); };

/** Legacy compatibility wrapper around the single value reader. */
export function readKvValue(text, valStart, mask, { queryParam = false, wholeWord = false, stopAtQuote = "" } = {}) {
  const parsed = readValue(String(text ?? ""), valStart, { queryParam, wholeWord, encQuote: stopAtQuote });
  if (!parsed) return null;
  return {
    val: text.slice(valStart, parsed.gluedEnd),
    inner: parsed.inner,
    quoted: parsed.quoted,
    masked: parsed.quoted ? `${parsed.opener}${mask}${parsed.closed ? parsed.opener : ""}${parsed.glued ? mask : ""}` : null,
  };
}

/** Shared linear-time secret redactor: every rule finds spans on the original input; merged and replaced once. */
export function redactSecrets(text, { mask = "***", includePem = true, includeProse = true, stderrMode = false, commandMode = false, includeBase64 = false } = {}) {
  const s = String(text ?? "");
  if (!s) return "";
  const rewrites = stderrMode ? [] : null;
  return applySpans(s, collectSecretSpans(s, { mask, includePem, includeProse, stderrMode, commandMode, includeBase64, rewrites }), mask, rewrites);
}
