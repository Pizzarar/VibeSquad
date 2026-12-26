// idea-3177: record a reviewer verdict the way the server does (a team-log `done` entry carrying the server-attested `verdict`
// field, verdict.mjs attestedVerdict), in a Squad that owns `repo`, so push-guard recordedVerdicts (the merge gate's reader)
// finds it. Writes only under the test's VIBESQUAD_HOME / VIBESQUAD_TEAMS_FILE.
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const teamsFile = () => process.env.VIBESQUAD_TEAMS_FILE || join(process.env.VIBESQUAD_HOME, "teams.json");

/** Make `team` own `repo` (by path) in the test's teams file. */
export function ownRepo(repo, team = "vt3177") {
  const file = teamsFile();
  let data = { teams: [] };
  try { data = JSON.parse(readFileSync(file, "utf8")); } catch { /* new file */ }
  const teams = (data.teams ?? []).filter((t) => t.id !== team);
  teams.push({ id: team, name: team, paths: [repo], lanes: [{ id: team, paths: [repo] }] });
  writeFileSync(file, JSON.stringify({ ...data, teams }));
}

/** Append an attested verdict on `tip` for `branch`, reviewed from `base` (the stamped vs.review-base; omit for none). */
export function recordVerdict(repo, { tip, branch, base = "", verdict = "PASS", line = "", team = "vt3177", reviewer = "rn-base-reviewer", ts = new Date().toISOString() }) {
  ownRepo(repo, team);
  const dir = join(process.env.VIBESQUAD_HOME, "teams", team);
  mkdirSync(dir, { recursive: true });
  const text = line || `${verdict} ${verdict === "PASS" ? "0/0/0" : "1/0/0"} ${tip}`;
  const entry = { ts, type: "done", agent: "rn-lead", refs: [reviewer], text,
    verdict: { reviewer, profile: "Review", line: text, branch: branch || null, writer_family: null, ...(base && { review_base: base }), findings: [] } };
  appendFileSync(join(dir, "log.jsonl"), JSON.stringify(entry) + "\n");
}

/** Drop `team`'s log and its teams entry (test commits are deterministic, so a left-over PASS could match another test's SHA). */
export function clearVerdicts(team = "vt3177") {
  rmSync(join(process.env.VIBESQUAD_HOME, "teams", team), { recursive: true, force: true });
  const file = teamsFile();
  try {
    const data = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...data, teams: (data.teams ?? []).filter((t) => t.id !== team) }));
  } catch { /* no file */ }
}
