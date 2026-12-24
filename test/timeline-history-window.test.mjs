import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { scanTimelineHistory } from "../server/timeline-history.mjs";

// Dec 24: "Agn u4" and "Registry" merged Dec 12 but still showed "Frozen". git reads `--since=14d` as "the 14th of the month", so on
// Dec 24 the scan covered ten days, and a later "vs.parent" label write on the parked agents counted as activity.
const TMP = join(process.env.VS_TEST_TMPDIR || join(homedir(), ".cache", "vs-test-tmp", "hub265"));
const NOW = Date.parse("2026-12-24T02:21:15Z");
const DAY = 86_400_000;
const MERGED = NOW - 12 * DAY;
const iso = ms => new Date(ms).toISOString();
const cwdOf = unit => `/home/u/.vibesquad/worktrees/VibeSquad/${unit}`;

function sandbox(t) {
  mkdirSync(TMP, { recursive: true });
  const root = mkdtempSync(join(TMP, "thw-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const agentsDir = join(root, "runner", "agents");
  const repoDir = join(root, "VibeSquad");
  mkdirSync(agentsDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });
  return { root, agentsDir, repoDir };
}
function agent(agentsDir, id, unit, start, events, profile = "Implement") {
  const file = join(agentsDir, `${id}.jsonl`);
  const lines = [{ seq: 0, ts: start, type: "created", cwd: cwdOf(unit), meta: { team: "vibesquad", role: "worker", profile, labels: {} } }, ...events];
  writeFileSync(file, lines.map(l => (typeof l === "string" ? l : JSON.stringify(l))).join("\n") + "\n");
  utimesSync(file, NOW / 1000 - 60, NOW / 1000 - 60);
}
const label = (ts, labels = { "vs.parent": "rn-new" }) => ({ ts, type: "meta", patch: { labels } });
const parked = (ts, pad = 0) => ({ ts, type: "parked", systemPrompt: "x".repeat(pad) });
const scan = (box, gitLogFn) => scanTimelineHistory({
  homeDir: box.root, rootDir: box.root, repoDir: box.repoDir, project: "vibesquad", nowFn: () => NOW, cache: { filesByDir: new Map(), dirs: new Map(), projects: new Map() },
  ...(gitLogFn ? { gitLogFn } : {}),
});
const merge = (unit, at = MERGED) => async () => `${"a".repeat(40)}\0${at / 1000}\0Merge ${unit}: done (@x)\n`;

test("the git window is 14 days back from now, not the 14th of the month", async t => {
  const box = sandbox(t);
  const git = (args, at) => execFileSync("git", args, { cwd: box.repoDir, stdio: "pipe", encoding: "utf8", env: {
    ...process.env, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com",
    ...(at ? { GIT_AUTHOR_DATE: iso(at), GIT_COMMITTER_DATE: iso(at) } : {}),
  } });
  git(["init", "-b", "master"]);
  git(["commit", "--allow-empty", "-m", "base"], NOW - 20 * DAY);
  for (const [unit, at] of [["too-old", NOW - 15 * DAY], ["agn-u4", MERGED], ["recent", NOW - DAY]]) {
    git(["checkout", "-b", unit]);
    git(["commit", "--allow-empty", "-m", unit], at - 60_000);
    git(["checkout", "master"]);
    git(["merge", "--no-ff", unit, "-m", `Merge ${unit}: done (@x)`], at);
    agent(box.agentsDir, `rn-${unit}`, unit, at - 3_600_000, [parked(at - 30_000)]);
  }
  const { units } = await scan(box);
  const landed = Object.fromEntries(units.map(u => [u.unit, u.landedAt]));
  assert.deepEqual(landed, { "too-old": null, "agn-u4": Math.floor(MERGED / 1000) * 1000, recent: Math.floor((NOW - DAY) / 1000) * 1000 });
});

const AT = Math.floor(MERGED / 1000) * 1000;
const WORK = AT - 60_000;
const LATER = AT + 5 * DAY;
test("a label write or an archive after the merge is not the unit's last activity", async t => {
  const box = sandbox(t);
  agent(box.agentsDir, "rn-writer", "agn-u4", AT - DAY, [parked(WORK), label(LATER), { ts: LATER + 1, type: "archive" }]);
  const h = await scan(box, merge("agn-u4", AT));
  assert.equal(h.units[0].lastEventAt, WORK);
  assert.deepEqual(h.labelOnly, [{ agentId: "rn-writer", workAt: WORK, seenAt: LATER + 1 }]);
});
