// B4: a binding code review names a tip or base..tip, a plan review names plan:<SHA-256>.
// A digest can display older formats, but cannot supply a missing verdict or change its outcome.
// Keep the prefix parser for historical logs and reviewer stamps. Only a complete typed line from the reviewer can authorize
// a PASS: numeric `PASS H/M/L` or `C/H/M/L`, or the idea-2827 `crit=N major=N minor=N [low=N]` form, plus a target (see
// reviewVerdict below).
import { LEGACY_PROFILE_ROLES, legacyProfileRole } from "./legacy-profile-roles.mjs";
import { LEGACY_PROFILE_ALIASES } from "./profile-aliases.mjs";
import { DEFAULT_REVIEW_FAMILY, canonicalFamily, familyOfProviderModel } from "./provider-registry.mjs";
import { FINDING_CATEGORIES, pairReviewWriters } from "./review-rule.mjs";
import { coalesceReplies } from "./reply-coalesce.mjs";

/** Hook-only spawn label carrying cross-line / self / waived / pair review admission provenance. */
export const CROSS_LABEL = "vs.claude-cross";

/** Only explicit self, pair or owner-waived stamps change the legacy cross mode. */
const parseCrossMode = (mode) => (mode === "waived" || mode === "self" || mode === "pair" ? mode : "cross");

/**
 * Parse a `vs.claude-cross` label value (shared by review-writer.mjs and verdict.mjs).
 * Returns null when invalid or when `family=` names no known family (fail closed).
 */
export function parseCrossStamp(raw) {
  const out = {};
  for (const tok of String(raw ?? "").replace(/[\x00-\x1f\x7f]+/g, " ").trim().split(/\s+/)) {
    const i = tok.indexOf("=");
    if (i > 0) out[tok.slice(0, i)] = tok.slice(i + 1);
  }
  if (!out.reviewer || !out.branch) return null;
  if (out.family !== undefined && !canonicalFamily(out.family)) return null;
  return {
    family: canonicalFamily(out.family) || DEFAULT_REVIEW_FAMILY,
    reviewer: out.reviewer,
    mode: parseCrossMode(out.mode),
    model: out.model === "?" ? "" : out.model ?? "",
    writers: String(out.writers ?? "").split("+").filter((w) => w && w !== "?"),
    scope: out.scope ?? "",
    branch: out.branch,
    tip: out.tip ?? "",
  };
}
/** rn-f1a71bf4c7cd M1: the one emphasis-marker set. A PASS line accepts each character doubled (bold `**` / `__`); the FAIL-attempt
 * check accepts each one single or doubled, so every wrapper a PASS accepts is also a FAIL attempt, for asterisks and underscores alike. */
export const EMPHASIS_CHARS = Object.freeze(["*", "_"]);
const reEsc = (c) => c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const BOLD_MARK = `(?:${EMPHASIS_CHARS.map((c) => reEsc(c + c)).join("|")})`;
const BOLD = BOLD_MARK + "?";
/** Any marker the FAIL-attempt check tolerates: a superset of BOLD_MARK (up to 3 chars for bold-italic `***`/`___`). */
const EMPH_MARK = `(?:${EMPHASIS_CHARS.map((c) => `${reEsc(c)}{1,3}`).join("|")})`;
/** The bold-tolerant verdict prefix, shared with agent-duties / watch-sets: `VERDICT:`, `**VERDICT:**`, `VERDICT: **…**` (matches empty). */
// rn-41e0d915d4a8 M2: an optional marker owns the whitespace run after it (`(?:**[ \\t]*)?`), never `[ \\t]*(?:**)?[ \\t]*`, so
// each whitespace run is consumed once and a long near-miss line cannot backtrack polynomially. Callers put `[ \\t]*` first.
const verdictPrefix = (mark) => `(?:${mark}[ \\t]*)?(?:VERDICT[ \\t]*:[ \\t]*(?:${mark}[ \\t]*)?)?`;
export const VERDICT_PREFIX_SRC = verdictPrefix(BOLD_MARK);
const ci = (word) => [...word].map((c) => `[${c.toUpperCase()}${c.toLowerCase()}]`).join("");
/** idea-3627/3558: a markdown line lead before a verdict: a list marker (`-`, `*`, `+`, `1.`, `1)`) or a heading (`##`),
 * followed by whitespace (so a bold `**` is never read as a list marker). The PASS parse and the FAIL-attempt check share it,
 * so every lead a PASS may carry also makes a FAIL attempt. A `>` quote is not a lead: it quotes an earlier round (idea-2804). */
const LEAD_SRC = "(?:(?:[-*+]|\\d{1,3}[.)]|#{1,6})[ \\t]+)?";
/** idea-3627: the verdict-line prefix: LEAD_SRC, then the bold-tolerant `VERDICT:` label in any case (`**Verdict:** PASS`). */
const linePrefix = (mark) => LEAD_SRC + `(?:${mark}[ \\t]*)?(?:${ci("verdict")}[ \\t]*:[ \\t]*(?:${mark}[ \\t]*)?)?`;
const LINE_PREFIX_SRC = linePrefix(BOLD_MARK);
// Consume the entire target. Never read the base of a malformed range as a reviewed tip.
const SHA_SRC = "(?:[0-9a-f]{7,40}|[0-9a-f]{64})";
// Historical scorecard entries end the verdict sentence with a period. Look
// past it only at a sentence boundary. COMPLETE_LINE_RE still rejects suffixes.
const TARGET_SRC = "(?:" + SHA_SRC + "(?:\\.\\." + SHA_SRC + ")?|plan:[0-9a-f]{64})(?=$|\\s|\\*\\*|__|\\.(?=\\s|$))";
/** A single repo-relative path segment (idea-382): starts and ends with `[A-Za-z0-9]`, with `[A-Za-z0-9._-]` in between.
 * Rejects `.`/`..` segments, a leading `/`, a drive letter or scheme (`:` is not in the class), and a trailing `_`/`.`/`-`. */
const PATH_SEG = "[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?";
const REPO_PATH = PATH_SEG + "(?:/" + PATH_SEG + ")*";
/** A docs target in the sha slot (idea-382): an optional `docs:` prefix + a repo-relative path ending in `.md`
 * (e.g. `docs:docs/lanes/perfection/EXP3.md`, or bare `EXP3.md` / `docs/lanes/x/SPEC.md`). Both forms end in `.md`
 * so a truncated token like `docs:my file.md` never parses. DOCS_SRC is tried before SHA_SRC so a 7-40-hex-stem
 * `.md` file (e.g. `deadbeef.md`) is a docs target, not a sha. */
const DOCS_SRC = "(?:docs:)?" + REPO_PATH + "\\.md";
/** The docs token must not run on into an extension (`foo.mdx`), a scheme/drive (`://`), or a path tail (`/`).
 * Bold markers (`__`/`**`) after the token are left in place, not swallowed. */
const DOCS_BOUNDARY = "(?![A-Za-z0-9.:/])";
const VERDICT_CORE = "(PASS|FAIL)[ \\t]+(\\d+\\/\\d+\\/\\d+(?:\\/\\d+)?|[HhMmLl])[ \\t]+(" + DOCS_SRC + DOCS_BOUNDARY + "|" + TARGET_SRC + ")";
const VERDICT_LINE_SRC = `^[ \\t]*${LINE_PREFIX_SRC}${VERDICT_CORE}`;
/** Prefix for display, including old stamped digest lines. */
const LINE_PARSE_RE = new RegExp(VERDICT_LINE_SRC);
// idea-3193: one optional full-sha twin may follow a bare short tip (`PASS 0/0/0 <short> <full>`); parseVerdictLine checks
// that the twin starts with the short sha and gates on the twin.
const TWIN_SRC = "(?:[ \\t]+[0-9a-f]{7,64})?";
const COMPLETE_LINE_RE = new RegExp(VERDICT_LINE_SRC + TWIN_SRC + BOLD + "[ \\t]*$");
/** idea-3193: the twin token after a verdict target (group 1), up to an optional closing bold marker and the line end. */
const TWIN_RE = new RegExp("^[ \\t]+([0-9a-f]{7,64})(?=" + BOLD + "[ \\t]*$)");
// idea-2827: the key=value count form cheap tiers write (`VERDICT PASS crit=0 major=0 minor=1 <tip>`, rn-a41bb0c6fe01).
// Keys map by name onto C/H/M/L: crit=C, major=H, minor=M, low=L (absent low = 0), so it folds like the 4-count form.
// Words are case-insensitive, the VERDICT prefix may omit its colon, and pairs are separated by spaces or commas. Hex stays
// lowercase-only (no `i` flag) so a target compares exactly as the numeric form's does. Key validation lives in kvCounts.
const KV_SEP = "(?:[ \\t]*,[ \\t]*|[ \\t]+)";
const KV_PAIR = `(?:${ci("crit")}|${ci("major")}|${ci("minor")}|${ci("low")})=\\d+`;
const kvPrefix = (mark, lead = LEAD_SRC) => lead + `(?:${mark}[ \\t]*)?(?:${ci("verdict")}(?:[ \\t]*:[ \\t]*|[ \\t]+)(?:${mark}[ \\t]*)?)?`;
const KV_PREFIX_SRC = kvPrefix(BOLD_MARK);
const KV_HEAD_SRC = `^[ \\t]*${KV_PREFIX_SRC}(${ci("pass")}|${ci("fail")})(?:[ \\t]*[,:][ \\t]*|[ \\t]+)(${KV_PAIR}(?:${KV_SEP}${KV_PAIR}){2,3})`;
const KV_LINE_SRC = KV_HEAD_SRC + KV_SEP + "(" + DOCS_SRC + DOCS_BOUNDARY + "|" + TARGET_SRC + ")";
const KV_PARSE_RE = new RegExp(KV_LINE_SRC);
const KV_COMPLETE_RE = new RegExp(KV_LINE_SRC + BOLD + "[ \\t]*$");
/** A key=value verdict with no target (the rn-a41bb0c6fe01 shape): never a verdict, only a clearer NO-VERDICT reason. */
const KV_TIPLESS_RE = new RegExp(KV_HEAD_SRC + "[ \\t]*(?:" + BOLD_MARK + "[ \\t]*)?$");
// rn-f1a71bf4c7cd M1: FAIL may run straight into a closing marker (`__FAIL__`): a marker, not a word character, ends the word.
// idea-3848 (Solid498 M1/L1): only the fixed lowercase English compounds (`-closed`, `-safe`, `-open`, `-fast`, `-soft`,
// `-over`, `-back`) exempt a hyphenated Fail-* prose/heading from being a FAIL attempt, so `FAIL-high: ...`, `FAIL-H/M/L`,
// and `FAIL-Closed: ...` still block. Consume 1–3 emphasis chars atomically (`{1,3}(?!...)`) so `**FAIL**-closed` and
// `***FAIL***-closed` cannot backtrack and leave a trailing `*` as the word boundary.
// idea-3906 (Solid506 M1, Solid692 H1/M1, Solid696 H1/H2/M1): the fallback only refuses an emphasis marker when a valid 1–3 char
// identical run is immediately followed by an exempt lowercase compound (`***FAIL***-closed`, `___FAIL___-closed`). Malformed/mixed
// runs (`FAIL*1`, `**FAIL**_x`, `FAIL****:`, `_**FAIL**_`, `__FAIL__1`, `FAIL____:`, `____FAIL____`) still block, while single-
// underscore snake_case identifiers (`FAIL_CODE`, `FAIL_ON_ERROR=1`, `TEST_FAIL_1`) stay prose unless an opening emphasis marker
// sits directly before `FAIL` (`_FAIL_1`, `### Verdict: _FAIL_1`, `__FAIL_1__`).
// Solid705 H1: an opening emphasis marker separated from `FAIL` by horizontal whitespace (`*** fail 1/0/0`, `___ fail ___`)
// still blocks via `FAIL_END` (keeping spaced identifiers like `*** FAIL_CODE ***` and `### **Verdict: ** FAIL_CODE` prose).
const EMPH_RUN = `[${EMPHASIS_CHARS.map(reEsc).join("")}]+`;
const EMPH_MARK_ATOMIC = `(?:${EMPHASIS_CHARS.map((c) => { const e = reEsc(c); return `${e}{1,3}(?!${e})`; }).join("|")})`;
const FAIL_COMPOUND_RE = "-(?:closed|safe|open|fast|soft|over|back)(?![A-Za-z0-9_])";
const NOT_WORD_OR_HYPHEN_COMPOUND = `(?![A-Za-z0-9_]|${FAIL_COMPOUND_RE})`;
const FAIL_END = `(?!${EMPH_MARK_ATOMIC}${FAIL_COMPOUND_RE})(?:_(?![A-Za-z0-9])|${NOT_WORD_OR_HYPHEN_COMPOUND})`;
const FAIL_END_EMPH = `(?!${EMPH_MARK_ATOMIC}${FAIL_COMPOUND_RE})(?:_|${NOT_WORD_OR_HYPHEN_COMPOUND})`;
const FAIL_TOKEN = `(?:${EMPH_RUN}${ci("fail")}${FAIL_END_EMPH}|(?:${EMPH_RUN}[ \\t]+)?${ci("fail")}${FAIL_END})`;
// Solid696 H2 / Solid700 M1: a `Verdict:` label may close emphasis before or after the colon (`**Verdict**:`, `**Verdict:**`).
// When it opens with emphasis (`(${EMPH_RUN})`), match that same run after `:` (forbidding fallback when `\1` sits at `:`) so
// `**Verdict:**FAIL_CODE` never misreads the label's closing `**` as opening emphasis on `FAIL_CODE`, while `**Verdict:**FAIL`,
// `**Verdict:** **FAIL**`, `**Verdict:**_FAIL_1`, and `**Verdict:****FAIL**` still block. When unemphasized, keep `Verdict: **FAIL**`.
// Note: each regex using `VERDICT_LABEL_COLON_SRC` / `KV_VERDICT_AFTER` must have `\1` as its sole capturing group.
const VERDICT_LABEL_COLON_SRC = `(?:(${EMPH_RUN})[ \\t]*${ci("verdict")}(?:${EMPH_RUN}[ \\t]*:[ \\t]*|[ \\t]*:(?:\\1[ \\t]*|(?!\\1)[ \\t]*))|${ci("verdict")}(?:${EMPH_RUN})?[ \\t]*:[ \\t]*)`;
const FAIL_ATTEMPT_RE = new RegExp(`^[ \\t]*(?:${VERDICT_LABEL_COLON_SRC}|(?:${EMPH_RUN}[ \\t]+)?)${FAIL_TOKEN}`);
// idea-3627/3558: behind a markdown lead (LEAD_SRC, non-empty) a FAIL is an attempt when it is verdict-shaped: after a
// `VERDICT:` label, or followed by counts, a key=value count, a letter severity and sha, a sha, or nothing. A findings
// bullet such as `- fail-closed when ...` stays prose.
// Solid696 M1: use `[ \t]*(?:[.!][ \t]*)?$` (never `[ \t]*[.!]?[ \t]*$`) so trailing whitespace cannot split quadratically.
// Solid703 H1: also match `FAIL_TOKEN` with optional trailing `EMPH_RUN` directly before `LEAD_FAIL_TAIL`, so emphasized
// heading/list verdicts whose counts touch the closing marker (`### _FAIL_1/0/0 abc1234`, `- _FAIL_1/0/0 abc1234`,
// `### **FAIL**1/0/0 abc1234`) block while unemphasized snake_case (`### FAIL_CODE`, `### FAIL_1/0/0`) stays prose.
const LEAD_FAIL_TAIL = `(?:\\d+\\/\\d|[A-Za-z]+=\\d|[HhMmLl][ \\t]+[0-9a-fA-F]{7}|[0-9a-fA-F]{7,}\\b)`;
const LEAD_FAIL_ATTEMPT_RE = new RegExp("^[ \\t]*(?=[-*+#\\d])" + LEAD_SRC +
  `(?:${VERDICT_LABEL_COLON_SRC}${FAIL_TOKEN}` +
  `|(?:${EMPH_RUN}[ \\t]*)?${ci("fail")}(?:${EMPH_RUN})?(?:[ \\t]*[,:][ \\t]*|[ \\t]+)${LEAD_FAIL_TAIL}` +
  `|${FAIL_TOKEN}(?:${EMPH_RUN})?${LEAD_FAIL_TAIL}` +
  `|(?:${EMPH_RUN}[ \\t]*)?${ci("fail")}(?:${EMPH_RUN})?[ \\t]*(?:[.!][ \\t]*)?$)`);
// idea-3710: a leading PASS/FAIL word label before a nested verdict (`PASS: Verdict: FAIL 0/1/0 <sha>`).
// Solid91/118 M1: closing emphasis may sit after the colon/dash (`**PASS:** Verdict: FAIL 0/1/0 <sha>`); match the opening marker
// via `\1` so `PASS: **Verdict: FAIL 0/1/0 <sha>**` keeps its balanced inner bold.
// Group 1 is the opening emphasis, group 2 the label, group 3 the nested line.
const LABELED_RE = new RegExp(`^[ \\t]*${LEAD_SRC}(${EMPH_MARK})?(PASS|FAIL)(?:${EMPH_MARK})?[ \\t]*[:\\u2013\\u2014-]\\1?[ \\t]*(\\S.*)$`, "i");
// idea-3220: a typed FAIL glued to the end of prose (`...assertion.FAIL 0/1/1 <sha>`) is not a verdict line, but it still blocks.
const GLUED_FAIL_RE = /[.!?;:)\]]FAIL[ \t]+\d+\/\d+\/\d+/;
// idea-2827: `VERDICT FAIL ...` (no colon) is a FAIL attempt too, so a tipless or garbled key=value FAIL still blocks. Only a
// verdict-shaped tail counts: any key=value / key: shaped token, recognized or not (`crit=`, `high=1`, `severity: major`,
// `plan:`), so a count clause is a FAIL attempt before its keys are validated (rn-41e0d915d4a8 M1); a known count key before a
// number (`minor 1`), a number, a letter severity before a sha, a sha, or nothing at all. The clause may follow bold, a comma,
// colon, semicolon, en/em dash, ` - ` or `(`. Prose such as `Verdict FAIL is not warranted` or `verdict fail-closed` is not an attempt.
const KV_FAIL_TAIL = `[A-Za-z][A-Za-z0-9_-]*[ \\t]*[=:]|(?:${ci("crit")}|${ci("major")}|${ci("minor")}|${ci("low")})[ \\t]*\\d|\\d|[HhMmLl][ \\t]+[0-9a-f]{7}|[0-9a-f]{7,}\\b`;
// Solid62 M3 / Solid696 H2 / Solid700 H1/M1: the `Verdict` word may close its own emphasis (`**Verdict** FAIL`, `**Verdict:**FAIL`),
// shares the label-emphasis rule above (single capture group `\1`), and uses `FAIL_TOKEN` so colonless `### Verdict _FAIL_1/0/0 abc1234`
// blocks consistently with the colon form while `### **Verdict:**FAIL_CODE` stays prose. A markdown lead counts only with `Verdict`.
// Solid703 M1: put `[ \t]*` only on the colon branch (`(?:[ \t]*:[ \t]*|[ \t]+)`), never `[ \t]*(?::[ \t]*|[ \t]+)`, so
// `### **Verdict**` + 40k spaces + `x` cannot backtrack quadratically across adjacent whitespace quantifiers.
const KV_VERDICT_AFTER = `(?:[ \\t]*:(?:\\1[ \\t]*|(?!\\1)[ \\t]*)|[ \\t]+)`;
const KV_FAIL_PREFIX_SRC = `(?:${LEAD_SRC}(?:(${EMPH_RUN})[ \\t]*${ci("verdict")}(?:${EMPH_RUN}(?:[ \\t]*:[ \\t]*|[ \\t]+)|${KV_VERDICT_AFTER})|${ci("verdict")}(?:${EMPH_RUN})?(?:[ \\t]*:[ \\t]*|[ \\t]+))|(?:${EMPH_RUN}[ \\t]+)?)`;
const KV_FAIL_ATTEMPT_RE = new RegExp("^[ \\t]*" + KV_FAIL_PREFIX_SRC + FAIL_TOKEN + `(?:${EMPH_RUN})?` +
  `(?:(?:[ \\t]*[,:;(\\u2013\\u2014][ \\t]*|[ \\t]+(?:-[ \\t]*)?)(?:${EMPH_RUN})?(?:${KV_FAIL_TAIL})|[ \\t]*\\([ \\t]*[^\\s)]|(?:[ \\t]+${EMPH_RUN})?[ \\t]*(?:[.!][ \\t]*(?:${EMPH_RUN}[ \\t]*)?)?$|${KV_FAIL_TAIL})`);
const KV_HEAD_RE = new RegExp(KV_HEAD_SRC);
/** idea-2838: the head of a numeric PASS (3 or 4 counts), with or without a target, for contradictoryPass. */
const NUMERIC_PASS_HEAD_RE = new RegExp("^[ \\t]*" + LINE_PREFIX_SRC + "PASS[ \\t]+(\\d+\\/\\d+\\/\\d+(?:\\/\\d+)?)(?![\\d/])");
/** A numeric verdict with no target (e.g. `PASS 0/0/1`): never a verdict, only a clearer NO-VERDICT reason. */
const NUMERIC_TIPLESS_RE = new RegExp("^[ \\t]*" + LINE_PREFIX_SRC + "(?:PASS|FAIL)[ \\t]+\\d+\\/\\d+\\/\\d+(?:\\/\\d+)?[ \\t]*(?:" + BOLD_MARK + "[ \\t]*)?$");
/** A verdict line anywhere in a message (multiline): the core at the start of a line, tolerating a `VERDICT:` prefix and bold,
 * or the idea-2827 key=value form. */
export const VERDICT_LINE_RE = new RegExp(`(?:${VERDICT_LINE_SRC})|(?:${KV_LINE_SRC})`, "m");
const NON_IMPLEMENTER_REVIEW_PROFILE_RE = /^Review\b/i;
/** idea-1200: a code-review profile: `Review…` / `Reviewer…` (UX Review(er) profiles are refused before this is read). */
const REVIEW_PROFILE_RE = /^Review(?:er)?\b/i;
/** "UX Review", "UX Reviewer", "UX-Review", "ux_reviewer", "UX  Review" (L1). */
const UX_REVIEWER_RE = /\bUX[\s_-]+Review(?:er)?\b/i;
const REVIEWER_TITLE_RE = /\b(?:re-?review|reviewer)\b|(?:^|[·:\s-])review(?:\s|$)/i;

/** idea-1200: a UX Review role key / normalized profile (`ux-review`, `ux-reviewer`, `UX_Reviewer`), and the `role=` of a vs.route label. */
const UX_ROLE_KEY_RE = /^ux-review(?:er)?(?:-|$)/;
const normKey = (s) => String(s ?? "").trim().toLowerCase().replace(/[\s_]+/g, "-").replace(/-{2,}/g, "-");
const routeRole = (route) => /(?:^|\s)role=(\S+)/.exec(String(route ?? ""))?.[1] ?? "";
/** Legacy roles that verify rather than build (a pre-check is neither a code reviewer nor an implementer: title fallback). */
const VERIFY_ROLES = new Set(["review", "pre-check"]);
/** idea-1200 M2/M3: implementer-side role keys, derived from the legacy role table (implement, planner, work-order, art-director,
 * art-painter, lead, brainstorm) so it can't drift from it; plus aliases of those keys a role label can carry. */
export const IMPLEMENTER_ROLE_KEYS = Object.freeze([...new Set([
  ...Object.values(LEGACY_PROFILE_ROLES).filter((r) => !VERIFY_ROLES.has(r)),
  "implementer", "buddy", "overlord", "builder", "coder",
])].sort());
const IMPLEMENTER_ROLE_SET = new Set(IMPLEMENTER_ROLE_KEYS);
/** A profile-name family: the part before " - " normalized ("Work Order - DSP" -> "work-order", "RiffBot" -> "riffbot"). */
const profileFamily = (name) => normKey(String(name).split(/\s+-\s+/)[0]);
/** idea-1200 M3: implementer profile families, derived from server/profile-aliases.mjs + the legacy role table (every old name and
 * alias whose role is not review/pre-check: "Builder - Gemini", "RiffBot", "Worker", "Coder", "Senior Reasoning - DSP", ...),
 * plus the role keys themselves (the new role labels "Implement", "Planner", "Art Director", ...). */
export const IMPLEMENTER_PROFILE_FAMILIES = Object.freeze([...new Set([
  ...IMPLEMENTER_ROLE_KEYS,
  ...Object.entries(LEGACY_PROFILE_ROLES).filter(([, r]) => !VERIFY_ROLES.has(r)).map(([n]) => profileFamily(n)),
  ...Object.entries(LEGACY_PROFILE_ALIASES).filter(([, t]) => !VERIFY_ROLES.has(LEGACY_PROFILE_ROLES[t] ?? "review")).map(([n]) => profileFamily(n)),
])].sort());
const IMPL_FAMILY_SET = new Set(IMPLEMENTER_PROFILE_FAMILIES);
const LOWER_ALIASES = new Map(Object.entries(LEGACY_PROFILE_ALIASES).map(([k, v]) => [k.toLowerCase(), v]));
/** A lead/Buddy/overlord identity role (live or retired, M2) or a digest: never a reviewer. `worker` is not refused (reviewers are workers). */
const NON_REVIEWER_IDENTITY_ROLE_RE = /^(?:(?:former|old)-)?(?:lead|brainstorm|buddy|overlord)$|^(?:retired|old|digest)$/;

/** idea-1200: "ux" | "review" | "impl" | null (unknown: pre-check, a custom name) for one profile string. */
function profileKind(profile) {
  const p = String(profile ?? "").trim();
  if (!p) return null;
  if (UX_REVIEWER_RE.test(p) || UX_ROLE_KEY_RE.test(normKey(p))) return "ux";
  const legacyName = legacyProfileRole(p)?.name ?? LOWER_ALIASES.get(p.toLowerCase()) ?? null;
  const legacyRole = legacyName ? LEGACY_PROFILE_ROLES[legacyName] : null;
  if (legacyName && UX_REVIEWER_RE.test(legacyName)) return "ux";
  if (legacyRole === "review") return "review";
  if (legacyRole && IMPLEMENTER_ROLE_SET.has(legacyRole)) return "impl";
  if (legacyRole) return null; // pre-check family
  const key = normKey(p);
  for (const f of IMPL_FAMILY_SET) if (key === f || key.startsWith(`${f}-`)) return "impl";
  if (REVIEW_PROFILE_RE.test(p)) return "review";
  return null;
}

/** Assistant evidence for just the latest review turn. A tool call separates
 * messages, not turns. Never splice two messages into a single verdict line.
 * A null result means the page may hide earlier evidence (including a FAIL). */
export function reviewTurnText(timeline) {
  const entries = Array.isArray(timeline) ? timeline : timeline?.entries ?? [];
  let start = entries.length;
  let turnId;
  while (start > 0) {
    const e = entries[start - 1];
    if ((e?.item ?? e)?.type === "user_message") break;
    if (start < entries.length && e?.turnEnd) break;
    if (turnId != null && e?.turnId != null && turnId !== e.turnId) break;
    turnId ??= e?.turnId;
    start--;
  }
  if (!start && timeline?.hasOlder) return null;
  const parts = [];
  for (const e of coalesceReplies(entries.slice(start))) {
    const item = e?.item ?? e;
    if (item?.type === "assistant_message" && item.text) parts.push(item.text);
  }
  return parts.join("\n");
}

/** The final assistant message in the latest turn (same turn bounds as reviewTurnText).
 * Returns "" if it is missing or blank so earlier mid-turn text is never quoted instead (giving NO-VERDICT). */
export function lastTurnAssistantText(timeline) {
  const entries = Array.isArray(timeline) ? timeline : timeline?.entries ?? [];
  let start = entries.length;
  let turnId;
  while (start > 0) {
    const e = entries[start - 1];
    if ((e?.item ?? e)?.type === "user_message") break;
    if (start < entries.length && e?.turnEnd) break;
    if (turnId != null && e?.turnId != null && turnId !== e.turnId) break;
    turnId ??= e?.turnId;
    start--;
  }
  const turn = coalesceReplies(entries.slice(start));
  for (let i = turn.length - 1; i >= 0; i--) {
    const item = turn[i]?.item ?? turn[i];
    if (item?.type === "assistant_message") return String(item.text ?? "").trim();
  }
  return "";
}

/** Display the first FAIL, otherwise only an unambiguous PASS. */
export function extractVerdictLine(text) {
  return effectiveVerdict(text)?.line ?? null;
}

/** Display/log parser. For ranges, hash is always the tip. Keep plan: and legacy
 * docs targets non-hex so a plan can never be mistaken for a Git commit. */
export function parseVerdictLine(line) {
  const m = LINE_PARSE_RE.exec(String(line ?? ""));
  if (!m) return parseKvVerdictLine(line);
  const verdict = m[1];
  const sev = m[2];
  const target = m[3];
  const range = target.includes("..") && !isDocsTarget(target) ? target.split("..") : null;
  // idea-3193: a twin sha after the target must be the full form of a bare short tip; the gate then checks the twin.
  const twin = TWIN_RE.exec(String(line).slice(m[0].length))?.[1] ?? null;
  const twinOk = twin !== null && !range && /^[0-9a-f]{7,64}$/.test(target) && twin.startsWith(target);
  if (twin !== null && !twinOk && verdict === "PASS") return null;
  const hash = range ? range[1] : twinOk ? twin : target;
  if (sev.includes("/")) {
    const counts = sev.split("/").map(Number);
    // idea-2408: C/H/M/L folds critical into high, so every consumer (gate, digest tag) sees the canonical H/M/L shape.
    const [high, medium, low] = counts.length === 4 ? [counts[0] + counts[1], counts[2], counts[3]] : counts;
    if (![high, medium, low].every(Number.isSafeInteger)) return null;
    // idea-2838: a PASS that reports a critical or high finding contradicts itself and is not a verdict (as the key=value
    // form, idea-2827); scanVerdicts makes it block the whole message.
    if (verdict === "PASS" && high > 0) return null;
    return { verdict, high, medium, low, severity: null, hash, ...(range && { base: range[0] }), ...(twinOk && { twin: true }) };
  }
  if (range || target.startsWith("plan:")) return null;
  return { verdict, high: null, medium: null, low: null, severity: sev.toUpperCase(), hash };
}

/** idea-2827: the `crit=N major=N minor=N [low=N]` pairs as C/H/M/L, or null. Each of crit, major and minor exactly once, low
 * at most once, in any order; an unknown or repeated key, or an unsafe count, is not a verdict. */
function kvCounts(pairs) {
  const counts = {};
  // The head regex already checked each separator (spaces, or one comma); splitting on the run stays linear (M2).
  for (const pair of String(pairs).split(/[ \t,]+/)) {
    const [key, value] = pair.toLowerCase().split("=");
    if (!["crit", "major", "minor", "low"].includes(key) || key in counts) return null;
    counts[key] = Number(value);
  }
  const { crit, major, minor, low = 0 } = counts;
  return [crit, major, minor, low, crit + major].every(Number.isSafeInteger) ? { crit, major, minor, low } : null;
}

/** idea-2827: the key=value form, folded like `PASS|FAIL C/H/M/L <target>` (H = crit + major). A PASS that reports a crit or
 * major finding contradicts itself and is not a verdict (scanVerdicts also makes it block the whole message). */
function parseKvVerdictLine(line) {
  const m = KV_PARSE_RE.exec(String(line ?? ""));
  const counts = m && kvCounts(m[2]);
  if (!counts) return null;
  const verdict = m[1].toUpperCase();
  if (verdict === "PASS" && (counts.crit || counts.major)) return null;
  const target = m[3];
  const range = target.includes("..") && !isDocsTarget(target) ? target.split("..") : null;
  return { verdict, high: counts.crit + counts.major, medium: counts.minor, low: counts.low, severity: null, hash: range ? range[1] : target, ...(range && { base: range[0] }) };
}

/** The parsed prefix of a verdict line (numeric or key=value form), for stamping. */
function verdictHead(line) {
  const s = String(line ?? "");
  const m = LINE_PARSE_RE.exec(s);
  // idea-3193: the stamp goes after a `<short> <full>` twin, so a stamped digest still names the full tip.
  if (m) return parseVerdictLine(s)?.twin ? m[0] + TWIN_RE.exec(s.slice(m[0].length))[0] : m[0];
  return parseKvVerdictLine(s) ? KV_PARSE_RE.exec(s)[0] : null;
}

/** idea-2827/2838: a PASS that reports crit/critical or major/high findings (with or without a target): the key=value form,
 * or the numeric H/M/L or C/H/M/L form (C + H > 0). */
export function contradictoryPass(line) {
  const s = String(line ?? "");
  const n = NUMERIC_PASS_HEAD_RE.exec(s);
  if (n) {
    const counts = n[1].split("/").map(Number);
    if ((counts.length === 4 ? counts[0] + counts[1] : counts[0]) > 0) return true;
    // idea-3193: a PASS naming two different commits (`PASS 0/0/0 <a> <b>`, or a twin after a range) contradicts itself.
    const m = LINE_PARSE_RE.exec(s);
    return Boolean(m && m[1] === "PASS" && TWIN_RE.test(s.slice(m[0].length)) && !parseVerdictLine(s));
  }
  const m = KV_HEAD_RE.exec(s);
  const counts = m && m[1].toUpperCase() === "PASS" && kvCounts(m[2]);
  return Boolean(counts && (counts.crit || counts.major));
}

/** idea-382: true when a parsed verdict token is a docs target (`docs:<path>` or a repo-relative `*.md` path),
 * not a hex sha. Same shape as DOCS_SRC, anchored to the whole token. */
const DOCS_TARGET_RE = new RegExp("^(?:docs:)?" + REPO_PATH + "\\.md$");
export function isDocsTarget(token) {
  return DOCS_TARGET_RE.test(String(token ?? ""));
}

/** idea-300: stamp ` reviewer=<profile>` right after the `PASS|FAIL H/M/L <hash>` prefix of a verdict line. The gate still
 * parses the prefix (the stamp is trailing); the line is unchanged when there is no profile or no verdict prefix. */
function stampReviewer(line, profile) {
  const p = String(profile ?? "").trim();
  if (!p) return line;
  const head = verdictHead(line);
  if (!head) return line;
  return `${head} reviewer=${p}${line.slice(head.length)}`;
}

/** The first non-blank line of a message (trailing whitespace dropped), "" when there is none. */
export function firstLine(text) {
  for (const l of String(text ?? "").split(/\r?\n/)) if (l.trim()) return l.replace(/\s+$/, "");
  return "";
}

/** idea-265: provider transport lines (e.g. "⚠ API error (attempt 1): ... EOF") that may precede the verdict; skipped by the gate. */
const TRANSPORT_NOISE_RE = /^[\s⚠️!*>-]*(?:API error\b|(?:transport|network|connection|stream) error\b|(?:Retrying|Reconnecting)\b|(?:read|write) tcp\b|unexpected EOF\b|EOF\s*$)/i;

/** The first non-blank line that is not provider transport noise (the gate's verdict line). */
export function gateLine(text) {
  for (const l of String(text ?? "").split(/\r?\n/)) {
    if (!l.trim() || TRANSPORT_NOISE_RE.test(l)) continue;
    return l.replace(/\s+$/, "");
  }
  return "";
}

/** The last non-blank line of a message (trailing whitespace dropped) that is not provider transport noise, "" when there is none. */
function lastLine(text) {
  const lines = String(text ?? "").split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].trim() || TRANSPORT_NOISE_RE.test(lines[i])) continue;
    return lines[i].replace(/\s+$/, "");
  }
  return "";
}

const PURE_HEADING_RE = /^(?:#{1,6}(?:\s+.*)?|[-=*_]{3,})$/;
const BARE_FAIL_AUDIT_ROW_RE = new RegExp(`^[ \\t]*FAIL[ \\t]+\\d+\\/\\d+\\/\\d+(?:\\/\\d+)?[ \\t]+${SHA_SRC}(?:\\.\\.${SHA_SRC})?[ \\t]*$`);

/** A strictly unadorned bare typed `FAIL H/M/L <sha-or-range>` (or C/H/M/L) audit row: no wrapper (`**…**`, `__…__`, backticks),
 * no prefix (`VERDICT:`), and no suffix (`— text`, `(note)`, `.`). Excludes docs:/plan: targets, letter severities, key=value
 * forms, and tipless FAILs so any wrapped, prefixed, or suffixed FAIL stays in the scan (fail-closed). */
function isTypedFailAuditRow(line) {
  const s = String(line ?? "");
  if (!BARE_FAIL_AUDIT_ROW_RE.test(s)) return false;
  const v = parseVerdictLine(s);
  return Boolean(v && v.verdict === "FAIL" && v.high !== null);
}

/** idea-3584: full-body verdict text for non-reviewers, excluding only strictly interior unadorned bare typed
 * `FAIL H/M/L <sha-or-range>` audit rows. Every wrapped, prefixed, suffixed, or other FAIL attempt anywhere in the body
 * still wins over a PASS head, and head/tail substantive lines always remain in the scan. Reviewers still scan the full turn
 * (idea-2727 / idea-2804). */
export function nonReviewerVerdictText(text) {
  const raw = String(text ?? "");
  const lines = raw.split(/\r?\n/);
  const subIndices = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (!l.trim() || TRANSPORT_NOISE_RE.test(l) || PURE_HEADING_RE.test(l.trim())) continue;
    subIndices.push(i);
  }
  if (subIndices.length <= 2) return raw;
  const first = subIndices[0];
  const last = subIndices[subIndices.length - 1];
  return lines.filter((l, i) => !(i > first && i < last && isTypedFailAuditRow(l))).join("\n");
}

// A malformed PASS can be corrected in the same message. Even an incomplete FAIL
// still blocks approval, so scan the whole message before choosing a verdict.
function scanVerdicts(text) {
  const entries = [];
  let malformedFail = false;
  let firstFail = null; // the first line that reads as a FAIL (parsed or malformed), for the digests (rn-50c9aed38f39 M1)
  for (const line of String(text ?? "").split(/\r?\n/)) {
    if (!line.trim() || TRANSPORT_NOISE_RE.test(line)) continue;
    // idea-3710: `PASS: Verdict: FAIL ...` is the nested FAIL; `FAIL: Verdict: PASS ...` stays a FAIL attempt (below). A PASS
    // label over a nested PASS is not a verdict line.
    const labeled = LINE_PARSE_RE.test(line) ? null : LABELED_RE.exec(line);
    const labelWord = labeled?.[2];
    const nestedLine = labeled?.[3];
    const nested = labeled ? parseVerdictLine(nestedLine) : null;
    if (labeled && labelWord.toUpperCase() === "PASS" && nested?.verdict !== "PASS" &&
        (nested || FAIL_ATTEMPT_RE.test(nestedLine) || LEAD_FAIL_ATTEMPT_RE.test(nestedLine) || KV_FAIL_ATTEMPT_RE.test(nestedLine) || contradictoryPass(nestedLine))) {
      if (nested) entries.push({ line: nestedLine.trimEnd(), verdict: nested });
      else malformedFail = true;
      firstFail ??= line.trim();
      continue;
    }
    const raw = line;
    const verdict = parseVerdictLine(raw);
    if (verdict) {
      entries.push({ line: raw.trimEnd(), verdict });
      if (verdict.verdict === "FAIL") firstFail ??= raw.trim();
    }
    // idea-2827/2838: a key=value FAIL without the colon, or a PASS (either form) reporting crit/high findings, blocks like a
    // malformed FAIL.
    else if (FAIL_ATTEMPT_RE.test(raw) || LEAD_FAIL_ATTEMPT_RE.test(raw) || KV_FAIL_ATTEMPT_RE.test(raw) || GLUED_FAIL_RE.test(raw) ||
      contradictoryPass(raw) || (labeled && nested?.verdict === "PASS")) {
      malformedFail = true;
      firstFail ??= raw.trim();
    }
  }
  return { entries, malformedFail, firstFail };
}

/** The legacy uppercase failure words (agent-duties' archive sweep and watch-sets' coverage check used this alone). */
const FAILURE_WORD_RE = new RegExp(`\\b(?:FAIL(?:ED)?|NO-VERDICT)${FAIL_END}`);
/** rn-f1a71bf4c7cd L1: a report that names a failure, for the archive sweep and watch coverage: the uppercase FAIL / FAILED /
 * NO-VERDICT word anywhere, or any line the gate reads as a FAIL (a parsed FAIL, a lowercase or garbled compact FAIL, an
 * emphasis-wrapped FAIL, a PASS reporting crit/major findings), also after an `UNVERIFIED (...):` digest prefix. */
export function reportsFailure(text) {
  const s = String(text ?? "");
  return FAILURE_WORD_RE.test(s) || failureVerdictLine(s) !== null;
}

/** rn-50c9aed38f39 M1: the first line reportsFailure reads as a FAIL verdict (a parsed FAIL, or a FAIL attempt the gate cannot
 * parse: bare, lowercase, emphasis-wrapped, `VERDICT: FAIL ...`, a PASS reporting crit/major), trimmed, or null. The verdict
 * half of reportsFailure (prose that merely says "FAILED" is not a verdict line). Digest paths use it so a FAIL attempt is
 * never rewritten into a passing label. */
export function failureVerdictLine(text) {
  const s = String(text ?? "");
  for (const t of [s, stripUnverifiedPrefix(s)]) {
    const { firstFail } = scanVerdicts(t);
    if (firstFail) return firstFail;
  }
  return null;
}

/** idea-3381: the marker a NO-VERDICT digest carries before a reviewer's untyped FAIL line (`NO-VERDICT: untyped FAIL: <line>`). */
export const UNTYPED_FAIL_TAG = "untyped FAIL (no PASS|FAIL H/M/L <target> line):";
/** idea-3556: the marker a NO-VERDICT digest carries before a PASS that reports critical/high findings or names two commits. */
export const CONTRADICTORY_PASS_TAG = "contradictory PASS (reports critical/high findings or two commits):";
/** idea-3958: the marker a NO-VERDICT digest carries when a reviewer stopped at STEP 0 for an offline/network/env reason. */
export const BLOCKED_ENV_TAG = "blocked (offline/STEP 0):";
const UNTYPED_FAIL_DIGEST_RE = /^NO-VERDICT: untyped FAIL \(no PASS\|FAIL H\/M\/L <target> line\): (.+?)(?: — |$)/;
const BLOCKED_ENV_DIGEST_RE = /^NO-VERDICT: blocked \(offline\/STEP 0\):\s*(.+?)(?: — |$)/;
const NONZERO_FAIL_COUNTS_RE = /^[ \t]*(?:[-*+#\d.)]+[ \t]+)?(?:[*_`]{1,3})?(?:VERDICT(?:[ \t]*:[ \t]*|[ \t]+))?(?:[*_`]{1,3})?FAIL\b[^\n]{0,200}\b(?:[1-9]\d*\/\d+\/\d+|\d+\/[1-9]\d*\/\d+|(?:crit|major)=[1-9]\d*)/i;
const VERDICT_FAIL_LINE_RE = /^[ \t]*(?:(?:[-*+•]|\d{1,3}[.)]|#{1,6})[ \t]+)?(?:[*_`]{1,3})?VERDICT(?:[*_`]{1,3})?(?:[ \t]*:[ \t]*|[ \t]+)(?:[*_`]{1,3})?FAIL\b/i;
const REVIEW_FINDING_CODE_RE = /^[ \t]*(?:[-*+•][ \t]+|\d+\.[ \t]+)?(?:#{1,6}[ \t]+)?(?:[*_`]{1,3})?(?:C|H|M)\d+(?:[*_`]{1,3})?(?=[ \t]*[:—–\-.)(\[]|[ \t]+`|[ \t]+[A-Za-z_./][A-Za-z0-9_./-]*:\d+|[ \t]*$)/;
const REVIEW_FINDING_WORD_RE = /^[ \t]*[-*+•][ \t]+(?:[*_`]{1,3})?(?:critical|high|major|medium|med)(?:[*_`]{1,3})?(?:[ \t]*[\[(][^\]\)\n]{1,64}[\])])?[ \t]*(?:[—–:\-][ \t]*|\.[ \t]+).+$/i;
const INLINE_FINDING_CODE_RE = /(?:^|[\s;,—–-])(?:C|H|M)\d+(?=[ \t]*[:—–\-.(\[]|[ \t]+`|[ \t]+[A-Za-z_./][A-Za-z0-9_./-]*:\d+)/;
const hasReviewFindingLine = (line) => REVIEW_FINDING_CODE_RE.test(line) || REVIEW_FINDING_WORD_RE.test(line);
const OFFLINE_ENV_HINT_RE = /step[ \t]*0|resolve host|name resolution|github\.com|unreachable|no network|network (?:is )?(?:disabled|blocked|off)|ls-remote|fetch|pull|\bgh\b/i;
const STEP_0_STOP_RE = /\bSTEP[ \t]*0\b[^\n]{0,120}\b(?:stop(?:ped)?|block(?:ed)?|fail(?:ed)?|abort(?:ed)?|halt(?:ed)?|cannot|can't|unable|could not|couldn't|unreachable|offline|sandbox|no network|missing)\b|\b(?:stop(?:ped)?|block(?:ed)?|abort(?:ed)?|halt(?:ed)?)\b[^\n]{0,60}\bSTEP[ \t]*0\b/i;
const OFFLINE_NET_CMD_RE = /(?:could not resolve host|temporary failure in name resolution|could not reach (?:api\.)?github\.com|error connecting to (?:api\.)?github\.com|unable to access ['"]?https?:\/\/[^\s'"]{1,200}['"]?:[^\n]{0,160}(?:resolve host|connect|network|unreachable|refused|timed out)|network is unreachable|no network access|network (?:is )?(?:disabled|blocked|off)(?: in (?:the )?sandbox)?|git[ \t]+(?:ls-remote|fetch|pull)[^\n]{0,160}(?:resolve host|network|unreachable|could not reach|unable to access|failed to connect)|\bgh\b[^\n]{0,160}(?:api\.github\.com|could not reach|error connecting|resolve host|network))/i;
const isEnvStopFailLine = (line) =>
  !VERDICT_FAIL_LINE_RE.test(line) &&
  !INLINE_FINDING_CODE_RE.test(line) &&
  (OFFLINE_NET_CMD_RE.test(line) || STEP_0_STOP_RE.test(line));

/** idea-3958: when a reviewer stopped at STEP 0 for an offline/network/env reason without a real verdict line,
 * `VERDICT: FAIL` line, non-env-stop FAIL line, or H/M finding, return the one-line stop reason (capped at 160 chars);
 * null for real typed verdicts, findings, or ordinary untyped FAILs.
 * Stricter rule: any `VERDICT: FAIL` line (including `VERDICT: FAIL 0/0/0` alongside STEP 0) is FAIL, never blocked. */
export function reviewEnvStopReason(text) {
  const s = stripUnverifiedPrefix(String(text ?? ""));
  const trimmed = s.trim();
  if (!trimmed) return null;
  if (UNTYPED_FAIL_DIGEST_RE.test(trimmed)) return null;
  const fromDigest = BLOCKED_ENV_DIGEST_RE.exec(trimmed)?.[1]?.trim();
  if (!fromDigest && !OFFLINE_ENV_HINT_RE.test(s)) return null;
  if (extractVerdictLine(s)) return null;
  const lines = s.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.some((l) =>
    VERDICT_FAIL_LINE_RE.test(l) ||
    NONZERO_FAIL_COUNTS_RE.test(l) ||
    hasReviewFindingLine(l) ||
    contradictoryPass(l) ||
    (failureVerdictLine(l) !== null && !isEnvStopFailLine(l))
  )) return null;
  if (fromDigest) return fromDigest.slice(0, 160);
  const hit = lines.find((l) => OFFLINE_NET_CMD_RE.test(l)) ?? lines.find((l) => STEP_0_STOP_RE.test(l));
  if (!hit) return null;
  return hit.replace(/^[*_`\s]+|[*_`\s]+$/g, "").slice(0, 160) || null;
}

/** idea-3381: the FAIL a reviewer wrote that the gate cannot type (no target, garbled, or a malformed FAIL beside a PASS), read
 * from its final or from a NO-VERDICT digest that carries it; null when there is none. Display/watch only: never a gate input. */
export function untypedFailLine(text) {
  const s = stripUnverifiedPrefix(String(text ?? ""));
  if (reviewEnvStopReason(s)) return null;
  return failureVerdictLine(s) ?? UNTYPED_FAIL_DIGEST_RE.exec(s.trim())?.[1] ?? null;
}

/** The digest label for a worker FAIL line that a digest would otherwise drop: the line as-is when it already leads with the
 * uppercase FAIL word, else `FAIL: <line>`, so reportsFailure reads it as a failure even after truncation. */
export function failureDigestLabel(line) {
  const l = String(line ?? "").trim();
  return /^FAIL\b/.test(l) ? l : `FAIL: ${l}`;
}

// Reviewers may prefix either C/H/M/L or its H/M/L copy with VERDICT:.
// Drop only a zero critical count. Compare remaining counts and the rest of the line byte-for-byte; the target compares by
// sha prefix (sameTarget, idea-2883).
// Commit tips and plan: targets fold alike (rn-41e0d915d4a8 L1): `VERDICT: PASS 0/0/0/0 plan:<sha>`, `PASS 0/0/0 plan:<sha>`
// and `PASS crit=0 major=0 minor=0 plan:<sha>` agree.
function passKey(entry) {
  const line = entry.line.trim();
  // idea-2827: a key=value line keys on its folded counts (same `<head> \0` shape as below), so it agrees with the numeric line
  // it equals.
  if (KV_PARSE_RE.test(line)) {
    const { verdict, high, medium, low, hash, base } = entry.verdict;
    return { key: `${verdict} ${high}/${medium}/${low} \u0000`, target: `${base ? `${base}..` : ""}${hash}` };
  }
  const norm = line.replace(/^(?:VERDICT: )?PASS (?:0\/)?(?=\d+\/\d+\/\d+ )/, "PASS ");
  // idea-2883: split the target out of the line (the parse match ends with it), so the full and short sha forms of one tip
  // can agree while every other byte (counts, spacing, trailing bold) still has to match.
  const m = LINE_PARSE_RE.exec(norm);
  if (!m) return { key: norm, target: "" };
  // idea-3193: a `<short> <full>` twin keys like the full sha alone.
  const tail = norm.slice(m[0].length);
  if (entry.verdict.twin) return { key: `${norm.slice(0, m[0].length - m[3].length)}\u0000${tail.replace(TWIN_RE, "")}`, target: entry.verdict.hash };
  return { key: `${norm.slice(0, m[0].length - m[3].length)}\u0000${tail}`, target: m[3] };
}

/** idea-2883: two verdict targets name the same commit(s): the same shape (bare tip, base..tip, or plan:) with each sha equal
 * to or a prefix of the other's (`04ebd8b8` and `04ebd8b80d1b…`). A plan hash is always the full 64 hex, so it stays exact. */
function sameTarget(a, b) {
  if (a === b) return true;
  if (!a || !b || a.startsWith("plan:") || b.startsWith("plan:")) return false;
  const pa = a.split("..");
  const pb = b.split("..");
  return pa.length === pb.length && pa.every((x, i) => x.startsWith(pb[i]) || pb[i].startsWith(x));
}

/** Exact line-start `CONTINUE: <next step>` on the last non-empty line of the final assistant message, or null. */
export function parseContinueSignal(text) {
  const lines = String(text ?? "").split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line.trim()) continue;
    if (!line.startsWith("CONTINUE:")) return null;
    const nextStep = line.slice("CONTINUE:".length).trim();
    return nextStep ? nextStep : null;
  }
  return null;
}

function effectiveVerdict(text) {
  const { entries, malformedFail } = scanVerdicts(text);
  const fail = entries.find(x => x.verdict.verdict === "FAIL");
  if (fail) return fail;
  if (malformedFail) return null;
  // An unfinished turn ending with `CONTINUE: <next step>` must never record or accept a PASS verdict (FAIL above is kept).
  if (parseContinueSignal(text)) return null;
  // Preserve lone legacy lines for display. Among multiple PASS attempts only
  // complete typed lines (numeric or key=value) count. Distinct spellings can fold to the same counts.
  if (entries.length === 1) return entries[0];
  const typed = entries.filter(typedReview);
  if (!typed.length) return null;
  const keys = typed.map(passKey);
  const { key } = keys[0];
  // idea-2883: the most specific sha seen so far per range end (bare tip: one end; base..tip: two). Every earlier target is a
  // prefix-twin of it end by end, so checking each new target against it alone keeps all of them pairwise compatible
  // (`04ebd8b8aa` and `04ebd8b8bb` never both pass via `04ebd8b8`).
  let ends = keys[0].target.split("..");
  for (const k of keys.slice(1)) {
    if (k.key !== key || !sameTarget(k.target, ends.join(".."))) return null;
    const shas = k.target.split("..");
    ends = ends.map((x, i) => (shas[i].length > x.length ? shas[i] : x));
  }
  // rn-207d3b427405 H1: one written line must carry the most specific sha at every end, so the gate checks the tip (and base)
  // against the most specific shas the reviewer wrote. A mixed pair (`<full base>..04ebd8b8` + `627db4b..<full tip>`) has no
  // such line and refuses rather than gating on a short tip. Among those lines prefer the last distinct format, keeping the
  // original for identical repeats.
  const most = ends.join("..");
  let selected = null;
  typed.forEach((entry, i) => {
    if (keys[i].target !== most) return;
    if (!selected || entry.line.trim() !== selected.line.trim()) selected = entry;
  });
  return selected;
}

/** A typed review from the reviewer's own final. Legacy letters and path-only docs
 * carry insufficient evidence. Keep the original line for provenance. */
function typedReview(match) {
  if (!match || !(COMPLETE_LINE_RE.test(match.line) || KV_COMPLETE_RE.test(match.line))) return null;
  // A dangling markdown marker may be a truncated reply.
  const markers = match.line.match(/\*\*|__/g);
  if (markers && (markers.length !== 2 || markers[0] !== markers[1])) return null;
  const { verdict, hash, base = null, high, medium, low } = match.verdict;
  if (high === null || isDocsTarget(hash)) return null;
  const plan = hash.startsWith("plan:");
  return { line: match.line, kind: plan ? "plan" : "code", sha: plan ? hash.slice(5) : hash, base, verdict, high, medium, low };
}

export function reviewVerdict(text) {
  return typedReview(effectiveVerdict(text));
}

const isDeltaStamp = (agent) => agent?.labels?.["vs.review-evidence"] === "delta";
const isNonCodeStamp = (agent) => agent?.labels?.["vs.review-evidence"] === "non-code";

/** W1: any full or partial target-scoped review stamp on an agent record. */
export function isTargetStamp(agent) {
  if (agent?.chainProvenance?.targetStampSeen === true) return true;
  const labels = agent?.labels;
  if (!labels || typeof labels !== "object") return false;
  return String(labels["vs.review-evidence"] ?? "").trim().toLowerCase() === "target" ||
    Boolean(String(labels["vs.review-target"] ?? "").trim()) ||
    Boolean(String(labels["vs.review-git-common-dir"] ?? "").trim());
}

/** W1: any full or partial target-scoped evidence marker on a recorded/attested verdict entry. */
export function isTargetVerdictRecord(record) {
  if (!record || typeof record !== "object") return false;
  const nonEmpty = (v) => Boolean(String(v ?? "").trim());
  const isTargetEv = (v) => String(v ?? "").trim().toLowerCase() === "target";
  return record.targetOnly === true ||
    record.target_only === true ||
    nonEmpty(record.reviewTarget) ||
    nonEmpty(record.review_target) ||
    nonEmpty(record["vs.review-target"]) ||
    nonEmpty(record.reviewGitCommonDir) ||
    nonEmpty(record.review_git_common_dir) ||
    nonEmpty(record["vs.review-git-common-dir"]) ||
    isTargetEv(record.reviewEvidence) ||
    isTargetEv(record.review_evidence) ||
    isTargetEv(record["vs.review-evidence"]);
}

function validateChainProvenance(prov) {
  if (!prov || typeof prov !== "object" || Array.isArray(prov)) return false;
  if (prov.createdRespawnOf !== null && (typeof prov.createdRespawnOf !== "string" || !prov.createdRespawnOf.trim())) {
    return false;
  }
  return (
    typeof prov.respawnOfMalformed === "boolean" &&
    typeof prov.respawnOfMutated === "boolean" &&
    typeof prov.createdRespawnedAs === "boolean" &&
    typeof prov.respawnedAsMutated === "boolean" &&
    typeof prov.targetStampSeen === "boolean"
  );
}

function checkReviewerNodeScope(nodeId, node, roleLabel = "reviewer", { requireProvenance = true } = {}) {
  if (!node || typeof node !== "object") {
    return { ok: false, reason: "incomplete", detail: `unreadable ${roleLabel} record${nodeId ? ` (${nodeId})` : ""}` };
  }
  if (isTargetStamp(node)) {
    return { ok: false, reason: "target-scoped", detail: `target-scoped ${roleLabel}${nodeId ? ` (${nodeId})` : ""}` };
  }
  if (node.labels != null && (typeof node.labels !== "object" || Array.isArray(node.labels))) {
    return { ok: false, reason: "ambiguous", detail: `malformed labels on ${nodeId || roleLabel}` };
  }
  const hasProv = Object.hasOwn(node, "chainProvenance") && node.chainProvenance !== undefined;
  if (!hasProv) {
    if (requireProvenance) {
      return { ok: false, reason: "incomplete", detail: `missing chainProvenance on ${nodeId || roleLabel}` };
    }
  } else {
    const prov = node.chainProvenance;
    if (!validateChainProvenance(prov)) {
      return { ok: false, reason: "ambiguous", detail: `malformed chainProvenance on ${nodeId || roleLabel}` };
    }
    if (prov.targetStampSeen === true) {
      return { ok: false, reason: "target-scoped", detail: `target-scoped ${roleLabel}${nodeId ? ` (${nodeId})` : ""}` };
    }
    if (prov.respawnOfMalformed === true) {
      return { ok: false, reason: "ambiguous", detail: `malformed created respawnOf on ${nodeId || roleLabel}` };
    }
    if (prov.respawnOfMutated === true) {
      return { ok: false, reason: "ambiguous", detail: `mutated respawnOf metadata on ${nodeId || roleLabel}` };
    }
    if (prov.createdRespawnedAs === true || prov.respawnedAsMutated === true) {
      return { ok: false, reason: "ambiguous", detail: `mutated respawnedAs metadata on ${nodeId || roleLabel}` };
    }
    const rawCurRespawnOf = node.labels && Object.hasOwn(node.labels, "respawnOf") ? node.labels.respawnOf : undefined;
    if (rawCurRespawnOf != null && rawCurRespawnOf !== "" && (typeof rawCurRespawnOf !== "string" || !rawCurRespawnOf.trim())) {
      return { ok: false, reason: "ambiguous", detail: `malformed respawnOf label on ${nodeId || roleLabel}` };
    }
    const curRespawnOf = typeof rawCurRespawnOf === "string" ? rawCurRespawnOf.trim() : "";
    const createdRespawnOf = typeof prov.createdRespawnOf === "string" ? prov.createdRespawnOf.trim() : "";
    if (createdRespawnOf !== curRespawnOf) {
      return { ok: false, reason: "ambiguous", detail: `respawnOf provenance mismatch on ${nodeId || roleLabel}` };
    }
  }
  if (node.labels && Object.hasOwn(node.labels, "respawnedAs")) {
    const rawFwd = node.labels.respawnedAs;
    if (rawFwd != null && rawFwd !== "" && (typeof rawFwd !== "string" || !rawFwd.trim())) {
      return { ok: false, reason: "ambiguous", detail: `malformed respawnedAs label on ${nodeId || roleLabel}` };
    }
  }
  return null;
}

function checkReviewerLinkScope(curId, cur, ancId, ancAgent, opts = {}) {
  if (!ancAgent || typeof ancAgent !== "object") {
    return { ok: false, reason: "incomplete", detail: `missing respawnOf ancestor ${ancId}` };
  }
  if (ancAgent.id && String(ancAgent.id).trim() !== ancId) {
    return { ok: false, reason: "ambiguous", detail: `respawnOf ancestor id mismatch (${ancId} vs ${ancAgent.id})` };
  }
  const ancCheck = checkReviewerNodeScope(ancId, ancAgent, "ancestor", opts);
  if (ancCheck) return ancCheck;
  const teamOf = (a) => String(a?.team ?? a?.labels?.team ?? "").trim().toLowerCase();
  const laneOf = (a) => String(a?.lane ?? a?.labels?.lane ?? "").trim().toLowerCase();
  const cTeam = teamOf(cur);
  const aTeam = teamOf(ancAgent);
  if ((cTeam || aTeam) && cTeam !== aTeam) {
    return { ok: false, reason: "ambiguous", detail: `cross-team respawnOf link (${curId || "reviewer"} -> ${ancId})` };
  }
  const cLane = laneOf(cur);
  const aLane = laneOf(ancAgent);
  if (cLane && aLane && cLane !== aLane) {
    return { ok: false, reason: "ambiguous", detail: `cross-lane respawnOf link (${curId || "reviewer"} -> ${ancId})` };
  }
  const rawFwd = ancAgent?.labels?.respawnedAs;
  if (rawFwd != null && rawFwd !== "") {
    if (typeof rawFwd !== "string") {
      return { ok: false, reason: "ambiguous", detail: `malformed respawnedAs label on ancestor ${ancId}` };
    }
    const fwdId = rawFwd.trim();
    if (curId && fwdId && fwdId !== curId) {
      return { ok: false, reason: "ambiguous", detail: `conflicting respawnedAs on ancestor ${ancId} (${fwdId} !== ${curId})` };
    }
  }
  return null;
}

function initScopeRoots({ agent, id = "", knownAgents = null, extraRoots = null }) {
  const roots = [{ id: String(id || agent?.id || "").trim(), agent }];
  if (Array.isArray(extraRoots)) {
    for (const r of extraRoots) {
      if (!r) continue;
      const rid = String(r.id || r.agent?.id || "").trim();
      roots.push({ id: rid, agent: r.agent });
    }
  }
  const cache = new Map();
  if (knownAgents instanceof Map) {
    for (const [k, v] of knownAgents.entries()) {
      const nk = String(k ?? "").trim();
      if (nk && v && typeof v === "object") cache.set(nk, v);
    }
  }
  for (const r of roots) {
    if (r.id && r.agent && typeof r.agent === "object") cache.set(r.id, r.agent);
  }
  return { roots, cache };
}

function nextRespawnAncestor(cur, curId, pathSeen, hops, limit) {
  const labels = cur?.labels;
  const hasKey = Boolean(labels && typeof labels === "object" && !Array.isArray(labels) && Object.hasOwn(labels, "respawnOf"));
  const rawAnc = hasKey ? labels.respawnOf : undefined;
  let ancId = "";
  if (rawAnc != null && rawAnc !== "") {
    if (typeof rawAnc !== "string") {
      return { error: { ok: false, reason: "ambiguous", detail: `malformed respawnOf label on ${curId || "reviewer"}` } };
    }
    ancId = rawAnc.trim();
    if (!ancId) {
      return { error: { ok: false, reason: "ambiguous", detail: `blank respawnOf label on ${curId || "reviewer"}` } };
    }
  } else {
    const createdAnc = typeof cur?.chainProvenance?.createdRespawnOf === "string"
      ? cur.chainProvenance.createdRespawnOf.trim()
      : "";
    if (!createdAnc) return { done: true };
    ancId = createdAnc;
  }
  if (pathSeen.has(ancId)) {
    return { error: { ok: false, reason: "ambiguous", detail: `respawnOf cycle at ${ancId}` } };
  }
  if (hops >= limit) {
    return { error: { ok: false, reason: "incomplete", detail: `respawnOf chain exceeds ${limit} hops` } };
  }
  return { ancId };
}

/**
 * W1 H1: consolidated reviewer-chain scope verification shared across CLI (`vs verdict`),
 * server digest (`digestLogRecord`), inline completion/recovery, push-guard, Floor, earned-trust, and shadow-review.
 * Walks `respawnOf` predecessors without stopping at forward-visited nodes and fails closed on
 * target-scoped stamps, runner-provenance mutations, cross-scope links, unreadable/missing ancestors,
 * cycles, hop overflow, or conflicting links.
 */
export async function verifyReviewerChainScope({
  agent,
  id = "",
  loadAgent,
  maxHops = 8,
  knownAgents = null,
  extraRoots = null,
  requireProvenance = true,
} = {}) {
  const { roots, cache } = initScopeRoots({ agent, id, knownAgents, extraRoots });
  const limit = Number.isInteger(maxHops) && maxHops >= 0 ? maxHops : 8;
  const nodeOpts = { requireProvenance: requireProvenance !== false };
  let firstErr = null;
  for (const { id: rootId, agent: rootAgent } of roots) {
    const rootErr = checkReviewerNodeScope(rootId, rootAgent, "reviewer", nodeOpts);
    if (rootErr) {
      if (rootErr.reason === "target-scoped") return rootErr;
      if (!firstErr) firstErr = rootErr;
      if (!rootAgent || typeof rootAgent !== "object") continue;
    }
    const pathSeen = new Set();
    if (rootId) pathSeen.add(rootId);
    let cur = rootAgent;
    let curId = rootId;
    let hops = 0;
    while (true) {
      const step = nextRespawnAncestor(cur, curId, pathSeen, hops, limit);
      if (step.done) break;
      if (step.error) {
        if (!firstErr) firstErr = step.error;
        break;
      }
      const { ancId } = step;
      pathSeen.add(ancId);
      hops++;
      let ancAgent;
      if (cache.has(ancId)) {
        ancAgent = cache.get(ancId);
      } else {
        if (typeof loadAgent !== "function") {
          if (!firstErr) firstErr = { ok: false, reason: "incomplete", detail: `cannot verify respawnOf ancestor ${ancId}` };
          break;
        }
        try {
          const loaded = await loadAgent(ancId);
          ancAgent = loaded?.agent ?? loaded ?? null;
        } catch {
          if (!firstErr) firstErr = { ok: false, reason: "incomplete", detail: `unreadable respawnOf ancestor ${ancId}` };
          break;
        }
        cache.set(ancId, ancAgent);
      }
      const linkErr = checkReviewerLinkScope(curId, cur, ancId, ancAgent, nodeOpts);
      if (linkErr) {
        if (linkErr.reason === "target-scoped") return linkErr;
        if (!firstErr) firstErr = linkErr;
        if (!ancAgent || typeof ancAgent !== "object") break;
      }
      cur = ancAgent;
      curId = ancId;
    }
  }
  if (firstErr) return firstErr;
  return { ok: true, reason: "ordinary" };
}

/** Synchronous counterpart of `verifyReviewerChainScope` for synchronous consumers (Floor, earned-trust). */
export function verifyReviewerChainScopeSync({
  agent,
  id = "",
  loadAgent,
  maxHops = 8,
  knownAgents = null,
  extraRoots = null,
  requireProvenance = true,
} = {}) {
  const { roots, cache } = initScopeRoots({ agent, id, knownAgents, extraRoots });
  const limit = Number.isInteger(maxHops) && maxHops >= 0 ? maxHops : 8;
  const nodeOpts = { requireProvenance: requireProvenance !== false };
  let firstErr = null;
  for (const { id: rootId, agent: rootAgent } of roots) {
    const rootErr = checkReviewerNodeScope(rootId, rootAgent, "reviewer", nodeOpts);
    if (rootErr) {
      if (rootErr.reason === "target-scoped") return rootErr;
      if (!firstErr) firstErr = rootErr;
      if (!rootAgent || typeof rootAgent !== "object") continue;
    }
    const pathSeen = new Set();
    if (rootId) pathSeen.add(rootId);
    let cur = rootAgent;
    let curId = rootId;
    let hops = 0;
    while (true) {
      const step = nextRespawnAncestor(cur, curId, pathSeen, hops, limit);
      if (step.done) break;
      if (step.error) {
        if (!firstErr) firstErr = step.error;
        break;
      }
      const { ancId } = step;
      pathSeen.add(ancId);
      hops++;
      let ancAgent;
      if (cache.has(ancId)) {
        ancAgent = cache.get(ancId);
      } else {
        if (typeof loadAgent !== "function") {
          if (!firstErr) firstErr = { ok: false, reason: "incomplete", detail: `cannot verify respawnOf ancestor ${ancId}` };
          break;
        }
        try {
          const loaded = loadAgent(ancId);
          ancAgent = loaded?.agent ?? loaded ?? null;
        } catch {
          if (!firstErr) firstErr = { ok: false, reason: "incomplete", detail: `unreadable respawnOf ancestor ${ancId}` };
          break;
        }
        cache.set(ancId, ancAgent);
      }
      const linkErr = checkReviewerLinkScope(curId, cur, ancId, ancAgent, nodeOpts);
      if (linkErr) {
        if (linkErr.reason === "target-scoped") return linkErr;
        if (!firstErr) firstErr = linkErr;
        if (!ancAgent || typeof ancAgent !== "object") break;
      }
      cur = ancAgent;
      curId = ancId;
    }
  }
  if (firstErr) return firstErr;
  return { ok: true, reason: "ordinary" };
}

/** Shared isolated digest prefix for target-scoped or unverified-chain reviewers. Returns null when ordinary. */
export function formatIsolatedReviewerDigest(summary, { agent = null, chainScope = null } = {}) {
  const target = isTargetStamp(agent) || chainScope?.reason === "target-scoped";
  if (!target && (!chainScope || chainScope.ok)) return null;
  const clean = String(summary ?? "").trim();
  if (target) return `TARGET-SCOPED (isolated review): ${clean}`;
  return `UNVERIFIED (unverified reviewer chain - ${chainScope.reason}): ${clean}`;
}

const HEX_COMMIT_RE = /^[0-9a-f]{7,64}$/;

/** idea-3834: two commit SHAs (full or >=7-char hex prefix) agree when both are valid hex and one prefixes the other. */
function shaPrefixMatch(a, b) {
  const x = String(a ?? "").trim().toLowerCase();
  const y = String(b ?? "").trim().toLowerCase();
  if (!HEX_COMMIT_RE.test(x) || !HEX_COMMIT_RE.test(y)) return false;
  return x.startsWith(y) || y.startsWith(x);
}

/** A reviewer stamped for a particular range cannot attest a different one. */
function matchesStamp(agent, review) {
  // W1: a target-scoped review (including partial target stamps) never attests an ordinary code or plan verdict.
  if (isTargetStamp(agent)) return false;
  if (review.kind === "plan") return true;
  // idea-3162 / rn-3e2c7f16c1ab H1: a narrowed Tier A delta review (hook-only stamp) never attests a tip.
  // idea-2719 / idea-3175: a zero-commit non-code review (hook-only stamp) never attests a code tip either.
  if (isDeltaStamp(agent) || isNonCodeStamp(agent)) return false;
  const tip = agent.labels?.["vs.review-tip"];
  const base = agent.labels?.["vs.review-base"];
  const tipOk = tip == null || tip === "" || shaPrefixMatch(tip, review.sha);
  const baseOk = base == null || base === "" || (HEX_COMMIT_RE.test(String(base).trim().toLowerCase()) && (!review.base || shaPrefixMatch(base, review.base)));
  return tipOk && baseOk;
}

/**
 * A code-reviewer run (its H/M/L verdict can gate a merge). idea-1200: decided by profile and role labels first, the title only
 * as a fallback, so a `Review` profile titled "... UX Review ..." is still a code reviewer. Every profile the record carries
 * (`labels.profile` and `profile`, blanks dropped) is read. Fail closed, in order:
 * 1. any UX Review profile (`UX Reviewer - Opus`, `UX Review`, `ux-review`) or role (`labels.role`/`role`/vs.route `role=`) -> false.
 * 2. a lead/Buddy/overlord identity role (`lead`, `brainstorm`, `buddy`, `former-lead`, `old-lead`, ...) or digest -> false.
 * 3. a vs.route `role=` that is an implementer key (implement, planner, work-order, art-*, lead, brainstorm) -> false.
 * 4. any implementer profile (Implement, Planner, Spec, Work Order, Mechanical, Senior Reasoning, Art*, Lead, Brainstorm, and the
 *    aliases in server/profile-aliases.mjs: Builder, RiffBot, Buddy, Worker, Coder, ...) -> false (title ignored).
 * 5. a `Review…`/`Reviewer…` profile, with every other profile also a review one -> true (title ignored).
 * 6. a review profile beside an unknown one -> false (conflict).
 * 7. no profile or only unknown ones (Pre-check, a custom name): the pre-idea-1200 title rules (UX title -> false,
 *    "review fix" -> false, else a reviewer-shaped title "Review - Gemini" / "re-review" / "R2 review").
 */
export function isReviewerAgent(agent) {
  const labels = agent?.labels ?? {};
  const title = String(agent?.title ?? "").trim();
  // UX Reviewer is not a code reviewer: its verdict is a plain PASS/FAIL line in docs/UX_REVIEW_<lane>_R<n>.md (no H/M/L <hash>),
  // so it is excluded here; its digest is not rewritten to NO-VERDICT and `vs verdict` says "not a reviewer".
  const kinds = [labels.profile, agent?.profile].map((p) => String(p ?? "").trim()).filter(Boolean).map(profileKind);
  if (kinds.includes("ux")) return false;
  const identityRoles = [labels.role, agent?.role].map(normKey).filter(Boolean);
  const route = normKey(routeRole(labels["vs.route"]));
  if ([...identityRoles, route].some((r) => UX_ROLE_KEY_RE.test(r))) return false;
  if (identityRoles.some((r) => NON_REVIEWER_IDENTITY_ROLE_RE.test(r))) return false;
  if (route && IMPLEMENTER_ROLE_SET.has(route)) return false;
  if (kinds.includes("impl")) return false;
  if (kinds.includes("review")) return kinds.every((k) => k === "review");
  // Title fallback (no profile, or only ones this gate doesn't know): unchanged from before idea-1200.
  if (UX_REVIEWER_RE.test(title)) return false;
  if (/\breview\s+fix/i.test(title)) return false; // an implementer fixing review findings
  return NON_IMPLEMENTER_REVIEW_PROFILE_RE.test(title) || REVIEWER_TITLE_RE.test(title);
}

// idea-2856: the digest's lead word may sit in markdown (`**PASS.**`, `` `FAIL`: ``) and end in `.` / `!` / `:`.
const LEAD_WORD_RE = /^\s*[*_`]*(PASS|FAIL)\b[*_`]*\s*[:.!]?[*_`]*\s*/;

/**
 * The team-log text for a digest's `done` entry, with the verdict taken from the worker's own message in code:
 * - the worker's message has a verdict line: the entry starts with that line byte-for-byte, then the digest's summary.
 *   When the digest's own PASS/FAIL word disagrees, the line still wins and the entry is marked VERDICT-MISMATCH.
 * - no verdict line and the worker is a reviewer: "NO-VERDICT: <summary>" (never a PASS).
 * - otherwise the digest's text is unchanged.
 * Returns { text, verdictLine, mismatch, noVerdict }.
 */
export function digestVerdictText({ workerText, digestText, reviewer = false, profile = null }) {
  const digest = String(digestText ?? "").trim();
  // idea-3584: for non-reviewers, scan the full body minus strictly interior typed `FAIL H/M/L <sha-or-range>` audit rows;
  // reviewers still scan the full turn (idea-2727 / idea-2804).
  const scanText = reviewer ? workerText : nonReviewerVerdictText(workerText);
  const line = extractVerdictLine(scanText);
  const lead = LEAD_WORD_RE.exec(digest);
  const digestWord = lead ? lead[1] : (/\b(PASS|FAIL)\b/.exec(digest)?.[1] ?? null);
  const summary = (lead ? digest.slice(lead[0].length) : digest).trim();
  if (line) {
    const stamped = stampReviewer(line, profile);
    const word = parseVerdictLine(line)?.verdict ?? null;
    if (digest.startsWith(line)) {
      // idea-300: a digest that already copies the verdict line verbatim (the prompt's happy path) must still carry the
      // reviewer stamp; stamp it here (guarding against double-stamp) so every path emits `reviewer=<profile>`.
      const text = !/\breviewer=/.test(digest) ? stampReviewer(digest, profile) : digest;
      return { text, verdictLine: line, mismatch: false, noVerdict: false };
    }
    const mismatch = Boolean(digestWord && word && digestWord !== word);
    const rest = mismatch ? `VERDICT-MISMATCH: digest said ${digestWord}, the reviewer's line wins${summary ? `; ${summary}` : ""}` : summary;
    return { text: rest ? `${stamped} — ${rest}` : stamped, verdictLine: line, mismatch, noVerdict: false };
  }
  if (reviewer) {
    // idea-3958: a reviewer that stopped at STEP 0 for an offline/network/env reason (no typed verdict line, no findings)
    // is recorded as NO-VERDICT: blocked (offline/STEP 0), never as an untyped FAIL.
    const envStop = reviewEnvStopReason(workerText);
    if (envStop) {
      return { text: `NO-VERDICT: ${BLOCKED_ENV_TAG} ${envStop}${summary && !envStop.includes(summary) ? ` — ${summary}` : ""}`, verdictLine: null, mismatch: false, noVerdict: true, blocked: true };
    }
    // idea-3381: a reviewer FAIL the gate cannot type (rn-b7f53029fa4f: `VERDICT: FAIL 4/3/0`, no target) stays a NO-VERDICT
    // format failure, but its FAIL line rides along so neither the watch nor a reader sees it as a missing review.
    const failLine = failureVerdictLine(workerText);
    if (failLine) {
      // idea-3556: a self-contradicting PASS is named as such, not as an untyped FAIL.
      const tag = contradictoryPass(stripUnverifiedPrefix(failLine)) ? CONTRADICTORY_PASS_TAG : UNTYPED_FAIL_TAG;
      return { text: `NO-VERDICT: ${tag} ${failLine}${summary ? ` — ${summary}` : ""}`, verdictLine: null, mismatch: false, noVerdict: true, failLine };
    }
    const continueStep = parseContinueSignal(workerText);
    if (continueStep) {
      return { text: `NO-VERDICT: unfinished review (CONTINUE: ${continueStep})${summary ? ` — ${summary}` : ""}`, verdictLine: null, mismatch: false, noVerdict: true };
    }
    return { text: `NO-VERDICT: ${summary || "reviewer's final message has no PASS|FAIL H/M/L <hash> line"}`, verdictLine: null, mismatch: false, noVerdict: true };
  }
  // rn-50c9aed38f39 M1 / idea-3584: a non-reviewer's (plain worker, UX reviewer) FAIL attempt anywhere in the body (except a
  // strictly interior typed `FAIL H/M/L <sha-or-range>` audit row) is never digested into a pass.
  const failLine = reportsFailure(digest) ? null : failureVerdictLine(scanText);
  if (failLine) {
    const mismatch = digestWord === "PASS";
    const rest = mismatch ? `VERDICT-MISMATCH: digest said PASS, the worker's FAIL line wins${summary ? `; ${summary}` : ""}` : summary;
    return { text: `${failureDigestLabel(failLine)}${rest ? ` — ${rest}` : ""}`, verdictLine: null, mismatch, noVerdict: false };
  }
  return { text: digest, verdictLine: null, mismatch: false, noVerdict: false };
}

/** Exit codes shared by the branch and plan gates. */
export const GATE_EXIT = { pass: 0, fail: 1, noVerdict: 2, staleHash: 3, notReviewer: 4, noBranch: 5 };

/** Only a typed PASS for the requested target can succeed. The CLI additionally
 * resolves git abbreviations and checks review eligibility before returning 0.
 * idea-2834: `covers(sha, base)` (CLI: server/review-equivalence.mjs reviewCoversTip) may accept a code review of another
 * commit when that review still covers the tip (fast-forward, or a clean upstream merge with the same unit diff); it returns
 * { ok, path, reason }, and the result is on `covered`. Without it, or when it says no, a different hash is stale as before.
 * idea-2946: below Tier A the CLI's `covers` also accepts a patch-equivalent cherry-pick/rebase (path "patch-equivalent",
 * server/review-equivalence.mjs reviewPatchEquivalent); the reason then reads "PASS ... via patch-equivalent of <sha>". */
export function evaluateVerdictGate({ agent, lastMessage, tip, branch = "", planSha, covers, chainScope }) {
  let covered = null;
  const out = (code, reason, review = null) => ({ code, ok: code === GATE_EXIT.pass, line: review?.line ?? "", reason, review, covered });
  if (!isReviewerAgent(agent)) {
    const who = `${agent?.id ?? "?"} ("${agent?.title ?? ""}"${agent?.labels?.profile ? `, profile ${agent.labels.profile}` : ""})`;
    return out(GATE_EXIT.notReviewer, `not a reviewer: ${who} has no Review profile or reviewer title`);
  }
  const review = reviewVerdict(lastMessage);
  if (!review) {
    // idea-3958: a reviewer that stopped at STEP 0 for an offline/network/env reason gets a blocked/no-verdict result, never FAIL.
    const envStop = reviewEnvStopReason(lastMessage);
    if (envStop) {
      return out(GATE_EXIT.noVerdict, `blocked (offline/STEP 0): ${envStop} (no verdict line; review did not run)`);
    }
    // idea-2827: name the commonest cheap-tier miss (counts but no target) instead of implying there was no line at all.
    const lines = String(lastMessage ?? "").split(/\r?\n/);
    const tipless = lines.some((l) => KV_TIPLESS_RE.test(l) || NUMERIC_TIPLESS_RE.test(l));
    // idea-3556: a PASS reporting critical or high findings (`PASS 0/3/3/0 <sha>` = 0 critical, 3 high) is contradictory.
    const contradictory = lines.find((l) => contradictoryPass(l))?.trim();
    const continueStep = parseContinueSignal(lastMessage);
    const why = contradictory
      ? ` (contradictory: ${contradictory.slice(0, 120)})`
      : continueStep
        ? ` (unfinished review: ends with CONTINUE: ${continueStep.slice(0, 80)})`
        : tipless ? " (a verdict line names no tip)" : "";
    return out(GATE_EXIT.noVerdict, `no verdict line${why}: expected one PASS|FAIL H/M/L <tip|base..tip|plan:sha256> with numeric counts`);
  }
  const plan = planSha !== undefined;
  const target = String(plan ? planSha : tip ?? "").trim().toLowerCase();
  if (review.kind !== (plan ? "plan" : "code") || (plan && (branch || tip))) {
    return out(GATE_EXIT.staleHash, "stale review: wrong target kind", review);
  }
  if (plan ? !/^[0-9a-f]{64}$/.test(target) : !/^[0-9a-f]{7,64}$/.test(target)) {
    return out(GATE_EXIT.noBranch, plan ? "could not read plan" : "branch did not resolve to a commit", review);
  }
  if (!target.startsWith(review.sha)) {
    const eq = !plan && typeof covers === "function" ? covers(review.sha, review.base ?? "") : null;
    if (!eq?.ok) return out(GATE_EXIT.staleHash, `hash mismatch (stale review): reviewed ${review.sha}, expected ${target.slice(0, 12)}${eq?.reason ? ` (${eq.reason})` : ""}`, review);
    covered = { sha: review.sha, path: eq.path ?? null };
  }
  if (review.kind === "code" && isDeltaStamp(agent)) {
    return out(GATE_EXIT.staleHash, "delta review: a narrowed Tier A review cannot attest the tip; Tier A requires full-promise review of this individual tip", review);
  }
  if (review.kind === "code" && isNonCodeStamp(agent)) {
    return out(GATE_EXIT.staleHash, "non-code review: a zero-commit non-code review cannot attest a code tip", review);
  }
  if (isTargetStamp(agent) || chainScope?.reason === "target-scoped") {
    return out(GATE_EXIT.staleHash, "target-scoped review: a target-scoped review cannot attest an ordinary code or plan verdict", review);
  }
  if (chainScope && !chainScope.ok && review.verdict !== "FAIL") {
    return out(GATE_EXIT.staleHash, `unverified reviewer chain (${chainScope.reason}): ${chainScope.detail || "incomplete or ambiguous replacement history cannot attest an ordinary verdict"}`, review);
  }
  if (!matchesStamp(agent, review)) {
    return out(GATE_EXIT.staleHash, "stale review: verdict differs from the assigned review range", review);
  }
  if (review.verdict === "FAIL") {
    return out(GATE_EXIT.fail, `FAIL: the reviewer failed ${review.sha} (${review.high}/${review.medium}/${review.low})`, review);
  }
  const via = !covered ? "" : covered.path === "patch-equivalent" ? ` via patch-equivalent of ${covered.sha}` : ` (review of ${covered.sha} covers it: ${covered.path})`;
  return out(GATE_EXIT.pass, `PASS on ${plan ? "plan" : (branch || "branch") + " tip"} ${target.slice(0, 12)}${via}`, review);
}

// ---- idea-883: the recorded verdict gates merging / pushing a unit commit (fail closed) ----
// A unit merge's tip (the merged branch head) needs a recorded verdict: a team-log `done` entry in the repo's own Squad log that
// carries the server-attested `verdict` field (written only by verbatimDigestText for a digest of a reviewer agent, see
// digestVerdictRecord; the log body cannot set it), whose hash resolves in the repo to exactly that tip, or a reviewer's own
// last message in its runner record (runnerRecordVerdict, read by push-guard readRunnerVerdicts). The latest such verdict
// decides; FAIL or none refuses. Enforced by .githooks/pre-merge-commit + pre-commit (git merge into master/main) and
// .githooks/pre-push (server/push-guard.mjs). Owner/lead override: `git -c vs.verdictOverride=<sha> merge|push` or
// VS_VERDICT_OVERRIDE=<sha>[,<sha>] (the merge or tip sha); every use is logged as a `decision` entry in the Squad log.

/** Capability token exposed on /api/health by a server that writes the server-attested `verdict` field on digest `done`
 * entries (idea-941). INFO ONLY: the merge/push gate never reads it (a marker any process can write must not weaken it). */
export const VERDICT_WRITER_CAPABILITY = "attested-verdict";

/** A unit merge subject: `Merge unit-…` / `Merge branch 'unit-…'` (unit branches are `unit-<lane>-<idea>…`, made with `vs worktree create`; the
 * lead's `Merge unit-<x>: … (@<lane> …)` subject is the one server/push-guard.mjs reads the lane tag from). */
// Also git's default for `git merge origin/unit-x`: Merge remote-tracking branch 'origin/unit-x'. Never `Merge master into unit-x`.
export const UNIT_MERGE_RE = /^Merge (?:(?:remote-tracking )?branch ['"](?:[\w.-]+\/)?)?unit-/;
export function isUnitMergeSubject(subject) {
  return UNIT_MERGE_RE.test(String(subject ?? "").trim());
}

/** idea-883: an orphan-sweep / unreadable-report prefix ("UNVERIFIED (digest failed): <final>") stripped from every line, so the
 * verdict line under it still reads as one (extractVerdictLine anchors at line start). */
const UNVERIFIED_PREFIX_RE = /^(\s*)UNVERIFIED\b[^:\n]*:\s*/gm;
export function stripUnverifiedPrefix(text) {
  return String(text ?? "").replace(UNVERIFIED_PREFIX_RE, "$1");
}

// Parse metadata only after choosing the verdict. Its counts bound the findings,
// even when the turn contains both verdict formats or quotes more findings.
function reviewFindings(text, { high, medium, severity }) {
  const remaining = { H: high ?? Number(severity === "H"), M: medium ?? Number(severity === "M") };
  const findings = [];
  if (!remaining.H && !remaining.M) return findings;
  for (const line of String(text).split(/\r?\n/)) {
    const match = /^\s*(?:[-*] +)?(?:\*\*)?([HM])\d*(?:\*\*)?(?=[: \t]|$):?[ \t]*(?:\[([a-z-]+)\])?/.exec(line);
    if (!match) continue;
    const [, level, tag] = match;
    if (!remaining[level]) continue;
    remaining[level]--;
    findings.push({ severity: level, category: FINDING_CATEGORIES.includes(tag) ? tag : "other" });
    if (!remaining.H && !remaining.M) break;
  }
  // Legacy reports may give counts only. Group missing rows instead of
  // allocating an array from an untrusted (potentially huge) verdict count.
  for (const [level, count] of Object.entries(remaining)) {
    if (count) findings.push({ severity: level, category: "other", ...(count > 1 && { count }) });
  }
  return findings;
}

// The review stamp covers all writers in the range. Older reviews may only
// have spawn_worker's explicit writer stamp. Never infer a writer from the reviewer.
function reviewEvidence(labels) {
  const name = value => typeof value === "string" ? value.trim() || null : null;
  const branch = name(labels?.["vs.review-branch"]) ?? name(labels?.branch);
  const writers = name(labels?.["vs.review-writers"] ?? labels?.["vs.writer-family"]);
  const families = writers?.split("+").map(canonicalFamily);
  return { branch, writer_family: families?.every(Boolean) ? families.join("+") : null };
}

/**
 * idea-883: the attested verdict a digest's `done` entry records when the digested worker is a
 * reviewer (isReviewerAgent, the same rule as `vs verdict`) and its own final carries a verdict line, else null. Server-only:
 * verbatimDigestText stores it as the entry's `verdict` field; the log endpoints never read a `verdict` from the request.
 */
export function attestedVerdict({ worker, workerText, chainScope }) {
  if (!isReviewerAgent(worker) || isTargetStamp(worker) || chainScope?.reason === "target-scoped") return null;
  const match = effectiveVerdict(workerText);
  // Historical failures remain blocking. Only typed PASS lines can clear a failure.
  if (!match) return null;
  if (match.verdict.verdict === "PASS") {
    if (chainScope && !chainScope.ok) return null;
    const review = typedReview(match);
    if (!review || !matchesStamp(worker, review)) return null;
  }
  const profile = String(worker?.labels?.profile ?? worker?.profile ?? "").trim() || null;
  const stamp = parseCrossStamp(worker?.labels?.[CROSS_LABEL]);
  const cleanStr = (value) => (typeof value === "string" ? value.trim() || null : null);
  const pairMeta = stamp?.mode === "pair"
    ? {
        mode: "pair",
        reviewer_family: canonicalFamily(familyOfProviderModel(worker?.provider, worker?.model || worker?.labels?.["vs.model"]) || stamp.family) || null,
        review_base: cleanStr(worker?.labels?.["vs.review-base"]),
        review_tip: cleanStr(worker?.labels?.["vs.review-tip"]),
        review_writers: stamp.writers.length ? stamp.writers.map((w) => canonicalFamily(w) || w).join("+") : null,
      }
    : {};
  // idea-3177: the stamped reviewed base, so a later delta Review can tell whether this PASS covers the whole branch.
  const reviewBase = cleanStr(worker?.labels?.["vs.review-base"]);
  const unit = cleanStr(worker?.labels?.unit);
  const assignedTip = cleanStr(worker?.labels?.["vs.review-tip"]);
  const attempt = cleanStr(worker?.labels?.["vs.scheduler-attempt"]);
  const rawStarted = worker?.createdAt;
  const startedMs = typeof rawStarted === "number" && Number.isFinite(rawStarted) && rawStarted >= 0
    ? rawStarted
    : (typeof rawStarted === "string" ? Date.parse(rawStarted) : NaN);
  const startedAt = Number.isFinite(startedMs) && startedMs >= 0 ? new Date(startedMs).toISOString() : null;
  return {
    reviewer: String(worker?.id ?? ""), profile, line: match.line,
    ...reviewEvidence(worker?.labels),
    ...(chainScope?.ok === true && chainScope?.reason === "ordinary" && { chain_scope: "ordinary" }),
    ...(unit && { unit }),
    ...(assignedTip && { assigned_tip: assignedTip }),
    ...(attempt && { attempt }),
    ...(startedAt && { started_at: startedAt }),
    ...(reviewBase && { review_base: reviewBase }),
    ...pairMeta,
    findings: reviewFindings(workerText, match.verdict),
  };
}

/**
 * The verdict a team-log entry records: { verdict, hash, line, reviewer } for a `done` entry carrying a server-attested reviewer
 * verdict (`entry.verdict = { reviewer, line }`), else null. The entry's free text is never read: any agent can write a `done`
 * entry whose text contains `PASS 0/0/0 <hash> reviewer=...`, but only the server sets `verdict`, and only for a reviewer.
 */
export function entryVerdict(entry) {
  if (!entry || entry.type !== "done") return null;
  const att = entry.verdict;
  if (!att || typeof att !== "object" || !String(att.reviewer ?? "").trim()) return null;
  const line = String(att.line ?? "");
  if (/[\r\n]/.test(line)) return null;
  const v = parseVerdictLine(line);
  if (v?.verdict === "PASS" && !typedReview({ line, verdict: v })) return null;
  if (!v) return null;
  const text = (value) => (typeof value === "string" ? value.trim() : "");
  const unit = text(att.unit);
  const assignedTip = text(att.assigned_tip).toLowerCase();
  const attempt = text(att.attempt);
  const rawStartedAt = att.started_at;
  const startedMs = typeof rawStartedAt === "number" && Number.isFinite(rawStartedAt) && rawStartedAt >= 0
    ? rawStartedAt
    : (typeof rawStartedAt === "string" ? Date.parse(rawStartedAt) : NaN);
  const startedAt = Number.isFinite(startedMs) && startedMs >= 0 ? new Date(startedMs).toISOString() : "";
  const reviewTarget = text(att.review_target) || text(att.reviewTarget) || text(att["vs.review-target"]);
  const targetOnly = isTargetVerdictRecord(att);
  const chainScope = text(att.chain_scope || att.chainScope).toLowerCase();
  const base = { verdict: v.verdict, hash: v.hash.toLowerCase(), line, reviewer: String(att.reviewer), v,
    ...(text(att.branch) && { branch: text(att.branch) }),
    ...(unit && { unit }),
    ...(assignedTip && { assignedTip }),
    ...(attempt && { attempt }),
    ...(startedAt && { startedAt }),
    ...(text(att.review_base) && { reviewBase: text(att.review_base).toLowerCase() }),
    ...(reviewTarget && { reviewTarget }),
    ...(targetOnly && { targetOnly: true }),
    ...(!targetOnly && chainScope === "ordinary" && { chainScope: "ordinary" }) };
  if (att.mode !== "pair") return base;
  const writers = typeof att.review_writers === "string" && att.review_writers.trim()
    ? att.review_writers.split("+").map((w) => w.trim()).filter(Boolean)
    : [];
  return {
    ...base,
    mode: "pair",
    reviewerFamily: typeof att.reviewer_family === "string" ? canonicalFamily(att.reviewer_family) || "" : "",
    writers,
    reviewBase: typeof att.review_base === "string" ? att.review_base.trim().toLowerCase() : "",
    reviewTip: typeof att.review_tip === "string" ? att.review_tip.trim().toLowerCase() : "",
  };
}

/** Collect every attested `done` verdict in `entries` whose hash resolves to `tip`. */
export function recordedVerdictsForTip(entries, tip, { resolve } = {}) {
  const t = String(tip ?? "").trim().toLowerCase();
  if (!/^[0-9a-f]{7,64}$/.test(t)) return [];
  const names = new Map();
  const namesTip = (hash, base) => {
    const key = base ? base + ".." + hash : hash;
    if (!names.has(key)) names.set(key, typeof resolve !== "function" || String(resolve(hash, base) ?? "").trim().toLowerCase() === t);
    return names.get(key);
  };
  const out = [];
  for (const e of entries ?? []) {
    const r = entryVerdict(e);
    if (!r || isTargetVerdictRecord(r) || !t.startsWith(r.hash) || !namesTip(r.hash, r.verdict === "PASS" ? r.v.base : undefined)) continue;
    out.push({
      verdict: r.verdict,
      line: r.line,
      ts: e.ts ?? null,
      agent: e.agent ?? null,
      reviewer: r.reviewer,
      ...(r.branch && { branch: r.branch }),
      ...(r.reviewBase && { reviewBase: r.reviewBase }),
      ...(r.mode === "pair"
        ? { mode: "pair", reviewerFamily: r.reviewerFamily, writers: r.writers, reviewBase: r.reviewBase, reviewTip: r.reviewTip }
        : {}),
    });
  }
  return out;
}

const isFullHexSha = (s) => /^[0-9a-f]{40,64}$/.test(String(s ?? "").toLowerCase());
const tsOf = (v) => Date.parse(v?.ts ?? "") || 0;

function collectPairState(records, targetTip = "") {
  const list = (records ?? []).filter((r) => Boolean(r) && !isTargetVerdictRecord(r));
  const target = String(targetTip ?? "").trim().toLowerCase();
  const ordered = list
    .map((v, i) => ({ v, i, at: tsOf(v) }))
    .sort((a, b) => a.at - b.at || a.i - b.i);

  let latestSinglePass = null;
  let latestSinglePassAt = -Infinity;
  let latestSinglePassIdx = -1;
  let latestFail = null;
  let latestFailAt = -Infinity;
  let latestFailIdx = -1;
  const failByFamily = new Map();
  const groups = new Map();

  for (const { v, i, at } of ordered) {
    if (v.verdict === "FAIL") {
      latestFail = v;
      latestFailAt = at;
      latestFailIdx = i;
      if (v.mode === "pair" && v.reviewerFamily) failByFamily.set(v.reviewerFamily, at);
      else failByFamily.set("*", at);
      continue;
    }
    if (v.mode !== "pair") {
      latestSinglePass = v;
      latestSinglePassAt = at;
      latestSinglePassIdx = i;
      continue;
    }
    const fam = canonicalFamily(v.reviewerFamily);
    const writers = pairReviewWriters(v.writers);
    const base = String(v.reviewBase ?? "").toLowerCase();
    const rtip = String(v.reviewTip ?? "").toLowerCase();
    const expectedTip = String(v.coveredFrom ?? target).toLowerCase();
    if (!fam || !writers || !writers.includes(fam) || !isFullHexSha(base) || !isFullHexSha(rtip)) continue;
    if (expectedTip && rtip !== expectedTip) continue;
    const sortedWriters = [...writers].sort();
    const key = `${base}|${rtip}|${sortedWriters.join("+")}`;
    let group = groups.get(key);
    if (!group) {
      group = { writers: sortedWriters, base, tip: rtip, byFamily: new Map() };
      groups.set(key, group);
    }
    group.byFamily.set(fam, { v, at });
  }
  return { list, latestSinglePass, latestSinglePassAt, latestSinglePassIdx, latestFail, latestFailAt, latestFailIdx, failByFamily, groups };
}

/**
 * Combine all recorded verdicts (attested log entries + runner records) for one tip, fail-closed:
 * - A non-pair verdict behaves as before (latest decides; FAIL beats PASS on a ts tie).
 * - A single `mode=pair` PASS alone is insufficient (`null`, treated as `no-verdict`).
 * - A `mode=pair` group completes only when every writer family in its validated `writers` set (2+ known
 *   families) has a latest `PASS` from a reviewer of that family at the exact same `reviewBase` and `reviewTip`
 *   (matching `coveredFrom || targetTip`), with no newer/tied un-cleared `FAIL` from that family or globally.
 * - Any `FAIL` (pair, malformed pair, or non-pair) fails closed unless cleared by a newer valid pass.
 */
export function resolveTipVerdict(records, targetTip = "") {
  const { list, latestSinglePass, latestSinglePassAt, latestSinglePassIdx, latestFail, latestFailAt, latestFailIdx, failByFamily, groups } = collectPairState(records, targetTip);
  if (!list.length) return null;

  let bestPass = latestSinglePass;
  let bestPassAt = latestSinglePassAt;
  let bestPassIdx = latestSinglePassIdx;
  const globalFailAt = failByFamily.get("*") ?? -Infinity;

  for (const group of groups.values()) {
    let groupAt = -Infinity;
    let complete = true;
    const members = [];
    for (const w of group.writers) {
      const hit = group.byFamily.get(w);
      if (!hit) {
        complete = false;
        break;
      }
      const famFailAt = failByFamily.get(w) ?? -Infinity;
      if (hit.at <= famFailAt || hit.at <= globalFailAt) {
        complete = false;
        break;
      }
      if (hit.at > groupAt) groupAt = hit.at;
      members.push(hit.v);
    }
    if (!complete || members.length < 2) continue;
    if (!bestPass || groupAt > bestPassAt) {
      const newest = members.reduce((a, b) => (tsOf(b) >= tsOf(a) ? b : a));
      bestPass = {
        ...newest,
        mode: "pair",
        reviewers: [...new Set(members.map((m) => m.reviewer).filter(Boolean))],
        families: [...group.writers],
      };
      bestPassAt = groupAt;
      bestPassIdx = -1;
    }
  }

  if (!bestPass) return latestFail;
  if (!latestFail) return bestPass;
  if (latestFailAt > bestPassAt) return latestFail;
  if (latestFailAt < bestPassAt) return bestPass;
  // Tie on timestamp: for same-source non-pair entries (append-ordered log), the later entry wins.
  // For pair reviews or cross-source ties (log vs runner), FAIL wins (fail closed).
  if (bestPass.mode !== "pair" && latestFail.mode !== "pair" && (bestPass.source ?? "") === (latestFail.source ?? "") && bestPassIdx >= 0 && latestFailIdx >= 0) {
    return latestFailIdx > bestPassIdx ? latestFail : bestPass;
  }
  return latestFail;
}

/**
 * When `resolveTipVerdict(records, targetTip)` returns `null` because only part of a `mode=pair` group passed,
 * describe the incomplete coverage (`{ writers, covered, missing, base, tip }`); otherwise `null`.
 */
export function incompletePairCoverage(records, targetTip = "") {
  if (resolveTipVerdict(records, targetTip)) return null;
  const { failByFamily, groups } = collectPairState(records, targetTip);
  const globalFailAt = failByFamily.get("*") ?? -Infinity;
  let best = null;
  for (const group of groups.values()) {
    const covered = [];
    const missing = [];
    for (const w of group.writers) {
      const hit = group.byFamily.get(w);
      const famFailAt = failByFamily.get(w) ?? -Infinity;
      if (hit && hit.at > famFailAt && hit.at > globalFailAt) covered.push(w);
      else missing.push(w);
    }
    if (!covered.length || !missing.length) continue;
    if (!best || covered.length > best.covered.length) {
      best = { writers: [...group.writers], covered, missing, base: group.base, tip: group.tip };
    }
  }
  return best;
}

/**
 * The latest recorded verdict for `tip` (a full sha) among team-log `entries` (append order): the last attested `done` entry
 * whose verdict hash names the tip. A hash names the tip when `resolve(hash)` (the repo's `git rev-parse <hash>^{commit}`)
 * returns exactly the tip; an ambiguous or foreign prefix resolves to something else or nothing. Without `resolve`, a 7+ hex
 * prefix of the tip matches (pure callers / tests). Docs targets never match a commit. Returns { verdict, line, ts, agent,
 * reviewer } or null.
 */
export function latestRecordedVerdict(entries, tip, { resolve } = {}) {
  return resolveTipVerdict(recordedVerdictsForTip(entries, tip, { resolve }), tip);
}

/**
 * idea-883 fallback (deploy skew, undigested turns): the verdict a reviewer's own last message gives `tip`, read from the
 * reviewer's runner record (the same source and rule as `vs verdict`, evaluateVerdictGate). Covers a digest `done` entry
 * written without the server-attested field (server not yet restarted onto the writer) and a re-tasked reviewer's later turn
 * that was never digested. Trust comes from the record, never from a team-log entry's text: `agent` must be a reviewer
 * (isReviewerAgent), and only verdict lines whose hash `resolve` maps to exactly the tip count. Any FAIL naming the tip is a
 * FAIL; a PASS needs the whole message to pass evaluateVerdictGate on the tip. `ts`: when the message was written (epoch ms
 * or ISO). Returns { verdict, line, ts (ISO), agent: null, reviewer, source: "runner" } or null.
 */
export function runnerRecordVerdict({ agent, lastMessage, tip, resolve, ts = null, chainScope } = {}) {
  const t = String(tip ?? "").trim().toLowerCase();
  if (!/^[0-9a-f]{7,64}$/.test(t) || !isReviewerAgent(agent) || isTargetStamp(agent) || chainScope?.reason === "target-scoped") return null;
  const namesTip = (hash, base) => {
    const h = String(hash ?? "").toLowerCase();
    if (isDocsTarget(h) || !/^[0-9a-f]{7,64}$/.test(h) || !t.startsWith(h)) return false;
    return typeof resolve === "function" ? String(resolve(h, base) ?? "").trim().toLowerCase() === t : true;
  };
  const mine = scanVerdicts(lastMessage).entries.filter((x) => namesTip(x.verdict.hash));
  if (!mine.length) return null;
  const stamp = parseCrossStamp(agent?.labels?.[CROSS_LABEL]);
  const pairFields = stamp?.mode === "pair"
    ? {
        mode: "pair",
        reviewerFamily: canonicalFamily(familyOfProviderModel(agent?.provider, agent?.model || agent?.labels?.["vs.model"]) || stamp.family) || "",
        writers: stamp.writers.map((w) => canonicalFamily(w) || w),
        reviewBase: typeof agent?.labels?.["vs.review-base"] === "string" ? agent.labels["vs.review-base"].trim().toLowerCase() : "",
        reviewTip: typeof agent?.labels?.["vs.review-tip"] === "string" ? agent.labels["vs.review-tip"].trim().toLowerCase() : "",
      }
    : {};
  const when = ts == null || ts === "" ? null : new Date(typeof ts === "number" ? ts : Date.parse(ts));
  // idea-3177: the reviewer's stamped branch and reviewed base, as on an attested log entry.
  const labelText = (key) => (typeof agent?.labels?.[key] === "string" ? agent.labels[key].trim() : "");
  const branch = labelText("vs.review-branch") || labelText("branch");
  const reviewBase = labelText("vs.review-base").toLowerCase();
  const stampFields = { ...(branch && { branch }), ...(reviewBase && { reviewBase }) };
  const out = (verdict, line) => ({ verdict, line, ts: when && !Number.isNaN(when.getTime()) ? when.toISOString() : null, agent: null, reviewer: String(agent?.id ?? ""), source: "runner", ...stampFields, ...pairFields });
  const fail = mine.find((x) => x.verdict.verdict === "FAIL");
  if (fail) return out("FAIL", fail.line);
  if (chainScope && !chainScope.ok) return null;
  const gate = evaluateVerdictGate({ agent, lastMessage, tip: t, chainScope });
  if (!gate.ok || !namesTip(gate.review.sha, gate.review.base)) return null;
  return out("PASS", gate.line);
}

/** idea-883: the newest of several recorded verdicts for one tip (attested log entry, runner record), by ts; nulls skipped.
 * A verdict without a ts sorts oldest. On a ts tie (both null included) a FAIL beats a PASS (fail closed); between equals the
 * later argument wins. */
export function newestVerdict(...verdicts) {
  let best = null;
  let bestAt = -Infinity;
  for (const v of verdicts) {
    if (!v) continue;
    const at = Date.parse(v.ts ?? "") || 0;
    if (!best || at > bestAt || (at === bestAt && !(best.verdict === "FAIL" && v.verdict !== "FAIL"))) {
      best = v;
      bestAt = at;
    }
  }
  return best;
}

/**
 * Decide a batch of unit merges. merges: [{ sha, subject, tip }] (tip = the merged branch head); recorded(tip) -> the latest
 * recorded verdict or null; overrides: sha prefixes (merge or tip). Non-unit merges are skipped. Pure.
 * Returns { ok, passed: [], overridden: [], refused: [{ sha, subject, tip, reason: "fail"|"no-verdict", line }] }.
 */
export function evaluateMergeVerdicts({ merges = [], recorded = () => null, overrides = [], incompletePair = recorded?.incompletePair } = {}) {
  const passed = [];
  const overridden = [];
  const refused = [];
  const ov = (overrides ?? []).map((s) => String(s).toLowerCase()).filter(Boolean);
  for (const m of merges) {
    if (!isUnitMergeSubject(m.subject)) continue;
    const sha = String(m.sha ?? "").toLowerCase();
    const tip = String(m.tip ?? "").toLowerCase();
    const entry = { sha, subject: m.subject, tip };
    if (ov.some((p) => (sha && sha.startsWith(p)) || (tip && tip.startsWith(p)))) {
      overridden.push(entry);
      continue;
    }
    const r = tip ? recorded(tip) : null;
    if (r?.verdict === "PASS") passed.push({ ...entry, line: r.line, ...(r.source ? { source: r.source, reviewer: r.reviewer } : {}), ...(r.coveredFrom ? { coveredFrom: r.coveredFrom } : {}) });
    else {
      const pair = !r && tip && typeof incompletePair === "function" ? incompletePair(tip) : null;
      refused.push({ ...entry, reason: r ? "fail" : "no-verdict", line: r?.line ?? "", ...(pair ? { pair } : {}) });
    }
  }
  return { ok: refused.length === 0, passed, overridden, refused };
}

/** Human-readable refusal for stderr; "" when every unit merge has a recorded PASS (or is overridden). `squads`: the Squad
 * logs that were read ([] = the repo matches no Squad in teams.json, so nothing can be recorded). idea-941: there is no rollout
 * window or other bypass switch; a missing verdict points at the per-commit owner/lead override (vs.verdictOverride). */
export function formatVerdictRefusal(result, { action = "push", squads } = {}) {
  if (result.ok) return "";
  const short = (s) => String(s ?? "").slice(0, 8);
  const lines = [`vs verdict gate: refusing to ${action}: a unit commit's latest recorded verdict is FAIL or missing (idea-883, fail closed).`];
  if (Array.isArray(squads)) {
    lines.push(
      squads.length
        ? `  verdicts read from Squad log(s): ${squads.join(", ")} (only attested reviewer digests, or the reviewer's own runner record, count; other Squads' never do)`
        : "  this repo matches no Squad's paths in teams.json, so no verdict can be recorded for it (fail closed)",
    );
  }
  for (const r of result.refused) {
    const head = r.sha ? `${short(r.sha)} ${String(r.subject ?? "").slice(0, 80)}` : String(r.subject ?? "").slice(0, 80);
    lines.push(`  ${head}`);
    lines.push(
      r.reason === "fail"
        ? `           tip ${short(r.tip)}: latest recorded verdict is ${r.line.slice(0, 100)}`
        : r.pair
          ? `           tip ${short(r.tip)}: incomplete pair review coverage (covered: ${r.pair.covered.join("+") || "none"}; missing: ${r.pair.missing.join("+")}; required: ${r.pair.writers.join("+")})`
          : `           tip ${short(r.tip)}: no recorded verdict (no reviewer digest \`PASS|FAIL H/M/L <hash>\` line names this tip)`,
    );
  }
  const hasIncompletePair = result.refused.some((r) => r.pair);
  lines.push(
    hasIncompletePair
      ? "Get a review PASS on the exact tip (vs verdict <reviewer> --branch <unit>, or for pair review vs verdict <id1> <id2> --branch <unit> --cwd <worktree> exits 0), then retry."
      : "Get a review PASS on the exact tip (vs verdict <reviewer> --branch <unit> exits 0), then retry.",
  );
  if (result.refused.some((r) => r.reason !== "fail")) {
    lines.push(
      "Missing verdict: pre-restart PASS digests (written before the server restarted onto the verdict-writer build) never get the `verdict` field retroactively.",
      "Re-review the tip, or the owner/lead overrides that one commit with vs.verdictOverride (below). There is no rollout window or global bypass (idea-941).",
    );
  }
  const shas = result.refused.map((r) => short(r.tip || r.sha)).join(",");
  lines.push(
    "Docs-only or lead-checked unit (no code reviewer, or a docs:<path> review, which names no commit): the lead overrides with the tip",
    `and says why in the merge subject. Owner/lead only: git -c vs.verdictOverride=${shas} ${action} ... (or VS_VERDICT_OVERRIDE=${shas}).`,
    "The override is per command: pass it on the git merge AND again on the git push. Every use is logged as a decision entry.",
  );
  return `${lines.join("\n")}\n`;
}

/** idea-883: the stderr notice for overridden unit merges (merge and push both print it); "" when none. */
export function formatVerdictOverrides(result, { action = "push", logged = [] } = {}) {
  const ov = result?.overridden ?? [];
  if (!ov.length) return "";
  const where = logged.length ? `logged to Squad log(s) ${logged.join(", ")}` : "NOT logged (no Squad log for this repo); tell the lead";
  const lines = [`vs verdict gate: OVERRIDE on ${action} (${where}):`];
  for (const m of ov) lines.push(`  ${m.sha ? `${m.sha.slice(0, 8)} ` : ""}${String(m.subject ?? "").slice(0, 80)}  tip ${m.tip.slice(0, 8)}: no recorded PASS required (vs.verdictOverride)`);
  return `${lines.join("\n")}\n`;
}

// ---- C1 (docs/PLAN_TRY_FIRST_1221.md): typed verdict bound to {commit, artifactHash} ----
// Additive: parseVerdictLine / reviewVerdict / evaluateVerdictGate / evaluateMergeVerdicts are unchanged. Only "pass" clears.

/** The five typed outcomes, in display order. */
export const VERDICT_STATUS = Object.freeze(["pass", "fail", "unreadable", "stale", "unchecked"]);

const FULL_COMMIT_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const DIGEST_RE = /^[0-9a-f]{64}$/;
const lowerOrNull = (v) => (v == null || String(v).trim() === "" ? null : String(v).trim().toLowerCase());

/** C1 H2: a full commit id for `sha`, or null when it cannot be proven (no resolver, resolver error/garbage).
 * Review M2: a 40-hex id is only an abbreviation in a SHA-256 repo, so every id goes through the resolver (rev-parse). */
function fullCommit(sha, resolve, base = undefined) {
  if (!sha || !HEX_COMMIT_RE.test(sha)) return null;
  if (typeof resolve !== "function") return null;
  let full;
  try { full = lowerOrNull(resolve(sha, base)); } catch { return null; }
  return full && FULL_COMMIT_RE.test(full) && full.startsWith(sha) ? full : null;
}

/**
 * Classify a reviewer's message for the build being cleared. `reviewed`: the {commit, artifactHash} the review ran against
 * (recorded at review spawn). `current`: the {commit, artifactHash, kind?} to clear (e.g. a playable version).
 * `resolve(sha, base)`: git rev-parse to a full id; abbreviations never clear without it.
 * Fail closed (only "pass" clears):
 * - unchecked: no current commit, no review message, no recorded review commit, an abbreviation that cannot be resolved to a
 *   full id, a malformed current digest, or a hashless current (no artifact identity: never clears, Hub49 H1);
 * - unreadable: a message with no typed verdict line (incl. a malformed FAIL attempt): a reviewer fault, never a FAIL round;
 * - stale: the verdict, recorded and current commits (all resolved to full ids) are not one commit, a plan verdict, or the
 *   reviewed digest is missing/malformed/different from the current artifact's (a review never bound to it cannot clear it);
 * - fail / pass: the typed verdict, bound to the current commit and artifact.
 * Returns { status, commit, artifactHash, line, reason, review }: commit/artifactHash are the binding the verdict speaks for.
 */
export function classifyVerdict({ text, reviewed, current, resolve } = {}) {
  const cur = { commit: lowerOrNull(current?.commit), artifactHash: lowerOrNull(current?.artifactHash) };
  const rev = { commit: lowerOrNull(reviewed?.commit), artifactHash: lowerOrNull(reviewed?.artifactHash) };
  const out = (status, reason, review = null, commit = rev.commit) => ({
    status, commit: commit ?? null, artifactHash: rev.artifactHash, line: review?.line ?? "", reason, review,
  });
  if (!cur.commit || !HEX_COMMIT_RE.test(cur.commit)) return out("unchecked", "no current commit to check against");
  if (!String(text ?? "").trim()) return out("unchecked", "no review on record");
  const review = reviewVerdict(text);
  if (!review) {
    const continueStep = parseContinueSignal(text);
    return out("unreadable", failureVerdictLine(text)
      ? "malformed FAIL attempt: no typed verdict line"
      : continueStep
        ? `unfinished review: ends with CONTINUE: ${continueStep.slice(0, 80)}`
        : "no verdict line: expected one PASS|FAIL H/M/L <tip|base..tip>");
  }
  if (review.kind !== "code") return out("stale", "stale: plan verdict cannot clear a commit", review);
  const sha = review.sha.toLowerCase();
  // H2: compare full ids only. A prefix that already disagrees is stale; an agreeing abbreviation must resolve to full.
  const prefixClash = (a, b) => !(a.startsWith(b) || b.startsWith(a));
  if (prefixClash(cur.commit, sha)) return out("stale", `stale commit: reviewed ${sha.slice(0, 12)}, current ${cur.commit.slice(0, 12)}`, review, sha);
  if (rev.commit && (prefixClash(rev.commit, sha) || prefixClash(rev.commit, cur.commit))) {
    return out("stale", `stale commit: recorded binding ${rev.commit.slice(0, 12)} differs from verdict ${sha.slice(0, 12)}`, review);
  }
  const curFull = fullCommit(cur.commit, resolve);
  if (!curFull) return out("unchecked", `unchecked: current commit ${cur.commit.slice(0, 12)} does not resolve to a full id`, review);
  const shaFull = fullCommit(sha, resolve, review.base ?? undefined);
  if (!shaFull) return out("unchecked", `unchecked: verdict commit ${sha.slice(0, 12)} does not resolve to a full id`, review, sha);
  if (shaFull !== curFull) return out("stale", `stale commit: reviewed ${shaFull.slice(0, 12)}, current ${curFull.slice(0, 12)}`, review, shaFull);
  if (!rev.commit) return out("unchecked", "unchecked: no recorded review commit binding", review);
  const revFull = fullCommit(rev.commit, resolve);
  if (!revFull) return out("unchecked", `unchecked: recorded commit ${rev.commit.slice(0, 12)} does not resolve to a full id`, review);
  if (revFull !== curFull) {
    return out("stale", `stale commit: recorded binding ${revFull.slice(0, 12)} differs from verdict ${shaFull.slice(0, 12)}`, review, revFull);
  }
  // H1 (Hub49): pass only when both sides carry matching valid SHA-256 hex digests; a hashless current never clears.
  if (cur.artifactHash == null) return out("unchecked", "unchecked: no artifact identity", review, curFull);
  if (!DIGEST_RE.test(cur.artifactHash)) return out("unchecked", "unchecked: current artifact digest is malformed", review, curFull);
  if (!rev.artifactHash || !DIGEST_RE.test(rev.artifactHash) || rev.artifactHash !== cur.artifactHash) {
    return out("stale", `stale artifact: reviewed ${rev.artifactHash?.slice(0, 12) ?? "none"}, current ${cur.artifactHash.slice(0, 12)}`, review, curFull);
  }
  const status = review.verdict === "FAIL" ? "fail" : "pass";
  return out(status, `${review.verdict} on ${curFull.slice(0, 12)} artifact ${cur.artifactHash.slice(0, 12)}`, review, curFull);
}
