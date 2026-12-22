// Shared golden fixtures for the P5 role/tier routing tests (docs/PLAN_PROFILES_ROLE_ONLY.md, idea-77): the 12 profiles
// in ~/.vibesquad/profiles.json on 2026-11-17, every cap set, and the `today()` oracle (today's failover walk + the old
// stakes ladder, pinned as literal data from b634cc9a). Used by test/role-route.test.mjs (resolver) and test/spawn-route-hook.test.mjs (spawn hook e2e).
import { readFileSync } from "node:fs";

export const C = "claude";
export const A = "antigravity-cli";
export const O = "opencode";

// Golden table: the provider/model/effort/mode each profile spawns with today at normal stakes (profile fields; the
// stakes ladder does not apply at normal). 11 of them are also shipped in DEFAULT_PACK_PROFILES; "Implement - Gemini
// (trial)" exists only in the user file.
export const GOLDEN = [
  ["Lead - Claude", "lead", C, "claude-opus-5-5", "medium", "auto"],
  ["Lead - Gemini", "lead", A, "gemini-4-neon", "medium", "accept-edits"],
  ["Brainstorm - Claude", "brainstorm", C, "claude-opus-5-5", "medium", "auto"],
  ["Brainstorm - Gemini", "brainstorm", A, "gemini-4-neon", "medium", "accept-edits"],
  ["Implement - Sonnet", "worker", C, "claude-sonnet-5-5", "medium", "auto"],
  ["Work Order - DSP", "worker", O, "deepseek/deepseek-v4-pro", "high", "build"],
  ["Review - Gemini", "worker", A, "gemini-4-neon", "medium", "default"],
  ["Review - Sonnet", "worker", C, "claude-sonnet-5-5", "medium", "auto"],
  ["Pre-check - Flash", "worker", A, "gemini-4-hydrogen-low", "low", "default"],
  ["Art Director - Gemini", "worker", A, "gemini-4-neon", "medium", "accept-edits"],
  ["Art Painter - Opus", "worker", C, "claude-opus-5-5", "medium", "auto"],
  ["Implement - Gemini (trial)", "worker", A, "gemini-4-neon", "medium", "accept-edits"],
].map(([name, role, provider, model, effort, modeId]) => ({ name, role, provider, model, effort, modeId }));

// Today's stored profile list (the effective list resolveProfileWithFailover walks; hop profiles outside it come from
// the registered DEFAULT_PACK_PROFILES, as in the server).
export const USER_PROFILES = GOLDEN.map((g) => ({ name: g.name, role: g.role, provider: g.provider, model: g.model, modeId: g.modeId, thinkingOptionId: g.effort }));

export const row = (provider, model, effort, modeId) => ({ provider, model, effort, modeId });
// 12-22 owner ("new leads should be spawning 5.6 not 5.5 opus"): the shipped Lead - Claude (and a Lead name landing on
// Claude Opus 5.5) runs Opus 5.6; the saved GOLDEN / USER_PROFILES row stays Opus 5.5 (a stored profiles.json copy).
export const LEAD_OPUS = "claude-opus-5-6";
/** The route a GOLDEN row resolves to today: its profile fields, with the Lead - Claude Opus 5.5 -> 5.6 delta. */
export const goldenRow = (g) => row(g.provider, g.name === "Lead - Claude" && g.model === "claude-opus-5-5" ? LEAD_OPUS : g.model, g.effort, g.modeId);
export const pick = (r) => r && { provider: r.provider, model: r.model, effort: r.effort, modeId: r.modeId };

/** All 8 subsets of the three provider families. */
export const CAP_SETS = [[]];
for (const f of [C, A, O]) for (const s of [...CAP_SETS]) CAP_SETS.push([...s, f]);

// Today's routes pinned as literal data (Sonnet L3): generated once from the b634cc9a tree (resolveProfileWithFailover
// over USER_PROFILES + DEFAULT_STAKES_LADDER) for every old name + alias x every cap set x every stakes value, so a change
// in provider-failover.mjs / stakes-ladder.mjs cannot move the oracle together with the code under test.
export const TODAY_FIXTURE = JSON.parse(readFileSync(new URL("../fixtures/route-golden-today-b634cc9a.json", import.meta.url), "utf8"));

// Deliberate route changes since b634cc9a, applied as explicit literal deltas on top of the pinned rows (the fixture
// itself stays byte-for-byte). R2 removes direct DeepSeek as a failover destination.
// A2 (idea-986, PLAN_PER_ROLES_LADDER_1125 Amend 11-25 Per3): the claude mechanical rung is Claude Haiku (was Sonnet/low).
// Every pinned claude+mechanical row must still read Sonnet/low, so a fixture change cannot hide behind this delta.
const A2_CLAUDE_MECHANICAL_FROM = "claude-sonnet-5-5";
const A2_CLAUDE_MECHANICAL_MODEL = "claude-haiku-5-5";

/** Today's route for a profile name (b634cc9a, pinned + the deltas above): the failover walk, then the stakes ladder on the landed profile. */
export function today(name, caps, stakes) {
  const alias = { Lead: "Lead - Claude", Brainstorm: "Brainstorm - Gemini", Buddy: "Brainstorm - Gemini" };
  // idea-3109 r13 H2 (owner 12-21): Lead names never take the mechanical (cheap) rung; mechanical routes as normal stakes.
  if (stakes === "mechanical" && LEAD_GEMINI_HOP_NAMES.has(name)) return today(name, caps, "normal");
  // idea-3109: lead legacy route diagnostic follows Opus -> Sol -> Neon (codex ahead of antigravity-cli).
  if (((CLAUDE_LEAD_NAMES.has(name) && caps.includes(C)) || (LEAD_GEMINI_HOP_NAMES.has(name) && caps.includes(C) && caps.includes(A)))
      && !caps.includes("codex") && stakes !== "mechanical") {
    return { ...CODEX_LEAD };
  }
  const byCaps = TODAY_FIXTURE.index[alias[name] ?? name];
  if (!byCaps) throw new Error(`no pinned golden row for ${name}`);
  const capKey = [C, A, O].filter((f) => caps.includes(f)).join(",");
  const i = byCaps[capKey]?.[stakes === undefined ? "(none)" : stakes];
  if (i === undefined) throw new Error(`no pinned golden row for ${name} caps=[${caps}] stakes=${stakes}`);
  const [provider, pinnedModel, effort, modeId] = TODAY_FIXTURE.rows[i];
  // M1: retired direct models cannot run even on the first legacy hop.
  // Their first active fallback is Sonnet, also the all-capped diagnostic.
  if (provider === O) {
    if (!caps.includes(O)) return today(name, [...caps, O], stakes);
    return today("Implement - Sonnet", [], stakes);
  }
  let model = pinnedModel === "gemini-4-neon-low" ? "gemini-helium-medium" : pinnedModel;
  // idea-3050 (owner 12-20): Pre-check - Flash / Fast default rung switched from gemini-helium-medium to gemini-4-hydrogen-low.
  // idea-3109 (owner 12-21): Gemini Lead returned to gemini-4-neon.
  const isTierA = typeof stakes === "string" && stakes.startsWith("tierA-");
  if (provider === A && model === "gemini-helium-medium" && PRECHECK_GEMINI_HOP_NAMES.has(name)) {
    model = "gemini-4-hydrogen-low";
  }
  if (stakes === "mechanical" && provider === C) {
    if (pinnedModel !== A2_CLAUDE_MECHANICAL_FROM || effort !== "low") {
      throw new Error(`A2 delta: pinned claude mechanical row for ${name} caps=[${caps}] is ${pinnedModel}/${effort}, not Sonnet/low`);
    }
    model = A2_CLAUDE_MECHANICAL_MODEL;
  }
  // medium-all r2 H2 (owner 12-19): a legacy writer / coordinator name at tierA-* drops the old ladder's /high to medium;
  // legacy Review names keep high.
  const tierAWriterHigh = isTierA && effort === "high" && !LEGACY_REVIEW_NAMES.has(name);
  if (provider === C && model === "claude-opus-5-5" && LEAD_GEMINI_HOP_NAMES.has(name)) model = LEAD_OPUS;
  return { provider, model, effort: model === "gemini-helium-medium" ? "medium" : model === "gemini-4-hydrogen-low" ? "low" : tierAWriterHigh ? "medium" : effort, modeId };
}
const LEAD_GEMINI_HOP_NAMES = new Set(["Lead", "Lead - Claude", "Lead - Gemini", "Lead - Opus", "Builder - Gemini"]);
const PRECHECK_GEMINI_HOP_NAMES = new Set(["Pre-check - Flash", "Fast"]);
const LEGACY_REVIEW_NAMES = new Set(["Review - Gemini", "Review - Sonnet", "Reviewer - Gemini", "Reviewer", "UX Reviewer - Opus"]);

// A2 (idea-986): old names that pin DeepSeek (server/spawn-route.mjs LEGACY_DEEPSEEK_PIN_ROUTES; "Coder" reaches
// Work Order - DSP) run in the spawn hook as Implement while opencode is capped: tierA-* stakes kept (top rung, the
// Implement order starts with Astra), every other stakes value -> mechanical (cheap rung, Gemini Flash > Claude Haiku >
// opencode). All capped = the walk's first family. Literal rows, not computed from the ladder under test.
export const A2_REROUTED_NAMES = Object.freeze(["Work Order - DSP", "Mechanical - DSF", "Coder"]);
// R10 (PLAN_PER_ROLES_LADDER_1125): the Implement role walks agy-claude (Claude on the antigravity-cli runner, its own
// quota family) just before direct claude on the top rung.
export const AGY = "agy-claude";
// medium-all (owner 12-19): a tierA writer keeps the top model at medium effort. The agy-claude route id stays the
// registry row (claude-opus-5-5-high); the ACP launch picks the advertised -medium sibling (resolveModelRequest).
const A2_TOP = {
  codex: row("codex", "gpt-6.3-astra", "medium", "default"),
  [AGY]: row(A, "claude-opus-5-5-high", "medium", "accept-edits"),
  [C]: row(C, "claude-opus-5-5", "medium", "auto"),
  [A]: row(A, "gemini-4-neon", "medium", "accept-edits"),
};
// medium-all: a legacy coordinator name landing on Codex replays the Lead - Codex / Brainstorm - Codex pin
// (coordinator.effort medium), at every stakes value (idea-3109: Lead - Codex is gpt-6.2-sol, Brainstorm stays gpt-6.3-astra).
const CODEX_LEAD = row("codex", "gpt-6.2-sol", "medium", "default");
const CODEX_BRAINSTORM = row("codex", "gpt-6.3-astra", "medium", "default");
const A2_CHEAP = { [A]: row(A, "gemini-helium-medium", "medium", "accept-edits"), [C]: row(C, "claude-haiku-5-5", "low", "auto") };

/** True when the hook reroutes this old name (opencode capped). */
export const a2Rerouted = (name, caps) => A2_REROUTED_NAMES.includes(name) && caps.includes(O);

const CODEX_COORDINATOR_NAMES = new Set([
  "Lead", "Lead - Claude", "Lead - Gemini", "Lead - Opus", "Builder - Gemini",
  "Brainstorm", "Brainstorm - Claude", "Brainstorm - Gemini", "Brainstorm - Opus", "Buddy", "RiffBot",
]);

const CLAUDE_LEAD_NAMES = new Set(["Lead", "Lead - Claude", "Lead - Opus"]);

/** Today's legacy spawn route with the coordinator and A2 fallback deltas, for a spawn labelled role=worker (the hook e2e
 * rows): r3 H3 keeps a worker naming a Lead profile on the pre-5.6 model, so the Lead Opus 5.6 delta in today() is undone. */
export function todayHook(name, caps, stakes) {
  const r = todayHookRoute(name, caps, stakes);
  return r.provider === C && r.model === LEAD_OPUS ? { ...r, model: "claude-opus-5-5" } : r;
}
function todayHookRoute(name, caps, stakes) {
  if (stakes === "mechanical" && LEAD_GEMINI_HOP_NAMES.has(name)) return todayHookRoute(name, caps, "normal");
  const tierA = typeof stakes === "string" && stakes.startsWith("tierA-");
  const claudeLeadToCodex = CLAUDE_LEAD_NAMES.has(name) && caps.includes(C) && !caps.includes("codex") && stakes !== "mechanical";
  if ((claudeLeadToCodex || (CODEX_COORDINATOR_NAMES.has(name) && caps.includes(C) && caps.includes(A) && !caps.includes("codex")))
      && stakes !== "mechanical") {
    return { ...(LEAD_GEMINI_HOP_NAMES.has(name) ? CODEX_LEAD : CODEX_BRAINSTORM) };
  }
  if (!a2Rerouted(name, caps)) return today(name, caps, stakes);
  // idea-2951: a cheap Gemini writer keeps its rung with Claude capped (its mechanical Review steps up to a mid-tier
  // route). With Gemini capped the writer moves to DeepSeek Flash (spawn-route takes an independent reroute before the
  // self-review admission); with Claude capped too that writer is admitted instead of refused (NO_ELIGIBLE_REVIEWER).
  if (!tierA && caps.includes(A) && !caps.includes("opencode-go")) return row(O, "opencode-go/deepseek-v4.1-flash", "low", "build");
  const [rungs, order] = tierA ? [A2_TOP, [A, "codex", AGY, C]] : [A2_CHEAP, [A, C]];
  return { ...rungs[order.find((f) => !caps.includes(f)) ?? order[0]] };
}
