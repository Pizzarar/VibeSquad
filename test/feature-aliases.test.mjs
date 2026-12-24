import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { canonicalFeatureName, normalizeFeatureText, resolveCanonicalFeature } from "../server/feature-aliases.mjs";
import { callTool, createContext } from "../server/mcp/tools.mjs";
import { DEFAULT_PACK_PROFILES } from "../server/profiles.mjs";
import { groupFeatures } from "../src/featureGroups.ts";
import { confirmedBuiltNotLivePieces } from "../src/featureTimelineCalm.ts";
import { buildFeatureTimelineTiming } from "../src/featureTimelineTiming.ts";
import { verifiedIdentity } from "./helpers/agent-token.mjs";

const P = "vibesquad";
const now = Date.parse("2026-12-24T20:30:00Z");
const ago = (h) => now - h * 3_600_000;
const iso = (ms) => new Date(ms).toISOString();
const wt = (unit) => `/home/x/.vibesquad/worktrees/${P}/${unit}`;

const worker = (id, labels = {}, over = {}) => ({
  agent: {
    id,
    status: "running",
    title: null,
    createdAt: iso(ago(6)),
    updatedAt: iso(now),
    lastActivityAt: iso(now),
    labels: { profile: "Implement", ...labels },
    cwd: "/x",
    ...over,
  },
  kind: "worker",
  agentType: "implement",
  attention: null,
});

const reviewer = (id, labels = {}, over = {}) => ({
  ...worker(id, { profile: "Review", ...labels }, over),
  agentType: "review",
});

const work = (workId, state, over = {}) => ({ workId, project: P, lane: "core", state, ...over });
const promise = (id, title, over = {}) => ({ project: P, lane: "core", proposalId: id, title, revision: 1, state: "in-progress", workIds: [], ...over });
const plan = (id, status, over = {}) => ({ id, goal: `Goal ${id}`, status, ...over });
const hUnit = (name, over = {}) => ({
  unit: name,
  feature: null,
  kind: null,
  writerStartAt: ago(12),
  lastEventAt: ago(4),
  landedAt: null,
  landedSha: null,
  ...over,
});

function build({ projectId = P, members = [], lanes, history = [], historyMeta = {}, ...status } = {}) {
  const defs = lanes ?? [{ id: "core", name: "Core" }];
  const histObj = { generatedAt: now, units: history, ...historyMeta };
  const feed = {
    projectId,
    pending: [],
    now,
    status: { projects: {}, work: [], ...status, history: histObj },
    history: histObj,
    views: [{ team: { id: projectId, lanes: defs }, lanes: defs.map((lane, i) => ({ lane, members: i === 0 ? members : [] })) }],
  };
  const timing = buildFeatureTimelineTiming(feed);
  const out = groupFeatures(timing, feed);
  return { feed, timing, out };
}

test("alias matching ignores case, spacing, punctuation, supports '<known>: ...' only, and never fuzzy-guesses", () => {
  assert.equal(normalizeFeatureText("  Try/Ship + swarm roadmap, P1-P5 at hours pace! "), "try ship swarm roadmap p1 p5 at hours pace");
  assert.equal(resolveCanonicalFeature("vibesquad", "one  decide!"), "One Decide");
  assert.equal(resolveCanonicalFeature("VIBESQUAD", "DECIDE-INLINE"), "One Decide");
  assert.equal(resolveCanonicalFeature("vibesquad", "New look: Darkroom page"), "New look");
  assert.equal(resolveCanonicalFeature("vibesquad", "new   look:   anything else"), "New look");
  assert.equal(resolveCanonicalFeature("vibesquad", "One decide: follow up"), "One Decide");
  assert.equal(resolveCanonicalFeature("vibesquad", "Claude and gemini review each other's work"), "Claude and Gemini review each other");
  assert.equal(resolveCanonicalFeature("vibesquad", "Weird layer art: mascots, chrome and plain toggle"), "New look");

  // Unknown names and similar wording must not match.
  assert.equal(resolveCanonicalFeature("vibesquad", "New look 2"), null);
  assert.equal(resolveCanonicalFeature("vibesquad", "Timeline"), null);
  assert.equal(resolveCanonicalFeature("vibesquad", "Timeline page"), null);
  assert.equal(resolveCanonicalFeature("vibesquad", "Unknown feature: Darkroom page"), null);
  assert.equal(resolveCanonicalFeature("vibesquad", "One Chat revamp, week 1 (pilot @mod, reversible)"), null);

  // Per-project isolation.
  assert.equal(resolveCanonicalFeature("other-project", "Storage cleanup"), null);
  assert.equal(canonicalFeatureName("other-project", "Storage cleanup"), "Storage cleanup");
  assert.equal(canonicalFeatureName("vibesquad", "Storage cleanup"), "Cleanup");
});

test("screenshot fixture: 46 duplicate rows collapse to 16 canonical rows while preserving every piece title", () => {
  const screenshot1Planned = [
    "Clean chat column",
    "Feature waves build themselves",
    "Final walk of all pages",
    "Flaky mock browser tests",
    "Home and decide on real data",
    "New look: all pages together",
    "New look: Conference page",
    "New look: Darkroom page",
    "New look: every page walked",
    "New look: every page works to try",
    "New look: project rail, window frame and chat column",
    "New look: Storybook page",
    "New look: Usage and Release pages",
    "New vibesquad look from the final mock",
    "One Chat revamp, week 1 (pilot @mod, reversible)",
    "One Chat W2: whole VibeSquad project on One Chat",
    "Release works on real projects",
    "Revamp v2 — End-State & Tool Stations",
    "Review refused as mixed writer",
    "Timeline like the picture, features instead of lanes",
    "Try/Ship + swarm roadmap, P1-P5 at hours pace",
    "Try/Ship roadmap P1-P5 (One Chat)",
    "Usage and release pages in the new look",
    "Usage works on real data",
    "Weird layer art: mascots, chrome and plain toggle",
  ];
  const screenshot2BuiltNotLive = [
    "Automatic cleanup",
    "Chat stays put",
    "Chat with terminal and files",
    "Claude and gemini review each other",
    "Claude and gemini review each other's work",
    "Cleanup",
    "Decide inline",
    "Fewer false review waits",
    "Fewer needless review and spawn refusals",
    "Full-size chat with tools",
    "New look",
    "One chat with terminal and files",
    "One decide",
    "One decide page",
    "Review gate for mixed branches",
    "Storage cleanup",
    "Timeline order and honest status",
    "Timeline shows features",
    "Try first, review after",
    "VS Promise line: Try-first studio (conference 12-2...",
    "Wave promise binding",
  ];
  const allTitles = [...screenshot1Planned, ...screenshot2BuiltNotLive];
  assert.equal(allTitles.length, 46);

  // Build one distinct piece per screenshot row title (using exact titles as labels.feature / TASKS.json feature).
  const laneNext = allTitles.map((title, i) =>
    plan(`row-${i}`, i < screenshot1Planned.length ? "running" : "done", {
      feature: title,
      goal: `Piece for ${title}`,
    }),
  );
  // Add one open todo unit for each built row so finished-only units stay visible on the page.
  const members = screenshot2BuiltNotLive.map((title, i) =>
    worker(`w-built-${i}`, { feature: title, unit: `built-open-${i}` }, { status: "idle", cwd: wt(`built-open-${i}`), updatedAt: iso(ago(2)) }),
  );
  const { out } = build({
    members,
    laneNext: { [`${P}/core`]: laneNext },
  });

  // Before aliasing, each of the 46 distinct titles formed its own row (count distinct raw titles).
  const beforeCount = new Set(allTitles.map((t) => t.trim().toLowerCase())).size;
  const afterCount = out.groups.length;
  assert.equal(beforeCount, 46);
  assert.equal(afterCount, 16);

  const titles = new Set(out.groups.map((g) => g.title));
  for (const expected of [
    "New look",
    "One Decide",
    "Cleanup",
    "One chat that stays put",
    "One chat with terminal and files",
    "Claude and Gemini review each other",
    "Fewer needless review and spawn refusals",
    "Timeline Redux",
    "Feature waves build themselves",
    "Try/Ship + swarm roadmap, P1-P5 at hours pace",
    "Flaky mock browser tests",
    "One Chat revamp, week 1 (pilot @mod, reversible)",
    "One Chat W2: whole VibeSquad project on One Chat",
    "Revamp v2 — End-State & Tool Stations",
    "Try first, review after",
    "VS Promise line: Try-first studio (conference 12-2...",
  ]) {
    assert.ok(titles.has(expected), `missing merged row "${expected}" in ${JSON.stringify([...titles])}`);
  }

  // Every piece keeps its own title inside the merged row.
  const newLook = out.groups.find((g) => g.title === "New look");
  const nlPieceTitles = newLook.pieces.map((p) => p.title);
  assert.ok(nlPieceTitles.includes("Piece for New look: Darkroom page"));
  assert.ok(nlPieceTitles.includes("Piece for Final walk of all pages"));
  assert.ok(nlPieceTitles.includes("Piece for Weird layer art: mascots, chrome and plain toggle"));

  const cleanup = out.groups.find((g) => g.title === "Cleanup");
  const cleanupPieceTitles = cleanup.pieces.map((p) => p.title);
  assert.ok(cleanupPieceTitles.includes("Piece for Automatic cleanup"));
  assert.ok(cleanupPieceTitles.includes("Piece for Storage cleanup"));
  assert.ok(cleanupPieceTitles.includes("Piece for Cleanup"));
});

test("shared unit under two aliases is counted once, not twice", () => {
  const { out } = build({
    members: [
      worker("w1", { feature: "One decide", unit: "shared-decide" }, { cwd: wt("shared-decide") }),
      worker("w2", { feature: "Decide inline", unit: "shared-decide" }, { cwd: wt("shared-decide"), status: "idle" }),
    ],
  });
  assert.equal(out.groups.length, 1);
  assert.equal(out.groups[0].title, "One Decide");
  assert.equal(out.pieceTotal, 1);
  assert.deepEqual([...out.groups[0].pieces[0].agentIds].sort(), ["w1", "w2"]);
});

test("open promises keep their state and owner actions after merging across aliases", () => {
  const askWorker = {
    ...worker("w-ask", { feature: "Decide inline", unit: "u-ask", "vs.promise-ref": "proposal:p-one" }, { status: "idle", cwd: wt("u-ask") }),
    attention: { tone: "permission", reason: "Approve inline decide layout?" },
  };
  const { out } = build({
    promises: [
      promise("p-one", "One decide", { state: "in-progress", workIds: ["u-ask"] }),
      promise("p-two", "One decide page", { state: "awaiting-start" }),
    ],
    work: [
      work("u-held", "held", { heldAt: iso(ago(1)), nextAction: "Approve copy", promiseRef: "proposal:p-two", blockReason: "Check wording" }),
    ],
    members: [askWorker],
    history: [
      hUnit("u-old", { feature: "One decide", landedAt: ago(10), landedSha: "a".repeat(40), inRunningVersion: true }),
    ],
    historyMeta: { runningVersionState: "checked" },
  });
  assert.equal(out.groups.length, 1);
  assert.equal(out.groups[0].title, "One Decide");
  assert.equal(out.counts.waiting, 1);
  const actions = out.groups[0].pieces.flatMap((p) => p.actionableItems);
  assert.ok(actions.some((a) => a.id === "w-ask"), `expected w-ask action in ${JSON.stringify(actions)}`);
  assert.ok(actions.some((a) => a.id === "u-held"), `expected u-held action in ${JSON.stringify(actions)}`);
});

test("spawn_worker stores canonical feature name when known and accepts unknown names unchanged", async (t) => {
  const vsHome = mkdtempSync(join(tmpdir(), "vs-feat-alias-spawn-"));
  t.after(() => rmSync(vsHome, { recursive: true, force: true }));
  const teams = [
    {
      id: "vibesquad",
      name: "VibeSquad",
      paths: ["VibeSquad"],
      lanes: [{ id: "hub", name: "Hub", hub: true, paths: ["VibeSquad"] }],
    },
    {
      id: "other",
      name: "Other",
      paths: ["Other"],
      lanes: [{ id: "core", name: "Core", paths: ["Other"] }],
    },
  ];
  const makeCtx = (team, lane) => {
    const creates = [];
    let n = 0;
    const backend = {
      createAgent: async (req) => {
        creates.push(req);
        return { id: `rn-w${++n}`, title: req.config.title };
      },
      sendAgentPrompt: async () => {},
      fetchAgents: async () => ({ entries: [] }),
    };
    const ctx = createContext({
      env: { VIBESQUAD_HOME: vsHome },
      ...verifiedIdentity({ agentId: `rn-lead-${team}`, team, lane, role: "lead" }, { backend, teams }),
      cwd: vsHome,
      teams,
      loadProfiles: async () => DEFAULT_PACK_PROFILES,
      readCaps: async () => ({}),
      withBackend: async (_o, fn) => fn(backend),
      findLiveLeads: async () => [],
      writeLog: async () => {},
    });
    return { ctx, creates };
  };

  const vs = makeCtx("vibesquad", "hub");
  await callTool(vs.ctx, "spawn_worker", {
    title: "Hub1 · darkroom",
    profile: "Implement",
    prompt: "build darkroom",
    labels: { feature: "new look: Darkroom page" },
  });
  assert.equal(vs.creates[0].labels.feature, "New look");

  await callTool(vs.ctx, "spawn_worker", {
    title: "Hub2 · cleanup",
    profile: "Implement",
    prompt: "clean up",
    labels: { feature: "storage-cleanup!" },
  });
  assert.equal(vs.creates[1].labels.feature, "Cleanup");

  // Unknown feature is accepted and stored verbatim (never refused).
  await callTool(vs.ctx, "spawn_worker", {
    title: "Hub3 · brand new",
    profile: "Implement",
    prompt: "try something new",
    labels: { feature: "Brand new feature" },
  });
  assert.equal(vs.creates[2].labels.feature, "Brand new feature");

  // Non-vibesquad project is unaffected.
  const other = makeCtx("other", "core");
  await callTool(other.ctx, "spawn_worker", {
    title: "Core1 · storage",
    profile: "Implement",
    prompt: "other project cleanup",
    labels: { feature: "Storage cleanup" },
  });
  assert.equal(other.creates[0].labels.feature, "Storage cleanup");
});

test("finished non-writers are not idle pieces; active/asking/errored non-writers still show", () => {
  const { out } = build({
    members: [
      // Finished standalone reviewer -> must NOT create a piece.
      reviewer("rev-idle", { feature: "Cleanup", unit: "rev-only" }, { status: "idle", cwd: wt("rev-only"), updatedAt: iso(ago(1)) }),
      // Multi-unit row with a loose finished reviewer -> only the writer piece shows.
      worker("w-a", { feature: "One Decide", unit: "u-a" }, { cwd: wt("u-a") }),
      worker("w-b", { feature: "One Decide", unit: "u-b" }, { cwd: wt("u-b") }),
      reviewer("rev-loose", { feature: "One Decide" }, { status: "idle", cwd: wt("rev-loose"), updatedAt: iso(ago(1)) }),
      // Running reviewer -> still shows.
      reviewer("rev-run", { feature: "Active review", unit: "rev-run-u" }, { status: "running", cwd: wt("rev-run-u") }),
      // Asking reviewer -> still shows.
      {
        ...reviewer("rev-ask", { feature: "Review question", unit: "rev-ask-u" }, { status: "idle", cwd: wt("rev-ask-u") }),
        attention: { tone: "permission", reason: "Check this?" },
      },
    ],
  });

  assert.equal(out.groups.some((g) => g.title === "Cleanup"), false, "finished standalone reviewer must not create a row");
  const decide = out.groups.find((g) => g.title === "One Decide");
  assert.ok(decide);
  assert.equal(decide.pieces.length, 2, "loose finished reviewer must not add a 3rd piece");
  assert.ok(decide.pieces.every((p) => p.state === "building"));
  assert.ok(out.groups.some((g) => g.title === "Active review"));
  assert.ok(out.groups.some((g) => g.title === "Review question"));
});

test("idle agents whose unit/branch/worktree landed take the landing state; genuinely abandoned work stays idle", () => {
  const { out } = build({
    members: [
      // Landed by branch label, live in running version -> live (NOT idle).
      worker("w-live", { feature: "Alpha", branch: "br-live" }, { status: "idle", cwd: wt("other-wt"), updatedAt: iso(ago(10)), lastActivityAt: iso(ago(10)) }),
      // Landed by worktree, NOT in running version (pending restart) -> built (NOT idle).
      worker("w-pend", { feature: "Beta" }, { status: "idle", cwd: wt("wt-pend"), updatedAt: iso(ago(10)), lastActivityAt: iso(ago(10)) }),
      // Label bookkeeping bumped updatedAt past landing, but labelOnly proves work ended before landing -> live.
      worker("w-label", { feature: "Gamma", unit: "u-label" }, { status: "idle", cwd: wt("u-label"), updatedAt: iso(ago(1)), lastActivityAt: iso(ago(1)) }),
      // Real writer activity strictly after landing -> genuinely abandoned work, stays idle.
      worker("w-after", { feature: "Delta", unit: "u-after" }, { status: "idle", cwd: wt("u-after"), updatedAt: iso(ago(1)), lastActivityAt: iso(ago(1)) }),
      // No landing, no done work -> genuinely abandoned work, stays idle.
      worker("w-abandoned", { feature: "Epsilon", unit: "u-abandoned" }, { status: "idle", cwd: wt("u-abandoned"), updatedAt: iso(ago(2)), lastActivityAt: iso(ago(2)) }),
    ],
    history: [
      hUnit("br-live", { feature: "Alpha", landedAt: ago(5), landedSha: "1".repeat(40), inRunningVersion: true }),
      hUnit("wt-pend", { feature: "Beta", landedAt: ago(5), landedSha: "2".repeat(40), inRunningVersion: false }),
      hUnit("u-label", { feature: "Gamma", landedAt: ago(5), landedSha: "3".repeat(40), inRunningVersion: true }),
      hUnit("u-after", { feature: "Delta", landedAt: ago(5), landedSha: "4".repeat(40), inRunningVersion: true }),
    ],
    historyMeta: {
      runningVersionState: "checked",
      labelOnly: [{ agentId: "w-label", workAt: ago(6), seenAt: ago(0.5) }],
    },
  });

  const all = [...out.groups, ...out.live];
  const stateOf = (title) => all.find((g) => g.title === title)?.pieces.map((p) => p.state);
  assert.deepEqual(stateOf("Alpha"), ["live"]);
  assert.deepEqual(stateOf("Beta"), ["built"]);
  assert.deepEqual(stateOf("Gamma"), ["live"]);
  assert.deepEqual(stateOf("Delta"), ["idle"]);
  assert.deepEqual(stateOf("Epsilon"), ["idle"]);
});

test("direct sha/branch/workId matching fixes false built-not-live while preserving honest unknown states", () => {
  const sha = "a".repeat(40);
  const { feed, timing, out } = build({
    work: [
      // Done work item whose landing is in history under its branch name with matching workId and landedSha.
      work("w-matched", "done", { nextAction: "Matched by workId", landedSha: sha }),
      // Done work item whose landing is in history with matching landedSha (different unit name, no workId on history).
      work("w-sha", "done", { nextAction: "Matched by sha", landing: { sha: "b".repeat(40) } }),
      // Done work item with NO landing in history -> still genuinely built, not live.
      work("w-unlanded", "done", { nextAction: "Really unlanded" }),
      // Landed work item with unknown running version -> stays built (never claims live!).
      work("w-unk", "done", { nextAction: "Unknown running", landedSha: "c".repeat(40) }),
    ],
    history: [
      hUnit("branch-foo", { workId: "w-matched", landedAt: ago(8), landedSha: sha, inRunningVersion: true }),
      hUnit("branch-bar", { landedAt: ago(8), landedSha: "b".repeat(40), inRunningVersion: true }),
      hUnit("branch-unk", { workId: "w-unk", landedAt: ago(8), landedSha: "c".repeat(40), inRunningVersion: "unknown" }),
    ],
    historyMeta: { runningVersionState: "checked" },
  });

  const all = [...out.groups, ...out.live];
  assert.deepEqual(all.find((g) => g.title === "Matched by workId")?.pieces.map((p) => p.state), ["live"]);
  assert.deepEqual(all.find((g) => g.title === "Matched by sha")?.pieces.map((p) => p.state), ["live"]);
  assert.deepEqual(all.find((g) => g.title === "Really unlanded")?.pieces.map((p) => p.state), ["built"]);
  assert.deepEqual(all.find((g) => g.title === "Unknown running")?.pieces.map((p) => p.state), ["built"]);

  // confirmedBuiltNotLivePieces must only report "Really unlanded", not the directly matched landings.
  const confirmed = confirmedBuiltNotLivePieces(out.groups, timing, feed);
  assert.deepEqual(confirmed.map((p) => p.title), ["Really unlanded"]);
});

test("reused branch name never marks a newer work item live from another unit's history landing", () => {
  const { out } = build({
    laneFeatureUnits: {
      [`${P}/core`]: [plan("w-new", "done", { feature: "Chat", branch: "hub-chat-across-handoffs" })],
    },
    work: [
      work("w-new", "done", {
        nextAction: "New chat handoff fix",
        publish: { state: "published", sha: "2".repeat(40) },
      }),
    ],
    history: [
      hUnit("hub-chat-across-handoffs", {
        workId: "w-old",
        landedAt: ago(8),
        landedSha: "1".repeat(40),
        inRunningVersion: true,
      }),
    ],
    historyMeta: { runningVersionState: "checked" },
  });

  const all = [...out.groups, ...out.live];
  const piece = all.flatMap((g) => g.pieces).find((p) => p.title.includes("New chat handoff fix") || p.key.includes("w-new"));
  assert.ok(piece, "expected piece for w-new");
  assert.equal(piece.state, "built", "must not infer live from an older unit's landing on a reused branch");
  assert.equal(out.live.length, 0);
});
