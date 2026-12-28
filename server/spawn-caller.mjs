// Only pass runner-held metadata or a verified caller here. Work kind, title,
// child labels and the calling process's environment are not credentials.
import { LEGACY_PROFILE_ROLES } from "./legacy-profile-roles.mjs";
import { LEGACY_PROFILE_ALIASES } from "./profile-aliases.mjs";

const key = value => String(value ?? "").normalize("NFKC").trim().toLowerCase().replace(/[\s_-]+/g, "-");
const legacy = new Map(Object.entries(LEGACY_PROFILE_ROLES).map(([name, role]) => [key(name), role]));
for (const [alias, name] of Object.entries(LEGACY_PROFILE_ALIASES)) {
  if (legacy.has(key(name))) legacy.set(key(alias), legacy.get(key(name)));
}

function readOnlyRole(value) {
  const name = key(value);
  return /^(?:(?:ux-?)?review(?:er)?|(?:pre-?)?check(?:er)?)(?:$|-)/.test(legacy.get(name) ?? name);
}

export function readOnlySpawnCaller(record) {
  if (!record) return false;
  const labels = record.labels ?? {};
  if (record.digest || record.digestFor || labels.digestFor) return true;
  const route = /(?:^|\s)role=(\S+)/i.exec(String(labels["vs.route"] ?? ""))?.[1];
  return record.readOnlySpawn === true || [record.role, record.profile, labels.role, labels.profile, route].some(readOnlyRole);
}

// A custom profile can predate route stamping or have no built-in role name.
// Read the server's profile registry only on creation, never on every token lookup.
export async function verifiedReadOnlySpawnCaller(caller) {
  if (readOnlySpawnCaller(caller)) return true;
  const name = key(caller?.profile);
  if (!name || ["lead", "brainstorm", "buddy"].includes(caller.role)) return false;
  const { loadProfiles } = await import("./profiles.mjs");
  const { profiles } = loadProfiles(undefined, { autoSeed: false, readOnly: true });
  return profiles.some(p => (key(p.name) === name || key(p.id) === name) && readOnlyRole(p.roleKey));
}

export const READ_ONLY_SPAWN_ERROR = "Read-only Review and check agents cannot create agents or spawn replacements.";
