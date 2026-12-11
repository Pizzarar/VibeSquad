// Provider/family registry (B1, docs/PLAN_MODEL_AGNOSTIC_1211.md, PLAN_ANY_PROVIDER ruling "the provider list is data"):
// the ONE table of providers (id -> CLI, adapter, label, model rows, modes), model families (review family = model
// lineage, not the CLI: Claude on agy is `claude`, DeepSeek on opencode is `deepseek`, GPT on codex is `codex`) and the
// role/tier provider chains. Everything else reads it: providers-catalog.mjs (probe commands, labels, listed models,
// modes; it re-exports this module), review-writer.mjs (REVIEW_FAMILIES, reviewFamilyOf, routeFamiliesOf),
// provider-failover.mjs (ROLE/TIER chains, normalizeProviderFamily, cap kin), role-route.mjs, profiles.mjs, agent-duties.ts.
// A leaf module (imports model-ids.mjs only) so provider-failover.mjs and review-writer.mjs can read it without an import
// cycle through providers-catalog.mjs (which imports profiles.mjs -> provider-failover.mjs).
import {
  AGY_CLAUDE_FAMILY,
  AGY_CLAUDE_MID_MODEL,
  AGY_CLAUDE_TOP_MODEL,
  DEEPSEEK_CHEAP_MODEL,
  DEEPSEEK_TOP_MODEL,
  GEMINI_CARBON_MODEL,
  GEMINI_CHEAP_MODEL,
  GEMINI_TOP_MODEL,
} from "./model-ids.mjs";

function deepFreeze(o) {
  if (o && typeof o === "object" && !(o instanceof RegExp) && !Object.isFrozen(o)) {
    for (const v of Object.values(o)) deepFreeze(v);
    Object.freeze(o);
  }
  return o;
}

/**
 * Model families (review families): who trained the model. `match` claims a bare model id (a "vendor/model" id is matched
 * as written, so "deepseek/deepseek-v4-pro" is DeepSeek). `routes` = the route families (resolveRoute order entries / cap
 * keys) that run this family's models. `aliases` = other names read as this family (old records and labels).
 * Order matters only for the order of REVIEW_FAMILIES.
 */
export const MODEL_FAMILIES = deepFreeze({
  claude: {
    label: "Claude",
    match: /^(?:claude(?:$|-)|(?:sonnet|opus|haiku|fable)(?:$|[-_.\d]))/,
    routes: ["claude", AGY_CLAUDE_FAMILY],
    // B3 cross-line (idea-1798/2217): model lines told apart; reviewLines = the lines a self-review needs all of (Fable never
    // rides a ladder rung); weakest = the review line tierA drops. At tierA a reviewer must be on a tierA review line or a
    // tierAArms line (rn-f91a6592780e M1): Fable kept its pre-B3 tierA grant (it is stronger than every rung).
    lines: ["opus", "sonnet", "haiku", "fable"],
    reviewLines: ["opus", "sonnet", "haiku"],
    weakest: "haiku",
    tierAArms: ["fable"],
  },
  gemini: {
    label: "Gemini",
    match: /^gemini(?:$|-)/,
    routes: ["antigravity-cli"],
    aliases: ["google"],
    // Carbon is an arm, not a ladder rung (like Fable); argon = the retired top line (records before N1).
    lines: ["neon", "flash", "carbon", "argon"],
    reviewLines: ["neon", "flash"],
    weakest: "flash",
  },
  // The old review-family string `opencode` (records and writer labels before B1) reads as deepseek.
  deepseek: {
    label: "DeepSeek",
    match: /^deepseek/,
    routes: ["opencode"],
    aliases: ["opencode"],
    lines: ["pro", "flash"],
    reviewLines: ["pro", "flash"],
    weakest: "flash",
  },
  codex: {
    label: "GPT",
    match: /^(?:gpt|codex)(?:$|[-_.\d])/,
    routes: ["codex"],
    aliases: ["openai"],
    // A GPT id with no line token ("gpt-5.4") is the main line; pro / mini / nano are their own lines.
    lines: ["pro", "main", "mini", "nano"],
    defaultLine: "main",
    reviewLines: ["pro", "main", "mini"],
    weakest: "mini",
  },
  // B6 adds their model rows (opencode) and route families; until then they resolve from a model id only. No lines yet:
  // a Qwen/Llama-written scope never gets a cross-line review (fail closed: it waits).
  qwen: { label: "Qwen", match: /^qwen/, routes: [] },
  llama: { label: "Llama", match: /^llama/, routes: [] },
});

/**
 * Providers: id -> { cli (binary probed with --version), adapter (runner adapter), label, family (the family of a bare
 * provider id / an unknown model on a one-family provider), models (rows: id -> family; a row with a `label` is listed
 * in the catalog's model picker), modes ([id, label, description]), listModels (args of a cheap model-list command),
 * routeNames / routePrefixes (other spellings normalizeProviderFamily reads as this provider), capAliases (cap keys that
 * are the same cap as this provider, idea-705), featureValues (spawn defaults the provider always needs) }.
 * Order = probe order in the catalog.
 */
export const PROVIDERS = deepFreeze({
  claude: {
    cli: "claude",
    adapter: "claude",
    label: "Claude",
    family: "claude",
    routeNames: ["anthropic", "sonnet", "opus", "haiku"],
    routePrefixes: ["claude-"],
    models: [
      { id: "claude-opus-5-5", label: "Opus 5.5", family: "claude" },
      { id: "claude-sonnet-5-5", label: "Sonnet 5.5", family: "claude" },
      { id: "claude-haiku-5-5", label: "Haiku 5.5", family: "claude" },
      { id: "claude-fable-5-1", label: "Fable 5.1", family: "claude" },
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
    cli: "codex-acp", // B5 7a: probe the ACP adapter we launch (Zed codex-acp bin), not the bare `codex` CLI
    adapter: "acp",
    label: "Codex",
    family: "codex",
    models: [{ id: "gpt-5.4", family: "codex" }], // the id the UI model list offers (census 3; unverified live)
    modes: [["default", "Default", ""]],
  },
  "antigravity-cli": {
    cli: "agy",
    adapter: "acp",
    label: "Antigravity (Gemini)",
    family: "gemini",
    routeNames: ["antigravity", "gemini"],
    routePrefixes: ["gemini-"],
    listModels: ["models"],
    // A1: Antigravity must never wait on a permission prompt.
    featureValues: { approvalPolicy: "skip" },
    // The claude-gpt pool's GPT ids have no row: reviewFamilyOf stays "" (pinned by test/review-writer-family); B3: a writer run on it counts as codex by lineage and blocks cross-line grants (writerFamiliesOfRun).
    models: [
      { id: GEMINI_TOP_MODEL, family: "gemini" },
      { id: GEMINI_CARBON_MODEL, family: "gemini" },
      { id: GEMINI_CHEAP_MODEL, family: "gemini" },
      { id: AGY_CLAUDE_TOP_MODEL, family: "claude" },
      { id: AGY_CLAUDE_MID_MODEL, family: "claude" },
    ],
    modes: [
      ["default", "Default", ""],
      ["accept-edits", "Accept edits", ""],
    ],
  },
  opencode: {
    cli: "opencode",
    adapter: "acp",
    label: "OpenCode",
    family: "deepseek",
    capAliases: ["deepseek"],
    models: [
      { id: DEEPSEEK_TOP_MODEL, family: "deepseek" },
      { id: DEEPSEEK_CHEAP_MODEL, family: "deepseek" },
      { id: "deepseek/deepseek-v4-flash", family: "deepseek" },
    ],
    modes: [["default", "Default", ""]],
  },
});

/**
 * Route families that are a pool, not a provider id (R10): a runner provider serving another family's models under its
 * own cap key. `runner` = the provider that runs it, `family` = its model family, `direct` = the provider route it sits
 * just before in a worker walk (and yields to when every family is capped), `keys` = cap/pool keys read as this pool.
 */
export const ROUTE_POOLS = deepFreeze({
  [AGY_CLAUDE_FAMILY]: { runner: "antigravity-cli", family: "claude", direct: "claude", keys: ["antigravity-cli/claude-gpt"] },
});

// Role failover chains (R1, docs/PLAN_PER_ROLES_LADDER_1125.md): role key -> provider families in hop order, the most
// capable provider for that role first. The one source for server/role-route.mjs ROLE_TABLE.providers (re-exported by
// provider-failover.mjs); a role spawn walks it on cap/quota and the tier ladder picks each hop's model.
export const ROLE_PROVIDER_CHAINS = deepFreeze({
  lead: ["claude", "antigravity-cli", "opencode"],
  brainstorm: ["claude", "antigravity-cli", "opencode"],
  planner: ["claude", "antigravity-cli", "opencode"],
  implement: ["claude", "antigravity-cli", "opencode"],
  "work-order": ["opencode", "claude", "antigravity-cli"],
  review: ["antigravity-cli", "claude", "opencode"],
  // R1 fu (@per, UX_REVIEW_PER_R1A owner decision 2): the UX gate. Opus first, then Gemini Neon; no DeepSeek (it never
  // judged UI and can't see screenshots).
  "ux-review": ["claude", "antigravity-cli"],
  "pre-check": ["antigravity-cli", "claude", "opencode"],
  "art-director": ["antigravity-cli", "claude", "opencode"],
  "art-painter": ["claude", "antigravity-cli", "opencode"],
});

// Tier walk orders (A2 idea-986, PLAN_PER_ROLES_LADDER_1125 Amend 11-25 Per3): a tier listed here re-orders every role's
// chain above when stakes force that tier. stakes=mechanical (tier cheap) tries Gemini Flash, then Claude Haiku, and
// DeepSeek last, so opencode only runs when both others are capped. Only the role's own families are walked (a stored
// role without opencode stays without it). Tiers not listed (top, mid) keep the role's order. Old names: unaffected.
export const TIER_PROVIDER_CHAINS = deepFreeze({
  cheap: ["antigravity-cli", "claude", "opencode"],
});

// ------------------------------------------------------------------------------------------------ derived lookups

/** Every review family, registry order. */
export const REVIEW_FAMILY_IDS = Object.freeze(Object.keys(MODEL_FAMILIES));
export const PROVIDER_IDS = Object.freeze(Object.keys(PROVIDERS));

const FAMILY_BY_NAME = (() => {
  const m = new Map();
  for (const [id, f] of Object.entries(MODEL_FAMILIES)) {
    m.set(id, id);
    for (const a of f.aliases ?? []) if (!m.has(a)) m.set(a, id);
  }
  return m;
})();

/** A family name or alias -> the family id ("opencode" -> "deepseek", "google" -> "gemini"); "" when unknown. */
export function canonicalFamily(name) {
  return FAMILY_BY_NAME.get(String(name ?? "").trim().toLowerCase()) ?? "";
}

/** The family a model id belongs to by lineage alone ("claude-opus-5-5", "fable", "deepseek/x", "gpt-5.5"); "" unknown. */
export function lineageOfModel(model) {
  const m = String(model ?? "").trim().toLowerCase();
  if (!m) return "";
  for (const [id, f] of Object.entries(MODEL_FAMILIES)) if (f.match.test(m)) return id;
  return "";
}

/** Families a provider (or route pool) serves, from its model rows (plus its own family). */
export function servedFamilies(providerOrPool) {
  const pool = ROUTE_POOLS[providerOrPool];
  if (pool) return [pool.family];
  const p = PROVIDERS[providerOrPool];
  if (!p) return [];
  return [...new Set([p.family, ...p.models.map((r) => r.family)])];
}

/**
 * Model family of a run on a registry provider (or route pool): a bare provider = its own family; a model whose lineage
 * the provider serves = that family; a model of a lineage the provider has no row for = "" (agy's GPT pool); an unknown
 * model id = the provider's family when it serves one family only, else "". "" for an unknown provider.
 * B3: "" = unknown, never "some other family": review-writer.mjs writerFamiliesOfRun fails closed on a writer run with ""
 * (its lineage, else every family its provider serves, and no cross-line grant), and a Review landing on "" is refused.
 */
export function familyOfProviderModel(provider, model = "") {
  const pool = ROUTE_POOLS[provider];
  if (pool) return pool.family;
  const p = PROVIDERS[provider];
  if (!p) return "";
  if (!String(model ?? "").trim()) return p.family;
  const served = servedFamilies(provider);
  const lin = lineageOfModel(model);
  if (lin) return served.includes(lin) ? lin : "";
  return served.length === 1 ? p.family : "";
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
  const hit = new RegExp(`(?:^|[^a-z])(${f.lines.join("|")})(?=$|[^a-z])`).exec(m);
  if (hit) return hit[1];
  return f.defaultLine ?? "";
}

/** B3: { lines, reviewLines, weakest, tierAArms } of a family (empty when it has none: no cross-line review). */
export function familyLines(family) {
  const id = canonicalFamily(family);
  const f = id ? MODEL_FAMILIES[id] : null;
  return { lines: [...(f?.lines ?? [])], reviewLines: [...(f?.reviewLines ?? [])], weakest: f?.weakest ?? "", tierAArms: [...(f?.tierAArms ?? [])] };
}

/** B3: the provider route a family's cross-line review runs on (its first route that is a provider id); "" when none. */
export function crossLineProviderOf(family) {
  return routesOfFamily(family).find((r) => PROVIDER_IDS.includes(r)) ?? "";
}

/** The family's display label ("GPT" for codex); the id itself when unknown. */
export function familyLabel(family) {
  const id = canonicalFamily(family);
  return (id && MODEL_FAMILIES[id].label) || String(family ?? "");
}

/** Route families (resolveRoute order entries / cap keys) of a family or family alias; [] when unknown. */
export function routesOfFamily(family) {
  const id = canonicalFamily(family);
  return id ? [...MODEL_FAMILIES[id].routes] : [];
}

/** normalizeProviderFamily's table: an exact other spelling -> provider id, and prefixes -> provider id. */
export function providerOfRouteName(raw) {
  for (const [id, p] of Object.entries(PROVIDERS)) {
    if (raw === id || (p.routeNames ?? []).includes(raw) || (p.routePrefixes ?? []).some((x) => raw.startsWith(x))) return id;
  }
  return "";
}

/** A cap/pool key that names a route pool ("antigravity-cli/claude-gpt", "agy-claude") -> the pool id; "" otherwise. */
export function poolOfKey(raw) {
  for (const [id, pool] of Object.entries(ROUTE_POOLS)) if (raw === id || pool.keys.includes(raw)) return id;
  return "";
}

/** idea-705 cap kin: a cap key that is the same cap as a provider ("deepseek", "deepseek/x" -> "opencode"); "" otherwise. */
export function capAliasRoute(key) {
  const raw = String(key ?? "").trim().toLowerCase();
  if (!raw) return "";
  for (const [id, p] of Object.entries(PROVIDERS)) if ((p.capAliases ?? []).some((a) => raw.startsWith(a))) return id;
  return "";
}

/** Cap kin table: provider -> [provider, ...capAliases] and alias -> [alias, provider]. */
export const CAP_KIN_TABLE = (() => {
  const kin = Object.create(null);
  for (const [id, p] of Object.entries(PROVIDERS)) {
    for (const a of p.capAliases ?? []) {
      kin[id] = [...(kin[id] ?? [id]), a];
      kin[a] = [a, id];
    }
  }
  return Object.freeze(kin);
})();

/** Spawn feature values a provider always needs (A1: agy approvalPolicy skip); undefined when none. */
export function providerFeatureDefaults(provider) {
  const fv = PROVIDERS[provider]?.featureValues;
  return fv ? { ...fv } : undefined;
}

/** Every concrete provider x model row (the unit test walks these). */
export function providerModelRows() {
  return PROVIDER_IDS.flatMap((provider) => PROVIDERS[provider].models.map((r) => ({ provider, model: r.id, family: r.family })));
}
