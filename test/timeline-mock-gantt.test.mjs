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
  plainOwnerReason,
} from "../src/featureTimelineTiming.ts";
import { buildFeatureTimeline } from "../src/featureTimelineLogic.ts";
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
  assert.equal(formatDurationShort(47.5 * 3_600_000), "47h 30m");
  assert.equal(formatDurationShort(65 * 3_600_000), "2 days");
  assert.equal(formatAgoShort(now - 60_000, now), "1 min ago");
  assert.equal(formatAgoShort(now - 2 * 3600_000, now), "2h ago");
  assert.equal(formatAgoShort(now - 10_000, now), "just now");
});

test("provider name helpers reuse roleSpawn providerName, dedupe aliases, and keep unknown fallback", () => {
  assert.equal(formatProviderName("claude"), "Claude");
  assert.equal(formatProviderName("antigravity-cli"), "Gemini");
  assert.equal(formatProviderName("Antigravity-cli"), "Gemini");
  assert.equal(formatProviderName("gemini"), "Gemini");
  assert.equal(formatProviderName("codex"), "Codex");
  assert.equal(formatProviderName("grok"), "Grok Build");
  assert.equal(formatProviderName("opencode-go"), "OpenCode Go");
  assert.equal(formatProviderName("opencode-xai"), "xAI API");
  assert.equal(formatProviderName("OpenCode Go"), "OpenCode Go");
  assert.equal(formatProviderName("xAI API"), "xAI API");
  assert.equal(formatProviderName("anthropic-claude-4"), "Anthropic-claude-4");
  assert.equal(formatProviderName("openai"), "Openai");
  assert.equal(formatProviderName("unknown-cli"), "Unknown-cli");
  assert.equal(formatProviderName(""), "");
  assert.equal(formatProviderName(null), "");
  assert.equal(joinProviderNames([]), "");
  assert.equal(joinProviderNames(["Gemini"]), "Gemini");
  assert.equal(joinProviderNames(["antigravity-cli", "gemini"]), "Gemini");
  assert.equal(joinProviderNames(["claude", "antigravity-cli", "codex"]), "Claude, Gemini and Codex");
  assert.equal(joinProviderNames(["Claude", "grok"]), "Claude and Grok Build");
  assert.equal(joinProviderNames(["Claude", "grok", "codex"]), "Claude, Grok Build and Codex");
  assert.equal(joinProviderNames(["opencode-go", "OpenCode Go"]), "OpenCode Go");
  assert.equal(joinProviderNames(["opencode-xai", "xAI API"]), "xAI API");
  assert.equal(joinProviderNames(["unknown-cli", "Unknown-cli"]), "Unknown-cli");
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
          {
            kind: "worker",
            agentType: "review",
            agent: {
              id: "ag-agy",
              provider: "antigravity-cli",
              status: "running",
              updatedAt: new Date(now - 60_000).toISOString(),
              labels: { team: "vibesquad", lane: "ui", role: "worker", profile: "Review" },
            },
          },
          {
            kind: "worker",
            agentType: "code",
            agent: {
              id: "ag-codex",
              provider: "codex",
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
        dispatch: {
          attempts: [
            { agentId: "ag-rev", ts: new Date(now - 2 * 3600_000).toISOString() },
            { agentId: "ag-agy", ts: new Date(now - 90 * 60_000).toISOString() },
          ],
        },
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
            { agentId: "ag-codex", ts: new Date(now - 70 * 60_000).toISOString() },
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
  assert.deepEqual(timing.rows["work:w-build"].providers, ["Claude", "Grok Build", "Codex"]);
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

test("plainOwnerReason turns raw scheduler codes into plain owner words", () => {
  assert.equal(
    plainOwnerReason("PROMISE_UNAUTHORIZED · the Promise has no owner authorization yet, so the wave unit could not start"),
    "Waiting for your OK before it can start",
  );
  assert.equal(plainOwnerReason("PROMISE_STALE · anything"), "The plan changed after your OK and needs a fresh OK");
  assert.equal(plainOwnerReason("RETRY_CAP · failed"), "It failed too many times and was paused");
  assert.equal(plainOwnerReason("SPAWN_UNCONFIRMED"), "The agent may not have started properly");
  assert.equal(plainOwnerReason("SPAWN_UNCONFIRMED", null, { oldLook: true }), "The worker may not have started cleanly", "the old look and phones keep their words");
  assert.equal(plainOwnerReason("CUSTOM_CODE · custom plain text"), "Custom plain text");
  assert.equal(plainOwnerReason("TOTALLY_UNKNOWN_CODE"), "Stopped without a plain explanation yet");
  assert.equal(plainOwnerReason("Worker stopped responding"), "Worker stopped responding");
  assert.equal(plainOwnerReason(""), "Nobody has picked it up again.");
  assert.equal(plainOwnerReason("No reason recorded"), "Nobody has picked it up again.");
  for (const code of [
    "PROMISE_UNAUTHORIZED",
    "PROMISE_STALE",
    "INTEGRATION_FOREIGN",
    "STALE_BRANCH",
    "RETRY_CAP",
    "ORPHANED",
    "DIRTY_CHECKOUT",
    "NON_FF",
    "RECEIPT_MISMATCH",
    "REVIEW_NOT_INDEPENDENT",
    "OPEN_FINDINGS",
    "SPAWN_UNCONFIRMED",
  ]) {
    const out = plainOwnerReason(`${code} · raw`);
    assert.ok(out.length > 0 && !out.includes(code), `raw code ${code} leaked in: ${out}`);
    assert.doesNotMatch(out, /branch|merg|worker/i, `${code} uses a code word: ${out}`);
  }
});

test("shared vs.promise-ref keeps distinct explicit labels.feature on their own rows and keeps reviewers on their builder's row", () => {
  const now = etWallTimeToUtcMs(2026, 12, 22, 22, 0, 0);
  const views = [
    makeView([
      { id: "hub", name: "Hub", members: [{ kind: "lead", agentType: "lead", agent: { id: "lead-1", status: "idle", labels: { team: "vibesquad", lane: "hub", role: "lead" } } }] },
      {
        id: "ui",
        name: "UI",
        members: [
          { kind: "worker", agentType: "implement", agent: { id: "b1", cwd: "/u/.vibesquad/worktrees/vibesquad/wt-1", status: "running", provider: "claude", labels: { team: "vibesquad", lane: "ui", role: "worker", profile: "Implement", feature: "Header polish", "vs.promise-ref": "proposal:prop-swarm" } } },
          { kind: "worker", agentType: "review", agent: { id: "r1", cwd: "/u/.vibesquad/worktrees/vibesquad/wt-1", status: "running", provider: "gemini", labels: { team: "vibesquad", lane: "ui", role: "worker", profile: "Review", feature: "Header polish", "vs.promise-ref": "proposal:prop-swarm" } } },
          { kind: "worker", agentType: "review", agent: { id: "r2", cwd: "/u/.vibesquad/worktrees/vibesquad/wt-2", status: "running", provider: "gemini", labels: { team: "vibesquad", lane: "ui", role: "worker", profile: "UX Review", feature: "Header polish", "vs.promise-ref": "proposal:prop-swarm" } } },
          { kind: "worker", agentType: "implement", agent: { id: "b2", cwd: "/u/.vibesquad/worktrees/vibesquad/wt-3", status: "running", provider: "claude", labels: { team: "vibesquad", lane: "ui", role: "worker", profile: "Implement", feature: "Filter bar", "vs.promise-ref": "proposal:prop-swarm" } } },
          { kind: "worker", agentType: "implement", agent: { id: "b3", cwd: "/u/.vibesquad/worktrees/vibesquad/wt-4", status: "running", provider: "grok", labels: { team: "vibesquad", lane: "ui", role: "worker", profile: "Implement", feature: "Empty state", "vs.promise-ref": "proposal:prop-swarm" } } },
          { kind: "worker", agentType: "implement", agent: { id: "b4", cwd: "/u/.vibesquad/worktrees/vibesquad/wt-5", status: "running", provider: "openai", labels: { team: "vibesquad", lane: "ui", role: "worker", profile: "Implement", feature: "Card spacing", "vs.promise-ref": "proposal:prop-swarm" } } },
          { kind: "worker", agentType: "implement", agent: { id: "b5", cwd: "/u/.vibesquad/worktrees/vibesquad/wt-6", status: "running", provider: "claude", labels: { team: "vibesquad", lane: "ui", role: "worker", profile: "Implement", feature: "Keyboard nav", "vs.promise-ref": "proposal:prop-swarm" } } },
          { kind: "worker", agentType: "implement", agent: { id: "b6", cwd: "/u/.vibesquad/worktrees/vibesquad/wt-7", status: "running", provider: "gemini", labels: { team: "vibesquad", lane: "ui", role: "worker", profile: "Implement", feature: "Footer bar", "vs.promise-ref": "proposal:prop-swarm" } } },
        ],
      },
    ]),
  ];
  const status = {
    projects: { vibesquad: { waveNumber: 4 } },
    work: [],
    promises: [
      { project: "vibesquad", lane: "ui", proposalId: "prop-swarm", title: "Umbrella swarm build", state: "awaiting-start", workIds: [] },
    ],
  };

  const tl = buildFeatureTimeline({ status, projectId: "vibesquad", pending: [], views, now });
  assert.equal(tl.shown.length, 6, `expected 6 feature rows, got ${tl.shown.map(r => r.name).join(", ")}`);
  assert.equal(tl.counts.now, 6);
  assert.equal(tl.approved.length, 0, "covered umbrella promise must not also appear in approved");
  const header = tl.shown.find(r => r.name === "Header polish");
  assert.ok(header);
  assert.deepEqual([...header.agentIds].sort(), ["b1", "r1", "r2"]);
});

test("H2: promise refusal is suppressed only by a recorded successor or newer revision, never by title match", () => {
  const now = etWallTimeToUtcMs(2026, 12, 22, 22, 0, 0);
  const tOld = new Date(now - 3600_000).toISOString();
  const tNew = new Date(now - 600_000).toISOString();
  const views = [
    makeView([
      {
        id: "lane-a",
        name: "Lane A",
        members: [
          { kind: "worker", agentType: "implement", agent: { id: "w-run", status: "running", provider: "claude", updatedAt: new Date(now - 60_000).toISOString(), labels: { team: "vibesquad", lane: "lane-a", role: "worker", profile: "Implement", feature: "Same title" } } },
          { kind: "worker", agentType: "implement", agent: { id: "w-rev2", status: "running", provider: "gemini", updatedAt: new Date(now - 60_000).toISOString(), labels: { team: "vibesquad", lane: "lane-a", role: "worker", profile: "Implement", "vs.promise-ref": "proposal:prop-ref" } } },
          { kind: "worker", agentType: "implement", agent: { id: "w-same-rev", status: "running", provider: "gemini", updatedAt: new Date(now - 60_000).toISOString(), labels: { team: "vibesquad", lane: "lane-a", role: "worker", profile: "Implement", "vs.promise-ref": "proposal:prop-same" } } },
        ],
      },
      { id: "lane-b", name: "Lane B", members: [] },
    ]),
  ];
  const status = {
    projects: { vibesquad: { waveNumber: 4 } },
    promises: [
      { project: "vibesquad", lane: "lane-a", proposalId: "prop-ref", title: "Ref-matched promise", revision: 2, state: "in-progress", workIds: [] },
      { project: "vibesquad", lane: "lane-a", proposalId: "prop-same", title: "Same rev promise", revision: 1, state: "in-progress", workIds: [] },
    ],
    work: [
      {
        workId: "wrk_title_only",
        project: "vibesquad",
        lane: "lane-b",
        state: "parked",
        promiseRef: null,
        nextAction: "Same title",
        parkedAt: tOld,
        retired: { outcome: "needs-owner", reason: "PROMISE_UNAUTHORIZED", ts: tOld },
      },
      {
        workId: "w-old-rev",
        project: "vibesquad",
        lane: "lane-a",
        state: "parked",
        promiseRef: "proposal:prop-ref",
        authRevision: 1,
        nextAction: "Old rev 1 wave unit",
        parkedAt: tOld,
        retired: { outcome: "needs-owner", reason: "PROMISE_STALE", ts: tOld },
      },
      {
        workId: "w-same-rev-stopped",
        project: "vibesquad",
        lane: "lane-a",
        state: "parked",
        promiseRef: "proposal:prop-same",
        authRevision: 1,
        nextAction: "Same rev 1 stopped unit",
        parkedAt: tOld,
        retired: { outcome: "needs-owner", reason: "PROMISE_STALE", ts: tOld },
      },
      {
        workId: "w-sup-old",
        project: "vibesquad",
        lane: "lane-b",
        state: "parked",
        promiseRef: null,
        nextAction: "Superseded explicitly",
        parkedAt: tOld,
        retired: { outcome: "needs-owner", reason: "PROMISE_UNAUTHORIZED", ts: tOld },
      },
      {
        workId: "w-sup-new",
        project: "vibesquad",
        lane: "lane-b",
        state: "active",
        supersedes: "w-sup-old",
        nextAction: "Explicit successor",
        dispatch: { attempts: [{ agentId: "w-run", ts: tNew }] },
      },
      {
        workId: "w-truly-stopped",
        project: "vibesquad",
        lane: "lane-b",
        state: "parked",
        promiseRef: null,
        nextAction: "Billing export",
        parkedAt: tOld,
        retired: { outcome: "needs-owner", reason: "PROMISE_UNAUTHORIZED", ts: tOld },
      },
      {
        workId: "w-retry-cap",
        project: "vibesquad",
        lane: "lane-b",
        state: "parked",
        promiseRef: null,
        nextAction: "Same title retry cap",
        parkedAt: tOld,
        retired: { outcome: "needs-owner", reason: "RETRY_CAP", ts: tOld },
      },
    ],
  };

  const timing = buildFeatureTimelineTiming({ status, projectId: "vibesquad", pending: [], views, now });
  const quietIds = timing.timeline.quiet.map(r => r.key);
  assert.equal(quietIds.includes("work:wrk_title_only"), true, "title-only match in another lane must NOT hide stopped PROMISE_UNAUTHORIZED");
  assert.equal(quietIds.includes("work:w-same-rev-stopped"), true, "same revision must NOT suppress PROMISE_STALE");
  assert.equal(quietIds.includes("work:w-old-rev"), false, "newer revision running promise supersedes old rev 1 PROMISE_STALE");
  assert.equal(quietIds.includes("work:w-sup-old"), false, "explicit supersedes work id hides old PROMISE_UNAUTHORIZED");
  assert.equal(quietIds.includes("work:w-truly-stopped"), true, "truly stopped feature must stay frozen");
  assert.equal(quietIds.includes("work:w-retry-cap"), true, "non-promise refusal must stay frozen");
  assert.deepEqual(timing.gaps.map(g => g.refId).sort(), [
    "work:w-retry-cap",
    "work:w-same-rev-stopped",
    "work:w-truly-stopped",
    "work:wrk_title_only",
  ]);
});
