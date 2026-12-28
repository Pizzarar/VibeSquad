// Only pass runner-held metadata or a verified caller here. Work kind, title,
// child labels and the calling process's environment are not credentials.
import { ART_DUET, ART_PAINTERS, normalizeDuetJob } from "./art-duet.mjs";
import { readFileSync } from "node:fs";
import { getProfilesPath } from "./profiles.mjs";
import { LEGACY_PROFILE_ROLES } from "./legacy-profile-roles.mjs";
import { LEGACY_PROFILE_ALIASES } from "./profile-aliases.mjs";

/** Compare profile names without case, spaces or punctuation. */
export const profileKey = (name) => String(name ?? '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
const directors = new Map([...ART_PAINTERS].map(painter => [profileKey(painter), profileKey(ART_DUET[painter])]));
export const painterDirectorKey = profile => directors.get(profileKey(profile));
const legacy = new Map(Object.entries(LEGACY_PROFILE_ROLES).map(([name, role]) => [profileKey(name), role]));
for (const [alias, name] of Object.entries(LEGACY_PROFILE_ALIASES)) {
  if (legacy.has(profileKey(name))) legacy.set(profileKey(alias), legacy.get(profileKey(name)));
}

function readOnlyRole(value) {
  const name = profileKey(value);
  return /^(?:(?:ux-?)?review(?:er)?|(?:pre-?)?check(?:er)?)/.test(profileKey(legacy.get(name) ?? name));
}

function restrictedMode(record) {
  return record.readOnlyWorker || [record.modeId, record.acpMode, record.permissionMode]
    .some(mode => ["readonly", "ask", "plan"].includes(profileKey(mode)));
}

export function restrictedSpawnMeta(record) {
  if (!record) return false;
  const labels = record.labels ?? {};
  if (restrictedMode(record) || restrictedMode(labels)) return true;
  if (record.digest || record.digestFor || labels.digestFor) return true;
  for (const route of [record.spawnRoute, labels["vs.route"]]) {
    for (const match of String(route ?? "").matchAll(/(?:^|\s)role=(\S+)/gi)) {
      if (readOnlyRole(match[1])) return true;
    }
  }
  return record.readOnlySpawn === true || [record.role, record.profile, labels.role, labels.profile].some(readOnlyRole);
}

const workers = new Set(["implement", "planner", "workorder"]);
const coordinators = new Set(["lead", "brainstorm", "buddy", "overlord"]);
const object = value => value && typeof value === "object" && !Array.isArray(value);

// Read one snapshot, without loadProfiles/loadRoles recovery defaults or seeding.
// A fresh installation without a registry uses built-in roles only.
function registry() {
  let raw;
  try {
    raw = JSON.parse(readFileSync(getProfilesPath(), "utf8").replace(/^\uFEFF/, ""));
  } catch (error) {
    if (error.code === "ENOENT" && !process.env.VIBESQUAD_PROFILES_PATH) return { profiles: [], roles: {} };
    return null;
  }
  const profiles = Array.isArray(raw) ? raw : raw?.profiles ?? [];
  const roles = raw?.roles ?? {};
  if (!Array.isArray(raw) && !Array.isArray(raw?.profiles) && !object(raw?.roles)) return null;
  if (!Array.isArray(profiles) || !profiles.every(object) || !object(roles) || !Object.values(roles).every(object)) return null;
  return { profiles, roles };
}

// Synchronous so the runner can check immediately before a scoped spawn or revive.
// Only the verified role grants coordinator rights. Worker profiles and protected
// routes may grant worker rights, and conflicting restricted evidence always wins.
export function verifiedReadOnlySpawnCaller(caller, inputTarget = null) {
  if (caller == null || caller.kind === "owner") return false;
  if (typeof caller.id !== "string" || !caller.id.trim()) return true;
  if (restrictedSpawnMeta(caller)) return true;
  if (coordinators.has(caller.role)) return false;
  if (caller.role !== "worker" || typeof caller.profile !== "string") return true;
  const name = profileKey(caller.profile);
  if (!name) return true;
  const config = registry();
  if (!config) return true;
  const roles = [];
  for (const route of [caller.spawnRoute, caller.labels?.["vs.route"]]) {
    if (route == null) continue;
    if (typeof route !== "string") return true;
    const matches = [...String(route).matchAll(/(?:^|\s)role=(\S+)/gi)];
    if (matches.length !== 1) return true;
    if (matches[0][1] !== "-") roles.push(matches[0][1]);
  }
  for (const [key, role] of Object.entries(config.roles)) {
    if (profileKey(role.name) === name) roles.push(key);
  }
  for (const profile of config.profiles) {
    if (profileKey(profile.name) !== name && profileKey(profile.id) !== name) continue;
    if (restrictedMode(profile) || readOnlyRole(profile.name)) return true;
    if (profile.roleKey != null) roles.push(profile.roleKey);
  }
  const builtin = legacy.get(name) ?? name;
  const director = painterDirectorKey(caller.profile);
  if (!roles.length || director) roles.push(builtin);
  // The Painter's existing gallery send wakes its paired Director (idea-783).
  // This grants no spawn, direct resume/unarchive, or other input wake.
  if (director) {
    const job = normalizeDuetJob(caller.duetJob);
    return !(inputTarget?.role === "worker" && profileKey(inputTarget.profile) === director
      && caller.team && caller.team === inputTarget.team && caller.lane && caller.lane === inputTarget.lane
      && job && job === normalizeDuetJob(inputTarget.job)
      && roles.every(role => profileKey(role) === "artpainter"));
  }
  return !roles.every(role => typeof role === "string" && workers.has(profileKey(role)));
}

export const READ_ONLY_SPAWN_ERROR = "Read-only or unrecognized callers cannot create or revive agents.";
