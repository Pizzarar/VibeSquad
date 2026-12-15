// swap to playable-versions.mjs resolver when @versioned-judgments V1 lands
import { readFileSync } from "node:fs";
import { join } from "node:path";

export const PLAYTEST_VERSION_ID = /^pv_[a-z0-9_-]{6,32}$/;
const PROJECT_SLUG = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const COMMIT_HASH = /^[a-f0-9]{7,40}$/;

export function resolveVersionIdByCommit(home, project, hash) {
  if (typeof project !== "string" || !PROJECT_SLUG.test(project)) return null;
  if (typeof hash !== "string" || !COMMIT_HASH.test(hash)) return null;
  try {
    const data = JSON.parse(readFileSync(join(home, "playable-versions", project, "versions.json"), "utf8"));
    if (data?.schemaVersion !== 1 || !Array.isArray(data.versions)) return null;
    let versionId = null;
    let newest = -Infinity;
    for (const version of data.versions) {
      if (version?.status !== "ready" || typeof version.commit !== "string" || !version.commit.startsWith(hash)) continue;
      if (typeof version.versionId !== "string" || !PLAYTEST_VERSION_ID.test(version.versionId)) continue;
      const createdAt = typeof version.createdAt === "string" ? Date.parse(version.createdAt) : NaN;
      if (createdAt > newest) {
        versionId = version.versionId;
        newest = createdAt;
      }
    }
    return versionId;
  } catch {
    return null;
  }
}
