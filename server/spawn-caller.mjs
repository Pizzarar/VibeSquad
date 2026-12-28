// Only pass runner-held metadata or a verified caller here. Work kind, title,
// child labels and the calling process's environment are not credentials.
import { LEGACY_PROFILE_ROLES } from "./legacy-profile-roles.mjs";
import { LEGACY_PROFILE_ALIASES } from "./profile-aliases.mjs";

/** A profile name compared case-, space- and punctuation-free ("pre-check  -  FLASH" === "Pre-check - Flash"). */
export const profileKey = (name) => String(name ?? '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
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

export function readOnlySpawnCaller(record) {
  if (!record) return false;
  const labels = record.labels ?? {};
  if (restrictedMode(record) || restrictedMode(labels)) return true;
  if (record.digest || record.digestFor || labels.digestFor) return true;
  const route = /(?:^|\s)role=(\S+)/i.exec(String(labels["vs.route"] ?? ""))?.[1];
  return record.readOnlySpawn === true || [record.role, record.profile, labels.role, labels.profile, route].some(readOnlyRole);
}

// A custom profile can predate route stamping or have no built-in role name.
// Read the server's profile registry only on creation, never on every token lookup.
export async function verifiedReadOnlySpawnCaller(caller) {
  if (readOnlySpawnCaller(caller)) return true;
  const name = profileKey(caller?.profile);
  if (!name || ["lead", "brainstorm", "buddy"].includes(caller.role)) return false;
  const { loadProfiles } = await import("./profiles.mjs");
  const { profiles } = loadProfiles(undefined, { autoSeed: false, readOnly: true });
  return profiles.some(p => (profileKey(p.name) === name || profileKey(p.id) === name) && readOnlyRole(p.roleKey));
}

export const READ_ONLY_SPAWN_ERROR = "Read-only Review and check agents cannot create agents or spawn replacements.";
