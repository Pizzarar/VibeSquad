// U4 (@mod PLAN_AGNOSTIC_FIX_1212): the family-cross review rule, ONE rule for every writer family, read from the registry.
// Browser-safe (imports provider-registry.mjs only): the review gate (spawn-route.mjs roleSpawnProfile, review-writer.mjs
// crossLineBlocker) and the injected rule text (server/profiles.mjs, src/profiles.ts, coordinator-profiles.mjs) both read it,
// so the text a lead is told and the route the server takes cannot drift apart.
//
// The rule (MODEL_FAMILIES = review families; ROLE_PROVIDER_CHAINS.review = the Review chain, route families in hop order):
//   1. Reviewers = the Review chain minus every route of every writer family, in chain order (the first uncapped one runs it).
//      No per-family case: Claude, Gemini, DeepSeek, GPT (codex), Qwen, Llama and custom families all take this path.
//   2. When every route left is capped (or disabled), a writer family with review lines may review its own work on its own
//      provider (crossLineProviderOf): a model line no writer used first (mode=cross), else the binding self-review
//      (mode=self), judged by review-writer.mjs crossLineVerdict. A family with no review lines (a custom provider) waits.
//   3. Fail closed: a writer token that names no known family (an unknown id, "", whitespace, null) makes the whole scope
//      unresolvable: no reviewer (the review waits, reason writer-family-unknown) and never a same-family grant. A scalar
//      "", "  " or null is such a token (r2, rn-919b2d98d937 H1), as is an empty piece of a list ("claude+").
//   4. No writer at all (omitted / undefined or []: nothing recorded, no label) = the whole chain and no self grant
//      (nobody is "the same family"). Nothing else means "absent".
import { DEFAULT_TIER_LADDER, TIER_PROVIDER_CHAINS, registryRow, automaticRung, ROLE_PROVIDER_CHAINS, REVIEW_FAMILY_IDS, canonicalFamily, crossLineProviderOf, familyLabel, familyLines, modelLineOf, modelRows, routesOfFamily } from "./provider-registry.mjs";

/** The Review chain: route families in hop order (registry ROLE_PROVIDER_CHAINS.review). */
export const REVIEW_CHAIN = ROLE_PROVIDER_CHAINS.review;

/** The review family a route family runs ("antigravity-cli" -> "gemini", "agy-claude" -> "claude"); "" when none claims it. */
export function familyOfRoute(route) {
  const r = String(route ?? "").trim().toLowerCase();
  return (r && REVIEW_FAMILY_IDS.find((f) => routesOfFamily(f).includes(r))) || "";
}

/** Route families that must all be capped (or disabled) before `family` may review its own work: the chain minus its routes. */
export function crossCapFamilies(family, tier) {
  const own = routesOfFamily(family);
  return REVIEW_CHAIN.filter((f) => !own.includes(f) && (!tier || automaticRung(f, tier, "review", DEFAULT_TIER_LADDER[f]?.[tier]?.model)));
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
    if (automaticRung(route, tier, "review", rung.model)) have.add(modelLineOf(fam, rung.model));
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
 * The reviewer pick for a writer scope.
 * @param {string | string[] | null | undefined} writers writer families (ids or aliases; a string may list several, "a+b");
 *   read by writerTokensOf: only undefined or [] is "no writer", an explicit null / "" / whitespace fails closed
 * @param {{chain?: readonly string[], routeOf?: (route: string) => string}} [opts] chain = the route families to walk (default
 *   the registry Review chain; spawn-route passes the stored role's own list), routeOf = how a chain entry is read as a route
 *   family (spawn-route: routeProviderFamily, for stored spellings). capFamilies always come from the registry chain.
 * @returns {{ok: boolean, reason: "" | "writer-family-unknown" | "no-other-family", writers: string[], unknown: string[],
 *   order: string[], reviewers: string[], self: {family: string, provider: string, capFamilies: string[]}[]}}
 *   ok = false: the review waits (order and self empty). order = route families to walk; reviewers = their review families;
 *   self = writer families that may self-review once every capFamilies route is capped (crossLineVerdict judges the line).
 */
export function reviewRuleFor(writers, { chain = REVIEW_CHAIN, routeOf = (r) => r } = {}) {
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
  const order = (Array.isArray(chain) ? chain : []).filter((r) => !own.has(routeOf(r)));
  const reviewers = [...new Set(order.map((r) => familyOfRoute(routeOf(r))).filter(Boolean))];
  const self = list.filter(selfReviewCapable).map((family) => ({ family, provider: crossLineProviderOf(family), capFamilies: crossCapFamilies(family) }));
  return { ok: order.length > 0, reason: order.length ? "" : "no-other-family", writers: list, unknown: [], order, reviewers, self };
}

// ------------------------------------------------------------------------------------------------ rendered rule text
// Every rule text below is derived from reviewRuleFor and the registry; nothing names a family by hand.

// Describe current writer families in the notes. Routing still recognizes families from historical writer records.
const activeModelFamilies = new Set(modelRows().filter((row) => row.status === "active").map((row) => row.family));
const ACTIVE_WRITER_FAMILIES = REVIEW_FAMILY_IDS.filter((family) => activeModelFamilies.has(family));

const label = (f) => familyLabel(f);
const cap = (s) => String(s).charAt(0).toUpperCase() + String(s).slice(1);
/** "A", "A and B", "A, B and C". */
export function andList(items) {
  const a = [...items];
  return a.length <= 1 ? a.join("") : `${a.slice(0, -1).join(", ")} and ${a[a.length - 1]}`;
}
const thenList = (fams) => fams.map(label).join(", then ");

/** Writer families grouped by identical reviewer order, registry order: [{ writers, reviewers }]. */
export function reviewTable() {
  const groups = [];
  for (const f of ACTIVE_WRITER_FAMILIES) {
    const { reviewers } = reviewRuleFor([f]);
    const key = reviewers.join(">");
    const g = groups.find((x) => x.key === key);
    if (g) g.writers.push(f);
    else groups.push({ key, writers: [f], reviewers });
  }
  return groups.map(({ writers, reviewers }) => ({ writers, reviewers }));
}

const tableText = () =>
  reviewTable()
    .map(({ writers, reviewers }) => `${andList(writers.map(label))} work → ${reviewers.length ? thenList(reviewers) : "waits (no other family)"}`)
    .join("; ");

// r2 (rn-919b2d98d937 M1): the same-family fallback is conditional on an eligible line (crossLineVerdict + the route's rungs).
const SELF_TAIL =
  "a review line no writer used that has a ladder rung (mode=cross), else, once no review line is free (every one wrote, or the writer lines are unknown), the same line as a binding self-review (logged mode=self, queues a cross-family spot-check after merge; Tier A never lands on the family's weakest line)";

/** "Gemini work whose only free review line is Flash; Qwen work whose only free review line is Local" (families with a rung). */
const strandedText = () =>
  ACTIVE_WRITER_FAMILIES.filter((f) => selfReviewCapable(f) && hasOwnRung(f) && unrunnableReviewLines(f).length)
    .map((f) => `${label(f)} work whose only free review line${unrunnableReviewLines(f).length > 1 ? "s are" : " is"} ${andList(unrunnableReviewLines(f).map(cap))}`)
    .join("; ");

/** The lead pack's Review rule (server/profiles.mjs and src/profiles.ts LEAD_NOTE_BODY). */
export function renderReviewRule() {
  const noSelf = ACTIVE_WRITER_FAMILIES.filter((f) => !selfReviewCapable(f));
  const pinOnly = ACTIVE_WRITER_FAMILIES.filter((f) => selfReviewCapable(f) && !hasOwnRung(f));
  return (
    `Review: spawn Review by role name; the server routes it to a different model family than the writer, along the Review chain (${thenList(REVIEW_CHAIN.map(familyOfRoute))}) minus every writer family: ${tableText()}. ` +
    `When every family left is capped, it runs on the writer's own family only if one of its model lines is eligible: ${SELF_TAIL}. ` +
    `With no eligible line the review waits for a reset${strandedText() ? ` (${strandedText()}: no rung runs it)` : ""}; ` +
    `${pinOnly.length ? `${andList(pinOnly.map(label))} work (no own ladder rung) runs on its own family only when the Review spawn pins one of its models, else it waits; ` : ""}` +
    `${noSelf.length ? `${andList(noSelf.map(label))} and ` : ""}a family with no model lines (a custom provider) always waits. ` +
    "A provider/model pin into the writer's family is refused while another family is up, and a writer the server cannot resolve to a known family never gets a same-family review."
  );
}

/** One writer family's Review line (worker profiles of that family: "Implement - Sonnet", "Work Order - DSP", ...). */
export function reviewLineFor(family) {
  const fam = canonicalFamily(family);
  const L = label(fam);
  const { reviewers } = reviewRuleFor([fam]);
  const head = `Review: ${L} work → Review on ${reviewers.length ? thenList(reviewers) : "no other family"}.`;
  if (!selfReviewCapable(fam)) return `${head} If ${reviewers.length > 1 ? "all are" : "it is"} capped, the review waits for a reset.`;
  const { reviewLines, weakest } = familyLines(fam);
  const others = reviewers.map(label);
  const when = others.length === 1 ? `${others[0]} is` : others.length === 2 ? `both are` : "all are";
  const own = hasOwnRung(fam);
  // r2 M1: unpinned, only lines with a rung run; a pin may name any review line.
  const lines = own ? runnableReviewLines(fam) : reviewLines;
  const stranded = own ? unrunnableReviewLines(fam) : [];
  const how = own
    ? `the server runs it on ${L} only if a ${L} line is eligible`
    : `the review waits for a reset unless the Review spawn pins a ${L} model (provider=${crossLineProviderOf(fam)}); then it runs on that line if it is eligible`;
  const tierA = lines.includes(weakest) ? `; Tier A never lands on ${cap(weakest)}` : "";
  return (
    `${head} When ${when} capped, ${how}: a ${L} line no writer used (${lines.map(cap).join(", ")}${tierA}), ` +
    "else, once no review line is free (every one wrote, or the writer lines are unknown), the same line as a binding self-review " +
    "(logged mode=self, queues a cross-family spot-check after merge). " +
    `No eligible line = the review waits for a reset${stranded.length ? ` (also when the only free line is ${andList(stranded.map(cap))}: no rung runs it)` : ""}.`
  );
}

/** What a reviewer of `family` reviews (the "Review - <model>" worker briefs). */
export function reviewerDutyText(family) {
  const fam = canonicalFamily(family);
  const L = label(fam);
  const first = [];
  const later = new Map(); // "after X and Y" -> writer families
  for (const w of ACTIVE_WRITER_FAMILIES) {
    const { reviewers } = reviewRuleFor([w]);
    const i = reviewers.indexOf(fam);
    if (i < 0) continue;
    if (i === 0) first.push(w);
    else {
      const key = andList(reviewers.slice(0, i).map(label));
      later.set(key, [...(later.get(key) ?? []), w]);
    }
  }
  const out = [];
  if (first.length) out.push(`First pick for ${andList(first.map(label))} work.`);
  const after = [...later].map(([who, ws]) => `${andList(ws.map(label))} work when ${who} ${who.includes(" and ") ? "are" : "is"} capped`);
  if (after.length) out.push(`Reviews ${after.join("; ")}.`);
  if (!out.length) out.push("Not on the Review chain: reviews no other family's work.");
  const capped = crossCapFamilies(fam).map(familyOfRoute).filter(Boolean).map(label);
  const all = capped.length === 1 ? "capped" : capped.length === 2 ? "both capped" : "all capped";
  out.push(`Never reviews ${L}-written work unless the server ran this Review as a ${L} cross-line or self-review (${andList(capped)} ${all}).`);
  return out.join(" ");
}

/** The coordinator note's planning-docs reviewer ("Your planning docs are Gemini-written, so Review with provider=claude ..."). */
export function planningDocsReviewText(family) {
  const fam = canonicalFamily(family);
  const route = reviewRuleFor([fam]).order[0];
  return route ? `Your planning docs are ${label(fam)}-written, so Review with provider=${route} reviews them.` : "";
}

function cheapModelOrder(role, chain) {
  return chain.flatMap(pool => {
    const model = DEFAULT_TIER_LADDER[pool]?.cheap?.model;
    if (!model || !automaticRung(pool, "cheap", role, model)) return [];
    const row = registryRow(model);
    return [row?.label ? `${familyLabel(row.family)} ${row.label}` : model];
  }).join(", then ");
}

export const MECHANICAL_MODEL_ORDER = cheapModelOrder("implement", TIER_PROVIDER_CHAINS.cheap);
export const PRE_CHECK_ROUTING_TEXT = `Cheap cross-family checker. The Pre-check model order is ${cheapModelOrder("pre-check", ROLE_PROVIDER_CHAINS["pre-check"])}. Use a checker from a different model family than the writer.`;
export const CHEAP_REASONING_TEXT = `Escalation only. Use when cheap-tier output (${MECHANICAL_MODEL_ORDER}) passes procedural checks but fails on reasoning, trade-off judgment or long-horizon synthesis. Also for architectural "which variant ships and why" calls, genuine plan → act → verify loops, and second opinions on an audit the lead doubts. Use after a cheap-tier pass. Route routine inventory, summaries, and high-frequency steps to the cheap tier. Never a merge gate.`;
