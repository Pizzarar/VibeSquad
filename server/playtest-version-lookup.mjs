// swap to playable-versions.mjs resolver when @versioned-judgments V1 lands
import { readFile } from "node:fs/promises";
import { join } from "node:path";

const PLAYTEST_VERSION_ID = /^pv_[a-z0-9_-]{6,32}$/;
const PROJECT_SLUG = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const COMMIT_HASH = /^[a-f0-9]{7,40}$/;

export async function resolveVersionIdByCommit(home, project, hash, requestedVersionId) {
  if (typeof project !== "string" || !PROJECT_SLUG.test(project)) return null;
  const hasHash = typeof hash === "string" && COMMIT_HASH.test(hash);
  const hasRequestedId = typeof requestedVersionId === "string" && PLAYTEST_VERSION_ID.test(requestedVersionId);
  if (!hasHash && !hasRequestedId) return null;
  try {
    const data = JSON.parse(await readFile(join(home, "playable-versions", project, "versions.json"), "utf8"));
    if (data?.schemaVersion !== 1 || !Array.isArray(data.versions)) return null;
    let versionId = null;
    let registeredVersionId = null;
    let newest = -Infinity;
    for (const version of data.versions) {
      if (version?.status !== "ready") continue;
      if (typeof version.versionId !== "string" || !PLAYTEST_VERSION_ID.test(version.versionId)) continue;
      // With both a hash and a version id, the id only counts when its commit agrees with the hash (no cross-build attribution).
      const agrees = !hasHash || (typeof version.commit === "string" && (version.commit.startsWith(hash) || hash.startsWith(version.commit)));
      if (hasRequestedId && version.versionId === requestedVersionId && agrees) registeredVersionId = version.versionId;
      if (!hasHash || typeof version.commit !== "string" || !version.commit.startsWith(hash)) continue;
      const createdAt = typeof version.createdAt === "string" ? Date.parse(version.createdAt) : NaN;
      if (createdAt > newest) {
        versionId = version.versionId;
        newest = createdAt;
      }
    }
    return versionId ?? registeredVersionId;
  } catch {
    return null;
  }
}
