// Reads the Release Desk's records (docs/releases/<project>-<version>.md) over the file routes the Files dock already uses.
// GET only: nothing here can write, run, publish or sign a release.
import { vsListDirectory, vsListProjectMedia, vsReadFile, VsFilesError } from "../vsFiles";
import { compareVersionsDesc, parseReleaseRecord, recordVersion, type ReleaseRecord } from "./releaseLogic";

const RECORDS_DIR = "docs/releases";
const MAX_RECORDS = 40;

/** Newest records first. No project folder or no records folder is an empty list; anything else that fails throws. */
export async function fetchReleaseRecords(projectId: string, projectName: string, signal: AbortSignal): Promise<ReleaseRecord[]> {
  let cwd: string;
  let names: string[];
  try {
    cwd = (await vsListProjectMedia(projectId, signal)).cwd;
    if (!cwd) return [];
    names = (await vsListDirectory(cwd, RECORDS_DIR)).entries.filter((e) => e.kind === "file").map((e) => e.name);
  } catch (err) {
    if (err instanceof VsFilesError && (err.notFound || err.message === "No project folder is configured.")) return [];
    throw err;
  }
  const newest = names
    .map((name) => ({ name, version: recordVersion(name, [projectId, projectName]) }))
    .filter((r): r is { name: string; version: string } => r.version !== null)
    .sort((a, b) => compareVersionsDesc(a.version, b.version))
    .slice(0, MAX_RECORDS);
  return Promise.all(newest.map(async ({ name, version }) => {
    const path = `${RECORDS_DIR}/${name}`;
    const file = await vsReadFile(cwd, path, undefined, signal);
    return parseReleaseRecord(version, path, new TextDecoder().decode(file.bytes));
  }));
}
