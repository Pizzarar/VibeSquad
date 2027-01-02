import { listPriceFor } from "../runner/adapters/list-prices.mjs";
import { STAKES_VALUES } from "./risk-classifier.mjs";

// Provider/family registry (B1, docs/PLAN_MODEL_AGNOSTIC_1211.md, PLAN_ANY_PROVIDER ruling "the provider list is data"):
// the ONE table of providers (id -> CLI, adapter, label, model rows, modes), model families (review family = model
// lineage, not the CLI: Claude on agy is `claude`, DeepSeek on opencode is `deepseek`, GPT on codex is `codex`) and the
// role/tier provider chains. Everything else reads it: providers-catalog.mjs (probe commands, labels, listed models,
// modes; it re-exports this module), review-writer.mjs (REVIEW_FAMILIES, reviewFamilyOf, routeFamiliesOf),
// provider-failover.mjs (ROLE/TIER chains, normalizeProviderFamily, cap kin), role-route.mjs, profiles.mjs, agent-duties.ts.
// Import only pure modules so provider-failover.mjs and review-writer.mjs can read this module without an import
// cycle through providers-catalog.mjs (which imports profiles.mjs -> provider-failover.mjs).
// Pool / family ids and the Go prefix (non-model constants). They live here, not in model-ids.mjs, because model-ids.mjs now
// READS the model rows below (R1, docs/PLAN_MODEL_REGISTRY_1212.md): there is no cycle, and
// model-ids.mjs re-exports these under the names every caller already uses.
export const ANTIGRAVITY_PROVIDER_ID = "antigravity-cli";
/** Routing family id for Claude on agy. Never "claude" (direct) and never "antigravity-cli" (Gemini). */
export const AGY_CLAUDE_FAMILY = "agy-claude";
export const AGY_CLAUDE_SUFFIXED_RE = /^claude-(?:opus|sonnet)-.+-(?:low|medium|high)$/i;
const AGY_SHARED_USAGE_KEY = "antigravity-cli/claude-gpt";
/** Route pool for Qwen on opencode: its own ladder slots and cap key. */
export const OPENCODE_QWEN_POOL = "opencode-qwen";
/** Route pool for Llama on opencode. */
export const OPENCODE_LLAMA_POOL = "opencode-llama";
export const OPENCODE_XAI_POOL = "opencode-xai";
const XAI_PREFIX = "xai/";
export const GROK_SUB_POOL = "grok-sub";
export const GROK_SUB_PREFIX = "grok-sub/";
const GROK_AUTH_FILE = ".grok/auth.json";
/** Route pool for the OpenCode Go subscription: models named `opencode-go/<model>`; its own cap key. */
export const OPENCODE_GO_POOL = "opencode-go";
/** The model-id prefix that routes a run to the Go pool. */
export const OPENCODE_GO_PREFIX = "opencode-go/";

/** @template T @param {T} o @returns {T} */
function deepFreeze(o) {
  if (o && typeof o === "object" && !(o instanceof RegExp) && !Object.isFrozen(o)) {
    for (const v of Object.values(o)) deepFreeze(v);
    Object.freeze(o);
  }
  return o;
}

// ------------------------------------------------------------------------------------------------ model rows (R1)
/**
 * THE MODEL REGISTRY SCHEMA (docs/PLAN_MODEL_REGISTRY_1212.md; Usage (@usa) and the router read it). One row per model id,
 * inside PROVIDERS[provider].models (rows are extended in place, not a second table). Read through modelRows() /
 * modelRowOf(id) / modelRowByKey(key); validateModelRegistry() is the shape check.
 *   workaround  optional { for: drift id or task, since: ISO timestamp }; expires for alerting after 48 hours.
 *   id         exact model id as spawned ("claude-opus-5-5", "opencode-go/deepseek-v4-pro"). Unique across providers.
 *   provider   (added by modelRows()) the runner provider id that runs it (a PROVIDERS key).
 *   family     review lineage (a MODEL_FAMILIES key): who trained it, not which CLI runs it.
 *   pool       the spawnFamily / poolOfRun cap key a run draws on: a provider id ("claude", "antigravity-cli", "opencode",
 *              "codex") or a ROUTE_POOLS id ("agy-claude", "opencode-go", "opencode-qwen", "opencode-llama").
 *   priceRef   a runner/adapters/pricing.mjs model id that priceFor() resolves, or "plan" for a flat-plan row (a subscription:
 *              no per-token price). Never a copied $ figure: pricing.mjs stays the only price source.
 *   bestRoles  [{ role, stakes, thinking }]: what the ladder does with it today. role = a role key or "*"; stakes = a ladder
 *              tier / stakes name (top, mid, cheap, mechanical, tierA-security, ...); thinking = effort or null.
 *              Rows with no entries run only on an explicit pick. A routeId selects an advertised effort variant of the catalog id.
 *   trialRoles  optional fits for a shadow trial, never automatic rungs or review capacity.
 *   retireDate ISO date (YYYY-MM-DD) the model is announced to go away, or null.
 *   status     "active" (the ladder may route to it), "trial" (spawns only on an explicit pick or a bake-off, never the
 *              ladder: bestRoles must be empty), "off" (never routed; retired or switched off), "watch" (a model we track but don't subscribe to: no spawns ever, no ladder slot; needs family + source, pool/priceRef optional).
 *   regionGated  optional account region gate. Blocks routing and explicit pins.
 *   training, zdr  optional booleans from the provider catalog when published. Known training or non-ZDR rows must be off, subject to the Grok Build Review decision below. Unverified xAI API rows are never active.
 *   privacyDecision  optional owner decision authorizing the Grok Build 4.7 Review row with its recorded privacy flags.
 *   goMonthlyCap  standard monthly dollar allowance for a paid subscription row.
 *   peakBands  UTC weekday numbers (Sunday = 0), half-open hour ranges and rate multipliers.
 *   roleScores  optional role -> { score (0..100), basis, n (priced runs), asOf }.
 *   measuredScores  optional role|stakes|tier -> measured evidence, paired with webScoreSource for the priors.
 *   implementNormalMid  one-release read alias for measuredScores["implement|normal|mid"].
 *   scoreSource  tracked research table row (repo-relative Markdown path + #L<number>).
 *   lateFor    fallback order for roles without a score.
 *   spillLast  use this model only after other qualified models when spilling.
 *   modalities  allowed input types when the model has a restricted route.
 *   contextWindow  optional positive integer: confirmed usable context window in tokens (adapter/probe verified; leave unset when unknown).
 *   source     one-line evidence / origin note.
 * Optional: preferredFor (roles or tiers where this wildcard fit takes precedence over other generalists),
 * key (the model-ids.mjs constant this row backs, e.g. "GEMINI_TOP_MODEL"), replacedBy (the replacement row id or key),
 * storedReplacement (replacement row id or key for saved profiles and ladders),
 * fallbackId (next exact model on the same provider), fallbackOnly (keep role fits without generating a default rung),
 * alsoIds (extra exact retired ids that migrate with it), label (a row with one is listed in the model picker).
 */
export const MODEL_ROW_FIELDS = Object.freeze(["id", "provider", "family", "pool", "priceRef", "bestRoles", "retireDate", "status", "source"]);
export const MODEL_STATUSES = Object.freeze(["active", "trial", "off", "watch"]);

const watchRows = (src, ...groups) => groups.flatMap(([family, ...ids]) => ids.map((id) => ({ id, family, status: "watch", pool: null, priceRef: null, retireDate: null, bestRoles: [], listed: true, source: src }))); // listed: already on the live list when seeded, so never a new-on-sub card
// MODEL_RESEARCH_1213B §2, standard plan USD. UTC day 0 is Sunday.
const weekdayPeak = [[1, 4], [6, 10]].map(([startUtcHour, endUtcHour]) =>
  ({ days: [1, 2, 3, 4, 5], startUtcHour, endUtcHour, multiplier: 2 }));
const GO_RESEARCH = "MODEL_RESEARCH_1213B: Go v1/models";
const goRow = (model, family, status, details) => ({
  id: OPENCODE_GO_PREFIX + model, family, status, pool: OPENCODE_GO_POOL, priceRef: "plan",
  retireDate: null, bestRoles: [], listed: true, source: GO_RESEARCH, ...details,
});
const xaiRow = (model, status, prior) => ({
  id: XAI_PREFIX + model, family: "grok", status, pool: OPENCODE_XAI_POOL, priceRef: XAI_PREFIX + model,
  // Here zdr: false means unverified. No zero-retention guarantee has been established.
  retireDate: null, bestRoles: [], listed: true, privacyUnverified: true, zdr: false,
  source: "OpenCode models, https://docs.grok.com/developers/models/" + model, ...prior,
});
// Trial fits describe the shadow Review chain only.
const grokSubRow = (model, status, details) => ({
  id: GROK_SUB_PREFIX + model, routeId: model, family: "grok", status, pool: GROK_SUB_POOL, priceRef: "plan",
  retireDate: null, bestRoles: [], listed: true, privacyUnverified: true, zdr: false,
  ...(status === "trial" && { trialRoles: roles(["review", "mid", "medium"], ["review", "normal", "medium"]) }),
  source: "Grok Build ACP session/new, Cursor login is_zdr=false (2026-12-17, rn-79d73287881c)", ...details,
});
const GO_PRIVATE = { training: false, zdr: true };
const GO_CONTRIBUTOR = { training: true, zdr: false };
const DRIFT_SEED = "drift-seed 12-12"; // live `agy models` / `opencode models` ids with no row, seeded as watch rows (pool/priceRef unknown, left unset)
const CODEX_COORDINATORS = ["lead", "brainstorm"];
const CODEX_ADDED_ROLES = [...CODEX_COORDINATORS, "planner", "work-order", "ux-review", "pre-check", "art-director", "art-painter"];
// MODEL_RESEARCH_1216. Keep web evidence as the context-free score, including
// for static chains. Direct and hosted variants have distinct evidence rows.
const geminiFlashLine = /flash|(?:-hydrogen|(?:^|\/)gemini-helium)(?:$|-|\[)/i;
const research = line => "docs/lanes/usage/MODEL_RESEARCH_1216.md#L" + line;
const measured1216 = (score, n) => ({ score, basis: "measured", n, asOf: "2026-12-16" });
function webPrior(scoreSource, asOf, scores) {
  const roleScores = Object.fromEntries(Object.entries(scores)
    .map(([role, score]) => [role, { score, basis: "web", n: 0, asOf }]));
  return { scoreSource, roleScores };
}
const xaiPrior = (line, asOf, scores) => webPrior("docs/lanes/usage/MODEL_RESEARCH_1218.md#L" + line, asOf, scores);
function prior(line, asOf, scores, anchor, measuredScores) {
  const web = webPrior(research(line), asOf, scores);
  if (!measuredScores) return web;
  const implementNormalMid = measuredScores["implement|normal|mid"];
  return {
    scoreSource: research(anchor), webScoreSource: web.scoreSource, roleScores: web.roleScores, measuredScores,
    ...(implementNormalMid && { implementNormalMid }),
  };
}
const opusScores = {
  lead: 78, brainstorm: 76, planner: 79, implement: 86, "work-order": 79,
  review: 73, "ux-review": 66, "pre-check": 69, "art-director": 62, "art-painter": 55,
};
const sonnetScores = {
  lead: 68, brainstorm: 66, planner: 71, implement: 85, "work-order": 75,
  review: 70, "ux-review": 63, "pre-check": 73, "art-director": 59, "art-painter": 55,
};
const agyOpusScores = { planner: opusScores.planner, review: opusScores.review, "ux-review": opusScores["ux-review"] };
const agySonnetScores = { planner: sonnetScores.planner, review: sonnetScores.review, "ux-review": sonnetScores["ux-review"] };
const roles = (...e) => e.map(([role, stakes, thinking = null]) => ({ role, stakes, thinking }));

/** A tools-off claim alone is insufficient. Each guest transport needs a recorded canary.
 * transport "images" checks the image transport's own canary (oneShotToolsOff.images) the same way, on top of the main one.
 * A proof that records `args` (and `modelCatalog`) is bound to them: any drift in the transport's argv or generated model
 * catalog voids the proof until it is re-probed. A transport that writes a model catalog must carry such a bound proof. */
export function hasValidToolsOffProof(entry, transport) {
  if (transport === "images") return hasValidToolsOffProof(entry) && isValidProof(entry.oneShotToolsOff.images, entry.oneShotGuest?.images, entry.oneShotGuest?.models);
  return isValidProof(entry?.oneShotToolsOff, entry?.oneShotGuest, entry?.oneShotGuest?.models);
}

const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const nonEmptyStrings = a => Array.isArray(a) && a.length > 0 && a.every(x => typeof x === "string" && x.trim());

function isValidProof(proof, spec, models) {
  if (!proof || typeof proof !== "object" || Array.isArray(proof)) return false;
  if (!["probedAt", "transcriptRef"].every(key => typeof proof[key] === "string" && proof[key].trim())) return false;
  if ("args" in proof || spec?.modelCatalog !== undefined) {
    if (!Array.isArray(proof.args) || !Array.isArray(spec?.args) || !sameJson(proof.args, spec.args)) return false;
    if (!sameJson(proof.modelCatalog ?? null, spec.modelCatalog ?? null)) return false;
    // idea-2923 M1/M4: a bound proof also names the model slugs and CLI versions it was probed on. The transport's model
    // list must equal the probed slugs (every other slug is refused), and guestSeats checks the CLI version before a run.
    if (!nonEmptyStrings(proof.models) || !sameJson(proof.models, models)) return false;
    if (!nonEmptyStrings(proof.cliVersions)) return false;
  }
  if (!("toolsAllowed" in proof)) return true; // Legacy canaries proved zero tools.
  const tools = proof.toolsAllowed;
  return Array.isArray(tools) && (tools.length === 0 || (tools.length === 1 && tools[0] === "search_web"));
}

/** idea-2923 M4: the `<cli> --version` lines a bound tools-off proof was probed on, or null (no version binding). */
export function guestCliVersions(entry) {
  const proof = entry?.oneShotToolsOff;
  return entry?.oneShotGuest?.kind === "cli" && hasValidToolsOffProof(entry) && Array.isArray(proof.cliVersions) ? [...proof.cliVersions] : null;
}

/** idea-2923 M1: true when the proof binds its model slugs and `model` is not one of them (the seat is out of the proof's scope). */
export function guestModelUnprobed(entry, model) {
  const probed = entry?.oneShotToolsOff?.models;
  return Array.isArray(probed) && !probed.includes(model);
}

/** Launch identity as separate fields: argument boundaries are kept (["agent","stdio"] != ["agent stdio"]). */
export function guestLaunch(entry) {
  const spec = entry?.oneShotGuest;
  return { executable: spec?.cli ?? entry?.cli, args: [...(spec?.args ?? [])] };
}

/** An ACP guest (kind "acp") is not tools-off: it runs read-only (ask mode, every permission denied) and its record is a
 * canary, not a tools-off proof. Read scope is unconfined; the owner accepted that for read-only roles (12-18). */
export function hasValidGuestCanary(entry) {
  const c = entry?.guestCanary;
  if (!c || typeof c !== "object" || !["probedAt", "transcriptRef", "summary", "mode", "executable"].every(k => typeof c[k] === "string" && c[k].trim())) return false;
  // Bound to the probed setup: a changed ask mode or launch command invalidates the canary until it is re-probed.
  const spec = entry?.oneShotGuest;
  if (spec?.kind !== "acp") return true;
  const l = guestLaunch(entry);
  return c.mode === spec.mode && c.executable === l.executable && Array.isArray(c.args) && c.args.length === l.args.length && c.args.every((a, i) => a === l.args[i]);
}

/** null means unproven. A provider may host models outside its canary's scope. */
export function getAllowedGuestTools(entry, model) {
  const spec = entry?.oneShotGuest;
  if (spec?.kind === "acp") {
    if (!hasValidGuestCanary(entry) || !(Array.isArray(spec.models) && spec.models.includes(model))) return null;
    return [...(entry.guestCanary.toolsAllowed ?? [])];
  }
  if (!hasValidToolsOffProof(entry) || !["cli", "http"].includes(spec?.kind)) return null;
  if (spec.models !== undefined && !(Array.isArray(spec.models) && spec.models.includes(model))) return null;
  return [...(entry.oneShotToolsOff.toolsAllowed ?? [])];
}

/** Fail closed: taskkill /T cannot find descendants once the grok guest leader exited, so teardown is unprovable on win32.
 * A version-bound CLI seat (codex, idea-2923 round 4 M3) is blocked on win32 too: its `--version` probe cannot guarantee
 * the probe's process tree is gone there, so it is never probed and the seat stays unavailable. The server runs on Linux.
 * Platform is injected, never read from a mutated global. */
export function guestPlatformBlocked(entry, platform = process.platform) {
  if (platform !== "win32") return false;
  const spec = entry?.oneShotGuest;
  if (spec?.kind === "acp" && spec.cli === "grok") return true;
  return spec?.kind === "cli" && Array.isArray(entry?.oneShotToolsOff?.cliVersions) && entry.oneShotToolsOff.cliVersions.length > 0;
}

/** Reasoning effort pinned on Conference/council guest seats (idea-2751). */
export const GUEST_EFFORT = "high";

// The codex guest catalog arg, relative to the guest cwd (a sibling of the guest home, idea-2923). Built at runtime so the
// client bundle (src imports this registry) never holds a literal "/home/" substring (test/remote-build.test.mjs). JSON.parse
// is deliberate: the remote build's minifier constant-folds a literal [...].join("/") and String.fromCharCode back into it.
// Bytes: model_catalog_json="../home/.codex/vs-guest-models.json" — bound to the probe proof; change => re-probe.
const CODEX_GUEST_CATALOG_ARG = `model_catalog_json="${JSON.parse('["..","home",".codex","vs-guest-models.json"]').join("/")}"`;

export const GUEST_PARSERS = Object.freeze({
  result: "claude-json", resultStream: "claude-stream-json", events: "codex-jsonl", chat: "ollama-chat", stream: "agy-stream-json", plain: "plain-text",
});

/** Image transport modes runGuestCli implements. "stdin-stream-json": the prompt and base64 images go on stdin as one JSON line. */
export const GUEST_IMAGE_MODES = Object.freeze(["stdin-stream-json"]);

/** idea-2700: the proven image transport of a guest seat ({ mode, args, parserKind }), or null. It needs the text transport's
 * proof, its own recorded canary (oneShotToolsOff.images) proving the same tools, and a mode runGuestCli implements. */
export function getGuestImageSpec(entry, model) {
  const tools = getAllowedGuestTools(entry, model);
  const spec = entry?.oneShotGuest?.images;
  if (tools === null || !hasValidToolsOffProof(entry, "images")) return null;
  if (!spec || typeof spec !== "object" || entry.oneShotGuest.kind !== "cli" || !GUEST_IMAGE_MODES.includes(spec.mode)) return null;
  if (!Array.isArray(spec.args) || !spec.args.every(arg => typeof arg === "string") || spec.args.includes("{prompt}")) return null;
  if (!Object.values(GUEST_PARSERS).includes(spec.parserKind)) return null;
  const imageTools = entry.oneShotToolsOff.images.toolsAllowed ?? [];
  if (imageTools.length !== tools.length || !imageTools.every((tool, i) => tool === tools[i])) return null;
  return { mode: spec.mode, args: [...spec.args], parserKind: spec.parserKind };
}

/**
 * B6: local model routes: an OpenAI-compatible server the opencode runner reaches through its own provider config
 * (opencode.json `provider.<id>`: npm package, options.baseURL, models). A model id "<id>/<model>" ("ollama/qwen3-coder:30b")
 * runs on it; the base URL is `baseUrlEnv` when set, else `defaultBaseUrl`. Local = no spend (pricing.mjs prices it 0).
 * Optional: nothing routes to it unless a ladder rung or a pin names such a model.
 */
export const LOCAL_MODEL_ROUTES = deepFreeze({
  ollama: {
    runner: "opencode",
    label: "Ollama (local)",
    npm: "@ai-sdk/openai-compatible",
    baseUrlEnv: "VS_OLLAMA_BASE_URL",
    defaultBaseUrl: "http://127.0.0.1:11434/v1",
    oneShotToolsOff: { probedAt: "2026-12-13", transcriptRef: "conf-u0-probe/transcript-ollama-live.txt" },
    oneShotGuest: { kind: "http", path: "/api/chat", parserKind: GUEST_PARSERS.chat },
  },
});
const LOCAL_ROUTE_RE = new RegExp(`^(?:${Object.keys(LOCAL_MODEL_ROUTES).join("|")})/`);

/**
 * Model families (review families): who trained the model. `match` claims a bare model id (a "vendor/model" id is matched
 * as written, so "deepseek/deepseek-v4-pro" is DeepSeek). `routes` = the route families (resolveRoute order entries / cap
 * keys) that run this family's models. `aliases` = other names read as this family (old records and labels).
 * Order matters only for the order of REVIEW_FAMILIES.
 */
export const MODEL_FAMILIES = deepFreeze({
  claude: {
    label: "Claude",
    expectAllRoles: true,
    guestBustHue: 28,
    workflow: {
      arms: [["opus", /opus/], ["sonnet", /sonnet/], ["haiku", /haiku/], ["fable", /fable/]],
      failoverHead: AGY_CLAUDE_FAMILY,
    },
    match: /^(?:claude(?:$|-)|(?:sonnet|opus|haiku|fable)(?:$|[-_.\d]))/,
    routes: ["claude", AGY_CLAUDE_FAMILY],
    // B3 cross-line (idea-1798/2217): model lines told apart; reviewLines = the lines a self-review needs all of (Fable never
    // rides a ladder rung); weakest = the review line tierA drops. At tierA a reviewer must be on a tierA review line or a
    // tierAArms line (rn-f91a6592780e M1): Fable kept its pre-B3 tierA grant (it is stronger than every rung).
    lines: ["opus", "sonnet", "haiku", "fable"],
    reviewLines: ["opus", "sonnet", "haiku"],
    weakest: "haiku",
    tierAArms: ["fable"],
    tierAOnlyReviewLines: ["opus", "fable"],
    // Compatibility strings for existing cross-review verdicts and telemetry.
    legacyCrossReview: true,
    tierAOnlyReviewReason: "opus-review-tierA-only",
    legacyCrossMetricCaps: ["gemini", "opencode"],
    explicitOnlyModel: /fable/i, // also exclude unregistered versions from ladder overrides
  },
  gemini: {
    label: "Gemini",
    expectAllRoles: true,
    guestBustHue: 205,
    workflow: {
      legacyReviewerFallback: true,
      arms: [["flash", geminiFlashLine], ["carbon", /carbon/]], overrides: { neon: "gemini" },
      usageProviderAlias: /antigravity|gemini/,
      usageDirectProvider: ANTIGRAVITY_PROVIDER_ID,
    },
    match: /^gemini(?:$|-)/,
    routes: ["antigravity-cli"],
    aliases: ["google"],
    quotaMatchers: ["gemini-quota"],
    // Carbon is an arm, not a ladder rung (like Fable); argon = the retired top line (records before N1).
    lines: ["neon", "flash", "carbon", "argon"],
    linePatterns: [["flash", geminiFlashLine]],
    reviewLines: ["neon", "flash"],
    weakest: "flash",
  },
  // The old review-family string `opencode` (records and writer labels before B1) reads as deepseek.
  deepseek: {
    label: "DeepSeek",
    guestBustHue: 262,
    workflow: {
      arms: [["dsf", /flash|\bdsf\b/]], defaultArm: "dsp", providerAlias: /deepseek|^dsp$/,
      usageProviderAlias: /deepseek|dsp/, usageFamily: "dsp", usageDirectProvider: "opencode",
    },
    match: /^deepseek/,
    routes: ["opencode"],
    aliases: ["opencode"],
    lines: ["pro", "flash"],
    reviewLines: ["pro", "flash"],
    weakest: "flash",
  },
  codex: {
    label: "GPT",
    expectAllRoles: true,
    guestBustHue: 125,
    match: /^(?:gpt|codex)(?:$|[-_.\d])/,
    routes: ["codex"],
    aliases: ["openai"],
    // A GPT id with no line token ("gpt-5.4") is the main line; pro / mini / nano are their own lines.
    lines: ["pro", "main", "mini", "nano"],
    defaultLine: "main",
    reviewLines: ["pro", "main", "mini"],
    weakest: "mini",
  },
  // B6: Qwen / Llama on opencode, hosted ("qwen/...", "meta-llama/...", any "<vendor>/" path before it) or local
  // ("ollama/qwen3-coder:30b"). Lines = the ladder rungs (mid = hosted, cheap = local); a local id is the `local` line
  // whatever its tag (linePatterns win over name tokens), and `local` is the weakest: a cheap row never reviews at tierA.
  // An id naming no line (an unlisted hosted id) has no line: no cross-line grant, it may only be a self-review or wait.
  // Their routes are their own opencode pools (ROUTE_POOLS), never `opencode` itself (that route is DeepSeek's): a Qwen
  // writer does not take DeepSeek off the Review chain, and disabling "qwen" does not disable DeepSeek.
  qwen: {
    label: "Qwen",
    guestBustHue: 70,
    match: /(?:^|\/)qwen/,
    routes: [OPENCODE_QWEN_POOL],
    lines: ["plus", "local"],
    linePatterns: [["local", LOCAL_ROUTE_RE]],
    reviewLines: ["plus", "local"],
    weakest: "local",
  },
  llama: {
    label: "Llama",
    guestBustHue: 320,
    match: /(?:^|\/)(?:meta-)?llama/,
    routes: [OPENCODE_LLAMA_POOL],
    lines: ["maverick", "local"],
    linePatterns: [["local", LOCAL_ROUTE_RE]],
    reviewLines: ["maverick", "local"],
    weakest: "local",
  },
  grok: {
    label: "Grok",
    match: /(?:^|\/)grok/,
    routes: [OPENCODE_XAI_POOL, GROK_SUB_POOL],
    lines: ["4.20", "4.3", "4.5", "4.6", "4.7"],
    weakest: "4.20",
    strongest: "4.7",
    reviewLines: [], // No same-family grants. Review requires an active row.
  },
  // Shared quota routes can serve several independent Review families.
  kimi: { label: "Kimi", match: /^kimi-/, routes: [OPENCODE_GO_POOL] },
  glm: { label: "GLM", match: /^glm-/, routes: [] },
  minimax: { label: "MiniMax", match: /^minimax-/, routes: [OPENCODE_GO_POOL] },
});

/**
 * Providers: id -> { cli (binary probed with --version), adapter (runner adapter), label, family (the family of a bare
 * provider id / an unknown model on a one-family provider), models (rows: id -> family; a row with a `label` is listed
 * in the catalog's model picker), modes ([id, label, description]), listModels (args of a cheap model-list command),
 * routeNames / routePrefixes (other spellings normalizeProviderFamily reads as this provider), capAliases (cap keys that
 * are the same cap as this provider, idea-705), featureValues (spawn defaults the provider always needs) }.
 * badge: source matcher and dedicated UI badge artwork. MODEL_FAMILIES.guestBustHue tints the fallback bust art.
 * spawnDefaults: frontend spawn settings that override the provider's shared defaults.
 * contextFiles: project files loaded by the CLI. contextFamily overrides the route for context display and lookup.
 * nativeFolders: the CLI resolves @folder mentions itself.
 * roleMode / roleModes: default and per-role runner modes (including unlisted ACP modes).
 * readOnlyWorker: worker-only adapter (roleModes keys = the only roles it takes; no coordinator seat, no VS MCP); its
 * workers deny file writes and git writes (runner/source-guard.mjs reviewToolRefusal, generated read-only git shim: runner/git-guard.mjs applyReadOnlyGitShim).
 * readOnlyModes: modes that must be confirmed before the first prompt and that deny every ACP permission request.
 * roleEffort / cheapEffort apply only to rungs without effort. turnCap limits concurrent turns
 * for this family; legacyTurnCap keeps old queue overrides readable.
 * id is attached from the registry key. oneShotToolsOff records proof for the exact oneShotGuest
 * transport. oneShotAuth describes the decision assistant's environment or login-file check.
 * preambleTokens is measured session overhead. leanTools enables the lean deny list.
 * needsToolOutputBudget opts providers out of successor prompt guidance when false.
 * quotaAlertWindows lists watched windows ("*" matches all).
 * process overrides orphan detection for CLI aliases and runtime wrappers. usageTable describes a CLI quota poll.
 * credentialStore describes vendor credential paths and integration IDs independently of model routing.
 * nativePermissionConfig opts into native permission modes and CLI effort validation.
 * acpThinkingConfig opts into staged effort defaults for providers with an ACP effort control.
 * textOnlySeat marks a runner whose adapter supports text-only (vs.tools=none) mock seats.
 * quotaMatchers names the upstream error classifiers that may cap this route.
 * capPool names a runner's dedicated quota pool, including before it reports a model.
 * implementExperiment declares arm configs and the raw cap aliases / prefixes shared by those arms.
 * legacyApprovalPolicies lists stored approval policies that the spawn hook replaces with the provider default.
 * setup describes the first-run checklist: the CLI binary, its aliases, the install URL, the login hint, the
 * credential files (under the home dir; credentialHome names an env dir that holds them instead), an
 * installation marker, and launchFallback: a package runner that can fetch the adapter when the CLI is not on PATH.
 * Order = probe order in the catalog.
 */
const providerEntries = {
  claude: {
    badge: { match: /claude|anthropic/i, spec: { key: "claude", name: "Claude Code", color: "#ff6e59", dim: "#7a2620", symbol: "✶" } },
    turnCap: 12,
    oneShotToolsOff: {
      probedAt: "2026-12-13", transcriptRef: "docs/PLAN_CONFERENCE_ASK2_1213.md#b0",
      images: { probedAt: "2026-12-19", transcriptRef: "docs/conf-2700-probe/claude-images.txt" },
    },
    oneShotGuest: {
      kind: "cli", parserKind: GUEST_PARSERS.result,
      args: ["-p", "--model", "{model}", "--tools", "", "--strict-mcp-config", "--no-session-persistence", "--output-format", "json", "--effort", GUEST_EFFORT],
      // idea-2700: used only when a round carries images. --output-format json is refused with stream-json input.
      images: {
        mode: "stdin-stream-json", parserKind: GUEST_PARSERS.resultStream,
        args: ["-p", "--model", "{model}", "--tools", "", "--strict-mcp-config", "--no-session-persistence",
          "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--effort", GUEST_EFFORT],
      },
      authCopyFiles: [[".claude", ".credentials.json"]], envKeys: ["ANTHROPIC_API_KEY"],
    },
    oneShotAuth: { envKey: "ANTHROPIC_API_KEY", loginFiles: [".claude/.credentials.json", ".claude.json"] },
    leanTools: true,
    needsToolOutputBudget: false,
    quotaAlertWindows: ["*"],
    roleMode: "auto",
    cli: "claude",
    adapter: "claude",
    nativePermissionConfig: true,
    textOnlySeat: true,
    quotaMatchers: ["claude-plan-limit"],
    implementExperiment: {
      arms: { sonnet: { profile: "Implement - Sonnet" } },
      capAliases: ["anthropic"],
    },
    commandHook: "drain",
    process: {
      wrapped: /(?:@anthropic-ai[\\/]claude-code|claude-code[\\/]cli\.(?:m?js|cjs))\b/i,
      requiredArgs: /--(?:input-format|output-format)\s+stream-json\b|--strict-mcp-config\b|\s-p(?:\s|$)/i,
    },
    compact: { focus: true },
    usageReview: { recordKey: "opus", overrideOption: "runOpus", args: ["-p", "--model"], modelKey: "CLAUDE_OPUS_MODEL" },
    coordinator: {
      ids: { lead: "agent_profile_mut29zs5_43hj7ob2leq", brainstorm: "agent_profile_mvtxojgu_d9xphn5qczt" },
      color: "orange", effort: "medium",
      laneVariant: { label: "Sonnet", stakes: "mid", idSuffix: "claude_sonnet" },
    },
    setup: {
      legacyKey: "claude",
      installUrl: "https://docs.anthropic.com/en/docs/claude-code/overview",
      loginHint: "Run 'claude' once to log in",
      credentials: [".claude/.credentials.json", ".claude.json"],
    },
    contextFiles: ["CLAUDE.md", ".claude/CLAUDE.md"],
    nativeFolders: true,
    label: "Claude",
    family: "claude",
    routeNames: ["anthropic", "sonnet", "opus", "haiku"],
    routePrefixes: ["claude-"],
    models: [
      { id: "claude-opus-5-5", spillLast: true, key: "CLAUDE_OPUS_MODEL", label: "Opus 5.5", family: "claude", pool: "claude", priceRef: "plan", status: "active", retireDate: null,
        ...prior(82, "2026-09-22", opusScores),
        bestRoles: roles(["*", "top", "high"], ["*", "tierA-security", "high"], ["*", "tierA-invariant", "high"]), source: "stakes-ladder top rung (claude adapter bills its own cost)" },
      // idea-3138 (owner 12-21): Opus 5.6. First rung for the spatial roles (SPATIAL_ROLE_MODEL_KEYS: spawn-route pins it on the
      // claude route); beside Opus 5.5 on the top/tierA rungs as a trial line (a rung alternative: 5.5 stays the first/default rung,
      // the Lead chain Opus->Sol->Neon is untouched). CLI id verified 12-21: `claude --model claude-opus-5-6 -p` answers (unknown window warning only).
      // 12-22 owner: preferredFor lead = the Lead / Overlord default Opus (Opus 5.5 while 5.6 is off / manual-only / unadvertised).
      { id: "claude-opus-5-6", key: "CLAUDE_OPUS_56_MODEL", label: "Opus 5.6", family: "claude", pool: "claude", priceRef: "plan", status: "active", retireDate: null, preferredFor: ["lead"], capScope: "model",
        ...webPrior("docs/lanes/model-agnostic-ops/ROLE_FIT_MAP.md#L31", "2026-12-21", { implement: opusScores.implement, lead: opusScores.lead, "ux-review": opusScores["ux-review"], "art-director": opusScores["art-director"], "art-painter": opusScores["art-painter"] }), // 5.5 priors carried over until 5.6 has runs
        bestRoles: roles(["*", "top", "high"], ["*", "tierA-security", "high"], ["*", "tierA-invariant", "high"]), source: "idea-3138 owner: spatial-role first rung + tierA Implement/Lead trial line beside opus-5-5" },
      { id: "claude-sonnet-5-5", key: "CLAUDE_SONNET_MODEL", label: "Sonnet 5.5", family: "claude", pool: "claude", priceRef: "plan", status: "active", retireDate: null, contextWindow: 1_000_000,
        ...prior(83, "2026-09-28", sonnetScores, 22, { "implement|normal|mid": measured1216(82, 277) }),
        bestRoles: roles(["*", "mid", "medium"]), source: "stakes-ladder mid rung" },
      { id: "claude-haiku-5-5", key: "CLAUDE_HAIKU_MODEL", label: "Haiku 5.5", family: "claude", pool: "claude", priceRef: "plan", status: "active", retireDate: null, contextWindow: 1_000_000,
        ...prior(84, "2026-10-07", {
          lead: 53, brainstorm: 52, planner: 53, implement: 54, "work-order": 53,
          review: 51, "ux-review": 51, "pre-check": 65, "art-director": 51, "art-painter": 51,
        }),
        bestRoles: roles(["*", "cheap", "low"], ["*", "mechanical", "low"]), source: "stakes-ladder cheap/mechanical rung (A2 idea-986)" },
      { id: "claude-fable-5-1", family: "claude", pool: "claude", priceRef: "claude-fable-5-1", status: "off", retireDate: null, storedReplacement: "claude-fable-5-2", bestRoles: [], source: "MODEL_RESEARCH_1213: superseded by Fable 5.2" },
      { id: "claude-fable-5-2", label: "Fable 5.2", family: "claude", pool: "claude", priceRef: "claude-fable-5-2", status: "trial", retireDate: null, bestRoles: [], source: "astra-a0 12-12: role-fit trial (PLAN_ASTRA_TRIAL_1212 A5); explicit pick only, no ladder slot" },
    ],
    modes: [
      ["default", "Default", "Ask before edits and commands"],
      ["acceptEdits", "Accept edits", "Edits allowed without asking"],
      ["plan", "Plan", "Read-only planning"],
      ["auto", "Auto", "Classifier-approved actions"],
      ["bypassPermissions", "Bypass permissions", "No prompts"],
    ],
  },
  codex: {
    badge: { match: /codex|openai/i, spec: { key: "codex", name: "Codex", color: "#e2e8f0", dim: "#475569", symbol: "●" } },
    // idea-2923: the 12-13 canary missed hidden code-mode calls (codex exec --json does not print them). The proof below is
    // bound to the exact argv and generated model catalog it was probed with (docs/conf-2700-probe/codex-tools-off.txt):
    // the session log and the captured Responses request carried no tool definitions. Change either one => re-probe.
    oneShotToolsOff: {
      probedAt: "2026-12-19", transcriptRef: "docs/conf-2700-probe/codex-tools-off.txt", toolsAllowed: [],
      // Only these slugs were request-captured, on this CLI version (`codex --version`). Another slug or version => re-probe.
      // The version is read from the resolved realpath and re-checked by file identity right before spawn; the remaining
      // check-to-exec race is an accepted residual (a swapper already runs as the owner; see the transcript's RESIDUAL RISKS).
      models: ["gpt-6.2-sol", "gpt-6.3-astra"], cliVersions: ["codex-cli 0.177.3"],
      args: ["exec", "--ephemeral", "--sandbox", "read-only", "--skip-git-repo-check", "--json", "-m", "{model}",
        "--disable", "shell_tool", "--disable", "unified_exec", "--disable", "multi_agent", "--disable", "apps",
        "--disable", "browser_use", "--disable", "sleep_tool", "--disable", "command_sessions_world_state",
        "--disable", "code_mode_host", "--disable", "goals", "--disable", "image_generation", "--disable", "computer_use",
        "--disable", "plugins", "--disable", "view_image", "--disable", "default_mode_request_user_input",
        "-c", "mcp_servers={}", "-c", 'model_reasoning_effort="high"', "-c", 'web_search="disabled"',
        "-c", "agents.enabled=false", "-c", "features.multi_agent_v2.enabled=false",
        "-c", "tools.experimental_request_user_input={enabled=false}", "-c", "tools.update_plan={enabled=false}",
        "-c", CODEX_GUEST_CATALOG_ARG, "-"],
      modelCatalog: {
        path: [".codex", "vs-guest-models.json"],
        entry: {
          display_name: "Guest seat", supported_reasoning_levels: [{ effort: "high", description: "Guest seat effort" }],
          shell_type: "disabled", visibility: "list", supported_in_api: true, priority: 0, support_verbosity: false,
          truncation_policy: { mode: "tokens", limit: 10000 }, experimental_supported_tools: [],
          base_instructions: "You are a guest answering in a text-only discussion. You have no tools, files, shell, network or sub-agents. Answer from the conversation text alone, in plain text.",
        },
      },
    },
    oneShotGuest: {
      kind: "cli", cli: "codex", parserKind: GUEST_PARSERS.events, models: ["gpt-6.2-sol", "gpt-6.3-astra"],
      // The server model catalog makes GPT-6 models code-mode-only with multi-agent v2 tools, which no --disable removes.
      // modelCatalog: runGuestCli writes { models: [{ slug: <model>, ...entry }] } into the guest home, and
      // model_catalog_json (resolved from the guest cwd, a sibling of home) replaces the server catalog: no tool_mode,
      // multi_agent_version, apply_patch_tool_type or web_search_tool_type, no experimental tools, shell disabled.
      args: ["exec", "--ephemeral", "--sandbox", "read-only", "--skip-git-repo-check", "--json", "-m", "{model}",
        "--disable", "shell_tool", "--disable", "unified_exec", "--disable", "multi_agent", "--disable", "apps",
        "--disable", "browser_use", "--disable", "sleep_tool", "--disable", "command_sessions_world_state",
        "--disable", "code_mode_host", "--disable", "goals", "--disable", "image_generation", "--disable", "computer_use",
        "--disable", "plugins", "--disable", "view_image", "--disable", "default_mode_request_user_input",
        "-c", "mcp_servers={}", "-c", `model_reasoning_effort="${GUEST_EFFORT}"`, "-c", 'web_search="disabled"',
        "-c", "agents.enabled=false", "-c", "features.multi_agent_v2.enabled=false",
        "-c", "tools.experimental_request_user_input={enabled=false}", "-c", "tools.update_plan={enabled=false}",
        "-c", CODEX_GUEST_CATALOG_ARG, "-"],
      modelCatalog: {
        path: [".codex", "vs-guest-models.json"],
        entry: {
          display_name: "Guest seat", supported_reasoning_levels: [{ effort: GUEST_EFFORT, description: "Guest seat effort" }],
          shell_type: "disabled", visibility: "list", supported_in_api: true, priority: 0, support_verbosity: false,
          truncation_policy: { mode: "tokens", limit: 10000 }, experimental_supported_tools: [],
          base_instructions: "You are a guest answering in a text-only discussion. You have no tools, files, shell, network or sub-agents. Answer from the conversation text alone, in plain text.",
        },
      },
      authCopyFiles: [[".codex", "auth.json"]],
    },
    quotaMatchers: ["chatgpt-plan-limit"],
    commandHook: "config",
    acpResumeConfigEnv: "CODEX_CONFIG",
    catalog: { probe: "acp-package", models: "account-cache" },
    // retiredEffort: the shipped Lead/Brainstorm effort before medium-all (12-19); profiles-v2.mjs migrates a stored copy once.
    coordinator: { effort: "medium", retiredEffort: "high", upgradeNegotiatedModel: true },
    modelDrift: { cache: { path: "~/.codex/models_cache.json", source: "codex cache" } },
    setup: {
      installUrl: "https://github.com/agentclientprotocol/codex-acp",
      loginHint: "Run 'codex login'",
      // The CLI is not required: the runner launches the ACP adapter through a package runner when the bin
      // is not on PATH (runner/adapters/acp.mjs codexAcpLaunch), so first run counts this provider as
      // available when the runner is on PATH and the provider is logged in (idea-2469).
      launchFallback: { runner: "npx", package: "@agentclientprotocol/codex-acp" },
      // Codex keeps its login file in CODEX_HOME when that is set, else in ~/.codex: the env var replaces
      // that directory, so the file sits directly in it (not under a .codex subdir).
      credentialHome: { env: "CODEX_HOME", dir: ".codex", files: ["auth.json"] },
    },
    spawnDefaults: { approvalPolicy: "never", sandbox: "danger-full-access", shareMcp: true },
    contextFiles: ["AGENTS.md"],
    turnCap: 4,
    legacyTurnCap: "other",
    cli: "codex-acp", // B5 7a: probe the ACP adapter we launch (Zed codex-acp bin), not the bare `codex` CLI
    adapter: "acp",
    compact: { focus: false, runtime: true },
    acpThinkingConfig: true,
    process: {
      wrapped: /@(?:zed-industries|agentclientprotocol)[\\/]codex-acp\b|(?:^|[\s"'\\/])codex-acp(?:\.(?:m?js|cjs))?["']?(?:\s|$)/i,
    },
    label: "Codex",
    family: "codex",
    routeNames: ["openai"],
    models: [
      { id: "gpt-5.4", listed: false, family: "codex", pool: "codex", priceRef: "gpt-5.4", status: "active", retireDate: null, bestRoles: [], source: "legacy catalog id, manual only" },
      // Catalog rows: the ChatGPT-catalog GPT-6 ids (MODEL_CENSUS_1212 listed rows; server/codex-models.mjs CODEX_LISTED_FALLBACK reads these in order). priceRef: a priced id, else the ChatGPT plan.
      { id: "gpt-6.2-sol", family: "codex", pool: "codex", priceRef: "gpt-6.2-sol", status: "active", retireDate: null, contextWindow: 475_000, preferredFor: ["lead"], lateFor: [...CODEX_ADDED_ROLES, "cheap"],
        ...prior(86, "2026-12-14", {
          lead: 65, brainstorm: 63, planner: 66, implement: 70, "work-order": 66,
          review: 62, "ux-review": 55, "pre-check": 67, "art-director": 54, "art-painter": 51,
        }),
        bestRoles: roles(
        ["implement", "mid", "medium"], ["review", "normal", "medium"],
        ...["top", "tierA-security", "tierA-invariant"].map(stakes => ["review", stakes, "high"]),
        ...["top", "tierA-security", "tierA-invariant"].map(stakes => ["lead", stakes, "high"]),
        ...CODEX_ADDED_ROLES.map(role => [role, "mid", "medium"]),
        ["brainstorm", "top", "high"],
        ["pre-check", "cheap", "low"],
      ), source: "Routing conference 12-13 and ny-3828fe3dd0452e678f16: coordinator and worker fallback. Owner 12-18: Tier A Review. Owner idea-3109: Codex Lead rung." },
      { id: "gpt-6.3-astra", family: "codex", pool: "codex", priceRef: "gpt-6.3-astra", status: "active", retireDate: null, contextWindow: 258_400, lateFor: CODEX_COORDINATORS,
        ...prior(87, "2026-12-11", { brainstorm: 76, implement: 86 }),
        bestRoles: roles(
        ...["implement", "brainstorm"].flatMap(role =>
          ["top", "tierA-security", "tierA-invariant"].map(stakes => [role, stakes, "high"])),
      ), source: "ROLE_FIT_MAP and Astra A1/A5: Tier A Implement and Brainstorm. Owner 12-18: manual Review. Owner idea-3109: Sol is the Codex Lead rung." },
      { id: "gpt-6.2-astra", family: "codex", pool: "codex", priceRef: "gpt-6.2-astra", status: "off", retireDate: null, bestRoles: [], source: "MODEL_RESEARCH_1213: superseded by GPT-6.3 Astra" },
      { id: "gpt-6.1-terra", family: "codex", pool: "codex", priceRef: "gpt-6.1-terra", status: "trial", retireDate: null, bestRoles: [], source: "MODEL_RESEARCH_1213: OpenAI API pricing" },
      { id: "gpt-6.1-sol", family: "codex", pool: "codex", priceRef: "gpt-6.1-sol", status: "trial", retireDate: null, bestRoles: [], source: "MODEL_CENSUS_1212 listed" },
      { id: "gpt-6-astra", family: "codex", pool: "codex", priceRef: "plan", status: "trial", retireDate: null, bestRoles: [], source: "MODEL_CENSUS_1212 listed; no price found" },
      { id: "gpt-6-sol", family: "codex", pool: "codex", priceRef: "plan", status: "trial", retireDate: null, bestRoles: [], source: "MODEL_CENSUS_1212 listed; no price found" },
      { id: "gpt-6-luna", family: "codex", pool: "codex", priceRef: "gpt-6-luna", status: "off", retireDate: null, bestRoles: [], source: "MODEL_RESEARCH_1213B: low Terminal-Bench scores" },
      { id: "gpt-5.6-luna", family: "codex", pool: "codex", priceRef: "gpt-5.6-luna", status: "off", retireDate: "2026-12-23", replacedBy: "gpt-6.2-sol", bestRoles: [], source: "Owner Decision Desk ny-d4613eb09400016af5e0: swap to GPT-6.2 Sol. MODEL_RESEARCH_1213 used 2026-12-23 as a re-check date for Luna." },
    ],
    modes: [["default", "Default", ""]],
  },
  [ANTIGRAVITY_PROVIDER_ID]: {
    badge: { match: /antigravity|gemini|agy/i, spec: { key: "gemini", name: "Gemini", color: "#00f0ff", dim: "#005f73", symbol: "◆" } },
    // G1: search_web still runs despite the deny rules. Only these two models were probed.
    oneShotToolsOff: { probedAt: "2026-12-14", transcriptRef: "conf-agy-g1/g1-transcripts.md", toolsAllowed: ["search_web"] },
    oneShotGuest: {
      kind: "cli", parserKind: GUEST_PARSERS.stream, models: ["gemini-4-neon", "gemini-4-carbon"],
      args: ["--sandbox", "--disable-slash-commands", "--output-format", "stream-json", "--model", "{model}", "--effort", GUEST_EFFORT,
        "--settings", JSON.stringify({ permissions: { deny: [
          "read_file(*)", "read_file(/)", "write_file(*)", "write_file(/)", "edit_file(*)", "command(*)",
          "read_url(*)", "execute_url(*)", "mcp(*)", "search_web", "search_web(*)",
        ] } }), "-p", "{prompt}"],
      authCopyFiles: [[".gemini", "antigravity-cli", "antigravity-oauth-token"]], requireAuthFiles: true,
    },
    quotaMatchers: ["third-party", "gemini-quota"],
    implementExperiment: {
      arms: {
        neon: { profile: "Implement - Gemini (trial)" },
        // Flash follows the cheap rung and its fallbacks. Carbon pins its trial model and folds into Neon on legacy spawns.
        flash: { profile: null, tier: "cheap", optIn: true },
        carbon: { profile: null, modelKey: "GEMINI_CARBON_MODEL", legacyAs: "neon" },
      },
      capAliases: ["antigravity", "agy", "gemini"],
      capPrefixes: ["gemini-"],
    },
    commandHook: "add-dir",
    // G2 (idea-358): 35,339 tokens on Art33's first call and 35,089 on Art32's.
    preambleTokens: 35_000,
    compact: { focus: false, aliases: ["agy", "antigravity"] },
    coordinator: {
      ids: { lead: "agent_profile_mvvfgdj7_7n0kl0cefr6", brainstorm: "agent_profile_mvvfejr0_bsr00nolmzo" },
      effort: "medium", roleEfforts: { lead: "high" }, retiredRoleEfforts: { lead: "medium" }, featureValues: { shareMcp: "on" },
    },
    modelDrift: { thinkingSuffixes: true },
    setup: {
      legacyKey: "gemini",
      aliases: ["antigravity", "gemini"],
      installUrl: "https://github.com/google-gemini/gemini-cli",
      installationMarker: ".gemini/antigravity-cli",
      credentials: [".gemini/oauth_creds.json", ".gemini/google_accounts.json", ".gemini/credentials.json",
        ".gemini/antigravity-cli/jetski_state.pbtxt", ".gemini/antigravity-cli/installation_id"],
    },
    contextFamily: "gemini",
    contextFiles: ["AGENTS.md", "GEMINI.md"],
    turnCap: 3,
    legacyTurnCap: "antigravity",
    routeLabel: "Gemini",
    roleMode: "accept-edits",
    roleModes: { review: "default", "pre-check": "default" },
    cli: "agy",
    adapter: "acp",
    process: {
      aliases: ["antigravity-cli"],
      requiredArgs: /\bacp\b/i,
      wrapped: /(?:^|[\s"'\\/])(?:agy|antigravity-cli)(?:\.(?:m?js|cjs))?["']?\s+acp\b/i,
    },
    usageReview: { recordKey: "gemini", overrideOption: "runGemini", args: ["-p"], promptFile: true },
    // Legacy usage records group these model IDs separately on the provider and its old alias.
    usageWorkflow: { aliases: ["agy"], modelFamily: ["claude", /^claude-(?:opus|sonnet)-/i] },
    usageTable: {
      sharedPool: { id: AGY_SHARED_USAGE_KEY, models: /^(claude|gpt)/i },
      default: true,
      args: ["-p", "/usage"],
      stateDirectory: [".gemini", "antigravity-cli"],
      signInFiles: ["antigravity-oauth-token", "settings.json", "installation_id"],
      pools: { "Gemini Models": "antigravity-cli", "Claude and GPT models": AGY_SHARED_USAGE_KEY },
    },
    label: "Antigravity (Gemini)",
    family: "gemini",
    routeNames: ["antigravity", "agy", "gemini"],
    routePrefixes: ["gemini-"],
    listModels: ["models"],
    // A1: Antigravity must never wait on a permission prompt.
    featureValues: { approvalPolicy: "skip" },
    legacyApprovalPolicies: ["agy"],
    // agy-gpt-codex-family (Bug13 ok 12-11): agy also serves GPT ids (its claude-gpt pool) with no fixed row: a GPT id
    // on agy is codex by lineage (`lineages`), so a run on it resolves to codex like one on the codex provider.
    lineages: ["codex"],
    models: [
      { id: "gemini-4-neon", key: "GEMINI_TOP_MODEL", family: "gemini", pool: "antigravity-cli", priceRef: "gemini-4-neon", status: "active", retireDate: null, contextWindow: 1_048_576,
        ...prior(88, "2026-11-18", {
          lead: 79, brainstorm: 79, planner: 79, implement: 86, "work-order": 79,
          review: 73, "ux-review": 73, "pre-check": 69, "art-director": 67, "art-painter": 59,
        }, 21, { "implement|normal|mid": measured1216(87, 64) }),
        bestRoles: roles(["*", "top", "high"], ["*", "mid", null], ["*", "tierA-security", "high"], ["*", "tierA-invariant", "high"]), source: "N1 2026-11-21 top/mid Gemini" },
      { id: "gemini-4-carbon", key: "GEMINI_CARBON_MODEL", family: "gemini", pool: "antigravity-cli", priceRef: "gemini-4-carbon", status: "active", retireDate: null, contextWindow: 1_048_576,
        ...prior(89, "2026-11-10", { implement: 68 }, 23, { "implement|normal|mid": measured1216(69, 40) }),
        bestRoles: roles(["implement", "normal", null]), source: "X2 exp6 carbon arm; not a ladder rung (stakes=normal Implement pick only)" },
      { id: "gemini-helium", routeId: "gemini-helium-medium", fallbackId: "gemini-4-hydrogen-low", key: "GEMINI_CHEAP_MODEL", preferredFor: ["cheap"], family: "gemini", pool: "antigravity-cli", priceRef: "gemini-helium", status: "active", retireDate: null, contextWindow: 1_048_576,
        ...webPrior("docs/lanes/usage/MODEL_RESEARCH_1218B.md#L32", "2026-12-18", { "pre-check": 70, implement: 71, planner: 67, review: 63 }),
        bestRoles: roles(["*", "cheap", "medium"], ["*", "mechanical", "medium"]), source: "Owner idea-2824: activate Helium as the Flash successor" },
      { id: "gemini-4-hydrogen", routeId: "gemini-4-hydrogen-low", fallbackId: "gemini-4-neon-low", key: "GEMINI_PRECHECK_MODEL", preferredFor: ["pre-check"], family: "gemini", pool: "antigravity-cli", priceRef: "gemini-4-hydrogen", status: "active", retireDate: null, contextWindow: 1_048_576,
        ...prior(90, "2026-11-12", {
          lead: 66, brainstorm: 65, planner: 66, implement: 70, "work-order": 66,
          review: 62, "ux-review": 62, "pre-check": 67, "art-director": 59, "art-painter": 55,
        }),
        bestRoles: roles(["*", "cheap", "low"], ["*", "mechanical", "low"]), source: "Owner idea-3050 / LEAD_BAKEOFF_1219: default Gemini Pre-check rung (gemini-4-hydrogen-low); also first Helium fallback" },
      { id: "gemini-helium-high", listed: false, fallbackId: "gemini-4-hydrogen-medium", preferredFor: ["implement"], family: "gemini", pool: "antigravity-cli", priceRef: "gemini-helium", status: "active", retireDate: null, contextWindow: 1_048_576,
        ...webPrior("docs/lanes/usage/MODEL_RESEARCH_1222.md#L21", "2026-12-22", { implement: 71 }),
        bestRoles: roles(["implement", "mid", "high"]),
        source: "Owner 2026-12-22 ET: main builder for normal Implement on antigravity-cli (AA 2026-12-18: score 55 is for xhigh, not the high we run, vs Opus 5.5 max 55, $3.80 vs $11.99/task; see MODEL_RESEARCH_1222.md and LEAD_BAKEOFF_1219.md counter-evidence); falls back to gemini-4-hydrogen-medium" },
      { id: "gemini-4-hydrogen-medium", listed: false, preferredFor: ["implement"], family: "gemini", pool: "antigravity-cli", priceRef: "gemini-4-hydrogen", status: "active", retireDate: null, contextWindow: 1_048_576,
        ...webPrior("docs/lanes/model-agnostic-ops/ROLE_FIT_MAP.md#L30", "2026-12-20", { implement: 70 }),
        bestRoles: roles(["implement", "mid", "medium"]),
        source: "Owner idea-3069: Gemini mid Implement rung (fallback behind gemini-helium-high per owner 2026-12-22 ET; Lead moved back to gemini-4-neon per owner idea-3109)" },
      { id: "claude-opus-5-5-high", spillLast: true, key: "AGY_CLAUDE_TOP_MODEL", family: "claude", pool: AGY_CLAUDE_FAMILY, priceRef: "plan", status: "active", retireDate: null, contextWindow: 1_000_000,
        ...prior(91, "2026-09-22", agyOpusScores),
        bestRoles: roles(["review", "top", "high"], ["ux-review", "top", "high"], ["planner", "top", "high"]), source: "idea-3039 agy-claude top rung (Review, UX Review, Planner only)" },
      { id: "claude-sonnet-5-5-medium", key: "AGY_CLAUDE_MID_MODEL", family: "claude", pool: AGY_CLAUDE_FAMILY, priceRef: "plan", status: "active", retireDate: null, contextWindow: 1_000_000,
        ...prior(92, "2026-09-28", agySonnetScores),
        bestRoles: roles(["review", "mid", "medium"], ["ux-review", "mid", "medium"], ["planner", "mid", "medium"]), source: "idea-3039 agy-claude mid rung (Review, UX Review, Planner only)" },
      { id: "gemini-4-argon", family: "gemini", pool: "antigravity-cli", priceRef: "gemini-4-argon", status: "off", retireDate: "2026-12-15", replacedBy: "gemini-4-carbon", storedReplacement: "GEMINI_TOP_MODEL", bestRoles: [], source: "MODEL_RESEARCH_1213: Gemini API routes Argon to Carbon from 2026-12-15" },
      { id: "gemini-3.8-flash", family: "gemini", pool: "antigravity-cli", priceRef: "gemini-3.8-flash", status: "off", retireDate: null, replacedBy: "GEMINI_CHEAP_MODEL", alsoIds: ["gemini-3.8-flash-low", "gemini-3.8-flash-medium", "gemini-3.8-flash-high"], bestRoles: [], source: "agy dropped it (MODEL_CENSUS_1212); stored ids migrate to the cheap-tier model" },
      ...watchRows(DRIFT_SEED, ["gemini", "gemini-pro-orchestrator", "gemini-pro-orchestrator-neon", "gemini-pro-orchestrator-argon"]),
    ],
    modes: [
      ["default", "Default", ""],
      ["accept-edits", "Accept edits", ""],
    ],
  },
  opencode: {
    oneShotGuestReason: "unavailable: no isolated auth file (stores keys in opencode.db)",
    badge: { match: /opencode/i, spec: { key: "opencode", name: "OpenCode", color: "#b86bff", dim: "#4c1d95", symbol: "▲" } },
    commandHook: "shell",
    modelDrift: { lines: ["models"] },
    setup: {
      installUrl: "https://opencode.ai/docs/",
      loginHint: "Run 'opencode auth login'",
      credentials: [".local/share/opencode/auth.json"],
      dataCredentials: "opencode/auth.json",
    },
    contextFiles: ["AGENTS.md"],
    editPermissionConfig: "OPENCODE_CONFIG_CONTENT",
    turnCap: 4,
    legacyTurnCap: "other",
    vendorModelIds: true,
    roleMode: "build",
    roleModes: { "pre-check": "plan" },
    roleEffort: "high",
    cheapEffort: "default",
    cli: "opencode",
    adapter: "acp",
    process: { wrapped: /(?:^|[\s"'\\/])opencode(?:\.(?:m?js|cjs))?["']?\s+(?:acp|serve)\b/i },
    credentialStore: {
      directory: "opencode",
      deepseekBalance: { integrationId: "deepseek", envVar: "DEEPSEEK_API_KEY", url: "https://api.deepseek.com/user/balance" },
      goUsage: { integrationId: OPENCODE_GO_POOL, envVar: "OPENCODE_GO_API_KEY" },
    },
    subAccounts: [
      { id: "deepseek", prefix: "deepseek/", label: "DeepSeek API", billing: "api", credit: "deepseek", rowCap: true },
      { id: OPENCODE_GO_POOL, prefix: OPENCODE_GO_PREFIX, label: "OpenCode Go", billing: "plan", pool: OPENCODE_GO_POOL, limitProvider: OPENCODE_GO_POOL },
      { id: OPENCODE_XAI_POOL, prefix: XAI_PREFIX, label: "xAI API", billing: "api", pool: OPENCODE_XAI_POOL },
    ],
    label: "OpenCode",
    family: "deepseek",
    // B6: opencode now serves three families; a model id of no known lineage still reads as DeepSeek, as before B6.
    unknownModelFamily: "deepseek",
    capAliases: ["deepseek"],
    implementExperiment: { capOnlyArms: ["dsp"] },
    models: [
      // Direct DeepSeek API rows: OFF (owner: the direct API stays off).
      { id: "deepseek/deepseek-v4-pro", key: "DEEPSEEK_TOP_MODEL", family: "deepseek", pool: "opencode", priceRef: "deepseek-v4-pro", status: "off", retireDate: null, bestRoles: [], source: "Work Order - DSP / Senior Reasoning - DSP; direct API off (owner)" },
      { id: "deepseek/deepseek-flash", key: "DEEPSEEK_CHEAP_MODEL", family: "deepseek", pool: "opencode", priceRef: "deepseek-flash", status: "off", retireDate: null, bestRoles: [], source: "R7 2026-11-25 cheap rung; direct API off (owner)" },
      { id: "deepseek/deepseek-v4-flash", key: "DEEPSEEK_V4_FLASH_MODEL", family: "deepseek", pool: "opencode", priceRef: "deepseek-v4-flash", status: "off", retireDate: null, bestRoles: [], source: "direct API, no ladder slot; off (owner)" },
      // OpenCode Go subscription: DeepSeek Flash for cheap text; DeepSeek Pro is region-blocked.
      { id: "opencode-go/deepseek-v4-pro", regionGated: "china", goMonthlyCap: 15, peakBands: weekdayPeak, modalities: ["text"], family: "deepseek", pool: OPENCODE_GO_POOL, priceRef: "plan", status: "off", ...GO_PRIVATE, retireDate: null, bestRoles: [], source: "China-hosted; account region gate off (owner call)" },
      { id: "opencode-go/deepseek-v4.1-flash", goMonthlyCap: 100, peakBands: weekdayPeak, modalities: ["text"], family: "deepseek", pool: OPENCODE_GO_POOL, priceRef: "plan", status: "active", ...GO_PRIVATE, retireDate: null, contextWindow: 1_000_000,
        ...prior(93, "2026-12-14", { implement: 69, "work-order": 62, "pre-check": 71 }),
        bestRoles: roles(["pre-check", "cheap", "low"], ["implement", "cheap", "low"], ["work-order", "cheap", "low"]), source: "Routing conference 12-13: Go plan, cheap text only" },
      goRow("deepseek-v4.1-flash-fast", "deepseek", "watch", { goMonthlyCap: 20, peakBands: weekdayPeak, modalities: ["text"], ...GO_PRIVATE, source: "MODEL_RESEARCH_1215: Go v1/models; speed tier, no VS evidence" }),
      // B6: hosted (mid) Qwen and Llama, unverified live, no spend until the plan's Open item is answered: off. Local Ollama: Qwen trial, Llama off.
      { id: "qwen/qwen3-coder-plus", key: "QWEN_MID_MODEL", family: "qwen", pool: OPENCODE_QWEN_POOL, priceRef: "qwen3-coder-plus", status: "off", retireDate: null, bestRoles: [], source: "B6 mid slot of the opencode-qwen pool; no live spend yet" },
      { id: "ollama/qwen3-coder:30b", key: "QWEN_LOCAL_MODEL", family: "qwen", pool: OPENCODE_QWEN_POOL, priceRef: "ollama/qwen3-coder:30b", status: "trial", retireDate: null, bestRoles: [], source: "local Ollama, 30 tok/s all-GPU (rn-f48c3f78d47e); trial per plan" },
      { id: "meta-llama/llama-4-maverick", key: "LLAMA_MID_MODEL", family: "llama", pool: OPENCODE_LLAMA_POOL, priceRef: "llama-4-maverick", status: "off", retireDate: null, bestRoles: [], source: "B6 mid slot of the opencode-llama pool; no live spend yet" },
      { id: "ollama/llama3.3:70b", key: "LLAMA_LOCAL_MODEL", family: "llama", pool: OPENCODE_LLAMA_POOL, priceRef: "ollama/llama3.3:70b", status: "off", retireDate: null, bestRoles: [], source: "1.3 tok/s, 85% CPU (llama-local-row-decision): off" },
      { id: "opencode-go/gemini-4-argon", goMonthlyCap: 15, family: "gemini", pool: OPENCODE_GO_POOL, priceRef: "plan", status: "off", retireDate: "2026-12-15", replacedBy: "gemini-4-carbon", listed: true, bestRoles: [], source: "MODEL_RESEARCH_1213: upstream Gemini API routes Argon to Carbon from 2026-12-15" },
      goRow("kimi-k3.1-pro", "kimi", "active", {
        goMonthlyCap: 60, contextWindow: 1_048_576, ...GO_PRIVATE,
        // The normal Review fit reuses the mid rung and follows the existing Review providers.
        // idea-3116: opencode-go/kimi-k3.1-pro offers (low, high, max, default) — never "medium".
        ...prior(94, "2026-10-23", { implement: 83, review: 69, "pre-check": 65 }),
        bestRoles: roles(["implement", "mid", "default"], ["pre-check", "mid", "default"], ["review", "normal", "default"]),
        source: "GO_BAKEOFF_1213: shared mid rung for Implement, Pre-check and cross-family Review",
      }),
      goRow("kimi-k3.2-flash", "kimi", "watch", { goMonthlyCap: 15, modalities: ["text"], ...GO_PRIVATE, source: "idea-3403: opencode.ai/go 12-22 Go monthly limit $15 (Go Plus $60); price from Go v1/models summary, unverified verbatim" }),
      goRow("glm-5.3-fast", "glm", "watch", { goMonthlyCap: 20, modalities: ["text"], ...GO_PRIVATE, source: "drift idea-3034: opencode.ai/go 12-22 Go $20 (Go Plus $80); no VS evidence" }),
      goRow("kimi-k3.1-pro-fast", "kimi", "watch", { goMonthlyCap: 20, modalities: ["text"], ...GO_PRIVATE, source: "drift idea-3035: opencode.ai/go 12-22 Go $20 (Go Plus $80); no VS evidence" }),
      goRow("glm-5.3", "glm", "active", { goMonthlyCap: 200, ...GO_PRIVATE,
        ...prior(95, "2026-08-14", { implement: 68, "pre-check": 59 }),
        bestRoles: roles(["implement", "mid", "medium"], ["pre-check", "mid", "medium"]) }),
      goRow("glm-5.3-flash", "glm", "active", { goMonthlyCap: 60, ...GO_PRIVATE,
        ...prior(96, "2026-08-26", { implement: 69, "pre-check": 71 }),
        bestRoles: roles(["implement", "cheap", "low"], ["pre-check", "cheap", "low"]) }),
      goRow("minimax-m3", "minimax", "active", { goMonthlyCap: 60, ...GO_PRIVATE, lateFor: ["review"],
        // idea-3117: opencode-go/minimax-m3 offers (none, thinking, default) — never "medium".
        ...prior(97, "2026-06-01", { implement: 70, review: 62 }),
        bestRoles: roles(["implement", "mid", "default"], ["review", "normal", "default"]) }),
      goRow("kimi-k3", "kimi", "off", { goMonthlyCap: 15, replacedBy: OPENCODE_GO_PREFIX + "kimi-k3.1-pro" }),
      goRow("qwen3.8-max", "qwen", "off", { goMonthlyCap: 15 }),
      xaiRow("grok-4.20-0309-non-reasoning", "off"),
      xaiRow("grok-4.20-0309-reasoning", "off"),
      xaiRow("grok-4.20-multi-agent-0309", "off"),
      xaiRow("grok-4.3", "watch", xaiPrior(47, "2026-04-30", { "pre-check": 70, planner: 54 })),
      xaiRow("grok-4.5", "watch", xaiPrior(49, "2026-07-08", { implement: 63, "pre-check": 71, review: 56 })),
      xaiRow("grok-4.6", "watch", xaiPrior(52, "2026-08-12", { implement: 63, "pre-check": 66 })),
      xaiRow("grok-4.7", "off", xaiPrior(54, "2026-09-16", { implement: 58, "pre-check": 56, review: 52 })),
      goRow("grok-4.7", "grok", "off", { goMonthlyCap: 15, zdr: false }),
      goRow("muse-spark-1.2-contributor", "muse", "off", GO_CONTRIBUTOR),
      goRow("muse-spark-1.3-contributor", "muse", "off", GO_CONTRIBUTOR),
      goRow("beam-contributor", "unknown", "off", GO_CONTRIBUTOR),
      goRow("iceman-contributor-free", "unknown", "off", GO_CONTRIBUTOR),
      goRow("qwen4-max", "qwen", "watch", { goMonthlyCap: 15, zdr: true }),
      goRow("qwen3.8-flash", "qwen", "watch", { goMonthlyCap: 30, zdr: true }),
      goRow("minimax-m4", "minimax", "watch", { goMonthlyCap: 15, zdr: true }),
      goRow("minimax-m3.1-flash", "minimax", "watch", { goMonthlyCap: 20, zdr: true }),
      goRow("step-5", "stepfun", "watch", { goMonthlyCap: 60, ...GO_PRIVATE }),
      goRow("hy4", "hunyuan", "watch", { goMonthlyCap: 60, zdr: true }),
      goRow("hy4-flash", "hunyuan", "watch", { goMonthlyCap: 100, zdr: true }),
      goRow("longcat-2.5", "longcat", "watch", { goMonthlyCap: 60, zdr: true }),
      goRow("mimo-v2.6-flash", "mimo", "watch", { goMonthlyCap: 60, zdr: true }),
      goRow("mimo-v2.6-pro", "mimo", "watch", { goMonthlyCap: 15, zdr: true }),
      ...watchRows(DRIFT_SEED,
        ["claude", "opencode-go/claude-haiku-5-5"],
        ["codex", "opencode-go/gpt-5.6-luna", "opencode-go/gpt-6-luna"],
        ["glm", "opencode-go/glm-5.4"]).map(row => ({ ...row, goMonthlyCap: 15 })),
      ...watchRows(DRIFT_SEED, ["qwen", "opencode-go/qwen3.7-plus"]).map(row => ({ ...row, goMonthlyCap: 60 })),
      ...watchRows(DRIFT_SEED,
        ["hunyuan", "opencode/hy4-flash-free"],
        ["mimo", "opencode/mimo-v2.6-flash-free"],
        ["deepseek", "opencode/deepseek-v4.1-flash-free"],
        ["muse", "opencode-go/muse-ember-1.1-free", "opencode/muse-ember-1.1-free"],
        ["nemotron", "opencode/nemotron-3.5-lightning-free", "opencode/nemotron-3.5-super-vl-free"],
        ["unknown", "opencode-go/subq-savant-1.4-free", "opencode/big-pickle", "opencode/flint-v1.1-free", "opencode/iceman-free", "opencode/subq-savant-1.4-free", "opencode/tidepool-alpha-free"]),
    ],
    modes: [["default", "Default", ""]],
  },
  grok: {
    cli: "grok",
    adapter: "acp",
    label: "Grok Build",
    family: "grok",
    capPool: GROK_SUB_POOL,
    turnCap: 2,
    // Deliberately no contextFiles: Grok 2.0.21 loads AGENTS.md/CLAUDE.md only when the folder is trusted
    // (untrusted scratch dir returned NONE; GROK_FOLDER_TRUST=0 returned the marker). VS launches `grok agent stdio`
    // without --trust, so keeping contextFiles unset ensures projectRulesBlock injects rules instead of dropping them.
    // Unified Grok launches PATH bash with commands on fd 5, bypassing $SHELL.
    commandHook: "permission",
    process: {
      requiredArgs: /\sagent\s+stdio(?:\s|$)/i,
      wrapped: /(?:^|[\s"'\\/])grok(?:\.(?:exe|m?js|cjs))?["']?\s+agent\s+stdio(?:\s|$)/i,
    },
    setup: { credentials: [GROK_AUTH_FILE] },
    // Only the runner checks cursor::session.expires_at. The CLI owns refresh and usage.
    credentialStore: {
      grokUsage: { integrationId: GROK_SUB_POOL, authFile: "~/" + GROK_AUTH_FILE },
    },
    stripEnv: ["GROK_API_KEY", "GROK_TOKEN", "VS_GROK_SUB_TOKEN"],
    subAccounts: [
      { id: GROK_SUB_POOL, prefix: GROK_SUB_PREFIX, label: "Grok Build", billing: "plan", pool: GROK_SUB_POOL, limitProvider: GROK_SUB_POOL },
    ],
    // Unified 2.0.21 offers default, plan and ask. Review/Pre-check run default (shell on) under the owner's 12-18
    // posture (idea-2839); readOnlyModes (ask) still fail closed: confirmed mode, every ACP permission denied.
    readOnlyWorker: true,
    // idea-2976: allow explicit-pin Lead evaluation while keeping readOnlyWorker: true for workers and keeping grok out of ROLE_PROVIDER_CHAINS.lead and COORDINATOR_PROFILES.
    allowExplicitLead: true,
    roleModes: { review: "default", "pre-check": "default" },
    readOnlyModes: ["ask"],
    modes: [["default", "Default", ""], ["ask", "Ask", ""]],
    // idea-2831 Conference guest seat: its own ask-mode ACP setup (server/guest-acp.mjs; Review/Pre-check run default mode since idea-2839). Not a tools-off seat.
    // Canary summary (GROK_GUEST_PROBE_1218.md, GROK_GUEST_PROBE_K1B_1218.md on branch mod-grok-guest, grok 2.0.21): outside-cwd
    // read_file runs with no permission request; write / shell are model restraint only; web_fetch is blocked only by our deny
    // handler. Owner accepted this for read-only roles, 2026-12-18 (Hub36). No tools-off claim is made.
    guestCanary: {
      mode: "ask", executable: "grok", args: ["agent", "stdio"],
      probedAt: "2026-12-18T04:03:47.910Z", toolsAllowed: ["read_file"], transcriptRef: "docs/lanes/model-agnostic-ops/GROK_GUEST_PROBE_1218.md",
      summary: "ask mode + every permission cancelled; read scope unconfined, write/shell model restraint only; owner-accepted 12-18",
    },
    oneShotGuest: { kind: "acp", cli: "grok", args: ["agent", "stdio"], mode: "ask", parserKind: GUEST_PARSERS.plain, models: [GROK_SUB_PREFIX + "grok-4.7"] },
    models: [
      grokSubRow("grok-4.7", "active", {
        privacyDecision: "Owner, Dec 18, 2026, 4:05 PM ET (idea-2815, via Hub34). Approved automatic Grok Build Review with unverified privacy and no ZDR guarantee.",
        ...xaiPrior(57, "2026-09-16", { review: 52 }),
        bestRoles: roles(
          ["review", "mid", "medium"], ["review", "normal", "medium"],
          ...["top", "tierA-security", "tierA-invariant"].map(stakes => ["review", stakes, "high"]),
        ),
      }),
      grokSubRow("grok-4.6", "trial"),
      grokSubRow("grok-4.5", "trial"),
    ],
  },
};
export const PROVIDERS = deepFreeze(Object.fromEntries(
  Object.entries(providerEntries).map(([id, provider]) => [id, { ...provider, id }]),
));

/**
 * Route families that are a pool, not a provider id (R10): a runner provider serving another family's models under its
 * own cap key. `runner` = the provider that runs it, `family` = its model family, `direct` = the provider route it sits
 * just before in a worker walk (and yields to when every family is capped), `keys` = cap/pool keys read as this pool.
 * @type {Readonly<Record<string, {
 *   runner: string,
 *   family: string,
 *   keys: string[],
 *   direct?: string,
 *   label?: string,
 *   quotaMatchers?: string[],
 *   lineageStrict?: boolean,
 *   modelPrefix?: string,
 *   budgetRequired?: boolean,
 * }>>}
 */
export const ROUTE_POOLS = deepFreeze({
  [AGY_CLAUDE_FAMILY]: { label: "Claude (AGY)", runner: "antigravity-cli", family: "claude", direct: "claude", keys: [AGY_SHARED_USAGE_KEY], quotaMatchers: ["third-party"] },
  // B6: Qwen / Llama on the opencode runner. Separate cap keys, no automatic rungs. No role
  // chain walks them (no live spend until the plan's Open item is answered): a spawn reaches them only by a pin.
  // lineageStrict: a GPT / Claude / ... id named on the pool is not a Qwen / Llama run (familyOfProviderModel fails closed).
  [OPENCODE_QWEN_POOL]: { runner: "opencode", family: "qwen", keys: [], lineageStrict: true },
  [OPENCODE_LLAMA_POOL]: { runner: "opencode", family: "llama", keys: [], lineageStrict: true },
  // opencode-go (@mod G1): the OpenCode Go subscription, models named `opencode-go/<vendor model>` on the opencode runner. One
  // pool and cap key for every model id under the prefix; the model family is the id's own lineage (deepseek / claude /
  // codex / gemini ..., lineageOfModel strips the prefix), so the pool has no family of its own. A Go cap never stops the
  // direct DeepSeek key (`opencode` / `deepseek`) and the reverse: it has no cap kin.
  [OPENCODE_GO_POOL]: { label: "OpenCode Go", runner: "opencode", family: "", modelPrefix: OPENCODE_GO_PREFIX, keys: [], quotaMatchers: ["opencode-go"] },
  [GROK_SUB_POOL]: { label: "Grok Build (SuperGrok)", runner: "grok", family: "grok", modelPrefix: GROK_SUB_PREFIX, keys: [], lineageStrict: true, quotaMatchers: [GROK_SUB_POOL] },
  // The metered API and Go share Grok lineage only. Prefix checks precede lineage lookup.
  [OPENCODE_XAI_POOL]: { label: "xAI API", runner: "opencode", family: "grok", modelPrefix: XAI_PREFIX, keys: [], lineageStrict: true, budgetRequired: true },
});

export const HOSTED_POOLS = deepFreeze(Object.entries(ROUTE_POOLS).filter(([, pool]) => pool.direct));

/**
 * Flat-rate subscription pools whose last few percent (up to, not including, 100%) may be used by explicit opt-in
 * (conferences and Council Ask only). Shared/metered/API-key routes (opencode-go, opencode-xai, deepseek, opencode-qwen,
 * opencode-llama, custom providers) are intentionally excluded so they can never overflow into paid usage.
 */
export const CONFERENCE_LAST_QUOTA_FAMILIES = Object.freeze(new Set(["claude", "codex", "antigravity-cli", AGY_CLAUDE_FAMILY, GROK_SUB_POOL]));

// Pool keys precede provider IDs and lineage aliases in a quota fault's scope.
export function quotaMatcherFamilies(matcher) {
  return Object.freeze([...new Set(
    [ROUTE_POOLS, PROVIDERS, MODEL_FAMILIES].flatMap((rows) =>
      Object.entries(rows).filter(([, row]) => row.quotaMatchers?.includes(matcher)).map(([id]) => id)),
  )]);
}

export const DEFAULT_REVIEW_FAMILY = Object.keys(MODEL_FAMILIES).find((id) => MODEL_FAMILIES[id].legacyCrossReview);

export const REVIEW_FAMILY_IDS = Object.freeze(Object.keys(MODEL_FAMILIES));
export const PROVIDER_IDS = Object.freeze(Object.keys(PROVIDERS));

// Fits control eligibility even when evidence is absent.
const fits = (b, role) => b.role === "*" || b.role === role;
export const TIERS = Object.freeze(["top", "mid", "cheap"]);
const routeId = row => row.routeId ?? row.id;

// Top specialists require a top-tier request, including on cross-line fallbacks.
const topSpecialist = (fit) => fit.role !== "*" && fit.stakes === "top";
// A normal fit can share an existing mid rung on the same model. A standalone
// normal fit (experiment arm) never creates a rung or enters an automatic chain.
const fitsTier = (row, fit, tier, requestedTier = tier) =>
  (fit.stakes === tier && (!topSpecialist(fit) || requestedTier === tier)) ||
  (tier === "mid" && requestedTier === tier && fit.stakes === "normal" && row.bestRoles.some(b => b?.stakes === tier));

// Compare one million agent tokens using MODEL_RESEARCH_1213B §1's mix.
// Monthly caps convert list cost to a fraction of the shared meter. Missing
// list prices never count as free.
export function spillCost(row, now = Date.now(), lookup = listPriceFor) {
  const key = row?.priceRef && row.priceRef !== "plan" ? row.priceRef : row?.id;
  if (lookup === listPriceFor && localRouteOf(key)) return 0;
  const price = lookup(key, now);
  if (!price) return Infinity;
  const date = new Date(now);
  const band = row?.peakBands?.find(b => b.days.includes(date.getUTCDay())
    && b.startUtcHour <= date.getUTCHours() && date.getUTCHours() < b.endUtcHour);
  const list = 0.90 * (price.cachedRead ?? price.input) + 0.09 * price.input + 0.01 * price.output;
  return list / (row?.goMonthlyCap ?? 1) * (band?.multiplier ?? 1);
}

function validScoreCell(role, stakes, tier) {
  return ROLE_KEYS.includes(role) && STAKES_VALUES.includes(stakes) && TIERS.includes(tier);
}

// Cross-tier fallbacks, static chains and unscoped diagnostics use the prior.
export function effectiveRoleScore(row, role, { stakes, tier, requestedTier = tier } = {}) {
  const base = row?.roleScores?.[role];
  if (!base) return undefined;
  const measured = row.measuredScores && requestedTier === tier && validScoreCell(role, stakes, tier)
    && row.measuredScores[`${role}|${stakes}|${tier}`];
  return measured ? { ...measured, scoreSource: row.scoreSource }
    : { ...base, scoreSource: row.webScoreSource ?? row.scoreSource };
}

// A score never creates a fit. Unscored legacy rungs stay reachable after
// scored ones (including zero), retaining their old hints. Stable sort keeps
// registry / stored order for exact ties. Margin is available only on spill.
export function compareRoleRank(a, b, role, legacyCost = true) {
  const score = c => {
    const value = effectiveRoleScore(c.row, role, c)?.score;
    return Number.isFinite(value) && value >= 0 && value <= 100 ? value : -1;
  };
  const delta = score(b) - score(a);
  if (delta) return delta;
  const legacy = score(a) < 0;
  return (legacy && Number(!!a.late) - Number(!!b.late))
    || (b.margin ?? 0) - (a.margin ?? 0)
    || ((!legacy || legacyCost) && (a.cost ?? Infinity) - (b.cost ?? Infinity))
    || (legacy && Number(!!a.wildcard) - Number(!!b.wildcard))
    || (legacy && Number(!!b.preferred) - Number(!!a.preferred))
    || 0;
}

export const ROLE_TIERS = Object.freeze({
  lead: "top", brainstorm: "top", planner: "mid", implement: "mid", "work-order": "mid",
  review: "mid", "ux-review": "mid", "pre-check": "cheap", "art-director": "mid", "art-painter": "mid",
});

// Owner idea-3109 (12-21): explicit provider preference order for Lead / Overlord / One Chat
// (Opus -> Sol -> Neon). Kept separate from 1216 web priors so research scores stay untouched.
export const OWNER_ROLE_CHAINS = deepFreeze({
  lead: ["claude", "codex", ANTIGRAVITY_PROVIDER_ID],
});

export const ROLE_KEYS = Object.freeze(Object.keys(ROLE_TIERS));

function trialReviewPool(row) {
  return row.pool === GROK_SUB_POOL && row.status === "trial" && !isRegionGated(row)
    && row.trialRoles?.some(fit => fit.role === "review" && fit.stakes === "normal");
}

function routingTables(rows, custom = false) {
  const now = Date.now();
  const ladder = {};
  const stakes = {};
  const slots = [];
  for (const row of rows) {
    if (isRegionGated(row) || row.status !== "active" || row.fallbackOnly) continue;
    for (const fit of row.bestRoles) {
      const tier = TIERS.includes(fit.stakes);
      if (fit.stakes === "normal") {
        if (fitsTier(row, fit, "mid") && !ROUTE_POOLS[row.pool]?.direct) slots.push({ row, fit });
        continue;
      }
      // Review- and lead-specific fits must not replace the role-agnostic legacy stakes defaults.
      if (!tier && (fit.role === "review" || fit.role === "lead")) continue;
      const table = tier ? ladder : stakes;
      const pool = table[row.pool] ??= {};
      const rung = { model: routeId(row), ...(fit.thinking ? { effort: fit.thinking } : {}) };
      // Browser previews have the built-in registry but no custom provider loader.
      if (custom) rung.customRow = row;
      // Keep the first model as the scalar compatibility view. A model with
      // several fits on this tier occupies just one position in registry order.
      const first = pool[fit.stakes] ??= rung;
      if (first.model !== rung.model && !first.alternatives?.some(r => r.model === rung.model)) {
        (first.alternatives ??= []).push(rung);
      }
      // Worker-only pools are inserted by the walk immediately before their direct provider.
      if (tier && !ROUTE_POOLS[row.pool]?.direct) slots.push({ row, fit });
    }
  }
  function chain(role, tier) {
    const matches = slots.filter(({ fit }) => tier ? fit.stakes === tier : fits(fit, role));
    // Compare the default tier for each pool. Retain other-tier-only
    // pools in the chain for forced stakes, without promoting a mid fallback
    // on the strength of a different model's top or cheap score.
    const primary = new Set(matches.filter(({ row, fit }) => fitsTier(row, fit, ROLE_TIERS[role])).map(c => c.row.pool));
    const picks = matches.filter(({ row, fit }) => !primary.has(row.pool) || fitsTier(row, fit, ROLE_TIERS[role]))
      .map(({ row, fit }) => ({
        row, cost: spillCost(row, now), wildcard: fit.role === "*" || fit.stakes === "normal",
        late: row.lateFor?.includes(tier ?? role), preferred: row.preferredFor?.includes(tier ?? role),
      }));
    let order = picks.sort((a, b) => compareRoleRank(a, b, role, false)).map(c => c.row.pool);
    const pinned = !custom && !tier && OWNER_ROLE_CHAINS[role];
    if (pinned) {
      const rank = pool => (pinned.includes(pool) ? pinned.indexOf(pool) : pinned.length);
      order = [...new Set(order)].sort((a, b) => rank(a) - rank(b));
    }
    // Show shadow reviewers last, without creating an automatic rung or counting capacity.
    if (role === "review" && !custom) order.push(...rows.filter(trialReviewPool).map(row => row.pool));
    return [...new Set(order)];
  }
  return deepFreeze({ ladder, stakes, roles: Object.fromEntries(ROLE_KEYS.map(role => [role, chain(role)])), tiers: { cheap: chain(null, "cheap") } });
}

const registry = deepFreeze(modelRows());

/** The listed, usable Codex fallback models in account catalog order. */
export const CODEX_LISTED_FALLBACK = Object.freeze(
  PROVIDERS.codex.models.filter((r) => !isRegionGated(r) && ["active", "trial"].includes(r.status) && r.listed !== false).map((r) => r.id),
);

const routing = routingTables(registry);
export const DEFAULT_TIER_LADDER = routing.ladder;
export const DEFAULT_STAKES_LADDER = routing.stakes;
export const ROLE_PROVIDER_CHAINS = routing.roles;
export const TIER_PROVIDER_CHAINS = routing.tiers;

const rowsById = new Map(registry.flatMap(row => [row.id, routeId(row)].map(id => [id.toLowerCase(), row])));
export function registryRow(model) {
  const id = String(model ?? "").trim().toLowerCase();
  return rowsById.get(id) ?? rowsById.get(id.replace(/\[[a-z]+\]$/, "")) ?? rowsById.get(id.replace(/-(?:minimal|low|medium|high|xhigh|max)$/, ""));
}

/** Ordered, same-provider alternatives for an exact registry route. */
export function catalogFallbacks(provider, model) {
  const models = new Set([model]);
  let id = model;
  while (id) {
    const row = registryRow(id);
    const fallback = row?.provider === provider && routeId(row) === id && row.fallbackId;
    if (!fallback || models.has(fallback)) break;
    models.add(fallback);
    id = fallback;
  }
  models.delete(model);
  return [...models];
}

const geminiCheapRoute = routeId(modelRowByKey("GEMINI_CHEAP_MODEL"));
const geminiCheapBase = modelRowByKey("GEMINI_CHEAP_MODEL")?.id;
const geminiCheapModels = [geminiCheapRoute, ...catalogFallbacks(ANTIGRAVITY_PROVIDER_ID, geminiCheapRoute)];

/** Exact cheap-route and Helium-family caps leave the rest of the Gemini pool eligible. */
export function cheapModelCapKey(value) {
  const id = String(value ?? "").trim().toLowerCase();
  if (geminiCheapModels.includes(id)) return id;
  const row = rowsById.get(id);
  if (row?.fallbackId && geminiCheapModels.includes(routeId(row))) return routeId(row);
  if (geminiCheapBase) {
    const matched = row ?? registryRow(id);
    if (matched?.pool === ANTIGRAVITY_PROVIDER_ID && id.replace(/-(?:minimal|low|medium|high|xhigh|max)$/, "") === geminiCheapBase) {
      return matched.id === geminiCheapBase ? routeId(matched) : id;
    }
  }
  return "";
}

export const isCheapModelCap = value => Boolean(cheapModelCapKey(value));

/** opus56-rollout r1 M2 / idea-3161: a cap naming a `capScope: "model"` row (or its effort variant) caps that model, not its pool. Every other id keeps pool caps. */
export function modelOnlyCapKey(value) {
  const id = String(value ?? "").trim().toLowerCase();
  if (!id || providerModeKey(id)) return "";
  const exact = rowsById.get(id);
  if (exact) return exact.capScope === "model" ? exact.id.toLowerCase() : "";
  const stripped = id.replace(/\[[a-z]+\]$/, "").replace(/-(?:minimal|low|medium|high|xhigh|max)$/, "");
  if (stripped !== id) {
    const base = rowsById.get(stripped);
    if (base?.capScope === "model") return id;
  }
  return "";
}

/**
 * idea-3161: canonical model-scoped cap key for cheap Gemini/Helium models or registry rows marked `capScope: "model"`,
 * leaving all other model ids and provider/pool/family aliases as whole-pool caps.
 */
export function modelCapKey(value) {
  return cheapModelCapKey(value) || modelOnlyCapKey(value);
}

export const isModelCap = value => Boolean(modelCapKey(value));

function capPoolOf(id) {
  const exact = rowsById.get(id);
  if (exact) return exact.pool ?? exact.provider ?? "";
  const stripped = id.replace(/\[[a-z]+\]$/, "").replace(/-(?:minimal|low|medium|high|xhigh|max)$/, "");
  const base = rowsById.get(stripped) ?? registryRow(id);
  return base?.pool ?? base?.provider ?? "";
}

/** Whether a model cap blocks a candidate model id on the same pool. All Helium efforts share one cap bucket
 *  because agy /usage only reports pool-level quotas (no per-effort evidence). Other model caps
 *  block only that exact model (and its effort variants when the base id is capped) on the same pool. */
export function capBlocksModel(cap, model, pool) {
  const explicitPool = pool ? normalizeProviderFamily(pool) : "";
  const cCheap = cheapModelCapKey(cap);
  const mCheap = cheapModelCapKey(model);
  if (cCheap && mCheap) {
    if (explicitPool && explicitPool !== ANTIGRAVITY_PROVIDER_ID) return false;
    if (cCheap === mCheap) return true;
    const strip = id => id.replace(/-(?:minimal|low|medium|high|xhigh|max)$/, "");
    return Boolean(geminiCheapBase) && strip(cCheap) === geminiCheapBase && strip(mCheap) === geminiCheapBase;
  }
  const c = modelCapKey(cap);
  if (!c) return false;
  const m = modelCapKey(model);
  if (!m) return false;
  const cPool = capPoolOf(c);
  const mPool = explicitPool || capPoolOf(m);
  if (cPool && mPool && cPool !== mPool) return false;
  if (c === m) return true;
  const strip = id => id.replace(/\[[a-z]+\]$/, "").replace(/-(?:minimal|low|medium|high|xhigh|max)$/, "");
  return strip(c) === strip(m) && (c === strip(c) || m === strip(m));
}

/** Exact switches only. Model prefixes must never turn a typo into a provider-wide switch. */
export function providerModeKey(value) {
  const id = String(value ?? "").trim().toLowerCase();
  return poolOfKey(id) || providerOfAlias(id) || CAP_KIN_TABLE[id]?.find(k => PROVIDERS[k] || ROUTE_POOLS[k]) || "";
}

export function modeRow(model) {
  const id = String(model ?? "").trim().toLowerCase();
  const row = registryRow(id);
  if (row || !id) return row;
  const slash = id.indexOf("/");
  if (slash > 0 && providerOfAlias(id.slice(0, slash))) return modeRow(id.slice(slash + 1));
  // Short line aliases advertised as provider route names.
  const provider = providerOfAlias(id);
  return provider ? registry.find(r => r.provider === provider && modelLineOf(r.family, r.id) === id) : undefined;
}

function strictest(...values) {
  return values.includes("off") ? "off" : values.includes("manual-only") ? "manual-only" : "active";
}

export function registryModeCeiling(row) {
  if (isRegionGated(row)) return "off";
  return row?.status === "trial" ? "manual-only" : row && row.status !== "active" ? "off" : "active";
}

/** Pure, so the browser and server can filter the same ladder. A hosted or
 * effort-suffixed variant also inherits restrictions on its base model and family.
 * When `effort` is supplied, only swap to the effort variant's row if an exact row
 * exists on the same provider and pool; otherwise keep the original row/pool/ceiling
 * and additionally check `modelModes[variantId]` (strictly stricter). */
export function routingMode(provider, model, { modes = {}, modelModes = {} } = {}, effort = "") {
  const id = normalizeProviderFamily(provider);
  const runner = ROUTE_POOLS[id]?.runner ?? id;
  const modelId = String(model ?? "").trim().toLowerCase();
  const baseRow = modeRow(model);
  const variant = effort ? effortVariantModel(provider, model, effort) : model;
  const variantId = String(variant ?? "").trim().toLowerCase();
  const exactVariantRow = variantId && variantId !== modelId ? rowsById.get(variantId) : undefined;
  const samePoolVariant = Boolean(
    exactVariantRow && (
      baseRow
        ? exactVariantRow.provider === baseRow.provider && exactVariantRow.pool === baseRow.pool
        : exactVariantRow.provider === runner && (!ROUTE_POOLS[id] || exactVariantRow.pool === id)
    ),
  );
  const row = samePoolVariant ? exactVariantRow : baseRow;
  const effectiveModel = samePoolVariant ? variant : model;
  const effectiveId = String(effectiveModel ?? "").trim().toLowerCase();
  const pool = poolOfRun(runner, effectiveModel) || row?.pool || id;
  const direct = ROUTE_POOLS[pool]?.direct;
  // Effort-suffixed rows on the same provider and pool (e.g. gemini-helium-high -> gemini-helium,
  // gemini-4-hydrogen-medium -> gemini-4-hydrogen) also inherit their base model's switch.
  // Never cross provider/pool boundaries (e.g. direct-Claude claude-opus-5-5 must not block agy-claude).
  const bareCandidate = registryRow(String(row?.id ?? effectiveModel).replace(/-(?:minimal|low|medium|high|xhigh|max)$/i, ""));
  const bare = bareCandidate && (!row || (bareCandidate.provider === row.provider && bareCandidate.pool === row.pool))
    ? bareCandidate
    : undefined;
  const family = lineageOfModel(effectiveModel);
  // A dedicated runner switch controls its own account, even if its name is also a model lineage.
  const familyMode = PROVIDERS[family]?.capPool ? undefined : modes[providerModeKey(family) || family];
  return strictest(registryModeCeiling(row), modes[id], modes[runner], modes[pool], modes[direct],
    familyMode, effectiveId ? modelModes[effectiveId] : undefined, variantId ? modelModes[variantId] : undefined,
    modelModes[row?.id], modelModes[bare?.id]);
}

/** Whether a model is blocked by an account region setting. */
export function isRegionGated(rowOrModelId) {
  const row = typeof rowOrModelId === "string" ? modeRow(rowOrModelId) : rowOrModelId;
  return Boolean(row?.regionGated);
}

export const THINKING_SUFFIX_ORDER = Object.freeze(["minimal", "low", "medium", "high", "xhigh", "max"]);
export const THINKING_SUFFIX_RE = /-(minimal|low|medium|high|xhigh|max)$/i;

/** True when a model id refers to Gemini 4 Neon (bare `gemini-4-neon`, prefixed, or effort-suffixed `gemini-4-neon-*`). */
export function isNeonModel(model) {
  const bare = String(model ?? "").trim().split("/").pop() ?? "";
  return /^gemini-4-neon(?:-|$)/i.test(bare);
}

/** Whether a provider encodes thinking/effort as a dash suffix on its model ids (e.g. agy: gemini-4-neon-high). */
export function providerUsesThinkingSuffixes(provider) {
  return Boolean(PROVIDERS[provider]?.modelDrift?.thinkingSuffixes);
}

function advertisedModelId(model) {
  return String((typeof model === "string" ? model : model?.modelId ?? model?.id) ?? "").trim();
}

/** Split only staged effort variants. A suffix-shaped ending can be part of a model's actual ID. */
export function splitThinkingSuffix(modelId, available = []) {
  const id = String(modelId ?? "").trim();
  const match = THINKING_SUFFIX_RE.exec(id);
  if (!match) return { base: id, effort: null };
  const base = id.slice(0, match.index);
  const effort = match[1].toLowerCase();
  const key = base.toLowerCase();
  const slash = key.lastIndexOf("/");
  const head = slash < 0 ? "" : key.slice(0, slash);
  const pool = head && poolOfKey(head);
  const runner = pool ? ROUTE_POOLS[pool].runner : head && providerOfAlias(head);
  const findRow = model => {
    const row = rowsById.get(model);
    if (row || !providerUsesThinkingSuffixes(runner)) return row;
    const qualified = rowsById.get(model.slice(slash + 1));
    return qualified?.provider === runner && (!pool || qualified.pool === pool) ? qualified : undefined;
  };
  const exactRow = findRow(id.toLowerCase());
  const baseRow = findRow(key);
  const isBound = (row, level) => providerUsesThinkingSuffixes(row?.provider)
    && row.bestRoles.some(role => role.thinking === level);
  // Built-in lines can be registered as a base (Neon) or an effort-bound row (agy Claude).
  const isRegisteredVariant = exactRow
    ? (exactRow === baseRow && providerUsesThinkingSuffixes(exactRow.provider)) || isBound(exactRow, effort)
    : providerUsesThinkingSuffixes(baseRow?.provider) || THINKING_SUFFIX_ORDER.some(level =>
      isBound(findRow(`${key}-${level}`), level));
  if (isRegisteredVariant) return { base, effort };
  if (exactRow || !Array.isArray(available) || available.some(model => advertisedModelId(model) === id)) {
    return { base: id, effort: null };
  }
  const stagedBase = available.find(model => advertisedModelId(model) === base);
  return Array.isArray(stagedBase?.thinkingOptions) && stagedBase.thinkingOptions.some(option => option?.id === effort)
    ? { base, effort }
    : { base: id, effort: null };
}

/** Concrete effort-suffixed variant id that will launch on thinkingSuffixes providers (else `model`).
 *  Only rewrites ids whose registry row belongs to the thinkingSuffixes runner (never e.g. opencode-go/qwen3.8-max). */
export function effortVariantModel(provider, model, effort) {
  if (!model || !effort) return model;
  const id = normalizeProviderFamily(provider);
  const runner = ROUTE_POOLS[id]?.runner ?? id;
  if (!providerUsesThinkingSuffixes(runner)) return model;
  const row = modeRow(model);
  if (!row || row.provider !== runner) return model;
  const { base, effort: inlineEffort } = splitThinkingSuffix(model);
  if (!inlineEffort && THINKING_SUFFIX_RE.test(base)) return model;
  return base ? `${base}-${String(effort).trim().toLowerCase()}` : model;
}

/** Resolve a base model line + effort to the concrete suffixed id offered by a thinkingSuffixes provider.
 *  When no advertised variants are available yet (cold catalog), returns the bare base id so base and effort
 *  stay separate until the destination advertises its models and resolves at spawn. */
export function resolveSuffixedModelId(modelOrBase, effort = "", available = []) {
  const raw = String(modelOrBase ?? "").trim();
  if (!raw) return "";
  const { base, effort: inlineEffort } = splitThinkingSuffix(raw, available);
  const wantEffort = String(effort ?? "").trim().toLowerCase() || inlineEffort || "";
  const ids = (Array.isArray(available) ? available : [])
    .map(advertisedModelId)
    .filter(Boolean);
  const variants = ids.filter((id) => {
    // The advertised ID itself is exact, so only registered variants can be siblings.
    const parsed = splitThinkingSuffix(id);
    return parsed.effort !== null && parsed.base === base;
  });
  if (variants.length) {
    if (wantEffort && variants.includes(`${base}-${wantEffort}`)) return `${base}-${wantEffort}`;
    if (variants.includes(`${base}-medium`)) return `${base}-medium`;
    return variants[0];
  }
  return base;
}

// Profiles name models loosely ("gemini-4-neon", "deepseek/deepseek-flash"); ACP agents advertise exact ids
// ("gemini-4-neon-medium"). Exact id wins, else the first advertised id that extends it with a variant suffix.
// `effort` (astra-a0): codex-acp lists one id per effort level ("gpt-6.3-astra[max]") and session/set_model honours the bracket
// (unstable_setSessionModel parses it, rejects an unsupported level), so a requested level is picked as `${want}[${effort}]` when listed;
// otherwise (no effort, or not listed) the old medium-first pick. Unbracketed families (gemini -medium, opencode) ignore it.
// medium-all H1: a routed effort also picks the dash variant ("gemini-4-neon" + high -> "gemini-4-neon-high"), and an
// effort-bound registry id (agy-claude "claude-opus-5-5-high", whose row id carries the suffix) swaps to its advertised
// sibling for that effort, so the routed effort, the model id and the launched variant agree.
// medium-all r2 H1: when the routed effort's dash variant / sibling is not advertised, the answer is null (model unavailable:
// routing walks to the next rung, the ACP launch names the catalog), never another effort's variant. Codex brackets keep
// their astra-a0 rule (a missing level is named on stderr and the reasoning_effort option is left as is).
// idea-2995 M1: the dash pick and the null rule apply only to thinkingSuffixes providers (agy), from `provider` or the
// requested row; other providers (opencode "x-low" ids) ignore a dash effort and take the medium-first pick.
const EFFORT_SUFFIX = /-(minimal|low|medium|high|xhigh|max)$/;
const BRACKET_EFFORT_SUFFIX = /\[([^[\]]+)\]$/;
export function resolveModelRequest(want, available = [], effort = '', provider = '') {
  const ids = available.map((m) => m?.modelId ?? m?.id).filter(Boolean);
  const wantStr = String(want ?? '');
  // idea-3086: a stored bracketed model id (e.g. m[medium]) swaps to its requested [effort] sibling when advertised.
  const bracketMatch = effort && wantStr.match(BRACKET_EFFORT_SUFFIX);
  if (bracketMatch && bracketMatch[1] !== effort) {
    const sibling = `${wantStr.slice(0, -bracketMatch[0].length)}[${effort}]`;
    if (ids.includes(sibling)) return sibling;
  }
  const bound = effort && rowsById.get(wantStr.toLowerCase());
  const suffix = bound && bound.id === want && !bound.routeId && splitThinkingSuffix(want);
  if (suffix?.effort && suffix.effort !== effort) {
    const sibling = `${suffix.base}-${effort}`;
    return ids.includes(sibling) ? sibling : null;
  }
  const row = rowsById.get(want);
  const effectiveProvider = provider
    ? (PROVIDERS[provider] ? provider : normalizeProviderFamily(provider))
    : (row?.provider ?? registryRow(want)?.provider ?? "");
  const dashEffort = Boolean(effort) && providerUsesThinkingSuffixes(effectiveProvider);
  if (dashEffort && ids.includes(`${want}-${effort}`)) return `${want}-${effort}`;
  if (effort && ids.includes(`${want}[${effort}]`)) return `${want}[${effort}]`;
  if (ids.includes(want)) return want;
  // Some Antigravity catalogs advertise only the base Helium id and expose its effort separately.
  if (row?.key === "GEMINI_CHEAP_MODEL" && row.routeId === want && ids.includes(row.id)) return row.id;
  // An abbreviation expands to a live row first: watch/off rows only win when no active or trial row matches.
  const liveRank = (i) => ['watch', 'off'].indexOf(rowsById.get(i.toLowerCase())?.status) >= 0 ? 1 : 0;
  const variants = ids.filter((i) => i.startsWith(`${want}-`) || i.startsWith(`${want}/`) || i.startsWith(`${want}[`))
    .sort((a, b) => liveRank(a) - liveRank(b));
  if (effort && variants.includes(`${want}[${effort}]`)) return `${want}[${effort}]`;
  if (dashEffort && variants.some((i) => EFFORT_SUFFIX.test(i) && i.lastIndexOf('-') === want.length)) return null;
  const live = variants.filter((i) => liveRank(i) === 0);
  const rest = variants.filter((i) => liveRank(i) === 1);
  const medium = (i) => /medium\]?$/.test(i);
  return live.find(medium) ?? live[0] ?? rest.find(medium) ?? rest[0] ?? null;
}

/** Resolve before launch using the runner's registered catalog and keep the selected row with the id. */
export function resolveRegisteredModel(provider, model, effort) {
  const request = String(model ?? "").trim();
  const route = normalizeProviderFamily(provider);
  const runner = ROUTE_POOLS[route]?.runner ?? route;
  // Keep explicit region-gated pins visible to admission, but skip them for prefix requests.
  const catalog = registry.filter(row => row.provider === runner && (!isRegionGated(row) || routeId(row) === request));
  const id = request && resolveModelRequest(request, catalog.map(row => ({ id: routeId(row) })), effort, runner);
  const resolved = id || request;
  const row = registryRow(resolved);
  return { model: resolved, row: row?.provider === runner ? row : undefined };
}

export function supportsRequestModality(row, modality) {
  return !modality || (row ? (!row.modalities || row.modalities.includes(modality)) : modality === "text");
}

/** Expand the scalar-compatible ladder entry in registry order. */
export function rungModels(rung) {
  return rung ? [rung, ...(rung.alternatives ?? [])] : [];
}

export function routingRow(pool, model) {
  return registryRow(model) ?? (!PROVIDERS[pool] && !ROUTE_POOLS[pool]
    ? customProviders().get(pool)?.models.find(m => m.id === model && m.bestRoles)
    : undefined);
}

export function rungFit(row, tier, role, requestedTier = tier) {
  const matches = row.bestRoles.filter(b => b && fits(b, role) && fitsTier(row, b, tier, requestedTier));
  return matches.find(b => b.role === role) ?? matches[0];
}

/** True when a hosted pool (e.g. agy-claude) has at least one active bestRoles fit for `role` (never coordinators). */
export function hostedPoolAllowsRole(pool, role) {
  if (!ROUTE_POOLS[pool]?.direct || !role) return false;
  if (role === "lead" || role === "brainstorm") return false;
  return registry.some(r => !isRegionGated(r) && r.status === "active" && r.pool === pool
    && Array.isArray(r.bestRoles) && r.bestRoles.some(b => b && fits(b, role)));
}

// Independent review still observes the weakest line when a family grants
// no same-family review. Families without lines (Kimi, GLM) have no floor.
function topReviewAllowed(pool, model) {
  const family = familyOfProviderModel(pool, model);
  const { lines, reviewLines, weakest, tierAArms } = familyLines(family);
  if (!lines.length) return true;
  const line = modelLineOf(family, model);
  return line !== weakest && (!reviewLines.length || reviewLines.includes(line) || tierAArms.includes(line));
}

// M3 (idea-2992): Tier A weakest-line floor for explicit/pinned review models on any pool.
// Blocks the family's weakest line (e.g. Haiku, Flash/Hydrogen, Mini) while preserving explicit-only Tier A pins (e.g. Fable, Carbon).
export function isWeakestReviewLine(pool, model) {
  const m = String(model ?? "").trim();
  if (!m) return false;
  const family = familyOfProviderModel(pool, m);
  const { lines, weakest } = familyLines(family);
  if (!lines.length || !weakest) return false;
  return modelLineOf(family, m) === weakest;
}

const OPUS_56_RE = /(?:^|\/)claude-opus-5-6(?=$|-|\[)/i;
/** 12-22 owner Lead 5.6 default: a model that only a Lead request runs automatically (never a pack row, worker or Buddy). */
export function leadRequestOnlyModel(model) {
  return OPUS_56_RE.test(String(model ?? "").trim());
}
// 12-22 owner Lead 5.6 default: the provider whose stock Lead row upgrades to the Lead-only model (lead-handoff, agent-duties).
const LEAD_DEFAULT_PROVIDER = "claude";
export function leadDefaultProvider() {
  return LEAD_DEFAULT_PROVIDER;
}
export function isLeadUpgradeProvider(providerId) {
  return normalizeProviderFamily(providerId) === LEAD_DEFAULT_PROVIDER;
}
const ASTRA_REVIEW_MODEL = /(?:^|\/)(?:gpt-[\d.]+-)?astra(?=$|-|\[)/i;

// Stored orders may include retired pools. Keep custom providers and unknown user models,
// but never let a registered model cross a role boundary or enter via an inactive row.
export function automaticRung(pool, tier, role, model, requestedTier = tier, row = routingRow(pool, model)) {
  // Automatic subscription routes require a registered model and a supported role.
  if (pool === GROK_SUB_POOL && (!row || !Object.hasOwn(PROVIDERS.grok.roleModes, role))) return false;
  // idea-3138 r1 M2: Opus 5.6 is an explicit-pick / spatial-pin model (spawn-route), never an automatic rung for Implement,
  // Review or Brainstorm. Lead default since 12-22 owner ("new leads should be spawning 5.6 not 5.5 opus"): role=lead only.
  if (role !== "lead" && OPUS_56_RE.test(String(model ?? "").trim())) return false;
  if (role === "review" && (isExplicitOnlyModel(model) || ASTRA_REVIEW_MODEL.test(String(model ?? "").trim()))) return false;
  if (role === "review" && (tier === "top" || requestedTier === "top") && !topReviewAllowed(pool, model)) return false;
  if (ROUTE_POOLS[pool]?.direct && (role === "lead" || role === "brainstorm")) return false;
  if (row) return !isRegionGated(row) && row.status === "active" && row.pool === pool && !!rungFit(row, tier, role, requestedTier);
  return Boolean(model) || (!PROVIDERS[pool] && !ROUTE_POOLS[pool]);
}

// Shared pools enforce the requested role and tier even for explicit pins.
// A profileless worker with no requested tier has no role fit to check.
export function sharedPoolAllows(pool, tier, role, model, ladder = DEFAULT_TIER_LADDER) {
  if (isRegionGated(model)) return false;
  if (!tier && role === "worker") return true;
  if (pool === GROK_SUB_POOL) {
    if (!grokBuildModelId(model)) return false;
    // idea-2976: explicit-pin Lead evaluation only (automaticRung still rejects lead, so default Lead routing never picks grok).
    if (role === "lead" && PROVIDERS.grok.allowExplicitLead) {
      const row = routingRow(pool, model);
      return row?.pool === pool && row.status === "active";
    }
    if (!Object.hasOwn(PROVIDERS.grok.roleModes, role)) return false;
    // Shadow picks are normal-stakes only. A pin cannot grant a Tier A rung.
    if (tier === "top") return automaticRung(pool, tier, role, model);
    if (role === "review" && tier !== "mid") return false;
  }
  // M3 (idea-2992): Tier A review weakest-line floor applies to explicit pins on non-shared pools too.
  if (role === "review" && tier === "top" && isWeakestReviewLine(pool, model)) return false;
  const levels = ladder[pool];
  const shared = Object.values(DEFAULT_TIER_LADDER[pool] ?? levels ?? {}).some(r =>
    (ROUTE_POOLS[pool] && r.alternatives) || r.customRows);
  if (!shared) return true;
  const rung = levels?.[tier];
  const row = routingRow(pool, model) ?? rung?.customRows?.find(r => r.id === model)
    ?? rungModels(rung).find(r => r.model === model)?.customRow;
  return !!row && automaticRung(pool, tier, role, model, tier, row);
}

const FAMILY_BY_NAME = (() => {
  const m = new Map();
  for (const [id, f] of Object.entries(MODEL_FAMILIES)) {
    m.set(id, id);
    for (const a of f.aliases ?? []) if (!m.has(a)) m.set(a, id);
  }
  return m;
})();

// ------------------------------------------------------------------------------------------------ custom providers
// custom-provider-family-rows (B6, lane model-agnostic-ops): a registered custom or fake ACP provider (profiles.json
// `providers.custom`, read by provider-failover.mjs's loader, or registerCustomProvider) gets a family row, so its writer
// runs resolve a family and their reviews route cross-family instead of waiting (an unknown provider = every family).
// r1 (rn-4ce9e688b6a3 M1): a custom provider only ADDS names; it never re-resolves one the built-in tables already read.
//   - Its id must be a name the built-in resolution says nothing about (builtinNameUse): not a family id or alias, provider
//     id or spelling, route pool id or key, cap alias, model lineage, built-in model id, provider CLI or local route.
//   - Its family is its own: the declared `family` when that is a new name (several custom providers may share one), else
//     the provider's id. A custom family has no lines, so it never reviews itself (no cross-line grant).
//   - A declared built-in family ("claude", "google", "gpt-6", "antigravity-cli") is never taken: it cannot be verified, and
//     honouring it would let a wrapper count as that family's writer or reviewer (feeding or granting a cross-line /
//     claude-cross self-review). It is kept as a CLAIM: the provider's runs (or that model row's) resolve to "" (unknown),
//     so writerFamiliesOfRun fails closed on { own family + claim } with unresolved = true (no cross-line grant anywhere),
//     and a Review landing on it is refused when the claim wrote the scope (the final invariant's maybe-family test).
//   - A model id of a known lineage on a custom provider ("gpt-5.4" on a wrapper) is likewise "" (fails closed on its
//     lineage, unresolved): a custom run never resolves to a built-in family, so it never counts as one's model line.
const NO_ENTRIES = Object.freeze([]);
const SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const explicitCustom = new Map(); // id -> raw entry (registerCustomProvider)
let customLoader = null; // () => raw entries (provider-failover.mjs: profiles.json providers.custom)
let customMemo = { key: null, explicitRev: -1, map: new Map(), families: new Map() };
let explicitRev = 0;

const builtinFamily = (name) => FAMILY_BY_NAME.get(String(name ?? "").trim().toLowerCase()) ?? "";
// Names the runners and the local route read that resolve to no family by themselves ("agy", "codex-acp", "ollama").
const BUILTIN_CLI_PROVIDER = new Map(Object.entries(PROVIDERS).map(([id, p]) => [p.cli, id]));
const BUILTIN_MODEL_IDS = new Set(Object.values(PROVIDERS).flatMap((p) => p.models.filter((r) => r.status !== "watch").map((r) => r.id.toLowerCase())));

/**
 * r1 (rn-4ce9e688b6a3 M1): what the built-in resolution reads `name` as, custom providers ignored: { family, route } through
 * the same lookups reviewFamilyOf / normalizeProviderFamily / spawnFamily / capAliasRoute / localRouteOf use, or null when
 * it reads nothing. family = the built-in family it resolves to ("" for a name that is reserved but family-less: a
 * multi-family local route). Data-driven: a new alias, route name, pool key, cap alias or lineage pattern is covered as soon
 * as it is in the tables above.
 */
export function builtinNameUse(name) {
  const n = String(name ?? "").trim().toLowerCase();
  if (!n) return null;
  const route = (PROVIDERS[n] ? n : "") || poolOfKey(n) || providerOfRouteName(n) || capAliasRoute(n) || BUILTIN_CLI_PROVIDER.get(n) || "";
  const family = builtinFamily(n) || ROUTE_POOLS[route]?.family || PROVIDERS[route]?.family || lineageOfModel(n) || "";
  if (family || route || BUILTIN_MODEL_IDS.has(n) || LOCAL_MODEL_ROUTES[n] || LOCAL_ROUTE_RE.test(n)) return { family, route };
  return null;
}

/**
 * custom-provider-adapters: the ACP launch of a custom entry, { command, args }, or null (a family-only entry has none and
 * cannot run). A command is ONE executable name or path, spawned as an argv array (never a shell string): a whole command line in
 * one string simply fails to resolve; no NUL / newline, no leading "-". args is a list of strings.
 */
function customLaunchOf(raw) {
  const command = typeof raw.command === "string" ? raw.command.trim() : "";
  if (!command || command.startsWith("-") || /[\0\r\n]/.test(command)) return null;
  if (raw.args !== undefined && (!Array.isArray(raw.args) || raw.args.some((a) => typeof a !== "string" || a.includes("\0")))) return null;
  return { command, args: Array.isArray(raw.args) ? [...raw.args] : [] };
}

export function normalizeCustomEntry(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const id = String(raw.id ?? "").trim().toLowerCase();
  if (!SLUG_RE.test(id) || builtinNameUse(id)) return null;
  // A new family name, else "" (a reserved name is never a custom family); a built-in family named = a claim.
  const famOf = (name) => (SLUG_RE.test(name) && !builtinNameUse(name) ? name : "");
  const claimOf = (name) => (name ? builtinNameUse(name)?.family ?? "" : "");
  const declared = String(raw.family ?? "").trim().toLowerCase();
  const family = famOf(declared) || id;
  const claim = claimOf(declared);
  const models = [];
  for (const m of Array.isArray(raw.models) ? raw.models : []) {
    const mid = String(typeof m === "string" ? m : m?.id ?? "").trim();
    if (!mid) continue;
    const mf = typeof m === "object" && m?.family ? String(m.family).trim().toLowerCase() : "";
    const mc = claimOf(mf) || claim;
    const model = { id: mid, family: famOf(mf) || family, ...(mc ? { claim: mc } : {}) };
    // Custom catalogs opt into automatic routing explicitly. Never promote a
    // built-in lineage claim or a string-only catalog entry onto a ladder.
    if (Array.isArray(m.bestRoles)) {
      const active = m.status === "active" && !mc && !builtinNameUse(mid) && m.training !== true && m.zdr !== false;
      Object.assign(model, {
        pool: id, provider: id, status: active ? "active" : "off",
        bestRoles: m.bestRoles.filter(b => b && (b.role === "*" || ROLE_KEYS.includes(b.role))
          && (TIERS.includes(b.stakes) || b.stakes === "normal"))
          .map(({ role, stakes, thinking }) => ({ role, stakes, thinking: typeof thinking === "string" ? thinking : null })),
        priceRef: typeof m.priceRef === "string" ? m.priceRef : mid,
        goMonthlyCap: Number.isFinite(m.goMonthlyCap) && m.goMonthlyCap > 0 ? m.goMonthlyCap : undefined,
        peakBands: Array.isArray(m.peakBands) ? m.peakBands.filter(b => Array.isArray(b?.days) && Number.isFinite(b.multiplier) && b.multiplier > 0) : [],
        preferredFor: Array.isArray(m.preferredFor) ? m.preferredFor : [],
        lateFor: Array.isArray(m.lateFor) ? m.lateFor : [],
      });
    }
    models.push(model);
  }
  const claims = [...new Set([claim, ...models.map((r) => r.claim ?? "")].filter(Boolean))];
  const label = String(raw.label ?? "").trim() || id;
  const launch = customLaunchOf(raw);
  return { id, family, label, models, claim, claims, custom: true, commandHook: "shell", ...(launch ? { launch } : {}) };
}

/** Register (or replace) a custom provider entry in this process: { id, family?, label?, models? }. Returns it normalized, or null. */
export function registerCustomProvider(entry) {
  const n = normalizeCustomEntry(entry);
  if (!n) return null;
  explicitCustom.set(n.id, entry);
  explicitRev++;
  return customProviders().get(n.id) ?? null;
}
/** Drop every registerCustomProvider entry (tests). The loader's entries stay. */
export function clearCustomProviders() {
  explicitCustom.clear();
  explicitRev++;
}
/** The source of persisted custom entries (provider-failover.mjs installs a profiles.json reader). null = none. */
export function setCustomProviderLoader(fn) {
  customLoader = typeof fn === "function" ? fn : null;
  customMemo = { key: null, explicitRev: -1, map: new Map(), families: new Map() };
}

/** Custom providers: id -> { id, family, label, models, custom: true }. Registered entries win over loaded ones by id. */
export function customProviders() {
  let loaded = [];
  if (customLoader) {
    try {
      const r = customLoader();
      loaded = Array.isArray(r) ? r : [];
    } catch {
      loaded = [];
    }
  }
  const key = loaded.length ? loaded : NO_ENTRIES; // the loader returns the same array while its file is unchanged
  if (customMemo.key === key && customMemo.explicitRev === explicitRev) return customMemo.map;
  const map = new Map();
  for (const raw of [...loaded, ...explicitCustom.values()]) {
    const n = normalizeCustomEntry(raw);
    if (n) map.set(n.id, n);
  }
  // Custom-only families (not a built-in family): label from the first provider naming it, routes = its providers' ids.
  const families = new Map();
  for (const c of map.values()) {
    for (const fam of [c.family, ...c.models.map((m) => m.family)]) {
      if (builtinNameUse(fam)) continue; // never (normalizeCustomEntry keeps custom families off built-in names)
      const f = families.get(fam) ?? { label: fam === c.id ? c.label : fam, routes: [] };
      if (fam === c.family && !f.routes.includes(c.id)) f.routes.push(c.id);
      families.set(fam, f);
    }
  }
  customMemo = { key, explicitRev, map, families };
  return map;
}
// Only configured role chains opt into these pools. Registration alone
// never inserts a custom runner into the shipped provider order.
export function customTierLadder() {
  const rows = [...customProviders().values()].flatMap(c => c.models.filter(m => m.bestRoles));
  return rows.length ? routingTables(rows, true).ladder : {};
}

function customFamilyRow(id) {
  if (!id) return null;
  customProviders();
  return customMemo.families.get(id) ?? null;
}
/** A built-in or custom provider id. */
export function isKnownProvider(id) {
  const p = String(id ?? "").trim().toLowerCase();
  // r5 (rn-165ac79591d4 L1): own-key read — a prototype key ("constructor") is not a known provider.
  return Boolean(p && (Object.hasOwn(PROVIDERS, p) || customProviders().has(p)));
}

/** Explicit providers.disabled switches include individual route pools and registered custom providers. */
export function providerSwitchIds() {
  return [...new Set([...PROVIDER_IDS, ...Object.keys(ROUTE_POOLS), ...customProviders().keys()])];
}

/** A family name or alias -> the family id ("opencode" -> "deepseek", "google" -> "gemini"); a custom-only family's own id; "" when unknown. */
export function canonicalFamily(name) {
  const hit = builtinFamily(name);
  if (hit) return hit;
  const n = String(name ?? "").trim().toLowerCase();
  return n && customFamilyRow(n) ? n : "";
}
/** The registry row of a family (built-in, or a custom-only family's { label, routes }); null when unknown. */
function familyRow(family) {
  const id = canonicalFamily(family);
  return id ? (MODEL_FAMILIES[id] ?? customFamilyRow(id)) : null;
}

/** The family a model id belongs to by lineage alone ("claude-opus-5-5", "fable", "deepseek/x", "gpt-5.5"); "" unknown. */
export function lineageOfModel(model) {
  let m = String(model ?? "").trim().toLowerCase();
  // opencode-go: a Go-routed id is the lineage of the model behind the prefix ("opencode-go/claude-opus-5-5" is Claude).
  if (m.startsWith(OPENCODE_GO_PREFIX)) m = m.slice(OPENCODE_GO_PREFIX.length);
  else if (m.startsWith(GROK_SUB_PREFIX)) m = m.slice(GROK_SUB_PREFIX.length);
  if (!m) return "";
  for (const [id, f] of Object.entries(MODEL_FAMILIES)) if (f.match.test(m)) return id;
  return "";
}

// The unified CLI advertises a mixed Cursor catalog. Allow only concrete Grok
// version ids, never Auto, a foreign provider prefix or an unrecognized alias.
export function grokBuildModelId(model) {
  const raw = String(model ?? "").trim();
  const id = raw.startsWith(GROK_SUB_PREFIX) ? raw.slice(GROK_SUB_PREFIX.length) : raw;
  return /^grok-\d+(?:\.\d+)+$/.test(id) && lineageOfModel(id) === "grok" ? id : "";
}

/** Families a provider (or route pool) serves, from its model rows, the lineages it runs without a row, and its own family. */
export function servedFamilies(providerOrPool) {
  // r5 (rn-165ac79591d4 L1): own-key reads — a prototype key ("constructor") is neither a pool nor a provider row
  // (before, it read the Object constructor and threw on `.models.filter`).
  const pool = Object.hasOwn(ROUTE_POOLS, providerOrPool) ? ROUTE_POOLS[providerOrPool] : undefined;
  // opencode-go serves any lineage its models have: no fixed list (familyOfProviderModel answers by lineage).
  if (pool) return pool.family ? [pool.family] : [];
  const p = (Object.hasOwn(PROVIDERS, providerOrPool) ? PROVIDERS[providerOrPool] : undefined) ?? customProviders().get(String(providerOrPool ?? "").trim().toLowerCase());
  if (!p) return [];
  // r1: a custom provider's claims (built-in families it named) are families it may serve (fail-closed set).
  return [...new Set([p.family, ...p.models.filter((r) => r.status !== "watch" && (!ROUTE_POOLS[r.pool]?.modelPrefix || ROUTE_POOLS[r.pool]?.family)).map((r) => r.family), ...(p.lineages ?? []), ...(p.claims ?? [])])];
}

/**
 * Model family of a run on a registry provider (or route pool): a bare provider = its own family; a model whose lineage
 * the provider serves = that family; a model of a lineage the provider has no row for = "" (a GPT id on opencode); an unknown
 * model id = the provider's family when it serves one family only, else "". "" for an unknown provider. A route pool = its
 * family (B6: a lineageStrict pool running a model of another known lineage = "").
 * B3: "" = unknown, never "some other family": review-writer.mjs writerFamiliesOfRun fails closed on a writer run with ""
 * (its lineage, else every family its provider serves, and no cross-line grant), and a Review landing on "" is refused.
 */
export function familyOfProviderModel(provider, model = "") {
  // opencode-go: `opencode` running an `opencode-go/<model>` id is the Go pool, whatever name the caller used.
  // r5 (rn-165ac79591d4 L1): own-key reads — a prototype key ("constructor") is neither a pool nor a provider row.
  if ((provider === GROK_SUB_POOL || provider === ROUTE_POOLS[GROK_SUB_POOL].runner) && String(model ?? "").trim()) {
    return lineageOfModel(grokBuildModelId(model));
  }
  const poolKey = poolOfRun(provider, model) || provider;
  const pool = Object.hasOwn(ROUTE_POOLS, poolKey) ? ROUTE_POOLS[poolKey] : undefined;
  if (pool?.modelPrefix && !pool.family) return lineageOfModel(model); // by lineage alone; "" (unknown, fails closed) for an unknown id
  if (pool) {
    // B6: a lineage-strict pool (opencode-qwen / opencode-llama) running a model of another known lineage is unknown
    // (fails closed), never the pool's family. agy-claude keeps its pre-B6 answer (its family, whatever the model).
    const lin = pool.lineageStrict ? lineageOfModel(model) : "";
    return lin && lin !== pool.family ? "" : pool.family;
  }
  const p = Object.hasOwn(PROVIDERS, provider) ? PROVIDERS[provider] : undefined;
  if (!p) return customFamilyOfModel(provider, model);
  if (!String(model ?? "").trim()) return p.family;
  const served = servedFamilies(provider);
  const lin = lineageOfModel(model);
  if (lin) return served.includes(lin) ? lin : "";
  // B6: opencode serves deepseek + qwen + llama; an id of no known lineage keeps its pre-B6 family (unknownModelFamily).
  return served.length === 1 ? p.family : (p.unknownModelFamily ?? "");
}
/**
 * custom-provider-family-rows: a custom provider's run: its model row's family, else its own family. r1 (rn-4ce9e688b6a3
 * M1): "" (unknown, fails closed) for a model of a known lineage, a model row that claims a built-in family, and a bare or
 * unlisted-model run of a provider with any claim: a custom run never resolves to a built-in family.
 */
function customFamilyOfModel(provider, model) {
  const c = customProviders().get(String(provider ?? "").trim().toLowerCase());
  if (!c) return "";
  const m = String(model ?? "").trim().toLowerCase();
  if (m && lineageOfModel(m)) return "";
  const row = m ? c.models.find((r) => r.id.toLowerCase() === m) : null;
  if (row) return row.claim ? "" : row.family;
  return c.claims.length ? "" : c.family; // a bare or unlisted run of a provider that claims a family may be that family
}

/**
 * B3: the model line of a model id inside its family ("claude-opus-5-5" -> "opus", "gemini-3.8-flash" -> "flash",
 * "deepseek/deepseek-v4-pro" -> "pro", "gpt-5.4" -> "main", "gpt-5.4-mini" -> "mini"). The id must be of `family` by
 * lineage. "" when the family has no lines or the id names none (and the family has no defaultLine).
 */
export function modelLineOf(family, model) {
  const id = canonicalFamily(family);
  const f = id ? MODEL_FAMILIES[id] : null;
  const m = String(model ?? "").trim().toLowerCase();
  if (!f || !m || !Array.isArray(f.lines) || !f.lines.length || lineageOfModel(m) !== id) return "";
  // B6: a line told by the id's route, not its name ("ollama/qwen3-coder:30b" -> "local").
  for (const [line, re] of f.linePatterns ?? []) if (re.test(m)) return line;
  const hit = new RegExp(`(?:^|[^a-z])(${f.lines.map(line => line.replaceAll(".", "\\.")).join("|")})(?=$|[^a-z0-9])`).exec(m);
  if (hit) return hit[1];
  return f.defaultLine ?? "";
}

/** Review restrictions follow the model line, including ids prefixed by a hosting provider. */
export function isTierAOnlyReviewModel(model) {
  const raw = String(model ?? "").trim();
  return [raw, raw.slice(raw.lastIndexOf("/") + 1)].some(id => {
    const family = lineageOfModel(id);
    return MODEL_FAMILIES[family]?.tierAOnlyReviewLines?.includes(modelLineOf(family, id));
  });
}

/** Review restrictions apply regardless of the serving provider. */
export function reviewModelRequiresTierA(model, stakes) {
  const requested = String(stakes ?? "").trim();
  return requested !== "tierA-security" && requested !== "tierA-invariant" && isTierAOnlyReviewModel(model);
}

export function isExplicitOnlyModel(model) {
  return Boolean(model && Object.values(MODEL_FAMILIES).some(f => f.explicitOnlyModel?.test(model)));
}

/** B3: { lines, reviewLines, weakest, tierAArms } of a family (empty when it has none: no cross-line review). */
export function familyLines(family) {
  const f = familyRow(family);
  return { lines: [...(f?.lines ?? [])], reviewLines: [...(f?.reviewLines ?? [])], weakest: f?.weakest ?? "", tierAArms: [...(f?.tierAArms ?? [])] };
}

/**
 * B3: the route a family's cross-line review runs on: its first route that is a provider id, else (qwen-llama-pool-caps)
 * its first lineage-strict route pool (qwen -> opencode-qwen, llama -> opencode-llama); "" when none. A lineage-strict pool
 * is a safe same-family fallback: only a model of the pool's own lineage resolves to its family (any other id = unknown,
 * no grant), its cap is its own key (poolOfRun / spawnFamily), and the runner provider comes from runnerProviderOf.
 */
export function crossLineProviderOf(family) {
  const routes = routesOfFamily(family);
  return routes.find((r) => PROVIDER_IDS.includes(r)) ?? routes.find((r) => ROUTE_POOLS[r]?.lineageStrict) ?? "";
}

/**
 * qwen-llama-pool-caps: the lineage-strict route pool a run on runner `provider` draws on ("opencode" + "qwen/qwen3-coder-plus"
 * or "ollama/qwen3-coder:30b" -> "opencode-qwen"); "" when the model's lineage is no pool's family on that runner (a
 * DeepSeek id, an unknown id). A bare run uses the runner's dedicated capPool if present.
 * `provider` is a normalized provider id. spawnFamily handles agy-claude via isAgyClaudeModel.
 */
export function poolOfRun(provider, model) {
  const runner = String(provider ?? "").trim().toLowerCase();
  // A bare pool prefix can expand to a model on that pool in the ACP catalog.
  const id = String(model ?? "").trim().toLowerCase();
  if (!id) return PROVIDERS[runner]?.capPool ?? "";
  for (const [poolId, pool] of Object.entries(ROUTE_POOLS)) {
    const prefix = pool.modelPrefix;
    // A qualified id belongs only to its own runner. Falling through by lineage
    // would charge a model-only Grok Build lookup to the metered xAI pool.
    if (prefix && (id === prefix.replace(/\/$/, "") || id.startsWith(prefix))) return pool.runner === runner ? poolId : "";
  }
  const lin = runner ? lineageOfModel(model) : "";
  if (!lin) return "";
  for (const [id, pool] of Object.entries(ROUTE_POOLS)) if (pool.lineageStrict && pool.runner === runner && pool.family === lin) return id;
  return "";
}

const planAccounts = Object.values(PROVIDERS).flatMap(p => p.subAccounts ?? []).filter(s => s.billing === "plan");

// ACP can report a bare CLI id. The runner disambiguates Grok Build from metered OpenCode in that case.
export function isPlanBilledModel(model, provider) {
  const id = String(model ?? "").trim().toLowerCase();
  const pool = provider ? poolOfRun(provider, id) : registryRow(id)?.pool;
  return planAccounts.some(account => account.pool === pool || id.startsWith(account.prefix));
}

/** The family's display label ("GPT" for codex); the id itself when unknown. */
export function familyLabel(family) {
  return familyRow(family)?.label || String(family ?? "");
}

/** Route families (resolveRoute order entries / cap keys) of a family or family alias; [] when unknown. */
export function routesOfFamily(family) {
  return [...(familyRow(family)?.routes ?? [])];
}

/** normalizeProviderFamily's table: an exact other spelling -> provider id, and prefixes -> provider id. */
export function providerOfRouteName(raw) {
  for (const [id, p] of Object.entries(PROVIDERS)) {
    if (raw === id || (p.routeNames ?? []).includes(raw) || (p.routePrefixes ?? []).some((x) => raw.startsWith(x))) return id;
  }
  return "";
}

/**
 * A registered provider id or alias, exact only ("antigravity-cli", "agy", "antigravity"; a custom provider id too) -> the
 * provider id; "" otherwise. routePrefixes never match here: a prefix like "gemini-" spells models, so a model id before
 * a "/" ("gemini-4-neon/x") is not a provider head. This is the head of a "provider/model" id — the spelling
 * normalizeProviderFamily reads as the provider — and review-writer.mjs strips it (idea-2471) before deriving the
 * model's review family, so "agy/gpt-6.2-sol" resolves by its model, never by the provider's default family.
 */
export function providerOfAlias(raw) {
  const n = String(raw ?? "").trim().toLowerCase();
  if (!n) return "";
  // r5 (rn-165ac79591d4 L1): own-key read — "constructor" / "__proto__" (prototype keys) never resolve.
  if (Object.hasOwn(PROVIDERS, n)) return n;
  for (const [id, p] of Object.entries(PROVIDERS)) if ((p.routeNames ?? []).includes(n)) return id;
  return customProviders().has(n) ? n : "";
}

/** A cap/pool key that names a route pool ("antigravity-cli/claude-gpt", "agy-claude") -> the pool id; "" otherwise. */
export function poolOfKey(raw) {
  for (const [id, pool] of Object.entries(ROUTE_POOLS)) if (raw === id || pool.keys.includes(raw)) return id;
  return "";
}

export function normalizeProviderFamily(providerId) {
  let raw = String(providerId ?? "")
    .trim()
    .toLowerCase();
  // R10: the agy Claude/GPT pool row and suffixed agy Claude ids are agy-claude, never claude or antigravity-cli.
  if (poolOfKey(raw) === AGY_CLAUDE_FAMILY || AGY_CLAUDE_SUFFIXED_RE.test(raw)) return AGY_CLAUDE_FAMILY;
  raw = raw.split("/")[0].trim();
  if (!raw) return "";
  // B1: other spellings of a provider (anthropic, sonnet, claude-*, gemini, gemini-*, antigravity) come from the registry.
  return providerOfRouteName(raw) || raw;
}

const usageWorkflowFamilies = Object.entries(MODEL_FAMILIES).filter(([, family]) => family.workflow?.usageProviderAlias);
const usageWorkflowProviders = new Map(PROVIDER_IDS.flatMap(id => {
  const provider = PROVIDERS[id];
  return provider.usageWorkflow ? [id, ...provider.usageWorkflow.aliases].map(alias => [alias, provider]) : [];
}));

/** Workflow family for historical usage records, including their legacy aliases and bucket names. */
export function usageWorkflowFamily(provider, model) {
  const id = String(provider ?? "").toLowerCase();
  const configured = usageWorkflowProviders.get(id);
  const override = configured?.usageWorkflow.modelFamily;
  if (override?.[1].test(String(model ?? "").trim())) return override[0];
  const family = (configured ?? PROVIDERS[id])?.family;
  if (family) return MODEL_FAMILIES[family]?.workflow?.usageFamily ?? family;
  const alias = usageWorkflowFamilies.find(([, row]) => row.workflow.usageProviderAlias.test(id));
  return (alias?.[1].workflow.usageFamily ?? alias?.[0] ?? id) || null;
}

/** The direct provider row that receives usage for a historical workflow bucket. */
export function usageWorkflowDirectProvider(family) {
  const match = usageWorkflowFamilies.find(([id, row]) => (row.workflow.usageFamily ?? id) === family);
  return match?.[1].workflow.usageDirectProvider;
}

/** idea-705 cap kin: a cap key that is the same cap as a provider ("deepseek", "deepseek/x" -> "opencode"); "" otherwise. */
export function capAliasRoute(key) {
  const raw = String(key ?? "").trim().toLowerCase();
  if (!raw) return "";
  for (const [id, p] of Object.entries(PROVIDERS)) if ((p.capAliases ?? []).some((a) => raw.startsWith(a))) return id;
  return "";
}

/**
 * Cap kin table: provider -> [provider, ...capAliases] and alias -> [alias, provider]; cap-alias-pools: a family whose
 * route is a lineage-strict pool -> [family, ...its pools] and pool -> [pool, family] (qwen <-> opencode-qwen, llama <->
 * opencode-llama), so `vs cap add qwen` and a cap on the pool are the same cap both ways. Derived from MODEL_FAMILIES.routes
 * and ROUTE_POOLS for non-provider families. A runner shares a cap only with its explicit capPool or aliases.
 */
export const CAP_KIN_TABLE = (() => {
  const kin = Object.create(null);
  for (const [id, p] of Object.entries(PROVIDERS)) {
    for (const a of [...(p.capAliases ?? []), ...(p.capPool ? [p.capPool] : [])]) {
      kin[id] = [...(kin[id] ?? [id]), a];
      kin[a] = [a, id];
    }
  }
  const providerKin = new Set([...PROVIDER_IDS, ...Object.keys(kin)]); // a provider / cap alias keeps its own kin
  for (const [fam, f] of Object.entries(MODEL_FAMILIES)) {
    if (providerKin.has(fam)) continue;
    for (const r of f.routes ?? []) {
      const pool = ROUTE_POOLS[r];
      if (!pool?.lineageStrict || pool.family !== fam || providerKin.has(r) || kin[r]) continue;
      kin[fam] = [...(kin[fam] ?? [fam]), r];
      kin[r] = [r, fam];
    }
  }
  return Object.freeze(kin);
})();

/** Spawn feature values a provider always needs (A1: agy approvalPolicy skip); undefined when none. */
export function providerFeatureDefaults(provider) {
  const fv = PROVIDERS[provider]?.featureValues;
  return fv ? { ...fv } : undefined;
}

/** B6: the local route a model id runs on ("ollama/qwen3-coder:30b" -> { id: "ollama", ... }); null when none. */
export function localRouteOf(model, routes = LOCAL_MODEL_ROUTES) {
  const m = String(model ?? "").trim().toLowerCase();
  const id = m.includes("/") ? m.slice(0, m.indexOf("/")) : "";
  return id && Object.hasOwn(routes, id) ? { id, ...routes[id] } : null;
}

/**
 * B6: the opencode config (OPENCODE_CONFIG_CONTENT JSON object) that points opencode's `<route>` provider at the local
 * server for one model id: { provider: { ollama: { npm, name, options: { baseURL }, models: { "<tag>": { name } } } } }.
 * baseURL = env[baseUrlEnv] when set, else the route's default. null when the model is not on a local route. Pure.
 */
export function localRouteOpencodeConfig(model, env = {}) {
  const r = localRouteOf(model);
  if (!r) return null;
  const tag = String(model).trim().slice(r.id.length + 1);
  const baseURL = String(env?.[r.baseUrlEnv] ?? "").trim() || r.defaultBaseUrl;
  return { provider: { [r.id]: { npm: r.npm, name: r.label, options: { baseURL }, models: { [tag]: { name: tag } } } } };
}

/** Every concrete provider x model row (the unit test walks these). */
export function providerModelRows() {
  return PROVIDER_IDS.flatMap((provider) => PROVIDERS[provider].models
    .filter((r) => r.status !== "watch" && Object.hasOwn(MODEL_FAMILIES, r.family))
    .map((r) => ({ provider, model: r.id, family: r.family })));
}

/** Every model row with its provider attached, registry order: { id, provider, family, pool, priceRef, bestRoles, retireDate, status, source, ...optional }. */
export function modelRows() {
  return PROVIDER_IDS.flatMap((provider) => PROVIDERS[provider].models.map((r) => ({ provider, ...r })));
}
/** The row of an exact model id (case-insensitive); null when none. */
export function modelRowOf(id) {
  const row = rowsById.get(String(id ?? "").trim().toLowerCase());
  return row && row.status !== "watch" ? row : null; // watch rows are tracked, not routable
}
/** Confirmed usable context window (tokens) for a model id (accepts thinking suffixes via registryRow), or null when unknown. */
export function modelContextWindow(id) {
  const row = registryRow(id);
  if (!row || row.status === "watch") return null;
  const cw = row.contextWindow;
  return Number.isSafeInteger(cw) && cw > 0 ? cw : null;
}
/**
 * Shared context-window max resolver for both runner and roster usage projections.
 * Explicit finite max (including 0) passes through unchanged and suppresses registry fallback;
 * negative explicit values suppress fallback on tagged readings while matching base on untagged.
 * Omitted/null max falls back to the registry default for the reading's model only.
 */
export function resolveUsageContextMax(u) {
  if (!u || typeof u !== "object") return null;
  const model = typeof u.model === "string" && u.model.trim() ? u.model.trim() : null;
  if (u.contextMax != null) {
    if (!Number.isFinite(u.contextMax)) return null;
    if (u.contextMax >= 0) return u.contextMax;
    return model ? null : u.contextMax;
  }
  return model ? modelContextWindow(model) : null;
}
/** The row backing a model-ids.mjs constant ("GEMINI_TOP_MODEL"); throws when the registry lacks it (a build-time bug, not a runtime state). */
export function modelRowByKey(key) {
  const r = modelRows().find((x) => x.key === key);
  if (!r) throw new Error(`model registry has no row with key ${key}`);
  return r;
}
/** The model id behind a model-ids.mjs constant key. */
export const modelIdByKey = (key) => routeId(modelRowByKey(key));

/** idea-3138: roles whose first claude rung is Opus 5.6 (spawn-route pins it; the ladder itself stays role-agnostic). */
export const SPATIAL_ROLE_MODELS = Object.freeze({
  "ux-review": modelIdByKey("CLAUDE_OPUS_56_MODEL"), "art-director": modelIdByKey("CLAUDE_OPUS_56_MODEL"), "art-painter": modelIdByKey("CLAUDE_OPUS_56_MODEL"),
});

// idea-3138 fu2: roles that take 5-6 only when the spawn opts in with label vs.ui-phase=1 (normal stakes, see spawn-route.mjs).
export const UI_PHASE_LABEL = "vs.ui-phase";
export const UI_PHASE_ROLE_MODELS = Object.freeze({ implement: modelIdByKey("CLAUDE_OPUS_56_MODEL") });
export const isUiPhaseLabel = (v) => /^(1|true|yes)$/i.test(String(v ?? "").trim());

// Historical snapshots, independent of current routing and pack ordering.
export const LEGACY_COORDINATOR_DEFAULTS = deepFreeze([
  ["claude", ANTIGRAVITY_PROVIDER_ID, "opencode"],
  ["claude", ANTIGRAVITY_PROVIDER_ID, "codex", "opencode"],
  ["claude", ANTIGRAVITY_PROVIDER_ID],
]);

// Persisted default chains immediately before Codex joined these roles.
export const PRE_CODEX_ROLE_CHAINS = deepFreeze({
  lead: [ANTIGRAVITY_PROVIDER_ID, "claude"],
  brainstorm: [ANTIGRAVITY_PROVIDER_ID, "claude"],
  planner: ["claude", ANTIGRAVITY_PROVIDER_ID],
  "work-order": [OPENCODE_GO_POOL, "claude", ANTIGRAVITY_PROVIDER_ID],
  "ux-review": ["claude", ANTIGRAVITY_PROVIDER_ID],
  "pre-check": [OPENCODE_GO_POOL, ANTIGRAVITY_PROVIDER_ID, "claude"],
  "art-director": [ANTIGRAVITY_PROVIDER_ID, "claude"],
  "art-painter": ["claude", ANTIGRAVITY_PROVIDER_ID],
});

// Exact shipped orders before MODEL_RESEARCH_1216. Keep historical profile
// hops independent of changing scores and recognize persisted v2 defaults.
export const PRE_1216_ROLE_CHAINS = deepFreeze({
  ...Object.fromEntries(Object.entries(PRE_CODEX_ROLE_CHAINS).map(([key, order]) => [key, [...order, "codex"]])),
  implement: ["codex", OPENCODE_GO_POOL, "claude", ANTIGRAVITY_PROVIDER_ID],
  review: [ANTIGRAVITY_PROVIDER_ID, "claude", "codex", OPENCODE_GO_POOL],
});

export const PRE_GROK_REVIEW_CHAIN = Object.freeze([ANTIGRAVITY_PROVIDER_ID, "claude", OPENCODE_GO_POOL, "codex"]);
export const PRE_3109_LEAD_CHAIN = Object.freeze([ANTIGRAVITY_PROVIDER_ID, "codex", "claude"]);

// v1 mode source groups, in historical provider order. A group can include a saved-only alias
// before its shipped counterpart. Cross-role groups (such as UX and Art Director) copy the mode.
export const LEGACY_ROLE_MODE_NAMES = deepFreeze({
  planner: [["Planner - Sonnet"], ["Lead - Gemini"], ["Senior Reasoning - DSP"]],
  implement: [["Implement - Sonnet"], ["Implement - Gemini (trial)", "Lead - Gemini"], ["Work Order - DSP"]],
  "work-order": [["Work Order - DSP"], ["Implement - Sonnet"], ["Lead - Gemini"]],
  review: [["Review - Gemini"], ["Review - Sonnet"], ["Work Order - DSP"]],
  "ux-review": [["UX Reviewer - Opus"], ["Art Director - Gemini"]],
  "pre-check": [["Pre-check - Flash"], ["Check - Haiku"], ["Audit - DSF"]],
  "art-director": [["Art Director - Gemini"], ["Art Painter - Opus"], ["Work Order - DSP"]],
  "art-painter": [["Art Painter - Opus"], ["Art Director - Gemini"], ["Work Order - DSP"]],
});

// Shipped v1 worker profiles. Model keys identify both the model and its owning provider.
const PACK_WORKERS = [
  {
    id: "agent_profile_mvudgq9z_vbjndxtxxfg",
    name: "Spec - Opus",
    icon: "fileText",
    color: "indigo",
    modelKey: "CLAUDE_OPUS_MODEL",
    modeId: "auto",
    thinkingOptionId: "medium",
  },
  {
    id: "agent_profile_mvudhaxu_z0e5uc53htl",
    name: "Planner - Sonnet",
    icon: "compass",
    color: "emerald",
    modelKey: "CLAUDE_SONNET_MODEL",
    modeId: "auto",
    thinkingOptionId: "medium",
  },
  {
    id: "agent_profile_mut1e4lx_us7pdrypi8q",
    name: "Implement - Sonnet",
    mcpExtras: ["playwright"],
    icon: "terminal",
    color: "orange",
    modelKey: "CLAUDE_SONNET_MODEL",
    modeId: "auto",
    thinkingOptionId: "medium",
  },
  {
    id: "agent_profile_mut1ermy_d30l6lq8qeh",
    name: "Implement - Opus",
    mcpExtras: ["playwright"],
    icon: "terminal",
    color: "orange",
    modelKey: "CLAUDE_OPUS_MODEL",
    modeId: "auto",
    thinkingOptionId: "medium",
  },
  {
    id: "agent_profile_mvudibrj_5i1m1t2onb9",
    name: "Work Order - DSP",
    icon: "terminal",
    color: "blue",
    modelKey: "DEEPSEEK_TOP_MODEL",
    modeId: "build",
    thinkingOptionId: "high",
    featureValues: {
      auto_accept: true,
    },
  },
  {
    id: "agent_profile_mut1pwtx_5vn0k6kykj",
    name: "Mechanical - DSF",
    icon: "wrench",
    color: "blue",
    modelKey: "DEEPSEEK_CHEAP_MODEL",
    modeId: "build",
    thinkingOptionId: "default",
    featureValues: {
      auto_accept: true,
    },
  },
  {
    id: "agent_profile_mut1qpl3_5g9byvuwmd",
    name: "Audit - DSF",
    icon: "fileText",
    color: "blue",
    modelKey: "DEEPSEEK_CHEAP_MODEL",
    modeId: "plan",
    thinkingOptionId: "default",
    featureValues: {
      auto_accept: true,
    },
  },
  {
    id: "agent_profile_mut1flqr_vtuwucehsdk",
    name: "Review - Sonnet",
    mcpExtras: ["playwright"],
    icon: "search",
    color: "orange",
    modelKey: "CLAUDE_SONNET_MODEL",
    modeId: "auto",
    thinkingOptionId: "medium",
  },
  {
    id: "agent_profile_mvdsk3gf_8xrqtncy3ly",
    name: "Review - Gemini",
    mcpExtras: ["playwright"],
    icon: "search",
    color: "emerald",
    modelKey: "GEMINI_TOP_MODEL",
    modeId: "default",
    thinkingOptionId: "medium",
    featureValues: {
      approvalPolicy: "skip",
    },
  },
  {
    id: "agent_profile_mvwio5b4_e8sm15468n",
    name: "Check - Haiku",
    modelKey: "CLAUDE_HAIKU_MODEL",
    modeId: "auto",
    thinkingOptionId: "low",
  },
  {
    id: "agent_profile_mvudk4px_3gkch41gmqx",
    name: "Pre-check - Flash",
    icon: "search",
    color: "emerald",
    modelId: "gemini-4-hydrogen",
    modeId: "default",
    thinkingOptionId: "low",
    featureValues: {
      approvalPolicy: "skip",
    },
  },
  {
    id: "agent_profile_mvudixp2_tgnpgduunt",
    name: "Scout - Flash",
    icon: "search",
    color: "emerald",
    modelKey: "GEMINI_CHEAP_MODEL",
    modeId: "plan",
    thinkingOptionId: "medium",
    featureValues: {
      approvalPolicy: "skip",
    },
  },
  {
    id: "agent_profile_mvso6xcl_hk9afi1fz2r",
    name: "Art Director - Gemini",
    mcpExtras: ["playwright"],
    icon: "palette",
    color: "emerald",
    modelKey: "GEMINI_TOP_MODEL",
    modeId: "accept-edits",
    thinkingOptionId: "medium",
    featureValues: {
      approvalPolicy: "skip",
      sandbox: "off",
      shareMcp: "off",
    },
  },
  {
    id: "agent_profile_mvwjrb2k_enr1rgj8hg5",
    name: "Art Painter - Opus",
    mcpExtras: ["playwright"],
    modelKey: "CLAUDE_OPUS_MODEL",
    modeId: "auto",
    thinkingOptionId: "medium",
  },
  {
    id: "agent_profile_mvubmm57_98bxdnpwdc8",
    name: "Senior Reasoning - DSP",
    icon: "brain",
    color: "sky",
    modelKey: "DEEPSEEK_TOP_MODEL",
    modeId: "build",
    thinkingOptionId: "high",
  },
  {
    id: "agent_profile_muxrvw01_ux0reviewer",
    name: "UX Reviewer - Opus",
    mcpExtras: ["playwright"],
    icon: "search",
    color: "emerald",
    modelKey: "CLAUDE_OPUS_MODEL",
    modeId: "auto",
    thinkingOptionId: "medium",
  },
];

const packModelRows = new Map(registry.filter(row => row.key).map(row => [row.key, row]));
export const PACK_WORKER_PROFILES = deepFreeze(PACK_WORKERS.flatMap(({ modelKey, modelId, ...profile }) => {
  const row = modelKey ? packModelRows.get(modelKey) : registryRow(modelId);
  return row ? [{ ...profile, role: "worker", provider: row.provider, model: routeId(row) }] : [];
}));

// Standalone failover (before profiles.mjs registers the full pack) has its own historical order and effort defaults.
const FALLBACK_WORKERS = [
  "Spec - Opus",
  "Planner - Sonnet",
  "Implement - Sonnet",
  "Implement - Opus",
  "Review - Sonnet",
  "Review - Gemini",
  "Check - Haiku",
  "Pre-check - Flash",
  "Art Director - Gemini",
  "Art Painter - Opus",
  "Work Order - DSP",
  "Mechanical - DSF",
  "Audit - DSF",
  "Senior Reasoning - DSP",
];
const fallbackEffort = { "Mechanical - DSF": "medium", "Audit - DSF": "medium" };
const packWorkersByName = new Map(PACK_WORKER_PROFILES.map(profile => [profile.name, profile]));
export const PACK_FALLBACK_PROFILES = deepFreeze(FALLBACK_WORKERS.flatMap(name => {
  const profile = packWorkersByName.get(name);
  if (!profile) return [];
  const { role, provider, model, modeId, thinkingOptionId } = profile;
  const featureValues = PROVIDERS[provider].featureValues;
  return [{
    name, role, provider, model, modeId,
    thinkingOptionId: fallbackEffort[name] ?? thinkingOptionId,
    ...(featureValues ? { featureValues: { ...featureValues, ...profile.featureValues } } : {}),
  }];
}));

const ISO_TIMESTAMP = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
function workaroundStart(marker) {
  if (!marker || typeof marker !== "object" || Array.isArray(marker) ||
      typeof marker.for !== "string" || !marker.for.trim() || typeof marker.since !== "string") return NaN;
  const date = ISO_TIMESTAMP.exec(marker.since)?.[1];
  if (!date) return NaN;
  const day = new Date(date);
  if (!Number.isFinite(+day) || day.toISOString().slice(0, 10) !== date) return NaN;
  return Date.parse(marker.since);
}

export function isWorkaroundOverdue(row, now = Date.now()) {
  return now - workaroundStart(row?.workaround) > 48 * 3600_000;
}

// The registry is also imported by the browser. Only the Node validator reads the source.
function readModelIdsSource() {
  if (typeof process === "undefined") return "";
  return process.getBuiltinModule?.("node:fs")?.readFileSync(new URL("./model-ids.mjs", import.meta.url), "utf8") ?? "";
}

// Validation runs on demand in Node. Load the router's config reader after this registry
// has initialized, since provider-failover also imports the registry.
function configuredDisabledProviders() {
  if (typeof process === "undefined") return [];
  const createRequire = process.getBuiltinModule?.("node:module")?.createRequire;
  return createRequire ? createRequire(import.meta.url)("./provider-failover.mjs").readDisabledList() : [];
}

// Only validation reads research. Restrict paths to the tracked research
// series, and check an exact model token in the first cell of a table row.
// A line number alone could silently drift to another model after an edit.
function scoreAnchorMatches(row, files, source = row.scoreSource) {
  const match = typeof source === "string" &&
    /^(docs\/lanes\/(?:usage\/MODEL_RESEARCH_\d{4}[A-Z]?|model-agnostic-ops\/(?:GO_BAKEOFF_\d{4}|ROLE_FIT_MAP))\.md)#L([1-9]\d*)$/.exec(source);
  if (!match) return false;
  const [, path, line] = match;
  if (!files.has(path)) {
    try {
      const fs = process.getBuiltinModule("node:fs");
      files.set(path, fs.readFileSync(new URL("../" + path, import.meta.url), "utf8").split(/\r?\n/));
    } catch {
      files.set(path, []);
    }
  }
  const cell = /^\s*\|([^|]+)\|/.exec(files.get(path)[Number(line) - 1])?.[1];
  return !!cell?.split(/[\s`*(),]+/).some(token => token === row.id || token === routeId(row));
}

function validScore(entry) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
  const { score, basis, n, asOf } = entry;
  return Number.isFinite(score) && score >= 0 && score <= 100
    && Number.isSafeInteger(n) && (basis === "web" ? n === 0 : basis === "measured" && n >= 20)
    && typeof asOf === "string" && /^\d{4}-\d{2}-\d{2}$/.test(asOf)
    && Number.isFinite(Date.parse(asOf)) && new Date(asOf).toISOString().slice(0, 10) === asOf;
}

function validateScores(row, bad, files, now, warn) {
  const scoped = Object.hasOwn(row, "measuredScores") || Object.hasOwn(row, "webScoreSource")
    || Object.hasOwn(row, "implementNormalMid");
  if (!scoped && !Object.hasOwn(row, "roleScores") && !Object.hasOwn(row, "scoreSource")) return;
  const scores = row.roleScores;
  if (!scoreAnchorMatches(row, files)) bad.push(row.id + ": scoreSource must point to its research table row");
  if (!scores || typeof scores !== "object" || Array.isArray(scores) || !Object.keys(scores).length) {
    bad.push(row.id + ": roleScores must be a non-empty role map");
    return;
  }
  if (scoped) {
    if (!row.webScoreSource || row.webScoreSource === row.scoreSource || !scoreAnchorMatches(row, files, row.webScoreSource)) {
      bad.push(row.id + ": webScoreSource must point to its distinct web evidence row");
    }
    const map = row.measuredScores;
    const cells = map && typeof map === "object" && !Array.isArray(map) ? Object.entries(map) : [];
    if (!cells.length) bad.push(row.id + ": measuredScores must be a non-empty cell map");
    for (const [key, entry] of cells) {
      const at = row.id + " measuredScores." + key;
      const parts = key.split("|");
      const [role, stakes, tier] = parts;
      if (parts.length !== 3 || !validScoreCell(role, stakes, tier)) {
        bad.push(at + ": expected role|stakes|tier");
      } else if (scores[role]?.basis !== "web") {
        bad.push(at + ": requires a web prior for this role");
      }
      if (!validScore(entry) || entry.basis !== "measured") {
        bad.push(at + ": expected measured score 0..100 with n>=20 and a valid asOf date");
      } else if (Math.floor((now - Date.parse(entry.asOf)) / 86400000) > 30) {
        warn(at + ": stale research asOf " + entry.asOf);
      }
    }
  }
  for (const [role, entry] of Object.entries(scores)) {
    const at = row.id + " roleScores." + role;
    if (!ROLE_KEYS.includes(role) || (row.status === "active" && !row.bestRoles?.some?.(b => b && fits(b, role)))) {
      bad.push(at + ": unknown or unsupported role");
    }
    if (!validScore(entry)) bad.push(at + ": expected score 0..100, web n=0 or measured n>=20 and a valid asOf date");
    else if (Math.floor((now - Date.parse(entry.asOf)) / 86400000) > 30) warn(at + ": stale research asOf " + entry.asOf);
  }
}

// Count lineages, not runners or alternate routes to the same family.
// An explicit familyExclusions[role][family] rationale waives the breadth
// expectation only. It never lowers the two-family minimum or changes routing.
function validateCoverage(rows, ladder, chains, disabled, routingModes, familyExclusions, bad) {
  const enabled = row => row.status === "active" && !isRegionGated(row)
    && ![row.pool, row.provider, ROUTE_POOLS[row.pool]?.direct].some(id => disabled.has(id))
    && (!disabled.has(row.family) || Boolean(PROVIDERS[row.family]?.capPool))
    && routingMode(row.pool, routeId(row), routingModes) === "active";
  const active = rows.filter(enabled);
  const expected = new Set(active.filter(r => MODEL_FAMILIES[r.family]?.expectAllRoles).map(r => r.family));
  for (const role of ROLE_KEYS) {
    const tier = ROLE_TIERS[role];
    const families = new Set(active.filter(row => chains[role]?.includes(row.pool)
      && Array.isArray(row.bestRoles) && rungFit(row, tier, role)
      && rungModels(ladder[row.pool]?.[tier]).some(rung => rung.model === routeId(row))).map(r => r.family));
    if (families.size < 2) bad.push(role + ": fewer than two enabled families on " + tier);
    for (const family of expected) {
      const reason = familyExclusions?.[role]?.[family];
      if (!families.has(family) && !(typeof reason === "string" && reason.trim())) {
        bad.push(role + ": missing enabled family " + family + " without a documented exclusion");
      }
    }
  }
}

function isUnverifiedGrokPool(pool) {
  return pool === OPENCODE_XAI_POOL || pool === GROK_SUB_POOL;
}

/**
 * Shape check of the model registry: [] when sound, else one message per problem. `priceFor` (runner/adapters/pricing.mjs) is
 * passed in (avoid importing the adapter back into the registry). Rules: ids unique; status valid; every active/trial row has a pool
 * (a provider id or ROUTE_POOLS id), a family (MODEL_FAMILIES key) and a priceRef that priceFor resolves or "plan"; a trial
 * row has no bestRoles (never a ladder slot). Privacy flags can force a row off, and replacedBy must name
 * an active or trial target on an enabled provider. Validate the actual ladder and chains independently. retireDate is YYYY-MM-DD or null; bestRoles entries are { role, stakes, thinking }.
 */
export function validateModelRegistry({
  priceFor, rows = modelRows(), ladder = DEFAULT_TIER_LADDER, chains = ROLE_PROVIDER_CHAINS,
  tiers = TIER_PROVIDER_CHAINS, modelIdsSource = readModelIdsSource(), disabledProviders = configuredDisabledProviders(),
  routingModes = {}, familyExclusions = {}, now = Date.now(), warn = console.warn,
} = {}) {
  const disabled = new Set(disabledProviders.map((id) => String(id).trim().toLowerCase()));
  const bad = [];
  const files = new Map();
  const seen = new Set();
  for (const r of rows) {
    validateScores(r, bad, files, now, warn);
    const at = `${r.provider}/${r.id}`;
    const id = String(r.id ?? "").toLowerCase();
    if (!id) { bad.push(`${at}: empty id`); continue; }
    for (const key of new Set([id, String(routeId(r)).toLowerCase()])) {
      if (seen.has(key)) bad.push(at + ": duplicate id " + key);
      seen.add(key);
    }
    if (!MODEL_STATUSES.includes(r.status)) bad.push(`${at}: status ${JSON.stringify(r.status)} not one of ${MODEL_STATUSES.join("|")}`);
    if (Object.hasOwn(r, "goMonthlyCap") && !(Number.isFinite(r.goMonthlyCap) && r.goMonthlyCap > 0)) bad.push(at + ": invalid goMonthlyCap");
    if (Object.hasOwn(r, "contextWindow") && !(Number.isSafeInteger(r.contextWindow) && r.contextWindow > 0)) bad.push(at + ": contextWindow must be a positive integer");
    if (Object.hasOwn(r, "peakBands") && (!Array.isArray(r.peakBands) || !r.peakBands.length || r.peakBands.some(b =>
      !Array.isArray(b?.days) || !b.days.length || b.days.some(d => !Number.isInteger(d) || d < 0 || d > 6)
      || !Number.isInteger(b.startUtcHour) || !Number.isInteger(b.endUtcHour)
      || b.startUtcHour < 0 || b.endUtcHour > 24 || b.startUtcHour >= b.endUtcHour
      || !Number.isFinite(b.multiplier) || b.multiplier <= 0))) bad.push(at + ": invalid peakBands");
    for (const field of ["training", "zdr", "privacyUnverified", "spillLast"]) {
      if (Object.hasOwn(r, field) && typeof r[field] !== "boolean") bad.push(`${at}: ${field} must be boolean`);
    }
    const approvedGrokReview = r.status === "active" && r.pool === GROK_SUB_POOL
      && r.id === GROK_SUB_PREFIX + "grok-4.7" && r.routeId === "grok-4.7" && r.provider === "grok" && r.family === "grok"
      && typeof r.privacyDecision === "string" && !!r.privacyDecision.trim()
      && Array.isArray(r.bestRoles) && r.bestRoles.length > 0 && r.bestRoles.every(fit => fit?.role === "review");
    if (r.privacyUnverified === true && r.status === "active" && !approvedGrokReview) {
      bad.push(`${at}: privacyUnverified rows cannot be active`);
    }
    const unverifiedTrial = isUnverifiedGrokPool(r.pool) && id.startsWith(ROUTE_POOLS[r.pool].modelPrefix) &&
      r.privacyUnverified === true && ["trial", "watch"].includes(r.status);
    if ((r.training === true || (r.zdr === false && !unverifiedTrial && !approvedGrokReview)) && r.status !== "off") {
      bad.push(`${at}: training or non-ZDR rows must be off`);
    }
    if (Object.hasOwn(r, "replacedBy")) {
      const replacementId = typeof r.replacedBy === "string" ? r.replacedBy.trim().toLowerCase() : "";
      const target = replacementId && (rows.find((row) => row.key === r.replacedBy)
        ?? rows.find((row) => [row.id, routeId(row)].some((id) => String(id).toLowerCase() === replacementId)));
      if (!target) bad.push(`${at}: replacedBy target ${r.replacedBy} does not exist`);
      else if (target.status !== "active" && target.status !== "trial") bad.push(`${at}: replacedBy target ${r.replacedBy} must be active or trial`);
      else if (disabled.has(target.provider)) bad.push(`${at}: replacedBy target ${r.replacedBy} belongs to disabled provider ${target.provider}`);
    }
    if (r.retireDate !== null && !/^\d{4}-\d{2}-\d{2}$/.test(String(r.retireDate))) bad.push(`${at}: retireDate must be YYYY-MM-DD or null`);
    if (!Array.isArray(r.bestRoles) || r.bestRoles.some((b) => !b || typeof b.role !== "string" || typeof b.stakes !== "string" || !("thinking" in b))) bad.push(`${at}: bestRoles must be [{role, stakes, thinking}]`);
    if (!String(r.source ?? "").trim()) bad.push(`${at}: source note missing`);
    if (Object.hasOwn(r, "workaround") && !Number.isFinite(workaroundStart(r.workaround))) {
      bad.push(`${at}: workaround needs a non-empty for and a valid ISO since timestamp`);
    }
    if (isRegionGated(r) && (r.status === "active" || r.status === "trial" || r.bestRoles?.length)) {
      bad.push(`${at}: region-gated row cannot be active, trial, or have a ladder slot (bestRoles)`);
    }
    if (r.pool === GROK_SUB_POOL && Array.isArray(r.bestRoles)) {
      for (const fit of r.bestRoles) {
        if (!Object.hasOwn(PROVIDERS.grok.roleModes, fit?.role)) bad.push(at + ": unsupported Grok Build role");
        if (["top", "tierA-security", "tierA-invariant"].includes(fit?.stakes)
            && modelLineOf("grok", id) !== MODEL_FAMILIES.grok.strongest) bad.push(at + ": only the strongest Grok Build line can review at Tier A");
      }
    }
    if (r.status === "watch") { // owner 12-12 2:48 PM ET: a model we track but don't subscribe to; never spawned, never routed
      if (!r.family) bad.push(`${at}: watch row needs a family`);
      if (r.bestRoles?.length) bad.push(`${at}: watch row has a ladder slot (bestRoles)`);
    }
    if (r.status === "off" && r.bestRoles?.length) bad.push(at + ": off row has a ladder slot (bestRoles)");
    if (r.status === "trial" && r.bestRoles?.length) bad.push(`${at}: trial row has a ladder slot (bestRoles)`);
    if (r.status === "active" || r.status === "trial") {
      if (!r.pool || !(PROVIDERS[r.pool] || ROUTE_POOLS[r.pool])) bad.push(`${at}: pool ${JSON.stringify(r.pool)} is not a provider or route pool`);
      if (!r.family || !MODEL_FAMILIES[r.family]) bad.push(`${at}: family ${JSON.stringify(r.family)} is not a model family`);
      if (r.priceRef !== "plan" && !(typeof priceFor === "function" && priceFor(r.priceRef))) bad.push(`${at}: priceRef ${JSON.stringify(r.priceRef)} neither resolves via priceFor nor is "plan"`);
    }
  }
  const lines = modelIdsSource.split(/\r?\n/);
  for (const [index, line] of lines.entries()) {
    const comment = /^\s*(?:export const \w+ = modelIdByKey\(["'][^"']+["']\);?\s*)?\/\/\s*workaround:\s*(.*)$/i.exec(line);
    if (!comment) continue;
    // Either name the key in the comment or place it immediately above the constant it describes.
    const key = /^([A-Z][A-Z0-9_]*)\b/.exec(comment[1])?.[1]
      ?? /^\s*export const (\w+) = modelIdByKey\(["']\1["']\)/.exec(line)?.[1]
      ?? /^\s*export const (\w+) = modelIdByKey\(["']\1["']\)/.exec(lines[index + 1] ?? "")?.[1];
    if (!key || !rows.some((row) => row.key === key && Number.isFinite(workaroundStart(row.workaround)))) {
      bad.push(`model-ids.mjs:${index + 1}: workaround comment needs a matching registry marker`);
    }
  }
  const slots = new Map();
  for (const [pool, rungs] of Object.entries(ladder)) {
    for (const [tier, head] of Object.entries(rungs)) for (const rung of rungModels(head)) {
      const row = rows.find(r => routeId(r) === rung.model && r.pool === pool);
      const eligible = !isRegionGated(row) && row?.status === "active" && Array.isArray(row.bestRoles) && row.bestRoles.filter(b => b && fitsTier(row, b, tier));
      if (!eligible?.length) bad.push(pool + "/" + tier + ": no active ladder slot for " + rung.model);
      else slots.set(pool, [...(slots.get(pool) ?? []), ...eligible]);
    }
  }
  for (const [role, pools] of Object.entries(chains)) for (const pool of pools) {
    if (role === "review" && !ladder[pool] && rows.some(row => row.pool === pool && trialReviewPool(row))) continue;
    if (!slots.get(pool)?.some(b => fits(b, role))) bad.push(role + ": no active role slot for " + pool);
  }
  for (const [tier, pools] of Object.entries(tiers)) for (const pool of pools) {
    if (!slots.get(pool)?.some(b => b.stakes === tier)) bad.push(tier + ": no active tier slot for " + pool);
  }
  // Existing row-only validators explicitly supply empty routing tables.
  if (Object.keys(ladder).length || Object.keys(chains).length) {
    validateCoverage(rows, ladder, chains, disabled, routingModes, familyExclusions, bad);
  }
  return bad;
}
