import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { transformSync } from "rolldown/utils";
import { scanTimelineHistory, resetTimelineHistoryCache } from "../server/timeline-history.mjs";
import { buildFeatureTimeline } from "../src/featureTimelineLogic.ts";
import { buildFeatureTimelineTiming, etWallTimeToUtcMs, HOUR_MS } from "../src/featureTimelineTiming.ts";

async function loadShellTimeline() {
  const moduleUrl = code => `data:text/javascript,${encodeURIComponent(code)}`;
  const empty = moduleUrl("export {};");
  const source = readFileSync(new URL("../src/ShellV2Timeline.tsx", import.meta.url), "utf8");
  const { code } = transformSync("ShellV2Timeline.tsx", source, { lang: "tsx", jsx: { runtime: "automatic" } });
  const imports = {
    react: import.meta.resolve("react"),
    "react/jsx-runtime": import.meta.resolve("react/jsx-runtime"),
    "./boringBusts": moduleUrl("export const bustUrl = role => `/ui/busts/${role}.png`;"),
    "./demoFlag": moduleUrl("export const DEMO = false, isDemoFloorSupervision = () => false;"),
    "./floorSupervisionDemo": moduleUrl("export const DEMO_FLOOR_SUPERVISION_PROJECT = 'vibesquad', demoFloorSupervisionData = () => ({ status: null, promises: [], agents: [] });"),
    "./prefillOverlordChat": moduleUrl("export const focusOneChat = () => {}; export const prefillOverlordChat = () => {};"),
    "./panes": moduleUrl('export const openAgent = () => {}, featureTabId = (key) => `feature:${key}`;'),
    "./ShellV2PromiseTrack": moduleUrl("export const ApprovalDialog = () => null, usePendingPromises = () => ({ rows: [] });"),
    "./proposalsWaiting": new URL("../src/proposalsWaiting.ts", import.meta.url).href,
    "./shellV2BugsHits": moduleUrl("export const fetchBugsHits = async () => ({ hits: [], more: 0 }), subscribeBugsHits = () => () => {};"),
    "./shellV2Stamp": new URL("../src/shellV2Stamp.ts", import.meta.url).href,
    "./useSkin": moduleUrl("export const useSkin = () => false;"), // the old look, which these tests cover
    "./ShellV2Weird": moduleUrl("export const StampRow = () => null;"),
    "./shellV2Logic": new URL("../src/shellV2Logic.ts", import.meta.url).href,
    "./TimelineBoardView": moduleUrl("export const TimelineBoardView = () => null;"),
    "./FeatureTimelineView": moduleUrl("export const FeatureTimelineView = () => null;"),
    "./FeatureGantt": moduleUrl("export const FeatureGantt = () => null;"),
    "./FloorView": moduleUrl("export const FloorView = () => null;"),
    "./TimelinePromiseViews": moduleUrl("export const PromiseViewSwitch = () => null, TimelinePromisePlaceholder = () => null, TimelinePromiseView = () => null;"),
    "./timelinePromiseLogic": new URL("../src/timelinePromiseLogic.ts", import.meta.url).href,
    "./featureTimelineLogic": new URL("../src/featureTimelineLogic.ts", import.meta.url).href,
    "./featureTimelineTiming": new URL("../src/featureTimelineTiming.ts", import.meta.url).href,
    "./IdeaInbox": moduleUrl("export const useInboxCards = () => [];"),
    "./decideLink": moduleUrl("export const openDecideAt = () => {};"),
    "./BoringDecisionDesk": moduleUrl("export const useOpenDecisions = () => [];"),
    "./attentionItems": new URL("../src/attentionItems.ts", import.meta.url).href,
    "./timelineBoardLayout": new URL("../src/timelineBoardLayout.ts", import.meta.url).href,
    "./workingSignalLogic": new URL("../src/workingSignalLogic.ts", import.meta.url).href,
    "./tabReturn": new URL("../src/tabReturn.ts", import.meta.url).href,
    "./timelineBoardLogic": new URL("../src/timelineBoardLogic.ts", import.meta.url).href,
    "./skyZonesLogic": moduleUrl("export const skyZonesFor = () => ({ overlord: {} });"),
    "./stations/project": moduleUrl("export const useStationProject = () => undefined;"),
    "./teams": new URL("../src/teams.ts", import.meta.url).href,
    "./userName": moduleUrl("export const useDeviceRole = () => 'owner', useLocalReadOnly = () => false;"),
    "./shellV2Timeline.css": empty,
    "./WorkingSignal": moduleUrl("export const WorkingSignal = () => null, useRunnerLink = () => 'up', UnknownNote = ({ text }) => text;"),
  };
  const rewritten = code
    .replace(/from "([^"]+)"/g, (_m, id) => `from ${JSON.stringify(imports[id] ?? import.meta.resolve(id))}`)
    .replace(/import "([^"]+)";/g, (_m, id) => `import ${JSON.stringify(imports[id] ?? import.meta.resolve(id))};`);
  return import(moduleUrl(rewritten));
}
const shellTl = await loadShellTimeline();
const { resolveTimelineDecideTarget } = shellTl;

const P = "vibesquad";
const NOW = etWallTimeToUtcMs(2026, 12, 23, 12, 0, 0);
const iso = (ms) => new Date(ms).toISOString();
const WT = (unit, proj = P) => `/home/u/.vibesquad/worktrees/${proj}/${unit}`;

const agent = (id, over = {}) => ({
  id,
  status: "running",
  title: null,
  createdAt: iso(NOW - 30 * 60_000),
  updatedAt: iso(NOW - 5 * 60_000),
  labels: {},
  cwd: "/x",
  ...over,
});
const member = (a, over = {}) => ({ agent: a, kind: "worker", agentType: "implement", attention: null, ...over });
const L = (id, over = {}) => ({ id, name: id, ...over });
const view = (lanes, teamLanes) => ({
  team: { id: P, name: "VibeSquad", lanes: teamLanes ?? lanes.map(l => l.lane) },
  lanes: lanes.map(l => ({ lane: l.lane, members: l.members ?? [] })),
  members: lanes.flatMap(l => l.members ?? []),
});
const status = (over = {}) => ({ projects: {}, work: [], ...over });
const promise = (proposalId, title, over = {}) => ({
  project: P,
  lane: "ui",
  proposalId,
  title,
  revision: 2,
  kind: "deliver",
  state: "in-progress",
  workIds: [],
  ...over,
});

const TMP_BASE = join(homedir(), ".cache", "vs-test-tmp", "hub122");
function mkHistorySandbox(t) {
  mkdirSync(TMP_BASE, { recursive: true });
  const root = mkdtempSync(join(TMP_BASE, "th-"));
  const agentsDir = join(root, "runner", "agents");
  const repoDir = join(root, "VibeSquad");
  mkdirSync(agentsDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });
  const teamsConfig = {
    teams: [{ id: P, name: "VibeSquad", paths: [repoDir], lanes: [{ id: "ui" }] }],
  };
  t.after(() => {
    resetTimelineHistoryCache();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, agentsDir, repoDir, teamsConfig };
}
function writeJsonl(dir, id, lines, mtimeMs) {
  const file = join(dir, `${id}.jsonl`);
  writeFileSync(file, lines.map(l => JSON.stringify(l)).join("\n") + "\n");
  if (typeof mtimeMs === "number") {
    const sec = mtimeMs / 1000;
    utimesSync(file, sec, sec);
  }
}
function createdLine({ ts, cwd, profile = "Implement", role = "worker", labels = {} }) {
  return {
    seq: 0,
    ts,
    type: "created",
    cwd,
    meta: { team: P, role, profile, labels },
  };
}

test("H1: grouped active + held under one promise revision targets the held work item for Hold and Decide", () => {
  const s = status({
    promises: [promise("p-h1", "Shared rev feature", { revision: 2, workIds: ["w-active", "w-held"] })],
    work: [
      {
        workId: "w-active",
        project: P,
        lane: "ui",
        state: "active",
        promiseRef: "proposal:p-h1",
        authRevision: 2,
        nextAction: "Active sibling",
        dispatch: { attempts: [{ agentId: "a-act" }] },
      },
      {
        workId: "w-held",
        project: P,
        lane: "ui",
        state: "held",
        promiseRef: "proposal:p-h1",
        authRevision: 2,
        nextAction: "Held sibling",
        heldAt: iso(NOW - 5 * 60_000),
        checkpoints: [{ ts: iso(NOW - 5 * 60_000), actor: "scheduler", summary: "Wait for owner OK" }],
      },
    ],
  });
  const v = view([{ lane: L("ui"), members: [member(agent("a-act", { labels: { profile: "Implement" } }))] }]);
  const tl = buildFeatureTimeline({ status: s, projectId: P, pending: [], views: [v], now: NOW });

  assert.equal(tl.shown.length, 1);
  const row = tl.shown[0];
  assert.equal(row.state, "needs-owner");
  assert.deepEqual([...(row.workIds ?? [])].sort(), ["w-active", "w-held"]);
  assert.equal(row.actionableWorkId, "w-held", "row must carry the exact held work ID explicitly");
  assert.deepEqual(row.actionableItems, [{ kind: "held-work", id: "w-held", text: "Wait for owner OK" }]);

  assert.equal(typeof shellTl.resolveFeatureWorkId, "function", "resolveFeatureWorkId must be exported");
  assert.equal(shellTl.resolveFeatureWorkId(row), "w-held", "Hold must target w-held, not active sibling w-active");

  const decideTarget = resolveTimelineDecideTarget(
    { key: row.key, workId: row.actionableWorkId ?? null, kind: "held-work", askId: row.actionableWorkId ? `held:${row.actionableWorkId}` : null, agentIds: row.agentIds },
    { project: P, openDecisions: [], pending: [], work: s.work, view: v, now: NOW },
  );
  assert.equal(decideTarget, "held:w-held", "Go to Decide must target held:w-held");
});

test("H2: hand-started workers on revisions 1 and 2 of the same promise stay on separate rows", () => {
  const s = status({
    promises: [
      promise("p-rev", "Versioned feature", { revision: 1, state: "in-progress" }),
      promise("p-rev", "Versioned feature v2", { revision: 2, state: "in-progress" }),
    ],
  });
  const v = view([
    {
      lane: L("ui"),
      members: [
        member(agent("w-r1", { labels: { profile: "Implement", "vs.promise-ref": "proposal:p-rev", "vs.promise-rev": "1" } })),
        member(agent("w-r2", { labels: { profile: "Implement", "vs.promise-ref": "proposal:p-rev", "vs.promise-rev": "2" } })),
      ],
    },
  ]);
  const tl = buildFeatureTimeline({ status: s, projectId: P, pending: [], views: [v], now: NOW });
  assert.equal(tl.shown.length, 2, `expected 2 separate revision rows, got ${JSON.stringify(tl.shown.map(r => ({ key: r.key, agents: r.agentIds })))}`);
  const r1 = tl.shown.find(r => r.agentIds.includes("w-r1"));
  const r2 = tl.shown.find(r => r.agentIds.includes("w-r2"));
  assert.ok(r1 && r2);
  assert.notEqual(r1.key, r2.key);
  assert.match(r1.key, /@1$/);
  assert.match(r2.key, /@2$/);
  assert.deepEqual(r1.agentIds, ["w-r1"]);
  assert.deepEqual(r2.agentIds, ["w-r2"]);
});

test("H3: revision-1 history landing from yesterday never overwrites revision-2 landing today with distinct SHA", () => {
  const yesterday = NOW - 24 * HOUR_MS;
  const today = NOW - HOUR_MS;
  const s = status({
    promises: [
      promise("p-land", "Landed v2", {
        revision: 2,
        state: "landed",
        landedSha: "2222222222222222222222222222222222222222",
        landedAt: iso(today),
      }),
    ],
  });
  const res = buildFeatureTimelineTiming({
    status: s,
    projectId: P,
    pending: [],
    views: [view([{ lane: L("ui"), members: [] }])],
    now: NOW,
    history: {
      generatedAt: NOW,
      units: [
        {
          unit: "old-r1-unit",
          promiseId: "p-land",
          revision: 1,
          feature: "Landed v1",
          kind: "deliver",
          writerStartAt: yesterday - HOUR_MS,
          lastEventAt: yesterday,
          landedAt: yesterday,
          landedSha: "1111111111111111111111111111111111111111",
        },
      ],
    },
  });
  assert.equal(res.finishedToday, 1, `expected rev-2 today landing to count in finishedToday, got ${res.finishedToday}`);
  const row = res.finishedRows.find(r => r.key === "promise:p-land");
  assert.equal(row?.endedAt, today, "rev-2 landedAt today must not be overwritten by rev-1 yesterday history");
});

test("H4: reused worktree keeps separate runs (100->150 and 200->250) instead of collapsing to 100->250", async t => {
  const { root, agentsDir, teamsConfig } = mkHistorySandbox(t);
  const base = 1_800_000_000_000;
  const t1Start = base + 100_000;
  const t1Land = base + 150_000;
  const t2Start = base + 200_000;
  const t2Land = base + 250_000;

  writeJsonl(agentsDir, "rn-w1", [
    createdLine({ ts: t1Start, cwd: WT("reused-wt"), labels: { "vs.work-id": "w-run-1", "vs.controller-run": "run-1" } }),
    { seq: 1, ts: base + 140_000, type: "exit" },
  ], t1Land);
  writeJsonl(agentsDir, "rn-w2", [
    createdLine({ ts: t2Start, cwd: WT("reused-wt"), labels: { "vs.work-id": "w-run-2", "vs.controller-run": "run-2" } }),
    { seq: 1, ts: base + 240_000, type: "exit" },
  ], t2Land);

  const snap = await scanTimelineHistory({
    homeDir: root,
    rootDir: root,
    teamsConfig,
    project: P,
    nowFn: () => base + 300_000,
    gitLogFn: async () => [
      `${"a".repeat(40)}\0${Math.floor(t1Land / 1000)}\0Merge reused-wt: run 1 (@ui)`,
      `${"b".repeat(40)}\0${Math.floor(t2Land / 1000)}\0Merge reused-wt: run 2 (@ui)`,
    ].join("\n"),
  });

  assert.equal(snap.units.length, 2, `expected 2 separate landings for reused worktree, got ${JSON.stringify(snap.units)}`);
  const u1 = snap.units.find(u => u.workId === "w-run-1");
  const u2 = snap.units.find(u => u.workId === "w-run-2");
  assert.ok(u1 && u2);
  assert.equal(u1.writerStartAt, t1Start);
  assert.equal(u1.landedAt, t1Land);
  assert.equal(u1.landedSha, "a".repeat(40));
  assert.equal(u2.writerStartAt, t2Start);
  assert.equal(u2.landedAt, t2Land);
  assert.equal(u2.landedSha, "b".repeat(40));
});

test("H5: Go to Decide opens exact ask ID (never reviewer-ask appearing first) and opens heading when target closed", () => {
  const v = view([{
    lane: L("ui"),
    members: [
      member(agent("r-rev", { labels: { profile: "Review" } }), { agentType: "review" }),
      member(agent("w-writer", { labels: { profile: "Implement" } })),
    ],
  }]);
  const openDecisions = [
    { id: "reviewer-ask", squad: P, asker: { id: "r-rev", title: "Reviewer", live: true }, askerId: "r-rev" },
    { id: "writer-ask", squad: P, asker: { id: "w-writer", title: "Writer", live: true }, askerId: "w-writer" },
  ];
  const resolved = resolveTimelineDecideTarget(
    { askId: "w-writer", key: "work:w1", agentIds: ["r-rev", "w-writer"] },
    { project: P, openDecisions, pending: [], work: [], view: v, now: NOW },
  );
  assert.equal(resolved, "writer-ask", "must open writer-ask even when reviewer-ask appears first in feed order");

  const resolvedByExactId = resolveTimelineDecideTarget(
    { askId: "writer-ask", key: "work:w1", agentIds: ["r-rev", "w-writer"] },
    { project: P, openDecisions, pending: [], work: [], view: v, now: NOW },
  );
  assert.equal(resolvedByExactId, "writer-ask");

  // Exact target closed: must open Decide heading (undefined), never fall through to reviewer-ask.
  const afterClose = resolveTimelineDecideTarget(
    { askId: "w-writer", key: "work:w1", agentIds: ["r-rev", "w-writer"] },
    { project: P, openDecisions: [openDecisions[0]], pending: [], work: [], view: v, now: NOW },
  );
  assert.equal(afterClose, undefined, "when the exact target has closed, must open Decide heading (undefined)");

  // Opaque ask IDs (even prefix-like ones) match verbatim without parsing or rebuilding.
  const opaqueId = "attention:opaque-v2-decision-99";
  const opaqueDecisions = [
    { id: opaqueId, squad: P, asker: { id: "w-writer", title: "Writer", live: true }, askerId: "w-writer" },
    ...openDecisions,
  ];
  assert.equal(
    resolveTimelineDecideTarget({ askId: opaqueId, key: "work:w1" }, { project: P, openDecisions: opaqueDecisions, pending: [], work: [], view: v, now: NOW }),
    opaqueId,
    "opaque decision id must pass through verbatim before any prefix handling",
  );
  assert.equal(
    resolveTimelineDecideTarget({ askId: opaqueId, key: "work:w1" }, { project: P, openDecisions: [openDecisions[0]], pending: [], work: [], view: v, now: NOW }),
    undefined,
    "closed opaque decision id must return undefined (open Decide heading)",
  );
});

test("M1: dependency on grouped w2 and work:w2 both resolve to work:w1", () => {
  const s = status({
    promises: [promise("p-m1", "Grouped dep target", { revision: 2, workIds: ["w1", "w2"] })],
    work: [
      { workId: "w1", project: P, lane: "ui", state: "active", promiseRef: "proposal:p-m1", authRevision: 2, nextAction: "Part 1", dispatch: { attempts: [{ agentId: "a1" }] } },
      { workId: "w2", project: P, lane: "ui", state: "active", promiseRef: "proposal:p-m1", authRevision: 2, nextAction: "Part 2", dispatch: { attempts: [{ agentId: "a2" }] } },
      { workId: "w-dep-bare", project: P, lane: "ui", state: "queued", nextAction: "Depends bare w2", dependencies: ["w2"] },
      { workId: "w-dep-prefixed", project: P, lane: "ui", state: "queued", nextAction: "Depends work:w2", dependencies: ["work:w2"] },
    ],
  });
  const v = view([{
    lane: L("ui"),
    members: [
      member(agent("a1", { labels: { profile: "Implement" } })),
      member(agent("a2", { labels: { profile: "Implement" } })),
    ],
  }]);
  const res = buildFeatureTimelineTiming({ status: s, projectId: P, pending: [], views: [v], now: NOW });
  assert.deepEqual(res.rows["work:w-dep-bare"].dependsOn, ["work:w1"]);
  assert.deepEqual(res.rows["work:w-dep-prefixed"].dependsOn, ["work:w1"]);
});

test("Mixed: same promise with two revisions across work, workers, history, and dependencies", () => {
  const yesterday = NOW - 24 * HOUR_MS;
  const today = NOW - HOUR_MS;
  const s = status({
    promises: [
      promise("p-mix", "Mix v1", { revision: 1, state: "landed", landedSha: "1111111111111111111111111111111111111111", landedAt: iso(yesterday), workIds: ["w-r1"] }),
      promise("p-mix", "Mix v2", { revision: 2, state: "in-progress", workIds: ["w-r2"] }),
    ],
    work: [
      { workId: "w-r1", project: P, lane: "ui", state: "done", promiseRef: "proposal:p-mix", authRevision: 1, nextAction: "Done v1", publish: { state: "published", sha: "1111111111111111111111111111111111111111", finishedAt: iso(yesterday) } },
      { workId: "w-r2", project: P, lane: "ui", state: "active", promiseRef: "proposal:p-mix", authRevision: 2, nextAction: "Active v2", dispatch: { attempts: [{ agentId: "a-r2" }] } },
      { workId: "w-after-r1", project: P, lane: "ui", state: "queued", nextAction: "After v1", dependencies: ["promise:p-mix@1"] },
      { workId: "w-after-r2", project: P, lane: "ui", state: "queued", nextAction: "After v2", dependencies: ["promise:p-mix@2"] },
    ],
  });
  const v = view([{
    lane: L("ui"),
    members: [
      member(agent("a-r2", { labels: { profile: "Implement", "vs.promise-ref": "proposal:p-mix", "vs.promise-rev": "2" } })),
      member(agent("a-hand-r1", { labels: { profile: "Implement", "vs.promise-ref": "proposal:p-mix", "vs.promise-rev": "1" } })),
    ],
  }]);
  const res = buildFeatureTimelineTiming({
    status: s,
    projectId: P,
    pending: [],
    views: [v],
    now: NOW,
    history: {
      generatedAt: NOW,
      units: [
        { unit: "u-r2", promiseId: "p-mix", revision: 2, feature: "Mix v2", kind: "deliver", writerStartAt: today - HOUR_MS, lastEventAt: today, landedAt: today, landedSha: "2222222222222222222222222222222222222222" },
      ],
    },
  });
  assert.equal(res.rows["work:w-r1"].endedAt, yesterday, "rev-1 done work must not pick up rev-2 history landedAt");
  assert.deepEqual(res.rows["work:w-after-r1"].dependsOn, ["promise:p-mix@1"], "rev-1 dep resolves to live rev-1 row, never rev-2");
  assert.deepEqual(res.rows["work:w-after-r2"].dependsOn, ["work:w-r2"], "rev-2 dep resolves to rev-2 row, never rev-1");
  const shownR2 = res.timeline.shown.find(r => r.key === "work:w-r2");
  assert.ok(shownR2);
  assert.equal(shownR2.agentIds.includes("a-hand-r1"), false, "rev-1 hand-started worker must not join rev-2 work row");
});

test("Mixed: two SHAs in one reused worktree with matching reviewers and one open run", async t => {
  const { root, agentsDir, teamsConfig } = mkHistorySandbox(t);
  const base = 1_800_000_000_000;
  writeJsonl(agentsDir, "rn-w1", [createdLine({ ts: base + 100_000, cwd: WT("shared-wt"), labels: { "vs.work-id": "w1", "vs.controller-run": "r1" } }), { seq: 1, ts: base + 130_000, type: "exit" }], base + 140_000);
  writeJsonl(agentsDir, "rn-rev1", [createdLine({ ts: base + 120_000, cwd: WT("shared-wt"), profile: "Review", labels: { "vs.work-id": "w1", "vs.controller-run": "r1" } }), { seq: 1, ts: base + 145_000, type: "exit" }], base + 145_000);
  writeJsonl(agentsDir, "rn-w2", [createdLine({ ts: base + 200_000, cwd: WT("shared-wt"), labels: { "vs.work-id": "w2", "vs.controller-run": "r2" } }), { seq: 1, ts: base + 230_000, type: "exit" }], base + 240_000);
  writeJsonl(agentsDir, "rn-rev2", [createdLine({ ts: base + 220_000, cwd: WT("shared-wt"), profile: "Review", labels: { "vs.work-id": "w2", "vs.controller-run": "r2" } }), { seq: 1, ts: base + 245_000, type: "exit" }], base + 245_000);
  writeJsonl(agentsDir, "rn-w3", [createdLine({ ts: base + 300_000, cwd: WT("shared-wt"), labels: { "vs.work-id": "w3", "vs.controller-run": "r3" } }), { seq: 1, ts: base + 310_000, type: "status" }], base + 310_000);

  const snap = await scanTimelineHistory({
    homeDir: root, rootDir: root, teamsConfig, project: P, nowFn: () => base + 400_000,
    gitLogFn: async () => [
      `${"1".repeat(40)}\0${Math.floor((base + 150_000) / 1000)}\0Merge shared-wt: first (@ui)`,
      `${"2".repeat(40)}\0${Math.floor((base + 250_000) / 1000)}\0Merge shared-wt: second (@ui)`,
    ].join("\n"),
  });

  assert.equal(snap.units.length, 3);
  const u1 = snap.units.find(u => u.workId === "w1");
  const u2 = snap.units.find(u => u.workId === "w2");
  const u3 = snap.units.find(u => u.workId === "w3");
  assert.deepEqual([u1.writerStartAt, u1.lastEventAt, u1.landedAt, u1.landedSha], [base + 100_000, base + 145_000, base + 150_000, "1".repeat(40)]);
  assert.deepEqual([u2.writerStartAt, u2.lastEventAt, u2.landedAt, u2.landedSha], [base + 200_000, base + 245_000, base + 250_000, "2".repeat(40)]);
  assert.deepEqual([u3.writerStartAt, u3.lastEventAt, u3.landedAt, u3.landedSha], [base + 300_000, base + 310_000, null, null]);
});

test("Mixed: two people asking on one row never picks one silently", () => {
  const v = view([{
    lane: L("ui"),
    members: [
      member(agent("p-a", { status: "idle", labels: { profile: "Implement", feature: "Two asks", "needs-you": "pick", "needs-you-reason": "Question A" } }), { attention: { tone: "needs-you", reason: "Question A" } }),
      member(agent("p-b", { status: "idle", labels: { profile: "Implement", feature: "Two asks", "needs-you": "pick", "needs-you-reason": "Question B" } }), { attention: { tone: "needs-you", reason: "Question B" } }),
    ],
  }]);
  const tl = buildFeatureTimeline({ status: status(), projectId: P, pending: [], views: [v], now: NOW });
  assert.equal(tl.shown.length, 1);
  const row = tl.shown[0];
  assert.equal(row.state, "needs-owner");
  assert.equal(row.actionableWorkId, null);
  assert.equal(row.actionableItems?.length, 2);
  assert.deepEqual(row.actionableItems?.map(i => i.id).sort(), ["p-a", "p-b"]);
  assert.equal(row.ask?.id, null, "must not silently put one agent id in ask.id when two people ask");
  assert.equal(typeof shellTl.resolveFeatureWorkId, "function");
  assert.equal(shellTl.resolveFeatureWorkId(row), null);

  const openDecisions = [
    { id: "ask-a", squad: P, asker: { id: "p-a", title: "A", live: true }, askerId: "p-a" },
    { id: "ask-b", squad: P, asker: { id: "p-b", title: "B", live: true }, askerId: "p-b" },
  ];
  // No silent choice when ambiguous:
  assert.equal(
    resolveTimelineDecideTarget({ key: row.key, agentIds: row.agentIds, ambiguous: true }, { project: P, openDecisions, pending: [], work: [], view: v, now: NOW }),
    undefined,
  );
  // Explicit choice opens the exact chosen ask:
  assert.equal(
    resolveTimelineDecideTarget({ askId: "p-b", key: row.key, agentIds: row.agentIds }, { project: P, openDecisions, pending: [], work: [], view: v, now: NOW }),
    "ask-b",
  );
});

test("Mixed: active plus two held items in one group never silently picks one for Hold or Decide", () => {
  const s = status({
    promises: [promise("p-2h", "Active plus two held", { revision: 2, workIds: ["w-act", "w-h1", "w-h2"] })],
    work: [
      { workId: "w-act", project: P, lane: "ui", state: "active", promiseRef: "proposal:p-2h", authRevision: 2, nextAction: "Act", dispatch: { attempts: [{ agentId: "a1" }] } },
      { workId: "w-h1", project: P, lane: "ui", state: "held", promiseRef: "proposal:p-2h", authRevision: 2, nextAction: "Held 1", heldAt: iso(NOW - 10_000), checkpoints: [{ ts: iso(NOW - 10_000), actor: "scheduler", summary: "Hold reason 1" }] },
      { workId: "w-h2", project: P, lane: "ui", state: "held", promiseRef: "proposal:p-2h", authRevision: 2, nextAction: "Held 2", heldAt: iso(NOW - 5_000), checkpoints: [{ ts: iso(NOW - 5_000), actor: "scheduler", summary: "Hold reason 2" }] },
    ],
  });
  const v = view([{ lane: L("ui"), members: [member(agent("a1", { labels: { profile: "Implement" } }))] }]);
  const tl = buildFeatureTimeline({ status: s, projectId: P, pending: [], views: [v], now: NOW });
  assert.equal(tl.shown.length, 1);
  const row = tl.shown[0];
  assert.equal(row.state, "needs-owner");
  assert.equal(row.actionableWorkId, null);
  assert.equal(row.actionableItems?.length, 2);
  assert.deepEqual(row.actionableItems?.map(i => i.id).sort(), ["w-h1", "w-h2"]);
  assert.equal(typeof shellTl.resolveFeatureWorkId, "function");
  assert.equal(shellTl.resolveFeatureWorkId(row), null);
  assert.equal(
    resolveTimelineDecideTarget({ key: row.key, ambiguous: true }, { project: P, openDecisions: [], pending: [], work: s.work, view: v, now: NOW }),
    undefined,
  );
  assert.equal(
    resolveTimelineDecideTarget({ kind: "held-work", workId: "w-h2", askId: "held:w-h2", key: row.key }, { project: P, openDecisions: [], pending: [], work: s.work, view: v, now: NOW }),
    "held:w-h2",
  );
});
