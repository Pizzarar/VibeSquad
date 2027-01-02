import { GROK_USAGE_MAX_AGE_MS } from "../runner/usage-state-files.mjs";
import { rankSpill, spillRefusal } from "./headroom-spill.mjs";
import { automaticCoordinator, COORDINATOR_PROFILES, coordinatorProfileAlias, defaultClaudeCoordinatorProfile, inheritedCoordinatorProfile, COORDINATOR_PROVIDERS } from "./coordinator-profiles.mjs";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { updateJsonFileSync } from "./file-lock.mjs";
import { isForbiddenRealHome, underTestRunner } from "./test-guard.mjs";
import { LEGACY_PROFILE_ROLES, legacyProfileRole } from "./legacy-profile-roles.mjs";
import { LEGACY_PROFILE_ALIASES } from "./profile-aliases.mjs";
import { INTERRUPTIBLE_KINDS, isInterruptibleWork, normWorkKey } from "./interruptible-work.mjs";
import { AGY_CLAUDE_FAMILY, GEMINI_TOP_MODEL, isAgyClaudeModel, migrateProviderModelId } from "./model-ids.mjs";
import { CONFERENCE_LAST_QUOTA_FAMILIES, familyOfProviderModel, grokBuildModelId, GROK_SUB_POOL, providerModeKey, modeRow, modelRowByKey, routingMode, PACK_FALLBACK_PROFILES, isRegionGated, registryRow, customProviders, normalizeCustomEntry, CAP_KIN_TABLE, PROVIDERS, ROLE_PROVIDER_CHAINS, ROUTE_POOLS, TIER_PROVIDER_CHAINS, normalizeProviderFamily, poolOfRun, routesOfFamily, setCustomProviderLoader, resolveModelRequest, catalogFallbacks, cheapModelCapKey, isCheapModelCap, modelCapKey, isModelCap, capBlocksModel } from "./provider-registry.mjs";
import { loadStakesLadder, resolveStakesRoute, stakesTier } from "./stakes-ladder.mjs";
import { statSync } from "node:fs";
import { cachedModelLists } from "./model-advertisements.mjs";

/** Return the launch model, or null if this runner is known not to offer it. */
export function availableSpawnModel(provider, model, effort, advertisedModels = cachedModelLists()) {
  if (!model) return model;
  const family = normalizeProviderFamily(provider);
  const runner = ROUTE_POOLS[family]?.runner ?? family;
  const migrated = migrateProviderModelId(runner, model);
  const row = modeRow(migrated);
  if (row?.status === "off") return null;
  const models = advertisedModels[runner]?.models;
  // Match the ACP adapter's exact bare Grok id while preserving the qualified billing key.
  if (models?.length && runner === ROUTE_POOLS[GROK_SUB_POOL].runner) {
    const id = grokBuildModelId(migrated);
    return id && models.some(m => (m.modelId ?? m.id) === id) ? migrated : null;
  }
  if (!models?.length || resolveModelRequest(migrated, models, effort, runner)) return migrated;
  // Honor the same registered fallback as a fresh ACP session.
  return catalogFallbacks(runner, migrated).some(id => models.some(m => (m.modelId ?? m.id) === id)) ? migrated : null;
}

/**
 * Resolve an automatic cheap pick before assigning route labels or checking Review lines.
 * @param {string} provider
 * @param {string} model
 * @param {string | undefined} effort
 * @param {{advertisedModels?: ReturnType<typeof cachedModelLists>, caps?: string[], routingModes?: ReturnType<typeof readRoutingModes>}} [options]
 */
export function availableCheapModel(provider, model, effort, { advertisedModels = cachedModelLists(), caps = [], routingModes } = {}) {
  if (!isCheapModelCap(model)) return availableSpawnModel(provider, model, effort, advertisedModels);
  const offered = advertisedModels[provider]?.models;
  const route = cheapModelCapKey(model);
  for (const id of [route, ...catalogFallbacks(provider, route)]) {
    if (caps.some(cap => capBlocksModel(cap, id)) || routingMode(provider, id, routingModes) !== "active") continue;
    if (!offered?.length || resolveModelRequest(id, offered, effort, provider)) return id;
  }
  return null;
}

export const QUOTA_FAILOVER_THRESHOLD = 95;
/** idea-2750: deprioritize a fallback pool once its weekly limit reaches 90% so failover prefers healthier pools first. */
export const FALLBACK_WEEKLY_QUOTA_THRESHOLD = 90;
/** Hysteresis margin for early auto-cap clearance: a reading must be at least 10 pts under the hard line so lagging readings don't flap. */
const AUTO_CAP_RECOVERY_MARGIN = 10;
const USAGE_MAX_AGE_MS = 5 * 3600_000;
const USAGE_WINDOW_MS = Object.freeze({ "5h": 5 * 3600_000, weekly: 7 * 24 * 3600_000, monthly: 31 * 24 * 3600_000 });
const AUTO_FAULT_REASON_RE = /^(?:insufficient balance|upstream failure|binary missing|third-party quota|provider quota|opencode-go limit|grok-sub limit)\b|insufficient[ _](?:account[ _])?balance|insufficient_quota|credit balance is too low|exceeded your current quota|\b402\W{0,3}payment required|\bopencode go subscription required\b/i;
const AUTO_CAP_SOURCES = new Set(["auto", "breaker", "circuit-breaker", "balance", "upstream", "fault", "runner"]);
const DELIBERATE_CAP_SOURCES = new Set(["cli", "manual", "owner", "user"]);
const DELIBERATE_REASON_RE = /^(?:cli|manual|owner|user)\b|\b(?:cli|manual|owner)\s+cap\b/i;
const PIN_AND_REVIEW_QUOTA_THRESHOLD = 99;
const REVIEW_QUOTA_RESET_MS = new Map([
  [ROUTE_POOLS[AGY_CLAUDE_FAMILY].direct, Date.parse("2026-12-17T07:00:00.000Z")],
  [ROUTE_POOLS[AGY_CLAUDE_FAMILY].runner, Date.parse("2026-12-19T22:32:05.000Z")],
]);
/**
 * Per-family soft quota line (@per PLAN_PER_QUOTA_FIT_1126 C): at or above this pool % (and under the hard line),
 * only interruptible work (stakes=mechanical, or kind/role in docs, audit, spike, pre-check) routes to that family.
 */
export const QUOTA_SOFT_THRESHOLD = 70;
export { INTERRUPTIBLE_KINDS };
/**
 * R10: agy-claude fails over to direct claude at this pool %, below the 95 default. agy polls its pool at most every
 * 30 min (runner/limits.mjs), so a reading can lag a busy pool by that long; 85 leaves the headroom. A caller's lower
 * threshold still wins (min).
 */
export const AGY_CLAUDE_FAILOVER_THRESHOLD = 85;
export { CONFERENCE_LAST_QUOTA_FAMILIES };

function parseSoftPct(raw) {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === "number") return Number.isFinite(raw) && raw >= 0 && raw <= 100 ? raw : null;
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || !/^\d+(?:\.\d+)?$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return Number.isFinite(n) && n >= 0 && n <= 100 ? n : null;
}

/**
 * Resolve the soft quota % threshold for a provider family.
 * Precedence: opts.softThresholds[family] > numeric/map opts.softThreshold > env VS_QUOTA_SOFT_PCT_<FAMILY> > env VS_QUOTA_SOFT_PCT > 70.
 * Whitespace or unparseable values fall back to the next level and finally QUOTA_SOFT_THRESHOLD (70).
 */
export function resolveSoftQuotaThreshold(providerId, opts = {}) {
  const family = normalizeProviderFamily(providerId);
  const env = opts?.env ?? process.env;
  const lookupMap = (map) => {
    if (!map || typeof map !== "object" || Array.isArray(map)) return null;
    if (family && Object.hasOwn(map, family)) {
      const v = parseSoftPct(map[family]);
      if (v !== null) return v;
    }
    if (family) {
      for (const [k, raw] of Object.entries(map)) {
        if (normalizeProviderFamily(k) === family) {
          const v = parseSoftPct(raw);
          if (v !== null) return v;
        }
      }
    }
    return null;
  };
  const fromMap = lookupMap(opts?.softThresholds);
  if (fromMap !== null) return fromMap;
  if (opts?.softThreshold && typeof opts.softThreshold === "object") {
    const fromObj = lookupMap(opts.softThreshold);
    if (fromObj !== null) return fromObj;
  } else {
    const fromNum = parseSoftPct(opts?.softThreshold);
    if (fromNum !== null) return fromNum;
  }
  if (family && env) {
    const envKey = `VS_QUOTA_SOFT_PCT_${family.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}`;
    const fromFamEnv = parseSoftPct(env[envKey]);
    if (fromFamEnv !== null) return fromFamEnv;
  }
  if (env) {
    const fromEnv = parseSoftPct(env.VS_QUOTA_SOFT_PCT);
    if (fromEnv !== null) return fromEnv;
  }
  return QUOTA_SOFT_THRESHOLD;
}

// Interruptible work (stakes=mechanical, kind/role docs, audit, spike, Pre-check, incl. old names like Check - Haiku): the
// one definition lives in the pure interruptible-work.mjs (src/roleSpawn.ts imports it too).
export { isInterruptibleWork };

// Role failover chains (R1) and tier walk orders (A2 idea-986): data in the provider registry (B1,
// server/provider-registry.mjs), re-exported here for their existing readers (role-route.mjs, tests).
export { ROLE_PROVIDER_CHAINS, TIER_PROVIDER_CHAINS };

/** Profile a failed-over coordinator was meant to run. */
export const FAILOVER_FROM_LABEL = "vs.failover-from";

// Named profile failover chains. Bare role keys use ROLE_PROVIDER_CHAINS.
export const COUNTERPART_PROFILES = {
  "Lead - Claude": "Lead - Gemini",
  "Lead - Sonnet": "Lead - Gemini",
  "Lead - Gemini": "Lead - Claude",
  "Brainstorm - Claude": "Brainstorm - Gemini",
  "Brainstorm - Sonnet": "Brainstorm - Gemini",
  "Brainstorm - Gemini": "Brainstorm - Claude",
  "Review - Sonnet": "Review - Gemini",
  "Review - Gemini": "Review - Sonnet",
  "Check - Haiku": "Pre-check - Flash",
  "Pre-check - Flash": "Check - Haiku",
  "Art Painter - Opus": "Art Director - Gemini",
  "Art Director - Gemini": "Art Painter - Opus",
  "Implement - Sonnet": "Implement - Gemini",
  "Implement - Opus": "Implement - Gemini",
  "Planner - Sonnet": "Implement - Gemini",
  "Spec - Opus": "Implement - Gemini",
  "Work Order - DSP": "Implement - Sonnet",
  "Mechanical - DSF": "Pre-check - Flash",
  "Audit - DSF": "Scout - Flash",
  "Senior Reasoning - DSP": "Implement - Gemini",
};

// Old/short names -> canonical old profile name: the one table in profile-aliases.mjs (P5c dedupe). Removed in P5f.
const BUILTIN_ALIASES = LEGACY_PROFILE_ALIASES;

// Adding a manual picker entry must never extend an automatic chain or route a trial.
const manualOnly = new Set(COORDINATOR_PROFILES.filter(p =>
  !automaticCoordinator(p.role, COORDINATOR_PROVIDERS.find(row => row.id === p.provider)),
).map(p => p.name));

// Worker-role Gemini fallback so Implement/Planner/Spec/Work Order/Senior Reasoning never fail over to a Brainstorm (Buddy) profile.
const IMPLEMENT_GEMINI_FALLBACK = {
  name: "Implement - Gemini",
  role: "worker",
  provider: modelRowByKey("GEMINI_TOP_MODEL").provider,
  model: GEMINI_TOP_MODEL,
  modeId: "accept-edits",
  thinkingOptionId: "medium",
  featureValues: { approvalPolicy: "skip" },
};

const BUILTIN_FALLBACK_PROFILES = [...COORDINATOR_PROFILES, ...PACK_FALLBACK_PROFILES, IMPLEMENT_GEMINI_FALLBACK];

export const ROLE_FAILOVER_CHAINS = {
  "Lead - Claude": ["Lead - Gemini", "Senior Reasoning - DSP"],
  "Lead - Sonnet": ["Lead - Gemini", "Senior Reasoning - DSP"],
  "Lead - Gemini": ["Lead - Claude", "Senior Reasoning - DSP"],
  "Brainstorm - Claude": ["Brainstorm - Gemini", "Senior Reasoning - DSP"],
  "Brainstorm - Sonnet": ["Brainstorm - Gemini", "Senior Reasoning - DSP"],
  "Brainstorm - Gemini": ["Brainstorm - Claude", "Senior Reasoning - DSP"],
  "Implement - Sonnet": ["Implement - Gemini", "Work Order - DSP"],
  "Implement - Opus": ["Implement - Gemini", "Work Order - DSP"],
  "Planner - Sonnet": ["Implement - Gemini", "Senior Reasoning - DSP"],
  "Spec - Opus": ["Implement - Gemini", "Senior Reasoning - DSP"],
  "Work Order - DSP": ["Implement - Sonnet", "Implement - Gemini"],
  "Mechanical - DSF": ["Pre-check - Flash", "Check - Haiku"],
  "Review - Sonnet": ["Review - Gemini", "Senior Reasoning - DSP"],
  "Review - Gemini": ["Review - Sonnet", "Check - Haiku"],
  "Check - Haiku": ["Pre-check - Flash", "Audit - DSF"],
  "Pre-check - Flash": ["Check - Haiku", "Audit - DSF"],
};

let registeredDefaultProfiles = null;

export function registerDefaultFailoverProfiles(profiles) {
  if (Array.isArray(profiles) && profiles.length > 0) {
    registeredDefaultProfiles = profiles;
  }
}

export { normalizeProviderFamily };

/**
 * R10: the quota/cap family a spawn draws on, from its runner provider AND model. antigravity-cli running a Claude id
 * is agy-claude (its own pool and cap key); opencode running a Qwen / Llama id is opencode-qwen / opencode-llama (poolOfRun);
 * anything else is normalizeProviderFamily(provider). Use it wherever a live
 * agent's provider is turned into a cap key (upstream exits, respawns, caller-model checks).
 */
export function spawnFamily(provider, model) {
  const fam = normalizeProviderFamily(provider);
  if (fam === AGY_CLAUDE_FAMILY) return fam;
  // A "provider/model" string ("antigravity-cli/claude-opus-5-5-high") carries the model when none is passed.
  const m = model || (typeof provider === "string" && provider.includes("/") ? provider.slice(provider.indexOf("/") + 1) : "");
  if (fam === ROUTE_POOLS[AGY_CLAUDE_FAMILY].runner && isAgyClaudeModel(m)) return AGY_CLAUDE_FAMILY;
  // qwen-llama-pool-caps: opencode running a Qwen / Llama id draws on its own pool (opencode-qwen / opencode-llama), so an
  // upstream failure caps that pool, never the DeepSeek key (`opencode`), and a DeepSeek cap never stops a Qwen run.
  return poolOfRun(fam, m) || fam;
}

/** A scheduler may select a new provider only at a later task boundary. Keep the
 * charged pool separate from the model lineage used for writer provenance. */
export function quotaBoundaryState(agent, resetAt = null) {
  const { provider, model, id, cwd } = agent;
  const pool = spawnFamily(provider, model);
  const family = familyOfProviderModel(pool, model);
  return {
    kind: "confirmed-quota-exhausted", agentId: id, provider, model, pool, family, resetAt,
    cwd, checkpointPreserved: true, taskBoundaryFallbackEligible: Boolean(pool && family),
  };
}

/**
 * B1: the stored profile for a bare role (lead / brainstorm), picked by role instead of by a provider-named profile
 * ("Lead - Claude"): among the profiles of that role, the caller's own provider first (a Gemini lead asking for "lead"
 * keeps Gemini), else the first provider in the role's chain (ROLE_PROVIDER_CHAINS) that has one; list order breaks ties.
 * null when the role has no chain or no profile.
 * @param {any[]} profiles
 * @param {string} role
 * @param {string} [provider] the caller's provider ("antigravity-cli", "claude/opus", "agy-claude")
 * @param {{ profilesPath?: string, disabledProviders?: string[], lane?: string }} [opts] where providers.disabled is read (B2)
 */
export function pickRoleProfile(profiles, role, provider = "", opts = {}) {
  const chain = ROLE_PROVIDER_CHAINS[role];
  if (!chain || !Array.isArray(profiles)) return null;
  const roleOf = (p) => {
    if (p?.role) return p.role;
    const n = String(p?.name ?? "").trim().toLowerCase();
    return n === role || n.startsWith(`${role} `) || n.startsWith(`${role}-`) ? role : "";
  };
  // B2: a disabled provider (providers.disabled) is skipped like a capped one: no profile of it is picked.
  const ofRole = profiles.filter((p) => p && typeof p === "object" && roleOf(p) === role && !isRegionGated(p.model) && !isProfileDisabled(p, opts));
  if (!ofRole.length) return null;
  const fam = normalizeProviderFamily(String(provider ?? "").split("/")[0]);
  const caller = ROUTE_POOLS[fam]?.runner ?? fam;
  const famOf = (p) => normalizeProviderFamily(p.provider);
  const coordinator = role === "lead" || role === "brainstorm";
  const preferredClaude = coordinator ? defaultClaudeCoordinatorProfile(role, opts.lane) : "";
  const claudeDefault = ofRole.find(p => p.name === preferredClaude)
    ?? BUILTIN_FALLBACK_PROFILES.find(p => p.name === preferredClaude && !isProfileDisabled(p, opts));
  const stockClaudeNames = coordinator ? [defaultClaudeCoordinatorProfile(role), defaultClaudeCoordinatorProfile(role, "vibesquad")] : [];
  const preferred = claudeDefault && ofRole.some(p => stockClaudeNames.includes(p.name))
    ? [claudeDefault, ...ofRole]
    : ofRole;
  if (caller) {
    const own = preferred.find((p) => famOf(p) === caller);
    if (own) return own;
  }
  const rank = (p) => (chain.includes(famOf(p)) ? chain.indexOf(famOf(p)) : chain.length);
  const automatic = preferred.filter(p => {
    const row = registryRow(p.model);
    return !manualOnly.has(p.name) && (!row || row.status === "active" && row.bestRoles.some(b => b.role === "*" || b.role === role));
  });
  return automatic.length ? automatic.reduce((best, p) => (rank(p) < rank(best) ? p : best)) : null;
}

export function counterpartProfileName(profileName) {
  const raw = String(profileName ?? "").trim();
  if (!raw) return null;
  if (COUNTERPART_PROFILES[raw]) return COUNTERPART_PROFILES[raw];
  const aliased = BUILTIN_ALIASES[raw];
  if (aliased && COUNTERPART_PROFILES[aliased]) return COUNTERPART_PROFILES[aliased];
  const ciKey = Object.keys(COUNTERPART_PROFILES).find((k) => k.toLowerCase() === raw.toLowerCase());
  if (ciKey) return COUNTERPART_PROFILES[ciKey];
  if (/(?:\s*-\s*)Claude$/i.test(raw)) {
    return raw.replace(/(-\s*)Claude$/i, "$1Gemini");
  }
  if (/(?:\s*-\s*)Gemini$/i.test(raw)) {
    return raw.replace(/(-\s*)Gemini$/i, "$1Claude");
  }
  return null;
}

function extractUsageList(usageProviders) {
  if (Array.isArray(usageProviders)) return usageProviders;
  if (usageProviders && typeof usageProviders === "object") {
    if (Array.isArray(usageProviders.providers)) return usageProviders.providers;
    if (Array.isArray(usageProviders.entries)) return usageProviders.entries;
    if (Array.isArray(usageProviders.usage)) return usageProviders.usage;
  }
  return [];
}

/** idea-705: a `vs cap set deepseek` key is the same cap as provider `opencode` (every opencode profile is DeepSeek). Read-side only; stored keys stay as written. */
const CAP_KIN = CAP_KIN_TABLE; // registry: opencode capAliases ["deepseek"]
export const capKin = (family) => CAP_KIN[family] ?? [family];

/**
 * B2: the permanent Claude-off switch. `providers.disabled: string[]` in profiles.json (or opts.disabledProviders, a test/override
 * list) names providers or model families the owner never wants routed to. isProviderOverQuota reads it first, so every chain
 * walk and cap check (role route, handoff, restart, inbox, failover, pre-check) skips a disabled provider exactly like a capped one.
 * Entries read as routes ("claude" also covers agy-claude: the family's routes) and cap kin.
 */
const disabledCache = new Map(); // path -> { sig, settings }
function profilesFilePath(opts = {}) {
  if (opts.profilesPath) return opts.profilesPath;
  if (process.env.VIBESQUAD_PROFILES_PATH) return process.env.VIBESQUAD_PROFILES_PATH;
  return join(process.env.VIBESQUAD_HOME || join(homedir(), ".vibesquad"), "profiles.json");
}
export function resetDisabledCache() {
  disabledCache.clear();
  customCache.clear();
}
export function normalizeRoutingModes({ disabled, modes, modelModes } = {}) {
  const providers = new Map();
  const models = new Map();
  const valid = mode => ["active", "manual-only", "off"].includes(mode);
  for (const id of Array.isArray(disabled) ? disabled : []) {
    const key = providerModeKey(id) || String(id ?? "").trim().toLowerCase();
    if (key) providers.set(key, "off");
  }
  for (const [key, mode] of Object.entries(modes ?? {})) {
    const id = providerModeKey(key);
    if (id && valid(mode)) providers.set(id, mode);
  }
  for (const [key, mode] of Object.entries(modelModes ?? {})) {
    const row = modeRow(key);
    if (row && valid(mode)) models.set(row.id, mode);
  }
  return { modes: Object.freeze(Object.fromEntries(providers)), modelModes: Object.freeze(Object.fromEntries(models)) };
}

const emptyModes = Object.freeze(normalizeRoutingModes());
export function readRoutingModes(opts = {}) {
  if (opts.routingModes) return opts.routingModes;
  if (opts.modes || opts.modelModes || Array.isArray(opts.disabledProviders)) {
    return normalizeRoutingModes({ ...opts, disabled: opts.disabledProviders });
  }
  // Under tests never inherit the real user's settings.
  if (underTestRunner() && (!(opts.profilesPath || process.env.VIBESQUAD_PROFILES_PATH) || (opts.ignoreDiskCaps === true && !opts.profilesPath))) return emptyModes;
  const path = profilesFilePath(opts);
  if (isForbiddenRealHome(dirname(path))) return emptyModes;
  try {
    const st = statSync(path);
    const sig = `${st.ino}:${st.mtimeMs}:${st.ctimeMs}:${st.size}`;
    const hit = disabledCache.get(path);
    if (hit?.sig === sig) return hit.settings;
    const raw = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
    const settings = Object.freeze({
      ...normalizeRoutingModes(raw?.providers ?? {}),
      // P2 retained failover for pins in legacy binary-only settings.
      legacyDisabled: !raw?.providers?.modes && Array.isArray(raw?.providers?.disabled),
    });
    disabledCache.set(path, { sig, settings });
    return settings;
  } catch {
    return emptyModes;
  }
}

export function readDisabledList(opts = {}) {
  return Object.entries(readRoutingModes(opts).modes).filter(([, mode]) => mode === "off").map(([id]) => id);
}

export function effectiveProviderMode(provider, opts = {}) {
  return routingMode(provider, "", readRoutingModes(opts));
}

export function effectiveModelMode(provider, model, opts = {}) {
  return routingMode(spawnFamily(provider, model), model, readRoutingModes(opts));
}

export const isModelAutoDisabled = (provider, model, opts) => effectiveModelMode(provider, model, opts) !== "active";
export const isModelHardDisabled = (provider, model, opts) => effectiveModelMode(provider, model, opts) === "off";

/**
 * custom-provider-family-rows: `providers.custom: [{ id, family?, label?, models? }]` in profiles.json, the custom / fake ACP
 * providers the registry gives a family row (provider-registry.mjs customProviders). Same file, test isolation and cache
 * rules as providers.disabled above. Returns the same array while the file is unchanged (the registry memoizes on it).
 * r1 (rn-4ce9e688b6a3 L4): the file is stat'ed at most once per CUSTOM_RECHECK_MS per path (canonicalFamily / isKnownProvider
 * read it on every unknown name); resetDisabledCache forces a re-read.
 */
const CUSTOM_RECHECK_MS = 2000;
const customCache = new Map(); // path -> { sig, list, at }
export function readCustomProviderList(opts = {}) {
  if (underTestRunner() && !(opts.profilesPath || process.env.VIBESQUAD_PROFILES_PATH)) return [];
  const path = profilesFilePath(opts);
  const hit = customCache.get(path);
  const now = Date.now();
  if (hit && now - hit.at < CUSTOM_RECHECK_MS) return hit.list;
  if (isForbiddenRealHome(dirname(path))) return [];
  let sig;
  try {
    const st = statSync(path);
    sig = `${st.mtimeMs}:${st.size}`;
  } catch {
    customCache.set(path, { sig: "", list: [], at: now });
    return [];
  }
  if (hit && hit.sig === sig) {
    hit.at = now;
    return hit.list;
  }
  let list = [];
  try {
    const raw = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
    const c = raw && !Array.isArray(raw) ? raw.providers?.custom : null;
    if (Array.isArray(c)) list = c.filter((e) => e && typeof e === "object" && !Array.isArray(e));
  } catch {
    list = [];
  }
  customCache.set(path, { sig, list, at: now });
  return list;
}
setCustomProviderLoader(() => readCustomProviderList());

/** The route families a disabled list covers (each entry, its cap kin, and its model family's routes). */
export function disabledFamilies(opts = {}) {
  const out = new Set();
  for (const e of readDisabledList(opts)) {
    const fam = normalizeProviderFamily(e);
    if (fam) {
      out.add(fam);
      for (const k of capKin(fam)) out.add(k);
    }
    // A dedicated runner such as Grok Build owns one pool. Its namesake lineage can span other accounts.
    if (PROVIDERS[fam]?.capPool) continue;
    for (const r of routesOfFamily(e)) out.add(r);
  }
  return out;
}

/** Provider switches cover family aliases and every pool served by a disabled runner. */
export function disabledRoutePools(opts = {}) {
  const disabled = disabledFamilies(opts);
  for (const [id, pool] of Object.entries(ROUTE_POOLS)) {
    if (disabled.has(pool.runner)) disabled.add(id);
  }
  return disabled;
}

export function isProviderDisabled(providerId, opts = {}) {
  const fam = normalizeProviderFamily(providerId);
  if (!fam) return false;
  const set = disabledFamilies(opts);
  return set.size > 0 && capKin(fam).some((f) => set.has(f));
}

function coordinatorCustomProviders(opts) {
  const entries = new Map(customProviders());
  if (opts.profilesPath) {
    for (const raw of readCustomProviderList(opts)) {
      const provider = normalizeCustomEntry(raw);
      if (provider && !entries.has(provider.id)) entries.set(provider.id, provider);
    }
  }
  return entries;
}

export function activeCoordinatorProviderIds(opts = {}) {
  return [
    ...COORDINATOR_PROVIDERS.filter(p => p.status === "active" && COORDINATOR_PROFILES.some(profile => profile.provider === p.id)).map(p => p.id),
    ...coordinatorCustomProviders(opts).keys(),
  ].filter(id => effectiveProviderMode(id, opts) === "active");
}

export function customCoordinatorProfiles(role, opts = {}) {
  const roleName = role === "lead" ? "Lead" : "Brainstorm";
  return [...coordinatorCustomProviders(opts).values()].map(p => ({
    id: `agent_profile_${role}_${p.id}`,
    name: `${roleName} - ${p.label}`,
    role,
    provider: p.id,
    model: p.models[0]?.id ?? "",
    custom: true,
  }));
}

export function coordinatorProfileForProvider(role, provider, opts = {}) {
  const id = normalizeProviderFamily(provider);
  if (!id || effectiveProviderMode(id, opts) !== "active") return null;
  const known = COORDINATOR_PROVIDERS.find(p => p.id === id);
  if (!known) return customCoordinatorProfiles(role, opts).find(p => p.provider === id) ?? null;
  if (known.status !== "active") return null;
  const profile = COORDINATOR_PROFILES.find(p => p.role === role && p.provider === id);
  if (!profile) return null;
  const name = opts.lane === undefined ? profile.name : inheritedCoordinatorProfile(role, opts.lane, profile.name);
  return COORDINATOR_PROFILES.find(p => p.name === name) ?? profile;
}

export function defaultCoordinatorProfile(role, preferred, opts) {
  for (const id of [preferred, ...ROLE_PROVIDER_CHAINS[role]]) {
    const profile = coordinatorProfileForProvider(role, id, opts);
    if (profile && !isProfileDisabled(profile, opts)) return profile;
  }
  return null;
}

/** Automatic profile selection, including coordinator restarts and legacy hops. */
export function isProfileDisabled(p, opts = {}) {
  return !!p && isModelAutoDisabled(p.provider, p.model, opts);
}

// A dedicated runner and its pool share a quota even before a model is selected.
function quotaPoolOf(id) {
  const family = normalizeProviderFamily(id);
  return PROVIDERS[family]?.capPool ?? family;
}

function matchesProvider(entry, targetFamily, targetModel) {
  if (!entry || typeof entry !== "object" || !targetFamily) return false;
  const id = entry.id ?? entry.provider ?? entry.sourceId;
  if (isModelCap(id)) return Boolean(targetModel && capBlocksModel(id, targetModel, targetFamily));
  // A metered xAI report can also be labelled "Grok". Only trust the account key.
  if (targetFamily === GROK_SUB_POOL) return quotaPoolOf(entry.id ?? entry.provider ?? entry.sourceId) === targetFamily;
  const kin = capKin(targetFamily); // shared by every usageProviders caller (agent-duties, spawn-route, brainstorm)
  const candidates = [entry.id, entry.sourceId, entry.provider, entry.name, entry.sourceLabel];
  for (const c of candidates) {
    if (c && kin.includes(normalizeProviderFamily(c))) return true;
  }
  return false;
}

export function resolveCappedProvidersPath(opts = {}) {
  if (opts.cappedProvidersPath) return opts.cappedProvidersPath;
  if (process.env.VIBESQUAD_CAPPED_PROVIDERS_PATH) return process.env.VIBESQUAD_CAPPED_PROVIDERS_PATH;
  const base = process.env.VIBESQUAD_HOME || join(homedir(), ".vibesquad");
  return join(base, "capped-providers.json");
}

/**
 * When a cap stops applying, in ms epoch: its reset time if it carries one. Null = no reset time, never expires.
 * idea-1073: a cap without a reset time (`vs cap add`, a manual cap) is indefinite until `vs cap clear`. It used to lapse at
 * updatedAt + 5 h, which silently dropped the owner's "No DeepSeek" cap twice on 11-25. Auto caps always carry resetsAt.
 */
export function capExpiryMs(entry) {
  if (!entry || typeof entry !== "object") return null;
  for (const k of ["resetsAt", "resetAt", "resetTime"]) {
    const raw = entry[k];
    if (raw === undefined || raw === null || raw === "") continue;
    const num = typeof raw === "number" ? raw : /^\d+(\.\d+)?$/.test(String(raw).trim()) ? Number(raw) : NaN;
    // Epoch seconds (< 1e11, year ~5138 in ms) are common in provider payloads; ms values are larger.
    const t = Number.isFinite(num) ? (num < 1e11 ? num * 1000 : num) : Date.parse(raw);
    if (Number.isFinite(t)) return t;
  }
  return null;
}

export function isCapExpired(entry, now = Date.now()) {
  const exp = capExpiryMs(entry);
  return exp !== null && exp <= now;
}

/** A { family: entry } cap map without the entries whose reset time has passed (non-object entries never expire). */
export function dropExpiredCaps(map, now = Date.now()) {
  return Object.fromEntries(Object.entries(map ?? {}).filter(([, v]) => !(v && typeof v === "object" && isCapExpired(v, now))));
}

/**
 * idea-1073: a cap never vanishes silently. Each cap a writer drops for having passed its reset time gets a line on stderr
 * and a metric entry in <cap file dir>/teams/_unassigned/log.jsonl (the log the breaker's cap lines go to, logRunnerMetric).
 */
export function logCapLapses(path, removed, now = Date.now()) {
  for (const [key, entry] of removed) {
    const exp = capExpiryMs(entry);
    const msg = `cap lapsed: ${key} (reason "${String(entry?.reason ?? "").slice(0, 120)}", set ${entry?.updatedAt ?? "?"}): reset ${exp === null ? "?" : new Date(exp).toISOString()} passed, removed ${new Date(now).toISOString()}`;
    console.error(`[vibesquad] ${msg}`);
    try {
      const base = join(dirname(path), "teams", "_unassigned");
      if (isForbiddenRealHome(base)) continue;
      mkdirSync(base, { recursive: true });
      appendFileSync(join(base, "log.jsonl"), JSON.stringify({ ts: new Date(now).toISOString(), agent: "runner", lane: "unassigned", type: "metric", text: msg.slice(0, 240), refs: [] }) + "\n");
    } catch {
      /* the stderr line above is the fallback */
    }
  }
}

const parseCapFile = (text) => {
  const parsed = JSON.parse(String(text).replace(/^\uFEFF/, ""));
  const capped = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed.capped ?? parsed) : null;
  return capped && typeof capped === "object" && !Array.isArray(capped) ? capped : null;
};

/**
 * Drop expired caps from the file. Re-reads right before writing under the file lock so a cap added by a concurrent
 * writer is kept, and writes atomically so a reader never sees a half-written file. Best effort: a failure leaves the file as it was.
 */
export function pruneExpiredCapsFile(path, now = Date.now()) {
  let removed = [];
  try {
    updateJsonFileSync(path, (doc) => {
      removed = [];
      if (!doc || typeof doc !== "object" || Array.isArray(doc)) return doc;
      const hasWrapper = doc.capped && typeof doc.capped === "object" && !Array.isArray(doc.capped);
      const current = hasWrapper ? doc.capped : doc;
      const live = {};
      for (const [k, v] of Object.entries(current)) {
        if (isCapExpired(v, now)) removed.push([k, v]);
        else live[k] = v;
      }
      return { ...(hasWrapper ? doc : {}), capped: live };
    }, { fallback: { capped: {} }, timeoutMs: 0 });
  } catch {
    return; /* best effort: leave file as it was */
  }
  logCapLapses(path, removed, now);
}

/** Read the raw `{ capped: { ... } }` object directly from disk (never merges in-memory opts). Expired caps are dropped and pruned from the file. */
function readDiskCaps(opts = {}) {
  const path = resolveCappedProvidersPath(opts);
  let capped;
  try {
    capped = parseCapFile(readFileSync(path, "utf8"));
  } catch {
    return {};
  }
  if (!capped) return {};
  const now = opts.now ?? Date.now();
  const live = {};
  let pruned = false;
  for (const [k, v] of Object.entries(capped)) {
    if (isCapExpired(v, now)) pruned = true;
    else live[k] = v;
  }
  if (pruned) pruneExpiredCapsFile(path, now);
  return live;
}

/** `{ capped: {...} }` with expired caps removed (and pruned from disk): what `vs cap list` shows. */
export function readLiveCapDoc(opts = {}) {
  return { capped: readDiskCaps(opts) };
}

function parseTimeMs(raw) {
  if (raw === undefined || raw === null || raw === "") return NaN;
  const num = typeof raw === "number" ? raw : /^\d+(\.\d+)?$/.test(String(raw).trim()) ? Number(raw) : NaN;
  return Number.isFinite(num) ? (num < 1e11 ? num * 1000 : num) : Date.parse(String(raw));
}

function isAutoFaultCapEntry(entry) {
  if (!entry || typeof entry !== "object") return false;
  const source = String(entry.source ?? "").trim().toLowerCase();
  const reason = String(entry.reason ?? "").trim();
  if (DELIBERATE_CAP_SOURCES.has(source)) return false;
  if (reason && DELIBERATE_REASON_RE.test(reason)) return false;
  if (AUTO_CAP_SOURCES.has(source)) return true;
  return Boolean(reason && AUTO_FAULT_REASON_RE.test(reason));
}

function normalizeUsageWindowName(raw) {
  const s = String(raw ?? "").trim().toLowerCase();
  if (!s) return "";
  if (s === "weekly" || s === "7d" || s === "7-day" || s === "week") return "weekly";
  if (s === "5h" || s === "5-hour" || s === "5 hour" || s === "session") return "5h";
  if (s === "monthly" || s === "30d" || s === "31d" || s === "month") return "monthly";
  if (s === "daily" || s === "24h" || s === "day") return "daily";
  return s;
}

function capWindowName(entry) {
  if (!entry || typeof entry !== "object") return "";
  const direct = normalizeUsageWindowName(entry.window ?? entry.quotaWindow);
  if (direct) return direct;
  const reason = String(entry.reason ?? "").toLowerCase();
  if (/\b(?:weekly|7d|7-day|week)\b/.test(reason)) return "weekly";
  if (/\b(?:5h|5-hour|5 hour|session)\b/.test(reason)) return "5h";
  if (/\b(?:monthly|30d|31d|month)\b/.test(reason)) return "monthly";
  if (/\b(?:daily|24h|day)\b/.test(reason)) return "daily";
  return "";
}

function isPoolReadingFor(item, targetFamily) {
  if (!item || typeof item !== "object" || !targetFamily) return false;
  if (item.model) return false;
  const itemId = item.id ?? item.provider ?? item.sourceId;
  if (!itemId || isModelCap(itemId)) return false;
  if (!providerModeKey(itemId)) return false;
  if (targetFamily === GROK_SUB_POOL) return quotaPoolOf(itemId) === targetFamily;
  return capKin(targetFamily).includes(normalizeProviderFamily(itemId));
}

function isUsageItemFresh(w, entry, now) {
  if (!w || typeof w !== "object") return false;
  const resetMs = capExpiryMs(w);
  if (resetMs !== null && resetMs <= now) return false;
  const rawSeen = w.checkedAt ?? w.at ?? entry?.checkedAt ?? entry?.at;
  if (rawSeen !== undefined && rawSeen !== null && rawSeen !== "") {
    const seenMs = parseTimeMs(rawSeen);
    if (!Number.isFinite(seenMs)) return false;
    const winName = String(w.window ?? w.label ?? w.name ?? "").trim().toLowerCase();
    const winMs = USAGE_WINDOW_MS[winName] ?? 0;
    const heldToReset = resetMs !== null && winMs > USAGE_MAX_AGE_MS && resetMs - now <= winMs;
    const maxAge = heldToReset ? Math.max(USAGE_MAX_AGE_MS, winMs) : USAGE_MAX_AGE_MS;
    if (now - seenMs > maxAge) return false;
  }
  return true;
}

function findCapEntryMatching(caps, matches, now) {
  if (!caps) return null;
  if (Array.isArray(caps)) {
    return caps.some(matches) ? { reason: "capped" } : null;
  }
  if (caps instanceof Set) {
    for (const id of caps) {
      if (matches(id)) return { reason: "capped" };
    }
    return null;
  }
  if (typeof caps === "object") {
    for (const [k, v] of Object.entries(caps)) {
      if (!matches(k)) continue;
      if (v === false || v === null || v === undefined || v === 0 || v === "false" || v === "") continue;
      if (typeof v === "object" && isCapExpired(v, now)) continue;
      return typeof v === "object" ? v : { reason: String(v) };
    }
  }
  return null;
}

function findCapEntry(caps, targetFamily, now = Date.now()) {
  if (!caps) return null;
  for (const f of capKin(targetFamily)) {
    const hit = findCapEntryMatching(caps, id => normalizedCapKey(id) === f, now);
    if (hit) return hit;
  }
  return null;
}

/** Store model-scoped caps under their model key and pool caps under their family key. */
export function normalizedCapKey(value) {
  return modelCapKey(value) || normalizeProviderFamily(value);
}

export function isCheapModelCapUsage(entry) {
  return isCheapModelCap(entry?.id) && usageEntryStatus(entry) === "exhausted";
}

export function isModelCapUsage(entry) {
  return isModelCap(entry?.id) && usageEntryStatus(entry) === "exhausted";
}

export function readCappedProviders(opts = {}) {
  const result = {};
  const now = opts.now ?? Date.now();

  // In-memory overrides (array / Set / object) take priority.
  const overrides = opts.cappedProviders;
  if (overrides) {
    if (Array.isArray(overrides)) {
      for (const id of overrides) {
        const family = normalizedCapKey(id);
        if (family) result[family] = { reason: "capped", updatedAt: null };
      }
    } else if (overrides instanceof Set) {
      for (const id of overrides) {
        const family = normalizedCapKey(id);
        if (family) result[family] = { reason: "capped", updatedAt: null };
      }
    } else if (typeof overrides === "object") {
      for (const [k, v] of Object.entries(overrides)) {
        const family = normalizedCapKey(k);
        if (!family) continue;
        if (v === false || v === null || v === undefined || (typeof v === "object" && isCapExpired(v, now))) {
          delete result[family];
          continue;
        }
        result[family] =
          v && typeof v === "object" ? v : { reason: String(v ?? "capped"), updatedAt: null };
      }
    }
  }

  // Disk caps: only read when explicitly enabled or the path env var is set,
  // so unit tests passing mock usageProviders aren't polluted by host disk state.
  const readDisk = (opts.useDiskCaps === true || !!process.env.VIBESQUAD_CAPPED_PROVIDERS_PATH) && opts.ignoreDiskCaps !== true;
  if (readDisk) {
    const disk = readDiskCaps(opts);
    for (const [k, v] of Object.entries(disk)) {
      const family = normalizedCapKey(k);
      if (!family) continue;
      result[family] = v && typeof v === "object" ? v : { reason: String(v ?? "capped"), updatedAt: null };
    }
  }

  return result;
}

/** An entry the owner set with no explicit reset time (a manual `vs cap`), or a non-object flag: never auto-shortened. */
function hasNoExplicitReset(entry) {
  if (!entry || typeof entry !== "object") return true;
  return !["resetsAt", "resetAt", "resetTime"].some((k) => entry[k] !== undefined && entry[k] !== null && entry[k] !== "");
}

/**
 * Write or lift a provider cap. `keepLonger: true` (the automatic breakers, idea-826 M1): inside the file lock, a live cap
 * that ends at or after this one (or a manual cap with no reset time) is kept as is, so a concurrent `vs cap` or a longer
 * breaker cap is never shortened by a read-then-write race.
 */
export function setProviderCapped(providerId, capped = true, { reason = "manual cap", normalizeKey = true, ttlMs, keepLonger = false, ...opts } = {}) {
  const key = normalizeKey ? normalizedCapKey(providerId) : String(providerId ?? "").trim().toLowerCase();
  if (!key) return readCappedProviders(opts);

  const path = resolveCappedProvidersPath(opts);
  const now = opts.now ?? Date.now();
  let lapsed = [];
  const next = updateJsonFileSync(
    path,
    (doc) => {
      lapsed = [];
      if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
        throw new Error(`Invalid capped-providers.json structure at ${path}`);
      }
      const hasWrapper = doc.capped && typeof doc.capped === "object" && !Array.isArray(doc.capped);
      const rawMap = hasWrapper ? doc.capped : doc;
      const live = {};
      for (const [k, v] of Object.entries(rawMap)) {
        if (!isCapExpired(v, now)) live[k] = v;
        else lapsed.push([k, v]);
      }
      const cur = live[key];
      const until = Number.isFinite(ttlMs) && ttlMs > 0 ? now + ttlMs : Infinity;
      if (capped && keepLonger && cur !== undefined && (hasNoExplicitReset(cur) || !(capExpiryMs(cur) < until))) {
        // keep the longer cap
      } else if (capped) {
        live[key] = { reason, updatedAt: new Date(now).toISOString(), ...(Number.isFinite(ttlMs) && ttlMs > 0 ? { resetsAt: now + ttlMs } : {}) };
      } else {
        delete live[key];
        if (!normalizeKey) {
          const canonicalKey = normalizedCapKey(key);
          if (canonicalKey && canonicalKey !== key) delete live[canonicalKey];
        }
      }
      return { ...(hasWrapper ? doc : {}), capped: live };
    },
    { fallback: { capped: {} }, ...opts },
  );
  logCapLapses(path, lapsed, now);
  return next.capped;
}

/** Hard quota line for a family (agy-claude trips earlier). The one place routing and the review-waits hint read it. */
export function quotaHardLine(targetFamily, threshold = QUOTA_FAILOVER_THRESHOLD, { role, now = Date.now(), explicitPick = false, useLastQuota = false } = {}) {
  const defaultThreshold = typeof threshold !== "number" || !Number.isFinite(threshold) || threshold === QUOTA_FAILOVER_THRESHOLD;
  let line = typeof threshold === "number" && Number.isFinite(threshold) ? threshold : QUOTA_FAILOVER_THRESHOLD;
  if (targetFamily === AGY_CLAUDE_FAMILY) line = Math.min(line, AGY_CLAUDE_FAILOVER_THRESHOLD);
  if (useLastQuota && CONFERENCE_LAST_QUOTA_FAMILIES.has(targetFamily) && defaultThreshold) return 100;
  // Manual picks can use the direct provider's remaining headroom. Shared
  // pools and custom thresholds retain their own limits.
  if (explicitPick && !ROUTE_POOLS[targetFamily] && line === QUOTA_FAILOVER_THRESHOLD) return PIN_AND_REVIEW_QUOTA_THRESHOLD;
  const reset = REVIEW_QUOTA_RESET_MS.get(targetFamily);
  if (reset !== undefined && now < reset) {
    const key = legacyProfileRole(role)?.role ?? normWorkKey(role);
    if (key === "review" || key === "ux-review") return Math.max(line, PIN_AND_REVIEW_QUOTA_THRESHOLD);
  }
  return line;
}

/** Is one usage object (row or window) at/over `limit`: usedPct >= limit or remainingPct <= 100 - limit. */
export function usageOverLine(o, limit) {
  const used = typeof o?.usedPct === "number" && Number.isFinite(o.usedPct) ? o.usedPct : null;
  const rem = typeof o?.remainingPct === "number" && Number.isFinite(o.remainingPct) ? o.remainingPct : null;
  return (used !== null && used >= limit) || (rem !== null && rem <= 100 - limit);
}

/** A usage entry's windows (flat or report.*) and lowercase status. */
export function usageEntryWindows(entry) {
  return Array.isArray(entry?.windows) ? entry.windows : Array.isArray(entry?.report?.windows) ? entry.report.windows : [];
}
export function usageEntryStatus(entry) {
  return String(entry?.status ?? entry?.report?.status ?? "").trim().toLowerCase();
}

/**
 * The window(s) actually binding a hard cap (usedPct >= threshold, or remainingPct <= 100 - threshold), for messages only
 * (idea-1660). Returns { binding: [{window, usedPct, resetsAt}], others: [{window, usedPct}], window, usedPct, resetsAt }
 * where window/usedPct/resetsAt describe the binding window with the LATEST reset (the cap lifts when every binding
 * window has reset); null when no window binds (top-level-only rows or status caps).
 */
export function bindingQuotaWindows(entry, threshold = QUOTA_FAILOVER_THRESHOLD, now) {
  // Same capped test as routing and the review-waits reset (usageOverLine/usageEntryWindows), so the detail never disagrees.
  const checkClock = typeof now === "number" && Number.isFinite(now);
  const binding = [];
  const others = [];
  for (const w of usageEntryWindows(entry)) {
    if (!w || typeof w !== "object" || (checkClock && !isUsageItemFresh(w, entry, now))) continue;
    const used = typeof w.usedPct === "number" && Number.isFinite(w.usedPct) ? w.usedPct : typeof w.remainingPct === "number" && Number.isFinite(w.remainingPct) ? 100 - w.remainingPct : null;
    if (used === null) continue;
    const name = String(w.window ?? w.label ?? w.name ?? "").trim() || "quota";
    const ms = parseTimeMs(w.resetsAt ?? w.resetAt);
    if (usageOverLine(w, threshold)) binding.push({ window: name, usedPct: used, resetsAt: Number.isFinite(ms) ? new Date(ms).toISOString() : null, ms });
    else others.push({ window: name, usedPct: used });
  }
  if (!binding.length) return null;
  const pick = [...binding].sort((a, b) => (Number.isFinite(b.ms) ? b.ms : -Infinity) - (Number.isFinite(a.ms) ? a.ms : -Infinity))[0];
  return {
    binding: binding.map(({ window, usedPct, resetsAt }) => ({ window, usedPct, resetsAt })),
    others,
    window: pick.window,
    usedPct: pick.usedPct,
    resetsAt: pick.resetsAt,
  };
}

/** "5h window 100% until <iso> (weekly 76%)" for a family's usage entry; "" when no window binds. */
export function describeQuotaBinding(entry, threshold = QUOTA_FAILOVER_THRESHOLD, now) {
  const b = bindingQuotaWindows(entry, threshold, now);
  if (!b) return "";
  const rest = [...b.binding.filter((x) => x.window !== b.window).map((x) => `${x.window} ${x.usedPct}%`), ...b.others.map((x) => `${x.window} ${x.usedPct}%`)];
  return `${b.window} window ${b.usedPct}%${b.resetsAt ? ` until ${b.resetsAt}` : ""}${rest.length ? ` (${rest.join(", ")})` : ""}`;
}

/**
 * Earliest future reset timestamp (ISO string) across a list of capped pool quotas / entries, or null.
 * Used when every provider is capped so the spawn refusal tells the caller when the next pool opens.
 */
export function nextQuotaResetAt(items = [], now = Date.now()) {
  let earliest = Infinity;
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || typeof item !== "object") continue;
    const ms = parseTimeMs(item.resetsAt ?? item.fallbackWeeklyResetsAt);
    if (Number.isFinite(ms) && ms > now && ms < earliest) earliest = ms;
  }
  return Number.isFinite(earliest) ? new Date(earliest).toISOString() : null;
}

/**
 * Live quota-window caps (read-only, idea-1713): one row per family with a window at/over the hard line, for `vs cap list`.
 * Not manual caps: they lift on their own at `resetsAt` and `vs cap clear` does not touch them.
 * @returns {{family: string, kind: "quota", readOnly: true, window: string, usedPct: number, resetsAt: string | null, threshold: number, others: {window: string, usedPct: number}[], summary: string}[]}
 */
export function quotaWindowCaps(usageProviders = [], now = Date.now()) {
  const out = [];
  for (const entry of extractUsageList(usageProviders)) {
    const id = entry?.id ?? entry?.provider ?? entry?.sourceId;
    if (isModelCap(id)) continue;
    const family = normalizeProviderFamily(id);
    if (!family) continue;
    const threshold = quotaHardLine(family);
    const b = bindingQuotaWindows(entry, threshold, now);
    if (!b) continue;
    const rest = [...b.binding.filter((x) => x.window !== b.window), ...b.others];
    out.push({
      family,
      kind: "quota",
      readOnly: true,
      window: b.window,
      usedPct: b.usedPct,
      resetsAt: b.resetsAt,
      threshold,
      others: rest.map((x) => ({ window: x.window, usedPct: x.usedPct })),
      summary: `${b.window} window ${b.usedPct}%${b.resetsAt ? ` until ${b.resetsAt}` : ""}${rest.length ? ` (${rest.map((x) => `${x.window} ${x.usedPct}%`).join(", ")})` : ""}`,
    });
  }
  return out;
}

// A shared lineage is not proof of available Grok Build usage. Check the subscription
// itself, and age any snapshot retained by a caller since liveQuotaUsage read it.
function grokUsageKnown(entry, now, hard) {
  if (!["", "ok"].includes(usageEntryStatus(entry))) return false;
  return [entry, ...usageEntryWindows(entry)].some(w => {
    if (!Number.isFinite(w?.usedPct) || w.usedPct < 0) return false;
    if (w.resetsAt != null && !(Date.parse(w.resetsAt) > now)) return false;
    const checked = w.checkedAt ?? w.at ?? entry.checkedAt ?? entry.at;
    // A bare hard cap supplied by a caller still binds. An untimed percentage
    // below it cannot establish headroom for automatic routing.
    if (checked == null) return w.usedPct >= hard;
    const age = now - (typeof checked === "number" ? checked : Date.parse(checked));
    return age >= 0 && age <= GROK_USAGE_MAX_AGE_MS;
  });
}

/**
 * Quota verdict for one family: { overQuota, reason, usedPct } (hard line) + { softOverQuota, softThreshold, softReason }
 * (the soft line; never set for interruptible work, opts.stakes/kind/role) + hasRow: false when no usage row or cap
 * speaks for the family. Stale readings never get here (limits-read.mjs usageFromLimits drops rows older than
 * QUOTA_READING_MAX_AGE_MS), so a stale row reads as no row (C fu1 L4: the soft pass ranks no-row families last).
 */
export function isProviderOverQuota(providerId, usageProviders = [], threshold = QUOTA_FAILOVER_THRESHOLD, opts = {}) {
  const targetModel = modelCapKey(providerId);
  // Registry scope identifies the pool for exact model checks, including
  // effort suffixes that legacy provider aliases can interpret differently.
  const targetFamily = quotaPoolOf((targetModel && registryRow(targetModel)?.pool) || providerId);
  if (!targetFamily) {
    return { overQuota: false, reason: null, usedPct: null, softOverQuota: false, softThreshold: null, softReason: null, hasRow: false };
  }
  const now = typeof opts.now === "number" && Number.isFinite(opts.now) ? opts.now : Date.now();
  const limitThreshold = quotaHardLine(targetFamily, threshold, opts);
  const normalLine = opts.useLastQuota === true ? quotaHardLine(targetFamily, threshold, { ...opts, useLastQuota: false, explicitPick: false }) : limitThreshold;

  // B2: a disabled provider is permanently over quota, whatever the caps / usage rows say.
  if (isProviderDisabled(targetFamily, opts)) {
    return { overQuota: true, reason: `${targetFamily} is disabled (providers.disabled)`, capDetail: "disabled in settings; not a quota window", usedPct: 100, softOverQuota: false, softThreshold: null, softReason: null, hasRow: true, disabled: true };
  }

  const list = extractUsageList(usageProviders);
  const matching = list.filter(item => matchesProvider(item, targetFamily, targetModel));
  const recoveryLine = Math.max(0, normalLine - AUTO_CAP_RECOVERY_MARGIN);
  // An auto-fault cap clears early only on a reading that proves recovery for the same pool and same window,
  // with a real number safely below the hard line (hysteresis against flapping) and checkedAt in (capUpdatedMs, now].
  // Caps with unknown windows run until resetsAt; manual caps never clear early.
  const hasLaterHealthyReading = (capEntry) => {
    if (!isAutoFaultCapEntry(capEntry)) return false;
    const capWindow = capWindowName(capEntry);
    if (!capWindow) return false;
    const capUpdatedMs = parseTimeMs(capEntry.updatedAt ?? capEntry.at);
    if (!Number.isFinite(capUpdatedMs)) return false;
    return matching.some(item => {
      if (!isPoolReadingFor(item, targetFamily)) return false;
      if (!["", "ok"].includes(usageEntryStatus(item))) return false;
      return usageEntryWindows(item).some(w => {
        if (!w || typeof w !== "object") return false;
        if (normalizeUsageWindowName(w.window ?? w.label ?? w.name) !== capWindow) return false;
        const used = typeof w.usedPct === "number" && Number.isFinite(w.usedPct)
          ? w.usedPct
          : typeof w.remainingPct === "number" && Number.isFinite(w.remainingPct) ? 100 - w.remainingPct : null;
        if (used === null || used < 0 || used > 100) return false;
        const seenMs = parseTimeMs(w.checkedAt ?? w.at ?? item.checkedAt ?? item.at);
        if (!Number.isFinite(seenMs) || seenMs <= capUpdatedMs || seenMs > now) return false;
        if (!isUsageItemFresh(w, item, now)) return false;
        return used < recoveryLine;
      });
    });
  };
  const resetIsoOf = (e) => {
    const ms = capExpiryMs(e);
    return ms !== null && ms > now ? new Date(ms).toISOString() : null;
  };

  const checkCaps = (caps, checkFamily = true) => {
    const familyCap = checkFamily ? findCapEntry(caps, targetFamily, now) : null;
    const activeFamilyCap = familyCap && !hasLaterHealthyReading(familyCap);
    const cap = activeFamilyCap ? familyCap : targetModel
      ? findCapEntryMatching(caps, id => capBlocksModel(id, targetModel, targetFamily), now)
      : null;
    if (!cap) return null;
    const key = activeFamilyCap ? targetFamily : targetModel;
    return { overQuota: true, reason: `${key} is marked capped`, capDetail: "manual cap, not a quota window; see vs cap list", resetsAt: resetIsoOf(cap), usedPct: 100, softOverQuota: false, softThreshold: null, softReason: null, hasRow: true };
  };

  // In-memory cap overrides are checked first.
  const memoryBlock = checkCaps(opts.cappedProviders);
  if (memoryBlock) return memoryBlock;

  // A manual cap or failure always outranks a healthy sample, even when
  // restart callers append the cap after the live rows, unless an auto-fault has expired or been superseded by a newer healthy reading.
  const liveMatching = matching.filter(item => {
    const st = usageEntryStatus(item);
    if (["unavailable", "error", "exhausted"].includes(st)) {
      if (isCapExpired(item, now)) return false;
      if (hasLaterHealthyReading(item)) return false;
    }
    return true;
  });
  const entry = liveMatching.find(item => ["unavailable", "error", "exhausted"].includes(usageEntryStatus(item))) ?? liveMatching[0];

  // Persistent family caps fall back to disk when usage has no entry for the
  // provider. A model cap still applies alongside a pool usage reading.
  if ((!entry || targetModel) && opts.ignoreDiskCaps !== true) {
    const readDisk = opts.useDiskCaps === true || !!process.env.VIBESQUAD_CAPPED_PROVIDERS_PATH;
    if (readDisk) {
      const diskCaps = readCappedProviders({ ...opts, now });
      const diskBlock = checkCaps(diskCaps, !entry);
      if (diskBlock) return diskBlock;
    }
  }

  // Manual caps and provider faults bind both automatic routes and explicit pins.
  if (targetFamily === GROK_SUB_POOL && !["unavailable", "error", "exhausted"].includes(usageEntryStatus(entry))
      && !liveMatching.some(item => grokUsageKnown(item, now, limitThreshold))) {
    // A settings/cap lookup without a workload reports only configured blocks.
    // Routing (poolQuota) always specifies whether the pick is explicit.
    const policyOnly = !entry && opts.explicitPick == null && !opts.role && !opts.kind && !opts.stakes &&
      (opts.cappedProviders || opts.useDiskCaps || opts.profilesPath || opts.routingModes || opts.modes || opts.disabledProviders);
    const blocked = !opts.explicitPick && !policyOnly;
    return { status: "unknown", overQuota: blocked, autoCapOnly: true, reason: blocked ? "grok-sub usage unknown" : null,
      usedPct: null, softOverQuota: false, softThreshold: null, softReason: null, hasRow: false };
  }

  if (!entry) {
    return { overQuota: false, reason: null, usedPct: null, softOverQuota: false, softThreshold: null, softReason: null, hasRow: false };
  }

  const softLimit = resolveSoftQuotaThreshold(targetFamily, opts);
  const status = usageEntryStatus(entry);
  const rawWindows = liveMatching.length === 1 ? usageEntryWindows(entry) : liveMatching.flatMap(item => [item, ...usageEntryWindows(item)]);
  const windows = rawWindows.filter(w => isUsageItemFresh(w, entry, now));
  const entryFresh = isUsageItemFresh(entry, entry, now);

  if (status === "unavailable" || status === "error" || status === "exhausted") {
    const topUsed = typeof entry.usedPct === "number" && Number.isFinite(entry.usedPct) ? entry.usedPct : null;
    return {
      overQuota: true,
      reason: `${targetFamily} status is ${status}`,
      resetsAt: resetIsoOf(entry),
      usedPct: topUsed,
      softOverQuota: false,
      softThreshold: softLimit,
      softReason: null,
      hasRow: true,
    };
  }

  const topUsed = entryFresh && typeof entry.usedPct === "number" && Number.isFinite(entry.usedPct) ? entry.usedPct : null;
  const topRemaining = entryFresh && typeof entry.remainingPct === "number" && Number.isFinite(entry.remainingPct) ? entry.remainingPct : null;

  if (!entryFresh && windows.length === 0) {
    return { overQuota: false, reason: null, usedPct: null, softOverQuota: false, softThreshold: null, softReason: null, hasRow: false };
  }
  if (topUsed === null && topRemaining === null && windows.length === 0) {
    return { overQuota: false, reason: null, usedPct: null, softOverQuota: false, softThreshold: null, softReason: null, hasRow: false };
  }

  let maxWinUsed = null;
  let minWinRemaining = null;
  let fallbackWeekly = null;
  for (const w of windows) {
    if (!w || typeof w !== "object") continue;
    const wUsed = typeof w.usedPct === "number" && Number.isFinite(w.usedPct)
      ? w.usedPct
      : typeof w.remainingPct === "number" && Number.isFinite(w.remainingPct) ? 100 - w.remainingPct : null;
    if (typeof w.usedPct === "number" && Number.isFinite(w.usedPct)) {
      maxWinUsed = maxWinUsed === null ? w.usedPct : Math.max(maxWinUsed, w.usedPct);
    }
    if (typeof w.remainingPct === "number" && Number.isFinite(w.remainingPct)) {
      minWinRemaining = minWinRemaining === null ? w.remainingPct : Math.min(minWinRemaining, w.remainingPct);
    }
    const winName = String(w.window ?? w.label ?? w.name ?? "").trim().toLowerCase();
    if (winName === "weekly" && usageOverLine(w, FALLBACK_WEEKLY_QUOTA_THRESHOLD)) {
      const wReset = resetIsoOf(w);
      if (!fallbackWeekly || (wUsed ?? 0) > (fallbackWeekly.usedPct ?? 0)) {
        fallbackWeekly = { usedPct: wUsed ?? FALLBACK_WEEKLY_QUOTA_THRESHOLD, resetsAt: wReset };
      }
    }
  }

  let effectiveUsedPct = topUsed;
  if (topRemaining !== null) {
    effectiveUsedPct = Math.max(effectiveUsedPct ?? 0, Math.min(100, 100 - topRemaining));
  }
  if (maxWinUsed !== null) {
    effectiveUsedPct = effectiveUsedPct === null ? maxWinUsed : Math.max(effectiveUsedPct, maxWinUsed);
  }
  if (minWinRemaining !== null) {
    effectiveUsedPct = Math.max(effectiveUsedPct ?? 0, Math.min(100, 100 - minWinRemaining));
  }

  if ((entryFresh && usageOverLine(entry, limitThreshold)) || windows.some((w) => usageOverLine(w, limitThreshold))) {
    const reportedPct = effectiveUsedPct ?? limitThreshold;
    const binding = bindingQuotaWindows(entry, limitThreshold, now);
    const bw = describeQuotaBinding(entry, limitThreshold, now);
    const resetsAt = binding?.resetsAt ?? resetIsoOf(entry);
    // Only a measured percentage can bind automatic routing alone. A manual
    // cap or an exhausted/error status above always binds both routes.
    const pinLine = quotaHardLine(targetFamily, threshold, { ...opts, explicitPick: true });
    return {
      overQuota: true,
      ...(reportedPct < pinLine && { autoCapOnly: true }),
      reason: `${targetFamily} usage ${reportedPct}% >= ${limitThreshold}%`,
      // idea-1660: the binding window for refusal text only; `reason` stays stable (it is stored in labels/env).
      capDetail: bw ? `quota window: ${bw}` : null,
      resetsAt,
      usedPct: effectiveUsedPct,
      softOverQuota: false,
      softThreshold: softLimit,
      softReason: null,
      hasRow: true,
    };
  }

  // idea-2750: mark a fallback pool at or over 90% of its weekly limit so spill ranks healthier pools first
  // (never hard-refusing pools still under the 95% hard line).
  const fallbackWeeklyReason = fallbackWeekly
    ? `${targetFamily} weekly usage ${fallbackWeekly.usedPct}% >= ${FALLBACK_WEEKLY_QUOTA_THRESHOLD}%`
    : null;
  const fallbackWeeklyMeta = fallbackWeekly
    ? {
        fallbackWeeklyOverQuota: true,
        fallbackWeeklyUsedPct: fallbackWeekly.usedPct,
        fallbackWeeklyReason,
        fallbackWeeklyResetsAt: fallbackWeekly.resetsAt,
        ...(opts.fallback === true ? { fallbackWeekly: true } : {}),
      }
    : {};

  const almostUsedUpMeta = opts.useLastQuota === true && limitThreshold > normalLine
    && ((entryFresh && usageOverLine(entry, normalLine)) || windows.some((w) => usageOverLine(w, normalLine)))
    ? { almostUsedUp: true, normalThreshold: normalLine }
    : {};

  // Soft quota line (@per PLAN_PER_QUOTA_FIT_1126 C): under hard line, >= soft line -> interruptible work only.
  if (!isInterruptibleWork(opts)) {
    const softRemainingTrigger = 100 - softLimit;
    const softByTopUsed = topUsed !== null && topUsed >= softLimit;
    const softByTopRemaining = topRemaining !== null && topRemaining <= softRemainingTrigger;
    const softByWinUsed = maxWinUsed !== null && maxWinUsed >= softLimit;
    const softByWinRemaining = minWinRemaining !== null && minWinRemaining <= softRemainingTrigger;
    if (softByTopUsed || softByTopRemaining || softByWinUsed || softByWinRemaining) {
      const reportedPct = effectiveUsedPct ?? softLimit;
      return {
        overQuota: false,
        reason: null,
        usedPct: effectiveUsedPct,
        softOverQuota: true,
        softThreshold: softLimit,
        softReason: `${targetFamily} pool ${reportedPct}% >= soft ${softLimit}: interruptible only`,
        hasRow: true,
        ...fallbackWeeklyMeta,
        ...almostUsedUpMeta,
      };
    }
  }

  return {
    overQuota: false,
    reason: null,
    usedPct: effectiveUsedPct,
    softOverQuota: false,
    softThreshold: softLimit,
    softReason: null,
    hasRow: true,
    ...fallbackWeeklyMeta,
    ...almostUsedUpMeta,
  };
}

export function poolQuota(pool, usage, opts = {}) {
  const now = typeof opts.now === "number" && Number.isFinite(opts.now) ? opts.now : Date.now();
  const hardOpts = { ...opts, now, explicitPick: opts.explicitPick ?? false };
  const hard = quotaHardLine(quotaPoolOf(pool), opts.threshold, hardOpts);
  const q = isProviderOverQuota(pool, usage, opts.threshold, hardOpts);
  return { ...q, hard, softThreshold: isInterruptibleWork(opts) ? null : q.softThreshold };
}

function lookupProfileInList(nameOrProfile, list, lane) {
  if (!nameOrProfile) return null;
  if (typeof nameOrProfile === "object") return nameOrProfile;
  const raw = String(nameOrProfile).trim();
  if (!raw) return null;
  const resolved = coordinatorProfileAlias(raw, lane) ?? BUILTIN_ALIASES[raw] ?? raw;
  const exact = list.find((p) => p && p.name === resolved);
  if (exact) return exact;
  const byId = list.find((p) => p && p.id && p.id === raw);
  if (byId) return byId;
  const lower = resolved.toLowerCase();
  const ci = list.find((p) => p && String(p.name || "").toLowerCase() === lower);
  if (ci) return ci;
  return null;
}

/**
 * `opts.skipCandidate(profile) -> boolean` (idea-1517): failover candidates it returns true for are never picked (a Review
 * spawn passes "is the writer's family", so an old review name never soft- or hard-fails over into it).
 */
export function resolveProfileWithFailover(requestedNameOrProfile, profiles = [], usageProviders = [], opts = {}) {
  const defaultPool = registeredDefaultProfiles || BUILTIN_FALLBACK_PROFILES;
  const effectiveProfiles =
    Array.isArray(profiles) && profiles.length > 0
      ? profiles
      : defaultPool;

  const stored =
    lookupProfileInList(requestedNameOrProfile, effectiveProfiles, opts.lane) ||
    lookupProfileInList(requestedNameOrProfile, defaultPool, opts.lane);
  if (!stored) {
    return {
      profile: null,
      failedOver: false,
      fromProfile: typeof requestedNameOrProfile === "string" ? requestedNameOrProfile : null,
      toProfile: null,
      reason: null,
    };
  }

  const advertisements = opts.advertisedModels ?? cachedModelLists();
  const migrate = p => {
    const model = migrateProviderModelId(p.provider, p.model);
    return model === p.model ? p : { ...p, model };
  };
  const profile = migrate(stored);
  const { skipCandidate, ...restOpts } = opts ?? {};
  const checkOpts = { ...restOpts, routingModes: readRoutingModes(restOpts), role: opts?.role ?? profile.name };
  const stakesLadder = stakesTier(opts.stakes) ? loadStakesLadder() : null;
  const legacyProfileRoleKey = LEGACY_PROFILE_ROLES[profile.name] ?? profile.role;
  const review = legacyProfileRoleKey === "review" || legacyProfileRoleKey === "ux-review";
  const modelCaps = [
    ...extractUsageList(usageProviders).filter(isModelCapUsage).map(entry => entry.id),
    ...Object.keys(readCappedProviders(checkOpts)).filter(isModelCap),
  ];
  const modelCapped = (model, pool) => Boolean(model && modelCaps.some(cap => capBlocksModel(cap, model, pool)));
  const explicitModel = opts.explicitModel ? migrateProviderModelId(stored.provider, opts.explicitModel) : "";
  const explicitEffort = typeof opts.explicitEffort === "string" ? opts.explicitEffort.trim() : "";
  const stakesRouteFor = (p, pinnedModel = "") => {
    // Lead effort defaults (e.g. Gemini Neon high, non-Neon lead pin medium) apply at normal stakes too, not only tiered stakes.
    if (!stakesLadder && p.role !== "lead" && legacyProfileRoleKey !== "lead") return null;
    const explicit = p === profile && (pinnedModel || explicitEffort)
      ? { model: Boolean(pinnedModel), effort: Boolean(explicitEffort) }
      : false;
    return resolveStakesRoute(p.provider, p, opts.stakes, explicit, {
      ...(stakesLadder ? { ladder: stakesLadder } : {}),
      review,
      role: legacyProfileRoleKey,
      routingModes: checkOpts.routingModes,
      caps: modelCaps,
      ...(pinnedModel ? { pinnedModel } : {}),
    });
  };
  const targetModel = p => migrateProviderModelId(p.provider, stakesRouteFor(p)?.model || p.model);
  // Check catalog availability against the effective launch effort (routed/default/pinned), not only the saved profile effort.
  const effectiveEffort = p => {
    if (p === profile && explicitEffort) return explicitEffort;
    const sr = stakesRouteFor(p, p === profile ? explicitModel : "");
    return sr?.apply && sr.effort ? sr.effort : p.thinkingOptionId;
  };
  // idea-3109 r6 M1: a caller's explicit model pin on the requested profile's own provider is governed by explicit
  // eligibility (only `off` blocks), not by the automatic stakes-ladder rung.
  const blocked = p => {
    if (explicitModel && p === profile) return isModelHardDisabled(p.provider, explicitModel, checkOpts);
    const sr = stakesRouteFor(p);
    if (sr?.ineligible) return true;
    const model = targetModel(p);
    // idea-3109 r6 H1: a ladder rung replaces the saved model at launch, so the launch model's mode governs.
    if (sr?.apply && sr.model && model !== p.model) return isModelAutoDisabled(p.provider, model, checkOpts);
    return isProfileDisabled(p, checkOpts) || (model !== p.model && isModelAutoDisabled(p.provider, model, checkOpts));
  };
  const available = (p, model = p.model) => availableCheapModel(p.provider, model, effectiveEffort(p), {
    advertisedModels: advertisements, caps: modelCaps, routingModes: checkOpts.routingModes,
  }) !== null;
  const primaryModel = opts.requestedModel || explicitModel || targetModel(profile);
  const unavailable = !available(profile, primaryModel);
  const primary = spawnFamily(profile.provider, primaryModel);
  const primaryModelCapped = modelCapped(primaryModel, primary);
  const regionBlockedModel = [profile.model, targetModel(profile)].find(isRegionGated);
  const regionBlocked = Boolean(regionBlockedModel);
  let check = regionBlocked
    ? { overQuota: true, reason: `region-blocked: ${regionBlockedModel}` }
    : poolQuota(primary, usageProviders, checkOpts);
  if (primaryModelCapped && !regionBlocked && !check.overQuota) {
    check = { ...check, overQuota: true, reason: `model-capped: ${primaryModel}`, modelCapped: true };
  }
  if (unavailable && !regionBlocked && !primaryModelCapped) {
    check = { ...check, overQuota: true, reason: `model-unavailable: ${primaryModel}`, disabled: true };
  }
  if (!check.overQuota && blocked(profile)) {
    check = { ...check, overQuota: true, reason: `${profile.name} is disabled for automatic routing`, disabled: true };
  }
  if (!check.overQuota && !check.softOverQuota && !opts.slots && !opts.modality) {
    return {
      profile,
      failedOver: false,
      fromProfile: null,
      toProfile: null,
      reason: null,
    };
  }

  const seen = new Set([profile.name]);
  const candidates = [];
  const lookup = name =>
    lookupProfileInList(name, effectiveProfiles) ||
    lookupProfileInList(name, defaultPool) ||
    lookupProfileInList(name, BUILTIN_FALLBACK_PROFILES);
  const push = (candidate, fallback = null) => {
    if (!candidate?.name) return;
    // idea-3109 r6 H1: an ineligible saved profile must not hide the shipped same-name profile (another model).
    if (seen.has(candidate.name)) {
      const shipped = fallback ?? (candidate.name === profile.name && candidate !== stored ? candidate : null);
      const key = shipped && `${shipped.name}\u0000${migrate(shipped).model}`;
      if (shipped && candidate.name === profile.name && migrate(shipped).model !== profile.model && !seen.has(key)) {
        seen.add(key);
        candidates.push({ candidate: shipped, fallback: null });
      }
      return;
    }
    seen.add(candidate.name);
    candidates.push({ candidate, fallback: fallback && fallback !== candidate && fallback.model !== candidate.model ? fallback : null });
  };
  const builtinFallbackFor = stored => {
    if (!stored?.name) return null;
    const builtin = lookupProfileInList(stored.name, defaultPool) || lookupProfileInList(stored.name, BUILTIN_FALLBACK_PROFILES);
    return builtin && builtin !== stored && builtin.provider === stored.provider && builtin.role === stored.role && builtin.model !== stored.model
      ? builtin : null;
  };

  const curFamily = normalizeProviderFamily(profile.provider);
  const coordinator = profile.role === "lead" || profile.role === "brainstorm";
  if (coordinator) {
    const chain = ROLE_PROVIDER_CHAINS[profile.role];
    for (const provider of chain) {
      // A model-level block can leave the same runner available to another model.
      if (provider === curFamily && !check.disabled && !check.modelCapped && !regionBlocked) continue;
      const candidate = coordinatorProfileForProvider(profile.role, provider, opts);
      if (!candidate) continue;
      const stored = lookup(candidate.name);
      if (stored?.provider === candidate.provider && stored.role === candidate.role) {
        push(stored, candidate);
      } else {
        push(candidate);
      }
    }
  } else {
    const pushStored = c => push(c, builtinFallbackFor(c));
    pushStored(lookup(counterpartProfileName(profile.name)));
    for (const name of ROLE_FAILOVER_CHAINS[profile.name] || []) pushStored(lookup(name));
    for (const p of effectiveProfiles) {
      if (p?.role === profile.role && (LEGACY_PROFILE_ROLES[p.name] ?? p.role) === legacyProfileRoleKey && (normalizeProviderFamily(p.provider) !== curFamily || regionBlocked || check.modelCapped || (check.disabled && !isProfileDisabled(p, checkOpts)))) {
        pushStored(lookup(p.name));
      }
    }
  }

  // idea-3109 r13 H2: a Lead never downshifts to cheap/mechanical rungs (matches role-route.mjs and resolveStakesRoute).
  const effectiveStakes = !review && legacyProfileRoleKey === "lead" && stakesTier(opts.stakes) === "cheap"
    ? "normal"
    : opts.stakes;
  const forcedTier = stakesTier(effectiveStakes);
  const roleFit = b => b.role === "*" || b.role === legacyProfileRoleKey;
  const allowedBelowTop = b => ["normal", "mid", "cheap", "mechanical"].includes(b.stakes);
  const cheapFit = b => b.stakes === "cheap" || b.stakes === "mechanical";
  // Coordinator defaults can be top-tier. A legacy worker fallback must honor
  // the source's cheap-only fit and the mechanical stakes ceiling.
  const sourceFits = registryRow(profile.model)?.bestRoles.filter(roleFit);
  const mechanicalLadder = forcedTier === "cheap" ? stakesLadder : null;
  const cheapOnly = forcedTier === "cheap"
    || (!forcedTier && !coordinator && sourceFits?.length && sourceFits.every(cheapFit));
  const choices = [{ pool: primary, model: regionBlockedModel ?? profile.model, quota: check, profile }];
  const exclusions = {};
  const evaluateCandidate = rawCandidate => {
    const cand = migrate(rawCandidate);
    if (!cand.provider || manualOnly.has(cand.name)) return { skip: true };
    const row = registryRow(cand.model);
    const routed = mechanicalLadder && resolveStakesRoute(cand.provider, cand, opts.stakes, false, { ladder: mechanicalLadder, role: legacyProfileRoleKey, routingModes: checkOpts.routingModes });
    const model = migrateProviderModelId(cand.provider, routed?.model ?? cand.model);
    const modelRow = registryRow(model);
    if (isRegionGated(row) || isRegionGated(modelRow)) return { name: cand.name, exclusion: "region-blocked" };
    const fits = modelRow?.bestRoles.filter(model === cand.model ? roleFit : () => true);
    const eligible = !modelRow || (modelRow.status === "active" && (cheapOnly ? fits.some(cheapFit)
      : coordinator || forcedTier === "top" || fits.some(allowedBelowTop)));
    if (!eligible || (row && (row.status !== "active" || !row.bestRoles.some(roleFit)))) {
      return { name: cand.name, exclusion: "inactive-or-role" };
    }
    const target = model === cand.model ? cand : { ...cand, model, thinkingOptionId: routed?.effort ?? cand.thinkingOptionId };
    const candTargetModel = targetModel(target);
    const pool = spawnFamily(target.provider, target.model);
    if (modelCapped(model, pool) || modelCapped(candTargetModel, pool)) return { name: cand.name, exclusion: "model-capped" };
    if (!available(target, candTargetModel)) return { name: cand.name, exclusion: "model-unavailable" };
    if (skipCandidate?.(target) || blocked(target)) return { name: cand.name, exclusion: "excluded-or-disabled" };
    const q = poolQuota(pool, usageProviders, { ...checkOpts, fallback: !review });
    return {
      choice: {
        pool, model, profile: target, quota: q,
        fallbackWeekly: !review && Boolean(q.fallbackWeeklyOverQuota),
        fallbackWeeklyUsedPct: q.fallbackWeeklyUsedPct,
        late: coordinator && modelRow?.lateFor?.includes(profile.role),
      },
    };
  };
  for (const { candidate: storedCandidate, fallback } of candidates) {
    let res = evaluateCandidate(storedCandidate);
    if (res.exclusion && fallback) {
      const fb = evaluateCandidate(fallback);
      if (fb.choice) res = fb;
    }
    if (res.skip) continue;
    if (res.exclusion) {
      exclusions[res.name] = res.exclusion;
      continue;
    }
    choices.push(res.choice);
  }
  const { pick, ...spill } = rankSpill(choices, { ...opts, role: legacyProfileRoleKey, useScores: false, useOwnerChain: true, exclusions });
  if (!pick) {
    // Keep quota-blocked profiles for the review wait path.
    if (unavailable) exclusions[profile.name] = "model-unavailable";
    const nextResetAt = nextQuotaResetAt(choices.map(c => c.quota), checkOpts.now ?? Date.now());
    const refusal = spillRefusal(
      legacyProfileRoleKey,
      exclusions,
      regionBlocked ? "region-blocked" : unavailable ? "model-unavailable" : undefined,
      { nextResetAt },
    );
    return { profile: regionBlocked || unavailable ? null : profile, failedOver: false, fromProfile: profile.name, toProfile: null,
      reason: check.reason, refusal, spill };
  }
  if (pick.profile === profile) return { profile, failedOver: false, fromProfile: null, toProfile: null, reason: null, spill };
  const softOnly = !check.overQuota && check.softOverQuota;
  const resolvedProfile =
    !pick.profile.notes && profile.notes && pick.profile.role === "worker" && profile.role === "worker"
      ? { ...pick.profile, notes: profile.notes }
      : pick.profile;
  return {
    profile: resolvedProfile, failedOver: true, fromProfile: profile.name, toProfile: resolvedProfile.name, spill,
    reason: softOnly ? `${check.softReason} -> ${normalizeProviderFamily(resolvedProfile.provider)}` : check.reason ?? exclusions[primary],
    ...(softOnly ? { softFailover: true } : {}),
  };
}
