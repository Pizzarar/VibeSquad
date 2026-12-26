export const MODEL_UNAVAILABLE_RE = /\bmodel unavailable: [\w.-]+ does not offer "[^"\r\n]+"/i;
export const REGION_BLOCKED_RE = /hosted outside (?:europe|the united states)|allow models hosted in china|\bregion[- ](?:gate(?:d)?|blocked)\b/i;

// A pure-number value of a count/limit field (max_tokens: 4096, input_tokens=120) is not a secret; password/secret/key/token VALUES still are.
const NUMERIC_FIELD_RE = /tokens$|(?:^|_)(?:max|min|num|count|limit|size|length|total)(?:_|$)/i;
// Token-like strings out of agent stderr before it is quoted in an error (Bearer, sk-, *_TOKEN/KEY/SECRET= values, JWTs, long base64).
export function redactStderr(line) {
  return String(line)
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    // NAME=value, NAME: value and quoted JSON ("access_token":"abc"). A bare `:` followed by a plain word is ordinary error text
    // ("invalid api_key: missing"): only a value with a digit, 20+ chars, or in quotes is redacted there; `=` always is.
    .replace(/["']?\b([A-Za-z0-9_]*(?:TOKEN|KEY|SECRET|PASSWORD)[A-Za-z0-9_]*)(["']?)\s*([=:])\s*(["']?)([^\s"',}]+)["']?/gi,
      (all, name, nq, sep, vq, val) => (NUMERIC_FIELD_RE.test(name) && /^\d+$/.test(val) ? all : sep === '=' || nq || vq || /\d/.test(val) || val.length >= 20 ? `${name}=[redacted]` : all))
    .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, '[redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g, '[redacted]')
    .replace(/\b[A-Za-z0-9+/_-]{40,}={0,2}/g, '[redacted]');
}

// Redact each line before joining and clipping so a tail cut can never leave a secret fragment.
export function formatStderrTail(lines, maxChars = 600) {
  if (!Array.isArray(lines) || !lines.length) return '';
  return lines.map((l) => String(l ?? '').trim()).filter(Boolean).map(redactStderr).join(' | ').slice(-maxChars);
}
