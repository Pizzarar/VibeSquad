// Isolated client-side preview fixture for ?demo&floor-supervision.
// Zero React or server imports; never touches ~/.vibesquad or live stores.
// @ts-expect-error The shared JS module has no declarations.
import { ANTIGRAVITY_PROVIDER_ID, PROVIDERS } from "../server/provider-registry.mjs";
import type { PaseoAgent } from "./agentTypes.ts";
import { startOfTodayEtMs } from "./featureTimelineTiming.ts";
import type { SchedulerLaneNextUnit, SchedulerStatus, SchedulerWork, TimelineHistoryUnit } from "./shellV2Logic.ts";
import type { TimelinePromise } from "./timelinePromiseLogic.ts";

export const DEMO_FLOOR_SUPERVISION_PROJECT = "vibesquad";
const DEMO_LANE = "ui-bois";
const DEMO_WT_BASE = "/path/to/.vibesquad/worktrees/vibesquad/";

const MOVING_SPECS: ReadonlyArray<{
  unit: string;
  title: string;
  feature?: string;
  part?: string;
  kind?: string;
  tool: string;
  summary: string;
  minsAgo: number;
}> = [
  {
    unit: "floor-pack-bands",
    title: "Band fit and overflow guard",
    feature: "Floor Supervision",
    part: "prom-floor-pack/p1",
    kind: "feature",
    tool: "Edit",
    summary: "Measuring variable-height cards so Show more and the landed fold stay visible at 1440.",
    minsAgo: 3,
  },
  {
    unit: "floor-pack-groups",
    title: "Canonical promise grouping",
    feature: "Floor Supervision",
    part: "prom-floor-pack/p2",
    kind: "feature",
    tool: "Bash",
    summary: "Checking contiguous part runs so gaps and title-only matches stay separate.",
    minsAgo: 5,
  },
  {
    unit: "preview-entry-route",
    title: "Preview entry redirect",
    feature: "Branch Preview",
    kind: "feature",
    tool: "Edit",
    summary: "Emitting floor-supervision-preview.html into dist for direct preview links.",
    minsAgo: 7,
  },
  {
    unit: "inspector-source-links",
    title: "Inspector source evidence",
    feature: "Floor Inspector",
    kind: "feature",
    tool: "Read",
    summary: "Verifying each card opens its worker message and recorded outcome.",
    minsAgo: 9,
  },
  {
    unit: "map-height-budget",
    title: "Project Map height budget",
    feature: "Project Map",
    kind: "feature",
    tool: "Edit",
    summary: "Keeping the Project Map scrollable inside the remaining Floor height.",
    minsAgo: 11,
  },
  {
    unit: "mobile-stack-polish",
    title: "Phone band spacing polish",
    tool: "Bash",
    summary: "Checking 412px phone card stacking with zero horizontal overflow.",
    minsAgo: 13,
  },
  {
    unit: "reason-clamp-check",
    title: "Reason truncation toggle",
    tool: "Read",
    summary: "Confirming long reasons fold cleanly while short reasons stay plain text.",
    minsAgo: 15,
  },
];

const FROZEN_SPECS: ReadonlyArray<{
  unit: string;
  title: string;
  reason: string;
  kind?: string;
  feature?: string;
  state?: "blocked" | "parked";
  summary: string;
  minsAgo: number;
}> = [
  {
    unit: "staging-window-gate",
    title: "Staging preview rollout",
    kind: "milestone",
    feature: "Release Cut",
    reason: "Wait for the deployment window and confirmation from the staging operator before starting",
    summary: "Blocked on operator confirmation for the staging window.",
    minsAgo: 18,
  },
  {
    unit: "confirm-owner-cutover",
    title: "Confirm default Floor switch",
    kind: "milestone",
    state: "parked",
    reason: "AUTHORITY_REQUIRED",
    summary: "Waiting for owner approval before switching the default Floor view.",
    minsAgo: 22,
  },
  {
    unit: "legacy-badge-audit",
    title: "Retire unknown scope chips",
    kind: "feature",
    feature: "Floor Supervision",
    reason: "Waiting for UX review notes on hidden unknown metadata",
    summary: "Unknown scope chips are hidden; waiting for final UX sign-off.",
    minsAgo: 26,
  },
  {
    unit: "queue-rank-tiebreak",
    title: "Queue tie-breaker rule",
    feature: "Studio Scheduler",
    reason: "Blocked until priority order is confirmed for equal-age units",
    summary: "Needs lead decision on equal-age queue ordering.",
    minsAgo: 31,
  },
  {
    unit: "mobile-drawer-scroll",
    title: "Phone Inspector scroll lock",
    kind: "feature",
    feature: "Floor Inspector",
    reason: "Waiting for Safari touch-scroll check after header fix",
    summary: "Paused on phone Safari verification pass.",
    minsAgo: 35,
  },
  {
    unit: "map-legend-contrast",
    title: "Map status contrast check",
    feature: "Project Map",
    reason: "Waiting for light-theme contrast pass on blocked tiles",
    summary: "Needs contrast check in both themes.",
    minsAgo: 40,
  },
  {
    unit: "snapshot-diff-review",
    title: "Snapshot diff baseline",
    reason: "Blocked on baseline update from the earlier preview tip",
    summary: "Keeping earlier preview pinned until new diff is reviewed.",
    minsAgo: 44,
  },
  {
    unit: "lane-label-cleanup",
    title: "Lane label alignment",
    reason: "Waiting for upstream lane rename to merge first",
    summary: "Queued behind the lane rename PR.",
    minsAgo: 49,
  },
];

const LANDED_SPECS: ReadonlyArray<{
  unit: string;
  title: string;
  feature: string;
  sha: string;
  scope: "milestone" | "feature";
  outcomeTitle: string;
  outcomeDetail: string;
  minsAgo: number;
}> = [
  {
    unit: "floor-cap-fit",
    title: "Dense band fit fix",
    feature: "Floor Supervision",
    sha: "e8065587",
    scope: "milestone",
    outcomeTitle: "Walkthrough",
    outcomeDetail: "Bands shrink from measured card heights so Show more stays inside 1440.",
    minsAgo: 20,
  },
  {
    unit: "hide-scope-unrecorded",
    title: "Hide Scope unrecorded chips",
    feature: "Floor Supervision",
    sha: "d98300f4",
    scope: "feature",
    outcomeTitle: "Result",
    outcomeDetail: "Unknown scope chips are hidden while known scope chips remain visible.",
    minsAgo: 55,
  },
  {
    unit: "map-floor-height",
    title: "Project Map full height",
    feature: "Project Map",
    sha: "dc5213ea",
    scope: "feature",
    outcomeTitle: "Result",
    outcomeDetail: "Map fills the available Floor height with a clean Back to Floor link.",
    minsAgo: 95,
  },
];

const COMING_NEXT_SPECS: ReadonlyArray<{
  id: string;
  goal: string;
  feature?: string;
}> = [
  { id: "next-keyboard-band-nav", goal: "Add keyboard shortcuts between Floor bands", feature: "Floor Supervision" },
  { id: "next-saved-filter", goal: "Remember expanded group state per session", feature: "Floor Supervision" },
  { id: "next-map-pin-filter", goal: "Filter Project Map tiles by active lane", feature: "Project Map" },
  { id: "next-export-summary", goal: "Copy concise Floor summary for handoffs" },
  { id: "next-empty-copy", goal: "Polish empty band copy for fresh projects" },
  { id: "next-unlinked-ideas-p3", goal: "Part 3 of Saved Ideas Archive" },
];

function demoAgent(spec: {
  id: string;
  title: string;
  status: string;
  provider?: string;
  model?: string;
  cwd: string;
  at: string;
  lastMessage: string;
  labels: Record<string, string>;
  openToolName?: string | null;
  openToolSince?: number | null;
  archived?: boolean;
}): PaseoAgent {
  return {
    id: spec.id,
    provider: spec.provider ?? ANTIGRAVITY_PROVIDER_ID,
    model: spec.model ?? "gemini-4-neon-medium",
    title: spec.title,
    status: spec.status,
    cwd: spec.cwd,
    labels: spec.labels,
    updatedAt: spec.at,
    lastActivityAt: spec.at,
    lastMessage: spec.lastMessage,
    pendingPermissions: [],
    requiresAttention: false,
    openToolName: spec.openToolName ?? null,
    openToolSince: spec.openToolSince ?? null,
    openToolTimeoutMs: null,
    ...(spec.status === "running" ? { activeTurn: { turnId: `turn-${spec.id}`, startedAt: spec.at } } : {}),
    ...(spec.archived ? { archived: true, archivedAt: spec.at } : {}),
  } as unknown as PaseoAgent;
}

export function demoFloorSupervisionData(projectId: string, now = Date.now()): {
  status: SchedulerStatus;
  promises: TimelinePromise[];
  agents: PaseoAgent[];
} {
  if (projectId !== DEMO_FLOOR_SUPERVISION_PROJECT) {
    return {
      status: { projects: {}, work: [], promises: [], laneNext: {}, laneFeatureUnits: {}, laneBlocked: {}, history: null },
      promises: [],
      agents: [],
    };
  }

  const todayStart = startOfTodayEtMs(now);
  const iso = (ms: number) => new Date(ms).toISOString();
  const minAgo = (m: number) => now - m * 60_000;
  const todayMs = (m: number) => Math.max(todayStart + 1000, now - m * 60_000);

  const agents: PaseoAgent[] = [];
  const work: SchedulerWork[] = [];
  const historyUnits: TimelineHistoryUnit[] = [];
  const workRunning: Record<string, boolean | "unknown"> = {};
  const laneFeatureUnits: SchedulerLaneNextUnit[] = [];

  for (const spec of MOVING_SPECS) {
    const atMs = minAgo(spec.minsAgo);
    const at = iso(atMs);
    const agentId = `demo-fs-mv-${spec.unit}`;
    agents.push(demoAgent({
      id: agentId,
      title: `Implement - ${spec.title}`,
      status: "running",
      cwd: `${DEMO_WT_BASE}${spec.unit}`,
      at,
      lastMessage: spec.summary,
      openToolName: spec.tool,
      openToolSince: atMs - 45_000,
      labels: {
        team: projectId,
        lane: DEMO_LANE,
        role: "worker",
        profile: "implement",
        unit: spec.unit,
        "vs.parent": "demo-lead-ui-bois",
        ...(spec.feature ? { feature: spec.feature } : {}),
        ...(spec.part ? { part: spec.part } : {}),
      },
    }));
    work.push({
      workId: spec.unit,
      project: projectId,
      lane: DEMO_LANE,
      state: "active",
      ...(spec.kind ? { kind: spec.kind } : {}),
      nextAction: spec.title,
      createdAt: iso(atMs - 15 * 60_000),
      updatedAt: at,
      dispatch: { attempts: [{ ts: at, agentId, profile: "implement" }] },
    });
  }

  for (const spec of FROZEN_SPECS) {
    const atMs = minAgo(spec.minsAgo);
    const at = iso(atMs);
    const agentId = `demo-fs-fz-${spec.unit}`;
    agents.push(demoAgent({
      id: agentId,
      title: `Review - ${spec.title}`,
      status: "closed",
      provider: PROVIDERS.claude.id,
      model: "claude-sonnet-4-6",
      cwd: `${DEMO_WT_BASE}${spec.unit}`,
      at,
      lastMessage: spec.summary,
      archived: true,
      labels: {
        team: projectId,
        lane: DEMO_LANE,
        role: "worker",
        profile: "implement",
        unit: spec.unit,
        ...(spec.feature ? { feature: spec.feature } : {}),
      },
    }));
    work.push({
      workId: spec.unit,
      project: projectId,
      lane: DEMO_LANE,
      state: spec.state ?? "blocked",
      ...(spec.kind ? { kind: spec.kind } : {}),
      nextAction: spec.title,
      ...(spec.state === "parked"
        ? { parkedAt: at, retired: { outcome: "needs-owner", reason: spec.reason, reasonCode: spec.reason, ts: at } }
        : { blockReason: spec.reason }),
      createdAt: iso(atMs - 25 * 60_000),
      updatedAt: at,
      dispatch: { attempts: [{ ts: at, agentId, profile: "implement" }] },
    });
  }

  for (let p = 3; p <= 9; p++) {
    const unitId = `saved-ideas-sweep-p${p}`;
    const agentId = `demo-fs-si-${p}`;
    const atMs = minAgo(20 + p);
    const at = iso(atMs);
    agents.push(demoAgent({
      id: agentId,
      title: `Planner - saved idea ${p}`,
      status: "closed",
      cwd: `${DEMO_WT_BASE}${unitId}`,
      at,
      lastMessage: `Queued plan notes for saved idea ${p}: inspect constraints, write focused diff, and verify.`,
      archived: true,
      labels: {
        team: projectId,
        lane: DEMO_LANE,
        role: "worker",
        profile: "implement",
        part: `prom-saved-ideas/p${p}`,
      },
    }));
    work.push({
      workId: unitId,
      project: projectId,
      lane: DEMO_LANE,
      state: "queued",
      nextAction: `Part ${p} of Work through the saved ideas`,
      createdAt: iso(atMs - 10 * 60_000),
      updatedAt: at,
      dispatch: { attempts: [{ ts: at, agentId, profile: "implement" }] },
    });
  }

  for (const spec of LANDED_SPECS) {
    const landedAt = todayMs(spec.minsAgo);
    const at = iso(landedAt);
    work.push({
      workId: spec.unit,
      project: projectId,
      lane: DEMO_LANE,
      state: "done",
      kind: spec.scope,
      nextAction: spec.title,
      createdAt: iso(landedAt - 40 * 60_000),
      updatedAt: at,
      publish: { state: "published", sha: spec.sha, startedAt: iso(landedAt - 60_000), finishedAt: at },
    });
    workRunning[spec.unit] = true;
    historyUnits.push({
      unit: spec.unit,
      feature: spec.feature,
      kind: spec.scope,
      writerStartAt: landedAt - 35 * 60_000,
      lastEventAt: landedAt,
      landedAt,
      landedSha: spec.sha,
      inRunningVersion: true,
      workId: spec.unit,
    });
    laneFeatureUnits.push({
      id: spec.unit,
      goal: spec.title,
      status: "done",
      feature: spec.feature,
      commit: spec.sha,
      inRunningVersion: true,
      completion: {
        scope: spec.scope,
        outcomes: [{ title: spec.outcomeTitle, detail: spec.outcomeDetail }],
      },
    });
  }

  const laneNextUnits: SchedulerLaneNextUnit[] = COMING_NEXT_SPECS.map(spec => ({
    id: spec.id,
    goal: spec.goal,
    status: "todo",
    ...(spec.feature ? { feature: spec.feature } : {}),
  }));

  const promises: TimelinePromise[] = [
    {
      id: "prom-floor-pack",
      title: "Floor Supervision Pack",
      detail: "Dense band fit, canonical grouping, and source-backed inspection.",
      order: 1,
      updatedAt: iso(minAgo(3)),
      groups: [{ id: "g-core", title: "Core" }],
      parts: [
        { id: "p1", title: "Band fit and overflow guard", groupId: "g-core", image: null, pieces: [{ id: "pc1", text: "Measure variable heights", done: false }], ready: true, working: [{ agentId: "demo-fs-mv-floor-pack-bands", title: "Band fit and overflow guard" }] },
        { id: "p2", title: "Canonical promise grouping", groupId: "g-core", image: null, pieces: [{ id: "pc2", text: "Split gaps and distinct states", done: false }], ready: true, working: [{ agentId: "demo-fs-mv-floor-pack-groups", title: "Canonical promise grouping" }] },
        { id: "p3", title: "Preview smoke check", groupId: "g-core", image: null, pieces: [{ id: "pc3", text: "Verify on disposable preview", done: false }], ready: false, working: [] },
      ],
    },
    {
      id: "prom-saved-ideas",
      title: "Work through the saved ideas",
      detail: "Canonical parts for the saved ideas queue.",
      order: 2,
      updatedAt: iso(minAgo(20)),
      groups: [{ id: "g-ideas", title: "Ideas" }],
      parts: Array.from({ length: 9 }, (_, i) => ({
        id: `p${i + 1}`,
        title: `Saved idea ${i + 1}`,
        groupId: "g-ideas",
        image: null,
        pieces: [{ id: `pc${i + 1}`, text: `Saved idea ${i + 1}`, done: i === 0 }],
        ready: i === 1,
        working: [],
      })),
    },
  ];

  const status: SchedulerStatus = {
    projects: {
      [projectId]: {
        project: projectId,
        held: false,
        waveNumber: 4,
        today: { landed: LANDED_SPECS.length, hitsFixed: 2, decided: 1 },
      },
    },
    work,
    promises: promises.map(p => ({ project: projectId, lane: DEMO_LANE, proposalId: p.id, title: p.title, state: "active" })),
    laneNext: { [`${projectId}/${DEMO_LANE}`]: laneNextUnits },
    laneFeatureUnits: { [`${projectId}/${DEMO_LANE}`]: laneFeatureUnits },
    laneBlocked: {},
    history: {
      generatedAt: now,
      runningVersionState: "checked",
      workRunning,
      units: historyUnits,
    },
  };

  return { status, promises, agents };
}

export function demoFloorSupervisionAgents(now = Date.now()): PaseoAgent[] {
  return demoFloorSupervisionData(DEMO_FLOOR_SUPERVISION_PROJECT, now).agents;
}
