// P5d (docs/PLAN_PROFILES_ROLE_ONLY.md, idea-77): the Settings role editor + tier ladder editor read and write here.
//   GET  /__vibesquad/roles   -> {ok, source, schemaVersion, roles, ladder, ladderDefaults, tiers, efforts, providers, path}
//   PUT  /__vibesquad/roles   -> body {roles: {<key>: roleDef}}   (replaces just those roles; the rest stay)
//                                body {ladder: {<provider>: {<tier>: {model?, effort?}}}}  (a blank rung = back to default)
// Saving roles first runs the P5b migration (backs up to profiles.json.bak-p5) so the v2 `roles` block is the stored
// truth from then on: live spawns read it (server/spawn-route.mjs liveRoles). The v1 `profiles` list stays in the file for
// old names until P5f, but once migrated a legacy write that would change a role is refused (legacyProfilesConflict, 409)
// so the two never diverge; the Settings legacy editor is read-only then.
// Errors: bad input = 400 with a path-free message; a corrupt file = 500 with a fix-it message (never overwritten); any
// other fault (fs, lock) = the caller's serverError (500, logged, generic). Writes run under a file lock (handler).
import { existsSync, readFileSync } from "node:fs";
import { COORDINATOR_PROVIDERS } from "./coordinator-profiles.mjs";
import { MAX_MONTHLY_USD } from "./provider-budget.mjs";
import { ROUTE_POOLS, hostedPoolAllowsRole, providerModeKey } from "./provider-registry.mjs";
import { isRegistryOrder } from "./headroom-spill.mjs";
import { withFileLock } from "./file-lock.mjs";
import { readCappedProviders } from "./provider-failover.mjs";
import { liveQuotaUsage } from "./limits-read.mjs";
import { reviewableWriterFamilies } from "./review-eligibility.mjs";
import { quotaSnapshot, disabledRoutes } from "./spawn-route.mjs";
import { DEFAULT_PACK_PROFILES, LEAD_GEMINI_EFFORT_POLICY, getProfilesPath, loadProfiles, normalizeProfile, profilesFileBody } from "./profiles.mjs";
import { ROLE_EFFORT_POLICY, backupProfilesFile, buildRolesFromProfiles, loadRoles, migrateProfilesData, migrateProfilesFile, normalizeRole, normalizeRoles, roleKeyOf } from "./profiles-v2.mjs";
import { ROLE_TABLE, isHiddenRole } from "./role-route.mjs";
import { DEFAULT_TIER_LADDER, TIERS, cleanRung, loadTierLadder, routeProviderFamily, stakesLadderPath } from "./stakes-ladder.mjs";
import { writeSettingsAtomic } from "./user-settings.mjs";

/** Provider families the tier ladder editor exposes. */
export const ROLE_PROVIDERS = Object.freeze([...new Set(Object.values(ROLE_TABLE).flatMap(role => role.providers))]);
/** Thinking / effort values a role mode or ladder rung may carry (blank = none). */
export const EFFORT_VALUES = Object.freeze(["default", "minimal", "low", "medium", "high", "xhigh", "max"]);

const isObj = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const own = (o, k) => isObj(o) && Object.hasOwn(o, k);
const ROLE_KEY_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
const RESERVED_KEYS = new Set(["__proto__", "constructor", "prototype", "hasownproperty", "tostring", "valueof"]);

function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}
const bad = (message) => httpError(400, message);

function readJson(path) {
  const text = readFileSync(path, "utf8");
  return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
}

/** Editable ladder family for a provider id ("gemini" -> antigravity-cli). */
function ladderFamily(raw) {
  const fam = routeProviderFamily(raw);
  return ROLE_PROVIDERS.includes(fam) ? fam : "";
}

function isRoleProvider(raw, roleKey = "") {
  // Disabled providers stay saveable so a role can retain its configured order when they are re-enabled.
  const family = routeProviderFamily(raw);
  if (ROLE_PROVIDERS.includes(family) || COORDINATOR_PROVIDERS.some(({ id, status }) => id === family && (status === "active" || status === "trial"))) {
    return true;
  }
  return Boolean(roleKey) && hostedPoolAllowsRole(family, roleKey);
}

function checkEffort(value, where) {
  if (value === undefined || value === null) return;
  if (typeof value !== "string") throw bad(`${where}: effort must be text`);
  const v = value.trim();
  if (v && !EFFORT_VALUES.includes(v)) throw bad(`${where}: unknown effort "${v}" (${EFFORT_VALUES.join(", ")}, or blank)`);
}

/** R2: provider families a spawn would skip right now (capped); [] when the cap files are unreadable. */
function cappedFamilies() {
  try {
    return Object.keys(readCappedProviders({ useDiskCaps: true }) ?? {});
  } catch {
    return [];
  }
}

/**
 * C fu1 L2 (@per PLAN_PER_QUOTA_FIT_1126): the caps the New Agent / Add Buddy badge walks, from the same list the spawn
 * hook routes on (agent-duties.ts currentUsageList: disk caps as `exhausted` rows ahead of the live quota rows), so the
 * badge lands where the server does: `capped` (pools unavailable for automatic routing), `softCapped` (family -> soft
 * reason, under hard and past soft; landingPick ignores it for interruptible work) and `quotaUnknown` (no fresh row).
 * `usage` is injectable for tests; default = liveQuotaUsage(). Never throws (unreadable = the disk caps alone).
 */
function quotaRouteState(usage, profilesPath) {
  const disk = cappedFamilies();
  try {
    const live = Array.isArray(usage) ? usage : liveQuotaUsage();
    const list = [...disk.map((id) => ({ id, status: "exhausted", usedPct: 100 })), ...live];
    const opts = { ignoreDiskCaps: true, profilesPath };
    const { caps, softCaps, unknown, quota } = quotaSnapshot(list, [], opts);
    const unavailable = Object.keys(DEFAULT_TIER_LADDER).filter(pool => quota[pool]?.status === "unknown" && quota[pool].overQuota);
    return { disk, usageList: live, capped: [...new Set([...disk, ...caps, ...unavailable])], softCapped: softCaps, quotaUnknown: unknown,
      margins: Object.fromEntries(Object.entries(quota).filter(([, q]) => !q.overQuota && Number.isFinite(q.usedPct))
        .map(([pool, q]) => [pool, q.hard - q.usedPct])) };
  } catch {
    return { disk, usageList: [], capped: disk, softCapped: {}, quotaUnknown: [] };
  }
}

export function getRolesState({ profilesPath, ladderPath, usage } = {}) {
  const loaded = loadRoles(profilesPath);
  const quota = quotaRouteState(usage, profilesPath);
  const disabled = disabledRoutes(profilesPath);
  const ladder = loadTierLadder(ladderPath);
  const roles = Object.fromEntries(Object.entries(loaded.roles).map(([key, role]) =>
    [key, {
      ...role,
      providersExplicit: role.providersExplicit ?? !isRegistryOrder(key, role.providers),
      providers: role.providers.filter(p => !disabled.has(p)),
    }]));
  return {
    ok: true,
    source: loaded.source,
    schemaVersion: loaded.schemaVersion,
    roles,
    hiddenRoles: Object.keys(loaded.roles).filter((k) => isHiddenRole(k, loaded.roles)),
    ladder,
    reviewableWriters: reviewableWriterFamilies({ profilesPath, roles: loaded.roles, ladder, caps: quota.disk, usageList: quota.usageList }),
    ladderDefaults: JSON.parse(JSON.stringify(DEFAULT_TIER_LADDER)),
    tiers: [...TIERS],
    efforts: [...EFFORT_VALUES],
    providers: ROLE_PROVIDERS.filter(p => !disabled.has(p)),
    disabled: [...disabled],
    capped: quota.capped,
    softCapped: quota.softCapped,
    quotaUnknown: quota.quotaUnknown,
    margins: quota.margins ?? {},
    path: getProfilesPath(profilesPath),
  };
}

/**
 * Validate one role from a PUT before normalizing, so a bad field is a 400 and never silently falls back to the shipped
 * value. `fallback` = the shipped/stored role (null for a new one, which must name its name, tier and providers).
 */
function validateRole(label, raw, fallback) {
  if (!isObj(raw)) throw bad(`Role "${label}" must be an object`);
  const roleKey = roleKeyOf(label);
  if (own(raw, "name") ? typeof raw.name !== "string" || !raw.name.trim() : !fallback) throw bad(`Role "${label}" needs a name`);
  if (own(raw, "tier") ? !TIERS.includes(raw.tier) : !fallback) {
    throw bad(`Role "${label}": unknown tier "${raw.tier ?? ""}" (${TIERS.join(", ")})`);
  }
  if (own(raw, "providers") || !fallback) {
    if (!Array.isArray(raw.providers) || !raw.providers.length) throw bad(`Role "${label}" needs at least one provider`);
    for (const p of raw.providers) {
      if (!isRoleProvider(p, roleKey)) {
        const fam = routeProviderFamily(p);
        if (ROUTE_POOLS[fam]?.direct) throw bad(`Role "${label}": provider "${p}" is not supported for role "${roleKey}"`);
        throw bad(`Role "${label}": unknown provider "${p}"`);
      }
    }
  }
  if (own(raw, "modes")) {
    if (!isObj(raw.modes)) throw bad(`Role "${label}": modes must be an object`);
    for (const [prov, mode] of Object.entries(raw.modes)) {
      if (!isRoleProvider(prov, roleKey)) {
        const fam = routeProviderFamily(prov);
        if (ROUTE_POOLS[fam]?.direct) throw bad(`Role "${label}": provider "${prov}" is not supported for role "${roleKey}" in modes`);
        throw bad(`Role "${label}": unknown provider "${prov}" in modes`);
      }
      if (!isObj(mode)) throw bad(`Role "${label}": mode for ${prov} must be an object`);
      checkEffort(mode.effort, `Role "${label}" ${prov}`);
    }
  }
}

/** Replace the named roles in profiles.json (migrating v1 -> v2 first). Returns the clean roles block. Unlocked: callers lock. */
function preserveDisabledRoleFields(raw, stored, disabled) {
  if (!stored || !isObj(raw)) return raw;
  const saved = { ...raw };
  if (Array.isArray(raw.providers)) {
    const providers = [...raw.providers];
    const present = new Set(providers.map(routeProviderFamily));
    stored.providers.forEach((provider, index) => {
      if (disabled.has(provider) && !present.has(provider)) providers.splice(index, 0, provider);
    });
    saved.providers = providers;
  }
  if (isObj(raw.modes)) {
    const preserve = new Set(disabled);
    for (const provider of stored.providers) {
      const runner = ROUTE_POOLS[provider]?.runner;
      if (runner && disabled.has(provider)) preserve.add(runner);
    }
    saved.modes = {
      ...Object.fromEntries(Object.entries(stored.modes ?? {}).filter(([p]) => preserve.has(p))),
      ...raw.modes,
    };
  }
  return saved;
}

/** Preserve the raw roles, modes and unrelated settings. Zero disarms the pool. */
export function saveProviderBudget({ pool, usdMonth }, profilesPath, lock) {
  if (typeof pool !== "string" || !own(ROUTE_POOLS, pool) || !ROUTE_POOLS[pool].budgetRequired)
    throw bad("Expected a metered budget pool");
  if (!Number.isFinite(usdMonth) || usdMonth < 0 || usdMonth > MAX_MONTHLY_USD) throw bad(`Expected a monthly USD budget from 0 to ${MAX_MONTHLY_USD}`);
  const path = getProfilesPath(profilesPath);
  let doc;
  try {
    doc = existsSync(path) ? readJson(path) : {};
  } catch {
    throw httpError(409, "Unreadable profiles.json");
  }
  if (Array.isArray(doc)) doc = { profiles: doc };
  if (!isObj(doc) || (own(doc, "providers") && !isObj(doc.providers))
      || (own(doc.providers, "budgets") && !isObj(doc.providers.budgets)))
    throw httpError(409, "Invalid provider settings in profiles.json");
  const providers = doc.providers ??= {};
  const budgets = providers.budgets ??= {};
  const before = { [pool]: budgets[pool] ?? null };
  budgets[pool] = { ...budgets[pool], usdMonth };
  lock.assertOwned();
  writeSettingsAtomic(path, doc);
  return { before, after: { [pool]: budgets[pool] } };
}

/** Called under the same profiles lock as Settings and provider modes. Merge into the raw
 * document so a chain edit never normalizes unrelated roles or drops unknown fields. */
export function saveProviderChain({ roles, providers }, profilesPath, lock) {
  if (!Array.isArray(roles) || !roles.length) throw bad("Expected at least one role");
  if (!Array.isArray(providers) || !providers.length) throw bad("Expected at least one provider");
  const chain = providers.map(raw => {
    // Exact registry aliases only. routeProviderFamily alone also accepts model prefixes.
    if (typeof raw !== "string") throw bad("Provider IDs must be strings");
    const id = providerModeKey(raw);
    if (!id || (!isRoleProvider(id) && !ROUTE_POOLS[id]?.direct)) throw bad(`Unknown or unsupported role provider "${raw}"`);
    return id;
  });
  if (new Set(chain).size !== chain.length) throw bad("Duplicate provider in chain");

  const path = getProfilesPath(profilesPath);
  const raw = existsSync(path) ? readFileSync(path) : null;
  let original;
  try {
    original = raw ? JSON.parse(raw.toString("utf8").replace(/^\uFEFF/, "")) : { profiles: DEFAULT_PACK_PROFILES };
  } catch {
    throw httpError(409, "Invalid profiles.json. Fix or restore it before editing chains.");
  }
  // Provider switches alone can create a settings file before the first profile save.
  if (isObj(original) && !own(original, "profiles")) original.profiles = [];
  const migration = migrateProfilesData(original);
  const wouldReplaceRoles = migration.changed && own(original, "roles")
    && (!isObj(original.roles) || Object.keys(original.roles).length > 0);
  if (!migration.ok || wouldReplaceRoles) {
    throw httpError(409, "Cannot migrate profiles.json safely. Check its schema and roles before editing chains.");
  }
  const doc = migration.data;
  const current = normalizeRoles(doc.roles, {
    profiles: doc.profiles,
    effortPolicy: doc.roleEffortPolicy,
    leadGeminiEffortPolicy: doc.leadGeminiEffortPolicy,
    leadGeminiRoleEffortPolicy: doc.leadGeminiRoleEffortPolicy,
  });
  const before = {};
  const after = {};
  for (const rawKey of roles) {
    if (typeof rawKey !== "string") throw bad("Role keys must be strings");
    const key = roleKeyOf(rawKey);
    if (!ROLE_KEY_RE.test(key) || RESERVED_KEYS.has(key) || !own(current, key)) throw bad(`Unknown role "${rawKey}"`);
    if (own(after, key)) throw bad(`Duplicate role "${key}"`);
    for (const id of chain) {
      if (!isRoleProvider(id, key)) throw bad(`Provider "${id}" is not supported for role "${key}"`);
    }
    const stored = Object.keys(doc.roles).find(k => roleKeyOf(k) === key) ?? key;
    if (own(doc.roles, stored) && !isObj(doc.roles[stored])) throw httpError(409, `Invalid stored role "${key}"`);
    before[key] = current[key].providers;
    after[key] = chain;
    const role = { ...(doc.roles[stored] ?? current[key]), providers: chain };
    if (isRegistryOrder(key, chain)) delete role.providersExplicit;
    else role.providersExplicit = true;
    doc.roles[stored] = role;
  }
  if (raw && migration.changed) backupProfilesFile(path, raw);
  lock.assertOwned();
  writeSettingsAtomic(path, doc);
  return { before, after };
}

export function saveRoles(patch, profilesPath) {
  if (!isObj(patch) || !Object.keys(patch).length) throw bad("Expected { roles: { <role>: {...} } }");
  const path = getProfilesPath(profilesPath);
  // Validate every role before the migration writes anything (a refused save leaves the file as it was).
  const current = loadRoles(path).roles;
  const disabled = disabledRoutes(path);
  for (const [rawKey, raw] of Object.entries(patch)) {
    const key = roleKeyOf(rawKey);
    if (!ROLE_KEY_RE.test(key) || RESERVED_KEYS.has(key)) throw bad(`Role key "${rawKey}" is not allowed (a-z, 0-9 and -)`);
    const stored = Object.hasOwn(current, key) ? current[key] : null;
    validateRole(rawKey, preserveDisabledRoleFields(raw, stored, disabled), stored ?? (Object.hasOwn(ROLE_TABLE, key) ? ROLE_TABLE[key] : null));
  }
  if (!existsSync(path)) loadProfiles(path, { autoSeed: true });
  const mig = migrateProfilesFile(path);
  if (!mig.ok) {
    console.warn(`[vibesquad] profiles.json migration failed: ${mig.error}`);
    throw httpError(500, /invalid JSON|newer than/.test(String(mig.error)) ? `refusing to save: profiles.json ${mig.error}. Fix or restore it first.` : "profiles.json migration failed; see the server log");
  }
  const parsed = readJson(path);
  // r2 M1: an unmarked file drops the retired Codex coordinator copy here, once; the write below stamps the marker.
  const next = normalizeRoles(parsed.roles, {
    profiles: parsed.profiles,
    effortPolicy: parsed.roleEffortPolicy,
    leadGeminiEffortPolicy: parsed.leadGeminiEffortPolicy,
    leadGeminiRoleEffortPolicy: parsed.leadGeminiRoleEffortPolicy,
  });
  for (const [rawKey, raw] of Object.entries(patch)) {
    const key = roleKeyOf(rawKey);
    if (!ROLE_KEY_RE.test(key) || RESERVED_KEYS.has(key)) throw bad(`Role key "${rawKey}" is not allowed (a-z, 0-9 and -)`);
    const stored = Object.hasOwn(next, key) ? next[key] : null;
    const shipped = Object.hasOwn(ROLE_TABLE, key) ? ROLE_TABLE[key] : null;
    const patch = preserveDisabledRoleFields(raw, stored, disabled);
    validateRole(rawKey, patch, stored ?? shipped);
    // A PUT is a merge over the stored role: omitted fields (prompt, mcpExtras, modes...) keep their stored value, so a
    // partial API call never wipes a custom prompt. Send mcpExtras: [] / prompt: "" to clear them.
    const role = normalizeRole(stored ? { ...stored, ...patch } : patch, shipped ?? stored);
    if (!role) throw bad(`Role "${rawKey}" needs a name, a tier and at least one provider`);
    const explicit = (Array.isArray(patch.providers) || Boolean(stored?.providersExplicit)) && !isRegistryOrder(key, role.providers);
    if (explicit) role.providersExplicit = true;
    else delete role.providersExplicit;
    next[key] = role;
  }
  writeSettingsAtomic(
    path,
    profilesFileBody(
      {
        ...parsed,
        schemaVersion: 2,
        roleEffortPolicy: ROLE_EFFORT_POLICY,
        leadGeminiRoleEffortPolicy: LEAD_GEMINI_EFFORT_POLICY,
        roles: next,
      },
      parsed.profiles,
    ),
  );
  return next;
}

/** Existing stakes-ladder.json body, or {} when missing. A corrupt/non-object file is refused, never overwritten. */
function readLadderForSave(ladderPath) {
  if (!existsSync(ladderPath)) return {};
  let raw;
  try {
    raw = readJson(ladderPath);
  } catch (e) {
    if (e instanceof SyntaxError) throw httpError(500, "refusing to save: stakes-ladder.json is not valid JSON. Fix or remove it first.");
    throw e; // fs fault: the handler logs it and answers generically
  }
  if (!isObj(raw)) throw httpError(500, "refusing to save: stakes-ladder.json is not a JSON object. Fix or remove it first.");
  return raw;
}

/** Validate a ladder patch (400 on any bad field) and return [family, tier, cleanRung] steps. Reads/writes nothing. */
export function planLadderPatch(patch) {
  if (!isObj(patch) || !Object.keys(patch).length) throw bad("Expected { ladder: { <provider>: { <tier>: {model, effort} } } }");
  const plan = [];
  for (const [prov, rungs] of Object.entries(patch)) {
    const fam = ladderFamily(prov);
    if (!fam) throw bad(`Unknown provider "${prov}" (${ROLE_PROVIDERS.join(", ")})`);
    if (!isObj(rungs)) throw bad(`Ladder row "${prov}" must be an object`);
    for (const [tier, rung] of Object.entries(rungs)) {
      if (!TIERS.includes(tier)) throw bad(`Unknown tier "${tier}" (${TIERS.join(", ")})`);
      if (rung !== null && !isObj(rung)) throw bad(`Ladder ${prov} ${tier} must be an object`);
      if (isObj(rung) && rung.model !== undefined && typeof rung.model !== "string") throw bad(`Ladder ${prov} ${tier}: model must be text`);
      if (isObj(rung) && /fable/i.test(String(rung.model ?? ""))) throw bad("Fable models are picked per spawn only, not as a ladder rung");
      checkEffort(isObj(rung) ? rung.effort : undefined, `Ladder ${prov} ${tier}`);
      const clean = cleanRung(rung);
      if (rung?.model && !clean) throw bad("Inactive models cannot be used as ladder rungs");
      plan.push([fam, tier, clean]);
    }
  }
  return plan;
}

/** Merge ladder rungs into stakes-ladder.json. A blank rung deletes that tier override. Returns the effective ladder. */
export function saveLadder(patch, ladderPath = stakesLadderPath()) {
  const plan = planLadderPatch(patch);
  const raw = readLadderForSave(ladderPath);
  const hadWrapper = isObj(raw.ladder);
  const src = hadWrapper ? raw.ladder : raw;
  const out = {};
  for (const [k, v] of Object.entries(src)) out[k] = isObj(v) ? { ...v } : v;
  for (const [fam, tier, clean] of plan) {
    const target = (out[fam] = isObj(out[fam]) ? out[fam] : {});
    if (clean && Object.keys(clean).length) target[tier] = clean;
    else delete target[tier];
    if (!Object.keys(target).length) delete out[fam];
  }
  writeSettingsAtomic(ladderPath, hadWrapper ? { ...raw, ladder: out } : { ladder: out });
  return loadTierLadder(ladderPath);
}

/**
 * After migration (stored v2 roles) a legacy profiles write must not change what a role is built from: returns the role
 * names it would change ([] = fine, also always [] on a v1 file). Compares buildRolesFromProfiles of the current and the
 * next list, so only role-mapped fields of old-name profiles count (custom profiles and model-only edits pass).
 */
export function legacyProfilesConflict(nextProfiles, profilesPath) {
  const loaded = loadRoles(profilesPath);
  if (loaded.source !== "v2") return [];
  const policy = {
    effortPolicy: loaded.effortPolicy,
    leadGeminiEffortPolicy: loaded.leadGeminiEffortPolicy,
  };
  const norm = (list) => (Array.isArray(list) ? list.map((p) => normalizeProfile(p)).filter(Boolean) : []);
  const before = buildRolesFromProfiles(norm(loadProfiles(profilesPath, { autoSeed: false }).profiles), policy).roles;
  const after = buildRolesFromProfiles(norm(nextProfiles), policy).roles;
  return Object.keys(before)
    .filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]))
    .map((k) => before[k]?.name ?? k);
}

/** Throws a 409 when legacyProfilesConflict finds a change. Pass as saveProfiles/seedDefaultPack `beforeWrite`. */
export function assertLegacyProfilesWritable(nextProfiles, profilesPath) {
  const changed = legacyProfilesConflict(nextProfiles, profilesPath);
  if (changed.length) {
    throw httpError(
      409,
      `Legacy profiles are read-only now that roles are saved: this change would alter ${changed.join(", ")}. Edit Roles and Tier Ladder instead.`,
    );
  }
}

/**
 * @param {{sendJson: Function, readBody: Function, serverError?: (res: any, e: any) => any, profilesPath?: string, ladderPath?: string}} opts
 */
export async function handleRolesApi(req, res, { sendJson, readBody, serverError, profilesPath, ladderPath } = {}) {
  try {
    if (req.method === "GET") return sendJson(res, 200, getRolesState({ profilesPath, ladderPath }));
    if (req.method === "PUT" || req.method === "POST") {
      const body = await readBody(req);
      if (!isObj(body) || (!isObj(body.roles) && !isObj(body.ladder))) {
        return sendJson(res, 400, { ok: false, error: "Expected { roles } and/or { ladder }" });
      }
      // Validate the ladder before writing roles, so a { roles, ladder } PUT with a bad ladder writes nothing.
      if (isObj(body.ladder)) planLadderPatch(body.ladder);
      if (isObj(body.roles)) await withFileLock(getProfilesPath(profilesPath), () => saveRoles(body.roles, profilesPath));
      if (isObj(body.ladder)) {
        const lp = ladderPath ?? stakesLadderPath();
        await withFileLock(lp, () => saveLadder(body.ladder, lp));
      }
      return sendJson(res, 200, getRolesState({ profilesPath, ladderPath }));
    }
    res.statusCode = 405;
    return res.end();
  } catch (e) {
    const st = Number(e?.status);
    if (st >= 400 && st < 600) return sendJson(res, st, { ok: false, error: String(e.message) });
    if (e instanceof SyntaxError) return sendJson(res, 400, { ok: false, error: "Body is not valid JSON" });
    if (serverError) return serverError(res, e);
    console.warn(`[vibesquad] roles failed: ${e?.message ?? e}`);
    return sendJson(res, 500, { ok: false, error: "roles save failed; see the server log" });
  }
}
