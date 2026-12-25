// Equivalence test against the pre-perf baseline commit a93448b75.
// Runs feature-groups and feature-timeline-timing fixtures through variants
// (base, upper, short, shared-prefix, duplicate, reversed, null-entries, garbage-hashes, blank-unit),
// plus buildTeamViews (aliases + cross-team members), attentionItems (duplicate lane id/alias first-wins),
// and rosterByLowerId (case-insensitive first-wins), comparing SHA-256 hashes of canonical JSON
// against test/fixtures/hub544-equivalence-golden.json.
//
// How to regenerate the golden snapshot (ALWAYS from a93448b75 code, NEVER from the new code):
//   BASE=$(vs scratch create hub544-golden)/base-a93448b75
//   mkdir -p "$BASE" && git archive a93448b75 src server runner package.json teams.example.json | tar -x -C "$BASE"
//   ln -s "$PWD/node_modules" "$BASE/node_modules"
//   HUB544_GEN_BASE="$BASE" node test/hub544-equivalence.test.mjs
//
// Do NOT run HUB544_GEN_BASE against HEAD.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";

const root = resolve(import.meta.dirname, "..");
const goldenPath = resolve(root, "test/fixtures/hub544-equivalence-golden.json");
const genBase = process.env.HUB544_GEN_BASE ? resolve(process.env.HUB544_GEN_BASE) : null;
const testRoot = process.env.HUB544_TEST_ROOT ? resolve(process.env.HUB544_TEST_ROOT) : null;
const modRoot = genBase ?? testRoot ?? root;

const importMod = (rel) => import(pathToFileURL(resolve(modRoot, rel)).href);

const { buildFeatureTimelineTiming, etWallTimeToUtcMs, HOUR_MS } = await importMod("src/featureTimelineTiming.ts");
const { groupFeatures } = await importMod("src/featureGroups.ts");
const { buildTeamViews, attentionOf, countsAsNeedsYou } = await importMod("src/teams.ts");
const { attentionItems, needsYouCount } = await importMod("src/attentionItems.ts");

function canonicalJson(value) {
  if (value === undefined) return "undefined";
  if (value === null || typeof value !== "object") {
    if (typeof value === "number" && !Number.isFinite(value)) return JSON.stringify(String(value));
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
}

function hashValue(value) {
  return createHash("sha256").update(canonicalJson(value)).digest("hex").slice(0, 24);
}

const clone = (v) => (v === undefined ? undefined : structuredClone(v));

const P = "site";
const now = etWallTimeToUtcMs(2026, 12, 22, 18, 0, 0);
const agoH = (h) => now - h * HOUR_MS;
const agoM = (m) => now - m * 60_000;
const iso = (ms) => new Date(ms).toISOString();
const wt = (unit, proj = P) => `/home/x/.vibesquad/worktrees/${proj}/${unit}`;
const worker = (id, labels = {}, over = {}) => ({
  agent: { id, status: "running", title: null, createdAt: iso(agoH(5)), updatedAt: iso(now), labels: { profile: "Implement", ...labels }, cwd: "/x", ...over },
  kind: "worker", agentType: "implement", attention: null,
});
const work = (workId, state, over = {}) => ({ workId, project: P, lane: "core", state, ...over });
const promise = (proposalId, title, over = {}) => ({ project: P, lane: "core", proposalId, title, revision: 1, state: "in-progress", workIds: [], ...over });
const hUnit = (unit, over = {}) => ({ unit, feature: null, kind: null, writerStartAt: agoH(9), lastEventAt: agoH(3), landedAt: null, landedSha: null, ...over });

function makeFeed({ members = [], lanes, history = [], pending = [], projectId = P, ...status } = {}) {
  const defs = lanes ?? [{ id: "core", name: "Core" }];
  return {
    projectId, pending, now,
    status: { projects: {}, work: [], ...status, history: { generatedAt: now, units: history } },
    history: { generatedAt: now, units: history },
    views: [{ team: { id: projectId, lanes: defs }, lanes: defs.map((lane, i) => ({ lane, members: i === 0 ? members : [] })) }],
  };
}

function fgFixtures() {
  const shaA = "abcdef1234567890abcdef1234567890abcdef12";
  const shaB = "1234567890abcdef1234567890abcdef12345678";
  const shaC = "fedcba9876543210fedcba9876543210fedcba98";
  return {
    "fg-empty": { status: null, projectId: P, pending: [], views: [], now, history: null },
    "fg-multi-wt": makeFeed({
      members: [
        worker("a", { feature: "New Timeline" }, { cwd: wt("tl-page") }),
        worker("b", { feature: " new  timeline " }, { cwd: wt("tl-group") }),
        worker("c", { feature: "New Timeline" }, { cwd: wt("tl-try"), status: "idle" }),
        { ...worker("r", { feature: "New Timeline", profile: "Review" }, { cwd: wt("tl-page") }), agentType: "review" },
      ],
      history: [
        hUnit("tl-page", { feature: "New Timeline" }),
        hUnit("tl-built", { feature: "New Timeline", builtAt: agoH(3) }),
        hUnit("tl-live", { feature: "new timeline", landedAt: agoH(30), landedSha: shaA, lastEventAt: agoH(31), writerStartAt: agoH(40) }),
        hUnit("tl-check", { feature: "New Timeline", nothingToLand: true }),
        hUnit("dark-mode", { feature: "Dark mode", landedAt: agoH(2), landedSha: shaB }),
      ],
    }),
    "fg-promise-works": makeFeed({
      promises: [
        promise("prop-1", "Pay by card", { workIds: ["card-form", "card-api"], landedSha: shaC }),
        promise("prop-2", "Old landed card", { state: "landed", landedSha: shaA, workIds: ["card-old"] }),
        promise("prop-3", "Awaiting work", { state: "awaiting-start", workIds: [] }),
      ],
      work: [
        work("card-form", "running", { nextAction: "Build the form", dispatch: { attempts: [{ ts: iso(agoH(1)), outcome: "written", agentId: "a" }] } }),
        work("card-api", "held", { promiseRef: "proposal:prop-1", heldAt: iso(agoH(1)), holdReason: "Need API key", dispatch: { attempts: [{ ts: iso(agoH(2)), outcome: "written", agentId: "b" }] } }),
        work("card-old", "done", { publish: { state: "published", sha: shaA, finishedAt: iso(agoH(4)) } }),
        work("q-1", "queued", { nextAction: "Queued follow-up" }),
      ],
      members: [
        worker("a", { unit: "card-form", "vs.promise-ref": "proposal:prop-1" }),
        worker("b", { unit: "card-api", "vs.promise-ref": "proposal:prop-1" }),
        worker("c", { feature: "Something else", "vs.promise-ref": "proposal:prop-2" }, { status: "idle" }),
      ],
      laneNext: { [`${P}/core`]: [{ id: "revamp-home", goal: "Revamp home", status: "todo" }, { id: "revamp-try", goal: "Revamp try", status: "todo" }] },
      history: [
        hUnit("card-old", { workId: "card-old", promiseId: "prop-2", revision: 1, landedAt: agoH(4), landedSha: shaA, feature: "Old landed card" }),
        hUnit("built-only", { feature: "Usage", builtAt: agoH(3), writerStartAt: agoH(5) }),
      ],
    }),
    "fg-blank-unit-and-empty-promise": makeFeed({
      promises: [
        promise("", "Nameless promise", { state: "landed", revision: 1, workIds: [] }),
        promise("prop-x", "Feature X", { state: "landed", revision: 2, workIds: ["wx"] }),
      ],
      work: [
        work("wx", "done", { authRevision: 2, publish: { state: "published", finishedAt: iso(agoH(3)) } }),
        work("w-open", "active", { nextAction: "Open work" }),
      ],
      members: [
        worker("idle-x", { "vs.promise-ref": "proposal:prop-x", "vs.promise-rev": "2", feature: "Feature X" }, { status: "idle", updatedAt: iso(agoH(2)), cwd: wt("u-x") }),
        worker("err-old", { feature: "Stale Blank" }, { status: "error", lastError: "boom", updatedAt: iso(agoH(100)), lastActivityAt: iso(agoH(100)), cwd: wt("u-stale") }),
      ],
      history: [
        hUnit("", { feature: "Blank Feature", builtAt: agoH(3), writerStartAt: agoH(6), lastEventAt: agoH(4) }),
        hUnit("   ", { feature: "Blank Feature", landedAt: agoH(8), landedSha: shaA, lastEventAt: agoH(9), writerStartAt: agoH(12) }),
        hUnit("", { feature: "Blank Check", nothingToLand: true }),
        hUnit("u-x", { promiseId: "", revision: 1, landedAt: agoH(5), landedSha: shaB, feature: "Feature X" }),
        hUnit("u-stale", { feature: "Stale Blank", landedAt: agoH(10), landedSha: shaC }),
      ],
    }),
  };
}

function timingFixtures() {
  const sha1 = "abcdef1234567890abcdef1234567890abcdef12";
  const sha2 = "abcdef1999999999999999999999999999999999";
  const sha3 = "1111111111111111111111111111111111111111";
  const doneSample = (id, kind, s, e, sha) =>
    work(id, "done", {
      kind,
      nextAction: `Ship ${id}`,
      dispatch: { attempts: [{ ts: iso(s), outcome: "written", agentId: `a-${id}`, runId: `run-${id}` }] },
      publish: { state: "published", finishedAt: iso(e), ...(sha ? { sha } : {}) },
    });
  return {
    "tm-samples-deps": makeFeed({
      work: [
        doneSample("d1", "deliver", agoH(10), agoH(9), sha1),
        doneSample("d2", "deliver", agoH(12), agoH(10.5)),
        doneSample("d3", "deliver", agoH(15), agoH(14)),
        doneSample("d4", "deliver", agoH(20), agoH(18)),
        doneSample("d5", "deliver", agoH(26), agoH(25), sha3),
        work("w-run", "active", {
          kind: "deliver", nextAction: "Active row",
          dispatch: { attempts: [{ outcome: "written", agentId: "ag-other", runId: "run-active" }] },
        }),
        work("w-stalled", "active", {
          kind: "deliver", nextAction: "Stalled row",
          dispatch: { attempts: [{ ts: iso(agoH(2)), outcome: "written", agentId: "ag-stall" }] },
        }),
        work("w-held", "held", {
          nextAction: "Held row", heldAt: iso(agoM(30)), holdReason: "Need choice",
          dependsOn: ["w-run", "missing-id", "w-held"],
        }),
      ],
      members: [
        worker("ag-other", { feature: "Active feat", unit: "w-run" }, { createdAt: iso(agoH(0.5)), updatedAt: iso(agoM(1)) }),
        worker("AgX", { feature: "Case peer" }, { createdAt: iso(agoH(4)), updatedAt: iso(agoM(1)) }),
        worker("agx", { feature: "Case peer" }, { createdAt: iso(agoH(1)), updatedAt: iso(agoM(1)) }),
        worker("ag-stall", { feature: "Stalled feat", unit: "w-stalled" }, { status: "running", updatedAt: iso(agoM(20)) }),
      ],
      laneNext: {
        [`${P}/core`]: [
          { id: "p-a", goal: "Plan A", status: "todo", dependsOn: ["w-run"] },
          { id: "p-b", goal: "Plan B", status: "todo", dependsOn: ["p-c"] },
          { id: "p-c", goal: "Plan C", status: "todo", dependsOn: ["p-b"] },
        ],
      },
      history: [
        hUnit("d1", { workId: "d1", landedAt: agoH(9), landedSha: sha1, writerStartAt: agoH(10), kind: "deliver", feature: "Ship d1" }),
        hUnit("d-hist", { workId: "d-hist", landedAt: agoH(7), landedSha: sha2, writerStartAt: agoH(8), kind: "deliver", feature: "Hist feat" }),
        hUnit("u-act", { agentId: "agx", runId: "run-active", writerStartAt: agoH(2.5), landedAt: null, feature: "Active feat" }),
        hUnit("u-meta", { unit: "p-a", writerStartAt: null, landedAt: null, kind: "deliver" }),
      ],
    }),
    "tm-identity-merge": makeFeed({
      promises: [
        promise("prop-m", "Merge feature", { revision: 2, state: "landed", landedSha: sha1, workIds: ["wm-1"], landedAt: iso(agoM(5)) }),
        promise("prop-m", "Merge feature old", { revision: 1, state: "landed", landedSha: sha3, workIds: ["wm-0"], landedAt: iso(agoH(30)) }),
      ],
      work: [
        work("wm-1", "done", { authRevision: 2, promiseRef: "proposal:prop-m", publish: { state: "published", sha: sha1, finishedAt: iso(agoH(2)) } }),
        work("wm-0", "done", { authRevision: 1, promiseRef: "proposal:prop-m", publish: { state: "published", sha: sha3, finishedAt: iso(agoH(30)) } }),
        work("wm-open", "active", { authRevision: 2, promiseRef: "proposal:prop-m", nextAction: "Reused wt", dispatch: { attempts: [{ ts: iso(agoM(40)), outcome: "written", agentId: "reused-w" }] } }),
      ],
      members: [
        worker("reused-w", { feature: "Merge feature", "vs.work-id": "wm-open" }, { cwd: wt("wm-1"), createdAt: iso(agoM(45)) }),
      ],
      history: [
        hUnit("wm-1", { workId: "wm-1", promiseId: "prop-m", revision: 2, landedAt: agoH(2), landedSha: sha1, writerStartAt: agoH(4), feature: "Merge feature" }),
        hUnit("wm-1", { workId: "wm-open", promiseId: "prop-m", revision: 2, landedAt: null, writerStartAt: agoM(43), agentId: "reused-w", feature: "Merge feature" }),
        hUnit("wm-0", { workId: "wm-0", promiseId: "prop-m", revision: 1, landedAt: agoH(30), landedSha: sha3, writerStartAt: agoH(32), feature: "Merge feature" }),
      ],
    }),
  };
}

function applyVariant(input, variant) {
  const f = clone(input);
  if (variant === "base") return f;
  const rev = (a) => (Array.isArray(a) ? [...a].reverse() : a);
  const dup = (a) => (Array.isArray(a) ? [...a, ...a.map((x) => clone(x))] : a);
  const mapHist = (fn) => {
    if (f.history?.units) f.history.units = f.history.units.map(fn);
    if (f.status?.history?.units) f.status.history.units = f.status.history.units.map(fn);
  };
  const mapWork = (fn) => {
    if (f.status?.work) f.status.work = f.status.work.map(fn);
  };
  const mapProm = (fn) => {
    if (f.status?.promises) f.status.promises = f.status.promises.map(fn);
  };
  const mapMembers = (fn) => {
    for (const v of f.views ?? []) {
      for (const l of v.lanes ?? []) l.members = l.members.map(fn);
    }
  };
  if (variant === "upper") {
    const up = (s) => (typeof s === "string" ? s.toUpperCase() : s);
    mapHist((u) => (u ? { ...u, unit: up(u.unit), workId: up(u.workId), promiseId: up(u.promiseId), landedSha: up(u.landedSha), agentId: up(u.agentId), runId: up(u.runId), feature: up(u.feature) } : u));
    mapWork((w) => ({ ...w, workId: up(w.workId), promiseRef: up(w.promiseRef), publish: w.publish ? { ...w.publish, sha: up(w.publish.sha) } : w.publish }));
    mapProm((p) => ({ ...p, proposalId: up(p.proposalId), landedSha: up(p.landedSha), workIds: (p.workIds ?? []).map(up) }));
    mapMembers((m) => ({ ...m, agent: { ...m.agent, id: up(m.agent.id), labels: Object.fromEntries(Object.entries(m.agent.labels ?? {}).map(([k, v]) => [k, up(v)])) } }));
  } else if (variant === "short") {
    const sh = (s) => (typeof s === "string" && /^[0-9a-f]{10,40}$/i.test(s) ? s.slice(0, 7) : s);
    mapHist((u) => (u ? { ...u, landedSha: sh(u.landedSha) } : u));
    mapWork((w) => ({ ...w, publish: w.publish ? { ...w.publish, sha: sh(w.publish.sha) } : w.publish }));
    mapProm((p) => ({ ...p, landedSha: sh(p.landedSha) }));
  } else if (variant === "shared-prefix") {
    const pref = (s, i) => (typeof s === "string" && /^[0-9a-f]{7,40}$/i.test(s) ? `deadbee${String(i).padStart(3, "0")}${s.slice(10)}`.slice(0, s.length) : s);
    let i = 0;
    mapHist((u) => (u ? { ...u, landedSha: pref(u.landedSha, i++) } : u));
    mapWork((w) => ({ ...w, publish: w.publish ? { ...w.publish, sha: pref(w.publish.sha, i++) } : w.publish }));
    mapProm((p) => ({ ...p, landedSha: pref(p.landedSha, i++) }));
  } else if (variant === "duplicate") {
    if (f.history?.units) f.history.units = dup(f.history.units);
    if (f.status?.history?.units) f.status.history.units = dup(f.status.history.units);
    if (f.status?.work) f.status.work = dup(f.status.work);
    if (f.status?.promises) f.status.promises = dup(f.status.promises);
    for (const v of f.views ?? []) for (const l of v.lanes ?? []) l.members = dup(l.members);
  } else if (variant === "reversed") {
    if (f.history?.units) f.history.units = rev(f.history.units);
    if (f.status?.history?.units) f.status.history.units = rev(f.status.history.units);
    if (f.status?.work) f.status.work = rev(f.status.work);
    if (f.status?.promises) f.status.promises = rev(f.status.promises);
    for (const v of f.views ?? []) for (const l of v.lanes ?? []) l.members = rev(l.members);
  } else if (variant === "null-entries") {
    if (f.history?.units) f.history.units = [null, ...f.history.units, undefined, null];
    if (f.status?.history?.units) f.status.history.units = [null, ...f.status.history.units, undefined, null];
    if (f.status?.laneNext) {
      for (const k of Object.keys(f.status.laneNext)) f.status.laneNext[k] = [null, ...f.status.laneNext[k], null];
    }
  } else if (variant === "garbage-hashes") {
    const garbage = ["zzzzzzz", "not-a-sha", "123", "", "a".repeat(41), "0x1234567"];
    let gi = 0;
    const nextG = () => garbage[gi++ % garbage.length];
    mapHist((u) => (u ? { ...u, landedSha: nextG() } : u));
    mapWork((w) => ({ ...w, publish: w.publish ? { ...w.publish, sha: nextG() } : w.publish }));
    mapProm((p) => ({ ...p, landedSha: nextG() }));
  } else if (variant === "blank-unit") {
    mapHist((u, idx) => (u ? { ...u, unit: idx % 2 === 0 ? "" : "   ", promiseId: idx % 3 === 0 ? "" : u.promiseId } : u));
  }
  return f;
}

const VARIANTS = ["base", "upper", "short", "shared-prefix", "duplicate", "reversed", "null-entries", "garbage-hashes", "blank-unit"];

function computeTeamViewsCase() {
  const teamA = {
    id: "vibesquad", name: "VibeSquad",
    lanes: [
      { id: "desk", name: "Desk", aliases: ["DSK", "Control"] },
      { id: "bug-runner", name: "Bugs", kind: "bug", aliases: ["bug", "desk"] },
      { id: "extra", name: "Extra" },
    ],
  };
  const teamB = {
    id: "other-proj", name: "Other",
    lanes: [{ id: "desk", name: "Other Desk" }],
  };
  const mkM = (id, team, laneId, kind = "worker", extra = {}) => ({
    agent: { id, status: "running", labels: { lane: laneId, ...extra.labels }, ...extra.agent },
    kind, laneId, team, attention: attentionOf({ id, status: "running", labels: { lane: laneId, ...extra.labels }, ...extra.agent }),
  });
  const members = [
    mkM("lead-a", teamA, "desk", "lead"),
    mkM("w-alias", teamA, "DSK"),
    mkM("w-cross-primary", teamB, "desk"),
    mkM("w-cross-alias", teamB, "Control"),
    mkM("w-bug", teamA, "BUG"),
    mkM("w-other", teamA, "_other"),
    mkM("lead-b", teamB, "desk", "lead"),
  ];
  const views = buildTeamViews(members);
  return views.map((v) => ({
    teamId: v.team.id,
    lanes: v.lanes.map((l) => ({
      laneId: l.lane.id,
      memberIds: l.members.map((m) => m.agent.id),
      leadId: l.lead?.agent.id ?? null,
    })),
  })).filter((v) => v.lanes.some((l) => l.memberIds.length > 0));
}

function computeAttentionDupCase() {
  const mkErr = (id, team, laneId) => {
    const a = { id, status: "error", title: `Err ${id}`, labels: {} };
    return { agent: a, kind: "worker", team, laneId, attention: attentionOf(a) };
  };
  // First lane is hidden, second lane has same id (case-insensitive) and is visible -> first lane MUST win (hidden).
  const teamHiddenFirst = {
    id: "p1", name: "P1",
    lanes: [
      { id: "Dup", hidden: true, aliases: ["SharedAlias"] },
      { id: "dup", hidden: false },
      { id: "other", aliases: ["sharedalias"], hidden: false },
    ],
  };
  // First lane is visible, second lane has same id/alias and is hidden -> first lane MUST win (visible).
  const teamVisibleFirst = {
    id: "p2", name: "P2",
    lanes: [
      { id: "Dup", hidden: false, aliases: ["SharedAlias"] },
      { id: "dup", hidden: true },
      { id: "other", aliases: ["sharedalias"], hidden: true },
    ],
  };
  const m1 = mkErr("h1", teamHiddenFirst, "DUP");
  const m2 = mkErr("h2", teamHiddenFirst, "sharedalias");
  const m3 = mkErr("v1", teamVisibleFirst, "DUP");
  const m4 = mkErr("v2", teamVisibleFirst, "sharedalias");
  return {
    hiddenFirstIds: attentionItems([m1, m2]).map((i) => i.id),
    hiddenFirstCount: needsYouCount([m1, m2]),
    visibleFirstIds: attentionItems([m3, m4]).map((i) => i.id),
    visibleFirstCount: needsYouCount([m3, m4]),
    countsAs: [m1, m2, m3, m4].map((m) => countsAsNeedsYou(m)),
  };
}

function computeAllCases() {
  const out = {};
  for (const [name, input] of Object.entries(fgFixtures())) {
    for (const variant of VARIANTS) {
      const feed = applyVariant(input, variant);
      const timing = buildFeatureTimelineTiming(feed);
      // featureGroups.ts (unchanged since a93448b75) does not guard null entries in history.units;
      // still assert buildFeatureTimelineTiming matches a93448b75 on the null-entries variant.
      if (variant === "null-entries") {
        out[`${name}__${variant}`] = hashValue({ timing });
      } else {
        const groups = groupFeatures(timing, feed);
        out[`${name}__${variant}`] = hashValue({ timing, groups });
      }
    }
  }
  for (const [name, input] of Object.entries(timingFixtures())) {
    for (const variant of VARIANTS) {
      const feed = applyVariant(input, variant);
      const timing = buildFeatureTimelineTiming(feed);
      out[`${name}__${variant}`] = hashValue(timing);
    }
  }
  out["team-views__aliases-cross-team"] = hashValue(computeTeamViewsCase());
  out["attention__duplicate-lane-first-wins"] = hashValue(computeAttentionDupCase());
  return out;
}

if (genBase) {
  const snapshot = {
    generatedFrom: "a93448b75",
    cases: computeAllCases(),
  };
  writeFileSync(goldenPath, `${JSON.stringify(snapshot, null, 2)}\n`);
  console.log(`Wrote ${Object.keys(snapshot.cases).length} golden hashes to ${goldenPath}`);
  process.exit(0);
}

test("equivalence: feature-groups, feature-timeline-timing, buildTeamViews, and attentionItems match a93448b75 golden snapshot", () => {
  const golden = JSON.parse(readFileSync(goldenPath, "utf8"));
  assert.equal(golden.generatedFrom, "a93448b75");
  const actual = computeAllCases();
  const keys = Object.keys(golden.cases).sort();
  assert.deepEqual(Object.keys(actual).sort(), keys);
  const diffs = [];
  for (const k of keys) {
    if (actual[k] !== golden.cases[k]) diffs.push(`${k}: expected ${golden.cases[k]}, got ${actual[k]}`);
  }
  assert.deepEqual(diffs, [], `Golden mismatches against a93448b75:\n${diffs.join("\n")}`);
});

test("attentionItems cachedLaneMeta: first lane wins on duplicate lane ids and aliases", () => {
  const res = computeAttentionDupCase();
  assert.deepEqual(res.hiddenFirstIds, []);
  assert.equal(res.hiddenFirstCount, 0);
  assert.deepEqual(res.visibleFirstIds, ["v1", "v2"]);
  assert.equal(res.visibleFirstCount, 2);
});

test("rosterByLowerId: first agent id wins when ids differ only by case", () => {
  const feed = timingFixtures()["tm-samples-deps"];
  const res = buildFeatureTimelineTiming(feed);
  // AgX (createdAt agoH(4)) precedes agx (createdAt agoH(1)).
  // History unit u-act has writerStartAt agoH(2.5), which is >= AgX.createdAt (4h ago) and < agx.createdAt (1h ago).
  // So first-wins (AgX) accepts agoH(2.5) as startedAt; last-wins (agx) rejects it and falls back to ag-other.createdAt (0.5h ago).
  assert.equal(res.rows["work:w-run"].startedAt, agoH(2.5));
});

test("blank unit and empty proposalId behave as in a93448b75", () => {
  const feed = fgFixtures()["fg-blank-unit-and-empty-promise"];
  const timing = buildFeatureTimelineTiming(feed);
  // In a93448b75, history records with blank unit ("") are included in histByUnit, holdsNothing,
  // landingOfUnit, seed covered set, and builtUnits, so Blank Feature stays in timeline.quiet with `built`.
  const blankRow = timing.timeline.quiet.find((r) => r.name === "Blank Feature");
  assert.ok(blankRow, "Blank Feature with blank-unit history records must stay in timeline.quiet");
  assert.ok(blankRow.built, "Blank Feature must carry built timestamps from blank-unit history records");
});
