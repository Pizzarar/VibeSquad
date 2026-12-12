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
  LLAMA_LOCAL_MODEL,
  LLAMA_MID_MODEL,
  OPENCODE_GO_POOL,
  OPENCODE_GO_PREFIX,
  OPENCODE_LLAMA_POOL,
  OPENCODE_QWEN_POOL,
  QWEN_LOCAL_MODEL,
  QWEN_MID_MODEL,
} from "./model-ids.mjs";

function deepFreeze(o) {
  if (o && typeof o === "object" && !(o instanceof RegExp) && !Object.isFrozen(o)) {
    for (const v of Object.values(o)) deepFreeze(v);
    Object.freeze(o);
  }
  return o;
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
  // B6: Qwen / Llama on opencode, hosted ("qwen/...", "meta-llama/...", any "<vendor>/" path before it) or local
  // ("ollama/qwen3-coder:30b"). Lines = the ladder rungs (mid = hosted, cheap = local); a local id is the `local` line
  // whatever its tag (linePatterns win over name tokens), and `local` is the weakest: a cheap row never reviews at tierA.
  // An id naming no line (an unlisted hosted id) has no line: no cross-line grant, it may only be a self-review or wait.
  // Their routes are their own opencode pools (ROUTE_POOLS), never `opencode` itself (that route is DeepSeek's): a Qwen
  // writer does not take DeepSeek off the Review chain, and disabling "qwen" does not disable DeepSeek.
  qwen: {
    label: "Qwen",
    match: /(?:^|\/)qwen/,
    routes: [OPENCODE_QWEN_POOL],
    lines: ["plus", "local"],
    linePatterns: [["local", LOCAL_ROUTE_RE]],
    reviewLines: ["plus", "local"],
    weakest: "local",
  },
  llama: {
    label: "Llama",
    match: /(?:^|\/)(?:meta-)?llama/,
    routes: [OPENCODE_LLAMA_POOL],
    lines: ["maverick", "local"],
    linePatterns: [["local", LOCAL_ROUTE_RE]],
    reviewLines: ["maverick", "local"],
    weakest: "local",
  },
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
    // agy-gpt-codex-family (Bug13 ok 12-11): agy also serves GPT ids (its claude-gpt pool) with no fixed row: a GPT id
    // on agy is codex by lineage (`lineages`), so a run on it resolves to codex like one on the codex provider.
    lineages: ["codex"],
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
    // B6: opencode now serves three families; a model id of no known lineage still reads as DeepSeek, as before B6.
    unknownModelFamily: "deepseek",
    capAliases: ["deepseek"],
    models: [
      { id: DEEPSEEK_TOP_MODEL, family: "deepseek" },
      { id: DEEPSEEK_CHEAP_MODEL, family: "deepseek" },
      { id: "deepseek/deepseek-v4-flash", family: "deepseek" },
      // B6: hosted (mid) + local Ollama (cheap) Qwen and Llama.
      { id: QWEN_MID_MODEL, family: "qwen" },
      { id: QWEN_LOCAL_MODEL, family: "qwen" },
      { id: LLAMA_MID_MODEL, family: "llama" },
      { id: LLAMA_LOCAL_MODEL, family: "llama" },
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
  // B6: Qwen / Llama on the opencode runner. Tier-ladder slots (mid hosted, cheap local) and cap keys of their own. No role
  // chain walks them (no live spend until the plan's Open item is answered): a spawn reaches them only by a pin.
  // lineageStrict: a GPT / Claude / ... id named on the pool is not a Qwen / Llama run (familyOfProviderModel fails closed).
  [OPENCODE_QWEN_POOL]: { runner: "opencode", family: "qwen", keys: [], lineageStrict: true },
  [OPENCODE_LLAMA_POOL]: { runner: "opencode", family: "llama", keys: [], lineageStrict: true },
  // opencode-go (@mod G1): the OpenCode Go subscription, models named `opencode-go/<vendor model>` on the opencode runner. One
  // pool and cap key for every model id under the prefix; the model family is the id's own lineage (deepseek / claude /
  // codex / gemini ..., lineageOfModel strips the prefix), so the pool has no family of its own. A Go cap never stops the
  // direct DeepSeek key (`opencode` / `deepseek`) and the reverse: it has no cap kin.
  [OPENCODE_GO_POOL]: { runner: "opencode", family: "", modelPrefix: OPENCODE_GO_PREFIX, keys: [] },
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
const BUILTIN_MODEL_IDS = new Set(Object.values(PROVIDERS).flatMap((p) => p.models.map((r) => r.id.toLowerCase())));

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

function normalizeCustomEntry(raw) {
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
    models.push({ id: mid, family: famOf(mf) || family, ...(mc ? { claim: mc } : {}) });
  }
  const claims = [...new Set([claim, ...models.map((r) => r.claim ?? "")].filter(Boolean))];
  const label = String(raw.label ?? "").trim() || id;
  const launch = customLaunchOf(raw);
  return { id, family, label, models, claim, claims, custom: true, ...(launch ? { launch } : {}) };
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
function customFamilyRow(id) {
  if (!id) return null;
  customProviders();
  return customMemo.families.get(id) ?? null;
}
/** A built-in or custom provider id. */
export function isKnownProvider(id) {
  const p = String(id ?? "").trim().toLowerCase();
  return Boolean(p && (PROVIDERS[p] || customProviders().has(p)));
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
  if (!m) return "";
  for (const [id, f] of Object.entries(MODEL_FAMILIES)) if (f.match.test(m)) return id;
  return "";
}

/** Families a provider (or route pool) serves, from its model rows, the lineages it runs without a row, and its own family. */
export function servedFamilies(providerOrPool) {
  const pool = ROUTE_POOLS[providerOrPool];
  // opencode-go serves any lineage its models have: no fixed list (familyOfProviderModel answers by lineage).
  if (pool) return pool.family ? [pool.family] : [];
  const p = PROVIDERS[providerOrPool] ?? customProviders().get(String(providerOrPool ?? "").trim().toLowerCase());
  if (!p) return [];
  // r1: a custom provider's claims (built-in families it named) are families it may serve (fail-closed set).
  return [...new Set([p.family, ...p.models.map((r) => r.family), ...(p.lineages ?? []), ...(p.claims ?? [])])];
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
  const pool = ROUTE_POOLS[poolOfRun(provider, model) || provider];
  if (pool?.modelPrefix) return lineageOfModel(model); // by lineage alone; "" (unknown, fails closed) for an unknown id
  if (pool) {
    // B6: a lineage-strict pool (opencode-qwen / opencode-llama) running a model of another known lineage is unknown
    // (fails closed), never the pool's family. agy-claude keeps its pre-B6 answer (its family, whatever the model).
    const lin = pool.lineageStrict ? lineageOfModel(model) : "";
    return lin && lin !== pool.family ? "" : pool.family;
  }
  const p = PROVIDERS[provider];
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
  const hit = new RegExp(`(?:^|[^a-z])(${f.lines.join("|")})(?=$|[^a-z])`).exec(m);
  if (hit) return hit[1];
  return f.defaultLine ?? "";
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
 * DeepSeek id, an unknown id, a bare run). `provider` is a normalized provider id. agy-claude (not lineage-strict) is
 * spawnFamily's own rule (isAgyClaudeModel), never this one.
 */
export function poolOfRun(provider, model) {
  const runner = String(provider ?? "").trim().toLowerCase();
  // opencode-go: the model prefix decides, before lineage (a Go-served Qwen id is still the Go pool, not opencode-qwen).
  if (runner) for (const [id, pool] of Object.entries(ROUTE_POOLS)) if (pool.modelPrefix && pool.runner === runner && String(model ?? "").trim().toLowerCase().startsWith(pool.modelPrefix)) return id;
  const lin = runner ? lineageOfModel(model) : "";
  if (!lin) return "";
  for (const [id, pool] of Object.entries(ROUTE_POOLS)) if (pool.lineageStrict && pool.runner === runner && pool.family === lin) return id;
  return "";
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

/**
 * Cap kin table: provider -> [provider, ...capAliases] and alias -> [alias, provider]; cap-alias-pools: a family whose
 * route is a lineage-strict pool -> [family, ...its pools] and pool -> [pool, family] (qwen <-> opencode-qwen, llama <->
 * opencode-llama), so `vs cap add qwen` and a cap on the pool are the same cap both ways. Derived from MODEL_FAMILIES.routes
 * and ROUTE_POOLS only. A pool's runner (opencode) is never its kin: DeepSeek caps and Qwen / Llama caps stay independent.
 */
export const CAP_KIN_TABLE = (() => {
  const kin = Object.create(null);
  for (const [id, p] of Object.entries(PROVIDERS)) {
    for (const a of p.capAliases ?? []) {
      kin[id] = [...(kin[id] ?? [id]), a];
      kin[a] = [a, id];
    }
  }
  const providerKin = new Set(Object.keys(kin)); // a provider / cap alias keeps its own kin (never widened here)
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
export function localRouteOf(model) {
  const m = String(model ?? "").trim().toLowerCase();
  const id = LOCAL_ROUTE_RE.test(m) ? m.slice(0, m.indexOf("/")) : "";
  return id ? { id, ...LOCAL_MODEL_ROUTES[id] } : null;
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
  return PROVIDER_IDS.flatMap((provider) => PROVIDERS[provider].models.map((r) => ({ provider, model: r.id, family: r.family })));
}
