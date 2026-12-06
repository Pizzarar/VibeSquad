// idea-1517 (@per PLAN_PER_REVIEW_FAMILY_1206 V1): Review routing never fails over into the writer's provider family.
// Rule text (server/profiles.mjs:137): "Review on a different provider family than the writer ... If that reviewer is
// capped, the block waits (the same family can't review its own work)." A same-family review is void, so routing one is
// a wasted run: the Review chain drops the writer's family, and when every other family is capped the spawn refuses with
// "review waits: <family> capped until <reset>".
//
// Pure helpers (no file or network reads). Writer family sources (UNION, never either/or):
//   (a) an explicit label on the Review spawn: `writerFamily` / `writer-family` / `writer` (a family, provider or model id);
//   (b) every branch the spawn points at (`branch` / `unit` label AND the worktree basename of the spawn cwd) -> the
//       implementer runs that worked there (agent list), judged with the verdict gate's own reviewer test (verdict.mjs
//       isReviewerAgent, read only).
// Security (tierA): a caller label can only ADD writer families, never remove the branch record's. A label claiming
// "gemini" on a Claude-written branch still excludes claude, so a forged label cannot route a same-family review.
// Unknown writer = today's chain, plus a `review-writer=unknown` metric line.
import { AGY_CLAUDE_FAMILY } from "./model-ids.mjs";
import { bindingQuotaWindows, normalizeProviderFamily, quotaHardLine, spawnFamily, usageEntryStatus, usageEntryWindows, usageOverLine } from "./provider-failover.mjs";
import { isReviewerAgent } from "./verdict.mjs";

/** Spawn label + env twin carrying the resolved writer family (written by spawn_worker only; Paseo hands the hook env). */
export const WRITER_FAMILY_LABEL = "vs.writer-family";
export const WRITER_FAMILY_ENV = "VS_WRITER_FAMILY";
/** Where the stamped writer family came from (label | branch | label+branch), for the route metric only (never trusted). */
export const WRITER_SOURCE_LABEL = "vs.writer-source";
export const WRITER_SOURCE_ENV = "VS_WRITER_SOURCE";
/** Caller labels that name the writer explicitly (source a). */
export const WRITER_LABEL_KEYS = Object.freeze(["writerFamily", "writer-family", "writer", "vs.writer-family"]);

/** The review families: who can review whom. Claude direct and Claude on agy are one family (same models). */
export const REVIEW_FAMILIES = Object.freeze(["claude", "gemini", "opencode"]);

/** Bare Claude model names with an optional version/effort suffix: fable, opus-5-5, sonnet-5-5-medium, haiku. */
const BARE_CLAUDE_RE = /^(?:sonnet|opus|haiku|fable)(?:$|[-_.\d])/;

/**
 * Review family of a provider/model pair, a route family ("agy-claude"), or a bare id ("claude-sonnet-5-5", "gemini",
 * "deepseek/deepseek-v4-pro"). claude + agy-claude (any Claude model: Opus, Sonnet, Haiku, Fable) = "claude";
 * antigravity-cli with a Gemini model = "gemini"; opencode/deepseek = "opencode". "" when unknown.
 */
export function reviewFamilyOf(provider, model = "") {
  const p = String(provider ?? "").trim().toLowerCase();
  const m = String(model ?? "").trim().toLowerCase();
  if (!p && !m) return "";
  if (p === "gemini" || p === "google") return "gemini";
  if (p === "deepseek" || p.startsWith("deepseek/") || p.startsWith("deepseek-") || m.startsWith("deepseek")) return "opencode";
  if (!p) return reviewFamilyOf(m);
  if (p === AGY_CLAUDE_FAMILY) return "claude";
  // A bare Claude model name ("fable", "opus-5-5", "sonnet"): the claude family (spawnFamily knows only some of them).
  if (BARE_CLAUDE_RE.test(p)) return "claude";
  // A bare model id in the provider slot ("claude-opus-5-5", "gemini-4-neon").
  const fam = spawnFamily(p, m) || normalizeProviderFamily(p);
  if (fam === "claude" || fam === AGY_CLAUDE_FAMILY) return "claude";
  if (fam === "antigravity-cli") {
    // agy serving a Claude model is agy-claude: the claude review family (an Implement run on agy-claude wrote Claude work).
    if (m.startsWith("claude") || BARE_CLAUDE_RE.test(m)) return "claude";
    // agy serving a non-Claude, non-Gemini model (the claude-gpt pool's GPT ids) is neither family we route reviews to.
    if (m && !m.startsWith("gemini")) return "";
    return "gemini";
  }
  if (fam === "opencode") return "opencode";
  return "";
}

/** Route families (resolveRoute order entries) that belong to a review family. */
export function routeFamiliesOf(reviewFamily) {
  if (reviewFamily === "claude") return ["claude", AGY_CLAUDE_FAMILY];
  if (reviewFamily === "gemini") return ["antigravity-cli"];
  if (reviewFamily === "opencode") return ["opencode"];
  return [];
}

const clean = (v) => (typeof v === "string" ? v.trim() : "");

/** Families named by a comma/plus list ("claude", "claude+gemini"); unknown tokens dropped, order kept, deduped. */
export function parseWriterFamilies(raw) {
  const out = [];
  for (const tok of clean(String(raw ?? "")).split(/[+,\s]+/)) {
    const f = reviewFamilyOf(tok);
    if (f && !out.includes(f)) out.push(f);
  }
  return out;
}

/** Source (a): the writer families every explicit spawn label names (union across WRITER_LABEL_KEYS), [] when none. */
export function explicitWriterFamilies(labels) {
  const out = [];
  for (const k of WRITER_LABEL_KEYS) {
    for (const f of parseWriterFamilies(clean(labels?.[k]))) if (!out.includes(f)) out.push(f);
  }
  return out;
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

/** True when an agent record is an implementer-side run for writer-family purposes (a worker that is not a reviewer). */
function isWriterRun(a) {
  if (!a || typeof a !== "object") return false;
  const labels = a.labels ?? {};
  const role = clean(labels.role || a.role).toLowerCase();
  if (role && role !== "worker") return false;
  if (labels.digestFor) return false;
  if (isReviewerAgent(a)) return false;
  const profile = clean(labels.profile || a.profile);
  // Pre-checks / scouts / audits verify, they don't write the unit.
  if (/^(?:pre-check|check|audit|scout|ux[\s_-]*review)/i.test(profile)) return false;
  return true;
}

/**
 * Source (b): writer families of a branch from the agent list. A run counts when its worktree basename (or its `unit` /
 * `branch` label) is the branch and it is a writer run. Several families wrote it -> all of them (none may review).
 */
export function writerFamiliesFromAgents(branch, agents) {
  const want = clean(branch).toLowerCase();
  if (!want || !Array.isArray(agents)) return [];
  const out = [];
  for (const raw of agents) {
    const a = raw?.agent ?? raw;
    if (!isWriterRun(a)) continue;
    const labels = a.labels ?? {};
    const names = [worktreeNameOfCwd(a.cwd), clean(labels.unit).toLowerCase(), clean(labels.branch).toLowerCase()];
    if (!names.includes(want)) continue;
    const f = reviewFamilyOf(a.provider, a.model || labels["vs.model"]);
    if (f && !out.includes(f)) out.push(f);
  }
  return out;
}

/**
 * The writer families of a Review spawn: { families, source: "label" | "branch" | "label+branch" | "unknown", branch }.
 * Families = explicit label families UNION the branch record's (all branches from reviewBranchesOf). The branch record is
 * always read when a branch is known, so a caller label can add families but never drop the real implementer's.
 * `agents` may be a list or a () => list|Promise<list>.
 * @param {{labels?: Record<string, any>, cwd?: string, agents?: any[] | (() => any[] | Promise<any[]>)}} [opts]
 * @returns {Promise<{families: string[], source: string, branch: string}>}
 */
export async function resolveWriterFamilies({ labels, cwd, agents } = {}) {
  const fromLabel = explicitWriterFamilies(labels);
  const branches = reviewBranchesOf(labels, cwd);
  const branch = branches[0] ?? "";
  let fromBranch = [];
  if (branches.length) {
    let list = [];
    try {
      list = typeof agents === "function" ? await agents() : agents;
    } catch {
      list = [];
    }
    for (const b of branches) {
      for (const f of writerFamiliesFromAgents(b, Array.isArray(list) ? list : [])) if (!fromBranch.includes(f)) fromBranch.push(f);
    }
  }
  const families = [...fromBranch];
  for (const f of fromLabel) if (!families.includes(f)) families.push(f);
  const source = fromLabel.length && fromBranch.length ? "label+branch" : fromBranch.length ? "branch" : fromLabel.length ? "label" : "unknown";
  return { families, source, branch };
}

/**
 * Reset (ISO) of what actually binds a route family; "" when none is known. Binding = explicit cap entries' own resetsAt
 * plus every usage window at/over the routing hard line (QUOTA_FAILOVER_THRESHOLD, shared helpers with isProviderOverQuota: threshold incl. agy-claude, report.* shape);
 * several -> the latest (all must clear). Nothing identifiable as capped -> the earliest future reset (never the
 * latest: an uncapped weekly window must not push the hint days out), else the latest past one.
 * @param {string} routeFamily
 * @param {{usageList?: any[], capMap?: Record<string, any>, now?: number}} [opts]
 */
export function familyResetIso(routeFamily, { usageList = [], capMap = {}, now = Date.now() } = {}) {
  const toMs = (raw) => {
    if (raw === undefined || raw === null || raw === "") return NaN;
    const n = typeof raw === "number" ? raw : /^\d+(\.\d+)?$/.test(String(raw).trim()) ? Number(raw) : NaN;
    return Number.isFinite(n) ? (n < 1e11 ? n * 1000 : n) : Date.parse(String(raw));
  };
  const limit = quotaHardLine(routeFamily);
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
    if (normalizeProviderFamily(k) !== routeFamily && !(routeFamily === "opencode" && /^deepseek/i.test(k))) continue;
    if (v && typeof v === "object") for (const key of ["resetsAt", "resetAt", "resetTime"]) collect(capped, v[key], true);
  }
  for (const e of Array.isArray(usageList) ? usageList : []) {
    const ids = [e?.id, e?.provider, e?.sourceId].map((x) => clean(String(x ?? "")));
    if (!ids.some((id) => id && normalizeProviderFamily(id) === routeFamily)) continue;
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
 * @param {{usageList?: any[], capMap?: Record<string, any>}} [opts]
 */
export function familyCapDetail(routeFamily, { usageList = [], capMap = {} } = {}) {
  let quota = "";
  let quotaResetMs = NaN;
  for (const e of Array.isArray(usageList) ? usageList : []) {
    const ids = [e?.id, e?.provider, e?.sourceId].map((x) => clean(String(x ?? "")));
    if (!ids.some((id) => id && normalizeProviderFamily(id) === routeFamily)) continue;
    const bw = bindingQuotaWindows(e, quotaHardLine(routeFamily));
    if (!bw) continue;
    const rest = [...bw.binding.filter((x) => x.window !== bw.window), ...bw.others].map((x) => `${x.window} ${x.usedPct}%`);
    quota = `${bw.window} window ${bw.usedPct}%${rest.length ? `; ${rest.join(", ")}` : ""}`;
    quotaResetMs = Date.parse(String(bw.resetsAt ?? ""));
    break;
  }
  let manual = "";
  for (const [k, v] of Object.entries(capMap ?? {})) {
    if (normalizeProviderFamily(k) !== routeFamily && !(routeFamily === "opencode" && /^deepseek/i.test(k))) continue;
    const why = v && typeof v === "object" ? String(v.reason ?? "") : "";
    manual = why === "cli cap" || !why ? "manual cap (vs cap)" : `manual cap: ${why}`;
    break;
  }
  if (!quota) return manual;
  if (!manual) return quota;
  // Both bind: name the one whose reset familyResetIso shows (the later one; a manual cap with no reset time never wins).
  const manualResetMs = Date.parse(familyResetIso(routeFamily, { capMap }));
  return Number.isFinite(manualResetMs) && (!Number.isFinite(quotaResetMs) || manualResetMs >= quotaResetMs) ? manual : quota;
}

/**
 * The refusal text: "review waits: <family> capped until <reset ISO>" + the retry hint (no needs-you required).
 * @param {{writer?: string | string[], waitingOn?: string[], resets?: Record<string, string>, pinned?: string, details?: Record<string, string>}} [opts]
 */
export function formatReviewWaits({ writer, waitingOn = [], resets = {}, pinned = "", details = {} } = {}) {
  const w = (Array.isArray(writer) ? writer : [writer]).filter(Boolean).join("+") || "?";
  const rule = `the same family can't review its own work (writer=${w}; profiles.mjs Review rule)`;
  if (pinned) {
    return `review waits: pinned provider "${pinned}" is the writer's own family; ${rule}. Unpin, or pin another family.`;
  }
  const parts = waitingOn.length
    ? waitingOn.map((f) => `${f} capped${resets[f] ? ` until ${resets[f]}` : " (no reset time known)"}${details[f] ? ` (${details[f]})` : ""}`)
    : ["no other review family in the Review chain"];
  const resetList = waitingOn.map((f) => resets[f]).filter(Boolean).sort();
  const hint = resetList.length ? `retry the Review spawn after ${resetList[0]}` : "retry the Review spawn once a family's cap clears (`vs cap list`)";
  return `review waits: ${parts.join(", ")}; ${rule}. No same-family substitute; ${hint}.`;
}
