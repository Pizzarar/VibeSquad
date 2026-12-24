// Which recorded names of finished work only mean something to the builders. Usage and Release count those, but do not list
// them by that name.
const PRODUCT_NAMES_RE = /\b(?:VibeSquad|OpenCode|DeepSeek|GitHub|YouTube|PayPal|JavaScript)\b/g;
// "X1b", "u3b", "W2-3", "B4+B5", "1212i"
const CODE_RE = /(?:^|[\s(/+-])(?:[a-z]{1,4}-?\d+[a-z]?\d*|\d{4,}[a-z]?)(?=$|[\s).,:/+-])/i;
// a_b, camelCase, --flag, a path, a=b, an address
const IDENTIFIER_RE = /\w_\w|[a-z][A-Z]|(?:^|\s)--?[a-z]|\w\/\w|=|\d+\.\d+\.\d+|\w\(\)/;
const WORD_RE = /\b(?:tier [a-c]|unnamed work|cli|mcp|acp|sse|hmac|api|sha|env|https?|vs|verdicts?|reviewers?|review|writers?|spawns?|worktrees?|merged?|merges|push|commits?|branch|git|gates?|pools?|ladders?|rungs?|routes?|routing|router|lanes?|squads?|registry|suites?|tests?|hermetic|sweeps?|digests?|tokens?|auth|loopback|runner|daemon|server|hooks?|stamps?|ledger|idempotent|relay|ack|adoption|handoff|probe|pins?|srcdoc|sandboxed|crunch|overlap|leads?|variant|accounting|receipts)\b/i;

export function isBuilderName(name: string): boolean {
  const text = name.replace(PRODUCT_NAMES_RE, "");
  return CODE_RE.test(text) || IDENTIFIER_RE.test(text) || WORD_RE.test(text);
}
