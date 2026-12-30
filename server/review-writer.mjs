// idea-1517 (@per PLAN_PER_REVIEW_FAMILY_1206 V1): Review routing never fails over into the writer's provider family.
// U4: the rule itself (who reviews whom, for every writer family) is server/review-rule.mjs reviewRuleFor; its rendered text
// is what leads and workers read (review-rule.mjs renderReviewRule). A same-family review is void, so routing
// one is a wasted run: the Review chain drops the writer's family, and when every other family is capped the spawn refuses
// with "review waits: <family> capped until <reset>". idea-1798/2217 + B3: any writer family with review lines is the
// exception once every other review family is capped (cross-line, then a binding self-review; see crossLineVerdict).
//
// Pure helpers (no file or network reads). Writer family sources (UNION, never either/or):
//   (a) an explicit label on the Review spawn: `writerFamily` / `writer-family` / `writer` (a family, provider or model id);
//   (b) every branch the spawn points at (`branch` / `unit` label AND the worktree basename of the spawn cwd) -> the
//       implementer runs that worked there (agent list), judged with the verdict gate's own reviewer test (verdict.mjs
//       isReviewerAgent, read only).
//   (c) if runs do not explain the range, its authors and co-authors add exclusions only (no cross-line or self grants).
// Security (tierA): a caller label can only ADD writer families, never remove the branch record's. A label claiming
// "gemini" on a Claude-written branch still excludes claude, so a forged label cannot route a same-family review.
export { REVIEWABLE_ROLES, eligibleReviewersForWriter, reviewerRefusal } from "./review-eligibility.mjs";
import fs from "node:fs";
import path from "node:path";
import { isTemporaryExclusion } from "./headroom-spill.mjs";
import { MODEL_FAMILIES, OPENCODE_GO_PREFIX, PROVIDER_IDS, DEFAULT_REVIEW_FAMILY, REVIEW_FAMILY_IDS, isKnownProvider, isModelCap, providerOfAlias, ROUTE_POOLS, CAP_KIN_TABLE, canonicalFamily, capAliasRoute, familyLabel, familyLines, familyOfProviderModel, lineageOfModel, modelLineOf, modelRowByKey, routesOfFamily, servedFamilies } from "./provider-registry.mjs";
import { bindingQuotaWindows, disabledRoutePools, normalizeProviderFamily, quotaHardLine, spawnFamily, usageEntryStatus, usageEntryWindows, usageOverLine } from "./provider-failover.mjs";
import { CROSS_LABEL, isReviewerAgent, parseCrossStamp } from "./verdict.mjs";
import { isGitWriteLongOption } from "../runner/git-guard.mjs";
import { crossCapFamilies as ruleCrossCapFamilies, pairReviewWriters, reviewRuleFor, writerTokensOf } from "./review-rule.mjs";
import { normalizeStakes, stakesTier, reviewModelRequiresTierA } from "./stakes-ladder.mjs";

/** Spawn label + env twin carrying the resolved writer family (written by spawn_worker only; Paseo hands the hook env). */
export const WRITER_FAMILY_LABEL = "vs.writer-family";
export const WRITER_FAMILY_ENV = "VS_WRITER_FAMILY";
/** Where the stamped writer family came from (label | branch | label+branch), for the route metric only (never trusted). */
export const WRITER_SOURCE_LABEL = "vs.writer-source";
export const WRITER_SOURCE_ENV = "VS_WRITER_SOURCE";
/** Caller labels that name the writer explicitly (source a). */
export const WRITER_LABEL_KEYS = Object.freeze(["writerFamily", "writer-family", "writer", "vs.writer-family"]);

/** The review families: who can review whom (B1: model lineage, from server/provider-registry.mjs MODEL_FAMILIES).
 * Claude direct and Claude on agy are one family (same models); DeepSeek is `deepseek` (old records' `opencode` is an
 * alias); GPT is `codex`; qwen/llama resolve from model ids. */
export const REVIEW_FAMILIES = REVIEW_FAMILY_IDS;

/**
 * Review family of a provider/model pair, a route family ("agy-claude"), a family name or alias ("gemini", "opencode"),
 * or a bare model id ("claude-sonnet-5-5", "fable", "deepseek/deepseek-v4-pro", "gpt-5.4"): the registry's model rows
 * decide (a provider serving a model of its own lineage = that family; agy's GPT pool = none). "" when unknown.
 */
export function reviewFamilyOf(provider, model = "") {
  const p = String(provider ?? "").trim().toLowerCase();
  const m = String(model ?? "").trim().toLowerCase();
  if (!p && !m) return "";
  // r4 (rn-ffa6be89bd26 H1): only a whole, well-formed id resolves. A prefix match is not enough: "claude-sonnet-5-5+gemini"
  // and "deepseek+gemini" used to read as claude / deepseek (lineage regexes match a prefix), so a writer naming two
  // families resolved to one and a Review could land on the other. Any text outside the id charset (a writer separator
  // "+" "," whitespace, or ";" "|" ...), a piece naming another family, or a lineage match running into more letters
  // ("deepseekgemini") is "" (unknown: writer readers refuse it, run readers fail closed).
  if (!isWholeId(p) || !isWholeId(m)) return "";
  // Each half is judged by what it names alone (a pair's provider/model fit stays familyOfProviderModel's call:
  // agy-claude + gemini-4-neon is still claude).
  for (const half of [p, m]) {
    const own = half ? reviewFamilyOfRaw(half, "") : "";
    if (own && partialFamilyMatch(half, own)) return "";
  }
  return reviewFamilyOfRaw(p, m);
}

/** r4: the provider / model id charset (lowercased). "" passes (an omitted half). */
const ID_CHARSET = /^(?:[a-z0-9][a-z0-9._:\/@\[\]-]*)?$/;
const isWholeId = (s) => ID_CHARSET.test(s);
/** Id pieces: the text between id punctuation ("opencode-go/claude-opus-5-5[1m]" -> opencode, go, claude, opus, 5, 5, 1m). */
const ID_PIECES = /[-_.:\/@\[\]]+/;

/**
 * r4: true when id text `s` resolved to `fam` only by a partial match. A whole family / alias / provider / route pool name
 * ("opencode-qwen", "agy-claude", "openai") is exact. Otherwise the id is read as "/" segments: leading provider / pool
 * heads ("opencode/", "opencode-go/", "antigravity-cli/") and non-family CLI aliases ("agy/", "antigravity/") are skipped,
 * and a head that spells a family ("gemini/", "google/") is skipped only when it names the SAME family the leaf resolved
 * to (r5, rn-165ac79591d4 M1: "gemini" is an antigravity-cli routeName — over another family's leaf it is a two-family
 * token, refused below, never silently dropped); the last segment is the model leaf, the rest are vendor heads ("ollama/",
 * "meta-llama/", "openrouter/"). No piece may name another family: a piece that is
 * another family, alias or of another lineage ("claude-sonnet-5-5-gemini", "deepseek-google"), a leaf containing another
 * family id ("deepseek-v4gemini"), a vendor head piece starting with one ("geminix/claude-opus-5-5"; heads are only
 * prefix-checked, as "ollama" holds "llama"). And the lineage match must end at a boundary ("deepseekgemini", "qwenx").
 */
function partialFamilyMatch(s, fam) {
  if (!s) return false;
  // Built-in names only: registering a custom provider or family never changes how a built-in id reads (r1 M1).
  const canonicalFamily = builtinFamilyName;
  const known = (t) => Boolean(canonicalFamily(t) || Object.hasOwn(ROUTE_POOLS, t) || PROVIDER_IDS.includes(t));
  if (known(s)) return false;
  const segs = s.split("/");
  // r5 (rn-165ac79591d4 M1) + L1: own-key table reads (a prototype key like "constructor" is not a pool), a family head
  // neutral only when it names `fam`, and a non-family CLI alias skipped via providerOfAlias (idea-2471, registry-driven).
  const skipHead = (t) => Boolean(Object.hasOwn(ROUTE_POOLS, t) || PROVIDER_IDS.includes(t) || (!canonicalFamily(t) && providerOfAlias(t))) || canonicalFamily(t) === fam;
  while (segs.length > 1 && skipHead(segs[0])) segs.shift();
  const leaf = segs.pop() ?? "";
  const foreign = (f) => Boolean(f) && f !== fam;
  const foreignIds = REVIEW_FAMILY_IDS.filter((id) => id !== fam);
  const piecesOf = (t) => t.split(ID_PIECES).filter(Boolean);
  const foreignPiece = (piece) => foreign(canonicalFamily(piece)) || foreign(lineageOfModel(piece));
  if (foreignIds.some((id) => leaf.includes(id)) || piecesOf(leaf).some(foreignPiece)) return true;
  for (const head of segs) {
    if (piecesOf(head).some((piece) => foreignPiece(piece) || foreignIds.some((id) => piece.startsWith(id)))) return true;
  }
  let body = [...segs, leaf].join("/");
  if (body.startsWith(OPENCODE_GO_PREFIX)) body = body.slice(OPENCODE_GO_PREFIX.length);
  const lin = lineageOfModel(body);
  const hit = lin ? MODEL_FAMILIES[lin]?.match.exec(body) : null;
  // The match must end at a boundary: its own last char is punctuation/digit ("claude-", "sonnet5") or the next one is.
  const end = hit ? hit.index + hit[0].length : 0;
  return Boolean(hit && /[a-z]/.test(body.charAt(end - 1)) && /[a-z]/.test(body.charAt(end)));
}

/** r4: a built-in family id or alias -> its family ("google" -> gemini), else "" (custom families never read). */
const BUILTIN_FAMILY_NAMES = new Map(Object.entries(MODEL_FAMILIES).flatMap(([id, f]) => [[id, id], ...(f.aliases ?? []).map((a) => [a, id])]));
const builtinFamilyName = (t) => BUILTIN_FAMILY_NAMES.get(t) ?? "";

/** reviewFamilyOf before the r4 whole-id check (inputs already trimmed + lowercased). */
function reviewFamilyOfRaw(p, m) {
  if (!p) return reviewFamilyOfRaw(m, "");
  // A route pool or registry provider, under any spelling normalizeProviderFamily reads ("agy-claude", "anthropic",
  // "claude-opus-5-5", "gemini-4-neon", "codex", "antigravity-cli/<model>"): the family of the model it serves.
  const route = spawnFamily(p, m) || normalizeProviderFamily(p);
  // custom-provider-family-rows: a registered custom provider resolves like a built-in one (its family row).
  // r5 (rn-165ac79591d4 L1): own-key read — a prototype key ("constructor") is not a route pool.
  if (Object.hasOwn(ROUTE_POOLS, route) || PROVIDER_IDS.includes(route) || isKnownProvider(route)) {
    const slash = p.indexOf("/");
    // opencode-go: the pool's model ids carry the pool prefix ("opencode-go/deepseek-v4.1-flash"), so the whole string is the model.
    // idea-2471: the head is stripped at ANY registered spelling of the provider (id or alias: "antigravity-cli/", "agy/",
    // "antigravity/") — exactly the head normalizeProviderFamily read as this provider for `route` (providerOfAlias reads
    // the registry; never a hardcoded provider list), so the model leaf decides the family ("agy/gpt-6.2-sol" is codex,
    // not the provider's default gemini).
    const inline = slash > 0 && ROUTE_POOLS[p.slice(0, slash)]?.modelPrefix ? p : slash > 0 && providerOfAlias(p.slice(0, slash)) ? p.slice(slash + 1) : "";
    return familyOfProviderModel(route, m || inline);
  }
  // A family name or alias ("google", "deepseek", "openai"), else a bare model id ("fable", "deepseek/deepseek-v4-pro").
  return canonicalFamily(p) || lineageOfModel(p) || lineageOfModel(m);
}

/** Route families (resolveRoute order entries) that belong to a review family (family aliases read too). */
export function routeFamiliesOf(reviewFamily) {
  return routesOfFamily(reviewFamily);
}

const clean = (v) => (typeof v === "string" ? v.trim() : "");

/** One writer token (a writerTokensOf entry) as text: null/undefined = "" (an empty token), else String, trimmed. */
function writerTokenText(tok) {
  return tok == null ? "" : String(tok).trim();
}

/**
 * r3 (rn-c8c58f1e8300 H1): the ONE reading of a writer value. Every token review-rule.mjs writerTokensOf yields (a string's
 * "+"/","/whitespace pieces; r4: an array entry's pieces, split the same way; null as one empty token) is judged by
 * reviewFamilyOf, which reads only a whole id (r4: "claude-sonnet-5-5-gemini" is invalid, never claude): `families`
 * = the known ones (order kept, deduped), `invalid` = the rest as given ("" for an empty token, deduped). Validation and
 * family extraction both read this, so an accepted token always reaches the gate with its family (["gemini"] excludes
 * gemini exactly like "gemini"). undefined = not given (both empty).
 * @param {unknown} raw
 * @returns {{families: string[], invalid: string[]}}
 */
export function readWriterValue(raw) {
  const families = [];
  const invalid = [];
  for (const tok of writerTokensOf(raw)) {
    const t = writerTokenText(tok);
    const f = reviewFamilyOf(t);
    if (f) {
      if (!families.includes(f)) families.push(f);
    } else if (!invalid.includes(t)) invalid.push(t);
  }
  return { families, invalid };
}

/** Families named by a writer value ("claude", "claude+gemini", ["gemini", "claude"]); unknown tokens dropped (readWriterValue). */
export function parseWriterFamilies(raw) {
  return readWriterValue(raw).families;
}

/** Source (a): the writer families every explicit spawn label names (union across WRITER_LABEL_KEYS), [] when none. */
export function explicitWriterFamilies(labels) {
  const out = [];
  if (!labels || typeof labels !== "object") return out;
  for (const k of WRITER_LABEL_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(labels, k)) continue;
    for (const f of parseWriterFamilies(labels[k])) if (!out.includes(f)) out.push(f);
  }
  return out;
}

/**
 * r2 (rn-919b2d98d937 H2): the explicit writer tokens that name no known family, as given ("" for an empty token), so the
 * spawn can refuse them instead of parseWriterFamilies dropping them (fail open). `raw` is one writer value (a label or the
 * env twin): undefined = not given ([]); anything else is read by readWriterValue (review-rule.mjs writerTokensOf: null, ""
 * and whitespace are one empty token, an empty list piece "claude+" is one too). Legacy spellings reviewFamilyOf reads
 * ("claude-cross", "opencode", "agy-claude", model ids) are valid tokens, exactly as parseWriterFamilies keeps them.
 */
export function invalidWriterTokensOf(raw) {
  return readWriterValue(raw).invalid;
}

/** r2 H2: invalid tokens of every explicit writer label (WRITER_LABEL_KEYS present on `labels`, union, first-seen order). */
export function invalidWriterTokens(labels) {
  const out = [];
  if (!labels || typeof labels !== "object") return out;
  for (const k of WRITER_LABEL_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(labels, k)) continue;
    for (const t of invalidWriterTokensOf(labels[k])) if (!out.includes(t)) out.push(t);
  }
  return out;
}

/**
 * r3 H1: the vs.writer-family stamp spawn_worker forwards for a Review spawn: every explicit writer label's families, then
 * its invalid tokens (so the hook refuses them). An invalid token is stamped so it re-reads as invalid once joined with
 * "+": empty = "?". r4: tokens hold no separator any more (array entries are split like strings); the "_" mapping stays as
 * a guard.
 */
export function writerStampOf(labels) {
  const out = [...explicitWriterFamilies(labels)];
  for (const t of invalidWriterTokens(labels)) {
    const s = t.replace(/[+,\s]+/g, "_") || "?";
    if (!out.includes(s)) out.push(s);
  }
  return out;
}

/** r2 H2: the refusal text for invalid writer tokens (formatReviewWaits' unknown-writer branch, "?" for an empty token). */
export function formatInvalidWriterRefusal(families, invalid) {
  if (invalid.includes("Co-Authored-By")) {
    return "writer family unknown in a Co-Authored-By trailer. Check the review range and relabel the writer run with its branch or unit.";
  }
  return formatReviewWaits({ writer: [...(families ?? []), ...invalid.map((t) => t || "?")] });
}

/** Last path segment of a cwd, lowercased ("" for a main checkout with no /worktrees/ segment). */
export function worktreeNameOfCwd(cwd) {
  const norm = clean(cwd).replace(/\\/g, "/").replace(/\/+$/, "");
  if (!/\/worktrees\//i.test(norm)) return "";
  return norm.slice(norm.lastIndexOf("/") + 1).toLowerCase();
}

/** The unit branch a Review spawn is about: `branch` / `unit` label, else the worktree it runs in. "" when unknown. */
export function reviewBranchOf(labels, cwd) {
  return reviewBranchesOf(labels, cwd)[0] ?? "";
}

/**
 * Every branch name a Review spawn points at: `branch` label, `unit` label and the spawn cwd's worktree basename (deduped,
 * that order). All are looked up, so a `branch` label naming some other unit cannot hide the worktree's real writer.
 */
export function reviewBranchesOf(labels, cwd) {
  const out = [];
  for (const raw of [clean(labels?.branch), clean(labels?.unit), worktreeNameOfCwd(cwd)]) {
    const b = raw.replace(/^origin\//, "").toLowerCase();
    if (b && !out.includes(b)) out.push(b);
  }
  return out;
}

const NON_CODE_PROFILE_RE = /^(?:pre-check|check|audit|scout|ux[\s_-]*review)/i;

/** True when an agent record is an implementer-side run for writer-family purposes (a worker that is not a reviewer). */
export function isWriterRun(a) {
  if (!a || typeof a !== "object") return false;
  const labels = a.labels ?? {};
  const role = clean(labels.role || a.role).toLowerCase();
  if (role && role !== "worker") return false;
  if (labels.digestFor) return false;
  if (isReviewerAgent(a)) return false;
  const profile = clean(labels.profile || a.profile);
  // Pre-checks / scouts / audits verify, they don't write the unit.
  if (NON_CODE_PROFILE_RE.test(profile)) return false;
  return true;
}

/**
 * idea-3269 / Solid287 H1: worker runs excluded from isWriterRun solely by a non-code profile name (UX Review, audit,
 * check, scout). They never enter normal writer candidates and never explain a commit; cumulativeWriters adds them only
 * as extra writers (to exclude their family) when their own worktree's HEAD reflog (`st.made`) contains an in-scope
 * commit whose time overlaps their window (or, in a shared builder worktree, when their log shows a commit/merge/rebase/
 * pull call or cannot be safely read).
 */
export function isCommitCapableNonWriter(a) {
  if (!a || typeof a !== "object") return false;
  const labels = a.labels ?? {};
  const role = clean(labels.role || a.role).toLowerCase();
  if (role && role !== "worker") return false;
  if (labels.digestFor) return false;
  const profile = clean(labels.profile || a.profile);
  if (!NON_CODE_PROFILE_RE.test(profile)) return false;
  return !isReviewerAgent(a);
}

/**
 * Every branch name a writer run is matched by: its `branch` label first (idea-2840: recorded at spawn from the worktree's
 * branch), its `unit` label, its worktree basename, and (idea-2840) with `worktrees` (review-writer-evidence.mjs
 * loadRunWorktrees) the branches its worktree's git state shows: the HEAD branch and every branch its HEAD reflog checked
 * out. Lowercased. The git state only widens the names; no label or name ever narrows them.
 */
export function runBranchNames(a, worktrees = null) {
  const labels = a?.labels ?? {};
  const names = [clean(labels.branch).toLowerCase(), clean(labels.unit).toLowerCase(), worktreeNameOfCwd(a?.cwd)];
  for (const raw of [labels.branch, labels.unit]) {
    const bare = clean(raw).replace(/^origin\//, "").toLowerCase();
    if (bare) names.push(bare);
  }
  const state = worktrees?.get?.(clean(a?.cwd));
  for (const b of state?.branches ?? []) names.push(clean(b).toLowerCase());
  return [...new Set(names.filter(Boolean))];
}

/**
 * The candidate writer runs of a branch: writer runs whose `branch` / `unit` label, worktree basename or (idea-2840, with
 * `worktrees`) worktree git branch is the branch.
 */
export function branchWriterRuns(branch, agents, worktrees = null) {
  const want = clean(branch).toLowerCase();
  if (!want || !Array.isArray(agents)) return [];
  const out = [];
  for (const raw of agents) {
    const a = raw?.agent ?? raw;
    if (!isWriterRun(a)) continue;
    if (runBranchNames(a, worktrees).includes(want)) out.push(a);
  }
  return out;
}

/** A run's lifetime window for commit matching (writerRunsByEvidence's slack), from its record; null when unknown. */
function recordWindow(a) {
  const start = isoMs(a?.createdAt);
  const end = Math.max(isoMs(a?.updatedAt) || -Infinity, isoMs(a?.lastActivityAt) || -Infinity, start);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return [start - COMMIT_SLACK_BEFORE_MS, end + COMMIT_SLACK_AFTER_MS];
}

/**
 * idea-2840: widen a branch's candidate writer runs with the git record of where the scope's commits were made, for writers
 * whose worktree name is not the branch and who carry no `branch` label. `commits` = the scope (writerRunsByEvidence form).
 *   - made here: a writer run whose worktree's HEAD reflog made an in-scope commit is a candidate (the worktree may since
 *     have switched branch);
 *   - worktree gone or unreadable (fail closed): a writer run of this repo's sanctuary whose lifetime holds an in-scope
 *     own commit's time (or is unknown) is a candidate when its own runner log names the branch or a worktree on it
 *     (`namesBranch(run, names, { times })` true), and an `extra` writer when that log cannot be read (null): it counts as
 *     a writer but never explains a commit, so an unrecorded committer is never hidden behind it. A readable log that never
 *     names the branch drops it only when (idea-2841 M1) it shows no call that may have made an in-scope commit at `times`
 *     (the commit times inside its lifetime); otherwise namesBranch returns null and it stays an extra.
 * Returns { runs: candidates (the given runs first), extras }.
 */
export async function widenBranchRuns({ runs = [], names = [], agents = [], worktrees = null, commits = [], namesBranch = null } = {}) {
  const out = [...runs];
  const extras = [];
  if (!worktrees?.get || !Array.isArray(agents)) return { runs: out, extras };
  const scope = (Array.isArray(commits) ? commits : []).filter((c) => c?.inScope);
  if (!scope.length) return { runs: out, extras };
  const shas = new Set(scope.map((c) => clean(c.sha).toLowerCase()).filter(Boolean));
  const times = scope.filter((c) => !c.merge && !c.isMerge).flatMap((c) => [c.authorMs, c.commitMs]).filter(Number.isFinite);
  const want = new Set(names.map((n) => clean(n).replace(/^origin\//, "").toLowerCase()).filter(Boolean));
  // Names a gone run's log may use for the branch: the branch itself and every live worktree on it.
  const logNames = new Set(want);
  for (const [cwd, st] of worktrees) if (st?.branches?.some((b) => want.has(b))) logNames.add(worktreeNameOfCwd(cwd));
  logNames.delete("");
  for (const raw of agents) {
    const a = raw?.agent ?? raw;
    if (out.includes(a) || !isWriterRun(a)) continue;
    const st = worktrees.get(clean(a.cwd));
    if (!st) continue;
    if (!st.unreadable) {
      if ([...(st.made ?? [])].some((sha) => shas.has(sha))) out.push(a);
      continue;
    }
    const w = recordWindow(a);
    const inside = w ? times.filter((t) => t >= w[0] && t <= w[1]) : times;
    if (w && !inside.length) continue;
    let named = null;
    try {
      // idea-2841 M1: the commit times it may have made, so a silent log drops the run only when it shows no commit call.
      named = typeof namesBranch === "function" ? await namesBranch(a, [...logNames], { times: inside }) : null;
    } catch {
      named = null;
    }
    if (named === true) out.push(a);
    else if (named !== false) extras.push(a);
  }
  return { runs: out, extras };
}

const familyOfRun = (a) => reviewFamilyOf(a.provider, a.model || a.labels?.["vs.model"]);

/**
 * B3: the writer families one writer run counts as: { families, unresolved }. A run whose family resolves = [it]. A run
 * that names a provider or model but resolves to "" (a model of a lineage its provider has no row for, an unknown model on
 * a multi-family provider, an unregistered provider) fails closed: its model's lineage when known (a GPT id on opencode ->
 * codex), else every family its provider serves,
 * else every review family; `unresolved` = true, which blocks every cross-line grant (crossLineBlocker). A record with
 * neither provider nor model names no writer (unchanged).
 */
export function writerFamiliesOfRun(a) {
  const f = familyOfRun(a);
  if (f) return { families: [f], unresolved: false };
  const provider = clean(a?.provider);
  const model = modelOfRun(a);
  if (!provider && !model) return { families: [], unresolved: false };
  const lin = lineageOfModel(model);
  if (lin) return { families: [lin], unresolved: true };
  const route = normalizeProviderFamily(provider);
  const served = route ? servedFamilies(route) : [];
  return { families: served.length ? served : [...REVIEW_FAMILY_IDS], unresolved: true };
}

// ---------------------------------------------------------------------------------------------------------------------
// idea-1782 / idea-1785 (@bug): who WROTE the branch (or the reviewed range), not who ran on it.
// Two records the Review caller cannot forge are joined: the runner's own log of each candidate run (created/last event
// time, and every tool call it made) and the branch's commits in git (author + committer time). A run is a writer when
//   - it is still running (it may yet write), or
//   - an in-scope commit's author or committer time falls inside its lifetime (commit attribution), or
//   - its runner log is missing/unreadable or it has no known lifetime (cannot tell: fail closed), or
//   - it made a may-write tool call after its own last commit on the branch (all of them when it never committed): edits it
//     left for someone else to commit (fail closed: any edit tool, any shell command not provably read-only).
//     idea-2950 A (gate audit 12-19 row 19): a structured file edit (Edit / Write / apply_patch, ACP edit / delete / move) in
//     its cwd always counts. A call that only MAY write (a shell command off the read-only allowlist, a command cut at the
//     ACP cap, an unknown tool, a subagent) counts unless the host observed that it left nothing: its worktree on the
//     reviewed branch is clean now (`git status`, untracked files included, no assume-unchanged / skip-worktree entry), no
//     HEAD / branch / stash ref or reflog changed since the call (file mtimes, not git dates), and no commit in the evidence
//     is dated that new (evidence.observed, review-writer-evidence.mjs observeRunWorktrees). No observation (no worktree,
//     a missing or unreadable reflog, an old-shape activity record) = counts, as before. BELOW TIER A ONLY: an end-state
//     snapshot cannot prove an opaque command wrote nothing elsewhere (rn-1db3cb58c13a H1/H3 residuals), so the Tier A
//     record (cumulativeWriters) never passes `observed`.
// Fallback to every candidate run (the pre-1782 rule) when the evidence is missing or a non-merge in-scope commit belongs to
// no candidate run's lifetime (a lead commit, a cherry-pick, a rewritten date): an unexplained commit never shrinks the set.
// Scope = the reviewed range when the Review spawn names a base (reviewRangeBaseOf) that is an ancestor of the branch tip,
// else the whole branch (fork point..tip). The range end is always the branch tip, never the caller's.
// Known limit: a run that commits only part of its edits (`git add a; git commit`) and leaves the rest for the next run is
// judged by its tool calls after its last commit; its edits made before that commit and left unstaged are not seen. A
// background command is judged when it starts: one started before the run's last commit and still writing after it is not
// seen. Branch names are matched lowercased; a mixed-case branch has no such ref, so its evidence is null (every run counts).
// ---------------------------------------------------------------------------------------------------------------------

/** Labels on a Review spawn naming the reviewed range: `<base>` or `<base>..<tip>` (runner evidence ignores the tip). */
export const REVIEW_RANGE_LABEL_KEYS = Object.freeze(["reviewRange", "review-range", "reviewBase", "review-base"]);
/**
 * Clock slack around a run's lifetime when matching commit times. Same machine, one clock: a run's own commit happens inside
 * a tool call whose result event is logged after it, so its time is <= the run's last event; git stores whole seconds
 * (floored). Wider slack would hand the next run's first commits to a run cancelled just before it (idea-1782 tui-b7d).
 */
export const COMMIT_SLACK_BEFORE_MS = 2 * 1000;
export const COMMIT_SLACK_AFTER_MS = 10 * 1000;
/** git commit times are floored to the second: the `git commit` call itself can be logged up to 1 s after its commit time. */
const COMMIT_TIME_FLOOR_MS = 1000;
/**
 * idea-2950 A: a ref / reflog change or commit this close before a may-write call (or any time after it) may hold the
 * call's effect: the observation then clears nothing. Covers whole-second reflog / commit times and the runner log's lag.
 */
export const OBSERVED_CHANGE_SLACK_MS = 60 * 1000;

/** The base commit-ish a Review spawn's range label names ("" when none). Only revision-safe characters are accepted. */
export function reviewRangeBaseOf(labels) {
  for (const k of REVIEW_RANGE_LABEL_KEYS) {
    const raw = clean(labels?.[k]);
    if (!raw) continue;
    const base = raw.split("..")[0].trim();
    if (/^[A-Za-z0-9][A-Za-z0-9._/@~^-]{0,199}$/.test(base) && !base.includes("..")) return base;
  }
  return "";
}

// Shell read-only classifier. rn-8226a3cc77fe: a minimal allowlist, small enough to be obviously right (third round of
// bypasses: the per-program parsers for sed, awk, find, sort, uniq, printf ... are gone). A shell call is read-only ONLY when
//   - the text is one line of tab / printable ASCII with no `#`, no `\` and no quote right before `<` / `>`
//     (rn-d9a4399c6247: the tokenizer models no comments or escapes; it does not learn more bash, the input fails closed);
//   - every word is plain literal text: any unquoted `$` or backtick (in double quotes too), glob `*?[`, brace `{a,b}`,
//     heredoc / here-string, subshell or process substitution `( )`, background `&` or `|&` makes it may-write;
//   - its segments are joined only by `|`, `&&`, `||` or `;`;
//   - every segment runs a program in READ_ONLY_PROGRAMS, named bare, whose arguments cannot write a file or run a command
//     (git and vs: a few read-only subcommands, no global flags; grep: known flags only). Everything else may write,
//     including an assignment, sed, awk, printf, sort, uniq, find, jq, rg, test / [ / [[ (their arithmetic runs `a[$(...)]`),
//     every interpreter and every program not listed;
//   - every output redirect goes to /dev/null, /dev/stdout or /dev/stderr (or dups / closes an fd).
// Over-counting writers only restores the older, stricter result (more writer families).
// Known limit: git runs programs named in the repo config (core.fsmonitor on status / diff, a diff textconv driver on
// diff / log -p / show / blame). Planting one (`git config ...`) is itself a write, judged at its own time; a run that
// planted one before its last commit and triggers it after is the same limit as edits left unstaged before that commit.
export const READ_ONLY_PROGRAMS = Object.freeze([
  "cat", "head", "tail", "wc", "ls", "pwd", "cd", "echo", "true", "false", "exit", "grep", "git", "vs",
]);
/** Programs whose every option and operand only reads (GNU coreutils / bash builtins: no option writes or runs anything). */
const ANY_ARGS_PROGRAMS = new Set(["cat", "head", "tail", "wc", "ls", "pwd", "cd", "echo", "true", "false", "exit"]);
// Compound-command words stripped from the front of a segment (`then cat a`, `done`); no `for` / `select` (they assign a
// variable: `for PATH in /tmp/x; do cat a; done` runs /tmp/x/cat) and no `case` (its patterns need `)`).
const SHELL_LEAD_KEYWORDS = new Set(["if", "then", "else", "elif", "fi", "while", "until", "do", "done", "!", "{", "}"]);
/** Unquoted `{ }` alone as a whole word are a command group; inside a word, `[ ] { }` are glob / brace syntax. */
const STANDALONE_BRACKET_WORDS = new Set(["{", "}"]);
const DURATION_RE = /^\d+(?:\.\d+)?[smhd]?$/;
const SAFE_REDIRECT_RE = /^\/dev\/(?:null|stdout|stderr)$/;
/** The word after `>&` that duplicates or closes an fd (`2`, `2-`, `-`) instead of naming a file. */
const FD_DUP_RE = /^(?:\d+-?|-)(?=$|[ \t\n;|&<>])/;
/**
 * rn-d9a4399c6247 H1 / L1: input the tokenizer does not model fails closed before tokenizing (over-counting is the safe side).
 * Only tab and printable ASCII, minus `#` (a comment swallows quotes and `\<newline>` up to the next line) and `\`; no
 * newline or CR; no quote right before `<` / `>` (`'2'>&1` is a word, not an fd).
 */
const SHELL_UNSAFE_INPUT_RE = /[^\t\x20-\x7e]|[#\\]|['"][<>]/;

/**
 * Split a shell command into words ({ w }) and operators ({ op: ";" | "<" }, { redir: true }), quotes stripped.
 * null (cannot tell: may write) on any expansion, glob, substitution, heredoc, subshell, background job or unbalanced quote.
 */
function shellWords(cmd) {
  const toks = [];
  let cur = "";
  let has = false;
  let bracket = false;
  let quoted = false; // the word so far has a quote: `''2>` is the word 2, not fd 2
  let bad = false;
  const push = () => {
    if (has) {
      if (bracket && !STANDALONE_BRACKET_WORDS.has(cur)) bad = true; // `[ab].ts`, `{a,b}`: glob / brace expansion
      toks.push({ w: cur });
    }
    cur = ""; has = false; bracket = false; quoted = false;
  };
  for (let i = 0; i < cmd.length && !bad; i++) {
    const c = cmd[i];
    if (c === "'") {
      const j = cmd.indexOf("'", i + 1);
      if (j < 0) return null; // unbalanced: cannot tell
      cur += cmd.slice(i + 1, j); has = true; quoted = true; i = j; continue;
    }
    if (c === '"') {
      let j = i + 1;
      let body = "";
      for (; j < cmd.length && cmd[j] !== '"'; j++) {
        const d = cmd[j];
        if (d === "\\" && j + 1 < cmd.length && '$`"\\\n'.includes(cmd[j + 1])) {
          if (cmd[j + 1] !== "\n") body += cmd[j + 1];
          j++;
          continue;
        }
        if (d === "$" || d === "`") return null; // expansion / substitution inside double quotes: fail closed
        body += d;
      }
      if (j >= cmd.length) return null;
      cur += body; has = true; quoted = true; i = j; continue;
    }
    if (c === "\\" && i + 1 < cmd.length) {
      if (cmd[i + 1] === "\n") { i++; continue; }
      cur += cmd[i + 1]; has = true; quoted = true; i++; continue;
    }
    // No expansion of any kind (`$X`, `${X}`, `$(...)`, `$'...'`, backticks, globs), no heredoc / here-string, no subshell,
    // process substitution, extglob or function definition (`(`, `)`).
    if (c === "$" || c === "`" || c === "*" || c === "?" || c === "(" || c === ")") return null;
    if (c === "<" && cmd[i + 1] === "<") return null;
    if (c === " " || c === "\t") { push(); continue; } // bash splits on IFS only: other whitespace is part of a word
    if (c === "\n" || c === ";") { push(); toks.push({ op: ";" }); continue; }
    if (c === "&" && cmd[i + 1] === "&") { push(); toks.push({ op: ";" }); i++; continue; }
    if (c === "|") {
      if (cmd[i + 1] === "&") return null; // |&
      push(); toks.push({ op: ";" }); if (cmd[i + 1] === "|") i++; continue;
    }
    if (c === "&" && cmd[i + 1] === ">") { push(); toks.push({ redir: true }); i += cmd[i + 2] === ">" ? 2 : 1; continue; }
    if (c === "&") return null; // background job
    if (c === ">") {
      // `2>&1`, `2>/dev/null`: the fd digits before > belong to the redirect.
      if (!quoted && /^\d+$/.test(cur)) { cur = ""; has = false; } else push();
      if (cmd[i + 1] === ">") i++;
      if (cmd[i + 1] === "&") {
        // >&2 / 2>&1 / >&- / >&2-: fd duplication, no file. `>&file` (any other word, `>&1-2` too: rn-8226a3cc77fe L1)
        // writes stdout+stderr to the file.
        const fd = FD_DUP_RE.exec(cmd.slice(i + 2));
        if (fd) { i += 1 + fd[0].length; continue; }
        i++;
      }
      toks.push({ redir: true });
      continue;
    }
    if (c === "<") { push(); toks.push({ op: "<" }); continue; }
    if (c === "[" || c === "]" || c === "{" || c === "}") bracket = true;
    cur += c; has = true;
  }
  if (bad) return null;
  push();
  return bad ? null : toks;
}

function segmentMayWrite(words) {
  let i = 0;
  while (i < words.length && SHELL_LEAD_KEYWORDS.has(words[i])) i++;
  // `timeout <duration> <program>` only: any timeout flag (-k, --signal) may hide the real program.
  while (words[i] === "timeout") {
    if (!DURATION_RE.test(words[i + 1] ?? "")) return true;
    i += 2;
  }
  if (i >= words.length) return false;
  const prog = words[i];
  const args = words.slice(i + 1);
  if (ANY_ARGS_PROGRAMS.has(prog)) return false;
  if (prog === "grep") return grepMayWrite(args);
  if (prog === "git") return gitMayWrite(args);
  if (prog === "vs") return vsMayWrite(args);
  return true; // sed, awk, printf, sort, uniq, find, jq, python, node, an assignment, a path, anything unknown
}

// grep: known flags only (none of GNU grep's writes or runs anything; an unknown one is not judged). `-` and every word
// after `--` are operands.
const GREP_SHORT = "EFGPiyvwxcLlqsbHhnTZzaIrRUo";
const GREP_SHORT_VALUED = "ABCmefdD";
const GREP_LONG_RE = /^--(?:extended-regexp|fixed-strings|basic-regexp|perl-regexp|ignore-case|no-ignore-case|word-regexp|line-regexp|null-data|no-messages|invert-match|count|colou?r(?:=(?:never|always|auto))?|files-without-match|files-with-matches|only-matching|quiet|silent|byte-offset|with-filename|no-filename|line-number|initial-tab|null|text|recursive|dereference-recursive|line-buffered|binary|(?:regexp|file|max-count|label|after-context|before-context|context|binary-files|devices|directories|exclude|exclude-from|exclude-dir|include)=.*)$/;

function grepMayWrite(args) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") return false;
    if (!a.startsWith("-") || a === "-") continue;
    if (a.startsWith("--")) {
      if (GREP_LONG_RE.test(a)) continue;
      return true;
    }
    if (/^-\d+$/.test(a)) continue; // -3: context lines
    for (let j = 1; j < a.length; j++) {
      const ch = a[j];
      if (GREP_SHORT.includes(ch)) continue;
      if (GREP_SHORT_VALUED.includes(ch)) { if (j === a.length - 1) i++; break; }
      return true;
    }
  }
  return false;
}

// git: no global flag (-c, -C, --exec-path, --git-dir ... set config or a command git will run) and a few read-only
// subcommands (help runs a browser / man viewer, fetch runs core.sshCommand / uploadpack, grep -O a pager: not listed).
const GIT_READ_ONLY = new Set([
  "status", "log", "show", "diff", "rev-parse", "rev-list", "merge-base", "ls-files", "ls-tree", "cat-file", "blame",
  "describe", "shortlog",
]);
const BRANCH_READ_FLAG_RE = /^(?:-a|-r|-v|-vv|--all|--remotes|--show-current|--sort=.*|--format=.*|--color(?:=.*)?|--no-color|--verbose|--no-abbrev|--abbrev=.*)$/;
const BRANCH_LIST_FLAG_RE = /^(?:--list|-l|--contains|--no-contains|--merged|--no-merged|--points-at)$/;

/** One git option that writes a file or runs a command (--output and its prefixes, --ext-diff, -O<pager> ...) for `sub`. */
function gitArgMayWrite(a, sub) {
  if (/^-[^-]*O/.test(a) || a === "-o") return true; // grep -O[<pager>] runs it (diff's -O<orderfile> is over-counted)
  // Long options that write a file or run a command, prefixes included: one list with the read-only git gate. `sub` scopes
  // the exact --text / --filter reads to the subcommands that have them (1219C-G sol H1: `cat-file --text` is --textconv).
  return isGitWriteLongOption(a, sub);
}

function gitMayWrite(args) {
  const sub = args[0] ?? "";
  // Every word, `--` included (1219C-G sol H2): git may read a `--` as an option's value and keep parsing options after it.
  const opts = args.slice(1);
  if (sub === "branch") {
    // Listing only: no args, or read-only flags, with name operands only under a listing flag (--list / --contains ...).
    // A formatting flag (--format, --sort, -v ...) is not a listing flag: `branch --format=x new` creates a branch.
    const listing = opts.some((a) => BRANCH_LIST_FLAG_RE.test(a));
    return opts.includes("--") || !opts.every((a) => BRANCH_READ_FLAG_RE.test(a) || BRANCH_LIST_FLAG_RE.test(a) || (listing && !a.startsWith("-")));
  }
  if (!GIT_READ_ONLY.has(sub)) return true; // a global flag, a write, an alias, anything unknown
  return opts.some((a) => gitArgMayWrite(a, sub));
}

/** vs: who, status, verdict, and `vs log` reading the Squad log (`--since-me [--limit N] [--peek]`). */
function vsMayWrite(args) {
  const sub = args[0] ?? "";
  if (sub === "who" || sub === "status" || sub === "verdict") return false;
  if (sub !== "log") return true;
  for (let i = 1; i < args.length; i++) {
    if (args[i] === "--since-me" || args[i] === "--peek") continue;
    if (args[i] === "--limit" && /^\d+$/.test(args[i + 1] ?? "")) { i++; continue; }
    return true; // `vs log <type> "<text>"` writes an entry
  }
  return false;
}

const MAX_SYMLINK_HOPS = 40;
const SPECIAL_FS_ROOT_RE = /^\/(?:proc|sys|dev)(?:\/|$)/;

function isSpecialFsPath(p) {
  if (!p || typeof p !== "string") return true;
  return SPECIAL_FS_ROOT_RE.test(p) || SPECIAL_FS_ROOT_RE.test(path.resolve(p));
}

/**
 * idea-3677 / Solid223 H2 / Solid277 H2: resolve symlinks on the nearest existing parent of `target`.
 * Walks hop-by-hop when `readlinkSync` is available so a symlink into `/proc`, `/sys`, or `/dev` is caught before
 * kernel expansion turns `/proc/self/cwd` into the judge process's own cwd. Fails closed (null) on dangling symlinks,
 * excessive symlink depth, or any non-ENOENT/ENOTDIR stat error.
 *
 * Residual (Solid277 L3): judge-time resolution cannot see a symlink that existed at write time and was removed before review.
 */
function resolveRealTargetPath(target, fsOps = fs, { rejectSpecialFs = false, _hops = 0, _requireExist = false } = {}) {
  let cur = path.resolve(target);
  if (rejectSpecialFs && isSpecialFsPath(cur)) return null;
  if (typeof fsOps.readlinkSync !== "function") {
    const tail = [];
    while (true) {
      try {
        const real = fsOps.realpathSync(cur);
        if (rejectSpecialFs && isSpecialFsPath(real)) return null;
        return tail.length ? path.join(real, ...tail.reverse()) : real;
      } catch (err) {
        if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") return null;
        if (_requireExist) return null;
        try {
          if (fsOps.lstatSync(cur)?.isSymbolicLink?.()) return null;
        } catch (lstatErr) {
          if (lstatErr?.code !== "ENOENT" && lstatErr?.code !== "ENOTDIR") return null;
        }
        const parent = path.dirname(cur);
        if (parent === cur) return null;
        tail.push(path.basename(cur));
        cur = parent;
      }
    }
  }
  const root = path.parse(cur).root;
  let rest = cur.slice(root.length).split(path.sep).filter(Boolean);
  let resolved = root;
  let hops = _hops;
  while (rest.length > 0) {
    const seg = rest.shift();
    if (seg === "." || !seg) continue;
    if (seg === "..") {
      resolved = path.dirname(resolved);
      if (rejectSpecialFs && isSpecialFsPath(resolved)) return null;
      continue;
    }
    const next = path.join(resolved, seg);
    if (rejectSpecialFs && isSpecialFsPath(next)) return null;
    let st;
    try {
      st = fsOps.lstatSync(next);
    } catch (err) {
      if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
        if (_requireExist) return null;
        const full = path.join(next, ...rest);
        return rejectSpecialFs && isSpecialFsPath(full) ? null : full;
      }
      return null;
    }
    if (st?.isSymbolicLink?.()) {
      if (++hops > MAX_SYMLINK_HOPS) return null;
      let link;
      try {
        link = fsOps.readlinkSync(next);
      } catch {
        return null;
      }
      if (!link || typeof link !== "string") return null;
      if (rejectSpecialFs && path.isAbsolute(link) && SPECIAL_FS_ROOT_RE.test(link)) return null;
      const linkTarget = path.isAbsolute(link) ? path.resolve(link) : path.resolve(resolved, link);
      if (rejectSpecialFs && isSpecialFsPath(linkTarget)) return null;
      const nextResolved = resolveRealTargetPath(linkTarget, fsOps, { rejectSpecialFs, _hops: hops, _requireExist: true });
      if (!nextResolved) return null;
      resolved = nextResolved;
      continue;
    }
    resolved = next;
  }
  return rejectSpecialFs && isSpecialFsPath(resolved) ? null : resolved;
}

function resolveRepoRoots(forbiddenRoots, fsOps = fs) {
  const roots = Array.isArray(forbiddenRoots) ? forbiddenRoots.filter(Boolean) : [];
  if (!roots.length) return null;
  const out = new Set();
  for (const r of roots) {
    if (typeof r !== "string" || !path.isAbsolute(r)) return null;
    const realRoot = resolveRealTargetPath(r, fsOps);
    if (!realRoot) return null;
    out.add(realRoot);
  }
  return [...out];
}

/**
 * Solid277 L2: resolve `cwd` and every forbidden root to real paths once per log (not once per redirect).
 * Returns null on any invalid/unresolvable root (fail closed).
 */
function resolveForbiddenRoots(cwd, forbiddenRoots, fsOps = fs) {
  const c = clean(cwd);
  if (!c || !path.isAbsolute(c)) return null;
  const realCwd = resolveRealTargetPath(c, fsOps);
  const repoRoots = resolveRepoRoots(forbiddenRoots, fsOps);
  if (!realCwd || !repoRoots) return null;
  return [...new Set([realCwd, ...repoRoots])];
}

function pathMatchesRootBoundary(str, root) {
  const norm = root.replace(/\/+$/, "");
  if (!norm) return false;
  let idx = str.indexOf(norm);
  while (idx >= 0) {
    const before = idx === 0 ? "" : str[idx - 1];
    const after = str[idx + norm.length] ?? "";
    const leftOk = !before || /[\s'"=:;,|&<>()]/.test(before);
    const rightOk = !after || /[/\s'";|&<>()]/.test(after);
    if (leftOk && rightOk) return true;
    idx = str.indexOf(norm, idx + 1);
  }
  return false;
}

function isUnderRoot(targetReal, rootReal) {
  if (!targetReal || !rootReal) return true;
  const rel = path.relative(rootReal, targetReal);
  return !(rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel));
}

/** True when any segment in `toks` runs `cd`, `pushd`, or `env -C` / `env --chdir`. */
function commandChangesDir(toks) {
  const checkSeg = (words) => {
    let i = 0;
    while (i < words.length && SHELL_LEAD_KEYWORDS.has(words[i])) i++;
    while (words[i] === "timeout") {
      if (!DURATION_RE.test(words[i + 1] ?? "")) return true;
      i += 2;
    }
    while (words[i] === "builtin" || words[i] === "command") {
      i++;
      while (i < words.length && words[i].startsWith("-") && words[i] !== "--") i++;
      if (words[i] === "--") i++;
    }
    if (i >= words.length) return false;
    const base = path.posix.basename(words[i]);
    if (base === "cd" || base === "pushd") return true;
    if (base === "env") {
      for (const a of words.slice(i + 1)) {
        if (a === "--") break;
        if (a === "-C" || a.startsWith("-C") || a === "--chdir" || a.startsWith("--chdir=") || /^-[^-]*C/.test(a)) return true;
      }
    }
    return false;
  };
  let words = [];
  for (let k = 0; k < toks.length; k++) {
    const t = toks[k];
    if (t.redir || t.op === "<") { k++; continue; }
    if (t.op) {
      if (checkSeg(words)) return true;
      words = [];
      continue;
    }
    words.push(t.w);
  }
  return checkSeg(words);
}

// L1 (Solid299): files and dirs git reads/executes outside the repo that could indirectly tamper with git behavior.
const GIT_EXTERNAL_SEG_RE = /^\.(?:gitconfig|gitattributes|gitignore|gitignore_global|gitmodules|git-credentials|gitcookies|git|ssh|gnupg)$|^fsmonitor$/i;
const GIT_EXTERNAL_PATH_RE = /(?:^|\/)(?:\.config\/git|etc\/git(?:config|attributes|ignore)?)(?:\/|$)/i;

function isUnderNormPath(normPath, normRoot, caseInsensitive) {
  const p = caseInsensitive ? normPath.toLowerCase() : normPath;
  const r = caseInsensitive ? normRoot.toLowerCase() : normRoot;
  return p === r || p.startsWith(`${r}/`);
}

function isGitReadExternalPath(rawPath, env = process.env) {
  if (!rawPath || typeof rawPath !== "string") return true;
  const norm = rawPath.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!norm) return true;
  if (GIT_EXTERNAL_PATH_RE.test(norm)) return true;
  const segs = norm.split("/");
  if (segs.some((s) => GIT_EXTERNAL_SEG_RE.test(s))) return true;
  if (env && typeof env === "object") {
    const ci = path.sep === "\\";
    for (const key of ["GIT_CONFIG_GLOBAL", "GIT_CONFIG_SYSTEM", "GIT_CONFIG", "GIT_TEMPLATE_DIR", "GIT_EXEC_PATH"]) {
      const val = clean(env[key]);
      if (!val || !path.isAbsolute(val) || val === "/dev/null") continue;
      const evNorm = val.replace(/\\/g, "/").replace(/\/+$/, "");
      if (evNorm && isUnderNormPath(norm, evNorm, ci)) return true;
    }
    const xdg = clean(env.XDG_CONFIG_HOME);
    if (xdg && path.isAbsolute(xdg)) {
      const xdgGit = `${xdg.replace(/\\/g, "/").replace(/\/+$/, "")}/git`;
      if (isUnderNormPath(norm, xdgGit, ci)) return true;
    }
  }
  return false;
}

/**
 * idea-3677 / Solid223 H2 / Solid277 H2+L2+L3 / Solid299 L1: a shell redirect target counts as outside ONLY when it is
 * absolute with no `..`, not under scratch (/tmp, .cache), not under /proc, /sys or /dev (written path, any symlink hop,
 * or real path), not a file/dir git reads outside the repo (~/.gitconfig, ~/.config/git/*, $GIT_CONFIG_GLOBAL, etc.),
 * not an existing file with more than one hard link (`nlink > 1`), and its real path (symlinks resolved on nearest
 * existing parent) is not under `cwd`, the managed worktree folder, any `git worktree list` path, or the repo's common dir.
 * Anything else counts as a write.
 */
function isSafeExternalRedirect(target, redirectOpts) {
  if (!redirectOpts || typeof redirectOpts !== "object") return false;
  const t = clean(target);
  const c = clean(redirectOpts.cwd);
  if (!t || !c || !path.isAbsolute(c) || !path.isAbsolute(t)) return false;
  if (t.split(/[\\/]/).includes("..")) return false;
  const isWin = path.sep === "\\";
  if (isWin) {
    if (win32Unclassifiable(t) || win32Unclassifiable(c)) return false;
    if (WIN32_SCRATCH_PATH_RE.test(win32ScratchForm(t))) return false;
  } else {
    if (SCRATCH_PATH_RE.test(t) || isSpecialFsPath(t)) return false;
  }
  const env = redirectOpts.env ?? process.env;
  if (isGitReadExternalPath(t, env)) return false;
  const fsOps = redirectOpts.fsOps ?? fs;
  const realTarget = resolveRealTargetPath(t, fsOps, { rejectSpecialFs: !isWin });
  if (!realTarget) return false;
  if (redirectOpts.repoRootTracker && Array.isArray(redirectOpts.repoRoots)) {
    for (const r of redirectOpts.repoRoots) {
      if (r && isUnderRoot(realTarget, r)) {
        redirectOpts.repoRootTracker.touched = true;
        break;
      }
    }
  }
  if (isWin ? WIN32_SCRATCH_PATH_RE.test(win32ScratchForm(realTarget)) : (SCRATCH_PATH_RE.test(realTarget) || isSpecialFsPath(realTarget))) {
    return false;
  }
  if (isGitReadExternalPath(realTarget, env)) return false;
  // Solid277 L3: refuse an existing target with more than one hard link (it may share an inode with a worktree file).
  try {
    const st = fsOps.lstatSync(realTarget);
    if (st?.isSymbolicLink?.()) return false;
    if (st && typeof st.nlink === "number" && st.nlink > 1 && !st.isDirectory?.()) return false;
  } catch (err) {
    if (err?.code !== "ENOENT" && err?.code !== "ENOTDIR") return false;
  }
  const resolvedRoots = Array.isArray(redirectOpts.resolvedRoots)
    ? redirectOpts.resolvedRoots
    : resolveForbiddenRoots(c, redirectOpts.forbiddenRoots, fsOps);
  if (!resolvedRoots || !resolvedRoots.length) return false;
  for (const realRoot of resolvedRoots) {
    if (!realRoot || isUnderRoot(realTarget, realRoot)) return false;
  }
  return true;
}

/** True when a shell command may change files: true unless every segment is provably read-only (see the allowlist above). */
export function shellMayWrite(command, redirectOpts = null) {
  // rn-80f82116e662 M3: a missing or blank command is a shell call whose text was lost: cannot tell.
  if (typeof command !== "string" || !command.trim()) return true;
  if (SHELL_UNSAFE_INPUT_RE.test(command)) return true;
  const toks = shellWords(command);
  if (!toks) return true;
  const allowExternalRedirect = Boolean(redirectOpts) && !commandChangesDir(toks);
  let effectiveRedirectOpts = redirectOpts;
  let rootsResolved = Array.isArray(redirectOpts?.resolvedRoots);
  let words = [];
  for (let k = 0; k < toks.length; k++) {
    const t = toks[k];
    if (t.redir) {
      // rn-8226a3cc77fe M1 + idea-3677: allow /dev/{null,stdout,stderr}, or a provably external absolute redirect
      // verified against symlinks, /proc|/sys|/dev, hard links, and every repo/worktree/common-dir root when the
      // command has no cd/pushd/env -C.
      const target = toks[k + 1]?.w ?? "";
      if (!SAFE_REDIRECT_RE.test(target)) {
        if (!allowExternalRedirect) return true;
        if (!rootsResolved) {
          rootsResolved = true;
          const resolvedRoots = resolveForbiddenRoots(redirectOpts.cwd, redirectOpts.forbiddenRoots, redirectOpts.fsOps ?? fs);
          if (!resolvedRoots) return true;
          effectiveRedirectOpts = { ...redirectOpts, resolvedRoots };
        }
        if (!isSafeExternalRedirect(target, effectiveRedirectOpts)) return true;
      }
      k++;
      continue;
    }
    if (t.op === "<") {
      if (toks[k + 1]?.w === undefined) return true; // `<` with no file operand: cannot tell
      k++; // input redirect: its file operand is read
      continue;
    }
    if (t.op) {
      if (segmentMayWrite(words)) return true;
      words = [];
      continue;
    }
    words.push(t.w);
  }
  return segmentMayWrite(words);
}

const CLAUDE_READ_ONLY_TOOLS = new Set([
  "Read", "Grep", "Glob", "LS", "ToolSearch", "WebFetch", "WebSearch", "TodoWrite", "TodoRead", "BashOutput", "TaskOutput",
  "KillShell", "KillBash", "ExitPlanMode", "AskUserQuestion", "ListMcpResourcesTool", "ReadMcpResourceTool",
]);
const ACP_READ_ONLY_KINDS = new Set(["read", "search", "fetch", "think", "switch_mode"]);
// agy's manage_task only lists / polls / kills its background commands (ManageTaskCallStep actions ACTION_LIST, ACTION_STATUS,
// ACTION_KILL in the agy binary): Claude's BashOutput / KillShell. The command it polls was judged when it started.
const ACP_READ_ONLY_OTHER_RE = /^Run (?:mcp_vibesquad_\w+|update_steps|task_boundary|notify_user|manage_task)$/;
const PLAYWRIGHT_WRITE_RE = /screenshot|file_upload|run_code|pdf/i;
/** runner/adapters/acp.mjs keeps the first 512 chars of an execute command. */
const ACP_COMMAND_MAX_CHARS = 512;

const CLAUDE_FILE_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

const SCRATCH_PATH_RE = /^\/(?:tmp|var\/tmp|dev\/shm)(?:\/|$)|\/\.cache(?:\/|$)/;
// idea-2385: the win32 form of SCRATCH_PATH_RE, tested after win32ScratchForm (separators to "/", drive letter dropped), and
// case-insensitive (NTFS): /tmp on any drive (a POSIX-style "/tmp/x" resolves to C:\tmp\x), any .cache dir, and the Windows
// temp dirs (%TEMP% = <home>\AppData\Local\Temp, C:\Windows\Temp).
const WIN32_SCRATCH_PATH_RE = /^\/(?:tmp|var\/tmp|dev\/shm|windows\/temp)(?:\/|$)|\/\.cache(?:\/|$)|\/appdata\/local\/temp(?:\/|$)/i;

/** A resolved win32 path in the form WIN32_SCRATCH_PATH_RE reads ("C:\\Users\\u\\.cache" -> "/Users/u/.cache"). */
function win32ScratchForm(abs) {
  return abs.replace(/^[A-Za-z]:/, "").replace(/\\/g, "/");
}

/**
 * idea-2385 (fail closed): win32 spellings path.win32.relative cannot place, because they may name the cwd (or a scratch
 * dir) under another spelling: UNC and device-namespace paths (\\?\C:\..., \\.\..., \\localhost\C$\...), 8.3 short names
 * (WORKTR~1), a component Windows trims (trailing dot or space), and a ":" past the drive (alternate data streams,
 * dir::$INDEX_ALLOCATION). Such a target may be a branch edit.
 */
function win32Unclassifiable(abs) {
  if (/^[\\/]{2}/.test(abs)) return true;
  const rest = win32ScratchForm(abs);
  if (rest.includes(":") || /~\d/.test(rest)) return true;
  return rest.split("/").some((seg) => /[. ]$/.test(seg));
}

/** win32: `abs` (a path.win32.resolve result) is outside `cwd`, judged on its own spelling (scratch + fail-closed rules). */
function win32JudgeOutside(abs, cwd, p) {
  // idea-2385: path.win32.resolve output is backslashed with a drive (C:\Users\u\.cache\x, maybe a junction into the
  // worktree), which the POSIX regex never matched: normalize first, and fail closed on forms that cannot be placed.
  // A cwd spelled with ~1 (8.3) stays fail-closed for every target: its long spelling would otherwise read as outside.
  if (win32Unclassifiable(abs) || win32Unclassifiable(cwd)) return false;
  if (WIN32_SCRATCH_PATH_RE.test(win32ScratchForm(abs))) return false;
  const rel = p.relative(cwd, abs);
  return rel === ".." || rel.startsWith(`..${p.sep}`) || p.isAbsolute(rel);
}

/**
 * rn-dd18749cdafb M1: a Git Bash / Cygwin / WSL drive path (/c/x, /cygdrive/c/x, /mnt/c/x, any case or separator) is
 * C:\x to the shell that wrote it, while path.win32.resolve reads it as <cwd drive>:\c\x.
 */
const WIN32_POSIX_DRIVE_RE = /^\/(?:(cygdrive|mnt)\/)?([A-Za-z])(?:\/|$)/i;

// idea-2455: POSIX normalization can discard a drive component or clamp ".." at root. Only trust the
// normalized drive if the original walk never backed out of its prefix (/c or /mnt/c, /cygdrive/c).
function win32ShellDrivePath(target) {
  const slash = target.replace(/\\/g, "/");
  if (/^\/\/(?!\/)/.test(slash)) return null; // exactly two leading separators: UNC
  const normalized = path.posix.normalize(slash); // also collapses three or more leading separators
  const drive = WIN32_POSIX_DRIVE_RE.exec(normalized);
  if (!drive) return null;
  const prefixDepth = drive[1] ? 2 : 1;
  let depth = 0;
  for (const part of slash.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (depth <= prefixDepth) return null;
      depth--;
    } else {
      depth++;
    }
  }
  return drive[2].toUpperCase() + ":/" + normalized.slice(drive[0].length);
}

// Without a cwd drive, a failed shell mapping is ambiguous. Reject climbs and multiple
// leading separators before resolution can erase them, and check for drives hidden by ".".
function win32PlainDriveless(value) {
  if (/^[A-Za-z]:|^[\\/]{2}/.test(value)) return false;
  const slash = value.replace(/\\/g, "/");
  if (slash.split("/").includes("..")) return false;
  return !WIN32_POSIX_DRIVE_RE.test(slash) && !WIN32_POSIX_DRIVE_RE.test(path.posix.normalize(slash));
}

/**
 * win32 rules. A target rooted without a drive (/x, \x) names a different place per writer (native tool: <cwd drive>:\x,
 * Git Bash: <Git root>\x, WSL: the distro's /x), so it is judged outside only when every reading is: a drive path
 * (/c/..., /cygdrive/c/..., /mnt/c/...) is judged as C:\... and as its native reading; any other rooted form fails closed.
 * With no drive letter on the cwd, only two plain driveless paths can safely be compared on the current drive.
 */
function win32PathOutsideCwd(t, c, p) {
  const driveless = !/^[A-Za-z]:/.test(c);
  if (driveless && (!win32PlainDriveless(c) || !win32PlainDriveless(t))) return false;
  const cwd = p.resolve(c);
  const abs = p.resolve(cwd, t);
  if (driveless) {
    // On Windows resolve may supply the process drive.
    if (!win32PlainDriveless(win32ScratchForm(abs))) return false;
  } else if (/^[\\/]/.test(t)) {
    const mapped = win32ShellDrivePath(t);
    if (!mapped || !win32JudgeOutside(p.resolve(cwd, mapped), cwd, p)) return false;
  }
  return win32JudgeOutside(abs, cwd, p);
}

/**
 * True when a file tool's target is provably outside the run's cwd (its worktree): the provider's own brain dir is never a
 * branch edit. Only an absolute path, or a relative one that climbs out with "../", is judged; anything else (no cwd, no
 * path, a path inside, a scratch path under /tmp or a .cache dir, a win32 form win32Unclassifiable flags, a win32 rooted
 * path some writer would place inside) is not "outside".
 * `pathApi` is node:path by default; tests pass path.win32 / path.posix to check either platform's rules on any host.
 */
function hasUnsafeDotDot(t, isAbs) {
  const parts = t.split(/[\\/]/);
  if (isAbs) return parts.includes("..");
  let seenNonLeading = false;
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (seenNonLeading) return true;
    } else {
      seenNonLeading = true;
    }
  }
  return false;
}

export function pathOutsideCwd(target, cwd, pathApi = path, redirectOpts = null) {
  const p = pathApi;
  const t = clean(target);
  const c = clean(cwd);
  if (!t || !c || !p.isAbsolute(c)) return false;
  const isAbs = p.isAbsolute(t);
  if (!isAbs && !t.startsWith("../") && !t.startsWith("..\\")) return false;
  // rn-8226a3cc77fe M1: a scratch dir may hold a symlink into the worktree (`ln -s <worktree> /tmp/x`); no realpath (it races
  // the link's deletion): a target under /tmp, /var/tmp, /dev/shm or any .cache dir may be a branch edit.
  if (p.sep === "\\") {
    if (!win32PathOutsideCwd(t, c, p)) return false;
    if (!redirectOpts) return true;
    if (hasUnsafeDotDot(t, isAbs)) return false;
    return isSafeExternalRedirect(p.resolve(c, t), redirectOpts);
  }
  if (redirectOpts) {
    // Solid277 M1 + Solid287 M1 + Solid299 L3: when repo roots are supplied (or explicitly requested and failed to load),
    // resolve the run cwd (even for absolute targets) and relative tool-edit paths (e.g. agy's `File ../../../scratch/...`)
    // against the real run cwd so only leading `..` is permitted and the resolved target goes through the same roots,
    // real-path, symlink, /proc|/sys|/dev, git-external, and nlink>1 checks as shell redirects. For symlinked run folders
    // with relative `..` paths, check both the physical target (open relative to real cwd) and logical target (path.resolve
    // against raw cwd). Unknown/nonexistent/symlinked-to-special-fs cwd or interior `..` fails closed (counts as a write).
    if (hasUnsafeDotDot(t, isAbs)) return false;
    const fsOps = redirectOpts.fsOps ?? fs;
    const realCwd = resolveRealTargetPath(c, fsOps, { rejectSpecialFs: true, _requireExist: true });
    if (!realCwd) return false;
    const resolvedRawCwd = p.resolve(c);
    const physAbs = isAbs ? p.resolve(t) : p.resolve(realCwd, t);
    if (SCRATCH_PATH_RE.test(physAbs)) return false;
    const relReal = p.relative(realCwd, physAbs);
    if (!(relReal === ".." || relReal.startsWith(`..${p.sep}`) || p.isAbsolute(relReal))) return false;
    const relRaw = p.relative(resolvedRawCwd, physAbs);
    if (!(relRaw === ".." || relRaw.startsWith(`..${p.sep}`) || p.isAbsolute(relRaw))) return false;
    if (!isSafeExternalRedirect(physAbs, redirectOpts)) return false;
    if (!isAbs && realCwd !== resolvedRawCwd) {
      const logAbs = p.resolve(resolvedRawCwd, t);
      if (logAbs !== physAbs) {
        if (SCRATCH_PATH_RE.test(logAbs)) return false;
        const logRel = p.relative(resolvedRawCwd, logAbs);
        if (!(logRel === ".." || logRel.startsWith(`..${p.sep}`) || p.isAbsolute(logRel))) return false;
        if (!isSafeExternalRedirect(logAbs, redirectOpts)) return false;
      }
    }
    return true;
  }
  const abs = p.resolve(c, t);
  if (SCRATCH_PATH_RE.test(abs)) return false;
  const rel = p.relative(p.resolve(c), abs);
  if (!(rel === ".." || rel.startsWith(`..${p.sep}`) || p.isAbsolute(rel))) return false;
  return true;
}

/**
 * True when one runner-log tool call (phase "call") may have changed files in `cwd` (the run's worktree, from its
 * `created` event). Unknown tools may write; a file-edit tool aimed outside the cwd does not.
 */
export function toolCallMayWrite(e, cwd = "", opts = null) {
  return toolCallWriteEffect(e, cwd, opts) !== "none";
}

/** ACP kinds that are a structured file change (the agent's own edit tool), not a command that might write. */
const ACP_FILE_EDIT_KINDS = new Set(["edit", "delete", "move"]);
/** Structured patch tools (codex / opencode apply_patch) outside an ACP kind. */
const PATCH_TOOL_RE = /^(?:apply_patch|applypatch|patch)$/i;

/**
 * idea-2950 A: what one runner-log tool call (phase "call") did to files in `cwd`:
 *   "write" a structured file edit in the cwd (Edit / Write / MultiEdit / NotebookEdit / apply_patch; ACP edit, delete,
 *           move): a write whatever the worktree shows later;
 *   "maybe" may have changed files (a shell command off the read-only allowlist, a missing or cap-cut command, an unknown
 *           tool or ACP kind, a subagent, a non-object entry): a write unless the host observed no change after it;
 *   "none"  provably read-only, or a file edit aimed outside the cwd.
 */
export function toolCallWriteEffect(e, cwd = "", opts = null) {
  if (!e || typeof e !== "object") return "maybe";
  const name = clean(e.name);
  const kind = clean(e.kind);
  const maybe = (mayWrite) => (mayWrite ? "maybe" : "none");
  const hasRedirectRoots = Boolean(opts && typeof opts === "object" && Object.hasOwn(opts, "redirectRoots"));
  const repoMeta = opts?.repoRootTracker
    ? { repoRoots: opts.repoRoots, repoRootTracker: opts.repoRootTracker }
    : {};
  const envMeta = opts?.env ? { env: opts.env } : {};
  const redirectOpts = Array.isArray(opts?.resolvedRoots)
    ? { cwd, resolvedRoots: opts.resolvedRoots, forbiddenRoots: opts.redirectRoots, ...(opts.fsOps ? { fsOps: opts.fsOps } : {}), ...repoMeta, ...envMeta }
    : hasRedirectRoots
      ? { cwd, forbiddenRoots: opts.redirectRoots, ...(opts.fsOps ? { fsOps: opts.fsOps } : {}), ...repoMeta, ...envMeta }
      : null;
  if (kind) {
    // ACP providers (agy/Gemini, opencode): the call's kind, and the command line for execute.
    if (ACP_READ_ONLY_KINDS.has(kind)) return "none";
    // rn-80f82116e662 M3: the title is not the command; no command, or one at the adapter's cap (its tail cut), may write.
    if (kind === "execute") return maybe(typeof e.command !== "string" || e.command.length >= ACP_COMMAND_MAX_CHARS || shellMayWrite(e.command, redirectOpts));
    if (kind === "other") return maybe(!ACP_READ_ONLY_OTHER_RE.test(name));
    // agy titles a file edit "File <path>" (relative to the run's cwd).
    if (kind === "edit" && /^File /.test(name) && pathOutsideCwd(name.slice(5), cwd, path, redirectOpts)) return "none";
    return ACP_FILE_EDIT_KINDS.has(kind) ? "write" : "maybe"; // edit, delete, move; an unknown kind
  }
  if (CLAUDE_READ_ONLY_TOOLS.has(name)) return "none";
  if (CLAUDE_FILE_TOOLS.has(name)) return pathOutsideCwd(e.input?.file_path ?? e.input?.notebook_path, cwd, path, redirectOpts) ? "none" : "write";
  if (PATCH_TOOL_RE.test(name)) return "write";
  if (name === "Bash" || name === "bash" || name === "PowerShell") return maybe(shellMayWrite(e.input?.command, redirectOpts)); // missing/blank: maybe
  if (name.startsWith("mcp__vibesquad__")) return "none";
  if (name.startsWith("mcp__playwright__")) return maybe(PLAYWRIGHT_WRITE_RE.test(name));
  return "maybe"; // Agent/Task (subagents), anything unknown
}

function stripOuterQuotes(s) {
  if (typeof s !== "string" || s.length < 2) return s;
  const f = s[0];
  const l = s[s.length - 1];
  return (f === "'" && l === "'") || (f === '"' && l === '"') ? s.slice(1, -1) : s;
}

function pathTouchesRoots(rawPath, baseDir, repoRoots, repoRootStrings, fsOps = fs) {
  if (typeof rawPath !== "string" || !rawPath) return false;
  if (repoRootStrings?.some((r) => pathMatchesRootBoundary(rawPath, r))) return true;
  if (!baseDir || !path.isAbsolute(baseDir) || !Array.isArray(repoRoots) || !repoRoots.length) return false;
  const abs = path.resolve(baseDir, rawPath);
  if (repoRoots.some((r) => r && isUnderRoot(abs, r))) return true;
  const real = resolveRealTargetPath(abs, fsOps);
  if (real && repoRoots.some((r) => r && isUnderRoot(real, r))) return true;
  return false;
}

function nextCdOperand(args) {
  let i = 0;
  while (i < args.length && args[i].startsWith("-") && args[i] !== "-" && args[i] !== "--") i++;
  if (args[i] === "--") i++;
  const dir = args[i];
  return dir && dir !== "-" ? dir : "";
}

/**
 * Solid299 L2: true when a shell command touches any forbidden repo root either literally or through relative
 * `cd`/`pushd`/`env -C`/`git -C`, redirects, or `..` path operands resolved against the run's cwd (tracking sequential `cd`).
 */
function shellCmdTouchesRoots(cmd, cwd, repoRoots, repoRootStrings, fsOps = fs) {
  if (typeof cmd !== "string" || !cmd) return false;
  if (repoRootStrings?.some((r) => pathMatchesRootBoundary(cmd, r))) return true;
  if (!cwd || !path.isAbsolute(cwd) || !Array.isArray(repoRoots) || !repoRoots.length) return false;
  const advanceDir = (curDir, dir) => {
    const abs = path.resolve(curDir, dir);
    return resolveRealTargetPath(abs, fsOps) ?? abs;
  };
  const checkSeg = (words, redirs, curDir) => {
    for (const r of redirs) {
      if (pathTouchesRoots(r, curDir, repoRoots, repoRootStrings, fsOps)) return { hit: true, curDir };
    }
    let i = 0;
    while (i < words.length && SHELL_LEAD_KEYWORDS.has(words[i])) i++;
    while (words[i] === "timeout") {
      if (!DURATION_RE.test(words[i + 1] ?? "")) break;
      i += 2;
    }
    while (words[i] === "builtin" || words[i] === "command") {
      i++;
      while (i < words.length && words[i].startsWith("-") && words[i] !== "--") i++;
      if (words[i] === "--") i++;
    }
    let nextDir = curDir;
    if (i < words.length) {
      const base = path.posix.basename(words[i]);
      const args = words.slice(i + 1);
      if (base === "cd" || base === "pushd") {
        const dir = nextCdOperand(args);
        if (dir) {
          if (pathTouchesRoots(dir, curDir, repoRoots, repoRootStrings, fsOps)) return { hit: true, curDir };
          nextDir = advanceDir(curDir, dir);
        }
      } else if (base === "env") {
        for (let j = 0; j < args.length; j++) {
          const a = args[j];
          if (a === "--") break;
          let dir = "";
          if (a === "-C" || a === "--chdir") { dir = args[j + 1] ?? ""; j++; }
          else if (a.startsWith("--chdir=")) dir = a.slice("--chdir=".length);
          else if (a.startsWith("-C") && a.length > 2) dir = a.slice(2);
          else if (/^-[^-]*C/.test(a)) {
            const idx = a.indexOf("C");
            dir = idx < a.length - 1 ? a.slice(idx + 1) : (args[++j] ?? "");
          }
          if (dir && pathTouchesRoots(dir, curDir, repoRoots, repoRootStrings, fsOps)) return { hit: true, curDir };
        }
      } else if (base === "git") {
        for (let j = 0; j < args.length; j++) {
          const a = args[j];
          if (a === "--") break;
          if (a === "-C" || (a.startsWith("-C") && a.length > 2)) {
            const dir = a === "-C" ? (args[++j] ?? "") : a.slice(2);
            if (dir && pathTouchesRoots(dir, curDir, repoRoots, repoRootStrings, fsOps)) return { hit: true, curDir };
          }
        }
      }
      for (const w of args) {
        if (w.split(/[\\/]/).includes("..") && pathTouchesRoots(w, curDir, repoRoots, repoRootStrings, fsOps)) {
          return { hit: true, curDir };
        }
      }
    }
    return { hit: false, curDir: nextDir };
  };
  const toks = shellWords(cmd);
  if (toks) {
    let curDir = cwd;
    let words = [];
    let redirs = [];
    for (let k = 0; k < toks.length; k++) {
      const t = toks[k];
      if (t.redir) {
        const target = toks[k + 1]?.w ?? "";
        if (target) redirs.push(target);
        k++;
        continue;
      }
      if (t.op === "<") { k++; continue; }
      if (t.op) {
        const res = checkSeg(words, redirs, curDir);
        if (res.hit) return true;
        curDir = res.curDir;
        words = [];
        redirs = [];
        continue;
      }
      words.push(t.w);
    }
    return checkSeg(words, redirs, curDir).hit;
  }
  // Fallback when shellWords fails (e.g. `cd ../this-wt && echo "$x" > auth.ts`): scan simple segment tokens.
  let curDir = cwd;
  for (const seg of cmd.split(/&&|\|\||[;\n|]/)) {
    const rawToks = seg.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
    const words = [];
    const redirs = [];
    for (let k = 0; k < rawToks.length; k++) {
      const tok = rawToks[k];
      if (/^\d*&?>>?$/.test(tok)) {
        if (rawToks[k + 1]) redirs.push(stripOuterQuotes(rawToks[++k]));
        continue;
      }
      const rMatch = /^(?:\d*&?>>?)(.+)$/.exec(tok);
      if (rMatch) {
        redirs.push(stripOuterQuotes(rMatch[1]));
        continue;
      }
      words.push(stripOuterQuotes(tok));
    }
    const res = checkSeg(words, redirs, curDir);
    if (res.hit) return true;
    curDir = res.curDir;
  }
  return false;
}

const PROGRESS_TYPES = new Set(["tool", "output", "usage", "turn_done", "session", "permission"]);

/**
 * A run's activity from its runner log text: { startMs, endMs, writeMs, effectMs, cwd } (writeMs = times of may-write tool
 * calls, ascending; effectMs = the subset that are structured file edits, toolCallWriteEffect "write"; cwd = the `created`
 * event's cwd, the worktree the calls were judged against).
 * startMs = the `created` event, endMs = the last turn-progress event (archive/cancel bookkeeping does not extend it).
 * null when the text has no `created` event (not a runner log, or truncated), a non-empty line is not a JSON object, or a
 * may-write tool call has no valid time: cannot tell.
 */
export function runActivityFromLog(text, opts = null) {
  let startMs = null;
  let endMs = null;
  let cwd = "";
  const writeMs = [];
  const effectMs = [];
  // Solid277 L2: resolve forbidden redirect roots at most once per log (lazily after `created` sets `cwd`).
  const repoRootTracker = { touched: false };
  let cachedCallOpts = opts;
  let cachedForCwd = null;
  const callOptsFor = (curCwd) => {
    if (!opts || !Array.isArray(opts.redirectRoots) || !opts.redirectRoots.length) return opts;
    if (cachedForCwd === curCwd) return cachedCallOpts;
    cachedForCwd = curCwd;
    const fsOps = opts.fsOps ?? fs;
    const repoRoots = resolveRepoRoots(opts.redirectRoots, fsOps);
    const c = clean(curCwd);
    const realCwd = c && path.isAbsolute(c) ? resolveRealTargetPath(c, fsOps, { rejectSpecialFs: true }) : null;
    const resolvedRoots = repoRoots && realCwd ? [...new Set([realCwd, ...repoRoots])] : [];
    const repoRootStrings = [...new Set([...opts.redirectRoots, ...(repoRoots ?? [])].filter((r) => typeof r === "string" && path.isAbsolute(r)))];
    cachedCallOpts = { ...opts, resolvedRoots, repoRoots: repoRoots ?? [], repoRootStrings, repoRootTracker };
    return cachedCallOpts;
  };
  for (const line of String(text ?? "").split("\n")) {
    if (!line.trim()) continue;
    // rn-80f82116e662 L2: a corrupt or truncated line may be the tool call that wrote: cannot tell (null: the run counts).
    let e;
    try { e = JSON.parse(line); } catch { return null; }
    if (!e || typeof e !== "object") return null;
    const ts = Number(e.ts);
    if (!Number.isFinite(ts)) {
      if (e.type === "tool" && e.phase === "call" && toolCallMayWrite(e, cwd, callOptsFor(cwd))) return null; // a write with no time
      continue;
    }
    if (e.type === "created") {
      if (startMs === null) { startMs = ts; cwd = clean(e.cwd); }
      continue;
    }
    const progress = PROGRESS_TYPES.has(e.type) || (e.type === "status" && (e.status === "running" || e.status === "idle"));
    if (progress && (endMs === null || ts > endMs)) endMs = ts;
    if (e.type === "tool" && e.phase === "call") {
      const callOpts = callOptsFor(cwd);
      const effect = toolCallWriteEffect(e, cwd, callOpts);
      if (effect !== "none") {
        writeMs.push(ts);
        if (callOpts?.repoRootTracker && !callOpts.repoRootTracker.touched && callOpts.repoRootStrings?.length) {
          const kind = clean(e.kind);
          const name = clean(e.name);
          const cmd = kind === "execute"
            ? e.command
            : (name === "Bash" || name === "bash" || name === "PowerShell") ? e.input?.command : null;
          const target = kind === "edit" && /^File /.test(name)
            ? name.slice(5)
            : CLAUDE_FILE_TOOLS.has(name) ? (e.input?.file_path ?? e.input?.notebook_path) : null;
          const fsOps = callOpts.fsOps ?? fs;
          if (shellCmdTouchesRoots(cmd, cwd, callOpts.repoRoots, callOpts.repoRootStrings, fsOps) ||
              pathTouchesRoots(target, cwd, callOpts.repoRoots, callOpts.repoRootStrings, fsOps)) {
            callOpts.repoRootTracker.touched = true;
          }
        }
      }
      if (effect === "write") effectMs.push(ts);
    }
  }
  if (startMs === null) return null;
  writeMs.sort((a, b) => a - b);
  effectMs.sort((a, b) => a - b);
  return { startMs, endMs: endMs ?? startMs, writeMs, effectMs, cwd, ...(repoRootTracker.touched ? { touchedRepoRoots: true } : {}) };
}

const isoMs = (v) => {
  if (typeof v === "number") return Number.isFinite(v) ? v : NaN;
  return Date.parse(String(v ?? ""));
};

/**
 * Which candidate runs wrote the scope, per the rule above. `evidence` = { commits, activity }:
 *   commits:  [{ sha, authorMs, commitMs, merge, inScope }] for the whole branch (fork point..tip), newest first or any order;
 *             plus (idea-1782) inScope:false entries with `cwds` (pre-fork own commits from the reflogs): they only set the last
 *             own commit of a run whose cwd is listed, never scope a commit in and never count as unexplained;
 *   activity: { [runId]: { startMs, endMs, writeMs, effectMs, cwd } | null } from runActivityFromLog;
 *   observed (optional, idea-2950 A, below Tier A only): { [runId]: { clean: true, lastMoveMs } | null } host observation
 *             of the run's worktree (review-writer-evidence.mjs observeRunWorktrees); missing = none (may-write calls
 *             count, as before). cumulativeWriters (Tier A) never passes it.
 * Returns { runs, fallback } (fallback = the evidence could not explain the scope, so every candidate counts), plus
 * `unexplained: true` when an in-scope commit falls in no candidate's lifetime (a lead's commit, a cherry-pick, a run past
 * the agent list cap): someone unrecorded wrote it (rn-e943b4657995 M1).
 * If supplied, `unexplainedCommits` collects every such commit for the refusal message.
 */
export function writerRunsByEvidence(runs, evidence, unexplainedCommits) {
  const list = Array.isArray(runs) ? runs : [];
  const commits = Array.isArray(evidence?.commits) ? evidence.commits : null;
  if (!commits) return { runs: list, fallback: true };
  const activity = evidence.activity ?? {};
  const windows = list.map((a) => {
    const act = activity[a.id] ?? null;
    const start = act?.startMs ?? isoMs(a.createdAt);
    const end = act?.endMs ?? Math.max(isoMs(a.updatedAt) || -Infinity, isoMs(a.lastActivityAt) || -Infinity);
    if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
    return [start - COMMIT_SLACK_BEFORE_MS, end + COMMIT_SLACK_AFTER_MS];
  });
  // Times of a commit that fall inside run i's lifetime ([] = not this run's commit).
  const hits = (c, i) => {
    const w = windows[i];
    if (!w) return [];
    // idea-1782: a reflog own-commit entry (review-writer-evidence.mjs reflogOwnCommits) is only a run's own when it was made
    // in that run's worktree: `cwds` lists the run cwds whose HEAD reflog made it.
    if (Array.isArray(c.cwds) && !c.cwds.includes(clean(list[i]?.cwd))) return [];
    // rn-24ee81d973c6 M1: a merge-flagged reflog entry never sets a run's last own commit (fail closed: the run stays a writer).
    if (Array.isArray(c.cwds) && c.merge !== false) return [];
    return [c.authorMs, c.commitMs].filter((t) => Number.isFinite(t) && t >= w[0] && t <= w[1]);
  };
  // rn-3420d9683a8e H1: a scope with no own commit (an empty range, only merges) explains no run's work; judging by
  // may-write calls alone would drop the run that committed the work and keep one that only ran `npm test`.
  if (!commits.some((c) => c.inScope && !c.merge)) return { runs: list, fallback: true };
  let unexplained = false;
  for (const c of commits) {
    if (!c.inScope || c.merge) continue;
    if (list.some((_, i) => hits(c, i).length)) continue;
    unexplained = true;
    if (!unexplainedCommits) break;
    unexplainedCommits.push(c);
  }
  if (unexplained) return { runs: list, fallback: true, unexplained: true };
  const out = [];
  list.forEach((a, i) => {
    const status = clean(a.status).toLowerCase();
    if (!windows[i] || !["idle", "closed", "error"].includes(status)) return void out.push(a); // live or unknown state
    if (commits.some((c) => c.inScope && hits(c, i).length)) return void out.push(a);
    const act = activity[a.id];
    if (!act || !Array.isArray(act.writeMs)) return void out.push(a); // no runner log: cannot tell
    let lastOwn = -Infinity;
    for (const c of commits) for (const t of hits(c, i)) if (t > lastOwn) lastOwn = t;
    const late = act.writeMs.filter((t) => t > lastOwn + COMMIT_TIME_FLOOR_MS);
    if (!late.length) return; // no may-write call after its last own commit
    // idea-2950 A: edits after its last commit (or with none), left for others, unless every late call only MAY have written
    // and the host saw no change after the first of them.
    if (!Array.isArray(act.effectMs) || act.effectMs.some((t) => t > lastOwn + COMMIT_TIME_FLOOR_MS)) return void out.push(a);
    // rn-acbb721d8c86 M1: no observation = writer before any work on `late`; earliest call by a loop (a spread of a
    // multi-MB log's call times overflows the stack).
    const obs = evidence.observed?.[a.id];
    if (!obs) return void out.push(a);
    let first = Infinity;
    for (const t of late) if (t < first) first = t;
    if (!observedNoChangeSince(obs, first, commits)) out.push(a);
  });
  return { runs: out, fallback: false };
}

/**
 * idea-2950 A (below Tier A only): true only when `obs` (review-writer-evidence.mjs observeRunWorktrees: { clean: true,
 * lastMoveMs }) shows the run's worktree clean now with no ref / reflog change (kernel mtimes: rn-1db3cb58c13a H1, a git
 * date can be anything), and `commits` hold no commit dated, at or after `sinceMs` minus OBSERVED_CHANGE_SLACK_MS. The
 * commit dates only ever add refusals; the mtimes are the ordering. Anything else (no observation, a dirty tree, an
 * unparsed time) = false.
 */
export function observedNoChangeSince(obs, sinceMs, commits = []) {
  if (!obs || typeof obs !== "object" || obs.clean !== true) return false;
  if (!Number.isFinite(sinceMs) || typeof obs.lastMoveMs !== "number" || Number.isNaN(obs.lastMoveMs)) return false;
  const cutoff = sinceMs - OBSERVED_CHANGE_SLACK_MS;
  if (obs.lastMoveMs >= cutoff) return false;
  for (const c of Array.isArray(commits) ? commits : []) {
    // Every commit in the evidence, merges and pre-fork reflog entries included; an unparsed time cannot be placed.
    const times = [c?.authorMs, c?.commitMs];
    if (times.some((t) => !Number.isFinite(t) || t >= cutoff)) return false;
  }
  return true;
}

/**
 * Source (b): writer families of a branch from the agent list. A run counts when its worktree basename (or its `unit` /
 * `branch` label) is the branch and it is a writer run. Several families wrote it -> all of them (none may review).
 * With `evidence` (writerRunsByEvidence), only the runs that wrote the scope count; without it, every candidate (pre-1782).
 */
export function writerFamiliesFromAgents(branch, agents, evidence = null, worktrees = null) {
  let runs = branchWriterRuns(branch, agents, worktrees);
  if (evidence) runs = writerRunsByEvidence(runs, evidence).runs;
  const out = [];
  for (const a of runs) for (const f of writerFamiliesOfRun(a).families) if (!out.includes(f)) out.push(f);
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// idea-1798 (@bug, owner go 12-06 11:00 AM ET): claude-cross. A Claude reviewer may review Claude-written work only when
//   (1) its model line differs from every Claude writer model on the reviewed scope (Opus reviews Sonnet-written work and
//       Sonnet reviews Opus-written work; Opus+Sonnet writers = no Claude reviewer qualifies; Haiku and Fable are their own
//       lines), and
//   (2) gemini (route family antigravity-cli) AND opencode are both hard-capped right now (the hook's cappedFamilies).
// Writer models come from the same branch record as the writer families (branchWriterRuns, judged by writerRunsByEvidence).
// Fail closed: no Claude writer run in the branch record, or any Claude writer run whose model is unknown = no cross grant.
// Security (tierA): caller labels only ADD writer models (a label naming a Claude model adds that line); a label can never
// stand in for the branch record, so a forged writer label never earns a cross grant. idea-2217 (rn-db2035b45de2 L4): at
// caps, a `writer=claude` label on a branch with no recorded Claude writer earns at most a self-review (mode=self, audited by
// the label/metric token and the spot-check card) when no git fallback is needed.
// rn-3a89ae2c810d M1: a self grant on a line some looked-up record shows needs EVERY record
// showing that line to cover the review lines by itself; records are never pooled and label-only lines never count. So no
// label (writer=, branch=, unit=) and no cwd worktree ever grants a recorded line: a `writer` label only narrows (a refusal,
// a wait, another pick, or a record-allowed grant marked mode=self), and an extra record a `branch` / `unit` label or the
// cwd worktree pulls in is one more record that must cover by itself: it can only refuse a line it shows (see
// claudeCrossVerdict).
//
// idea-2217 (owner rule 12-11, via Rif3/EFI: "models can self review when caps are met"): with (2) met, a Claude-written
// scope's review never waits. A model line no Claude writer used still wins (mode=cross). When every review line (Opus,
// Sonnet, Haiku) wrote, or the writer models are unknown, the same line may review (mode=self, binding, audited by the
// label/metric token and the same Gemini spot-check card). A known writer line is never a self reviewer while another line
// is free (reason same-model:<line> free=<lines>), pinned or not.
// rn-db2035b45de2 M1/M2: "free" = a review line a record showing the reviewer's line did not use, judged even when the
// record is partial (known=false). rn-3a89ae2c810d M1: every looked-up record (each `branch` / `unit` label's branch and
// the cwd worktree, resolveWriterFamilies records) is judged ON ITS OWN: a recorded line self-reviews only when each record
// showing it holds every review line; records that disagree refuse (ambiguous-scope: fix the labels), so the review waits.
// The cwd worktree is not special (tipBranch is only the spot-check target): run from an empty worktree, the same labels
// get the same grants (it adds no record; it only marks the record partial, so a cross grant is marked self), and no
// `branch` / `unit` label or worktree record can grant a recorded line. A label-only line is a self reviewer only once no line is
// free of every known writer, and the records alone already leave that line free; a label never frees a line nor fills
// "no line is free".
// L3 (lead 12-11): tierA (tierA-security, tierA-invariant) never lands on Haiku: its review lines are Opus and Sonnet, so
// Opus+Sonnet writers get an Opus self-review (the stakes' rung), never a Haiku cross; normal/mechanical keep Haiku.
// Fail closed: (2) needs both families positively capped in the live list; an unreadable or empty list = uncapped = today.
// U4: the text above is the Claude case of the generic rule below (B3 crossLineVerdict); the claude* helpers are wrappers.
// ---------------------------------------------------------------------------------------------------------------------

// B3 (PLAN_MODEL_AGNOSTIC_1211, owner 12-11): the rule above, for ANY family. A `family`-written scope may be reviewed by
// that family's own models only when every other review-chain family is capped or disabled
// (crossCapFamilies), on a model line no writer of that family used (mode=cross), else the idea-2217
// binding self-review (mode=self) by exactly the claude rules below, with the family's own lines (registry MODEL_FAMILIES
// lines / reviewLines / weakest: tierA never lands on the weakest line). A family with no lines (qwen, llama) never gets
// one: its review waits. claude-cross is this rule with family "claude"; every claude* helper below is a thin wrapper and
// keeps its exact output. A writer run whose family is unknown ("" family: writerFamiliesOfRun) blocks it for every family.

/** Claude model lines claude-cross tells apart. */
export const CLAUDE_MODEL_LINES = Object.freeze(familyLines(DEFAULT_REVIEW_FAMILY).lines);
/** idea-2217: the lines a self-review needs all of as known writers before a known writer line may review (Fable never
 * rides a ladder rung, so it is never the free line a self-review must yield to). */
export const CLAUDE_REVIEW_LINES = Object.freeze(familyLines(DEFAULT_REVIEW_FAMILY).reviewLines);

/** B3: the review lines of `family` a Review at these stakes may land on (tierA never lands on the family's weakest line). */
export function familyReviewLines(family, stakes) {
  const { reviewLines, weakest } = familyLines(family);
  if (isTierAStakes(stakes)) return reviewLines.filter((l) => l !== weakest);
  const tierAOnly = MODEL_FAMILIES[canonicalFamily(family)]?.tierAOnlyReviewLines;
  return reviewLines.filter((line) => !tierAOnly?.includes(line));
}
function isTierAStakes(stakes) {
  const s = normalizeStakes(stakes);
  return s === "tierA-security" || s === "tierA-invariant";
}
/** idea-3216: a lease-reserved peer counts as not up only at normal/mechanical stakes (UX Review included);
 * at tierA-invariant and tierA-security a leased peer is up and the review waits until leases finish. */
export function reservedPeerCountsAsUnavailable(stakes) {
  const s = normalizeStakes(stakes);
  return s === "normal" || s === "mechanical";
}
/** idea-2217 L3: the Claude lines a Review at these stakes may land on (tierA never lands on Haiku). */
export function claudeReviewLines(stakes) {
  return familyReviewLines(DEFAULT_REVIEW_FAMILY, stakes);
}

/** B3: route families that must all be hard-capped (or unavailable) before `family` may review its own work: the Review
 * chain's route families outside `family` (U4: review-rule.mjs, the one rule). */
export const crossCapFamilies = ruleCrossCapFamilies;
/** Route families that must both be hard-capped before a Claude reviewer may review Claude-written work. */
// B1: the Review chain's route families outside the claude family (registry order: antigravity-cli, opencode).
export const CLAUDE_CROSS_CAP_FAMILIES = Object.freeze(crossCapFamilies(DEFAULT_REVIEW_FAMILY));

/** B3: the model line of a model id within `family` ("" when the id is not of that family or names no line). */
export function familyModelKeyOf(family, model) {
  const m = clean(String(model ?? "")).toLowerCase();
  if (!m || reviewFamilyOf(m) !== canonicalFamily(family)) return "";
  return modelLineOf(family, m);
}
/** The Claude model line of a model id ("claude-opus-5-5" -> "opus", "sonnet-5-5-medium" -> "sonnet"); "" when unknown. */
export function claudeModelKeyOf(model) {
  return familyModelKeyOf(DEFAULT_REVIEW_FAMILY, model);
}

const modelOfRun = (a) => clean(a?.model) || clean(a?.labels?.["vs.model"]);

/** B3: `family` writer model lines of writer runs: { models, familyRuns, unknown } (other families' runs ignored). */
export function familyWriterModelsOfRuns(family, runs) {
  const models = [];
  let familyRuns = 0;
  let unknown = 0;
  for (const a of Array.isArray(runs) ? runs : []) {
    if (familyOfRun(a) !== family) continue;
    familyRuns++;
    const k = familyModelKeyOf(family, modelOfRun(a));
    if (!k) unknown++;
    else if (!models.includes(k)) models.push(k);
  }
  return { models, familyRuns, unknown };
}
/**
 * Claude writer model lines of writer runs: { models, claudeRuns, unknown } (unknown = Claude runs whose model line is not
 * known). Non-Claude runs are ignored.
 */
export function claudeWriterModelsOfRuns(runs) {
  const { models, familyRuns, unknown } = familyWriterModelsOfRuns(DEFAULT_REVIEW_FAMILY, runs);
  return { models, claudeRuns: familyRuns, unknown };
}

/** B3: `family` model lines every explicit writer label names (a bare family name names no line). */
export function explicitWriterLines(family, labels) {
  const out = [];
  for (const k of WRITER_LABEL_KEYS) {
    for (const tok of clean(labels?.[k]).split(/[+,\s]+/)) {
      const m = familyModelKeyOf(family, tok);
      if (m && !out.includes(m)) out.push(m);
    }
  }
  return out;
}
/** Claude model lines every explicit writer label names (a bare family such as "claude" names no line). */
export function explicitWriterModels(labels) {
  return explicitWriterLines(DEFAULT_REVIEW_FAMILY, labels);
}

/** Route families from a caps list (route families, providers or model ids; registry cap aliases: deepseek = opencode). */
function capRouteFamilies(caps) {
  const list = caps instanceof Set || Array.isArray(caps) ? [...caps] : Object.keys(caps ?? {}).filter((k) => caps[k]);
  const out = new Set();
  for (const c of list) {
    const raw = clean(String(c ?? "")).toLowerCase();
    if (!raw || isModelCap(raw)) continue;
    out.add(capAliasRoute(raw) || normalizeProviderFamily(raw) || raw);
  }
  return out;
}

/**
 * B3: the preconditions of a `family` cross-line review that do not depend on the reviewer: "" when met, else why not
 * (writer-not-<family> | writer-family-unknown | uncapped:<route families>). `writersUnresolved` = some writer run's
 * family is unknown (it may be any family, any line): never a grant.
 * @param {{waived?: boolean, family?: string, writers?: string[], writersUnresolved?: boolean, stakes?: string, disabled?: Set<string>, reserved?: string[], caps?: string[] | Set<string> | Record<string, any>}} [opts]
 */
export function crossLineBlocker({ waived = false, family = "", writers = [], writersUnresolved = false, caps = [], disabled = new Set(), reserved = [], stakes = "", role, chain, ladder, routingModes } = {}) {
  const fam = canonicalFamily(family);
  if (!fam || !Array.isArray(writers) || !writers.includes(fam)) return `writer-not-${fam || "?"}`;
  if (writersUnresolved) return "writer-family-unknown";
  // Waive only independence. The caller still checks the actual reviewer model, tier and availability.
  if (waived && isTierAStakes(stakes)) return "";
  // idea-3379 (Hub54 12-22): a tierA-invariant scope written by two families still waits for an independent family; only a
  // single-family scope takes the binding same-family review (normal stakes keep the B3 cross-line rule for mixed writers).
  if (normalizeStakes(stakes) === "tierA-invariant" && new Set(writers.map((w) => canonicalFamily(w) || w)).size > 1) return "mixed-writers";
  const capped = capRouteFamilies(caps);
  const reservedSet = reservedPeerCountsAsUnavailable(stakes)
    ? new Set(Array.isArray(reserved) ? reserved : [])
    : new Set();
  // idea-3379/3369: only routes with an active rung for this role and tier count as an independent reviewer that is up.
  // idea-3216: for unpinned normal/mechanical reviews, a lease-reserved peer (at headroom limit) is not currently up.
  const scope = { ...(role ? { role } : {}), ...(chain ? { chain } : {}), ...(ladder ? { ladder } : {}), ...(routingModes ? { routingModes } : {}) };
  const tier = stakesTier(stakes) ?? "mid";
  const open = crossCapFamilies(fam, tier, scope)
    .filter((f) => !disabled.has(f) && !capped.has(f) && !reservedSet.has(f));
  if (open.length) return `uncapped:${open.join("+")}`;
  // idea-3451 / idea-2951: mechanical Review steps up from cheap to mid when no cheap route survives;
  // check mid peers too so a same-family pin is still refused while an uncapped mid reviewer is up.
  if (tier === "cheap") {
    const stepUpOpen = crossCapFamilies(fam, "mid", scope)
      .filter((f) => !disabled.has(f) && !capped.has(f) && !reservedSet.has(f));
    if (stepUpOpen.length) return `uncapped:${stepUpOpen.join("+")}`;
  }
  return "";
}
/**
 * The preconditions of claude-cross that do not depend on the reviewer: "" when met, else the reason it is not allowed
 * (writer-not-claude | uncapped:<family>). idea-2217: unknown writer models no longer block (they make it a self-review).
 * @param {{writers?: string[], writersUnresolved?: boolean, writerModels?: string[], writerModelsKnown?: boolean, caps?: string[] | Set<string> | Record<string, any>}} [opts]
 */
export function claudeCrossBlocker({ writers = [], writersUnresolved = false, caps = [] } = {}) {
  return crossLineBlocker({ family: DEFAULT_REVIEW_FAMILY, writers, writersUnresolved, caps });
}

/** B3: whether every `family` writer model line of the scope is known (the cross test needs it; else self only). */
export function familyWriterModelsKnown(family, { writerModels = [], writerModelsKnown = false } = {}) {
  const lines = familyLines(family).lines;
  return writerModelsKnown === true && Array.isArray(writerModels) && writerModels.length > 0 && writerModels.every((m) => lines.includes(m));
}
/** Whether every Claude writer model line of the scope is known (the idea-1798 cross test needs it; else self only). */
export function claudeWriterModelsKnown({ writerModels = [], writerModelsKnown = false } = {}) {
  return familyWriterModelsKnown(DEFAULT_REVIEW_FAMILY, { writerModels, writerModelsKnown });
}

/**
 * B3: whether a `family` reviewer on `reviewerModel` may review this `family`-written scope (cross-line / idea-2217 self).
 * Same contract and rules as claudeCrossVerdict (below), with the family's own lines. At tierA the reviewer's line must be
 * a tierA review line (familyReviewLines) or one of the family's tierAArms (Claude Fable, its pre-B3 grant), else
 * tierA-no-<line> (rn-f91a6592780e M1: codex nano, gemini carbon/argon are refused, not just the weakest review line).
 * @param {{waived?: boolean, family?: string, reviewerModel?: string, stakes?: string, pinAuthorized?: boolean, writers?: string[], writersUnresolved?: boolean, writerModels?: string[], records?: string[][], writerModelsKnown?: boolean, disabled?: Set<string>, reserved?: string[], caps?: string[] | Set<string> | Record<string, any>}} [opts]
 * @returns {{ok: boolean, reason: string, reviewer: string, mode: "" | "cross" | "self" | "waived", family: string}}
 */
export function crossLineVerdict({ family = "", reviewerModel = "", stakes = "", pinAuthorized = false, ...pre } = {}) {
  const fam = canonicalFamily(family);
  const blocker = crossLineBlocker({ ...pre, family: fam, stakes });
  const reviewer = fam ? familyModelKeyOf(fam, reviewerModel) : "";
  const no = (reason) => ({ ok: false, reason, reviewer, mode: /** @type {""} */ (""), family: fam });
  const yes = (mode) => ({ ok: true, reason: "", reviewer, mode, family: fam });
  if (blocker) return no(blocker);
  if (!reviewer) return no("reviewer-model-unknown");
  // idea-3382: `pinAuthorized` = the spawn hook's own reviewOverrideGrant covers this exact pinned model (spawn-route
  // reviewPinCovers); never a label. It lifts only this tierA-only line rule; the line rules below still apply.
  if (MODEL_FAMILIES[fam]?.tierAOnlyReviewLines && !pinAuthorized && reviewModelRequiresTierA(reviewerModel, stakes)) {
    return no(MODEL_FAMILIES[fam].tierAOnlyReviewReason ?? "reviewer-model-tierA-only");
  }
  const { lines: familyLineIds, tierAArms } = familyLines(fam);
  const lines = familyReviewLines(fam, stakes);
  if (!lines.length) return no("reviewer-model-unknown"); // a family with no review lines never reviews itself
  if (isTierAStakes(stakes) && !lines.includes(reviewer) && !tierAArms.includes(reviewer)) return no(`tierA-no-${reviewer}`);
  if (pre.waived && isTierAStakes(stakes)) return yes("waived");
  const lineList = (xs) => (Array.isArray(xs) ? xs.filter((m) => familyLineIds.includes(m)) : []);
  // rn-3a89ae2c810d M1: each looked-up branch's record on its own (resolveWriterFamilies records); never merged.
  const records = Array.isArray(pre.records) ? pre.records.map(lineList) : null;
  const recorded = [...new Set((records ?? []).flat())];
  const all = [...new Set([...lineList(pre.writerModels), ...recorded])];
  if (familyWriterModelsKnown(fam, pre) && !all.includes(reviewer)) return yes("cross");
  // A line no known writer used, on a partial record: the unknown writer may be it, so a binding self-review.
  if (!all.includes(reviewer)) return yes("self");
  if (!records) return no("writer-record-unknown");
  const mine = records.filter((r) => r.includes(reviewer));
  // A label-only writer line (no record shows it): the records alone already leave it free (cross or partial-record
  // self), so the label may only refuse it while a line is free of every known writer, or mark its grant mode=self.
  if (!mine.length) {
    const free = lines.filter((l) => !all.includes(l));
    return free.length ? no(`same-model:${reviewer} free=${free.join("+")}`) : yes("self");
  }
  // rn-3a89ae2c810d M1: a recorded line self-reviews only when EVERY looked-up record that shows it covers every review
  // line by itself. Coverage is never pooled from several records, and label-only lines never count, so neither a
  // `branch` / `unit` label nor the worktree the Review runs in can fill "no line is free" with an unrelated record.
  const gaps = lines.filter((l) => mine.some((r) => !r.includes(l)));
  if (!gaps.length) return yes("self");
  const free = lines.filter((l) => !recorded.includes(l));
  if (free.length) return no(`same-model:${reviewer} free=${free.join("+")}`);
  // Every gap line is in some other record: the records disagree on who wrote the scope; wait rather than guess.
  return no(`ambiguous-scope: records disagree (${reviewer} recorded without ${gaps.join("+")}); fix branch/unit labels`);
}

/**
 * Whether a Claude reviewer on `reviewerModel` may review this Claude-written scope (claude-cross / idea-2217 self).
 * { ok, reason, reviewer, mode } (reviewer = the reviewer's model line; mode "cross" = a line no Claude writer used,
 * "self" = the line may have written it, "" when refused; reason "" when ok, else claudeCrossBlocker's reason,
 * reviewer-model-unknown, tierA-no-haiku, writer-record-unknown or same-model:<line> free=<lines>).
 * `writerModels` = every known writer line (the branch records UNION labels); `records` = each looked-up branch's own
 * recorded Claude lines, one array per branch (resolveWriterFamilies records; labels never add to them). `stakes` picks
 * the review lines (claudeReviewLines). Self rules (rn-db2035b45de2, rn-fc0f1eebfb29, rn-3a89ae2c810d):
 *   - a line no known writer used (only when the record is partial): self;
 *   - a line some record shows: self only when EVERY record that shows it holds every review line by itself (never a
 *     union of records; label-only lines never count). Records that disagree = refused (ambiguous-scope), the review waits;
 *   - a label-only writer line: self only when every review line is in writerModels (the records alone already leave
 *     that line free, so the label only refuses it or marks the grant mode=self; it never turns a refusal into a grant).
 * Fail closed: no `records` array = a writer line never self-reviews.
 * B3: crossLineVerdict with family "claude".
 * @param {{reviewerModel?: string, stakes?: string, writers?: string[], writersUnresolved?: boolean, writerModels?: string[], records?: string[][], writerModelsKnown?: boolean, disabled?: Set<string>, caps?: string[] | Set<string> | Record<string, any>}} [opts]
 * @returns {{ok: boolean, reason: string, reviewer: string, mode: "" | "cross" | "self"}}
 */
export function claudeCrossVerdict(opts = {}) {
  const { ok, reason, reviewer, mode } = crossLineVerdict({ ...opts, family: DEFAULT_REVIEW_FAMILY });
  return { ok, reason, reviewer, mode };
}

/**
 * Hook-only spawn label (runner HOOK_ONLY_SPAWN_LABELS / PROTECTED_LABEL_KEYS: a caller's value is dropped before the hook
 * runs and a meta patch may not write it) on a claude-cross Review: before(agent.create) stamps it, agent.created reads it
 * to queue the Gemini spot-check with the reviewer's id.
 */
export const CLAUDE_CROSS_LABEL = CROSS_LABEL;

/**
 * Pair cross-review admission (idea-3583): whether a `family` reviewer on `reviewerModel` may review
 * a mixed-writer range (2+ known writer families, non-tierA-security, none unresolved) as `mode=pair`.
 * Each reviewer reviews the FULL base..tip; verdict & push-guard require every writer family present to
 * be covered by a PASS from another present family at the same base and tip.
 * @param {{family?: string, reviewerModel?: string, stakes?: string, writers?: string[], writersUnresolved?: boolean}} [opts]
 * @returns {{ok: boolean, reason: string, reviewer: string, mode: "" | "pair", family: string}}
 */
export function pairReviewVerdict({ family = "", reviewerModel = "", stakes = "", writers = [], writersUnresolved = false } = {}) {
  const fam = canonicalFamily(family);
  const no = (reason, reviewer = "") => ({ ok: false, reason, reviewer, mode: /** @type {""} */ (""), family: fam });
  const pairWriters = pairReviewWriters(writers, { stakes, writersUnresolved });
  if (!pairWriters) return no(writersUnresolved ? "writer-family-unknown" : "pair-ineligible");
  if (!fam || !pairWriters.includes(fam)) return no(`writer-not-${fam || "?"}`);
  const reviewer = familyModelKeyOf(fam, reviewerModel);
  if (!reviewer) return no("reviewer-model-unknown");
  if (MODEL_FAMILIES[fam]?.tierAOnlyReviewLines && reviewModelRequiresTierA(reviewerModel, stakes)) {
    return no(MODEL_FAMILIES[fam].tierAOnlyReviewReason ?? "reviewer-model-tierA-only", reviewer);
  }
  const { tierAArms } = familyLines(fam);
  const lines = familyReviewLines(fam, stakes);
  if (!lines.length) return no("reviewer-model-unknown", reviewer);
  if (isTierAStakes(stakes) && !lines.includes(reviewer) && !tierAArms.includes(reviewer)) return no(`tierA-no-${reviewer}`, reviewer);
  return { ok: true, reason: "", reviewer, mode: "pair", family: fam };
}

/** Only explicit self, pair or owner-waived stamps change the legacy cross mode. */
const crossMode = (mode) => (mode === "waived" || mode === "self" || mode === "pair" ? mode : "cross");

/** B3: a cross-line family token ("" / unknown = claude, the idea-1798 label had none). */
const crossFamily = (family) => canonicalFamily(family) || DEFAULT_REVIEW_FAMILY;

/**
 * CLAUDE_CROSS_LABEL value: `reviewer=<line> mode=<cross|self|waived> model=<id> writers=<a+b> scope=<s> branch=<b> tip=<sha>`,
 * plus ` family=<f>` for a non-Claude cross-line review (B3; a Claude one keeps the idea-1798 text byte for byte).
 * @param {{family?: string, reviewer?: string, mode?: string, model?: string, writers?: string[], scope?: string, branch?: string, tip?: string}} [info]
 */
export function claudeCrossLabelText({ family = DEFAULT_REVIEW_FAMILY, reviewer = "", mode = "cross", model = "", writers = [], scope = "", branch = "", tip = "" } = {}) {
  const v = (x) => String(x ?? "").replace(/\s+/g, "") || "?";
  const fam = crossFamily(family);
  return `reviewer=${v(reviewer)} mode=${crossMode(mode)} model=${v(model)} writers=${v(writers.join("+"))} scope=${v(scope || "branch")} branch=${v(branch)} tip=${v(tip || "unknown")}${MODEL_FAMILIES[fam]?.legacyCrossReview ? "" : ` family=${fam}`}`;
}

/** Parse a CLAUDE_CROSS_LABEL value; null when it is not one. `family` = "claude" when the label names none (idea-1798). */
export function parseClaudeCrossLabel(raw) {
  return parseCrossStamp(raw);
}

/** B3: the families named in a cross-line metric's caps= (the claude one keeps the idea-1798 "gemini,opencode"). */
const capsText = (fam) => (MODEL_FAMILIES[fam]?.legacyCrossMetricCaps ?? crossCapFamilies(fam)).join(",");

/**
 * The `review-writer: claude-cross mode=<cross|self|waived> ...` metric line (idea-2217: mode=self = a same-model review).
 * B3: a non-Claude family reads `review-writer: cross-line family=<f> mode=...` with that family's caps.
 * @param {{family?: string, reviewer?: string, mode?: string, model?: string, writers?: string[], scope?: string, branch?: string, tip?: string}} [info]
 */
export function claudeCrossMetricText({ family = DEFAULT_REVIEW_FAMILY, reviewer, mode = "cross", model = "", writers = [], scope = "", branch = "", tip = "" } = {}) {
  const fam = crossFamily(family);
  const m = crossMode(mode);
  const head = m === "pair"
    ? `review-writer: pair family=${fam}`
    : MODEL_FAMILIES[fam]?.legacyCrossReview ? "review-writer: claude-cross" : `review-writer: cross-line family=${fam}`;
  return (
    `${head} mode=${m} reviewer=${reviewer || "?"}${model ? `(${model})` : ""} writers=${writers.join("+") || "?"}` +
    ` scope=${scope || "branch"} caps=${m === "waived" ? "waived" : m === "pair" ? "pair" : capsText(fam)} branch=${branch || "?"} tip=${tip || "unknown"}`
  );
}

/**
 * The inbox card text that queues a Gemini spot-check of a claude-cross reviewed branch for after merge.
 * B3: a non-Claude family's card asks for a spot-check by any other review family once one's cap clears.
 * @param {{family?: string, branch?: string, tip?: string, reviewerId?: string, reviewer?: string, mode?: string, writers?: string[]}} [info]
 */
export function claudeCrossSpotCheckText({ family = DEFAULT_REVIEW_FAMILY, branch = "", tip = "", reviewerId = "", reviewer = "", mode = "cross", writers = [] } = {}) {
  if (mode === "waived") {
    // Match the spot-check pool that idle-lane-kick watches for a cap reset.
    const spotFamily = modelRowByKey("GEMINI_TOP_MODEL").family;
    const target = family === spotFamily || writers.includes(spotFamily) ? "" : familyLabel(spotFamily);
    return (
      `${target || "Cross-family"} spot-check after merge (owner waiver, mode=waived): branch ${branch} tip ${tip} was reviewed by ` +
      `${reviewerId} (${family} ${reviewer}) on ${writers.join("+")}-written work. Once caps reset, spawn Review ` +
      `(${target || "an independent family"}) on the full range ending at ${tip} and log its verdict.`
    );
  }
  const self = crossMode(mode) === "self";
  const fam = crossFamily(family);
  if (!MODEL_FAMILIES[fam]?.legacyCrossReview) {
    const label = familyLabel(fam);
    const others = reviewRuleFor([fam]).reviewers; // U4: the families the rule would have picked, chain order
    const otherText = others.map(familyLabel).join(" or ") || "another family";
    return (
      `Cross-family spot-check after merge (B3 ${self ? `${label} self-review` : `${label} cross-line`}): branch ${branch || "?"} tip ${tip || "unknown"} was reviewed by ` +
      `${reviewerId || "?"} (${label} ${reviewer || "?"}${self ? ", same model line may have written it" : ""}) on ${writers.join("+") || "?"}-written work while ` +
      `${crossCapFamilies(fam).join(" and ")} were capped. Once a cap clears, spawn Review (${otherText}) on ${tip || branch || "the merge"} and log its verdict.`
    );
  }
  return (
    `Gemini spot-check after merge (${self ? "idea-2217 claude self-review" : "idea-1798 claude-cross"}): branch ${branch || "?"} tip ${tip || "unknown"} was reviewed by ` +
    `${reviewerId || "?"} (Claude ${reviewer || "?"}${self ? ", same model line may have written it" : ""}) on ${writers.join("+") || "?"}-written work while gemini and opencode ` +
    `were capped. Once gemini's cap clears, spawn Review (Gemini) on ${tip || branch || "the merge"} and log its verdict.`
  );
}

/**
 * Review writer families come from labels, branch runs or, when runs do not explain the range, its authors.
 * Families = explicit label families UNION the branch record's (all branches from reviewBranchesOf). The branch record is
 * always read when a branch is known, so a caller label can add families but never drop the real implementer's.
 * `agents` may be a list or a () => list|Promise<list>.
 * idea-1782/1785: `evidence` (optional) = ({ branch, base, runs }) => Promise<{ commits, activity, range } | null>, the git +
 * runner-log record of who wrote the branch (or the range from `base`, reviewRangeBaseOf). With it, a candidate run counts
 * only when writerRunsByEvidence says it wrote the scope, and the result carries `scope` per branch
 * ("range" | "branch" | "fallback"). A loader that throws or returns null = every candidate counts (pre-1782).
 * @param {{labels?: Record<string, any>, cwd?: string, agents?: any[] | (() => any[] | Promise<any[]>), evidence?: Function, rangeWriters?: (explainedTip: string) => Promise<{families: string[], unknownCoauthor: boolean} | null>, perFamily?: boolean, promise?: {families: string[], branch: string, tip: string, promiseContext?: Record<string, any> | null, loadPromiseContext?: (() => Promise<Record<string, any> | null>) | null} | null, runWorktrees?: ((runs: any[]) => Promise<Map<string, {branches: string[], made: Set<string>, unreadable: boolean}>>) | null, namesBranch?: ((run: any, names: string[], opts?: {times?: number[]}) => Promise<boolean | null>) | null}} [opts]
 * idea-2840: `runWorktrees` (loadRunWorktrees) widens a branch's runs by worktree git state; `namesBranch` (runLogNamesBranch)
 * judges a run whose worktree is gone.
 * idea-1798: also `writerModels` (Claude model lines: branch record UNION labels), `writerModelsKnown` (EVERY branch looked up
 * records Claude writer runs, and every one's model line is known) and `tips` (branch -> tip sha, from the evidence).
 * rn-e943b4657995 M1: known also needs the evidence to have explained every branch's scope. No loader, a loader that throws or
 * returns null, or any writerRunsByEvidence fallback (an unexplained commit above all) = a writer whose model nobody knows.
 * `tipBranch`: the spawn cwd's worktree branch, else `branch` (the claude-cross spot-check target).
 * `records` (rn-3a89ae2c810d M1): one entry per looked-up branch (the `branch` / `unit` labels and the cwd worktree) whose
 * judged writer runs include a Claude run of known line: that branch's Claude lines alone (no labels, never merged). What
 * claudeCrossVerdict judges a recorded line's self-review by. The cwd worktree is just one more looked-up branch: with no
 * run of its own it adds no record (it only makes writerModelsKnown false: a cross grant becomes a binding self), and its
 * own record can only add refusals, so the grant never depends on which worktree the Review runs in.
 * B3 (`perFamily: true`, the hook's call; off keeps the pre-B3 shape): `lines` = { [family]: { writerModels, records, writerModelsKnown } } for every writer family with model lines (claude's
 * equal the top-level fields); `unresolved` = no attribution, fallback Git credits or an ambiguous run (no cross-line grant);
 * `invalid` (r2 H2) = unknown explicit writer tokens or unresolved Co-Authored-By credits (the spawn refuses).
 * @returns {Promise<{families: string[], source: string, branch: string, tipBranch: string, scope?: string, rangeFailures?: Array<{branch: string, reason: string}>, promiseContext?: Record<string, any>, loadPromiseContext?: () => Promise<Record<string, any> | null>, writerModels: string[], records: string[][], writerModelsKnown: boolean, tips: Record<string, string>, lines: Record<string, {writerModels: string[], records: string[][], writerModelsKnown: boolean}>, unresolved?: boolean, invalid?: string[]}>}
 */
export async function resolveWriterFamilies({ labels, cwd, agents, evidence, rangeWriters, perFamily = false, promise = null, runWorktrees = null, namesBranch = null } = {}) {
  const fromLabel = explicitWriterFamilies(labels);
  // r2 H2: explicit label tokens naming no family survive resolution (perFamily `invalid`); the hook refuses on them.
  const invalid = invalidWriterTokens(labels);
  // Tier A already has one verified cumulative record. A caller's range or a
  // model line can never narrow this set or authorize a same-family fallback.
  // Report scope="promise" so metrics never confuse Tier A full-promise scope
  // with a non-Tier-A range falling back to branch scope (idea-3552).
  if (promise) {
    const { families, branch, tip, promiseContext, loadPromiseContext } = promise;
    return { families, branch, tipBranch: branch, source: fromLabel.length ? "label+branch" : "branch",
      scope: "promise", tips: { [branch]: tip }, writerModels: [], records: [], writerModelsKnown: false,
      lines: {}, invalid, unresolved: false,
      ...(perFamily ? { evidencedFamilies: [...families] } : {}),
      ...(promiseContext ? { promiseContext } : {}),
      ...(typeof loadPromiseContext === "function" ? { loadPromiseContext } : {}) };
  }
  const branches = reviewBranchesOf(labels, cwd);
  const branch = branch0(branches);
  const base = reviewRangeBaseOf(labels);
  const scopes = [];
  const rangeFailures = [];
  let fromBranch = [];
  // idea-1798: Claude writer model lines of the same runs (branch record only), and each branch's tip from the evidence.
  const branchModels = [];
  // rn-3a89ae2c810d M1: each looked-up branch's own record (its judged Claude writer lines, no labels), kept apart:
  // claudeCrossVerdict needs every record showing a line to cover the review lines by itself, never a merge of records.
  const records = [];
  const tipBranch = worktreeNameOfCwd(cwd) || branch;
  let unknownModels = 0;
  // rn-3420d9683a8e M5: every branch looked up must itself record a Claude writer run. A branch with none (no run at all,
  // or Gemini runs only while a label says Claude wrote) has an unrecorded Claude writer whose model line nobody knows; a
  // `branch` / `unit` label naming some other branch must not lend that branch's models to it.
  let everyBranchHasClaude = branches.length > 0;
  // rn-e943b4657995 M1: every branch's scope must be explained by git evidence, else some writer (and its model) is unknown.
  let everyBranchExplained = branches.length > 0 && typeof evidence === "function";
  const tips = {};
  // B3: every looked-up branch's judged writer runs (for the per-family lines below) and whether any run's family is unknown.
  const branchRuns = [];
  let unresolved = false;
  if (branches.length) {
    let list = [];
    try {
      list = typeof agents === "function" ? await agents() : agents;
    } catch {
      list = [];
    }
    if (!Array.isArray(list)) list = [];
    // idea-2840: each writer run's worktree git state (its branch, the commits made there); unreadable = the name rule only.
    let worktrees = null;
    if (typeof runWorktrees === "function") {
      try {
        worktrees = await runWorktrees(list);
      } catch {
        worktrees = null;
      }
    }
    const loadEvidence = async (b, runs) => {
      try {
        return await evidence({ branch: b, base, runs });
      } catch {
        return null;
      }
    };
    for (const b of branches) {
      let runs = branchWriterRuns(b, list, worktrees);
      let ev;
      let extras = [];
      // idea-2840: the branch's commits name the worktrees that made them; a gone worktree's run may be an extra writer.
      if (worktrees && typeof evidence === "function") {
        ev = await loadEvidence(b, runs);
        if (ev && Array.isArray(ev.commits)) {
          const wide = await widenBranchRuns({ runs, names: [b], agents: list, worktrees, commits: ev.commits, namesBranch });
          extras = wide.extras;
          if (wide.runs.length > runs.length) {
            runs = wide.runs;
            ev = await loadEvidence(b, runs);
          }
        }
      }
      if (typeof evidence === "function" && runs.length) {
        if (ev === undefined) ev = await loadEvidence(b, runs);
        const judged = ev ? writerRunsByEvidence(runs, ev) : { runs, fallback: true };
        if (ev && typeof ev.tip === "string" && /^[0-9a-f]{7,64}$/.test(ev.tip)) tips[b] = ev.tip;
        // No writer left (an empty range, a base at the tip): never let the scope empty the set, keep every candidate.
        if (base && ev && !ev.range && ev.rangeError) {
          scopes.push("range-failed");
          rangeFailures.push({ branch: b, reason: ev.rangeError });
          everyBranchExplained = false;
        } else if (!judged.fallback && judged.runs.length) {
          runs = judged.runs;
          scopes.push(ev.range ? "range" : "branch");
        } else {
          scopes.push("fallback");
          everyBranchExplained = false;
        }
      } else everyBranchExplained = false;
      // Extras never explain a commit; they only add writers, and their scope is not fully known (no cross-line grant).
      if (extras.length) {
        unresolved = true;
        everyBranchExplained = false;
        runs = [...runs, ...extras.filter((a) => !runs.includes(a))];
      }
      for (const a of runs) {
        const wf = writerFamiliesOfRun(a);
        if (wf.unresolved) unresolved = true;
        for (const f of wf.families) if (!fromBranch.includes(f)) fromBranch.push(f);
      }
      branchRuns.push(runs);
      const cm = claudeWriterModelsOfRuns(runs);
      if (!cm.claudeRuns) everyBranchHasClaude = false;
      unknownModels += cm.unknown;
      for (const m of cm.models) if (!branchModels.includes(m)) branchModels.push(m);
      if (cm.models.length) records.push([...cm.models]);
    }
  }
  // A forged credit can only add exclusions, never remove a label or
  // contribute a writer model/record that could authorize same-family review.
  // A local run can explain its own branch while the caller reviews a different
  // tip. Only skip credits if the evidence covers the actual requested range.
  const explainedTip = fromBranch.length && everyBranchExplained && scopes.every(s => s === "range")
    && branches.every(b => tips[b] === tips[branch]) ? tips[branch] : "";
  const range = rangeWriters && base ? await rangeWriters(explainedTip) : null;
  const credits = range?.families ?? [];
  // Unknown credits refuse admission even when a run or label names another
  // family. Keep untrusted Git identity text out of errors and metrics.
  if (range?.unknownCoauthor) invalid.push("Co-Authored-By");
  const families = [...new Set([...fromBranch, ...credits, ...fromLabel])];
  // idea-3427: a Co-Authored-By credit that only repeats a family the recorded runs already name adds no unknown writer. The
  // strict `unresolved` stays true (Tier A and the final invariant read it); `crossUnresolved` is what the non-Tier-A
  // cross-line / self-review grant reads, so a credit-corroborated Claude scope no longer waits silently (UX Review refusal).
  const runUnresolved = unresolved;
  const known = fromBranch; // recorded runs only: a label or trailer alone never corroborates (2802 trailers-only-exclude test)
  const creditsCorroborated = credits.length > 0 && !range?.unknownCoauthor && families.length > 0 && credits.every((c) => known.includes(c));
  if (credits.length || range?.unknownCoauthor || !families.length) unresolved = true;
  const crossUnresolved = unresolved && !(creditsCorroborated && !runUnresolved);
  const source = [fromLabel.length && "label", fromBranch.length && "branch", credits.length && "git"].filter(Boolean).join("+") || "unknown";
  // Labels only ADD model lines; known = the branch record itself has Claude writer runs, every one with a known model.
  const writerModels = [...branchModels];
  for (const m of explicitWriterModels(labels)) if (!writerModels.includes(m)) writerModels.push(m);
  const writerModelsKnown = everyBranchHasClaude && everyBranchExplained && unknownModels === 0;
  // B3: the same three facts for every writer family with model lines (claude's equal the fields above), for the generic
  // cross-line review (crossLineVerdict). Built exactly like the claude ones: records per branch, labels only add lines.
  const lines = {};
  for (const fam of families) {
    if (!familyLines(fam).lines.length) continue;
    const fModels = [];
    const fRecords = [];
    let everyHas = branchRuns.length > 0 && branchRuns.length === branches.length;
    let unknownLines = 0;
    for (const runs of branchRuns) {
      const fm = familyWriterModelsOfRuns(fam, runs);
      if (!fm.familyRuns) everyHas = false;
      unknownLines += fm.unknown;
      for (const m of fm.models) if (!fModels.includes(m)) fModels.push(m);
      if (fm.models.length) fRecords.push([...fm.models]);
    }
    for (const m of explicitWriterLines(fam, labels)) if (!fModels.includes(m)) fModels.push(m);
    lines[fam] = { writerModels: fModels, records: fRecords, writerModelsKnown: everyHas && everyBranchExplained && unknownLines === 0 };
  }
  // tipBranch (above) = the branch the Review actually reads: the spot-check card's target (never a verdict input).
  const out = { families, source, branch, tipBranch, writerModels, records, writerModelsKnown, tips, ...(rangeFailures.length ? { rangeFailures } : {}), ...(perFamily ? { lines, unresolved, crossUnresolved, invalid, evidencedFamilies: [...fromBranch] } : {}) };
  return scopes.length ? { ...out, scope: scopes.join("+") } : out;
}

const branch0 = (branches) => branches[0] ?? "";

/**
 * cap-alias-pools: whether a cap key / usage row id speaks for `routeFamily`: the family itself, a registry cap alias
 * (deepseek -> opencode), or its cap kin (CAP_KIN_TABLE: qwen <-> opencode-qwen, llama <-> opencode-llama), the same kin
 * isProviderOverQuota reads, so a `vs cap add qwen` names its reset and reason on the opencode-qwen pool.
 */
function capKeyNames(key, routeFamily) {
  const fam = normalizeProviderFamily(key);
  return fam === routeFamily || capAliasRoute(key) === routeFamily || (CAP_KIN_TABLE[routeFamily] ?? []).includes(fam);
}

/**
 * Reset (ISO) of what actually binds a route family; "" when none is known. Binding = explicit cap entries' own resetsAt
 * plus every usage window at/over the routing hard line (QUOTA_FAILOVER_THRESHOLD, shared helpers with isProviderOverQuota: threshold incl. agy-claude, report.* shape);
 * several -> the latest (all must clear). Nothing identifiable as capped -> the earliest future reset (never the
 * latest: an uncapped weekly window must not push the hint days out), else the latest past one.
 * @param {string} routeFamily
 * @param {{usageList?: any[], capMap?: Record<string, any>, role?: string, now?: number}} [opts]
 */
export function familyResetIso(routeFamily, { usageList = [], capMap = {}, role, now = Date.now() } = {}) {
  const toMs = (raw) => {
    if (raw === undefined || raw === null || raw === "") return NaN;
    const n = typeof raw === "number" ? raw : /^\d+(\.\d+)?$/.test(String(raw).trim()) ? Number(raw) : NaN;
    return Number.isFinite(n) ? (n < 1e11 ? n * 1000 : n) : Date.parse(String(raw));
  };
  const limit = quotaHardLine(routeFamily, undefined, { role, now });
  const num = (x) => (typeof x === "number" && Number.isFinite(x) ? x : null);
  const over = (o) => usageOverLine(o, limit);
  const capped = [];
  const all = [];
  const collect = (list, raw, isCapped) => {
    const t = toMs(raw);
    if (!Number.isFinite(t)) return;
    all.push(t);
    if (isCapped) list.push(t);
  };
  for (const [k, v] of Object.entries(capMap ?? {})) {
    if (!capKeyNames(k, routeFamily)) continue;
    if (v && typeof v === "object") for (const key of ["resetsAt", "resetAt", "resetTime"]) collect(capped, v[key], true);
  }
  for (const e of Array.isArray(usageList) ? usageList : []) {
    const ids = [e?.id, e?.provider, e?.sourceId].map((x) => clean(String(x ?? "")));
    if (!ids.some((id) => id && capKeyNames(id, routeFamily))) continue;
    const windows = usageEntryWindows(e);
    const status = usageEntryStatus(e);
    const rowCapped = status === "exhausted" || status === "unavailable" || status === "error";
    // A row-level reset binds only when the row is over the line and no window says which one.
    const rowBinds = rowCapped || (over(e) && !windows.some((w) => over(w)));
    for (const key of ["resetsAt", "resetAt"]) collect(capped, e[key], rowBinds);
    for (const w of windows) collect(capped, w?.resetsAt, over(w) || (rowCapped && num(w?.usedPct) === null && num(w?.remainingPct) === null));
  }
  let best = NaN;
  if (capped.length) best = Math.max(...capped);
  else if (all.length) {
    const future = all.filter((t) => t > now);
    best = future.length ? Math.min(...future) : Math.max(...all);
  }
  return Number.isFinite(best) ? new Date(best).toISOString() : "";
}

/**
 * Why a family is capped, for the refusal text (idea-1660): "5h window 100% (weekly 76%)" for a quota window, or
 * "manual cap (vs cap)"; "" when unknown.
 * @param {string} routeFamily
 * @param {{usageList?: any[], capMap?: Record<string, any>, role?: string, now?: number}} [opts]
 */
export function familyCapDetail(routeFamily, { usageList = [], capMap = {}, role, now = Date.now() } = {}) {
  const limit = quotaHardLine(routeFamily, undefined, { role, now });
  let quota = "";
  let quotaResetMs = NaN;
  for (const e of Array.isArray(usageList) ? usageList : []) {
    const ids = [e?.id, e?.provider, e?.sourceId].map((x) => clean(String(x ?? "")));
    if (!ids.some((id) => id && capKeyNames(id, routeFamily))) continue;
    const bw = bindingQuotaWindows(e, limit);
    if (!bw) continue;
    const rest = [...bw.binding.filter((x) => x.window !== bw.window), ...bw.others].map((x) => `${x.window} ${x.usedPct}%`);
    quota = `${bw.window} window ${bw.usedPct}%${rest.length ? `; ${rest.join(", ")}` : ""}`;
    quotaResetMs = Date.parse(String(bw.resetsAt ?? ""));
    break;
  }
  let manual = "";
  for (const [k, v] of Object.entries(capMap ?? {})) {
    if (!capKeyNames(k, routeFamily)) continue;
    const why = v && typeof v === "object" ? String(v.reason ?? "") : "";
    manual = why === "cli cap" || !why ? "manual cap (vs cap)" : `manual cap: ${why}`;
    break;
  }
  if (!quota) return manual;
  if (!manual) return quota;
  // Both bind: name the one whose reset familyResetIso shows (the later one; a manual cap with no reset time never wins).
  const manualResetMs = Date.parse(familyResetIso(routeFamily, { capMap, role, now }));
  return Number.isFinite(manualResetMs) && (!Number.isFinite(quotaResetMs) || manualResetMs >= quotaResetMs) ? manual : quota;
}

/**
 * disabled-wait-reason: providers.disabled never resets, so a disabled family is not something a review "waits on" like a cap.
 * Splits a wait list into the capped families (waitingOn) and the disabled ones (disabledOn); order kept, decision untouched.
 * @param {string[]} families
 * @param {{profilesPath?: string, disabledProviders?: string[]}} [opts]
 */
export function splitDisabledWaits(families, opts = {}) {
  const waitingOn = [];
  const disabledOn = [];
  const disabled = disabledRoutePools(opts);
  for (const f of families ?? []) (disabled.has(f) ? disabledOn : waitingOn).push(f);
  return { waitingOn, disabledOn };
}

const STRUCTURAL_REVIEW_REASONS = new Map([
  ["inactive-or-role-tier", "no active rung for this review role and tier"],
  ["inactive-or-role", "no active model for this review role"],
  ["writer-family", "writer's own family"],
  ["model-unavailable", "review model unavailable"],
  ["region-blocked", "review model unavailable in this region"],
  ["modality", "review model does not support the requested modality"],
  ["quota-unknown", "review quota usage unknown"],
]);

// Spill also sees pools outside the configured chain (hosted routes and legacy
// alternatives). Include their temporary waits without treating them as caps.
export function splitReviewWaits(families, exclusions = {}, opts = {}) {
  const pools = new Set(families);
  for (const [pool, reason] of Object.entries(exclusions)) {
    if (isTemporaryExclusion(reason)) pools.add(pool);
  }
  const { waitingOn: enabled, disabledOn } = splitDisabledWaits([...pools], opts);
  const waitingOn = [], reservedOn = [], structural = [];
  for (const f of enabled) {
    const exclusion = exclusions[f];
    // A quota exclusion can come from an automatic step-up even if the starting rung is manual-only.
    const quotaBlocked = exclusion !== undefined && exclusion !== "disabled"
      && !isTemporaryExclusion(exclusion) && !STRUCTURAL_REVIEW_REASONS.has(exclusion);
    if (quotaBlocked) {
      waitingOn.push(f);
      continue;
    }
    // Legacy spill also uses "disabled" for model restrictions. Provider switches were split out first.
    const reason = opts.unavailable?.has(f) || exclusion === "disabled"
      ? "inactive-or-role-tier"
      : exclusion;
    const manual = opts.manualRungs?.get(f);
    if (manual) {
      const tier = opts.tier === "top" ? "Tier A" : opts.tier;
      structural.push([f, `${tier} review rung ${manual} is manual-only (pin it with owner/Overlord approval or set it active)`]);
    } else if (isTemporaryExclusion(reason)) reservedOn.push(f);
    else if (STRUCTURAL_REVIEW_REASONS.has(reason)) structural.push([f, STRUCTURAL_REVIEW_REASONS.get(reason)]);
    else waitingOn.push(f);
  }
  return {
    waitingOn,
    ...(disabledOn.length ? { disabledOn } : {}),
    ...(structural.length ? { structuralReasons: Object.fromEntries(structural) } : {}),
    ...(reservedOn.length ? { reservedOn, reservedReasons: Object.fromEntries(reservedOn.map(f => [f, exclusions[f]])) } : {}),
  };
}

const PROMISE_DETAIL_CAP = 5;
const PROMISE_METRIC_MAX = 240;
const PROMISE_NOTE_MAX = 1200;
const stripControl = (v) => String(v ?? "").replace(/[\x00-\x1f\x7f]+/g, "").trim();

function fitMetricList(prefix, items, refsCount = items.length, sep = ",") {
  let shown = items.slice(0, PROMISE_DETAIL_CAP);
  const build = (list) => {
    const rem = refsCount - list.length;
    return `${prefix}${list.join(sep)}${rem > 0 ? `${sep}+${rem}more` : ""}`;
  };
  let text = build(shown);
  while (text.length > PROMISE_METRIC_MAX && shown.length > 1) {
    shown = shown.slice(0, -1);
    text = build(shown);
  }
  return text.length > PROMISE_METRIC_MAX ? text.slice(0, PROMISE_METRIC_MAX) : text;
}

/**
 * idea-3552: short self-explaining block appended when an elevated (promise) review is refused for mixed writers.
 * Names (a) elevating paths & risk classes (capped at 5 + count), (b) scan base vs requested reviewRange and unpushed
 * merged branches between them, (c) contributing writer run ids and branches per family, and one actionable line.
 * @param {Record<string, any> | null | undefined} promiseContext
 * @param {string | string[]} writer
 */
export function formatPromiseScopeNote(promiseContext, writer) {
  if (!promiseContext || typeof promiseContext !== "object") return "";
  const writerList = [...new Set((Array.isArray(writer) ? writer : String(writer ?? "").split("+")).map((w) => String(w ?? "").trim()).filter(Boolean))];
  if (writerList.length <= 1) return "";
  const caps = Array.isArray(promiseContext.riskClasses) ? promiseContext.riskClasses : [];
  const paths = Array.isArray(promiseContext.elevatingPaths) ? promiseContext.elevatingPaths : [];
  const pathParts = paths.slice(0, PROMISE_DETAIL_CAP).map((p) => {
    const pcaps = Array.isArray(p?.capabilities) && p.capabilities.length ? ` (${p.capabilities.join(",")})` : "";
    return `${p?.path ?? ""}${pcaps}`;
  });
  const pathMore = paths.length > PROMISE_DETAIL_CAP ? `, +${paths.length - PROMISE_DETAIL_CAP} more (${paths.length} total)` : "";
  const elevatedLine = paths.length
    ? `Promise scope elevated by ${caps.join(", ") || "path risk"}: ${pathParts.join(", ")}${pathMore}`
    : "Promise scope elevated by explicit Tier A stakes.";

  const baseLabel = `${promiseContext.scanBaseRef || "base"} ${promiseContext.scanBaseSha || "?"}`.trim();
  const cleanRange = stripControl(promiseContext.requestedRange);
  const rangeNot = cleanRange ? `, not reviewRange ${cleanRange}` : "";
  const unpushed = Array.isArray(promiseContext.unpushedBranches) ? promiseContext.unpushedBranches : [];
  const uShown = unpushed.slice(0, PROMISE_DETAIL_CAP);
  const uMore = unpushed.length > PROMISE_DETAIL_CAP ? `, +${unpushed.length - PROMISE_DETAIL_CAP} more (${unpushed.length} total)` : "";
  const unpushedText = unpushed.length ? `; unpushed merged branches: ${uShown.join(", ")}${uMore}` : "";
  const baseLine = `Scan base is ${baseLabel}${rangeNot}${unpushedText}`;

  const contributors = Array.isArray(promiseContext.contributors) ? promiseContext.contributors : [];
  const famParts = [];
  for (const fam of writerList) {
    const runs = contributors.filter((c) => Array.isArray(c?.families) && c.families.includes(fam));
    if (!runs.length) continue;
    const rShown = runs.slice(0, PROMISE_DETAIL_CAP).map((r) => `${r.id || "?"} (${r.branch || "unknown"})`);
    const rMore = runs.length > PROMISE_DETAIL_CAP ? `, +${runs.length - PROMISE_DETAIL_CAP} more` : "";
    famParts.push(`${fam}: ${rShown.join(", ")}${rMore}`);
  }
  const writersLine = famParts.length ? `Writers: ${famParts.join("; ")}` : "";

  const actionLine = unpushed.length
    ? `Action: land ${promiseContext.unpushedBaseBranch || unpushed[0]} on master first, or use review override auth.`
    : "Action: real mixed writers: use a review family that wrote no commit, or review override auth.";
  const note = [elevatedLine, baseLine, writersLine, actionLine].filter(Boolean).join("\n");
  return note.length > PROMISE_NOTE_MAX ? `${note.slice(0, PROMISE_NOTE_MAX - 1)}…` : note;
}

/**
 * idea-3552: compact metric lines (each <= 240 chars to survive appendLog MAX_TEXT) for a mixed-writer promise refusal.
 * Full path / branch / contributor lists are preserved in each line's `refs`.
 * @param {Record<string, any> | null | undefined} promiseContext
 * @param {string | string[]} writer
 * @returns {Array<{text: string, refs: string[]}>}
 */
export function formatPromiseScopeMetrics(promiseContext, writer) {
  if (!promiseContext || typeof promiseContext !== "object") return [];
  const writerList = [...new Set((Array.isArray(writer) ? writer : String(writer ?? "").split("+")).map((w) => String(w ?? "").trim()).filter(Boolean))];
  if (writerList.length <= 1) return [];
  const out = [];
  const caps = Array.isArray(promiseContext.riskClasses) ? promiseContext.riskClasses : [];
  const paths = Array.isArray(promiseContext.elevatingPaths) ? promiseContext.elevatingPaths : [];
  const pathRefs = paths.map((p) => String(p?.path ?? "")).filter(Boolean);
  const pathItems = paths.map((p) => {
    const pcaps = Array.isArray(p?.capabilities) && p.capabilities.length ? `(${p.capabilities.join(",")})` : "";
    return `${p?.path ?? ""}${pcaps}`;
  });
  out.push({
    text: pathItems.length
      ? fitMetricList(`review-writer-promise: elevated=${caps.join(",") || "path-risk"} paths=`, pathItems)
      : `review-writer-promise: elevated=explicit-stakes`,
    refs: pathRefs,
  });

  const unpushed = Array.isArray(promiseContext.unpushedBranches) ? promiseContext.unpushedBranches : [];
  const cleanRange = stripControl(promiseContext.requestedRange);
  const basePrefix = `review-writer-promise: base=${promiseContext.scanBaseRef || "base"}@${promiseContext.scanBaseSha || "?"}${cleanRange ? ` not=${cleanRange}` : ""}`;
  out.push({
    text: unpushed.length
      ? fitMetricList(`${basePrefix} unpushed=`, unpushed)
      : basePrefix.slice(0, PROMISE_METRIC_MAX),
    refs: unpushed,
  });

  const contributors = Array.isArray(promiseContext.contributors) ? promiseContext.contributors : [];
  const byFam = [];
  for (const fam of writerList) {
    const runs = contributors.filter((c) => Array.isArray(c?.families) && c.families.includes(fam));
    if (!runs.length) continue;
    byFam.push({ fam, runs, items: runs.map((r) => `${r.id || "?"}@${r.branch || "unknown"}`) });
  }
  if (byFam.length) {
    const allRefs = contributors.map((c) => `${c?.id || "?"}@${c?.branch || "unknown"}`);
    const combined = `review-writer-promise: writers=${byFam.map(({ fam, items }) => `${fam}:${items.slice(0, PROMISE_DETAIL_CAP).join(",")}${items.length > PROMISE_DETAIL_CAP ? `,+${items.length - PROMISE_DETAIL_CAP}more` : ""}`).join(";")}`;
    if (combined.length <= PROMISE_METRIC_MAX) {
      out.push({ text: combined, refs: allRefs });
    } else {
      for (const { fam, runs, items } of byFam) {
        out.push({
          text: fitMetricList(`review-writer-promise: writer=${fam} runs=`, items),
          refs: runs.map((r) => `${r?.id || "?"}@${r?.branch || "unknown"}`),
        });
      }
    }
  }
  return out;
}

/**
 * The refusal text: "review waits: <family> capped until <reset ISO>" + the retry hint (no needs-you required).
 * idea-2217 `crossReason`: the claude-cross refusal of a pinned Claude reviewer (same-model:<line> free=<lines>) names the
 * free lines in the hint. B3 `family`: whose lines crossReason names (default claude: "Claude line"; gemini: "Gemini line").
 * @param {{writer?: string | string[], independent?: boolean, waitingOn?: string[], reservedOn?: string[], reservedReasons?: Record<string, string>, resets?: Record<string, string>, pinned?: string, details?: Record<string, string>, crossReason?: string, family?: string, disabledOn?: string[], structuralReasons?: Record<string, string>, promiseContext?: Record<string, any> | null}} [opts]
 */
export function formatReviewWaits({ writer, independent = false, waitingOn = [], reservedOn = [], reservedReasons = {}, disabledOn = [], structuralReasons = {}, resets = {}, pinned = "", details = {}, crossReason = "", family = DEFAULT_REVIEW_FAMILY, promiseContext = null } = {}) {
  const promiseNote = formatPromiseScopeNote(promiseContext, writer);
  const withPromise = (msg) => (promiseNote ? `${msg}\n${promiseNote}` : msg);
  const w = (Array.isArray(writer) ? writer : [writer]).filter(Boolean).join("+") || "?";
  // U4 (review-rule.mjs reviewRuleFor): a writer token naming no known family fails closed, pinned or not.
  const toks = (Array.isArray(writer) ? writer : [writer]).flatMap((x) => String(x ?? "").split("+")).map((x) => x.trim());
  const unknownWriters = toks.some(Boolean) ? toks.filter((x) => !canonicalFamily(x)) : [];
  if (unknownWriters.length) {
    return `review waits: writer family unknown (${unknownWriters.map((x) => x || "?").join("+")}); a writer the server cannot resolve to a known family never gets a review that might be its own family. Fix the writer label (or the provider's family row), then retry the Review spawn.`;
  }
  // B3: the family whose cross-line verdict gave crossReason ("claude" = the idea-2217 text, byte for byte).
  const fam = familyLabel(canonicalFamily(family) || DEFAULT_REVIEW_FAMILY);
  // idea-2217: same-family Claude review is allowed only once gemini and opencode are both capped (claude-cross / self).
  const rule = independent ? `Tier A requires an independent reviewer across the full promise (writer=${w})` : `the same family reviews its own work only when every other review family is capped (writer=${w}; profiles.mjs Review rule)`;
  // rn-3a89ae2c810d M1 / idea-3430: surface cross-line refusal reasons (ambiguous-scope, writer-family-unknown, uncapped:*, same-model:*, etc.).
  const cross = String(crossReason ?? "").trim();
  const ambiguous = cross.startsWith("ambiguous-scope");
  if (pinned) {
    const freeHint = !independent && /free=([a-z+]+)/.exec(cross)?.[1];
    const tail = freeHint
      ? `pin a ${fam} line no writer used (${freeHint.split("+").join(" or ")}), or unpin`
      : ambiguous
        ? `${fam} self-review refused: ${cross}`
        : cross
          ? `${fam} self-review refused: ${cross}; unpin, or pin another family`
          : "Unpin, or pin another family";
    return withPromise(`review waits: pinned provider "${pinned}" is the writer's own family; ${rule}. ${tail}.`);
  }
  const cappedParts = waitingOn.map((f) => `${f} capped${resets[f] ? ` until ${resets[f]}` : " (no reset time known)"}${details[f] ? ` (${details[f]})` : ""}`);
  const reservedParts = reservedOn.map((f) => reservedReasons[f] === "canary-in-flight"
    ? `${f} temporarily reserved (quota canary in flight)`
    : `${f} temporarily reserved (in-flight dispatch leases at headroom limit)`);
  const disabledParts = disabledOn.map((f) => `${f} disabled (providers.disabled, not a quota cap)`);
  const structuralParts = Object.entries(structuralReasons).map(([f, reason]) => `${f}: ${reason}`);
  const parts = [...cappedParts, ...reservedParts, ...disabledParts, ...structuralParts];
  if (!parts.length) parts.push("no other review family in the Review chain");
  const resetList = waitingOn.map((f) => resets[f]).filter(Boolean).sort();
  const disabledFix = `re-enable ${disabledOn.join(" / ")} in Settings or add a provider`;
  let hint;
  if (reservedOn.length) {
    const canaries = reservedOn.filter(f => reservedReasons[f] === "canary-in-flight").length;
    const retry = canaries === 0 ? "leases finish" : canaries === reservedOn.length ? "a canary finishes" : "leases finish or a canary completes";
    hint = `retry the Review spawn when ${retry}`;
  } else if (!waitingOn.length && disabledOn.length) {
    hint = `waiting will not help (a disabled provider never resets): ${disabledFix}`;
  } else if (!waitingOn.length && structuralParts.length) {
    hint = "retry the Review spawn with an eligible independent provider";
  } else {
    hint = resetList.length ? `retry the Review spawn after ${resetList[0]}` : "retry the Review spawn once a family's cap clears (`vs cap list`)";
  }
  if (disabledOn.length && (reservedOn.length || waitingOn.length)) hint += `; ${disabledFix}`;
  const why = cross ? ` ${fam} self-review refused: ${cross}.` : "";
  return withPromise(`review waits: ${parts.join(", ")}; ${rule}.${why} No same-family substitute; ${hint}.`);
}

// Tier A has one cumulative record. No range filters, first-parent exclusions,
// cross-line grants or label-only substitutes for missing commit evidence.
// idea-2840: with `worktrees` (loadRunWorktrees), runs are also matched by their worktree's git branch and by where the
// scope's commits were made (widenBranchRuns); a run whose worktree is gone and whose log cannot be read is an extra writer.
// idea-2950 A r2 (rn-1db3cb58c13a): Tier A never takes a host observation. An end-state git snapshot cannot prove an opaque
// command wrote nothing (H1/H3), so every late may-write call counts here exactly as before idea-2950 (no `observed` key).
function runBranchLabel(run, worktrees) {
  const labeled = stripControl(String(run?.labels?.branch || "").replace(/^origin\//, ""));
  if (labeled) return labeled;
  const wt = stripControl(run?.cwd && worktrees?.get(run.cwd)?.branches?.[0]);
  if (wt) return wt;
  const unit = stripControl(String(run?.labels?.unit || "").replace(/^origin\//, ""));
  if (unit) return unit;
  return stripControl(worktreeNameOfCwd(run?.cwd)) || "unknown";
}

/**
 * idea-2983 / Solid223 H1: true unless we can prove NO in-scope commit's author or committer time falls inside the
 * other-repo run's window. Fails closed (keeps the run as an extra writer, never explaining a commit) when the run's
 * window or a commit timestamp is unknown, or when a live run started before an in-scope commit.
 */
/**
 * idea-2983: true when an other-repo run's lifetime window overlaps any in-scope commit's author or committer time
 * (or when commit/window times are unknown: fail closed).
 *
 * Residual (Solid277 L3): a commit carrying forged GIT_AUTHOR_DATE / GIT_COMMITTER_DATE outside the run's window is
 * not matched here (unlike the base, which refused all other-repo runs).
 */
function otherRepoRunOverlapsCommits(run, act, commits) {
  const scope = (Array.isArray(commits) ? commits : []).filter(c => c?.inScope);
  if (!scope.length) return true;
  const recStart = isoMs(run?.createdAt);
  const recEnd = Math.max(isoMs(run?.updatedAt) || -Infinity, isoMs(run?.lastActivityAt) || -Infinity, recStart);
  const starts = [act?.startMs, recStart].filter(Number.isFinite);
  const ends = [act?.endMs, recEnd].filter(Number.isFinite);
  if (!starts.length || !ends.length) return true;
  const winStart = Math.min(...starts) - COMMIT_SLACK_BEFORE_MS;
  const status = clean(run?.status).toLowerCase();
  const winEnd = ["idle", "closed", "error"].includes(status)
    ? Math.max(...ends) + COMMIT_SLACK_AFTER_MS
    : Infinity;
  for (const c of scope) {
    if (!Number.isFinite(c.authorMs) || !Number.isFinite(c.commitMs)) return true;
    if ((c.authorMs >= winStart && c.authorMs <= winEnd) || (c.commitMs >= winStart && c.commitMs <= winEnd)) return true;
  }
  return false;
}

const realPathOrNull = (p) => {
  const s = clean(p);
  if (!s || !path.isAbsolute(s)) return null;
  try {
    return fs.realpathSync(s);
  } catch {
    return null;
  }
};

export async function cumulativeWriters({ labels, cwd, branches, agents, commits, activityFor, describeUnexplained, worktrees = null, namesBranch = null, partitionRuns = null, logCommitted = null, waivedCommits = null, waivedWriters = [] }) {
  const names = new Set([...branches, ...reviewBranchesOf(labels, cwd)]);
  let runs = [...new Set([...names].flatMap(name => branchWriterRuns(name, agents, worktrees)))];
  let extras = [];
  if (worktrees) ({ runs, extras } = await widenBranchRuns({ runs, names: [...names], agents, worktrees, commits, namesBranch }));
  let otherRepo = [];
  if (typeof partitionRuns === "function") {
    const part = await partitionRuns(runs);
    runs = part.sameRepo;
    otherRepo = part.otherRepo;
  }
  const activity = await activityFor([...runs, ...otherRepo]);
  for (const run of otherRepo) {
    // idea-2983 + Solid287 L1: keep other-repo runs whose window overlaps an in-scope commit OR whose logged writes
    // touch this repo's folders.
    if (otherRepoRunOverlapsCommits(run, activity[run.id] ?? null, commits) || activity[run.id]?.touchedRepoRoots === true) extras.push(run);
  }
  // idea-2909: owner-authorized per-commit writer-history waiver skips only the explicitly waived commit OIDs from
  // unexplained-commit refusal while preserving reviewer independence (waivedWriters are required and added to excluded families).
  const waivedSet = waivedCommits ? new Set([...waivedCommits].map(s => clean(s).toLowerCase()).filter(Boolean)) : null;
  const parsedWaivedWriters = [];
  for (const raw of Array.isArray(waivedWriters) ? waivedWriters : []) {
    const fam = canonicalFamily(clean(raw).toLowerCase());
    if (!fam) throw new Error("Unknown Tier A writer family");
    if (!parsedWaivedWriters.includes(fam)) parsedWaivedWriters.push(fam);
  }
  if (waivedSet?.size && !parsedWaivedWriters.length) {
    throw new Error("Unknown Tier A writer family: writer-history waiver requires at least one known writer family");
  }
  const usedWaivedCommits = [];
  const checkCommits = waivedSet?.size
    ? commits.filter(c => {
        const sha = clean(c?.sha).toLowerCase();
        if (sha && waivedSet.has(sha)) {
          if (!usedWaivedCommits.includes(sha)) usedWaivedCommits.push(sha);
          return false;
        }
        return true;
      })
    : commits;
  const unexplained = [];
  const judged = checkCommits.length
    ? writerRunsByEvidence(runs, { commits: checkCommits, activity }, unexplained)
    : (usedWaivedCommits.length ? { runs: [], fallback: false } : writerRunsByEvidence(runs, { commits, activity }, unexplained));
  if (judged.fallback || (!judged.runs.length && !usedWaivedCommits.length)) {
    const detail = await describeUnexplained(unexplained, runs);
    const err = new Error(`Unexplained Tier A commit or missing writer history\n${detail}`);
    if (unexplained.length) err.unexplainedCommits = [...new Set(unexplained.map(c => clean(c?.sha).toLowerCase()).filter(Boolean))];
    throw err;
  }
  // Also include as extra any non-code-profile run in its own distinct worktree whose st.made contains an in-scope commit
  // whose time falls inside that run's window (even if another worktree's builder happened to be alive at the same time),
  // and (Solid277 L4 / Solid287 M2) any non-code-profile run in a shared builder worktree whose own log shows a git
  // commit/merge/rebase/pull call or cannot be safely read.
  // Check worktree and st.made overlap entirely in memory before resolving real paths or opening any runner log.
  if (worktrees?.get && Array.isArray(agents)) {
    const scopeCommits = (Array.isArray(commits) ? commits : []).filter(c => c?.inScope);
    const scopeBySha = new Map();
    for (const c of scopeCommits) {
      const sha = clean(c.sha).toLowerCase();
      if (!sha) continue;
      let list = scopeBySha.get(sha);
      if (!list) { list = []; scopeBySha.set(sha, list); }
      list.push(c);
    }
    if (scopeBySha.size) {
      const judgedSet = new Set(judged.runs);
      const extraSet = new Set(extras);
      let reviewReal;
      let writerRealCwds;
      for (const raw of agents) {
        const a = raw?.agent ?? raw;
        if (judgedSet.has(a) || extraSet.has(a) || !isCommitCapableNonWriter(a)) continue;
        const runCwd = clean(a.cwd);
        if (!runCwd) continue;
        const st = worktrees.get(runCwd);
        if (!st || st.unreadable || !st.made?.size) continue;
        const madeCommits = [];
        if (st.made.size < scopeBySha.size) {
          for (const sha of st.made) {
            const matched = scopeBySha.get(sha);
            if (matched) madeCommits.push(...matched);
          }
        } else {
          for (const [sha, matched] of scopeBySha) {
            if (st.made.has(sha)) madeCommits.push(...matched);
          }
        }
        if (!madeCommits.length) continue;
        if (!otherRepoRunOverlapsCommits(a, activity[a.id] ?? null, madeCommits)) continue;
        if (reviewReal === undefined) {
          reviewReal = realPathOrNull(cwd);
          writerRealCwds = new Set(runs.map(r => realPathOrNull(r?.cwd)).filter(Boolean));
        }
        const runReal = realPathOrNull(runCwd);
        const sharedWithWriter = !runReal || !reviewReal || runReal === reviewReal || writerRealCwds.has(runReal);
        if (!sharedWithWriter) {
          extras.push(a);
          extraSet.add(a);
          continue;
        }
        if (typeof logCommitted === "function" && await logCommitted(a, madeCommits)) {
          extras.push(a);
          extraSet.add(a);
        }
      }
    }
  }
  const families = new Set(explicitWriterFamilies(labels));
  for (const fam of parsedWaivedWriters) {
    families.add(fam);
  }
  const writers = [...judged.runs, ...extras.filter(run => !judged.runs.includes(run))];
  const contributors = [];
  for (const run of writers) {
    const writer = writerFamiliesOfRun(run);
    if (writer.unresolved || !writer.families.length) throw new Error("Unknown Tier A writer family");
    for (const family of writer.families) families.add(family);
    contributors.push({ id: String(run?.id ?? ""), branch: runBranchLabel(run, worktrees), families: [...writer.families] });
  }
  if (!families.size) throw new Error("Unknown Tier A writer family");
  return {
    families: [...families].sort(),
    writerLabels: writers.map(run => run.labels),
    contributors,
    ...(usedWaivedCommits.length ? { usedWaivedCommits } : {}),
  };
}
