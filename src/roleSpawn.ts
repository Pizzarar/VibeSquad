// R1 fix UI r2 (PLAN_PER_ROLES_LADDER_1125): what a role row in New Agent / Add Buddy sends. Pure (no React, no store) so
// test/r1-fix-ui-r2-spawn.test.mjs can run the request through the spawn hook in-process.
//   - the ROLE key is the profile (never an old model-named profile): the hook routes it by stakes x tier ladder;
//   - no model unless the spawner picked an override; stakes go in labels.stakes (as spawn_worker does);
//   - an override sends provider (+ model) AND the `vs.route-override` label (same shape spawn_worker stamps).

import { LEGACY_SPAWN_REASONS, PROVIDER_DISPLAY_NAME, SPAWN_REASON, formatSoftReason, routeSoftReason, routeWhy } from "../server/spawn-reason.mjs";
import { COORDINATOR_PROFILES, inheritedCoordinatorProfile, registryLabel } from "../server/coordinator-profiles.mjs";
// @ts-expect-error The shared JS module has no declarations.
import { modelRows, familyOfProviderModel, HOSTED_POOLS, ROUTE_POOLS, SPATIAL_ROLE_MODELS, resolveRegisteredModel, reviewModelRequiresTierA, sharedPoolAllows, TIER_PROVIDER_CHAINS } from "../server/provider-registry.mjs";
// @ts-expect-error The shared JS module has no declarations.
import { isRegistryOrder, rankRoleWalk, rankSpill, roleRungs } from "../server/headroom-spill.mjs";
// @ts-expect-error The shared JS module has no declarations.
import { REVIEWABLE_ROLES } from "../server/review-rule.mjs";
import { INTERRUPTIBLE_KINDS, isInterruptibleWork } from "../server/interruptible-work.mjs";

/** Same shape as routeOverrideLabel in server/route-override.mjs (no .d.ts for it; test/r1-fix-ui-r2-spawn.test.mjs pins parity). */
const routeOverrideLabel = ({ provider, model }: { provider?: string; model?: string }) =>
  [provider && !/\s/.test(provider) ? `provider=${provider}` : "", model && !/\s/.test(model) ? `model=${model}` : ""].filter(Boolean).join(" ");

/** R2: the reason a drawer role chip shows: the hook's vs.route why=; "override" once the live model no longer matches
 *  vs.model (a switch since spawn); "" while a switch is staged (the chip already shows the staged model). */
export function drawerSpawnWhy(labels: Record<string, string>, liveModel: string | null | undefined, staged: boolean): string {
  if (staged) return "";
  const spawned = labels["vs.model"];
  if (spawned && liveModel && liveModel !== spawned) return "override";
  if (armSoftReason(labels)) return SPAWN_REASON.SOFT;
  return routeWhy(labels["vs.route"]);
}

/** C fu1 L3: the soft-line text the hook put on `vs.route` (` soft="..."`), "" when the route skipped no soft family. */
export function drawerSoftReason(labels: Record<string, string>): string {
  return routeSoftReason(labels["vs.route"]) || armSoftReason(labels);
}

/** C fu2 L1: an exp6 Sonnet/Neon pick that skipped an arm for its soft line left the soft text on `vs.arm-reason` (the hook
 *  then sees an ordinary pick); a hard cap skip says `capped:...` there, so it never matches. */
export function armSoftReason(labels: Record<string, string>): string {
  const r = labels["vs.arm-reason"] ?? "";
  return /(?:pool \d+(?:\.\d+)?% >= soft|soft quota: interruptible only)/.test(r) ? r : "";
}

/** Shared formatter for the skipped pool in the soft-quota reason. */
export { formatSoftReason };

/** One word per reason in the UI: the server's SPAWN_REASONS words (server/spawn-reason.mjs); an old label value still on a
 *  live agent reads as today's word (LEGACY_SPAWN_REASONS). */
export const spawnReasonLabel = (reason: string) => (Object.hasOwn(LEGACY_SPAWN_REASONS, reason) ? LEGACY_SPAWN_REASONS[reason] : reason);

/** Plain-words gloss per reason (tooltip). test/r2-ui-badge.test.mjs pins that every SPAWN_REASONS member has one. */
export const SPAWN_REASON_GLOSS: Record<string, string> = {
  [SPAWN_REASON.LADDER]: "Ladder: picked by this role and its stakes.",
  [SPAWN_REASON.ARM]: "Arm: a routing trial picked this model.",
  [SPAWN_REASON.OVERRIDE]: "Override: you or the caller picked the provider or model.",
  [SPAWN_REASON.FAILOVER]: "Failover: the preferred provider was capped, so a fallback ran instead.",
  [SPAWN_REASON.SOFT]: "Soft line: the preferred provider passed the quota line, so a fallback ran.",
  [SPAWN_REASON.LEGACY_NAME]: "Legacy name: an old profile name ran its stored profile.",
  [SPAWN_REASON.ALL_CAPPED]: "All capped: every provider was capped, so it started on the first and waits or fails over.",
};

/** Chip tooltip: plain words only (never the raw route text). */
export function spawnChipTitle(opts: { role?: string; model?: string; reason: string; staged?: boolean; provider?: string; softReason?: string }): string {
  const head = [opts.role, opts.model].filter(Boolean).join(" · ");
  if (opts.staged) return `${head} (staged switch: applies on your next message)`;
  const reason = spawnReasonLabel(opts.reason);
  // C fu2 m1/m2: cause before result, "soft line" at most once per tooltip, never the raw `>=` / `->` route text.
  const softText = reason === SPAWN_REASON.SOFT && opts.softReason ? formatSoftReason(opts.softReason) : "";
  const softInline = softText
    .replace(/, soft line (\d+(?:\.\d+)?%)/i, " (line $1)")
    .replace(/\bpast its soft line\b/i, "past the line");
  const armLabel = reason === SPAWN_REASON.ARM && opts.model
    ? modelRows().find((row: { id: string }) => row.id === opts.model)?.label
    : undefined;
  const gloss = armLabel
    ? `Arm: a routing trial picked ${armLabel}.`
    : softInline
    ? `Soft line: ${softInline}, so a fallback ran.`
    : reason
      ? (SPAWN_REASON_GLOSS[reason] ?? "")
      : "";
  const on = (reason === SPAWN_REASON.FAILOVER || reason === SPAWN_REASON.SOFT) && opts.provider ? ` Runs on ${opts.provider}.` : "";
  return [head, gloss + on].filter(Boolean).join(". ").replace(/\.\./g, ".").trim();
}

/** Provider id -> the name the role editor shows. */
export const PROVIDER_NAME: Record<string, string> = PROVIDER_DISPLAY_NAME;
export const providerName = (id: string) => PROVIDER_NAME[id] ?? registryLabel(id) ?? id;

const isCoordinatorRole = (role: string): role is "lead" | "brainstorm" => role === "lead" || role === "brainstorm";

/** C fu1 L1: the server's own isInterruptibleWork (server/interruptible-work.mjs, pure), no longer a hand copy: one
 *  definition, so legacy names (Check - Haiku, Scout - Flash, Audit - DSF) count the same on the badge and the route. */
export { INTERRUPTIBLE_KINDS };
export const isInterruptibleRole = isInterruptibleWork;

export const STAKES_CHOICES = ["normal", "tierA-security", "tierA-invariant", "mechanical"] as const;
export type Stakes = (typeof STAKES_CHOICES)[number];

type RoleLike = { key?: string; name: string; tier: string; providers: string[]; providersExplicit?: boolean };
type LadderLike = Record<string, Partial<Record<string, { model?: string; effort?: string }>>>;
export type Override = { provider: string; model?: string };

/** Tier a role runs at for these stakes (server/stakes-ladder.mjs: tierA-* -> top, mechanical -> cheap, else the role's own). */
// Parity with server stakesTier pinned by test/walk-mapping-parity.test.mjs.
export function tierFor(role: RoleLike, stakes: string): string {
  if (stakes === "tierA-security" || stakes === "tierA-invariant") return "top";
  if (stakes === "mechanical") return "cheap";
  return role.tier === "top" && isReviewRoleKey(role) ? "mid" : role.tier;
}

/** Share the registry's tier ordering with the server. */
export const TIER_PROVIDER_ORDER: Readonly<Record<string, readonly string[]>> = TIER_PROVIDER_CHAINS;

const usesCustomOrder = (key: string, role: RoleLike) =>
  role.providersExplicit ?? !isRegistryOrder(key, role.providers);

/** The role's providers in the order the hook walks them for these stakes (server/role-route.mjs resolveRoute). */
export function walkOrder(role: RoleLike, stakes: string, roleKey?: string): string[] {
  const key = (roleKey ?? role.key ?? role.name).trim().toLowerCase().replace(/\s+/g, "-");
  if (usesCustomOrder(key, role)) return [...role.providers];
  const forced = stakes === "mechanical" ? "cheap" : stakes === "tierA-security" || stakes === "tierA-invariant" ? "top" : null;
  const chain = forced ? TIER_PROVIDER_ORDER[forced] : undefined;
  if (!chain) return [...role.providers];
  const rank = (p: string) => (chain.includes(p) ? chain.indexOf(p) : chain.length);
  return [...role.providers].sort((a, b) => rank(a) - rank(b));
}

/** Worker roles can try a registered indirect pool before its direct route. */
export function effectiveWalkOrder(role: RoleLike, ladder: LadderLike | undefined, stakes: string, roleKey?: string): string[] {
  const tier = tierFor(role, stakes);
  const key = (roleKey ?? role.key ?? role.name).trim().toLowerCase().replace(/\s+/g, "-");
  const order = walkOrder(role, stakes, key).filter(pool => !ladder || roleRungs(pool, tier, key, ladder[pool]?.[tier]).length);
  if (!ladder) return order;
  const rank = () => usesCustomOrder(key, role)
    ? order
    : rankRoleWalk(order, key, (pool: string) => roleRungs(pool, tier, key, ladder[pool]?.[tier], { stakes })[0]);
  if (isCoordinatorRole(key)) return rank();
  for (const [pool, { direct }] of HOSTED_POOLS) {
    const index = order.indexOf(direct);
    if (index >= 0 && !order.includes(pool) && roleRungs(pool, tier, key, ladder?.[pool]?.[tier]).length) {
      order.splice(index, 0, pool);
    }
  }
  return rank();
}

/** The provider + model the ladder would pick (the first provider of the stakes' walk order x tier for these stakes). */
export function ladderPick(role: RoleLike, ladder: LadderLike | undefined, rawStakes: string, roleKey?: string): { provider: string; model: string } {
  const stakes = routingStakes(role, rawStakes, roleKey);
  const provider = effectiveWalkOrder(role, ladder, stakes, roleKey)[0] ?? "";
  const tier = tierFor(role, stakes);
  const key = (roleKey ?? role.key ?? role.name).trim().toLowerCase().replace(/\s+/g, "-");
  return { provider, model: roleRungs(provider, tier, key, ladder?.[provider]?.[tier], { stakes })[0]?.model ?? "" };
}

function normalizeSoftCapped(softCapped?: readonly string[] | Record<string, string | boolean>): Map<string, string> {
  const out = new Map<string, string>();
  if (!softCapped) return out;
  if (Array.isArray(softCapped)) {
    for (const p of softCapped) if (p) out.set(p, "");
    return out;
  }
  for (const [k, v] of Object.entries(softCapped)) {
    if (!v) continue;
    out.set(k, typeof v === "string" ? v : "");
  }
  return out;
}

const REVIEW_ROLE_KEYS = new Set(["review", "ux-review"]);
function isReviewRoleKey(role: RoleLike, roleKey?: string): boolean {
  const raw = String(roleKey ?? role.key ?? role.name ?? "")
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, "-");
  return REVIEW_ROLE_KEYS.has(raw);
}

function roleChoices(role: RoleLike, ladder: LadderLike | undefined, stakes: string, key?: string, lane?: string) {
  const roleKey = (key ?? role.key ?? role.name).trim().toLowerCase().replace(/\s+/g, "-");
  const tier = tierFor({ ...role, key: roleKey }, stakes);
  const coordinatorProfiles = stakes !== "tierA-security" && stakes !== "tierA-invariant"
    && tier === "top" && isCoordinatorRole(roleKey)
    ? COORDINATOR_PROFILES.filter(profile => profile.role === roleKey
      && inheritedCoordinatorProfile(roleKey, lane, profile.name) !== profile.name)
    : [];
  const tierOf = (provider: string) => coordinatorProfiles.some(profile => profile.provider === provider) ? "mid" : tier;
  const candidateOf = (provider: string, writers: string[] = []) => {
    const modelTier = tierOf(provider);
    return roleRungs(provider, modelTier, roleKey, ladder?.[provider]?.[modelTier], { writers, stakes })[0];
  };
  return { roleKey, tierOf, candidateOf };
}

function checkOverride(override: Override, ladder: LadderLike | undefined, stakes: string, choices: ReturnType<typeof roleChoices>) {
  const { provider } = override;
  const { roleKey, tierOf, candidateOf } = choices;
  const tier = tierOf(provider);
  const model: string = override.model
    ? resolveRegisteredModel(provider, override.model).model
    : candidateOf(provider)?.model || ladder?.[provider]?.[tier]?.model || "";
  if (REVIEW_ROLE_KEYS.has(roleKey) && (reviewModelRequiresTierA(override.model, stakes) || reviewModelRequiresTierA(model, stakes))) {
    return { model, refusal: "review model requires Tier A stakes" };
  }
  if (!sharedPoolAllows(provider, tier, roleKey, model, ladder)) {
    return { model, refusal: "no eligible model for this role and tier" };
  }
  return { model };
}

type LandingOpts = { reviewableWriters?: QuotaCaps["reviewableWriters"]; margins?: Record<string, number>; capped?: readonly string[]; disabled?: readonly string[]; softCapped?: readonly string[] | Record<string, string | boolean>; unknown?: readonly string[]; kind?: string; override?: Override | null; roleKey?: string; lane?: string };
type Landing = { provider: string; model: string; via: string; allCapped: boolean; refused?: boolean; detail?: string };

/** idea-3109 r13 H2 (server/role-route.mjs `rs`): Lead walks mechanical stakes as normal, never the cheap tier. */
export function routingStakes(role: RoleLike, stakes: string, roleKey?: string): string {
  const key = (roleKey ?? role.key ?? role.name).trim().toLowerCase().replace(/\s+/g, "-");
  return stakes === "mechanical" && key === "lead" ? "normal" : stakes;
}

export function landingPick(role: RoleLike, ladder: LadderLike | undefined, stakes: string, opts: LandingOpts = {}): Landing {
  const pick = landingPickAt(role, ladder, stakes, opts, routingStakes(role, stakes, opts.roleKey));
  // idea-2951 (server/role-route.mjs resolveRoute): an unpinned mechanical Review with no live cheap route
  // walks the role's own tier (top -> mid) once, so a capped cheap reviewer never parks ordinary work.
  if (stakes !== "mechanical" || opts.override || !isReviewRoleKey(role, opts.roleKey) || (pick.provider && !pick.allCapped)) return pick;
  const roleTier = tierFor(role, "normal");
  if (roleTier === "cheap") return pick;
  const up = landingPickAt(role, ladder, stakes, opts, "normal");
  return up.provider && !up.allCapped ? { ...up, via: `review step-up (${roleTier})` } : pick;
}

/** `walkStakes` picks the tier and walk order; `stakes` keeps the interruptible / reviewer-coverage view. */
function landingPickAt(role: RoleLike, ladder: LadderLike | undefined, stakes: string, opts: LandingOpts, walkStakes: string): Landing {
  const disabled = new Set(opts.disabled);
  const ov = opts.override && !disabled.has(opts.override.provider) ? opts.override : null;
  const capped = opts.capped ?? [];
  const choices = roleChoices(role, ladder, walkStakes, opts.roleKey, opts.lane);
  const { candidateOf } = choices;
  const covered = REVIEWABLE_ROLES.has(choices.roleKey)
    ? opts.reviewableWriters?.[stakes] ?? opts.reviewableWriters?.normal
    : undefined;
  const lacksReviewer = (provider: string, model: string) =>
    covered !== undefined && !covered.includes(familyOfProviderModel(provider, model));
  const noReviewer = (provider: string, model: string) =>
    ({ provider, model, via: "refused (no eligible reviewer)", allCapped: false, refused: true });
  const modelOf = (provider: string) => candidateOf(provider)?.model ?? "";
  let overrideModel = "";
  if (ov) {
    const { model, refusal } = checkOverride(ov, ladder, stakes, choices);
    overrideModel = model;
    if (refusal) {
      return { provider: ov.provider, model, via: `refused (${refusal})`, allCapped: false, refused: true };
    }
    if (!capped.includes(ov.provider)) {
      if (lacksReviewer(ov.provider, model)) return noReviewer(ov.provider, model);
      return { provider: ov.provider, model: overrideModel, via: ov.model ? "override" : "override (provider, ladder model)", allCapped: false };
    }
    // Capped review pins stay in their original provider family.
    if (isReviewRoleKey(role, opts.roleKey)) {
      return { provider: ov.provider, model: overrideModel, via: `refused (${providerName(ov.provider)} capped)`, allCapped: false, refused: true };
    }
  }
  const providers = effectiveWalkOrder(role, ladder, walkStakes, opts.roleKey).filter(p => !disabled.has(p));
  if (!providers.length && !ov && disabled.size) {
    return { provider: "", model: "", via: "refused (provider disabled)", allCapped: false, refused: true };
  }
  if (!providers.length && !ov) {
    return { provider: "", model: "", via: "", allCapped: false };
  }
  const interruptible = isInterruptibleRole({ stakes, kind: opts.kind, role: opts.roleKey ?? role.key ?? role.name });
  const softMap = interruptible ? new Map<string, string>() : normalizeSoftCapped(opts.softCapped);

  const unknownSet = interruptible ? new Set<string>() : new Set(opts.unknown ?? []);
  const walk = providers;
  const excluded: string[] = [];
  const customOrder = usesCustomOrder(choices.roleKey, role);
  const useScores = !customOrder && walk.every(pool => candidateOf(pool)?.row);
  const rank = () => {
    const candidates = walk.map(pool => {
      const rung = candidateOf(pool, excluded);
      return {
        pool, ...rung, margin: opts.margins?.[pool],
        quota: { softOverQuota: softMap.has(pool) },
        exclude: (capped.includes(pool) && "capped") || (excluded.length > 0 && !rung && "review-coverage"),
      };
    });
    const { pick, exclusions } = rankSpill(candidates, { role: choices.roleKey, useScores, unknownSet });
    if (!customOrder || !pick) return pick;

    // Match the saved-chain server walk: preserve its order within the winning quota bucket.
    const bucket = (candidate: (typeof candidates)[number]) => {
      const known = Number.isFinite(candidate.margin);
      return `${!!candidate.late && !known}/${candidate.quota.softOverQuota}/${known}/${unknownSet.has(candidate.pool)}`;
    };
    const winningBucket = bucket(pick);
    return candidates.find(candidate => !exclusions[candidate.pool] && bucket(candidate) === winningBucket) ?? pick;
  };
  let candidate = rank();
  const firstCandidate = candidate;
  while (candidate && lacksReviewer(candidate.pool, candidate.model ?? "")) {
    const family = familyOfProviderModel(candidate.pool, candidate.model);
    if (ov || excluded.includes(family)) return noReviewer(candidate.pool, candidate.model ?? "");
    excluded.push(family);
    candidate = rank();
  }
  if (!candidate && firstCandidate) return noReviewer(firstCandidate.pool, firstCandidate.model ?? "");
  const pick: string | undefined = candidate?.pool;
  if (pick) {
    const skipped = ov ? [`${providerName(ov.provider)} capped`] : [];
    const detail: string[] = ov ? [`${providerName(ov.provider)} capped`] : [];
    let soft = false;
    for (const provider of walk) {
      if (provider === pick) break;
      if (provider === ov?.provider) continue;
      if (capped.includes(provider)) { skipped.push(`${providerName(provider)} capped`); detail.push(`${providerName(provider)} capped`); }
      else if (softMap.has(provider)) {
        soft = true;
        const msg = softMap.get(provider);
        detail.push(formatSoftReason(msg || "", { family: provider }));
        skipped.push(msg ? `${providerName(provider)} ${msg}` : `${providerName(provider)} past soft line`);
      } else if (unknownSet.has(provider)) {
        soft = true;
        skipped.push(`${providerName(provider)} no quota row`);
        detail.push(`No quota row for ${providerName(provider)}`);
      }
    }
    // The hook keeps the caller's model only when it belongs to the hop target's family; this badge has no family table, so it shows the ladder model.
    // C fu2 m2: the badge is the short label ("soft" / failover (...)); the soft detail rides the tooltip (`detail`).
    const via = skipped.length ? (soft ? "soft" : `failover (${skipped.join(", ")} → ${providerName(pick)})`) : "ladder";
    // idea-3138 seam: server/spawn-route.mjs roleSpawnProfile pins the spatial roles' first claude rung (Opus 5.6) on an unpinned claude landing.
    const spatial = !ov ? (SPATIAL_ROLE_MODELS as Record<string, string>)[choices.roleKey] : undefined;
    const pinned = spatial && pick === modelRows().find((r: { id: string; pool?: string }) => r.id === spatial)?.pool && candidate?.model !== spatial
      && !(isReviewRoleKey(role, choices.roleKey) && reviewModelRequiresTierA(spatial, stakes)) ? spatial : undefined;
    return { provider: pick, model: pinned ?? candidate.model ?? "", via: excluded.length ? "review-coverage" : via, allCapped: false, ...(soft ? { detail: `${detail.join("; ")}. Runs on ${providerName(pick)}.` } : {}) };
  }

  // Keep the diagnostic provider for the all-capped badge. Admission refuses this route.
  const first = providers[0] ?? "";
  const direct = ROUTE_POOLS[first]?.direct;
  const stay = ov?.provider ?? (direct && providers.includes(direct) ? direct : first);
  const skipped = [...(ov ? [`${providerName(ov.provider)} capped`] : []), ...walk.filter((p) => p !== ov?.provider && capped.includes(p)).map((p) => `${providerName(p)} capped`)];
  return { provider: stay, model: ov ? overrideModel : modelOf(stay), via: `all capped (${skipped.join(", ")})`, allCapped: true, refused: true };
}

/** The caps a New Agent / Add Buddy badge walks: GET /__vibesquad/roles `capped`, `disabled`, `softCapped`, `quotaUnknown` (C fu1 L2). */
export type QuotaCaps = { reviewableWriters?: Record<string, readonly string[]>; margins?: Record<string, number>; capped?: readonly string[]; disabled?: readonly string[]; softCapped?: Record<string, string | boolean>; quotaUnknown?: readonly string[] };

/** C fu1 L2: where a role row lands, fed from the roles GET's capped + soft-capped + no-row families (server/roles-api.mjs
 *  quotaRouteState, the spawn hook's list), so the badge names the provider the server routes to at the soft line too. */
export function roleLandingPick(roleKey: string, role: RoleLike, ladder: LadderLike | undefined, stakes: string, override: Override | null, quota: QuotaCaps = {}, kind?: string, lane?: string) {
  return landingPick(role, ladder, stakes, { reviewableWriters: quota.reviewableWriters, margins: quota.margins, capped: quota.capped ?? [], disabled: quota.disabled, softCapped: quota.softCapped, unknown: quota.quotaUnknown, kind, override, roleKey, lane });
}

/** Admission refuses a spawn while every eligible provider is capped. */
export const allCappedNote = () => "All eligible providers are capped. Try again when quota is available.";

/** Explicit pins can draw from any rung the admission rules allow at the selected stakes. */
export function overrideGroups(role: RoleLike, ladder: LadderLike | undefined, stakes = "normal", roleKey?: string, lane?: string) {
  const choices = roleChoices(role, ladder, stakes, roleKey, lane);
  const allows = (override: Override) => !checkOverride(override, ladder, stakes, choices).refusal;
  const groups = [];
  for (const provider of role.providers) {
    const providerOnly = allows({ provider });
    const models = new Set<string>();
    for (const tier of ["top", "mid", "cheap"]) {
      for (const { model } of roleRungs(provider, tier, choices.roleKey, ladder?.[provider]?.[tier])) {
        if (model && !models.has(model) && allows({ provider, model })) models.add(model);
      }
    }
    if (providerOnly || models.size) groups.push({ provider, providerOnly, models: [...models] });
  }
  return groups;
}

/** Select value <-> override: "" = from ladder, "<provider>" = that provider's ladder model, "<provider>|<model>". */
export const overrideValue = (o: Override | null) => (o ? (o.model ? `${o.provider}|${o.model}` : o.provider) : "");
export function parseOverrideValue(v: string): Override | null {
  if (!v) return null;
  const [provider, model] = v.split("|");
  return model ? { provider: provider!, model } : { provider: provider! };
}

export function selectedOverride(value: string, groups: ReturnType<typeof overrideGroups>): Override | null {
  const override = parseOverrideValue(value);
  if (!override) return null;
  const group = groups.find(({ provider }) => provider === override.provider);
  return (override.model ? group?.models.includes(override.model) : group?.providerOnly) ? override : null;
}

export type RoleSpawn = { provider: string; model?: string; profile: string; labels: Record<string, string> };

/** Labels written for a New Agent / Add Buddy spawn (and preview): merges role-row labels for ladder spawns, or stamps
 *  `vs.profile-derived=model` when a legacy/profile pick supplies a concrete model. */
export function spawnLabelsWithRoute(
  baseLabels: Record<string, string>,
  roleSpawn: Pick<RoleSpawn, "labels"> | null,
  profileModel?: string,
): Record<string, string> {
  return roleSpawn
    ? { ...baseLabels, ...roleSpawn.labels }
    : { ...baseLabels, ...(profileModel ? { "vs.profile-derived": "model" } : {}) };
}

/** Request fields for a role-row spawn. `roleKey` is the role key ("implement", "pre-check", "lead"): lowercase on purpose,
 *  capitalised "Lead"/"Brainstorm" are old-profile aliases in the hook. */
export function buildRoleSpawn(opts: { roleKey: string; role: RoleLike; ladder?: LadderLike; stakes?: string; override?: Override | null }): RoleSpawn {
  const stakes = opts.stakes || "normal";
  const labels: Record<string, string> = { stakes };
  const ov = opts.override ?? null;
  if (ov) {
    const v = routeOverrideLabel({ provider: ov.provider, model: ov.model });
    if (v) labels["vs.route-override"] = v;
  }
  if (!ov && isReviewRoleKey(opts.role, opts.roleKey)) labels["vs.profile-derived"] = "provider";
  const picked = ladderPick(opts.role, opts.ladder, stakes, opts.roleKey);
  const pool = ov?.provider || picked.provider;
  return { provider: ROUTE_POOLS[pool]?.runner ?? pool, ...(ov?.model ? { model: ov.model } : {}), profile: opts.roleKey, labels };
}
