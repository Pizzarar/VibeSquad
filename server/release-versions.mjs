import { resolve } from "node:path";
import { getVersion, protectVersion, registerVersion } from "./playable-versions.mjs";

async function registerArtifact({ project, commit, label, versionId }, opts) {
  project = project.toLowerCase();
  try {
    return await registerVersion({ project, commit, label, versionId, kind: "artifact" }, opts);
  } catch (error) {
    if (error.code !== "DUPLICATE_VERSION_ID") throw error;
    const existing = getVersion(project, versionId, opts);
    if (existing?.status !== "ready" || existing.commit !== commit.toLowerCase()
      || existing.label !== label || existing.kind !== "artifact") throw error;
    return existing;
  }
}

export function registerReleaseCandidate({ version, ...input }, opts) {
  return registerArtifact({ ...input, label: `${version} candidate` }, opts);
}

export async function protectPublishedRelease({ tag, ...input }, opts) {
  const version = await registerArtifact({ ...input, label: tag }, opts);
  return protectVersion(version.project, version.versionId, `release:${tag}`, opts);
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const [action, project, commit, version, versionId] = process.argv.slice(2);
  try {
    const input = { project, commit, versionId };
    if (action === "candidate") await registerReleaseCandidate({ ...input, version });
    else if (action === "published") await protectPublishedRelease({ ...input, tag: version });
    else throw new Error("Expected candidate or published release version action");
  } catch (error) {
    console.error(error.syscall ? `${error.code}: ${error.syscall} failed in the playable versions store` : error.message);
    process.exitCode = 1;
  }
}
