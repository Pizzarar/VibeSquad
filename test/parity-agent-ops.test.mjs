import assert from "node:assert/strict";
import test from "node:test";
import { bulkStopTargets, deleteGuard, runningCwds, stopCwdLabel } from "../src/paseoAgentOpsLogic.ts";
import { runWait, summarizeWait } from "../cli/vs.mjs";

const ag = (id, extra = {}) => ({ id, title: id, status: "idle", cwd: "C:\\w\\a", labels: {}, ...extra });

test("deleteGuard warns for live lead and buddy only, by label", () => {
  assert.match(deleteGuard(ag("l", { labels: { role: "lead" } })).warning, /live Lead/);
  assert.match(deleteGuard(ag("b", { labels: { role: "brainstorm" } })).warning, /live Brainstorm/);
  assert.equal(deleteGuard(ag("w", { labels: { role: "worker" } })).warning, null);
  assert.equal(deleteGuard(ag("old", { labels: { role: "lead" }, archivedAt: "2026-01-01" })).warning, null);
  assert.equal(deleteGuard(ag("c", { labels: { role: "lead" }, status: "closed" })).warning, null);
  // a title that says "Lead" does not count
  assert.equal(deleteGuard(ag("t", { title: "★ Hub1 · lead", labels: {} })).warning, null);
});

test("bulkStopTargets: team scope takes only running, non-archived members of that team", () => {
  const c = [
    { agent: ag("a", { status: "running" }), teamId: "t1" },
    { agent: ag("b", { status: "idle" }), teamId: "t1" },
    { agent: ag("c", { status: "running" }), teamId: "t2" },
    { agent: ag("d", { status: "running", archivedAt: "x" }), teamId: "t1" },
  ];
  assert.deepEqual(bulkStopTargets(c, { teamId: "t1" }).map((a) => a.id), ["a"]);
});

test("bulkStopTargets: laneId narrows a team scope by labels.lane, case-insensitively", () => {
  const mk = (id, lane, status = "running") => ({ agent: { id, status, labels: lane ? { lane } : {} }, teamId: "t1" });
  const c = [mk("a", "Feat-X"), mk("b", "feat-x"), mk("c", "other"), mk("d", null), mk("e", "feat-x", "idle")];
  assert.deepEqual(bulkStopTargets(c, { teamId: "t1", laneId: "feat-x" }).map((a) => a.id), ["a", "b"]);
  assert.deepEqual(bulkStopTargets(c, { teamId: "t1" }).map((a) => a.id), ["a", "b", "c", "d"]);
  assert.deepEqual(bulkStopTargets(c, { teamId: "t2", laneId: "feat-x" }), []);
  assert.deepEqual(bulkStopTargets(c, { teamId: "t1", laneId: "" }), [], "empty laneId never matches unlabeled agents");
});

test("bulkStopTargets: cwd scope ignores slash style, case and trailing slash", () => {
  const c = [
    { agent: ag("a", { status: "running", cwd: "C:\\W\\A\\" }) },
    { agent: ag("b", { status: "running", cwd: "c:/w/a" }) },
    { agent: ag("c", { status: "running", cwd: "c:/w/other" }) },
    { agent: ag("d", { status: "running", cwd: null }) },
  ];
  assert.deepEqual(bulkStopTargets(c, { cwd: "c:/w/a/" }).map((a) => a.id), ["a", "b"]);
  assert.deepEqual(bulkStopTargets(c, { cwd: "" }), []);
});

test("runningCwds counts running agents per cwd", () => {
  const out = runningCwds([ag("a", { status: "running" }), ag("b", { status: "running", cwd: "c:/w/a" }), ag("c", { status: "running", cwd: "/x" }), ag("d")]);
  assert.deepEqual(out.map((o) => o.count), [2, 1]);
});

test("stopCwdLabel prefers common feature name (all running agents), then team name, then last path segment", () => {
  const wt = "/home/x/.vibesquad/worktrees/vibesquad/search-cache";
  // All running agents carry the same feature (non-running agent without it does not block).
  assert.equal(stopCwdLabel(wt, [
    { agent: ag("w", { status: "running", cwd: wt, labels: { feature: "Search cache" } }), teamName: "VibeSquad" },
    { agent: ag("r", { status: "running", cwd: wt, labels: { feature: "Search cache" } }), teamName: "VibeSquad" },
    { agent: ag("idle", { status: "idle", cwd: wt, labels: {} }), teamName: "VibeSquad" },
  ]), "Search cache");
  // Mixed feature labels: one running agent has a feature, another has none -> falls back to teamName.
  assert.equal(stopCwdLabel(wt, [
    { agent: ag("w", { status: "running", cwd: wt, labels: { feature: "Search cache" } }), teamName: "VibeSquad" },
    { agent: ag("r", { status: "running", cwd: wt, labels: {} }), teamName: "VibeSquad" },
  ]), "VibeSquad");
  // Mixed feature labels without a team name -> falls back to last path segment.
  assert.equal(stopCwdLabel(wt, [
    { agent: ag("w", { status: "running", cwd: wt, labels: { feature: "Search cache" } }) },
    { agent: ag("r", { status: "running", cwd: wt, labels: {} }) },
  ]), "search-cache");
  assert.equal(stopCwdLabel("/home/x/projects/my-repo", [
    { agent: ag("a", { status: "running", cwd: "/home/x/projects/my-repo" }), teamName: "My Project" },
  ]), "My Project");
  assert.equal(stopCwdLabel("/home/x/.vibesquad/worktrees/vibesquad/bug-3610/", [
    { agent: ag("a", { status: "running", cwd: "/home/x/.vibesquad/worktrees/vibesquad/bug-3610", labels: { feature: "Alpha" } }), teamName: "VibeSquad" },
    { agent: ag("b", { status: "running", cwd: "/home/x/.vibesquad/worktrees/vibesquad/bug-3610", labels: { feature: "Beta" } }), teamName: "VibeSquad" },
  ]), "VibeSquad");
  assert.equal(stopCwdLabel("C:\\work\\worktrees\\proj\\unit-a\\", [
    { agent: ag("a", { status: "running", cwd: "C:/work/worktrees/proj/unit-a" }), teamName: undefined },
  ]), "unit-a");
  assert.equal(stopCwdLabel(wt, [
    { agent: ag("a", { status: "running", cwd: wt }), teamName: "Alpha" },
    { agent: ag("b", { status: "running", cwd: wt }), teamName: "Beta" },
  ]), "search-cache");
});

test("stopCwdLabel disambiguates duplicate labels across distinct running cwds", () => {
  // Duplicate last path segment (no team/feature) -> include parent folder segment.
  const leafDup = [
    { agent: ag("a", { status: "running", cwd: "/home/x/proj-a/app" }) },
    { agent: ag("b", { status: "running", cwd: "/home/x/proj-b/app" }) },
  ];
  assert.equal(stopCwdLabel("/home/x/proj-a/app", leafDup), "proj-a/app");
  assert.equal(stopCwdLabel("/home/x/proj-b/app", leafDup), "proj-b/app");

  // Duplicate parent + leaf -> fall back to full path.
  const parentDup = [
    { agent: ag("a", { status: "running", cwd: "/disk1/work/app/" }) },
    { agent: ag("b", { status: "running", cwd: "/disk2/work/app" }) },
  ];
  assert.equal(stopCwdLabel("/disk1/work/app/", parentDup), "/disk1/work/app");
  assert.equal(stopCwdLabel("/disk2/work/app", parentDup), "/disk2/work/app");

  // Duplicate team name with different leaves -> include leaf.
  const teamDup = [
    { agent: ag("a", { status: "running", cwd: "/home/x/wt/vibesquad/bug-1" }), teamName: "VibeSquad" },
    { agent: ag("b", { status: "running", cwd: "/home/x/wt/vibesquad/bug-2" }), teamName: "VibeSquad" },
  ];
  assert.equal(stopCwdLabel("/home/x/wt/vibesquad/bug-1", teamDup), "VibeSquad (bug-1)");
  assert.equal(stopCwdLabel("/home/x/wt/vibesquad/bug-2", teamDup), "VibeSquad (bug-2)");

  // Duplicate team name with identical leaves -> include parent/leaf.
  const teamLeafDup = [
    { agent: ag("a", { status: "running", cwd: "/home/x/alpha/repo" }), teamName: "VibeSquad" },
    { agent: ag("b", { status: "running", cwd: "/home/x/beta/repo" }), teamName: "VibeSquad" },
  ];
  assert.equal(stopCwdLabel("/home/x/alpha/repo", teamLeafDup), "VibeSquad (alpha/repo)");
  assert.equal(stopCwdLabel("/home/x/beta/repo", teamLeafDup), "VibeSquad (beta/repo)");

  // Duplicate feature name across two cwds -> include leaf.
  const featDup = [
    { agent: ag("a", { status: "running", cwd: "/home/x/wt/vibesquad/wt-1", labels: { feature: "Auth" } }), teamName: "VibeSquad" },
    { agent: ag("b", { status: "running", cwd: "/home/x/wt/vibesquad/wt-2", labels: { feature: "Auth" } }), teamName: "VibeSquad" },
  ];
  assert.equal(stopCwdLabel("/home/x/wt/vibesquad/wt-1", featDup), "Auth (wt-1)");
  assert.equal(stopCwdLabel("/home/x/wt/vibesquad/wt-2", featDup), "Auth (wt-2)");

  // Mixed-label cwd falling back to teamName also disambiguates against another cwd on that team.
  const mixedDup = [
    { agent: ag("a", { status: "running", cwd: "/home/x/wt/vibesquad/wt-1", labels: { feature: "Auth" } }), teamName: "VibeSquad" },
    { agent: ag("b", { status: "running", cwd: "/home/x/wt/vibesquad/wt-1", labels: {} }), teamName: "VibeSquad" },
    { agent: ag("c", { status: "running", cwd: "/home/x/wt/vibesquad/wt-2", labels: {} }), teamName: "VibeSquad" },
  ];
  assert.equal(stopCwdLabel("/home/x/wt/vibesquad/wt-1", mixedDup), "VibeSquad (wt-1)");
  assert.equal(stopCwdLabel("/home/x/wt/vibesquad/wt-2", mixedDup), "VibeSquad (wt-2)");
});

test("vs wait: exit codes and client call", async () => {
  assert.equal(summarizeWait("a", { status: "idle" }).code, 0);
  assert.equal(summarizeWait("a", { status: "timeout" }).code, 2);
  assert.equal(summarizeWait("a", { status: "permission" }).code, 1);
  assert.equal(summarizeWait("a", { status: "error", error: "boom" }).line, "a: error (boom)");
  const calls = [];
  const client = { waitForFinish: async (id, ms) => (calls.push([id, ms]), { status: "idle" }) };
  assert.equal((await runWait(client, "agent1", 5)).code, 0);
  assert.deepEqual(calls, [["agent1", 5000]]);
  await runWait(client, "agent2");
  assert.deepEqual(calls[1], ["agent2", 0]);
});
