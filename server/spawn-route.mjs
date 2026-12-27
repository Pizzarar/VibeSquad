import { studioTierExceeded } from "./credit-guard.mjs";
import { checkStudioSpawnGate, checkStudioSpawnGateLocked, promiseRefSupplied } from "./studio-allocator.mjs";
export { studioHubCaller, promiseRefSupplied, WORK_ID_INFERRED_LABEL, WORK_ID_INFERRED_ENV } from "./studio-allocator.mjs";

function refuseStudioSpawn(gate) {
  const code = typeof gate === "string" ? gate : gate.code;
  const detail = typeof gate === "object" && gate?.detail ? ` (${gate.detail})` : "";
  throw Object.assign(new Error("studio spawn refused: " + code + detail), {
    code,
    spawnRefused: true,
    status: 409,
    ...(typeof gate === "object" && gate?.holders ? { holders: gate.holders } : {}),
    ...(typeof gate === "object" && gate?.hint ? { hint: gate.hint } : {}),
  });
}

function requireStudioGrant(opts) {
  // A caller-supplied idea label cannot exempt a worker launch. Idea
  // capture itself runs through brainstorm or the non-compute gate.
  const gate = checkStudioSpawnGate(opts.kind === "idea" ? { ...opts, kind: undefined } : opts);
  if (!gate.allowed) refuseStudioSpawn(gate);
  return gate;
}

export function assertStudioSpawn(opts) {
  return requireStudioGrant(opts).workId;
}

export async function assertStudioSpawnLocked(opts) {
  if (!opts?.dispatchAttempt && !opts?.workId) return assertStudioSpawn(opts);
  const gate = await checkStudioSpawnGateLocked(opts.kind === "idea" ? { ...opts, kind: undefined } : opts);
  if (!gate.allowed) refuseStudioSpawn(gate);
  return gate.workId;
}

import { availableSpawnModel, availableCheapModel, isModelCapUsage } from "./provider-failover.mjs";
import { poolIds, roleRungs, spillRefusal } from "./headroom-spill.mjs";
// Spawn routing glue (docs/PLAN_PROFILES_ROLE_ONLY.md P5c, idea-77): how the spawn hook (server/hooks/agent-duties.ts),
// server/brainstorm.mjs and server/lead-handoff.mjs use the role/tier resolver (server/role-route.mjs resolveRoute).
//
// - Role names ("review", "Implement", "work order"): resolveRoute picks provider (role provider list, capped/over-quota
//   providers skipped), model + effort (tier ladder) and mode. The spawn runs as a profile built from that route.
// - Old profile names + aliases (Workaround until P5f): today's failover walk (provider-failover.mjs
//   resolveProfileWithFailover over the live stored profiles) and the old stakes ladder stay the authority, so they route
//   exactly as before even when the owner edited a profile. resolveRoute runs alongside for the tier/role stamp, the
//   `reason=…legacy-name` metric and a shadow check (legacyShadowMismatch).
// - Roles (P5d): once profiles.json is migrated (schemaVersion 2 with a `roles` block, written by the Settings role
//   editor) the stored roles are the truth (profiles-v2.mjs loadRoles). Before that (v1) they are built LIVE from the
//   caller's v1 profiles list (buildRolesFromProfiles), exactly as P5c did. After migration the legacy profile editor is
//   read-only and the server refuses legacy writes that would change a role (roles-api.mjs legacyProfilesConflict).
import { buildRolesFromProfiles, loadRoles } from "./profiles-v2.mjs";
import { DEFAULT_PACK_PROFILES, legacyProfileRole } from "./profiles.mjs";
import { defaultClaudeCoordinatorProfile } from "./coordinator-profiles.mjs";
import { readRoutingModes, effectiveModelMode, isModelAutoDisabled, disabledRoutePools, poolQuota, isInterruptibleWork, spawnFamily } from "./provider-failover.mjs";
import { AGY_CLAUDE_FAMILY } from "./model-ids.mjs";
import { ROUTE_POOLS, DEFAULT_TIER_LADDER, isLeadUpgradeProvider, leadRequestOnlyModel, lineageOfModel, modelLineOf, modeRow, isRegionGated, registryRow, crossLineProviderOf, isWorkaroundOverdue, isModelCap, capBlocksModel, isWeakestReviewLine, SPATIAL_ROLE_MODELS, UI_PHASE_ROLE_MODELS, isUiPhaseLabel } from "./provider-registry.mjs";
import {
  ALLOW_MAIN_CHECKOUT_ENV,
  ALLOW_MAIN_CHECKOUT_LABEL,
  REVIEW_ROLES,
  ROLE_TABLE,
  LEGACY_HOP_PROFILES,
  WRITER_ROLES,
  formatMainCheckoutWriterRefusal,
  hasMainCheckoutOptOut,
  isReviewRole,
  isWriterRole,
  lookupRole,
  resolveRoute,
  sharedPoolAllows,
  routeProviderFamily,
} from "./role-route.mjs";
import { TIERS, loadStakesLadder, loadTierLadder, normalizeStakes, reviewModelRequiresTierA, stakesTier } from "./stakes-ladder.mjs";
import { armCapped } from "./exp6-arm.mjs";
import { writerReviewAdmission } from "./review-eligibility.mjs";
import { formatReviewWaits, REVIEWABLE_ROLES, eligibleReviewersForWriter, reviewerRefusal, crossLineBlocker, crossLineVerdict, pairReviewVerdict, reservedPeerCountsAsUnavailable, reviewFamilyOf, splitReviewWaits } from "./review-writer.mjs";
import { pairReviewWriters, reviewRuleFor, writerTokensOf } from "./review-rule.mjs";

import { hasForeignModelPrefix, isForeignModel, markRouteOverridePrefixStripped, stripRouteOverrideOnce } from "./route-override.mjs";
export { PROVIDER_PIN_ENV, PROVIDER_PIN_LABEL, ROUTE_OVERRIDE_ENV, ROUTE_OVERRIDE_LABEL, isForeignModel, parseRouteOverride, routeOverrideLabel } from "./route-override.mjs";
export {
  ALLOW_MAIN_CHECKOUT_ENV,
  ALLOW_MAIN_CHECKOUT_LABEL,
  REVIEW_ROLES,
  WRITER_ROLES,
  formatMainCheckoutWriterRefusal,
  hasMainCheckoutOptOut,
  isReviewRole,
  isWriterRole,
};

/** Labels every routed spawn is stamped with (plus `profile` = the role or old profile name, and `wf`). */
export const ROUTE_STAMP_LABELS = Object.freeze(["provider", "model", "tier", "stakes"]);

const LEGACY_CROSS_FAMILY = ROUTE_POOLS[AGY_CLAUDE_FAMILY].family;


/**
 * R10: the runner provider for a routing family. agy-claude is a quota family, not a runner: it runs on antigravity-cli
 * (the model id picks Claude); B6 opencode-qwen / opencode-llama run on opencode. Every other family is its own runner provider.
 */
export function runnerProviderOf(family) {
  // B6: every route pool names its runner (agy-claude -> antigravity-cli, opencode-qwen / opencode-llama -> opencode).
  return ROUTE_POOLS[family]?.runner ?? family;
}

export function disabledRoutes(profilesPath) {
  return disabledRoutePools({ profilesPath });
}

// Cross-line review may use the writer's family only when no independent
// automatic review route remains. A single disabled model does not close a
// pool that still has a suitable alternative.
export function reviewRouteAvailability(stakes, profilesPath, role = "review") {
  const unavailable = disabledRoutes(profilesPath);
  const routingModes = readRoutingModes({ profilesPath });
  const withoutModelModes = { routingModes: { modes: routingModes.modes } };
  const manualRungs = new Map();
  const tier = stakesTier(stakes) ?? "mid";
  for (const [pool, levels] of Object.entries(DEFAULT_TIER_LADDER)) {
    if (unavailable.has(pool)) continue;
    const candidates = roleRungs(pool, tier, role, levels[tier]);
    if (!candidates.length || candidates.some(c => !isModelAutoDisabled(pool, c.model, { routingModes }))) continue;
    unavailable.add(pool);
    // Suggest activating a model only when removing modelModes would open its rung.
    const manual = candidates.find(c => effectiveModelMode(pool, c.model, { routingModes }) === "manual-only"
      && !isModelAutoDisabled(pool, c.model, withoutModelModes));
    if (manual) manualRungs.set(pool, manual.model);
  }
  // Admission needs the union. Only provider settings justify a providers.disabled hint.
  return { unavailable, routingModes, tier, manualRungs };
}

/**
 * Roles a spawn routes by. Migrated profiles.json (v2 roles block, P5d role editor) = the stored roles (loadRoles).
 * v1 / missing / unreadable = built live from `profiles` (empty list = the shipped pack), byte-identical to P5c.
 * @param {any[]} [profiles] the caller's v1 profiles list
 * @param {string} [profilesPath] profiles.json to check for stored roles (default getProfilesPath())
 */
export function liveRoles(profiles, profilesPath) {
  const stored = loadRoles(profilesPath);
  if (stored.source === "v2") return stored.roles;
  return buildRolesFromProfiles(Array.isArray(profiles) ? profiles : []).roles;
}

/** A spawn hint that names a ROLE (not an old profile name or alias): {key, role}. null otherwise.
 * idea-2980/2981: when `override` carries an explicit provider or model, a bare legacy coordinator alias
 * ("Lead" / "Brainstorm") also hits its role so the explicit pick reaches resolveRoute instead of being dropped. */
export function roleNameHit(hint, roles = ROLE_TABLE, { override } = {}) {
  const found = lookupRole(hint, { roles });
  if (!found) return null;
  if (!found.legacy) return { key: found.key, role: found.role };
  const hasOverride = Boolean(String(override?.provider ?? "").trim() || String(override?.model ?? "").trim());
  const bare = String(hint ?? "").trim().toLowerCase();
  if (hasOverride && found.legacy.alias && (found.key === "lead" || found.key === "brainstorm") && bare === found.key) {
    return { key: found.key, role: found.role };
  }
  return null;
}

/**
 * The `profile` label a role-name spawn carries: the role's name ("Implement", "Work Order"), unless that name is itself
 * an old alias (bare "Lead" / "Brainstorm" = the named Claude defaults until P5f): then the role key
 * ("lead"), so enforceProfileAfterSpawn, respawns and digests read the label back as the same role, never the old name.
 */
export function roleProfileLabel(key, roles = ROLE_TABLE) {
  const name = String(roles?.[key]?.name ?? "").trim();
  return name && roleNameHit(name, roles)?.key === key ? name : key;
}

/** Lifecycle role (lead | brainstorm | worker) for a role key: drives the hook's lead/Buddy handling. */
export function lifecycleRoleOf(key) {
  return key === "lead" ? "lead" : key === "brainstorm" ? "brainstorm" : "worker";
}

// One snapshot feeds the hook, handoffs and the Roles API. Manual pools
// participate in hard caps even when they have no automatic rung.
export function quotaSnapshot(usageList, extra = [], opts = {}) {
  const automatic = new Set(poolIds(extra, "automatic"));
  const caps = [
    ...(Array.isArray(usageList) ? usageList.filter(isModelCapUsage).map(entry => entry.id) : []),
    ...extra.filter(isModelCap),
  ];
  const unknown = [], softCaps = {}, quota = {};
  const options = { ...opts, now: opts.now ?? Date.now(), disabledProviders: [] };
  const disabled = disabledRoutes(opts.profilesPath);
  for (const pool of poolIds(extra.filter(key => !isModelCap(key)))) {
    const q = poolQuota(pool, usageList, options);
    quota[pool] = q;
    // Unknown usage can block the automatic walk, but cannot establish a hard
    // cap for the same-family Review gate.
    if (q.status === "unknown") continue;
    if (q.overQuota) caps.push(pool);
    else if (!disabled.has(pool) && automatic.has(pool) && !isInterruptibleWork(opts)) {
      if (q.softOverQuota) softCaps[pool] = q.softReason;
      if (!Number.isFinite(q.usedPct)) unknown.push(pool);
    }
  }
  return { caps, softCaps, unknown, quota };
}

export const cappedFamilies = (...args) => quotaSnapshot(...args).caps.filter(key => !isModelCap(key));
export const softCappedFamilies = (...args) => quotaSnapshot(...args).softCaps;
export const unknownQuotaFamilies = (...args) => quotaSnapshot(...args).unknown;

export function routingModeRefusal(role, target, reason, mode = "off") {
  return Object.assign(new Error(`refused ${role} spawn: "${target}" is ${mode}`), {
    spawnRefused: true, reason, code: reason === "provider-disabled" ? "PROVIDER_DISABLED" : "MODEL_DISABLED",
  });
}

/**
 * idea-3382: whether `model` is one of `pins`, the Review models a caller pinned AND the spawn hook's reviewOverrideGrant
 * (owner, same-team Overlord or a valid decision reference) authorized. Only the hook fills `pins`, from its own grant,
 * never from a label; an empty list (every other caller) covers nothing. Ids compare by their last path segment (a hosting
 * prefix such as `anthropic/claude-opus-5-5`), or by model line within one family (`opus` = `claude-opus-5-5-high`): the
 * rule this lifts is per line. A decision-window grant's own model is still checked exactly on the launch model.
 * @param {readonly string[] | null | undefined} pins
 * @param {string | null | undefined} model
 */
export function reviewPinCovers(pins, model) {
  const id = (m) => { const raw = String(m ?? "").trim(); return raw.slice(raw.lastIndexOf("/") + 1); };
  const line = (m) => { const fam = lineageOfModel(m); const ml = fam ? modelLineOf(fam, m) : ""; return ml ? `${fam}:${ml}` : ""; };
  const want = id(model);
  if (!want || !Array.isArray(pins)) return false;
  return pins.some((p) => { const pin = id(p); return Boolean(pin) && (pin === want || (Boolean(line(pin)) && line(pin) === line(want))); });
}

export function reviewTierARefusal(name, model) {
  return Object.assign(
    new Error(`refused ${name} spawn: "${model}" requires stakes=tierA-security or tierA-invariant for Opus/Fable review`),
    { spawnRefused: true, code: "OPUS_REVIEW_TIERA_ONLY" },
  );
}

/**
 * The profile a role-name spawn runs as. {profile, route, explicitCapped, override} | null (hint is not a role).
 * `override` (H1, idea-974): the caller's own provider and/or model (spawn_worker's ROUTE_OVERRIDE_LABEL). They win:
 *   - provider given: the role runs on that provider; stakes still pick the tier rung (model + effort) of THAT
 *     provider's ladder, unless a model is given too (then the caller's model; the rung's effort still applies).
 *   - model only: the model's own family is the provider (resolveRoute). A model whose family has no ladder (unknown
 *     id) is ignored here, as before (the hook's caller-model rule decides it).
 *   - the caller's provider is capped/over quota: failover still hops along the role's list (the caller's model is kept
 *     only when it belongs to the hop's family). `override.hopped` + `explicitCapped` report it. Every provider capped =
 *     the caller's provider is kept. A configuration disable always wins, including for review pins:
 *     use the enabled walk even if capped, or refuse with provider-disabled when it has no provider.
 *   - provider + a model of ANOTHER family (provider=claude model=gemini-4-neon; isForeignModel): the model is dropped,
 *     the provider is kept and its ladder rung applies, as the hook does for a caller model (r2, rn-a5cd265243b5 L1).
 *   Returned `override` = {provider, model, hopped, modelDropped} (null when no override applied): the hook stamps
 *   reason=override (+ `model-dropped=family`).
 * `authorizedReviewPins` (idea-3382): the Review models the spawn hook's reviewOverrideGrant authorized (reviewPinCovers).
 *   A covered Opus/Fable pin runs at any stakes; an automatic route onto those lines, or any pin not covered, still
 *   waits as tierA-only below tierA. Writer-family independence (tierA-security) is judged as before.
 * `explicitModel`: the caller's model, only to report `explicit-capped` (its family is capped) on a spawn WITHOUT an
 * override: for those the cap wins and the model is dropped when the family changes (P5a review M3).
 * `prefer` (R1, PLAN_PER_ROLES_LADDER_1125): a provider family the role tries first (the R0 implementer arm pick, read
 * from `vs.arm` via exp6-arm.mjs armProvider). Only a family already in the role's provider list moves to the front; the
 * rest keep their order, so a capped/over-quota preferred family still fails over along the role's list. The model is
 * still that family's tier-ladder rung. Unknown/blank = the role's own order. An override provider beats it.
 * `directClaude` (R10): the walk skips agy-claude (resolveRoute), so the route is exactly the pre-R10 one.
 * `claudeCross` (idea-1798): { models, modelsKnown, records } = the Claude writer model lines of the reviewed scope
 * (resolveWriterFamilies writerModels / writerModelsKnown / records, one array per looked-up branch; no records = no writer
 * line self-reviews). A Review that would wait on a Claude writer runs on direct claude instead when
 * crossLineRoute (family claude) allows it (route.claudeCross = { reviewer, mode: "cross" | "self", model, writers }); null/omitted = never.
 * A refused Claude pin keeps reviewWaits.kind "pinned" with `crossReason` (idea-2217: names the free lines); an unpinned
 * wait whose records disagree carries crossReason ambiguous-scope (rn-3a89ae2c810d M1).
 * `crossLines` (B3): { [family]: { models, modelsKnown, records } } for every writer family (claudeCross = its claude entry
 * when omitted): a Review that would wait runs on that family's own provider on a line crossLineVerdict allows, once every
 * other review-chain family is capped (route.crossLine = { family, reviewer, mode, model, writers }). `writersUnresolved`:
 * some writer run's family is unknown (resolveWriterFamilies unresolved): no cross-line route for any family.
 * `armModel` (X2): the model an arm pins on its own provider (exp6-arm armModel, e.g. carbon -> gemini-4-carbon). It
 * replaces the rung's model only when the route really lands on the preferred family at stakes=normal with no override;
 * a failover hop, a capped family, tierA/mechanical stakes or a caller override keep the rung (or the caller's) model.
 * @param {string} hint
 * @param {{action?: string, targetBranch?: string, advertisedModels?: any, callerTeam?: string, callerRole?: string, callerLane?: string, callerIsHub?: boolean, baseDir?: string, team?: string, workId?: string, promiseRef?: string, homeDir?: string, rootDir?: string, authorizePromiseFn?: Function, now?: number, lookup?: Function, lane?: string, stakes?: string, kind?: string, caps?: string[], usageList?: any[], softCaps?: Record<string, string | boolean> | string[], unknown?: string[], quota?: Record<string, any>, slots?: ReturnType<typeof import("./dispatch-slots.mjs").createDispatchSlots>, modality?: string, roles?: Record<string, any>, ladder?: Record<string, any>, explicitModel?: string, callerModel?: {provider: string, model: string, effort?: string}, prefer?: string, tier?: string, armModel?: string, uiPhase?: boolean, override?: {provider?: string, model?: string} | null, disallowOverrideHop?: boolean, directClaude?: boolean, skipHostedPool?: string, writerFamilies?: string[] | string, claudeCross?: any, crossLines?: Record<string, any> | null, writersUnresolved?: boolean, allowSameFamily?: boolean, allowPair?: boolean, authorizedReviewPins?: string[]}} [opts]
 */
export function roleSpawnProfile(hint, { action, targetBranch, callerTeam, callerRole, callerLane, callerIsHub, baseDir, team, workId, promiseRef, homeDir, rootDir, authorizePromiseFn, lane, stakes, kind, caps = [], usageList, softCaps = {}, unknown = [], quota, slots, modality, roles, ladder, explicitModel, callerModel, prefer, tier, armModel, uiPhase = false, override, disallowOverrideHop = false, directClaude = false, skipHostedPool, writerFamilies = [], claudeCross = null, crossLines = null, writersUnresolved = false, allowSameFamily = false, allowPair = false, authorizedReviewPins = [], profilesPath, now, lookup, advertisedModels } = {}) {
  let table = roles ?? ROLE_TABLE;
  const found0 = roleNameHit(hint, table, { override });
  // Check owner limits before any provider walk, including a capped override.
  // A quota cap may change providers. A studio cap terminates the request.
  // idea-3135 r2 M2: presence, not truthiness (false/0/NaN are supplied refs the gate refuses).
  const studio = team || callerTeam || workId || promiseRefSupplied(promiseRef) || homeDir || callerRole || action;
  const grant = studio && requireStudioGrant({
    callerTeam, callerRole, callerLane, callerIsHub, profile: hint, role: found0?.key ?? String(hint).toLowerCase(),
    team, lane, kind, action, targetBranch, workId, promiseRef, homeDir, rootDir, baseDir, authorizePromiseFn,
    tier: stakesTier(stakes) ?? tier ?? found0?.role.tier, requestedModel: override?.model || explicitModel || undefined,
  });
  if (!found0) return null;
  const blockedModel = [override?.model, explicitModel].find(isRegionGated);
  if (blockedModel) {
    const route = resolveRoute({ role: found0.key, lane, stakes, explicit: { model: blockedModel } }, { roles: table });
    return { profile: null, route, explicitCapped: false, override: null,
      refusal: spillRefusal(found0.key, route.spill.exclusions, "region-blocked") };
  }
  const fam = routeProviderFamily(prefer);
  // Filter whole routes only when no independent Review lineage remains.
  // The walk also filters individual models in surviving shared pools.
  // U4: that is review-rule.mjs reviewRuleFor, the ONE rule for every writer family (no per-family case). Array entries are
  // read like a label token (reviewFamilyOf: a family, alias, provider or model id; B1: an old `opencode` writer reads as
  // deepseek); an entry that names no known family ("", "mistral") fails closed: the review waits, pinned or not.
  // A string ("claude+gemini") is split and read token by token the same way: parseWriterFamilies would drop an unknown
  // token silently (fail open), so it is not used here. r2 (rn-919b2d98d937 H1): review-rule.mjs writerTokensOf, never a
  // filter: only an omitted writer or [] is "no writer"; an explicit null, "" or whitespace is an unknown token (waits).
  // r4 (rn-ffa6be89bd26 H1): array entries split like strings; reviewFamilyOf reads only whole ids, so a partial match
  // ("claude-sonnet-5-5-gemini", "deepseekgemini") is an unknown token here too.
  const writerTokens = !isReviewRole(found0.key)
    ? []
    : writerTokensOf(writerFamilies).map((f) => reviewFamilyOf(f) || String(f ?? "").trim());
  const order0 = found0.role.providers ?? [];
  const rungs = ladder ?? loadTierLadder();
  const rule = reviewRuleFor(writerTokens, { ladder: rungs, role: found0.key, chain: writerTokens.length ? order0 : [], routeOf: routeProviderFamily, stakes, allowPair });
  const pairWriters = allowPair && isReviewRole(found0.key) && !(studio && normalizeStakes(stakes) === "tierA-security")
    ? pairReviewWriters(writerTokens, { stakes, writersUnresolved })
    : null;
  // The resolver widens ambiguous runs to every possible writer family. Exclude
  // those families below, but keep independent routes. Without any candidates
  // an unresolved run cannot establish independence.
  if (rule.reason === "writer-family-unknown" || (isReviewRole(found0.key) && writersUnresolved && !rule.writers.length)) {
    const writer = [...rule.writers, ...rule.unknown.map((u) => u || "?")];
    return { profile: null, route: null, explicitCapped: false, override: null, reviewWaits: { kind: "unknown", writer, pinned: "", waitingOn: [] } };
  }
  const writers = rule.writers;
  const order = writers.length ? rule.order : order0;
  const writerRoute = new Set(order0.filter(p => !order.includes(p)).map(routeProviderFamily));
  if (writerRoute.size) {
    table = { ...table, [found0.key]: { ...found0.role, providers: [...order] } };
  }
  // Keep disabled routes out of the walk even when every enabled route is
  // capped. Preserve the original order for the review wait explanation.
  const disabled = disabledRoutes(profilesPath);
  const availability = writers.length ? reviewRouteAvailability(stakes, profilesPath, isReviewRole(found0.key) ? found0.key : "review") : undefined;
  const reviewDisabled = availability?.unavailable ?? disabled;
  const capList = caps instanceof Set || Array.isArray(caps) ? [...caps] : Object.keys(caps ?? {}).filter((k) => caps[k]);
  const softList = softCaps instanceof Set || Array.isArray(softCaps) ? [...softCaps] : Object.keys(softCaps ?? {}).filter((k) => softCaps[k]);
  const preferCapped = Boolean(fam && (disabled.has(fam) || capList.some((c) => !isModelCap(c) && routeProviderFamily(c) === fam)));
  const preferSoftCapped = Boolean(
    fam && !isInterruptibleWork({ stakes, kind, role: found0.key }) && softList.some((c) => routeProviderFamily(c) === fam),
  );
  const tierNorm = TIERS.includes(String(tier ?? "").trim().toLowerCase()) ? String(tier).trim().toLowerCase() : "";
  const preferHit = Boolean(fam && order.includes(fam) && order[0] !== fam);
  // R8: an arm tier (e.g. flash -> cheap) applies when the preferred family is not capped (failover keeps the role's tier).
  const tierHit = Boolean(tierNorm && !preferCapped && !preferSoftCapped && found0.role.tier !== tierNorm);
  if (preferHit || tierHit) {
    table = {
      ...table,
      [found0.key]: {
        ...table[found0.key],
        ...(preferHit ? { providers: [fam, ...order.filter((p) => p !== fam)] } : {}),
        ...(tierHit ? { tier: tierNorm } : {}),
      },
    };
  }
  const found = roleNameHit(hint, table, { override });
  const base = { routingModes: readRoutingModes({ profilesPath }), reviewDisabled, writers, now, lookup, advertisedModels, callerModel: override ? undefined : callerModel, role: found.key, lane, stakes, kind, caps, disabled, softCaps, unknown, quota, slots, modality, ladder: rungs, directClaude: Boolean(directClaude), skipHostedPool };
  const strippedOv = stripRouteOverrideOnce(override);
  const ovModelRaw = strippedOv.model;
  if (hasForeignModelPrefix(strippedOv)) {
    const badProv = strippedOv.provider;
    const exclusions = { [badProv]: "model-unavailable" };
    return {
      profile: null,
      route: {
        provider: undefined, model: undefined, effort: undefined, modeId: undefined,
        tier: found.role.tier, reason: "model-unavailable", reasons: ["model-unavailable"],
        spill: { source: badProv, exclusions },
        capped: false, softFailover: false, softReason: null, interruptible: false,
        stakes: normalizeStakes(stakes), role: found.key, legacy: found.legacy?.name ?? null, alias: found.legacy?.alias ?? null,
        hop: null, walk: [], skipped: [], disabledOverride: false,
      },
      explicitCapped: false,
      override: { provider: badProv, model: ovModelRaw, hopped: false, modelDropped: true, refused: true, reason: "model-unavailable" },
      refusal: Object.assign(
        new Error(`refused ${hint} spawn: model "${ovModelRaw}" is not served by provider "${badProv}" (foreign provider/model prefix)`),
        { spawnRefused: true, code: "MODEL_UNAVAILABLE" },
      ),
    };
  }
  const pinCovered = (model) => reviewPinCovers(authorizedReviewPins, model);
  const tierAPin = isReviewRole(found.key) &&
    [ovModelRaw, explicitModel].find((model) => reviewModelRequiresTierA(model, stakes) && !pinCovered(model));
  const tierAWait = (model) => ({
    profile: null, route: null, explicitCapped: false, override: null,
    reviewWaits: { kind: "tierA-only", writer: writers, pinned: model, waitingOn: [], crossReason: "opus-review-tierA-only" },
  });
  if (tierAPin) return tierAWait(tierAPin);
  // R10: an override of antigravity-cli + a Claude id is the agy-claude family (own cap/pool), so the cap check and
  // failover hop judge agy-claude, never Gemini.
  const ovProviderRaw = strippedOv.provider;
  const ovProvider = ovProviderRaw && spawnFamily(ovProviderRaw, ovModelRaw) === AGY_CLAUDE_FAMILY ? AGY_CLAUDE_FAMILY : ovProviderRaw;
  const modelDropped = Boolean(ovProvider && isForeignModel(ovProvider, ovModelRaw));
  const ovModel = modelDropped ? "" : ovModelRaw;
  const ovModelFam = routeProviderFamily(ovModel);
  /** @type {{provider?: string, model?: string} | null} */
  let explicit = null;
  if (ovProvider) explicit = markRouteOverridePrefixStripped({ provider: ovProvider, ...(ovModel ? { model: ovModel } : {}) });
  else if (ovModel && (modeRow(ovModel) || (ovModelFam && rungs[ovModelFam]))) explicit = markRouteOverridePrefixStripped({ model: ovModel });
  // A writer-filtered default chain is still automatic. An arm preference
  // or a user order is authoritative even if filtering makes it look default.
  const routeOptions = { roles: table, originalProviders: preferHit ? undefined : order0 };
  let route = resolveRoute(explicit ? { ...base, explicit } : base, routeOptions);
  const unavailableOverride = route.reason === "model-unavailable";
  if (unavailableOverride) {
    if (isReviewRole(found.key) || disallowOverrideHop) {
      return { profile: null, route, explicitCapped: false, override: null,
        refusal: spillRefusal(found.key, route.spill.exclusions, route.reason) };
    }
    const retry = resolveRoute(base, routeOptions);
    route = { ...retry, reasons: [...retry.reasons, "failover"] };
    explicit = null;
  }
  // Same-family Tier A pins on the weakest line (e.g. Claude Haiku) still refuse,
  // but via the reviewWaits / crossLineRoute path so crossReason reports `tierA-no-<line>`.
  const weakestTierAReviewPin = Boolean(
    isReviewRole(found.key) &&
    route.tier === "top" &&
    explicit &&
    writers.length &&
    ovModel &&
    writers.includes(reviewFamilyOf(ovProvider, ovModel)) &&
    isWeakestReviewLine(ovProvider || ovModelFam, ovModel),
  );
  if (route.reason === "inactive-or-role-tier" || route.reason === "region-blocked") {
    if (!(route.reason === "inactive-or-role-tier" && weakestTierAReviewPin)) {
      return { profile: null, route, explicitCapped: false, override: null,
        refusal: spillRefusal(found.key, route.spill.exclusions, route.reason === "region-blocked" ? route.reason : undefined) };
    }
  }
  const callerPool = modelDropped ? undefined : registryRow(explicitModel)?.pool;
  if (callerPool && !sharedPoolAllows(callerPool, route.tier, found.key, explicitModel, rungs)) {
    if (!(weakestTierAReviewPin && (!explicitModel || explicitModel === ovModel))) {
      return { profile: null, route: null, explicitCapped: false, override: null,
        refusal: spillRefusal(found.key, { [callerPool]: "inactive-or-role-tier" }) };
    }
  }
  if (route?.reason === "modality") {
    return { profile: null, route, explicitCapped: false, override: null, refusal: spillRefusal(found.key, { [route.provider]: "modality" }) };
  }
  if (route?.reason === "provider-disabled" || route?.reason === "model-disabled") {
    return {
      profile: null, route, reason: route.reason, explicitCapped: false,
      // The legacy disabled-list walk returns null when every route is closed.
      ...(!route.disabledOverride && { refusal: routingModeRefusal(hint, ovModel || ovProvider, route.reason) }),
      override: { provider: ovProvider, model: ovModel, hopped: false, modelDropped, refused: true, reason: route.reason },
    };
  }
  const independentReviewWait = (exclusions = {}) => {
    const blocked = order.map(routeProviderFamily).filter(pool => Object.hasOwn(exclusions, pool) || reviewDisabled.has(pool));
    const waits = splitReviewWaits(blocked, exclusions, availability);
    let kind = "capped";
    if (!waits.waitingOn.length) {
      if (waits.reservedOn) kind = "reserved";
      else if (waits.disabledOn) kind = "disabled";
      else if (waits.structuralReasons) kind = "ineligible";
    }
    return { kind, writer: writers, pinned: "", ...waits };
  };
  // A fully disabled or rung-less independent chain can still qualify for
  // pair or cross-line verdicts below. Never return a disabled route as the all-capped pick.
  if (!route?.provider && !weakestTierAReviewPin && !(writers.length && !explicit) && !(writers.length && order.some(p => reviewDisabled.has(routeProviderFamily(p))))) {
    return { profile: null, route, explicitCapped: false, override: null, refusal: spillRefusal(found.key, route?.spill?.exclusions ?? {}, "all-capped", { nextResetAt: route?.spill?.nextResetAt ?? null }) };
  }
  let explicitCapped = false;
  let applied = unavailableOverride ? { provider: ovProvider, model: ovModel, hopped: true, modelDropped, refused: false } : null;
  if (explicit) {
    applied = { provider: ovProvider, model: ovModel, hopped: false, modelDropped, refused: false };
    if (route.disabledOverride) {
      if (disallowOverrideHop) {
        applied.refused = true;
      } else {
        applied.hopped = true;
        explicit = null; // apply ordinary writer-family waits to the replacement review
      }
    } else if (route.reasons.includes("explicit-capped")) {
      if (isReviewRole(found.key) || disallowOverrideHop) {
        // idea-1414: an explicit provider/model pin on a review-kind spawn must never reroute across provider families;
        // idea-2067: context-resume spawns (disallowOverrideHop) also refuse a family hop so the fallback runs instead.
        // keep route.capped = true and signal refusal so the caller returns a clear error.
        explicitCapped = true;
        applied.refused = true;
      } else {
        // The caller's provider is capped: hop along the role's own list, as failover does for any spawn.
        const walk = resolveRoute(base, routeOptions);
        if (walk?.provider && !walk.capped && (walk.provider !== route.provider || isModelCap(ovModel) && walk.model !== route.model)) {
          route = ovModel && ovModelFam === walk.provider && walk.provider !== route.provider ? resolveRoute({ ...base, explicit: { model: ovModel } }, { roles: table }) : walk;
          applied.hopped = true;
          explicitCapped = true;
        } else if (walk?.spill) {
          route.spill = walk.spill;
        }
      }
    }
  } else {
    const exModel = String(explicitModel ?? "").trim();
    if (exModel) {
      const probe = resolveRoute({ ...base, explicit: { model: exModel } }, { roles: table, automaticPin: true });
      explicitCapped = Boolean(probe?.reasons?.includes("explicit-capped"));
    }
  }
  let reviewWaits = null;
  if (writers.length) {
    const label = writers.join("+");
    const landed = reviewFamilyOf(route.provider, route.model);
    const explicitPair = Boolean(
      explicit && pairWriters && landed && pairWriters.includes(landed) &&
      (!ovModel || pairWriters.includes(reviewFamilyOf(ovProvider, ovModel))),
    );
    if (explicitPair) {
      const pv = pairReviewVerdict({ family: landed, reviewerModel: route.model, writers: pairWriters, writersUnresolved, stakes });
      if (pv.ok) {
        route = { ...route, pairReview: { family: landed, reviewer: pv.reviewer, mode: "pair", model: route.model, writers: [...pairWriters] } };
      } else {
        reviewWaits = { kind: "pinned", writer: writers, pinned: ovProvider || ovModel || route.provider, waitingOn: [], crossReason: pv.reason, crossFamily: landed };
      }
    } else if (explicit && ((ovModel && writers.includes(reviewFamilyOf(ovProvider, ovModel))) || writers.includes(landed))) {
      // A pin (provider and/or model) naming the writer's own family: same rule, no failover (idea-1414 keeps pins in-family).
      reviewWaits = { kind: "pinned", writer: writers, pinned: ovProvider || ovModel || route.provider, waitingOn: [] };
    } else if (!explicit && (!order.length || !route.provider || route.capped || writers.includes(landed))) {
      // Only quota waits have reset times. A reservation ends when dispatch capacity returns.
      reviewWaits = independentReviewWait(route.spill?.exclusions);
    }
    if (reviewWaits && !explicit && pairWriters && Array.isArray(rule.pair) && rule.pair.length && !(studio && normalizeStakes(stakes) === "tierA-security")) {
      const pairHit = pairRoute({ pair: rule.pair, writers: pairWriters, writersUnresolved, stakes, roleTier: found.role.tier, rungs, base, table, found, caps: capList });
      if (pairHit) {
        route = pairHit;
        reviewWaits = null;
      }
    }
    // idea-1798 claude-cross: a review that would wait on a Claude-written scope runs on a Claude model line no Claude writer
    // used, when the independent review chain is hard-capped (review-writer.mjs claudeCrossVerdict).
    // idea-2217: or, when no line is free of the writers (or the models are unknown), the same line (binding self-review).
    // B3: the same for ANY writer family with line data (`crossLines`): its own model lines, once every other review-chain
    // family is capped (crossLineBlocker). Writer families are tried in their order; the first refusal names the hint.
    const lineData = crossLines ?? (claudeCross ? { [LEGACY_CROSS_FAMILY]: claudeCross } : null);
    // The pure ladder probe can describe line eligibility. Studio (scheduler) dispatch, like the final runner hook, waits for
    // an independent family only at tierA-security (idea-3379/idea-3384, owner rule ny-4313066e); tierA-invariant and lower
    // take the same-family line.
    if (reviewWaits && lineData && !(studio && normalizeStakes(stakes) === "tierA-security")) {
      let refused = "";
      let refusedFamily = "";
      // U4: the writer families the rule lets review themselves (review lines + an own provider), writer order.
      const reserved = !explicit && reservedPeerCountsAsUnavailable(stakes) && Array.isArray(reviewWaits.reservedOn) ? reviewWaits.reservedOn : [];
      for (const { family } of rule.self) {
        if (!lineData[family]) continue;
        const cross = crossLineRoute({ family, data: lineData[family], chain: order0.map(routeProviderFamily), writers, writersUnresolved, caps: capList, reserved, stakes, roleTier: found.role.tier, rungs, base, table, found, explicit, ovProvider, ovModel, pinCovered });
        if (cross?.refused) {
          if (!refused) [refused, refusedFamily] = [cross.refused, family];
        } else if (cross) {
          route = cross;
          reviewWaits = null;
          break;
        }
      }
      // crossFamily (B3): whose lines the reason names (formatReviewWaits family); claude keeps the idea-2217 shape.
      if (reviewWaits && refused) reviewWaits = { ...reviewWaits, crossReason: refused, ...(refusedFamily !== LEGACY_CROSS_FAMILY ? { crossFamily: refusedFamily } : {}) };
    }
    if (route.spill) {
      for (const pool of order0) if (writerRoute.has(routeProviderFamily(pool))) route.spill.exclusions[pool] = "writer-family";
    }
    const skipped = order0.some((p) => writerRoute.has(routeProviderFamily(p)));
    route = { ...route, writerFamilies: [...writers], ...(skipped ? { writerSkip: label } : {}) };
  }
  if (reviewWaits || !route.provider) {
    return { profile: null, route: route.provider ? route : null, explicitCapped, override: applied, reviewWaits };
  }
  if (route.capped && !applied?.refused) {
    return { profile: null, route, explicitCapped, override: applied, refusal: spillRefusal(found.key, route.spill?.exclusions ?? {}, "all-capped", { nextResetAt: route.spill?.nextResetAt ?? null }) };
  }
  // X2: an arm model (Carbon) only on its own family, at stakes=normal, with no caller override and no cap.
  const armModelId = String(armModel ?? "").trim();
  if (found.key === "implement" && armModelId && !isModelAutoDisabled(fam, armModelId, base) && availableSpawnModel(fam, armModelId, route.effort, advertisedModels) !== null && registryRow(armModelId)?.status === "active" && !applied && fam && route.provider === fam && !route.capped && normalizeStakes(stakes) === "normal" && routeProviderFamily(armModelId) === fam) {
    route = { ...route, model: armModelId };
  }
  // idea-3138: spatial roles (UX Review, Art Director, Art Painter) take Opus 5.6 as their first claude rung. Only when the
  // route landed on claude without a caller override or model pin; the model is registry-active, advertised, and not auto-disabled.
  const spatialModel = SPATIAL_ROLE_MODELS[found.key];
  if (spatialModel && !applied && !explicit && !explicitModel && route.provider === routeProviderFamily(spatialModel) && !route.capped && route.model !== spatialModel
    && !capList.some((c) => capBlocksModel(c, spatialModel, route.provider))
    && !(isReviewRole(found.key) && reviewModelRequiresTierA(spatialModel, stakes)) // r1 M1: a Review that 5.6 would refuse (Tier A-only line) keeps its eligible route
    && registryRow(spatialModel)?.status === "active" && !isModelAutoDisabled(route.provider, spatialModel, base) && availableSpawnModel(route.provider, spatialModel, "high", advertisedModels) !== null) {
    route = { ...route, model: spatialModel, effort: "high", spatialPin: true };
  }
  // idea-3138 fu2: a UI-phase normal Implement (explicit opt-in label vs.ui-phase=1, never guessed from the prompt) takes the same 5-6
  // pin. Normal stakes only (tierA Implement is the fu3 trial arm), claude route, no caller model/override, not capped.
  const uiModel = UI_PHASE_ROLE_MODELS[found.key];
  if (uiModel && uiPhase === true && normalizeStakes(stakes) === "normal" && !applied && !explicit && !explicitModel && route.provider === routeProviderFamily(uiModel) && !route.capped && route.model !== uiModel
    && !capList.some((c) => capBlocksModel(c, uiModel, route.provider))
    && registryRow(uiModel)?.status === "active" && !isModelAutoDisabled(route.provider, uiModel, base) && availableSpawnModel(route.provider, uiModel, "high", advertisedModels) !== null) {
    route = { ...route, model: uiModel, effort: "high", spatialPin: true };
  }
  if (isReviewRole(found.key) && reviewModelRequiresTierA(route.model, stakes) &&
    !pinCovered(route.model)) return tierAWait(route.model);
  if (REVIEWABLE_ROLES.has(found.key)) {
    const excluded = [];
    let waiverFallback = null;
    let selfReviewFallback = null;
    for (;;) {
      const family = reviewFamilyOf(route.provider, route.model);
      // Re-evaluate quota for Review when raw usage is available. The writer snapshot uses the writer's hard line.
      const coverage = writerReviewAdmission(family, {
        roles, stakes, profilesPath, ladder: rungs, now, routingModes: base.routingModes, allowSameFamily,
        caps: usageList ? {} : caps, usageList,
      });
      // Keep the first waiver-backed route in reserve while looking for
      // independent coverage across every permitted writer family.
      if ("waived" in coverage && coverage.waived) waiverFallback ??= route;
      // idea-2951: below Tier A a self-reviewable writer is admitted, after independent coverage and waivers.
      else if ("selfReview" in coverage && coverage.selfReview) selfReviewFallback ??= { ...route, reviewAdmission: "self-review" };
      else if (!coverage.reason) break;
      // Exclude lineages, not whole pools. Another model sharing the
      // writer's quota can still leave an independent Review available.
      const canRetry = !explicit && !explicitModel && !excluded.includes(family);
      excluded.push(family);
      const retry = canRetry ? resolveRoute({ ...base, writers: excluded }, routeOptions) : null;
      if (!retry?.provider || retry.capped) {
        if (!waiverFallback && !selfReviewFallback) {
          return { profile: null, route, explicitCapped, override: applied, refusal: reviewerRefusal(family, coverage.reason || "no-independent-reviewer", { pinnedReviewers: coverage.pinnedReviewers }) };
        }
        route = waiverFallback ?? selfReviewFallback;
        break;
      }
      route = {
        ...retry,
        reason: "review-coverage",
        reasons: [...retry.reasons, "review-coverage"],
        reviewerIneligibleFamilies: [...excluded],
      };
    }
  }
  if (grant?.maxTier && (!route.model || studioTierExceeded(grant.maxTier, route))) refuseStudioSpawn("TIER_CAP");
  const def = found.role;
  // agy-claude runs on the antigravity-cli runner with that provider's mode set (unless a stored role names its own).
  // B6: opencode-qwen / opencode-llama likewise take the opencode modes.
  const mode = def.modes?.[route.provider] ?? (ROUTE_POOLS[route.provider] ? def.modes?.[runnerProviderOf(route.provider)] : undefined) ?? {};
  const profile = {
    name: roleProfileLabel(found.key, table),
    role: lifecycleRoleOf(found.key),
    roleKey: found.key,
    provider: runnerProviderOf(route.provider),
    ...(route.model ? { model: route.model } : {}),
    ...(route.modeId ? { modeId: route.modeId } : {}),
    ...(route.effort ? { thinkingOptionId: route.effort } : {}),
    ...(mode.featureValues ? { featureValues: { ...mode.featureValues } } : {}),
    notes: typeof mode.prompt === "string" ? mode.prompt : String(def.prompt ?? ""),
    ...(Array.isArray(mode.mcpExtras ?? def.mcpExtras) ? { mcpExtras: [...(mode.mcpExtras ?? def.mcpExtras)] } : {}),
    ...(def.icon !== undefined ? { icon: def.icon } : {}),
    ...(def.color !== undefined ? { color: def.color } : {}),
  };
  return { profile, route, explicitCapped, override: applied };
}

function pairRoute({ pair, writers, writersUnresolved = false, stakes, roleTier, rungs, base, table, found, caps }) {
  const first = stakesTier(stakes) ?? (TIERS.includes(roleTier) ? roleTier : "mid");
  for (const { family, provider } of pair) {
    if (!provider || base.reviewDisabled?.has(provider)) continue;
    const picks = [];
    for (const t of [first, "top", "mid", "cheap"]) {
      if (family === LEGACY_CROSS_FAMILY && t === "top" && stakesTier(stakes) !== "top") continue;
      for (const { model } of roleRungs(provider, t, found.key, rungs?.[provider]?.[t], { requestedTier: first, routingModes: base.routingModes, explicit: false, selectModel: (model, effort) => t === "cheap"
        ? availableCheapModel(provider, model, effort, { advertisedModels: base.advertisedModels, caps, routingModes: base.routingModes })
        : availableSpawnModel(provider, model, effort, base.advertisedModels) })) {
        if (model && !picks.includes(model)) picks.push(model);
      }
    }
    for (const m of picks) {
      const pre = pairReviewVerdict({ family, reviewerModel: m, writers, writersUnresolved, stakes });
      if (!pre.ok) continue;
      const pairTable = { ...table, [found.key]: { ...table[found.key], providers: [provider] } };
      const route = resolveRoute({ ...base, directClaude: true, explicit: { provider, model: m } }, { roles: pairTable, automaticPin: true });
      if (!route?.provider || route.capped || route.provider !== provider) continue;
      const v = pairReviewVerdict({ family, reviewerModel: route.model, writers, writersUnresolved, stakes });
      if (!v.ok) continue;
      return { ...route, pairReview: { family, reviewer: v.reviewer, mode: "pair", model: route.model, writers: [...writers] } };
    }
  }
  return null;
}

/**
 * idea-1798: the direct-claude route a claude-cross Review runs on, or null (not allowed: the review waits as before).
 * Model = the first Claude tier-ladder rung no Claude writer used, tried in order: the rung the stakes / Review tier pick,
 * then top (Tier A), then mid, then cheap (idea-2217: Haiku as a last cross line beats a self-review; L3: never at tierA stakes).
 * idea-2217: no cross line = a self-review: the first of those rungs whose line no known writer used (a partial record), then
 * one the branch record did not use (a label-only line), else the stakes' own rung (tierA = top = Opus). claudeCrossVerdict
 * judges each with the stakes, so Opus+Sonnet+unknown at normal stakes self-reviews on Haiku (the free line) instead of waiting.
 * A pin to the claude family keeps its model (judged the same way: a pinned writer line refuses while another line is
 * free, with `reason` for the hint); a pin to any other family never gets here as claude. A capped claude = null.
 * @returns {any} the route, or null; a refused pin returns { refused: <crossLineVerdict reason> }
 */
function crossLineRoute({ family, data, chain, writers, writersUnresolved = false, caps, reserved = [], stakes, roleTier, rungs, base, table, found, explicit, ovProvider, ovModel, pinCovered = () => false }) {
  const pre = {
    family,
    writers,
    writersUnresolved,
    waived: data.waived === true,
    writerModels: data.models ?? [],
    ...(Array.isArray(data.records) ? { records: data.records } : {}),
    writerModelsKnown: data.modelsKnown === true,
    caps: caps.filter(c => !isModelCap(c)),
    disabled: base.reviewDisabled,
    reserved,
    stakes,
    // idea-3379/3369: judge "every independent family is capped" for this role on the live ladder and routing modes.
    role: found.key,
    ...(chain?.length ? { chain } : {}),
    ladder: rungs,
    routingModes: base.routingModes,
  };
  if (crossLineBlocker(pre)) return null;
  if (explicit && reviewFamilyOf(ovProvider, ovModel) !== family) return null;
  // B3: the family's own provider route (claude -> direct claude, gemini -> antigravity-cli, deepseek -> opencode, codex).
  const provider = crossLineProviderOf(family);
  if (!provider) return null;
  const picks = [];
  if (explicit && ovModel) picks.push(ovModel);
  else {
    const first = stakesTier(stakes) ?? (TIERS.includes(roleTier) ? roleTier : "mid");
    for (const t of [first, "top", "mid", "cheap"]) {
      if (family === LEGACY_CROSS_FAMILY && t === "top" && stakesTier(stakes) !== "top") continue;
      for (const { model } of roleRungs(provider, t, found.key, rungs?.[provider]?.[t], { requestedTier: first, routingModes: base.routingModes, explicit: !!explicit, selectModel: (model, effort) => t === "cheap"
        ? availableCheapModel(provider, model, effort, { advertisedModels: base.advertisedModels, caps, routingModes: base.routingModes })
        : availableSpawnModel(provider, model, effort, base.advertisedModels) })) {
        if (model && !picks.includes(model)) picks.push(model);
      }
    }
  }
  const knownLines = Array.isArray(pre.writerModels) ? pre.writerModels : [];
  const recordLines = (pre.records ?? []).flat();
  // idea-3382: only the caller's own authorized pin may take an Opus/Fable line below tierA; rung picks never do.
  const pinAuthorized = (m) => Boolean(explicit && ovModel) && pinCovered(m);
  const judged = picks.map((m) => ({ m, v: crossLineVerdict({ ...pre, reviewerModel: m, pinAuthorized: pinAuthorized(m) }) }));
  const cross = judged.find((j) => j.v.mode === "cross");
  // Self: prefer a line no known writer used, then one the branch record did not use, else the first (the stakes' rung).
  // The verdict already keeps tierA off Haiku (L3), and Haiku is fair at other stakes (M2: Opus+Sonnet+unknown never waits).
  const selfOk = judged.filter((j) => j.v.mode === "self");
  const self =
    selfOk.find((j) => !knownLines.includes(j.v.reviewer)) ?? selfOk.find((j) => !recordLines.includes(j.v.reviewer)) ?? selfOk[0];
  const model = (cross ?? self ?? judged.find(j => j.v.mode === "waived"))?.m;
  if (!model) {
    if (explicit && judged[0]) return { refused: judged[0].v.reason };
    // rn-3a89ae2c810d M1: records that disagree make the unpinned review wait too; say why (fix the labels).
    const ambiguous = judged.find((j) => j.v.reason.startsWith("ambiguous-scope"));
    return ambiguous ? { refused: ambiguous.v.reason } : null;
  }
  const crossTable = { ...table, [found.key]: { ...table[found.key], providers: [provider] } };
  // directClaude: the route is the family's own provider, never a pool walked beside it (a no-op for a family without one).
  const route = resolveRoute({ ...base, directClaude: true, explicit: { provider, model } }, { roles: crossTable, automaticPin: !explicit });
  if (!route?.provider || route.capped || route.provider !== provider) return null;
  const v = crossLineVerdict({ ...pre, reviewerModel: route.model, pinAuthorized: pinAuthorized(route.model) });
  if (!v.ok) return null;
  const info = { reviewer: v.reviewer, mode: v.mode, model: route.model, writers: [...knownLines] };
  // route.crossLine (B3, any family) + route.claudeCross (the idea-1798 shape, claude only).
  return { ...route, crossLine: { family, ...info }, ...(family === LEGACY_CROSS_FAMILY ? { claudeCross: info } : {}) };
}

/**
 * Opt-in MCP extras (e.g. playwright) for a ROLE-name spawn on `provider`: the role's per-provider tools, else its own.
 * null = not a role name (callers keep profiles.mjs profileMcpExtras, which only knows profile names).
 * @param {string} name
 * @param {any[]} [profiles] stored v1 profiles (roles are built live from them until profiles.json is migrated)
 * @param {string} [provider]
 * @param {string} [profilesPath]
 * @returns {string[] | null}
 */
export function roleMcpExtras(name, profiles, provider, profilesPath) {
  const found = roleNameHit(name, liveRoles(profiles, profilesPath));
  if (!found) return null;
  const fam = routeProviderFamily(provider);
  const modeExtras = fam ? found.role.modes?.[fam]?.mcpExtras : undefined;
  const ex = Array.isArray(modeExtras) ? modeExtras : found.role.mcpExtras;
  return Array.isArray(ex) ? [...ex] : [];
}

/**
 * resolveRoute for an old profile name/alias (or null when it is not one): the tier/role stamp + `legacy-name`, and
 * whether a caller model on a capped family was dropped. Never decides the old name's routing (today's walk does).
 * @param {string} name
 * @param {{lane?: string, stakes?: string, kind?: string, caps?: string[], usageList?: any[], softCaps?: Record<string, string | boolean> | string[], unknown?: string[], explicitModel?: string, stakesLadder?: Record<string, any>}} [opts]
 */
export function legacyRouteMeta(name, { lane, stakes, kind, caps = [], softCaps = {}, unknown = [], quota, explicitModel, stakesLadder, profilesPath } = {}) {
  if (!legacyProfileRole(name)) return null;
  // The hook applies the user's stakes-ladder.json override on top of the landed profile: the replay must too.
  const sl = stakesLadder ?? loadStakesLadder();
  const base = { routingModes: readRoutingModes({ profilesPath }), role: name, lane, stakes, kind, caps, softCaps, unknown, quota, stakesLadder: sl, disabled: disabledRoutes(profilesPath) };
  const route = resolveRoute(base);
  if (!route) return null;
  const exModel = String(explicitModel ?? "").trim();
  const probe = exModel ? resolveRoute({ ...base, explicit: { model: exModel } }, { automaticPin: true }) : null;
  return { route, explicitCapped: Boolean(probe?.reasons?.includes("explicit-capped")) };
}

/**
 * Old names that pin a DeepSeek model (A2 idea-986, PLAN_PER_ROLES_LADDER_1125 Amend 11-25 Per3) -> the role spawn they
 * become while opencode is capped. Their role column in profiles.mjs LEGACY_PROFILE_ROLES (and src/profiles.ts
 * LEGACY_HEAD_ROLE) stays `work-order`: this reroute is conditional, the static role map is not. Aliases ("Coder") reach
 * an entry through their canonical name. Workaround: removed with the old names in P5f (R5).
 */
export const LEGACY_DEEPSEEK_PIN_ROUTES = Object.freeze({
  "Work Order - DSP": Object.freeze({ role: "implement", stakes: "mechanical" }),
  "Mechanical - DSF": Object.freeze({ role: "implement", stakes: "mechanical" }),
});

/**
 * The role spawn an old DeepSeek-pinned name runs as instead of its pinned model, or null (route as before).
 * Fires only when the name (or its alias) is in LEGACY_DEEPSEEK_PIN_ROUTES, the profile it matched still pins opencode
 * (an owner-edited profile on another provider walks as before), and opencode is capped in the live `vs cap` map, read
 * like exp6-arm readArmCaps/armCapped (`dsp` families: opencode, deepseek). Quota percentages alone do not count.
 * `stakes`: the entry's stakes (mechanical) unless the caller asked for tierA-*, which is kept (a Tier A spawn never
 * drops to the cheap rung because its old name was a DeepSeek one).
 * @param {string} name   the spawn's profile name or alias
 * @param {{capped?: Record<string, any> | string[], profile?: {provider?: string, model?: string} | null, stakes?: string}} [opts]
 * @returns {{name: string, alias: string | null, role: string, stakes: string} | null}
 */
export function legacyDeepSeekReroute(name, { capped, profile, stakes } = {}) {
  const hit = legacyProfileRole(name);
  const entry = hit ? LEGACY_DEEPSEEK_PIN_ROUTES[hit.name] : null;
  if (!entry) return null;
  if (profile && routeProviderFamily(profile.provider || profile.model) !== LEGACY_HOP_PROFILES[hit.name].provider) return null;
  if (!armCapped("dsp", capped ?? {})) return null;
  const s = normalizeStakes(stakes);
  return { name: hit.name, alias: hit.alias, role: entry.role, stakes: s.startsWith("tierA-") ? s : entry.stakes };
}

/**
 * Shadow check for an old name: what today's walk landed on vs what resolveRoute's replay picks (provider family, and
 * model/effort unless the caller's own value was kept). Differs only when the owner's stored profiles diverge from the
 * P5a golden file (edited model, custom order/providers). "" = agree, else e.g. "provider:opencode!=claude,model:a!=b".
 */
export function legacyShadowMismatch(meta, landed, { skipModel = false, skipEffort = false } = {}) {
  const r = meta?.route;
  if (!r) return "";
  const got = typeof landed === "string" ? { provider: landed } : (landed ?? {});
  const out = [];
  const want = routeProviderFamily(r.provider);
  const have = routeProviderFamily(got.provider);
  if (want && have && want !== have) out.push(`provider:${have}!=${want}`);
  if (typeof landed !== "string") {
    if (!skipModel && r.model && got.model && r.model !== got.model) out.push(`model:${got.model}!=${r.model}`);
    if (!skipEffort && r.effort && got.effort && r.effort !== got.effort) out.push(`effort:${got.effort}!=${r.effort}`);
  }
  return out.join(",");
}

/** Tier stamp for any spawn: stakes force top/cheap, else the role (or old name's role) default; "" when unknown. */
export function routeTierOf(name, stakes) {
  const forced = stakesTier(stakes);
  if (forced) return forced;
  return lookupRole(name)?.role?.tier ?? "";
}

/** Role key stamp for any spawn name ("" for custom profiles). */
export function routeRoleKeyOf(name) {
  return lookupRole(name)?.key ?? "";
}

/**
 * The `route:` metric body. Starts with today's fields (stakes/model/effort/reason, same order and values), then
 * `+legacy-name` on the reason when the caller named an old profile/alias (P5f watches it fall to 0), then tier + role,
 * `explicit-capped=dropped` when a caller model on a capped family was dropped, `model-dropped=family` when an override
 * model of another family than the override provider was dropped (r2), and `shadow=<diff>` when resolveRoute's
 * replay of an old name disagrees with today's walk (legacyShadowMismatch). `family=` (R10): the quota family when the
 * route ran on agy-claude, or `claude` when agy-claude was walked past as capped (then reason/why is failover).
 * `writerSkip` / `reviewWriter` (idea-1517): Review spawns only. `+skip-writer-family:<fam>` on the reason when the writer's
 * family was dropped from the chain; ` review-writer=<source>:<fam>` or ` review-writer=unknown` (counted by @per).
 */
export function routeMetricText({ stakes, model, effort, reason, legacyName = false, tier, role, explicitCapped = false, modelDropped = false, shadow = "", family = "", softReason = "", writerSkip = "", reviewWriter = "" }, { now = Date.now() } = {}) {
  let r = legacyName ? (reason === "default" ? "legacy-name" : `${reason}+legacy-name`) : reason;
  // idea-1517: a Review route that dropped the writer's family names it (`reason=skip-writer-family:claude`, or appended).
  if (writerSkip) r = r === "default" ? `skip-writer-family:${writerSkip}` : `${r}+skip-writer-family:${writerSkip}`;
  return (
    `stakes=${normalizeStakes(stakes)} model=${model || "-"} effort=${effort || "-"} reason=${r}` +
    ` tier=${tier || "-"} role=${role || "-"}` +
    (explicitCapped ? " explicit-capped=dropped" : "") +
    (modelDropped ? " model-dropped=family" : "") +
    (shadow ? ` shadow=${shadow}` : "") +
    (family ? ` family=${family}` : "") +
    (softReason ? ` soft="${softReason}"` : "") +
    (reviewWriter ? ` review-writer=${reviewWriter}` : "") +
    (isWorkaroundOverdue(registryRow(model), now) ? " workaround-overdue" : "")
  );
}

/**
 * brainstorm.mjs / lead-handoff.mjs: a respawn whose profile label is a ROLE name (no stored profile of that name)
 * spawns from the role route, threading its model + thinkingOptionId (effort) into the create call, so the hook sees
 * the same values it would pick. null = not a role name (callers keep their profile path). `override` = the caller's own
 * provider/model (spawn_worker, H1): routed as in roleSpawnProfile, so the spawn config already names that provider's rung.
 */
function isStockLeadOpusLift({ found, route, profile, ladderNow, profiles, override, prefer, tier, armModel, explicitModel }) {
  if (found?.key !== "lead" || profile?.role !== "lead" || route?.tier !== "top" || route?.legacy) return false;
  if (!isLeadUpgradeProvider(route.provider) || override || prefer || tier || armModel || explicitModel) return false;
  if (route.reasons?.some((r) => r === "explicit" || r === "failover" || r === "all-capped")) return false;
  const packName = defaultClaudeCoordinatorProfile("lead");
  const packLead = DEFAULT_PACK_PROFILES.find((x) => x.role === "lead" && x.name.toLowerCase() === packName.toLowerCase());
  const packModel = String(packLead?.model ?? "").trim();
  const pickedModel = String(profile.model ?? "").trim().split("/").pop();
  const topRung = ladderNow?.[route.provider]?.top;
  if (!packLead || !packModel || topRung?.model !== packModel || pickedModel === packModel || !leadRequestOnlyModel(pickedModel)) return false;
  const stockRole = buildRolesFromProfiles([]).roles.lead;
  const r = found.role;
  const mode = r?.modes?.[route.provider];
  if (!r || !stockRole || r.name !== stockRole.name || r.tier !== stockRole.tier || r.providersExplicit) return false;
  if (JSON.stringify(r.providers) !== JSON.stringify(stockRole.providers)) return false;
  if (r.prompt !== "" && r.prompt !== stockRole.prompt) return false;
  if (r.mcpExtras?.length) return false;
  if (r.icon !== undefined && r.icon !== stockRole.icon) return false;
  if (r.color !== undefined && r.color !== stockRole.color) return false;
  if (r.brief !== undefined && r.brief !== stockRole.brief) return false;
  if (!mode || mode.modeId !== packLead.modeId) return false;
  if (mode.effort !== undefined && mode.effort !== packLead.thinkingOptionId) return false;
  if (mode.featureValues || mode.prompt !== undefined || mode.mcpExtras !== undefined) return false;
  if (mode.from !== packLead.name) return false;
  const savedLead = Array.isArray(profiles) ? profiles.find((x) => String(x?.name ?? "").trim().toLowerCase() === packName.toLowerCase()) : null;
  if (savedLead) {
    if (String(savedLead.model ?? "").trim().split("/").pop() !== packModel) return false;
    if (savedLead.role && savedLead.role !== "lead") return false;
    if (savedLead.provider && !isLeadUpgradeProvider(savedLead.provider)) return false;
    if (savedLead.modeId && savedLead.modeId !== packLead.modeId) return false;
    if (savedLead.thinkingOptionId && savedLead.thinkingOptionId !== packLead.thinkingOptionId) return false;
    if (savedLead.featureValues || savedLead.mcpExtras?.length) return false;
    if (savedLead.notes && savedLead.notes !== packLead.notes) return false;
  }
  return true;
}

export function roleSpawnConfig(name, { action, targetBranch, callerTeam, callerRole, callerLane, callerIsHub, baseDir, team, workId, promiseRef, homeDir, rootDir, authorizePromiseFn, profiles, profilesPath, lane, stakes, kind, usageList = [], slots, modality, prefer, tier, armModel, uiPhase, override, softThreshold, softThresholds, env, writerFamilies = [], claudeCross = null, crossLines = null, writersUnresolved = false, allowPair = false, ladder, now = Date.now() } = {}) {
  const roles = liveRoles(profiles, profilesPath);
  const found = roleNameHit(name, roles, { override });
  if (!found) return null;
  const ladderNow = ladder ?? loadTierLadder();
  const quotaOpts = { ignoreDiskCaps: true, profilesPath }; // B2: profilesPath finds providers.disabled
  const snapshot = quotaSnapshot(usageList, [], { ...quotaOpts, stakes, kind, role: found.key, now, softThreshold, softThresholds, env });
  // idea-3379 (owner rule ny-4313066e): only tierA-security drops the cross-line / same-family data (the Review waits).
  const independent = normalizeStakes(stakes) === "tierA-security";
  const hit = roleSpawnProfile(name, {
    action, targetBranch, callerTeam, callerRole, callerLane, callerIsHub, baseDir, team, workId, promiseRef,
    homeDir, rootDir, authorizePromiseFn, lane, stakes, kind, ...snapshot, usageList, now, slots, modality,
    roles, ladder: ladderNow, prefer, tier, armModel, uiPhase, override, writerFamilies, writersUnresolved, profilesPath, allowPair,
    ...(!independent && { claudeCross, crossLines }),
  });
  if (hit?.refusal) throw hit.refusal;
  if (hit?.reviewWaits?.kind === "tierA-only") throw reviewTierARefusal(name, hit.reviewWaits.pinned);
  if (hit?.reviewWaits) {
    const message = formatReviewWaits({ ...hit.reviewWaits, independent, family: hit.reviewWaits.crossFamily });
    throw Object.assign(new Error(message), { code: "REVIEW_WAITS_WRITER_FAMILY", spawnRefused: true });
  }
  if (hit?.override?.refused && hit.explicitCapped) {
    throw Object.assign(new Error("review pin is capped"), { code: "PINNED_REVIEW_CAPPED", spawnRefused: true });
  }
  if (!hit?.profile) return null;
  const p = hit.profile;
  const liftedStockLead = !hit.override && isStockLeadOpusLift({
    found, route: hit.route, profile: p, ladderNow, profiles, override, prefer, tier, armModel, explicitModel: undefined,
  });
  return {
    profileName: p.name,
    profile: p,
    route: hit.route,
    ...(liftedStockLead ? { liftedStockLead: true } : {}),
    spawnCfg: {
      provider: p.provider,
      model: p.model,
      modeId: p.modeId,
      thinkingOptionId: p.thinkingOptionId,
      ...(p.featureValues ? { featureValues: { ...p.featureValues } } : {}),
      notes: p.notes ?? "",
      systemPrompt: "",
    },
  };
}
