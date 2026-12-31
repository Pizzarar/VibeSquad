// U4 (@mod PLAN_AGNOSTIC_FIX_1212): the family-cross review rule, ONE rule for every writer family, read from the registry.
// Browser-safe: the review gate (spawn-route.mjs roleSpawnProfile, review-writer.mjs
// crossLineBlocker) reads the registry at runtime. Baked profile notes describe the routing rules and point to the live chain.
//
// The rule (MODEL_FAMILIES = review families; ROLE_PROVIDER_CHAINS.review = the Review chain, route families in hop order):
//   1. Reviewers = the Review chain minus individual models of each writer family, in chain order (the first uncapped one runs it).
//      No per-family case: Claude, Gemini, DeepSeek, GPT (codex), Qwen, Llama and custom families all take this path.
//   2. When every route left is capped (or disabled), a writer family with review lines may review its own work on its own
//      provider (crossLineProviderOf): a model line no writer used first (mode=cross), else the binding self-review
//      (mode=self), judged by review-writer.mjs crossLineVerdict. A family with no review lines (a custom provider) waits.
//   3. Fail closed: a writer token that names no known family (an unknown id, "", whitespace, null) makes the whole scope
//      unresolvable: no reviewer (the review waits, reason writer-family-unknown) and never a same-family grant. A scalar
//      "", "  " or null is such a token (r2, rn-919b2d98d937 H1), as is an empty piece of a list ("claude+").
//   4. No writer at all (omitted / undefined or []: nothing recorded, no label) = the whole chain and no self grant
//      (nobody is "the same family"). Nothing else means "absent".
import { defaultRankedRungs, roleRungs } from "./headroom-spill.mjs";
import { DEFAULT_TIER_LADDER, familyOfProviderModel, ROLE_PROVIDER_CHAINS, REVIEW_FAMILY_IDS, canonicalFamily, crossLineProviderOf, familyLabel, familyLines, modelLineOf, routesOfFamily } from "./provider-registry.mjs";

// Writer roles require a linked checkout. Planner also produces reviewable work.
export const WRITER_ROLES = Object.freeze(new Set(["implement", "work-order", "art-painter"]));
export const REVIEWABLE_ROLES = new Set([...WRITER_ROLES, "planner"]);

/** The Review chain: route families in hop order (registry ROLE_PROVIDER_CHAINS.review). */
export const REVIEW_CHAIN = ROLE_PROVIDER_CHAINS.review;

/** The review family a route family runs ("antigravity-cli" -> "gemini", "agy-claude" -> "claude"); "" when none claims it. */
export function familyOfRoute(route) {
  const r = String(route ?? "").trim().toLowerCase();
  return (r && REVIEW_FAMILY_IDS.find((f) => routesOfFamily(f).includes(r))) || "";
}

// A quota route can have more than one Review lineage. The scalar
// familyOfRoute is only the compatibility view for single-family callers.
export function reviewFamiliesOfRoute(pool, ladder = DEFAULT_TIER_LADDER, tier, role = "review", routingModes) {
  const rungs = ladder?.[pool] ?? {};
  const tiers = tier ? [tier] : Object.keys(rungs);
  return [...new Set(tiers.flatMap(t => roleRungs(pool, t, role, rungs[t], routingModes ? { routingModes } : undefined)
    .map(c => familyOfProviderModel(pool, c.model))).filter(Boolean))];
}

// idea-3379/3369 (@bug): judged for the spawn's own role, ladder and routing modes. A route with no active rung for that role
// and tier (UX Review on grok-sub or opencode-go, a manual-only or removed rung) is not "an independent reviewer that is up",
// so it never blocks the binding same-family review. Defaults (role review, registry chain and ladder) keep the old answer.
export function crossCapFamilies(family, tier, { role = "review", chain, ladder = DEFAULT_TIER_LADDER, routingModes } = {}) {
  const pools = Array.isArray(chain) && chain.length ? chain : (ROLE_PROVIDER_CHAINS[role] ?? REVIEW_CHAIN);
  return [...new Set(pools)].filter(pool => reviewFamiliesOfRoute(pool, ladder, tier, role, routingModes).some(f => f !== family));
}

/** Only active Review fits count. A provider may have rungs for other roles only. */
export function hasOwnRung(family) {
  return runnableReviewLines(family).length > 0;
}

/**
 * r2 (rn-919b2d98d937 M1): `family`'s review lines its own route holds a ladder rung for, review-line order: the only lines
 * an unpinned same-family Review can run on (spawn-route.mjs crossLineRoute picks from the route's rungs). A review line
 * with no rung (Gemini Flash: retired; Qwen Local) still counts as free for crossLineVerdict, so a writer scope whose only
 * free line is such a line gets no cross line and no self-review (a self-review needs no review line free): it waits.
 */
export function runnableReviewLines(family) {
  const fam = canonicalFamily(family);
  const route = crossLineProviderOf(fam);
  if (!fam || !route) return [];
  const have = new Set();
  for (const [tier, rung] of Object.entries(DEFAULT_TIER_LADDER[route] ?? {})) {
    for (const { model } of roleRungs(route, tier, "review", rung)) have.add(modelLineOf(fam, model));
  }
  return familyLines(fam).reviewLines.filter((l) => have.has(l));
}

/** `family`'s review lines with no rung on its own route (review lines minus runnableReviewLines). */
export function unrunnableReviewLines(family) {
  const run = runnableReviewLines(family);
  return familyLines(canonicalFamily(family)).reviewLines.filter((l) => !run.includes(l));
}

/** Whether `family` can review its own work once every other chain family is capped: it has review lines and a provider
 * (without an own rung only through a model pin, see hasOwnRung). */
export function selfReviewCapable(family) {
  const fam = canonicalFamily(family);
  return Boolean(fam && familyLines(fam).reviewLines.length && crossLineProviderOf(fam));
}

/**
 * The raw writer tokens of a writer value, unfiltered (rule 3/4): undefined or [] = none; null = one empty token; a string
 * = its trimmed "+"/","/whitespace pieces, where "" or whitespace alone is one empty token and an empty piece ("claude+")
 * stays an empty token. r4 (rn-ffa6be89bd26 H1, split-and-validate): an array's entries are split exactly like a string
 * (["claude-sonnet-5-5+gemini"] = "claude-sonnet-5-5+gemini" = claude-sonnet-5-5, gemini); a null / undefined / blank entry
 * is one empty token. Every piece is then judged on its own (a piece naming no family refuses the whole writer), so a
 * separator never reaches a family resolver inside one token. Never drops a token.
 * @param {unknown} writers
 * @returns {unknown[]}
 */
export function writerTokensOf(writers) {
  if (writers === undefined) return [];
  if (Array.isArray(writers)) return writers.flatMap((w) => splitWriterText(w == null ? "" : w));
  if (writers === null) return [null];
  return splitWriterText(writers);
}
/** One writer text's "+"/","/whitespace pieces ("" or whitespace alone = one empty token). */
function splitWriterText(v) {
  const s = String(v).trim();
  return s ? s.split(/\s*[+,\s]\s*/) : [""];
}

/**
 * Pair cross-review eligibility (idea-3583): allowed when `writers` has 2+ distinct known families,
 * none unresolved, and stakes is not tierA-security. Fails closed (returns null) otherwise.
 * @param {string | string[] | null | undefined} writers
 * @param {{stakes?: string, writersUnresolved?: boolean}} [opts]
 * @returns {string[] | null}
 */
export function pairReviewWriters(writers, { stakes = "", writersUnresolved = false } = {}) {
  if (writersUnresolved) return null;
  if (String(stakes ?? "").trim().toLowerCase() === "tiera-security") return null;
  const raw = writerTokensOf(writers);
  if (raw.length < 2) return null;
  const list = [];
  for (const w of raw) {
    const tok = String(w ?? "").trim();
    const fam = canonicalFamily(tok);
    if (!fam) return null;
    if (!list.includes(fam)) list.push(fam);
  }
  return list.length >= 2 ? list : null;
}

/**
 * The reviewer pick for a writer scope.
 * @param {string | string[] | null | undefined} writers writer families (ids or aliases; a string may list several, "a+b");
 *   read by writerTokensOf: only undefined or [] is "no writer", an explicit null / "" / whitespace fails closed
 * @param {{chain?: readonly string[], ladder?: object, role?: string, routeOf?: (route: string) => string, stakes?: string, allowPair?: boolean}} [opts] chain = the route families to walk (default
 *   the registry Review chain; spawn-route passes the stored role's own list), routeOf = how a chain entry is read as a route
 *   family (spawn-route: routeProviderFamily, for stored spellings). capFamilies always come from the registry chain.
 *   When `allowPair` is true and `stakes` is not tierA-security with 2+ known writer families, `pair` lists the writer
 *   families that may cross-review the full range as a pair (independent families stay first in `order`).
 * @returns {{ok: boolean, reason: "" | "writer-family-unknown" | "no-other-family", writers: string[], unknown: string[],
 *   order: string[], reviewers: string[], self: {family: string, provider: string, capFamilies: string[]}[],
 *   pair?: {family: string, provider: string, capFamilies: string[]}[]}}
 *   ok = false: the review waits (order and self empty). order = route families to walk; reviewers = their review families;
 *   self = writer families that may self-review once every capFamilies route is capped (crossLineVerdict judges the line).
 */
export function reviewRuleFor(writers, { chain = REVIEW_CHAIN, ladder = DEFAULT_TIER_LADDER, role = "review", routeOf = (r) => r, stakes, allowPair = false } = {}) {
  const raw = writerTokensOf(writers);
  const list = [];
  const unknown = [];
  for (const w of raw) {
    const tok = String(w ?? "").trim();
    const fam = canonicalFamily(tok);
    if (!fam) unknown.push(tok);
    else if (!list.includes(fam)) list.push(fam);
  }
  if (unknown.length) return { ok: false, reason: "writer-family-unknown", writers: list, unknown, order: [], reviewers: [], self: [] };
  const own = new Set(list.flatMap(routesOfFamily));
  const order = [];
  const reviewers = [];
  for (const entry of Array.isArray(chain) ? chain : []) {
    const pool = routeOf(entry);
    // A trial-only entry is visible in the chain but cannot be an independent
    // alternative for a writer or change a no-other-family wait to ineligible.
    if (list.length && REVIEW_CHAIN.includes(pool) && !DEFAULT_TIER_LADDER[pool] && !ladder[pool]) continue;
    const families = reviewFamiliesOfRoute(pool, ladder, undefined, role);
    const available = families.filter(f => !list.includes(f));
    if (!available.length && (families.length || own.has(pool))) continue;
    order.push(entry);
    for (const family of available) if (!reviewers.includes(family)) reviewers.push(family);
  }
  const self = list.filter(selfReviewCapable).map((family) => ({ family, provider: crossLineProviderOf(family), capFamilies: crossCapFamilies(family) }));
  if (allowPair && pairReviewWriters(list, { stakes })) {
    const pair = self.filter((s) => s.family);
    return { ok: order.length > 0 || pair.length > 0, reason: order.length || pair.length ? "" : "no-other-family", writers: list, unknown: [], order, reviewers, self, pair };
  }
  return { ok: order.length > 0, reason: order.length ? "" : "no-other-family", writers: list, unknown: [], order, reviewers, self };
}

// ------------------------------------------------------------------------------------------------ rendered rule text
// Baked notes describe the rule without pulling in the current chain, caps or model status.
const REVIEW_ORDER_TEXT =
  "Review goes to the first enabled family in the review chain that isn't the writer's lineage (live order: `vs profiles`).";

/** "A", "A and B", "A, B and C". */
export function andList(items) {
  const a = [...items];
  return a.length <= 1 ? a.join("") : `${a.slice(0, -1).join(", ")} and ${a[a.length - 1]}`;
}

/** The shared review rule for lead and writer profiles. */
export function renderReviewRule() {
  return [
    "Spawn Review by role name.",
    REVIEW_ORDER_TEXT,
    "Sol, Neon, Opus and Grok Build 4.7 can review automatically at Tier A. Astra and Fable require an authorized model pin for Review.",
    "The server skips capped routes. Tier A requires full base..tip review by a family that wrote no commit in that range. At lower stakes, once all other families are capped or disabled, review runs on the writer's own family only if one of its model lines is eligible.",
    "It uses a review line no writer used that has a ladder rung (mode=cross). Once no review line is free (every one wrote, or the writer lines are unknown), the same line may give a binding self-review (logged mode=self, queues a cross-family spot-check after merge). Tier A never lands on the family's weakest line.",
    "With no eligible line the review waits for a reset. A free review line without a ladder rung requires a model pin. A family with review lines but no own ladder rung can review its own work only through an eligible model pin. A family with no review lines always waits for cross-family capacity.",
    "A provider/model pin into the writer's family is refused while another eligible family is up, and a writer the server cannot resolve to a known family never gets a same-family review.",
  ].join(" ");
}

/** G1 (PLAN_REVIEW_GUARDS_1218): writer checklist pasted into every Implement body; the security line goes in Review bodies. */
export const WRITER_BLOCK = [
  "Before coding a bug fix, reproduce it with a failing test (or name the manual repro if non-automatable).",
  "For new behavior, test both the intended path and the likeliest null, boundary, or error/catch failure path.",
  "When changing a default, limit, duration, command, or contract, search the old value and name; update invalidated tests, comments, and docs.",
  "If touching UI: run ui:clicks / ui-overlap where supported; check 1920x1080 and 320px widths, safe-area insets, and cold ?focus load.",
  "If mutating state: check double-submit, remount, failed-save rollback, and TOCTOU.",
  "Run affected suites green, check git diff --stat matches scope, and record the failing->passing test command in done.",
].join("\n");
export const SECURITY_REVIEW_LINE = "On Tier A work that touches auth, credentials, secrets, crypto, relay, remote-proxy, file paths, HTTP endpoints, provider routing (provider registry, route overrides, review eligibility, stakes ladder, failover) or external release, signing, packaging or publish: check fail-closed routes, no default-allow branch, path/symlink traversal, and HTTP origin/topic binding.";

export const FINDING_CATEGORIES = Object.freeze(["validation", "docs-scope", "ui", "weak-test", "race-state", "security", "other"]);
export const VERDICT_LINE_NOTE =
  "Start with exactly one plain verdict line in this exact form: `PASS|FAIL H/M/L <tip>` or `PASS|FAIL H/M/L <base>..<tip>`, where H/M/L are your numeric high/medium/low finding counts (count critical as high) and the target is the full commit SHA you reviewed. Example: `PASS 0/1/2 9c961780f00dfeedbeefcafe0123456789abcdef`. Never omit the target and never replace the counts with words or key=value pairs (no `crit=0 major=0 minor=1`). For plan reviews (including untracked files), use `PASS 0/0/0 plan:<sha256>` or FAIL with the 64 lowercase hex digits from sha256sum on the reviewed file. Put findings on separate lines below. No markdown, suffix, or path in the verdict. " +
  "Verdict rule: PASS when you have no critical or high findings (H=0); list mediums and lows as follow-ups, they do not fail a review. FAIL only for any critical or high finding, or a medium you judge must block the merge. Never FAIL for lows only (e.g. `FAIL 0/0/2` is wrong: write `PASS 0/0/2`). " +
  "Start each high or medium finding with its number and one category, e.g. `H1 [validation]` or `M1 [race-state]`. Choose from " + FINDING_CATEGORIES.join(" | ") + ".";

export const GATE_JUSTIFICATION_NOTE = "Gate check: a change that adds a gate, refusal, allowlist, wait or date hold must name which hard gate it guards (secrets, push-guard / public push, deletes, money, Tier A security review independence), else the verdict is FAIL.";

/** What a reviewer of this family reviews. */
export function reviewerDutyText(family) {
  const name = familyLabel(canonicalFamily(family));
  return `${REVIEW_ORDER_TEXT} Review ${name}-written work only when the server assigns a same-family cross-line or self-review after all other eligible routes are capped or disabled. ${GATE_JUSTIFICATION_NOTE}`;
}

/** How review of a coordinator's planning docs identifies the writer. */
export function planningDocsReviewText(family) {
  const fam = canonicalFamily(family);
  return fam ? `Your planning docs are ${familyLabel(fam)}-written. Spawn Review by role name for those docs.` : "";
}

function cheapModelOrder(role) {
  return defaultRankedRungs(role, "cheap").map(({ model, row }) =>
    row?.label ? `${familyLabel(row.family)} ${row.label}` : model).join(", then ");
}

export const MECHANICAL_MODEL_ORDER = cheapModelOrder("implement");
export const PRE_CHECK_ROUTING_TEXT = `Cheap cross-family checker. The Pre-check model order is ${cheapModelOrder("pre-check")}. Use a checker from a different model family than the writer.`;
export const CHEAP_REASONING_TEXT = `Escalation only. Use when cheap-tier output (${MECHANICAL_MODEL_ORDER}) passes procedural checks but fails on reasoning, trade-off judgment or long-horizon synthesis. Also for architectural "which variant ships and why" calls, genuine plan → act → verify loops, and second opinions on an audit the lead doubts. Use after a cheap-tier pass. Route routine inventory, summaries, and high-frequency steps to the cheap tier. Never a merge gate.`;
