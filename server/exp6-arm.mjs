// Normal implementer arm pick (PLAN_PER_ROLES_LADDER_1125 R0; grew out of the EXP6 pick, idea-440). The server alternates
// (weighted 2:1 Gemini:Sonnet, ARM_WEIGHTS, @per G1) stakes=normal implementer spawns per lane between the Claude Sonnet arm (`Implement - Sonnet`, wf=sonnet) and the Gemini
// Neon arm (`Implement - Gemini (trial)`, wf=neon), so the alternation survives lead handoffs and feeds EXP10/EXP11.
// X2 (11-27): a third arm, Gemini Carbon (wf=carbon, role spawns only), took half of Neon's share (1:1:1) for EXP13.
// E1 (@per EXP13 verdict change, 12-01): Carbon takes all of the Gemini share: sonnet 1, neon 0, carbon 2 (weight 0 = never
// picked by alternation; an explicit wf/ab request still runs Neon).
// DSP (`Work Order - DSP`) is never an arm: it runs only when asked for by name or reached by provider failover.
// Every pick is visible: decideArm returns { arm, reason, swapped, profile } and spawn_worker prints/stamps it (no silent swap).
// R1 (roles only): the role name `Implement` joins the same alternation. A role spawn is never swapped onto an old
// profile name: it keeps profile=Implement and the picked arm only sets the provider the role route tries first
// (`provider` below; spawn_worker + the spawn hook pass it as roleSpawnProfile `prefer`, read back from `vs.arm`).
// Pure functions; the caller injects the agent list and the cap probe. Everything fails open: any error keeps the requested
// profile. R3 replaces the arm set with the EXP10 per-kind table (IMPLEMENTER_ARMS is the seam; R8 adds tier arms).
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { GEMINI_CARBON_MODEL } from "./model-ids.mjs";
import { AGY_CLAUDE_FAMILY, ANTIGRAVITY_PROVIDER, PROVIDERS } from "./provider-registry.mjs";
import { isInterruptibleWork, normalizeProviderFamily } from "./provider-failover.mjs";

// EXP6 (Sonnet vs DSP, 11-19..11-23) is closed; these stay for the history readers (verdict probe, EXP6.md re-reads).
export const EXP6_SINCE = "2026-11-19T00:00:00Z";
export const EXP6_DEFAULT_END = "2026-11-27T00:00:00Z";

/**
 * Arm table: wf key -> the old profile that runs it for an old-name spawn, and the provider family a role-name spawn
 * (`Implement`) is routed onto (its model then comes from the tier ladder rung, never named here).
 */
export const ARMS = {
  sonnet: { profile: "Implement - Sonnet", wf: "sonnet", provider: PROVIDERS.claude.id },
  neon: { profile: "Implement - Gemini (trial)", wf: "neon", provider: ANTIGRAVITY_PROVIDER.id },
  // R8 (PLAN_PER_ROLES_LADDER_1125 Amend 11-25): opt-in cheap-tier arm on Gemini; model comes from the ladder, never named here.
  flash: { profile: null, wf: "flash", provider: ANTIGRAVITY_PROVIDER.id, tier: "cheap", optIn: true },
  // X2 (@per PLAN_PER_CRUNCH_1127, idea-1118): Gemini Carbon as a third Implement arm, a quality trial next to Neon (EXP13),
  // not a quota shift. Same provider as Neon, so the arm names its own model (`model`, applied by spawn-route
  // roleSpawnProfile `armModel` only while the route stays on antigravity-cli at stakes=normal). No old profile runs Carbon:
  // an old-name spawn (`Implement - Sonnet`, `Worker`) folds this arm into `legacyAs` (weight + picks), see decideArm.
  carbon: { profile: null, wf: "carbon", provider: ANTIGRAVITY_PROVIDER.id, model: GEMINI_CARBON_MODEL, legacyAs: "neon" },
};
/** The live arm set for stakes=normal implementer spawns (order = tie-break order). [] turns the alternation off. */
export const IMPLEMENTER_ARMS = ["sonnet", "neon", "carbon"];
/**
 * Alternation weights: picks go to the uncapped arm with the lowest picks/weight. @per G1 set Claude:Gemini to 1:2
 * (sonnet 1, neon 2). X2 split the Gemini share 1:1 between Neon and Carbon for EXP13; @per EXP13 verdict change (E1,
 * 12-01) gives Carbon all of it: sonnet 1, neon 0, carbon 2, so Gemini still gets 2 of 3 picks. Weight 0 = the arm is never
 * picked by alternation (an explicit labels.wf / labels.ab request is not alternation and still runs it). An old-name spawn
 * folds carbon into neon (sonnet 1, neon 0+2 = 2): exactly the G1 split.
 */
export const ARM_WEIGHTS = { sonnet: 1, neon: 0, carbon: 2 };
// 0 is a real weight (never picked by alternation); missing / negative / non-finite / non-number count as 1.
const weightOf = (weights, wf) => {
  const w = weights?.[wf];
  return typeof w === "number" && Number.isFinite(w) && w >= 0 ? w : 1;
};
/** Label stamped on every picked spawn: the arm it was picked for (countArms counts these, so both arms start at 0). */
export const ARM_LABEL = "vs.arm";
/** Label carrying the pick reason (alternation | capped:<family> | pin | wf | override | fail-open). */
export const ARM_REASON_LABEL = "vs.arm-reason";
/** Label carrying the model the spawn resolved to (the spawn hook re-syncs it after failover / the stakes ladder). */
export const MODEL_LABEL = "vs.model";

// Spawn names that join the alternation: the two arm profiles and the `Worker` alias (resolves to Implement - Sonnet).
const ARM_SOURCES = {
  "implement - sonnet": "sonnet",
  worker: "sonnet",
  "implement - gemini (trial)": "neon",
};
// R1: the ROLE name `Implement` (role key "implement", any case/spacing) joins too; its requested arm is the ladder
// default (claude mid rung = Sonnet). Matched by the spawn name only, never by LEGACY_PROFILE_ROLES: old planning/spec
// names (Planner - Sonnet, Spec - Opus: planner role since R1; Senior Reasoning - DSP: implement role; D1b) and the
// Planner role stay out.
const ROLE_ARM_SOURCES = { implement: "sonnet" };
const roleArmKey = (name) => String(name ?? "").trim().toLowerCase().replace(/[\s_]+/g, "-");
// Provider families whose cap blocks picking that arm. Keys as readCappedProviders normalizes them (claude,
// antigravity-cli) plus the raw spellings a hand-written cap map may use. The `wf` arms of other spawns are unaffected.
const AGY_CAP_FAMILIES = [ANTIGRAVITY_PROVIDER.id, ...ANTIGRAVITY_PROVIDER.routeNames];
export const ARM_CAP_FAMILIES = {
  sonnet: [PROVIDERS.claude.id, ...PROVIDERS.claude.implementArmCapAliases],
  neon: AGY_CAP_FAMILIES,
  carbon: AGY_CAP_FAMILIES,
  flash: AGY_CAP_FAMILIES,
  dsp: [PROVIDERS.opencode.id, ...PROVIDERS.opencode.capAliases],
};
// Arms on the Gemini family: a `gemini-*` cap key (a model-spelled cap) caps all of them. Neon and Carbon share one family and
// one quota, so a capped / past-soft-line antigravity-cli caps both at once (X2).
const GEMINI_ARMS = new Set(["neon", "carbon", "flash"]);

/**
 * Live `vs cap` map (capped-providers.json, expired caps dropped) for the spawn caller's VibeSquad home. Lazy import:
 * the MCP server loads this module at startup. A missing file = no caps. A file that exists but cannot be read or
 * parsed THROWS (readCappedProviders would read it as "no caps"): decideArm then treats the arm as capped and keeps the
 * requested profile, so a corrupt cap file never swaps a spawn onto a dead provider (idea-703). Other callers of
 * provider-failover.mjs keep their behaviour.
 * G2 r1 (@per, idea-1012): families >=95% on live quota (runner/limits.jsonl, limits-read liveQuotaUsage, the same source
 * and isProviderOverQuota test the spawn hook fails over on) are added as caps, so the arm the hook would hop off is never
 * picked: the pick goes to the other arm with reason capped:<family>, and vs.arm / wf name the provider that actually runs.
 * A `vs cap` entry for the family wins (kept as is). The quota read never throws (unreadable = no quota caps).
 */
export async function readArmCaps({ env = process.env, stakes, kind, role, softThreshold, softThresholds } = {}) {
  const { isProviderOverQuota, normalizeProviderFamily, readCappedProviders, resolveCappedProvidersPath } = await import("./provider-failover.mjs");
  const { liveQuotaUsage } = await import("./limits-read.mjs");
  const cappedProvidersPath = env?.VIBESQUAD_CAPPED_PROVIDERS_PATH || (env?.VIBESQUAD_HOME ? join(env.VIBESQUAD_HOME, "capped-providers.json") : undefined);
  const path = resolveCappedProvidersPath(cappedProvidersPath ? { cappedProvidersPath } : {});
  if (existsSync(path)) {
    const doc = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, "")); // unreadable/torn -> throws
    const map = doc && typeof doc === "object" && !Array.isArray(doc) ? (doc.capped ?? doc) : null;
    if (!map || typeof map !== "object" || Array.isArray(map)) throw new Error(`capped-providers.json: unexpected shape at ${path}`);
  }
  const caps = { ...readCappedProviders({ useDiskCaps: true, cappedProvidersPath: path }) };
  const quota = liveQuotaUsage({ home: env?.VIBESQUAD_HOME || undefined });
  for (const entry of quota) {
    const fam = normalizeProviderFamily(entry?.id);
    if (!fam || caps[fam]) continue;
    const q = isProviderOverQuota(fam, quota, undefined, { ignoreDiskCaps: true, env, stakes, kind, role, softThreshold, softThresholds });
    if (q.overQuota) caps[fam] = q.disabled ? { reason: q.reason, disabled: true } : { reason: q.reason, quota: true };
    else if (q.softOverQuota) caps[fam] = { reason: q.softReason, quota: true, soft: true };
  }
  return caps;
}

/** The capped family key of `wf`'s provider in the capped map/array, or "" (not capped). */
export function armCapKey(wf, capped, { role = false } = {}) {
  const fams = ARM_CAP_FAMILIES[wf] ?? [];
  const keys = Array.isArray(capped) ? capped : Object.keys(capped ?? {});
  for (const k of keys) {
    const fam = String(k ?? "").trim().toLowerCase().split("/")[0];
    if (fams.includes(fam) || (GEMINI_ARMS.has(wf) && ANTIGRAVITY_PROVIDER.routePrefixes.some((prefix) => fam.startsWith(prefix)))) {
      // R10 fu2/fu3: a role-spawn (`Implement`) sonnet arm lands on agy-claude first and falls back to direct claude, so it
      // is capped only when BOTH are. Legacy `Implement - Sonnet` does not walk agy-claude, so direct claude alone caps it.
      if (role && wf === "sonnet" && !keys.some((x) => String(x ?? "").trim().toLowerCase().split("/")[0] === AGY_CLAUDE_FAMILY)) continue;
      return fam;
    }
  }
  return "";
}

/** True when any family of `wf` is in the capped map/array. */
export function armCapped(wf, capped, opts) {
  return armCapKey(wf, capped, opts) !== "";
}

/**
 * The arm a spawn name joins, or null (any other profile is never touched). A role-name hit (`Implement`) comes back
 * with `role: true`: the caller keeps the role name and routes it with `prefer: arm.provider` instead of swapping.
 */
export function armOfProfile(name) {
  const wf = ARM_SOURCES[String(name ?? "").trim().toLowerCase()];
  if (wf) return ARMS[wf];
  const rwf = ROLE_ARM_SOURCES[roleArmKey(name)];
  return rwf ? { ...ARMS[rwf], role: true } : null;
}

/** Provider family a `vs.arm` label value routes a role-name spawn onto ("" = no arm / unknown). */
export function armProvider(wf) {
  return ARMS[String(wf ?? "").trim().toLowerCase()]?.provider ?? "";
}

/** Ladder tier a `vs.arm` label value routes a role-name spawn onto ("" = role default tier). */
export function armTier(wf) {
  return ARMS[String(wf ?? "").trim().toLowerCase()]?.tier ?? "";
}

/** Model a `vs.arm` label value pins on its provider ("" = the ladder rung names it). X2: carbon -> gemini-4-carbon. */
export function armModel(wf) {
  return ARMS[String(wf ?? "").trim().toLowerCase()]?.model ?? "";
}

/**
 * Route options a `vs.arm` label gives a role-name spawn: only arm-eligible roles (`Implement`, via ROLE_ARM_SOURCES)
 * take the arm's provider/tier/model; Review, Pre-check, Planner... never do, even when they inherit a vs.arm label.
 * `armModel` applies only at stakes=normal on the arm's own provider (spawn-route roleSpawnProfile), so an inherited
 * vs.arm=carbon on a tierA or mechanical respawn keeps the ladder rung.
 */
export function armRouteFor(roleName, wf) {
  if (!ROLE_ARM_SOURCES[roleArmKey(roleName)]) return { prefer: "", tier: "" };
  const model = armModel(wf);
  return { prefer: armProvider(wf), tier: armTier(wf), ...(model ? { armModel: model } : {}) };
}

/** EXP6 history: open until a verdict is logged or the end date passes. `endIso` is VS_EXP6_END (or the default). */
export function experimentOpen({ now = Date.now(), endIso, verdict = false } = {}) {
  if (verdict) return false;
  const end = Date.parse(endIso || EXP6_DEFAULT_END);
  return Number.isFinite(end) ? now < end : now < Date.parse(EXP6_DEFAULT_END);
}

/** Does a lane-log entry list contain a `@per EXP6 verdict` decision? */
export function hasVerdictEntry(entries) {
  return (entries ?? []).some((e) => e?.type === "decision" && /exp6\s+verdict/i.test(String(e.text ?? "")));
}

/** The EXP6 owner Squad: the verdict is logged in its perfection lane, whichever Squad the spawning caller is in. */
export const EXP6_TEAM = "vibesquad";
const verdictCache = new Map(); // path -> { mtimeMs, size, verdict }

/** Read the perfection lane log from disk, cached by mtime+size. Throws on unreadable input; callers fail open. */
export function readPerfectionVerdict({ team = EXP6_TEAM, home } = {}) {
  const base = home || process.env.VIBESQUAD_HOME || join(homedir(), ".vibesquad");
  const path = join(base, "logs", `${team}--perfection.jsonl`);
  if (!existsSync(path)) return false;
  const st = statSync(path);
  const hit = verdictCache.get(path);
  if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.verdict;
  const entries = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!/verdict/i.test(line)) continue;
    try { entries.push(JSON.parse(line)); } catch { /* skip torn line */ }
  }
  const verdict = hasVerdictEntry(entries);
  verdictCache.set(path, { mtimeMs: st.mtimeMs, size: st.size, verdict });
  return verdict;
}

const norm = (s) => String(s ?? "").trim().toLowerCase();

/**
 * Per-arm counts of normal-stakes worker spawns in `lane` that carry the `vs.arm` pick label. Only picked spawns count:
 * EXP6-era spawns (wf=sonnet/dsp, no `vs.arm`) are history, and counting them would hand Neon every pick until it caught
 * up instead of alternating. A respawned worker counts once (its replacement inherits `vs.arm`); digests never count.
 */
export function countArms(agents, { lane, team = "", arms = IMPLEMENTER_ARMS } = {}) {
  const counts = Object.fromEntries(arms.map((wf) => [wf, 0]));
  for (const a of agents ?? []) {
    const l = a?.labels ?? {};
    if (!norm(lane) || norm(l.lane) !== norm(lane)) continue;
    if (norm(team) && norm(l.team) !== norm(team)) continue;
    if (l.respawnedAs || l.digestFor) continue;
    if (norm(l.role) && norm(l.role) !== "worker") continue;
    if ((norm(l.stakes) || "normal") !== "normal") continue;
    const wf = norm(l[ARM_LABEL]);
    if (wf in counts) counts[wf]++;
  }
  return counts;
}

/**
 * The uncapped arm with the lowest picks/weight; a tie keeps the requested arm, else the first in `arms` order. A weight-0
 * arm is skipped (never a 0/0 or n/0 ratio); when every weight-0 skip leaves only capped arms the result is null as for
 * any all-capped set. If no arm in `arms` has a weight above 0 the set is read as unweighted (all 1), never as empty.
 */
export function pickArm(requested, counts, { arms = IMPLEMENTER_ARMS, capped = new Set(), weights = ARM_WEIGHTS } = {}) {
  const unweighted = !arms.some((wf) => weightOf(weights, wf) > 0);
  let best = null;
  for (const wf of arms) {
    if (capped.has(wf)) continue;
    const w = unweighted ? 1 : weightOf(weights, wf);
    if (w <= 0) continue;
    const n = (counts?.[wf] ?? 0) / w;
    if (!best || n < best.n || (n === best.n && wf === requested.wf)) best = { wf, n };
  }
  return best ? ARMS[best.wf] : null;
}

function splitHardCaps(caps) {
  if (!caps || Array.isArray(caps)) return caps ?? {};
  const hard = {};
  for (const [k, v] of Object.entries(caps)) {
    if (v && typeof v === "object" && v.soft === true) continue;
    hard[k] = v;
  }
  return hard;
}

function softReasonForArm(wf, caps, { role = false } = {}) {
  if (!caps || Array.isArray(caps)) return "";
  const fams = ARM_CAP_FAMILIES[wf] ?? [];
  const check = (k, fam) => {
    const v = caps[k];
    if (!(v && typeof v === "object" && v.soft === true && typeof v.reason === "string" && v.reason.trim())) return "";
    const r = v.reason.trim();
    return fam && !r.startsWith(`${fam} `) && !/^[a-z0-9-]+\s+pool\s+/i.test(r) ? `${fam} ${r}` : r;
  };
  if (role && wf === "sonnet") {
    for (const k of Object.keys(caps)) {
      if (String(k ?? "").trim().toLowerCase().split("/")[0] === AGY_CLAUDE_FAMILY) {
        const r = check(k, AGY_CLAUDE_FAMILY);
        if (r) return r;
      }
    }
  }
  for (const k of Object.keys(caps)) {
    const fam = String(k ?? "").trim().toLowerCase().split("/")[0];
    if (fams.includes(fam) || (GEMINI_ARMS.has(wf) && ANTIGRAVITY_PROVIDER.routePrefixes.some((prefix) => fam.startsWith(prefix)))) {
      const normFam = normalizeProviderFamily(k);
      const r = check(k, normFam);
      if (r) return r;
    }
  }
  return "";
}

/**
 * Decide the arm for a spawn. Returns null when this is not a stakes=normal implementer arm request (lead, no lane,
 * tierA-* / mechanical, any other profile, alternation off). Else { mode: "arm", arm, requestedArm, swapped, reason,
 * counts, profile, role?, provider? }: reason "pin" / "wf" (caller opted out: requested profile kept), "alternation" (fewest picks),
 * "capped:<family>" (a capped arm was skipped; both capped -> requested kept), "fail-open" (agent list or cap probe threw:
 * requested kept). `capProbe` -> capped map/array (readArmCaps). Never throws.
 */
export async function decideArm({ profile, stakes, asLead, labels = {}, lane, team, listAgents, capProbe, arms, weights = ARM_WEIGHTS }) {
  if (asLead || !norm(lane)) return null;
  if ((norm(stakes) || "normal") !== "normal") return null;
  const requested = armOfProfile(profile);
  if (!requested) return null;
  const roleSpawn = requested.role === true;
  const interruptible = isInterruptibleWork({ stakes, kind: labels?.kind, role: profile });
  const keep = (reason, extra = {}) => ({ mode: "arm", arm: requested.wf, requestedArm: requested.wf, swapped: false, reason, counts: null, profile: String(profile), ...(roleSpawn ? { role: true } : {}), ...extra });
  const abVal = norm(labels.ab);
  const wfVal = norm(labels.wf);
  // R2: a plain Implement spawn follows the registry. Keep explicit experiments and legacy aliases.
  if (roleSpawn && !abVal && !wfVal && arms === undefined) return null;
  arms ??= IMPLEMENTER_ARMS;
  // R8: opt-in arms (e.g. flash) never join IMPLEMENTER_ARMS; requested via labels.ab or labels.wf, still cap-checked.
  const optInKey = abVal === "pin" ? "" : (ARMS[abVal]?.optIn ? abVal : (ARMS[wfVal]?.optIn ? wfVal : ""));
  if (optInKey) {
    const optInArm = ARMS[optInKey];
    if (!roleSpawn && !optInArm.profile) return keep("fail-open");
    let hardKey = "";
    let allKey = "";
    let rawCaps = {};
    try {
      rawCaps = capProbe ? await capProbe() : {};
      const hardCaps = splitHardCaps(rawCaps);
      hardKey = armCapKey(optInKey, hardCaps, { role: roleSpawn });
      allKey = interruptible ? hardKey : armCapKey(optInKey, rawCaps, { role: roleSpawn });
    } catch {
      return keep("fail-open"); // unreadable caps: never swap onto a possibly dead provider (idea-703)
    }
    if (hardKey) return keep(`capped:${hardKey}`, { capped: true });
    if (allKey && !armCapKey(requested.wf, rawCaps, { role: roleSpawn })) {
      const skippedFam = normalizeProviderFamily(allKey) || optInArm.provider;
      const sr = softReasonForArm(optInKey, rawCaps, { role: roleSpawn }) || `${skippedFam} soft quota: interruptible only`;
      // C fu1 L3: a soft-line skip is not a cap: report soft (spawn_worker result.ab.soft), never capped.
      return keep(`${sr} -> ${requested.provider}`, { soft: true, softFailover: true });
    }
    const swapped = optInArm.wf !== requested.wf;
    const profileOut = swapped && !roleSpawn ? optInArm.profile : String(profile);
    return {
      mode: "arm", arm: optInArm.wf, requestedArm: requested.wf, swapped, reason: "opt-in", counts: null, profile: profileOut,
      ...(roleSpawn ? { role: true, provider: optInArm.provider, ...(optInArm.tier ? { tier: optInArm.tier } : {}) } : {}),
    };
  }
  const fullSet = (Array.isArray(arms) ? arms : []).filter((wf) => ARMS[wf]);
  // X2: an old-name spawn can only swap onto an arm with an old profile; a profile-less arm (carbon) folds into its
  // `legacyAs` arm (weight and picks), so the old-name family split stays what it was before that arm existed.
  const folded = roleSpawn ? [] : fullSet.filter((wf) => !ARMS[wf].profile && fullSet.includes(ARMS[wf].legacyAs));
  const set = fullSet.filter((wf) => roleSpawn || ARMS[wf].profile);
  if (folded.length) {
    weights = { ...weights };
    for (const wf of folded) weights[ARMS[wf].legacyAs] = weightOf(weights, ARMS[wf].legacyAs) + weightOf(weights, wf);
  }
  if (set.length < 2 || !set.includes(requested.wf)) return null;
  if (abVal === "pin") return keep("pin");
  if (wfVal) return keep("wf");
  let rawCaps;
  let hardCapped;
  let allCapped;
  try {
    rawCaps = capProbe ? await capProbe() : {};
    const hardCaps = splitHardCaps(rawCaps);
    hardCapped = new Map(set.map((wf) => [wf, armCapKey(wf, hardCaps, { role: roleSpawn })]).filter(([, k]) => k));
    allCapped = interruptible
      ? hardCapped
      : new Map(set.map((wf) => [wf, armCapKey(wf, rawCaps, { role: roleSpawn })]).filter(([, k]) => k));
  } catch {
    return keep("fail-open"); // unreadable caps: never swap onto a possibly dead provider (idea-703)
  }
  let counts;
  try {
    counts = countArms(await listAgents(), { lane, team, arms: [...set, ...folded] });
    for (const wf of folded) {
      counts[ARMS[wf].legacyAs] += counts[wf];
      delete counts[wf];
    }
  } catch {
    return keep("fail-open");
  }
  const free = pickArm(requested, counts, { arms: set, weights });
  // Pass 1: prefer an arm under both hard and soft lines.
  let arm = pickArm(requested, counts, { arms: set, capped: new Set(allCapped.keys()), weights });
  let usedHardFallback = false;
  if (!arm) {
    // Pass 2: every arm is past soft (or hard). Fall back to hard caps only so we don't strand the spawn.
    arm = pickArm(requested, counts, { arms: set, capped: new Set(hardCapped.keys()), weights });
    usedHardFallback = true;
    if (!arm) return keep(`capped:${[...new Set(hardCapped.values())].join("+")}`, { counts, capped: true }); // every arm hard-capped
  }
  // The reason names a cap/soft line only when it changed the outcome (the uncapped pick was skipped).
  let reason = "alternation";
  let softFailover = false;
  if (free.wf !== arm.wf) {
    if (usedHardFallback || hardCapped.has(free.wf)) {
      reason = `capped:${hardCapped.get(free.wf)}`;
    } else {
      const rawKey = allCapped.get(free.wf);
      const skippedFam = rawKey ? normalizeProviderFamily(rawKey) : (ARMS[free.wf]?.provider ?? "");
      const sr = softReasonForArm(free.wf, rawCaps, { role: roleSpawn }) || (skippedFam ? `${skippedFam} soft quota: interruptible only` : "soft quota: interruptible only");
      reason = `${sr} -> ${arm.provider}`;
      softFailover = true;
    }
  }
  const swapped = arm.wf !== requested.wf;
  // A role spawn keeps its role name: the arm only picks the provider (`provider`), the ladder picks the model.
  const profileOut = swapped && !roleSpawn ? arm.profile : String(profile);
  return {
    mode: "arm", arm: arm.wf, requestedArm: requested.wf, swapped, reason, counts, profile: profileOut,
    ...(roleSpawn ? { role: true, provider: arm.provider, ...(arm.model ? { armModel: arm.model } : {}) } : {}),
    ...(reason !== "alternation" && !softFailover ? { capped: true } : {}),
    ...(softFailover ? { soft: true, softFailover: true } : {}),
  };
}
