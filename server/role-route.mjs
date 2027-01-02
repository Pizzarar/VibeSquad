import { cachedModelLists } from "./model-advertisements.mjs";
import { hasForeignModelPrefix, stripRouteOverrideOnce } from "./route-override.mjs";
import { WRITER_ROLES } from "./review-rule.mjs";
import { isRegistryOrder, isTemporaryExclusion, rankRoleWalk, rankSpill, roleRungs } from "./headroom-spill.mjs";
// Role-only routing (docs/PLAN_PROFILES_ROLE_ONLY.md P5a, idea-77): a profile names a ROLE; the model + effort come from
// one ladder: role default tier x stakes -> tier -> provider rung (server/stakes-ladder.mjs DEFAULT_TIER_LADDER).
// The caller may supply a routingModes snapshot and passes the ladders (loadTierLadder()/loadStakesLadder() for the
// user override) and the capped providers. Wired into the spawn hook by P5c (server/spawn-route.mjs). Stored roles (profiles.json schema
// v2, P5b) come in as opts.roles from server/profiles-v2.mjs loadRoles(); ROLE_TABLE is the default.
// Legacy profile names (Workaround, removed in P5f) do NOT use the tier ladder: they replay today's routing exactly
// (failover hop profiles + the old per-stakes ladder), with the Review ceiling applied to legacy model defaults.
import { COORDINATOR_PROFILES, coordinatorProfileAlias, inheritedCoordinatorProfile, isOpusCoordinatorLane } from "./coordinator-profiles.mjs";
import { DEFAULT_PACK_PROFILES, LEGACY_PROFILE_ALIASES, LEGACY_PROFILE_ROLES } from "./profiles.mjs";
import { AGY_CLAUDE_FAMILY, GEMINI_TOP_MODEL, migrateProviderModelId } from "./model-ids.mjs";
import { ROLE_PROVIDER_CHAINS, TIER_PROVIDER_CHAINS, isInterruptibleWork, availableSpawnModel, availableCheapModel, nextQuotaResetAt, readRoutingModes, spawnFamily } from "./provider-failover.mjs";
import { PRE_1216_ROLE_CHAINS, ROLE_KEYS, ROLE_TIERS, PROVIDERS, ROUTE_POOLS, HOSTED_POOLS, hostedPoolAllowsRole, modeRow, modelRowByKey, registryRow, routingMode, rungModels, poolOfRun, sharedPoolAllows, isNeonModel, isRegionGated, resolveRegisteredModel, supportsRequestModality, familyOfProviderModel, capBlocksModel, isModelCap, providerUsesThinkingSuffixes, splitThinkingSuffix } from "./provider-registry.mjs";
import {
  DEFAULT_STAKES_LADDER,
  DEFAULT_TIER_LADDER,
  TIERS,
  normalizeStakes,
  resolveStakesRoute,
  reviewModelRequiresTierA,
  routeProviderFamily,
  stakesTier,
} from "./stakes-ladder.mjs";

export { routeProviderFamily, sharedPoolAllows };

/** R10 agy-claude pool (registry ROUTE_POOLS): runs on `runner`, sits just before its `direct` provider in worker walks. */
const AGY_POOL = ROUTE_POOLS[AGY_CLAUDE_FAMILY];

// Include runners reached through pools so their mode and effort defaults survive.
// Adapters outside the role chains would add unsaveable modes to every role.
const roleProviders = new Set(Object.values(ROLE_PROVIDER_CHAINS).flat()
  .flatMap(id => ROUTE_POOLS[id] ? [id, ROUTE_POOLS[id].runner] : [id]));
// A rung's effort takes precedence over these profile defaults.
function roleDefinition(key, name) {
  const tier = ROLE_TIERS[key];
  const coordinator = key === "lead" || key === "brainstorm";
  const modes = Object.fromEntries(Object.entries(PROVIDERS).filter(([id, p]) =>
    roleProviders.has(id) && (!p.capPool || Object.hasOwn(p.roleModes, key))).map(([id, p]) => {
    const coordinatorEffort = coordinator ? (p.coordinator?.roleEfforts?.[key] ?? p.coordinator?.effort) : undefined;
    // A dedicated account's runner and pool normalize to the same mode key.
    return [p.capPool ?? id, {
      modeId: p.roleModes?.[key] ?? p.roleMode ?? p.modes?.[0]?.[0],
      effort: tier === "cheap" ? p.cheapEffort ?? "low" : coordinatorEffort ?? p.roleEffort ?? "medium",
    }];
  }));
  return { name, tier, providers: roleChain(key), modes };
}

export const ROLE_TABLE = deepFreeze({
  lead: roleDefinition("lead", "Lead"),
  brainstorm: roleDefinition("brainstorm", "Brainstorm"),
  planner: roleDefinition("planner", "Planner"),
  implement: roleDefinition("implement", "Implement"),
  "work-order": { ...roleDefinition("work-order", "Work Order"), hidden: true },
  review: roleDefinition("review", "Review"),
  "ux-review": roleDefinition("ux-review", "UX Review"),
  "pre-check": roleDefinition("pre-check", "Pre-check"),
  "art-director": roleDefinition("art-director", "Art Director"),
  "art-painter": roleDefinition("art-painter", "Art Painter"),
});

// Legacy names are pins. Replay the shipped profile's exact mode, effort and model,
// including for retired models. The user-file-only trial shared the lead's settings.
const packPins = DEFAULT_PACK_PROFILES.filter(p => Object.hasOwn(LEGACY_PROFILE_ROLES, p.name));
const pin = p => ({ provider: p.provider, model: p.model, effort: p.thinkingOptionId, modeId: p.modeId });
const GEMINI_PROVIDER = modelRowByKey("GEMINI_TOP_MODEL").provider;
const implementGeminiPin = { provider: GEMINI_PROVIDER, model: GEMINI_TOP_MODEL, effort: "medium", modeId: "accept-edits" };
const leadCodexPin = DEFAULT_PACK_PROFILES.find(p => p.name === "Lead - Codex");
const leadClaudePin = packPins.find(p => p.name === "Lead - Claude");
export const LEGACY_HOP_PROFILES = deepFreeze({
  ...Object.fromEntries(packPins.map(p => [p.name, pin(p)])),
  ...(leadCodexPin ? { [leadCodexPin.name]: pin(leadCodexPin) } : {}),
  "Implement - Gemini": implementGeminiPin,
  "Implement - Gemini (trial)": implementGeminiPin,
});

// Only shipped pins can replay an old profile hop. Walk the registry in historical role
// order, selecting a same-role profile where available. These historical names
// borrowed another role's profile (or a specific variant of it).
function legacyVia(name, role) {
  const first = LEGACY_HOP_PROFILES[name];
  const mechanical = name === "Mechanical - DSF";
  const source = mechanical ? "pre-check" : role === "ux-review" ? "review" : role;
  // Senior Reasoning historically used the coordinator preference for its fallback.
  // idea-3109: lead legacy route diagnostic follows Opus -> Sol -> Neon (codex ahead of antigravity-cli).
  const chain = role === "lead" ? ROLE_PROVIDER_CHAINS.lead : PRE_1216_ROLE_CHAINS[name === "Senior Reasoning - DSP" ? "lead" : source];
  const via = [name];
  // idea-3109 r12 M1: a non-Opus Claude lead (Lead - Sonnet) falls back to the same-provider Opus lead before Codex,
  // as live dispatch does (provider-failover walks same-provider profiles first).
  if (role === "lead" && leadClaudePin && first.provider === leadClaudePin.provider && name !== leadClaudePin.name) via.push(leadClaudePin.name);
  for (const provider of chain) {
    if (provider === first.provider) continue;
    if (role === "lead" && leadCodexPin && provider === leadCodexPin.provider) {
      via.push(leadCodexPin.name);
      continue;
    }
    const candidates = packPins.filter(p => p.provider === provider);
    const byRole = key => candidates.find(p => LEGACY_PROFILE_ROLES[p.name] === key);
    const profile = (name === "Audit - DSF" && candidates.find(p => p.name === "Scout - Flash"))
      || (["Audit - DSF", "Scout - Flash"].includes(name) && byRole("implement"))
      || byRole(source)
      || (role.startsWith("art-") && candidates.find(p => LEGACY_PROFILE_ROLES[p.name].startsWith("art-")))
      || byRole("implement") || byRole("brainstorm") || byRole("lead");
    if (profile) via.push(profile.name);
  }
  return via;
}

export const LEGACY_ROUTES = deepFreeze(Object.fromEntries(
  Object.entries(LEGACY_PROFILE_ROLES).map(([name, role]) => [name, { role, via: legacyVia(name, role) }]),
));

/** A copy of the role's failover chain (ROLE_PROVIDER_CHAINS), so ROLE_TABLE never aliases the shared table. */
function roleChain(key) {
  const chain = ROLE_PROVIDER_CHAINS[key];
  if (!chain) throw new Error(`role-route: no failover chain for role "${key}"`);
  return [...chain];
}

/** Role keys a listing shows: hidden roles (ROLE_TABLE `hidden`, or a stored role marked hidden) are left out. */
export function isHiddenRole(key, roles = ROLE_TABLE) {
  return Boolean(roles?.[key]?.hidden ?? ROLE_TABLE[key]?.hidden);
}

export function listedRoleKeys(roles = ROLE_TABLE) {
  return Object.keys(roles ?? {}).filter((k) => !isHiddenRole(k, roles));
}

function deepFreeze(o) {
  for (const v of Object.values(o)) if (v && typeof v === "object") deepFreeze(v);
  return Object.freeze(o);
}

function roleKey(raw) {
  return String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, "-");
}

/**
 * Role or legacy profile name -> {key, role, legacy}. Order: exact legacy name, exact legacy alias (today's
 * LEGACY_PROFILE_ALIASES, e.g. bare "Lead" -> "Lead - Sonnet"), role key/name case-insensitively ("work order",
 * "review"), then legacy name case-insensitively. So until P5f the capitalised "Lead"/"Brainstorm" stay the legacy
 * aliases; lowercase or other spellings reach the role. null when nothing matches.
 */
export function lookupRole(name, { roles = ROLE_TABLE, legacy = LEGACY_ROUTES, aliases = LEGACY_PROFILE_ALIASES, lane } = {}) {
  const raw = String(name ?? "").trim();
  if (!raw) return null;
  const legacyHit = (legacyName, alias) => {
    const entry = legacy[legacyName];
    if (!entry || !roles[entry.role]) return null;
    return { key: entry.role, role: roles[entry.role], legacy: { name: legacyName, alias: alias ?? null, ...entry } };
  };
  if (legacy[raw]) return legacyHit(raw);
  const alias = (aliases === LEGACY_PROFILE_ALIASES ? coordinatorProfileAlias(raw, lane) : undefined) ?? aliases?.[raw];
  if (alias && legacy[alias]) return legacyHit(alias, raw);
  // A newly ranked coordinator can have a generated profile outside
  // the historical pin table. Its alias still resolves to the live role.
  const coordinator = alias && COORDINATOR_PROFILES.find(p => p.name === alias);
  const k = coordinator?.role ?? roleKey(raw);
  if (roles[k]) return { key: k, role: roles[k], legacy: null };
  const byName = Object.entries(roles).find(([, r]) => roleKey(r.name) === k);
  if (byName) return { key: byName[0], role: byName[1], legacy: null };
  const ci = Object.keys(legacy).find((n) => n.toLowerCase() === raw.toLowerCase());
  return ci ? legacyHit(ci) : null;
}

function cappedSet(list) {
  const out = new Set();
  for (const c of list) {
    if (isModelCap(c)) continue;
    const fam = routeProviderFamily(c);
    if (fam) out.add(fam);
  }
  return out;
}

function softCapMap(softCaps) {
  const out = new Map();
  if (!softCaps) return out;
  if (softCaps instanceof Set || Array.isArray(softCaps)) {
    for (const c of softCaps) {
      const fam = routeProviderFamily(c);
      if (fam && !out.has(fam)) out.set(fam, "");
    }
    return out;
  }
  if (softCaps instanceof Map) {
    for (const [k, v] of softCaps.entries()) {
      if (!v) continue;
      const fam = routeProviderFamily(k);
      if (fam && !out.has(fam)) out.set(fam, typeof v === "string" ? v : "");
    }
    return out;
  }
  if (typeof softCaps === "object") {
    for (const [k, v] of Object.entries(softCaps)) {
      if (!v) continue;
      const fam = routeProviderFamily(k);
      if (fam && !out.has(fam)) out.set(fam, typeof v === "string" ? v : "");
    }
  }
  return out;
}

function nonEmpty(v) {
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

/** Coordinator roles (lead/brainstorm) and idea-3039 agy-claude excluded roles (everything outside Review/UX Review/Planner). */
const COORDINATOR_ROLES = Object.freeze(new Set(["lead", "brainstorm"]));
export const AGY_CLAUDE_EXCLUDED_ROLES = Object.freeze(new Set(ROLE_KEYS.filter(k => !hostedPoolAllowsRole(AGY_CLAUDE_FAMILY, k))));

/** idea-1414: review-kind roles whose explicit provider/model pin must never failover across provider families. */
export const REVIEW_ROLES = Object.freeze(new Set(["review", "ux-review"]));

export function isReviewRole(nameOrKey, opts) {
  const k = lookupRole(nameOrKey, opts)?.key ?? roleKey(nameOrKey);
  return REVIEW_ROLES.has(k);
}

/** Legacy review profiles keep their provider and mode when an Opus/Fable default is lowered to Sonnet. */
export function legacyReviewMidRung(provider, model, stakes) {
  if (!reviewModelRequiresTierA(model, stakes)) return null;
  const agy = spawnFamily(provider, model) === AGY_CLAUDE_FAMILY;
  return DEFAULT_TIER_LADDER[agy ? AGY_CLAUDE_FAMILY : AGY_POOL.direct].mid;
}

/** idea-1331: worker roles that commit code/assets and must run in a linked worktree, never a repo's shared main checkout. */
export { WRITER_ROLES };
export const ALLOW_MAIN_CHECKOUT_LABEL = "vs.allow-main-checkout";
export const ALLOW_MAIN_CHECKOUT_ENV = "VS_ALLOW_MAIN_CHECKOUT";

export function isWriterRole(nameOrKey, opts) {
  const k = lookupRole(nameOrKey, opts)?.key ?? roleKey(nameOrKey);
  if (WRITER_ROLES.has(k)) return true;
  const prefix = String(nameOrKey ?? "").split(/\s+-\s+/, 1)[0];
  return Boolean(prefix && prefix !== nameOrKey && WRITER_ROLES.has(roleKey(prefix)));
}

export function hasMainCheckoutOptOut(labels, env) {
  const v = String(
    labels?.[ALLOW_MAIN_CHECKOUT_LABEL] ??
      labels?.["allow-main-checkout"] ??
      env?.[ALLOW_MAIN_CHECKOUT_ENV] ??
      "",
  )
    .trim()
    .toLowerCase();
  return v === "1" || v === "true";
}

export function formatMainCheckoutWriterRefusal(roleLabel, repoRoot) {
  const who = String(roleLabel || "writer").trim();
  return (
    `refused ${who} spawn in main checkout (${repoRoot}): writer workers cannot commit in a repo's shared main checkout ` +
    `(git-guard blocks git writes there, R17). Run \`vs worktree create <unit>\` and pass that linked worktree path as \`cwd\` ` +
    `(or set label \`${ALLOW_MAIN_CHECKOUT_LABEL}=1\` only if this worker will not run git writes).`
  );
}

const REASON_ORDER = ["provider-disabled", "model-disabled", "model-unavailable", "inactive-or-role-tier", "modality", "explicit-capped", "explicit", "legacy-name", "all-capped", "failover", "review-step-up", "stakes"];

/**
 * @param {object}  input
 * @param {string}  input.role      role name ("Lead", "review") or a legacy profile name/alias ("Implement - Sonnet")
 * @param {string} [input.stakes]   tierA-security | tierA-invariant | normal | mechanical; missing/unknown = normal
 * @param {object} [input.explicit] caller-passed {provider, model, effort | thinkingOptionId, modeId}; each given field wins
 * @param {{provider: string, model: string, effort?: string}} [input.callerModel] caller model on an unpinned role walk
 * @param {Iterable<string>|Record<string, boolean>} [input.caps] capped/over-quota providers (any alias)
 * @param {Set<string>} [input.disabled] disabled route ids, excluded even from the all-capped fallback
 * @param {string} [input.kind]     labels.kind (docs | audit | spike | pre-check = interruptible: the soft line never applies)
 * @param {Iterable<string>|Record<string, string|boolean>} [input.softCaps] families past their soft line (under hard), name -> reason
 * @param {Iterable<string>} [input.unknown] families with no fresh quota row; ranked after known-under-soft while the soft line is in play
 * @param {string[]} [input.writers] Review families excluded on each candidate model
 * @param {number} [input.now] UTC milliseconds for peak pricing
 * @param {Function} [input.lookup] price lookup
 * @param {object} [input.ladder]       tier ladder (role names); default DEFAULT_TIER_LADDER. Pass loadTierLadder().
 * @param {object} [input.stakesLadder] old per-stakes ladder (legacy names); default DEFAULT_STAKES_LADDER. Pass loadStakesLadder().
 * @param {string} [input.skipHostedPool] Hosted pool to leave out for a direct-route pin
 * @param {boolean} [input.directClaude] R10: never walk agy-claude (a caller's explicit Claude model/effort pins direct claude)
 * @param {object} [opts]           {roles, legacy, hops, aliases} table overrides (tests, P5b)
 * @param {boolean} [opts.customOrder] whether an explicit saved chain takes precedence over automatic ordering
 * @param {boolean} [opts.rankProviders] false when a spawn arm supplies a provider preference
 * @param {boolean} [opts.automaticPin] internal probes and automatic cross-line reviews use the automatic quota line
 * @returns {null | {provider, model, effort, modeId, tier, reason, reasons, capped, stakes, role, legacy, alias, hop}}
 *   hop = the legacy profile name the walk landed on (legacy names only, else null).
 *   null = unknown role and no explicit provider (caller keeps its request). `reason` is the primary one, in precedence
 *   provider-disabled > explicit-capped > explicit > legacy-name > all-capped > failover > stakes > default; `reasons` lists all that
 *   applied. `capped` = the returned provider is capped: "all-capped" (every hop capped, so the first is kept, as today)
 *   or "explicit-capped" (an explicit provider, or a model naming its own family, on a capped provider: the resolver
 *   only reports it; P5c lets the cap win for profile spawns, as agent-duties.ts does today).
 */
export function resolveRoute(input = {}, opts = {}) {
  const route = resolveRouteAt(input, opts);
  // idea-2951: a mechanical Review walks the cheap tier first. When no cheap Review
  // route survives (no rung, or every one capped), the same unpinned walk runs one
  // tier up so a capped cheap reviewer never parks ordinary work. Pins, legacy names
  // and Tier A stakes never reach this.
  const ex = input.explicit && typeof input.explicit === "object" ? input.explicit : {};
  if (!route || !REVIEW_ROLES.has(route.role) || route.legacy || route.tier !== "cheap" || stakesTier(route.stakes) !== "cheap" ||
      nonEmpty(ex.provider) || nonEmpty(ex.model) || (route.provider && !route.capped)) return route;
  const up = resolveRouteAt(input, { ...opts, reviewStepUp: true });
  if (!up?.provider || up.capped) {
    const upEx = up?.spill?.exclusions;
    if (upEx && route.spill?.exclusions) {
      let merged = null;
      let nextResetAt = route.spill.nextResetAt;
      for (const [pool, reason] of Object.entries(upEx)) {
        const quota = input.quota?.[pool];
        const quotaBlocked = reason === "hard-capped" || reason === "capped" || (quota?.overQuota && reason === quota.reason);
        if ((isTemporaryExclusion(reason) || quotaBlocked) && route.spill.exclusions[pool] === "inactive-or-role-tier") {
          merged ??= { ...route.spill.exclusions };
          merged[pool] = reason;
          if (quotaBlocked) nextResetAt ??= up.spill.nextResetAt;
        }
      }
      if (merged) return { ...route, spill: { ...route.spill, exclusions: merged, ...(nextResetAt ? { nextResetAt } : {}) } };
    }
    return route;
  }
  const reasons = REASON_ORDER.filter(r => r === "review-step-up" || r === "stakes" || up.reasons.includes(r));
  return { ...up, reason: reasons[0], reasons, stepUpFrom: { tier: route.tier, exclusions: route.spill?.exclusions ?? {} } };
}

function resolveRouteAt({ role, lane, profilesPath, routingModes, stakes, kind, explicit, callerModel, caps, disabled = new Set(), softCaps, unknown, quota, slots, modality, writers = [], now = Date.now(), lookup, ladder, stakesLadder, directClaude = false, skipHostedPool, advertisedModels = cachedModelLists() } = {}, opts = {}) {
  routingModes ??= readRoutingModes({ ...opts, profilesPath: profilesPath ?? opts.profilesPath });
  const ex = explicit && typeof explicit === "object" ? explicit : {};
  const strippedEx = stripRouteOverrideOnce(ex);
  const exProvider = nonEmpty(strippedEx.provider);
  const requestedModel = nonEmpty(strippedEx.model);
  const exModel = migrateProviderModelId(exProvider || modeRow(requestedModel)?.provider, requestedModel);
  const select = (pool, model, effort) => availableSpawnModel(pool, model, effort, advertisedModels);
  const capList = caps instanceof Set || Array.isArray(caps) ? [...caps] : Object.keys(caps ?? {}).filter(k => caps[k]);
  const modelCapped = (model, pool) => Boolean(model && capList.some(c => capBlocksModel(c, model, pool)));
  const selectCheap = (pool, model, effort) => availableCheapModel(pool, model, effort, { advertisedModels, caps: capList, routingModes });
  const exEffort = nonEmpty(ex.effort) ?? nonEmpty(ex.thinkingOptionId);
  const exMode = nonEmpty(ex.modeId);
  const s = normalizeStakes(stakes);
  const found = lookupRole(role, { ...opts, lane });
  if (!found && !exProvider && !isRegionGated(exModel)) return null;
  const roleDef = found?.role ?? null;
  const legacy = found?.legacy ?? null;
  // idea-3109 r13 H2: Lead / One Chat never downshifts to the cheap tier on stakes=mechanical (that walk lands on
  // gemini-helium / gemini-4-hydrogen-low); it routes like normal stakes (Opus -> Sol -> Neon). Reported stakes keep the input.
  const rs = found?.key === "lead" && s === "mechanical" ? "normal" : s;
  const hopProfiles = opts.hops ?? LEGACY_HOP_PROFILES;
  const rungs = ladder && typeof ladder === "object" ? ladder : DEFAULT_TIER_LADDER;
  const reasons = [];
  const regionRefusal = model => ({
    provider: undefined, model: undefined, effort: undefined, modeId: undefined,
    tier, reason: "region-blocked", reasons: ["region-blocked"],
    spill: { exclusions: { [model]: "region-blocked" } },
    capped: false, softFailover: false, softReason: null, interruptible: false,
    stakes: s, role: found?.key ?? null, legacy: legacy?.name ?? null, alias: legacy?.alias ?? null,
    hop: null, walk: [], skipped: [], disabledOverride: false,
  });

  // idea-2951: the step-up pass walks the Review role's own tier (top -> mid below).
  const forced = opts.reviewStepUp ? null : stakesTier(rs);
  const tierRaw = forced ?? roleDef?.tier ?? "mid";
  let tier = TIERS.includes(tierRaw) ? tierRaw : "mid";
  if (REVIEW_ROLES.has(found?.key) && !forced && tier === "top") tier = "mid";
  if (forced) reasons.push("stakes");
  if (hasForeignModelPrefix(strippedEx)) {
    return {
      provider: undefined, model: undefined, effort: undefined, modeId: undefined,
      tier, reason: "model-unavailable", reasons: ["model-unavailable"],
      spill: { source: exProvider, exclusions: { [exProvider]: "model-unavailable" } },
      capped: false, softFailover: false, softReason: null, interruptible: false,
      stakes: s, role: found?.key ?? null, legacy: legacy?.name ?? null, alias: legacy?.alias ?? null,
      hop: null, walk: [], skipped: [], disabledOverride: false,
    };
  }
  if (isRegionGated(exModel)) return regionRefusal(exModel);

  // Walk order: a legacy name's hop profiles (first hop per provider), else the role's provider list.
  const coordinator = COORDINATOR_ROLES.has(found?.key);
  const hopNames = legacy?.via.map((name, index) =>
    index > 0 && coordinator && lane !== undefined
      ? inheritedCoordinatorProfile(found.key, lane, name)
      : name,
  ) ?? [];
  const hops = hopNames.map((name) => hopProfiles[name] && { ...hopProfiles[name], name })
    .filter((h) => h?.provider && !isRegionGated(h.model))
    .map(h => ({ ...h, model: migrateProviderModelId(h.provider, h.model) }));
  const tierForPool = pool => !legacy && !forced && tier === "top" && found?.key === "brainstorm"
    && pool === AGY_POOL.direct && !isOpusCoordinatorLane(lane) ? "mid" : tier;
  // medium-all (owner 12-19) + idea-3050 (owner 12-20): the shared top rung carries /high for writers and reviewers alike.
  // Coordinators take the registry coordinator.effort (the role's mode); tierA writers and all default Implement/fix turns
  // drop /high to medium (reserving high for explicit escalation); tierA Review/UX Review keep high.
  // r2 H1: applied to the availability check too (choice / pinned below), so the variant looked up is the one launched.
  const modeOf = pool => roleDef?.modes?.[pool] ?? (ROUTE_POOLS[pool] ? roleDef?.modes?.[ROUTE_POOLS[pool].runner] : undefined) ?? {};
  const launchEffort = (pool, rungEffort, rungModel) => {
    const modeEffort = modeOf(pool).effort;
    const eff = rungEffort ?? modeEffort;
    // Neon lead high default applies only to gemini-4-neon (bare or gemini-4-neon-*);
    // explicit non-Neon pins on antigravity-cli (e.g. gemini-4-carbon) fall back to coordinator.effort ("medium").
    const nonNeonRoleHigh =
      coordinator &&
      found?.key === "lead" &&
      PROVIDERS[pool]?.coordinator?.roleEfforts?.lead === "high" &&
      typeof rungModel === "string" && rungModel.trim() !== "" &&
      !isNeonModel(rungModel);
    if (nonNeonRoleHigh && eff === "high" && (rungEffort === undefined || modeEffort === "high")) {
      return PROVIDERS[pool]?.coordinator?.effort ?? "medium";
    }
    const modeFallback = nonNeonRoleHigh && modeEffort === "high"
      ? PROVIDERS[pool]?.coordinator?.effort ?? "medium"
      : modeEffort ?? "medium";
    const topHigh = eff === "high" && tier === "top";
    // Keep high when an exact mid Implement rung encodes it in its registry id (e.g. gemini-helium-high).
    const exactMidHigh = found?.key === "implement" && tier === "mid" && eff === "high"
      && typeof rungModel === "string" && rungModel.endsWith("-high")
      && registryRow(rungModel)?.id === rungModel;
    return topHigh && coordinator ? modeFallback
      : topHigh && !REVIEW_ROLES.has(found?.key) ? "medium"
      : found?.key === "implement" && eff === "high" && !exactMidHigh ? "medium"
      : eff;
  };
  const checkEffort = (pool, rungEffort, rungModel) => exEffort || launchEffort(pool, rungEffort, rungModel);
  const callerPool = callerModel && spawnFamily(callerModel.provider, callerModel.model);
  const choices = new Map();
  function choice(pool) {
    if (!choices.has(pool)) {
      const t = tierForPool(pool);
      const rung = rungs[pool]?.[t];
      const options = { routingModes, writers, modality, now, lookup, stakes: rs };
      let pick = roleRungs(pool, t, found?.key, rung, { ...options, modeEffort: (model, effort) => checkEffort(pool, effort, model), selectModel: (model, effort) => t === "cheap" ? selectCheap(pool, model, checkEffort(pool, effort, model)) : modelCapped(model, pool) ? null : select(pool, model, checkEffort(pool, effort, model)) })[0];
      if (!pick && callerModel && pool === callerPool && !exProvider && !exModel) {
        // Keep the pool in the role walk when only its default launch model is missing.
        const defaultPick = roleRungs(pool, t, found?.key, rung, {
          ...options, selectModel: (model, effort) => availableSpawnModel(pool, model, effort, {}),
        })[0];
        const effort = callerModel.effort || (defaultPick && checkEffort(pool, defaultPick.effort, callerModel.model));
        const model = defaultPick && select(pool, callerModel.model, effort);
        if (model && !modelCapped(model, pool) && routingMode(pool, model, routingModes, effort) !== "off" &&
            sharedPoolAllows(pool, t, found?.key, model, rungs) &&
            !writers.includes(familyOfProviderModel(pool, model))) {
          const { row } = resolveRegisteredModel(pool, model, effort);
          if (supportsRequestModality(row, modality)) pick = { model, effort, row, stakes: rs, tier: t };
        }
      }
      choices.set(pool, pick);
    }
    return choices.get(pool);
  }
  const legacyHopExclusion = (p, hop) => {
    const review = REVIEW_ROLES.has(found?.key);
    const sr = resolveStakesRoute(p, hop, rs, false, { ladder: stakesLadder ?? DEFAULT_STAKES_LADDER, review, role: found?.key, routingModes });
    if (sr.ineligible) return "inactive-or-role";
    const mid = review && legacyReviewMidRung(p, hop.model, rs);
    const target = migrateProviderModelId(p, mid?.model || (sr.apply && sr.model) || hop.model);
    if (forced === "cheap" && p !== routeProviderFamily(hops[0]?.provider)) {
      const row = registryRow(target);
      const fits = row?.bestRoles.filter(target === hop.model ? (b => b.role === "*" || b.role === found?.key) : () => true);
      if (row && !fits?.some(b => b.stakes === "cheap" || b.stakes === "mechanical")) {
        return "inactive-or-role";
      }
    }
    if (modelCapped(target, p)) return "model-capped";
    if (selectCheap(p, target, mid?.effort || sr.effort || hop.effort) === null) return "model-unavailable";
    // idea-3109 r12 M1: a ladder rung replaces the saved model at launch, so only the launch model's mode governs
    // (matches provider-failover's blocked(): an off Sonnet replaced by an active Opus rung still launches).
    const replaced = sr.apply && sr.model && target !== hop.model;
    if ((!replaced && routingMode(p, hop.model, routingModes) !== "active") || routingMode(p, target, routingModes) !== "active") return "disabled";
    return null;
  };
  const exclusions = {};
  let order = [];
  // idea-3109 r12 M1: a legacy walk may name several hops on one family (Lead - Sonnet -> Lead - Claude); the first eligible one is used.
  const familyHop = new Map();
  const hopOf = (pool) => familyHop.get(pool) ?? hops.find(h => routeProviderFamily(h.provider) === pool);
  for (const p of legacy ? hops.map((h) => routeProviderFamily(h.provider)) : (roleDef?.providers ?? [])) {
    if (!p || order.includes(p)) continue;
    if (!legacy && (p === skipHostedPool || (directClaude && ROUTE_POOLS[p]?.direct))) continue;
    if (disabled.has(p)) { exclusions[p] = "disabled"; continue; }
    if (legacy) {
      let excluded;
      for (const hop of hops.filter(h => routeProviderFamily(h.provider) === p)) {
        excluded = legacyHopExclusion(p, hop);
        if (!excluded) { familyHop.set(p, hop); break; }
      }
      if (excluded) { exclusions[p] = excluded; continue; }
    } else if (!choice(p)) {
      exclusions[p] = "inactive-or-role-tier";
      continue;
    }
    order.push(p);
  }
  const customOrder = !legacy && (opts.customOrder ?? roleDef?.providersExplicit ?? !isRegistryOrder(found?.key, roleDef?.providers));
  // Forced tiers can reorder an automatic chain. A saved chain still uses the forced tier's eligible rungs.
  const tierChain = !legacy && !customOrder && forced ? TIER_PROVIDER_CHAINS[forced] : null;
  if (tierChain) {
    const rank = (p) => (tierChain.includes(p) ? tierChain.indexOf(p) : tierChain.length);
    order.sort((a, b) => rank(a) - rank(b));
  }
  // Hosted pools with an eligible rung precede their direct route.
  if (!legacy && !directClaude && !AGY_CLAUDE_EXCLUDED_ROLES.has(found?.key)) {
    for (const [id, pool] of HOSTED_POOLS) {
      const index = order.indexOf(pool.direct);
      if (index < 0 || order.includes(id) || id === skipHostedPool) continue;
      if (disabled.has(id)) { exclusions[id] = "disabled"; continue; }
      if (choice(id)) order.splice(index, 0, id);
    }
  }

  const useScores = !legacy && !customOrder && opts.rankProviders !== false
    && order.every(pool => choice(pool)?.row);
  if (useScores) order = rankRoleWalk(order, found.key, choice, now, lookup);

  // Pins are resolved separately so the caller can enforce review pin policy.
  const capped = cappedSet(capList);
  const interruptible = isInterruptibleWork({ stakes: s, kind, role: found?.key ?? role });
  const softMap = interruptible ? new Map() : softCapMap(softCaps);
  const unknownSet = interruptible ? new Set() : new Set(softCapMap(unknown).keys());
  const pinRow = !exProvider && exModel ? modeRow(exModel) : null;
  const pinnedModelCapped = modelCapped(exModel, exProvider || pinRow?.pool || pinRow?.provider);
  const modelFam = !exProvider && exModel ? pinRow?.pool || pinRow?.provider || routeProviderFamily(exModel) : "";
  let provider;
  /** R10: the walk chose `provider` (an uncapped family), so the capped ones before it were really walked past. */
  let walked = false;
  let softFailover = false;
  let softReason = null;
  // Discard every field of a disabled pin. A quota-only pin still reaches the caller as explicit-capped.
  let disabledOverride = false;
  if (exProvider || (modelFam && (pinRow || rungs[modelFam] || order.includes(modelFam)))) {
    provider = exProvider ? routeProviderFamily(exProvider) || exProvider : modelFam;
    // qwen-llama-pool-caps: a pin of the pool's runner with a Qwen / Llama id ("opencode" + "qwen/...") is that pool's
    // spawn: its own cap key (opencode-qwen / opencode-llama), so a pool cap stops the pin and a DeepSeek cap does not.
    if (exProvider && exModel) provider = poolOfRun(provider, exModel) || provider;
    if (opts.automaticPin && quota?.[provider]?.status === "unknown" && quota[provider].overQuota) capped.add(provider);
    disabledOverride = disabled.has(provider) && (routingModes.legacyDisabled || routingMode(provider, "", routingModes) !== "off");
    if (disabledOverride) {
      if (!order.length) reasons.push("provider-disabled");
    } else if (!opts.automaticPin && quota?.[provider]?.autoCapOnly) {
      // Only relax this pin's local cap set. A retry walks the original snapshot.
      capped.delete(provider);
    } else if (capped.has(provider) || pinnedModelCapped) reasons.push("explicit-capped");
  }
  let spill;
  if (!provider || disabledOverride) {
    const candidates = order.map((pool, index) => {
      const q = quota?.[pool];
      const fallbackWeekly = index > 0 && !REVIEW_ROLES.has(found?.key) && !capped.has(pool) && Boolean(q?.fallbackWeeklyOverQuota);
      return {
        pool,
        ...(legacy ? { model: hopOf(pool)?.model } : choice(pool)),
        quota: { ...q, softOverQuota: softMap.has(pool) },
        fallbackWeekly,
        fallbackWeeklyUsedPct: q?.fallbackWeeklyUsedPct,
        exclude: capped.has(pool) ? (q?.reason || "hard-capped") : false,
      };
    });
    // The flags-only API has no numeric margins. Preserve its known/unknown
    // partition and chain ties without assigning a synthetic usage percentage.
    const { pick, ...decision } = rankSpill(candidates, { role: found?.key, useScores, useOwnerChain: useScores || legacy, customOrder, slots, modality, exclusions, unknownSet, now, lookup });
    spill = decision;
    if (pick) {
      provider = pick.pool;
      walked = true;
      if (provider !== order[0] || (legacy && provider !== routeProviderFamily(hops[0]?.provider))) {
        reasons.push("failover");
        const head = order.slice(0, order.indexOf(provider));
        const softHit = head.find(p => !capped.has(p) && softMap.has(p));
        const unknownHit = head.filter(p => !capped.has(p) && unknownSet.has(p));
        if (softHit || (softMap.size && unknownHit.length)) {
          softFailover = true;
          const rawMsg = softHit ? softMap.get(softHit) : "";
          const baseMsg = softHit
            ? (rawMsg ? (rawMsg.startsWith(`${softHit} `) ? rawMsg : `${softHit} ${rawMsg}`) : `${softHit} soft quota: interruptible only`)
            : `no quota row for ${unknownHit.join("+")}: ranked after known under soft`;
          softReason = `${baseMsg} -> ${provider}`;
        }
      }
    } else {
      // The pure resolver retains a diagnostic route. Dispatchers refuse it.
      const nextResetAt = nextQuotaResetAt(candidates.map(c => c.quota), now);
      if (nextResetAt) spill = { ...spill, nextResetAt };
      const direct = ROUTE_POOLS[order[0]]?.direct;
      provider = direct && order.includes(direct) ? direct : order[0];
      if (order.length) reasons.push("all-capped");
    }
  }
  if (legacy) reasons.push("legacy-name");
  if (!disabledOverride && (exProvider || exModel || exEffort || exMode)) reasons.push("explicit");

  tier = tierForPool(provider);

  let model;
  let effort;
  let modeId;
  const hop = legacy ? hopOf(provider) : null;
  if (hop) {
    // Legacy: today's routing replayed (hop profile, old per-stakes ladder on top, profile mode kept).
    const review = REVIEW_ROLES.has(found?.key);
    const pinModel = !disabledOverride ? exModel : undefined;
    const pinEffort = !disabledOverride && Boolean(exEffort);
    const sr = resolveStakesRoute(
      provider,
      { model: hop.model, thinkingOptionId: hop.effort },
      rs,
      { model: Boolean(pinModel), effort: pinEffort },
      {
        ladder: stakesLadder && typeof stakesLadder === "object" ? stakesLadder : DEFAULT_STAKES_LADDER,
        review,
        role: found?.key,
        routingModes,
        ...(pinModel ? { pinnedModel: pinModel } : {}),
      },
    );
    const reviewMid = review && legacyReviewMidRung(hop.provider, hop.model, rs);
    model = migrateProviderModelId(provider, reviewMid ? reviewMid.model : (sr.apply && sr.model) || hop.model);
    effort = reviewMid ? reviewMid.effort : (sr.apply && sr.effort) || hop.effort;
    if (reviewMid) tier = "mid";
    if (!exModel && !exProvider) model = selectCheap(provider, model, effort);
    modeId = hop.modeId;
  } else {
    const fallback = (exProvider || exModel) && !disabledOverride ? rungs[provider]?.[tier] : undefined;
    const pinnedModel = !disabledOverride && exModel;
    const matchedRung = pinnedModel && fallback ? rungModels(fallback).find(c => c.model === exModel) : undefined;
    const pinnedOpts = {
      routingModes, writers, modality, now, lookup, stakes: rs,
      modeEffort: (model, effort) => checkEffort(provider, effort, model),
      selectModel: (model, effort) => modelCapped(model, provider) ? null : select(provider, model, checkEffort(provider, effort, model)),
    };
    const pinned = !pinnedModel && fallback && (
      roleRungs(provider, tier, found?.key, fallback, { ...pinnedOpts, explicit: false })[0]
      || roleRungs(provider, tier, found?.key, fallback, { ...pinnedOpts, explicit: true })[0]
    );
    const pinnedSuffix = pinnedModel && !exEffort && providerUsesThinkingSuffixes(ROUTE_POOLS[provider]?.runner ?? provider)
      ? splitThinkingSuffix(exModel).effort
      : null;
    const rung = roleDef ? (matchedRung || pinned || choice(provider) || fallback || {}) : {};
    // agy-claude runs on the antigravity-cli runner: same mode set as Gemini unless a stored role names its own.
    // B6: opencode-qwen / opencode-llama likewise take the opencode modes.
    model = rung.model;
    effort = pinnedSuffix ?? launchEffort(provider, rung.effort, pinnedModel ? exModel : rung.model);
    modeId = modeOf(provider).modeId;
  }
  if (!disabledOverride) {
    model = exModel ?? model ?? undefined;
    effort = exEffort ?? effort ?? undefined;
    modeId = exMode ?? modeId ?? undefined;
  }

  if (!disabledOverride && (exModel || (exProvider && modality))) {
    const candidate = resolveRegisteredModel(provider, model, effort);
    if (exModel) model = candidate.model;
    if (!supportsRequestModality(candidate.row, modality)) reasons.push("modality");
  }

  if (isRegionGated(model)) return regionRefusal(model);

  const mode = provider && routingMode(provider, model, routingModes, effort);
  const providerOff = provider && routingMode(provider, "", routingModes) === "off";
  if (provider && !disabledOverride && (exProvider || exModel) && mode === "off") {
    reasons.unshift(providerOff ? "provider-disabled" : "model-disabled");
    provider = model = undefined;
  } else if (provider && !providerOff && (modeRow(model)?.status === "off" || mode !== "off") &&
      select(provider, model, effort) === null) {
    exclusions[provider] = "model-unavailable";
    reasons.unshift("model-unavailable");
    spill = { source: provider, exclusions };
    provider = model = undefined;
  }
  // Do not turn a bare metered pool into the runner's default model.
  const meteredRow = ROUTE_POOLS[provider]?.budgetRequired && modeRow(model);
  const invalidPin = ROUTE_POOLS[provider]?.budgetRequired && (meteredRow?.pool !== provider ||
    (REVIEW_ROLES.has(found?.key) && meteredRow.status !== "active"));
  if (provider && found && (invalidPin || !sharedPoolAllows(provider, tier, found.key, model, rungs))) {
    exclusions[provider] = "inactive-or-role-tier";
    reasons.unshift("inactive-or-role-tier");
    spill = { source: provider, exclusions };
    provider = model = undefined;
  }
  const listed = REASON_ORDER.filter((r) => reasons.includes(r));
  return {
    provider,
    model,
    effort,
    modeId,
    tier,
    ...(disabledOverride ? { disabledOverride } : {}),
    reason: listed[0] ?? "default",
    reasons: listed.length ? listed : ["default"],
    ...(spill ? { spill } : {}),
    capped: Boolean(provider) && (capped.has(provider) || reasons.includes("all-capped") || reasons.includes("explicit-capped")),
    softFailover,
    softReason,
    interruptible,
    stakes: s,
    role: found?.key ?? null,
    legacy: legacy?.name ?? null,
    alias: legacy?.alias ?? null,
    hop: hop?.name ?? null,
    // R10: the walk order and the capped/soft-capped families walked past before `provider` (label family=/why=failover). An
    // explicit provider/model or an all-capped route walked nothing: [].
    walk: [...order],
    skipped: walked ? order.slice(0, order.indexOf(provider)).filter((p) => capped.has(p) || (softFailover && (softMap.has(p) || unknownSet.has(p)))) : [],
  };
}
