// Only pass runner-held metadata or a verified caller here. Work kind, title,
// child labels and the calling process's environment are not credentials.
import { legacyProfileRole } from "./legacy-profile-roles.mjs";

function readOnlyRole(value) {
  const name = String(value ?? "").trim().toLowerCase();
  if (!name) return false;
  const role = legacyProfileRole(name)?.role ?? name;
  // Include provider-suffixed profiles and the legacy Fast alias (case insensitive).
  return /^(?:(?:ux[\s_-]*)?review(?:er)?|(?:pre[\s_-]*)?check(?:er)?)(?:$|[\s_-])/.test(role) || name === "fast";
}

export function readOnlySpawnCaller(record) {
  if (!record) return false;
  const labels = record.labels ?? {};
  const route = /(?:^|\s)role=(\S+)/i.exec(String(labels["vs.route"] ?? ""))?.[1];
  return record.readOnlySpawn === true || [record.role, record.profile, labels.role, labels.profile, route].some(readOnlyRole);
}

export const READ_ONLY_SPAWN_ERROR = "Read-only Review and check agents cannot create agents or spawn replacements.";
