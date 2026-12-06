// idea-1517 (@per PLAN_PER_REVIEW_FAMILY_1206 V1): Review routing never fails over into the writer's provider family.
// Rule text (server/profiles.mjs:137): "Review on a different provider family than the writer ... If that reviewer is
// capped, the block waits (the same family can't review its own work)." A same-family review is void, so routing one is
// a wasted run: the Review chain drops the writer's family, and when every other family is capped the spawn refuses with
// "review waits: <family> capped until <reset>".
//
// Pure helpers (no file or network reads). Writer family source, in order:
//   (a) an explicit label on the Review spawn: `writerFamily` / `writer-family` / `writer` (a family, provider or model id);
//   (b) the branch (`branch` / `unit` label, else the worktree basename of the spawn cwd) -> the implementer runs that
//       worked in that worktree (agent list), judged with the verdict gate's own reviewer test (verdict.mjs isReviewerAgent,
//       read only).
// Unknown writer = today's chain, plus a `review-writer=unknown` metric line.
import { AGY_CLAUDE_FAMILY } from "./model-ids.mjs";
import { normalizeProviderFamily, spawnFamily } from "./provider-failover.mjs";
import { isReviewerAgent } from "./verdict.mjs";

/** Spawn label + env twin carrying the resolved writer family (written by spawn_worker only; Paseo hands the hook env). */
export const WRITER_FAMILY_LABEL = "vs.writer-family";
export const WRITER_FAMILY_ENV = "VS_WRITER_FAMILY";
/** Where the stamped writer family came from (label | branch), for the route metric. */
export const WRITER_SOURCE_LABEL = "vs.writer-source";
export const WRITER_SOURCE_ENV = "VS_WRITER_SOURCE";
/** Caller labels that name the writer explicitly (source a). */
export const WRITER_LABEL_KEYS = Object.freeze(["writerFamily", "writer-family", "writer", "vs.writer-family"]);

/** The review families: who can review whom. Claude direct and Claude on agy are one family (same models). */
export const REVIEW_FAMILIES = Object.freeze(["claude", "gemini", "opencode"]);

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
  // A bare model id in the provider slot ("claude-opus-5-5", "gemini-4-neon").
  const fam = spawnFamily(p, m) || normalizeProviderFamily(p);
  if (fam === "claude" || fam === AGY_CLAUDE_FAMILY) return "claude";
  if (fam === "antigravity-cli") {
    // agy serving a non-Claude, non-Gemini model (the claude-gpt pool's GPT ids) is neither family we route reviews to.
    if (m && !m.startsWith("gemini") && !m.startsWith("claude")) return "";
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

/** Source (a): the writer family an explicit spawn label names, [] when none. */
export function explicitWriterFamilies(labels) {
  for (const k of WRITER_LABEL_KEYS) {
    const v = clean(labels?.[k]);
    if (v) return parseWriterFamilies(v);
  }
  return [];
}

/** Last path segment of a cwd, lowercased ("" for a main checkout with no /worktrees/ segment). */
export function worktreeNameOfCwd(cwd) {
  const norm = clean(cwd).replace(/\\/g, "/").replace(/\/+$/, "");
  if (!/\/worktrees\//i.test(norm)) return "";
  return norm.slice(norm.lastIndexOf("/") + 1).toLowerCase();
}

/** The unit branch a Review spawn is about: `branch` / `unit` label, else the worktree it runs in. "" when unknown. */
export function reviewBranchOf(labels, cwd) {
  const b = clean(labels?.branch) || clean(labels?.unit);
  if (b) return b.replace(/^origin\//, "").toLowerCase();
  return worktreeNameOfCwd(cwd);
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
 * The writer families of a Review spawn: { families, source: "label" | "branch" | "unknown", branch }.
 * `agents` may be a list or a () => list|Promise<list> (only called when no explicit label names the writer).
 * @param {{labels?: Record<string, any>, cwd?: string, agents?: any[] | (() => any[] | Promise<any[]>)}} [opts]
 * @returns {Promise<{families: string[], source: string, branch: string}>}
 */
export async function resolveWriterFamilies({ labels, cwd, agents } = {}) {
  const fromLabel = explicitWriterFamilies(labels);
  const branch = reviewBranchOf(labels, cwd);
  if (fromLabel.length) return { families: fromLabel, source: "label", branch };
  if (!branch) return { families: [], source: "unknown", branch: "" };
  let list = [];
  try {
    list = typeof agents === "function" ? await agents() : agents;
  } catch {
    list = [];
  }
  const fromBranch = writerFamiliesFromAgents(branch, Array.isArray(list) ? list : []);
  return fromBranch.length ? { families: fromBranch, source: "branch", branch } : { families: [], source: "unknown", branch };
}

/**
 * Latest reset (ISO) among a route family's cap entry and its usage rows; "" when none is known.
 * @param {string} routeFamily
 * @param {{usageList?: any[], capMap?: Record<string, any>}} [opts]
 */
export function familyResetIso(routeFamily, { usageList = [], capMap = {} } = {}) {
  const toMs = (raw) => {
    if (raw === undefined || raw === null || raw === "") return NaN;
    const n = typeof raw === "number" ? raw : /^\d+(\.\d+)?$/.test(String(raw).trim()) ? Number(raw) : NaN;
    return Number.isFinite(n) ? (n < 1e11 ? n * 1000 : n) : Date.parse(String(raw));
  };
  let best = NaN;
  const take = (raw) => {
    const t = toMs(raw);
    if (Number.isFinite(t) && !(t <= best)) best = t;
  };
  for (const [k, v] of Object.entries(capMap ?? {})) {
    if (normalizeProviderFamily(k) !== routeFamily && !(routeFamily === "opencode" && /^deepseek/i.test(k))) continue;
    if (v && typeof v === "object") for (const key of ["resetsAt", "resetAt", "resetTime"]) take(v[key]);
  }
  for (const e of Array.isArray(usageList) ? usageList : []) {
    const ids = [e?.id, e?.provider, e?.sourceId].map((x) => clean(String(x ?? "")));
    if (!ids.some((id) => id && normalizeProviderFamily(id) === routeFamily)) continue;
    for (const key of ["resetsAt", "resetAt"]) take(e[key]);
    for (const w of Array.isArray(e?.windows) ? e.windows : []) take(w?.resetsAt);
  }
  return Number.isFinite(best) ? new Date(best).toISOString() : "";
}

/**
 * The refusal text: "review waits: <family> capped until <reset ISO>" + the retry hint (no needs-you required).
 * @param {{writer?: string | string[], waitingOn?: string[], resets?: Record<string, string>, pinned?: string}} [opts]
 */
export function formatReviewWaits({ writer, waitingOn = [], resets = {}, pinned = "" } = {}) {
  const w = (Array.isArray(writer) ? writer : [writer]).filter(Boolean).join("+") || "?";
  const rule = `the same family can't review its own work (writer=${w}; profiles.mjs Review rule)`;
  if (pinned) {
    return `review waits: pinned provider "${pinned}" is the writer's own family; ${rule}. Unpin, or pin another family.`;
  }
  const parts = waitingOn.length
    ? waitingOn.map((f) => `${f} capped${resets[f] ? ` until ${resets[f]}` : " (no reset time known)"}`)
    : ["no other review family in the Review chain"];
  const resetList = waitingOn.map((f) => resets[f]).filter(Boolean).sort();
  const hint = resetList.length ? `retry the Review spawn after ${resetList[0]}` : "retry the Review spawn once a family's cap clears (`vs cap list`)";
  return `review waits: ${parts.join(", ")}; ${rule}. No same-family substitute; ${hint}.`;
}
