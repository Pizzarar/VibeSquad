import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildFeatureTimelineTiming,
  etWallTimeToUtcMs,
  formatAgoShort,
  formatDurationShort,
  formatEtHour,
  formatEtTime,
  formatProviderName,
  joinProviderNames,
  NO_GUESS_LABEL,
} from "../src/featureTimelineTiming.ts";
import { parseSchedulerStatus } from "../src/shellV2Logic.ts";

const makeView = (lanes = []) => ({
  team: { id: "vibesquad", name: "VibeSquad", lanes: lanes.map(l => ({ id: l.id, name: l.name })) },
  lanes: lanes.map(l => ({
    lane: { id: l.id, name: l.name },
    members: l.members ?? [],
  })),
});

test("ET formatting helpers format wall-clock times, hours, durations, and relative ages cleanly", () => {
  // 2026-12-22 8:36 PM EST = 2026-12-23T01:36:00Z
  const now = etWallTimeToUtcMs(2026, 12, 22, 20, 36, 0);
  assert.equal(formatEtTime(now), "8:36 PM");
  assert.equal(formatEtHour(etWallTimeToUtcMs(2026, 12, 22, 17, 0, 0)), "5 PM");
  assert.equal(formatEtHour(etWallTimeToUtcMs(2026, 12, 22, 0, 0, 0)), "12 AM");
  assert.equal(formatDurationShort(94 * 60_000), "1h 34m");
  assert.equal(formatDurationShort(52 * 60_000), "52 min");
  assert.equal(formatDurationShort(30_000), "< 1 min");
  assert.equal(formatAgoShort(now - 60_000, now), "1 min ago");
  assert.equal(formatAgoShort(now - 2 * 3600_000, now), "2h ago");
  assert.equal(formatAgoShort(now - 10_000, now), "just now");
});

test("provider name helpers normalize recorded families and never invent unknown names", () => {
  assert.equal(formatProviderName("claude"), "Claude");
  assert.equal(formatProviderName("anthropic-claude-4"), "Claude");
  assert.equal(formatProviderName("gemini"), "Gemini");
  assert.equal(formatProviderName("openai"), "GPT");
  assert.equal(formatProviderName("codex"), "GPT");
  assert.equal(formatProviderName("grok"), "Grok");
  assert.equal(formatProviderName(""), "");
  assert.equal(formatProviderName(null), "");
  assert.equal(joinProviderNames([]), "");
  assert.equal(joinProviderNames(["Gemini"]), "Gemini");
  assert.equal(joinProviderNames(["Claude", "Grok"]), "Claude and Grok");
  assert.equal(joinProviderNames(["Claude", "Grok", "GPT"]), "Claude, Grok and GPT");
});

test("buildFeatureTimelineTiming exposes recorded providers, checking phase, agent badges, and owner-readable finished rows", () => {
  const now = etWallTimeToUtcMs(2026, 12, 22, 20, 36, 0);
  const views = [
    makeView([
      {
        id: "ui",
        name: "UI Lane",
        members: [
          {
            kind: "worker",
            agentType: "review",
            agent: {
              id: "ag-rev",
              provider: "gemini",
              status: "running",
              updatedAt: new Date(now - 60_000).toISOString(),
              labels: { team: "vibesquad", lane: "ui", role: "worker", profile: "Review" },
            },
          },
          {
            kind: "worker",
            agentType: "code",
            agent: {
              id: "ag-w1",
              provider: "claude",
              status: "running",
              updatedAt: new Date(now - 60_000).toISOString(),
              labels: { team: "vibesquad", lane: "ui", role: "worker", profile: "Implement" },
            },
          },
          {
            kind: "worker",
            agentType: "code",
            agent: {
              id: "ag-w2",
              provider: "grok",
              status: "running",
              updatedAt: new Date(now - 60_000).toISOString(),
              labels: { team: "vibesquad", lane: "ui", role: "worker", profile: "Implement" },
            },
          },
        ],
      },
    ]),
  ];

  const status = {
    projects: { vibesquad: { waveNumber: 4 } },
    work: [
      {
        workId: "w-check",
        project: "vibesquad",
        lane: "ui",
        state: "active",
        nextAction: "Build page layout and station strip",
        dispatch: { attempts: [{ agentId: "ag-rev", ts: new Date(now - 2 * 3600_000).toISOString() }] },
      },
      {
        workId: "w-build",
        project: "vibesquad",
        lane: "ui",
        state: "active",
        nextAction: "Fix the drawer crash",
        dispatch: {
          attempts: [
            { agentId: "ag-w1", ts: new Date(now - 90 * 60_000).toISOString() },
            { agentId: "ag-w2", ts: new Date(now - 80 * 60_000).toISOString() },
          ],
        },
      },
      {
        workId: "w-no-provider",
        project: "vibesquad",
        lane: "ui",
        state: "active",
        nextAction: "Silent worker task",
      },
      {
        workId: "w-done-readable",
        project: "vibesquad",
        lane: "ui",
        state: "done",
        nextAction: "Project rail folder grouping",
        publish: { state: "published", finishedAt: new Date(etWallTimeToUtcMs(2026, 12, 22, 19, 20, 0)).toISOString() },
      },
      {
        workId: "w-done-raw",
        project: "vibesquad",
        lane: "ui",
        state: "done",
        nextAction: "work-9999",
        publish: { state: "published", finishedAt: new Date(etWallTimeToUtcMs(2026, 12, 22, 18, 0, 0)).toISOString() },
      },
    ],
  };

  const timing = buildFeatureTimelineTiming({ status, projectId: "vibesquad", pending: [], views, now });
  assert.deepEqual(timing.rows["work:w-check"].providers, ["Gemini"]);
  assert.equal(timing.rows["work:w-check"].isChecking, true);
  assert.equal(timing.rows["work:w-check"].agentBadges[0].role, "reviewer");
  assert.deepEqual(timing.rows["work:w-build"].providers, ["Claude", "Grok"]);
  assert.equal(timing.rows["work:w-build"].isChecking, false);
  assert.deepEqual(timing.rows["work:w-no-provider"].providers, []);
  assert.equal(timing.rows["work:w-check"].estimate.label, NO_GUESS_LABEL);
  // Raw work id is omitted from owner-readable finishedRows
  assert.deepEqual(timing.finishedRows.map(r => r.name), ["Project rail folder grouping"]);
  assert.equal(timing.finishedRows[0].liveWord, "Live since");
});

test("parseSchedulerStatus preserves promise dependencies/dependsOn and laneNext dependsOn", () => {
  const parsed = parseSchedulerStatus({
    projects: { vibesquad: { waveNumber: 4 } },
    work: [],
    promises: [
      { project: "vibesquad", lane: "ui", proposalId: "p-1", title: "Alpha", dependencies: ["w-base"], dependsOn: ["w-other"] },
    ],
    laneNext: {
      "vibesquad/ui": [{ id: "u-2", goal: "Station icon contrast pass", status: "todo", dependsOn: ["w-base"] }],
    },
  });
  assert.ok(parsed);
  assert.deepEqual(parsed.promises?.[0].dependencies, ["w-base"]);
  assert.deepEqual(parsed.promises?.[0].dependsOn, ["w-other"]);
  assert.deepEqual(parsed.laneNext?.["vibesquad/ui"]?.[0].dependsOn, ["w-base"]);
});

test("pending proposal keys with team and lane segments resolve dependencies and holdsUp", () => {
  const now = etWallTimeToUtcMs(2026, 12, 22, 20, 36, 0);
  const views = [makeView([{ id: "ui", name: "UI" }])];
  const status = {
    projects: { vibesquad: { waveNumber: 4 } },
    work: [
      { workId: "w-layout", project: "vibesquad", lane: "ui", state: "active", kind: "ui-quick", nextAction: "Build page layout" },
    ],
  };
  const pending = [
    {
      teamId: "vibesquad",
      laneId: "ui",
      authorizationState: "none",
      proposal: {
        id: "prop-compact",
        teamId: "vibesquad",
        laneId: "ui",
        title: "Compact Timeline Feature Cards",
        status: "open",
        dependsOn: ["w-layout"],
        promise: { kind: "ui-week", dependencies: ["w-layout"] },
      },
    },
  ];
  const timing = buildFeatureTimelineTiming({ status, projectId: "vibesquad", pending, views, now });
  const propKey = "proposal:vibesquad:ui:prop-compact";
  assert.deepEqual(timing.rows[propKey]?.dependsOn, ["work:w-layout"]);
  assert.deepEqual(timing.rows["work:w-layout"]?.holdsUp, [propKey]);
});

test("history endedAt updates finishedRows timestamp and sparse input stays honest", () => {
  const now = etWallTimeToUtcMs(2026, 12, 22, 20, 36, 0);
  const histEnd = etWallTimeToUtcMs(2026, 12, 22, 19, 20, 0);
  const views = [makeView([{ id: "ui", name: "UI" }])];
  const status = {
    projects: { vibesquad: { waveNumber: 4 } },
    work: [
      { workId: "w-1", project: "vibesquad", lane: "ui", state: "done", nextAction: "Header cleanup" },
      { workId: "w-2", project: "vibesquad", lane: "ui", state: "active", nextAction: "Open task" },
    ],
  };
  const timing = buildFeatureTimelineTiming({
    status,
    projectId: "vibesquad",
    pending: [],
    views,
    now,
    history: {
      generatedAt: now,
      units: [{ unit: "w-1", feature: "Header cleanup", kind: "ui", writerStartAt: histEnd - 30 * 60_000, lastEventAt: histEnd, landedAt: histEnd, landedSha: "abc1234" }],
    },
  });
  assert.equal(timing.finishedRows[0].endedAt, histEnd);
  assert.equal(timing.rows["work:w-2"].startedAt, null);
  assert.equal(timing.rows["work:w-2"].estimate.bucket, null);
  assert.equal(timing.rows["work:w-2"].estimate.label, NO_GUESS_LABEL);
});
