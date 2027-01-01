// desk-timeline-reader: schedulerStatus().promises[] lists authorized Promises, read-only; M3 (registry paths) and M4 (BOM teams.json).
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import * as scheduler from "../server/studio-scheduler.mjs";
import * as proposals from "../server/proposals.mjs";

const tmp = p => mkdtempSync(join(tmpdir(), p));
const proposal = { id: "p1", title: "Ship it", revision: 2, promise: { kind: "deliver", spendingLimit: { maxTokens: 5 }, deadlineAt: "2026-12-30T00:00:00Z" },
  buildAuthorization: { authorizedAt: "2026-12-20T00:00:00Z" } };
const read = (t, l) => ({ proposals: t === "site" && l === "art" ? [proposal, { id: "p0", title: "no promise" }] : t === "other" ? [{ ...proposal, id: "p9" }] : [] });

function setup(extra = {}, work = {}) {
  const dir = tmp("sched-promises-");
  if (Object.keys(work).length) {
    mkdirSync(join(dir, "studio-scheduler"), { recursive: true });
    writeFileSync(join(dir, "studio-scheduler", "state.json"), JSON.stringify({ projects: {}, work, events: [], opLog: {}, opOrder: [], pending: {} }));
  }
  const teamsConfig = { teams: [
    { id: "site", paths: [dir], lanes: [{ id: "art" }, { id: "web" }] },
    { id: "other", paths: [dir], lanes: [{ id: "art" }] },
  ] };
  return { homeDir: dir, rootDir: dir, teamsConfig, readProposalsFn: read,
    authorizePromiseFn: (t, l, id) => ({ authorized: true, revision: 2, kind: "deliver", spendingLimit: { maxTokens: 5 }, deadlineAt: proposal.promise.deadlineAt, proposal: { ...proposal, id } }), ...extra };
}

test("authorized promise with no work row is awaiting-start; no promise block, no entry", () => {
  const { promises, work } = scheduler.schedulerStatus(setup());
  assert.deepEqual(promises.find(x => x.proposalId === "p1"), { project: "site", lane: "art", proposalId: "p1", title: "Ship it", revision: 2,
    authorizedAt: "2026-12-20T00:00:00Z", kind: "deliver", spendingLimit: { maxTokens: 5 }, deadlineAt: "2026-12-30T00:00:00Z", state: "awaiting-start", workIds: [], unitIds: [] });
  assert.deepEqual(work, []);
  assert.equal(promises.some(x => x.proposalId === "p0"), false);
});

test("an open work row makes it in-progress with workIds; done and other-project rows do not count", () => {
  const work = { w1: { workId: "w1", project: "site", lane: "art", promiseRef: "proposal:p1", authRevision: 2, state: "active" },
    w2: { workId: "w2", project: "site", lane: "art", promiseRef: "proposal:p1", authRevision: 2, state: "done" },
    w3: { workId: "w3", project: "other", lane: "art", promiseRef: "proposal:p1", authRevision: 2, state: "active" } };
  const p = scheduler.schedulerStatus(setup({}, work)).promises.find(x => x.proposalId === "p1");
  assert.equal(p.state, "in-progress");
  assert.deepEqual(p.workIds, ["w1"]);
});

test("stale and revoked are not listed; unreadable or throwing store gives no entry and no throw", () => {
  for (const reason of ["revision_stale", "build_authorization_revoked"]) {
    assert.deepEqual(scheduler.schedulerStatus(setup({ authorizePromiseFn: () => ({ authorized: false, reason }) })).promises, []);
  }
  assert.deepEqual(scheduler.schedulerStatus(setup({ readProposalsFn: () => ({ unreadable: true, proposals: [] }) })).promises, []);
  assert.deepEqual(scheduler.schedulerStatus(setup({ readProposalsFn: () => { throw new Error("boom"); } })).promises, []);
});

test("project and lane filters apply", () => {
  const o = setup();
  assert.deepEqual(scheduler.schedulerStatus({ ...o, project: "other" }).promises.map(p => p.proposalId), ["p9"]);
  assert.deepEqual(scheduler.schedulerStatus({ ...o, project: "site", lane: "web" }).promises, []);
});

test("no synthetic work rows and no state write", () => {
  const o = setup();
  scheduler.schedulerStatus(o);
  assert.equal(existsSync(join(o.homeDir, "studio-scheduler", "state.json")), false);
  const o2 = setup({}, { w1: { workId: "w1", project: "site", lane: "art", state: "done" } });
  const f = join(o2.homeDir, "studio-scheduler", "state.json");
  const before = readFileSync(f, "utf8");
  assert.deepEqual(scheduler.schedulerStatus(o2).work.map(w => w.workId), ["w1"]);
  assert.equal(readFileSync(f, "utf8"), before);
});

test("M3: registry paths that is not an array skips that lane; the rest of the status returns", () => {
  const o = setup();
  const teamsConfig = { teams: [{ id: "site", lanes: [{ id: "art", paths: 23 }, { id: "web", paths: [o.rootDir] }] }] };
  const st = scheduler.schedulerStatus({ ...o, teamsConfig, readProposalsFn: (t, l) => ({ proposals: [{ ...proposal, id: `p-${l}` }] }) });
  assert.deepEqual(st.promises.map(p => p.lane), ["web"]);
});

test("disk-backed store with production authorization: stale and revoked excluded, valid included", () => {
  const dir = tmp("sched-promises-disk-");
  const owner = { kind: "owner", id: "owner" };
  const promise = { kind: "deliver", direction: "d", accountableLead: "lead", acceptanceScene: "s", completionCondition: "c", spendingLimit: { maxTokens: 5 }, deadlineAt: "2026-12-30T00:00:00Z" };
  const cfg = { teams: [{ id: "disk", lanes: [{ id: "main", path: dir }] }] };
  for (const id of ["ok", "stale", "revoked"]) {
    proposals.upsertProposal("disk", "main", { id, title: id, promise }, owner, dir, dir);
    proposals.authorizeProposalBuild("disk", "main", { proposalId: id, revision: 1 }, owner, dir, dir);
  }
  proposals.upsertProposal("disk", "main", { id: "stale", title: "Revised" }, owner, dir, dir);
  proposals.revokeProposalBuild("disk", "main", { proposalId: "revoked", revision: 1 }, owner, dir, dir);
  const out = scheduler.schedulerStatus({ homeDir: dir, rootDir: dir, teamsConfig: cfg }).promises;
  assert.deepEqual(out.map(p => p.proposalId), ["ok"]);
  assert.equal(out[0].state, "awaiting-start");
});

test("M4: status over a BOM teams.json (VIBESQUAD_TEAMS_FILE, real loader) leaves the file's bytes unchanged", () => {
  const dir = tmp("sched-promises-bom-");
  const file = join(dir, "teams.json");
  mkdirSync(join(dir, "home"));
  mkdirSync(join(dir, "root", "docs", "lanes", "art"), { recursive: true });
  writeFileSync(join(dir, "root", "docs", "lanes", "art", "TASKS.json"), JSON.stringify({ units: [{ id: "a", status: "todo", goal: "g" }] }));
  const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(JSON.stringify({ teams: [{ id: "site", paths: [join(dir, "root")], lanes: [{ id: "art" }] }] }))]);
  writeFileSync(file, bytes);
  const mod = pathToFileURL(join(import.meta.dirname, "..", "server", "studio-scheduler.mjs")).href;
  // Own process: the registry path is read from the environment, and the loader caches per process.
  const code = `import { schedulerStatus } from ${JSON.stringify(mod)};
    const s = schedulerStatus({ rootDir: ${JSON.stringify(join(dir, "root"))}, readProposalsFn: () => ({ proposals: [] }) });
    console.log(JSON.stringify(s.laneNext));`;
  const out = execFileSync(process.execPath, ["--input-type=module", "-e", code], { timeout: 15000, encoding: "utf8",
    env: { ...process.env, VIBESQUAD_TEAMS_FILE: file, VIBESQUAD_HOME: join(dir, "home") } });
  assert.deepEqual(readFileSync(file), bytes);
  assert.deepEqual(Object.keys(JSON.parse(out.trim().split("\n").pop())), ["site/art"]);
});

test("M3: one snapshot per entry; fields come from the authorized read even if the store changed between the reads", () => {
  const o = setup({
    readProposalsFn: (t, l) => ({ proposals: t === "site" && l === "art" ? [proposal] : [] }), // listing read: revision 2, "Ship it"
    authorizePromiseFn: () => ({ authorized: true, revision: 3, kind: "deliver", spendingLimit: { maxTokens: 9 }, deadlineAt: "2027-01-01T00:00:00Z",
      proposal: { ...proposal, title: "Revised", revision: 3, promise: { ...proposal.promise, spendingLimit: { maxTokens: 9 }, deadlineAt: "2027-01-01T00:00:00Z" },
        buildAuthorization: { authorizedAt: "2026-12-21T00:00:00Z" } } }),
  });
  const p = scheduler.schedulerStatus(o).promises[0];
  assert.deepEqual([p.title, p.revision, p.authorizedAt, p.spendingLimit, p.deadlineAt],
    ["Revised", 3, "2026-12-21T00:00:00Z", { maxTokens: 9 }, "2027-01-01T00:00:00Z"]);
  // The authorized read no longer has the proposal: dropped for this poll.
  assert.deepEqual(scheduler.schedulerStatus({ ...o, authorizePromiseFn: () => ({ authorized: true, revision: 3 }) }).promises, []);
});

test("M1/M2: a lane naming a missing own checkout is skipped (no team fallback); a removed lane is skipped; hidden stays", () => {
  const o = setup();
  const seen = [];
  const teamsConfig = { teams: [{ id: "site", paths: [o.rootDir], lanes: [
    { id: "art", paths: [join(o.rootDir, "gone")] }, { id: "web", path: join(o.rootDir, "gone2") },
    { id: "old", state: "removed" }, { id: "old2", removedAt: "2026-12-01T00:00:00Z" },
    { id: "shy", hidden: true }, { id: "plain" }] }] };
  const st = scheduler.schedulerStatus({ ...o, teamsConfig, readProposalsFn: (t, l) => { seen.push(l); return { proposals: [{ ...proposal, id: `p-${l}` }] }; } });
  assert.deepEqual(seen.sort(), ["plain", "shy"]);
  assert.deepEqual(st.promises.map(p => p.lane).sort(), ["plain", "shy"]);
});

test("a revised and reauthorized Promise ignores work from the previous revision (disk-backed store); unbound rows never claim progress", () => {
  const dir = tmp("sched-promises-rev-");
  const owner = { kind: "owner", id: "owner" };
  const promise = { kind: "deliver", direction: "d", accountableLead: "lead", acceptanceScene: "s", completionCondition: "c", spendingLimit: { maxTokens: 5 }, deadlineAt: "2026-12-30T00:00:00Z" };
  const cfg = { teams: [{ id: "disk", lanes: [{ id: "main", path: dir }] }] };
  proposals.upsertProposal("disk", "main", { id: "r", title: "r", promise }, owner, dir, dir);
  proposals.authorizeProposalBuild("disk", "main", { proposalId: "r", revision: 1 }, owner, dir, dir);
  proposals.upsertProposal("disk", "main", { id: "r", title: "r2" }, owner, dir, dir);
  proposals.authorizeProposalBuild("disk", "main", { proposalId: "r", revision: 2 }, owner, dir, dir);
  const row = (workId, authRevision) => ({ workId, project: "disk", lane: "main", promiseRef: "proposal:r", authRevision, state: "active" });
  const run = work => {
    mkdirSync(join(dir, "studio-scheduler"), { recursive: true });
    writeFileSync(join(dir, "studio-scheduler", "state.json"), JSON.stringify({ projects: {}, work, events: [], opLog: {}, opOrder: [], pending: {} }));
    return scheduler.schedulerStatus({ homeDir: dir, rootDir: dir, teamsConfig: cfg }).promises[0];
  };
  const old = run({ w1: row("w1", 1), w0: row("w0", null) });
  assert.deepEqual([old.revision, old.state, old.workIds], [2, "awaiting-start", []]);
  const cur = run({ w1: row("w1", 1), w2: row("w2", 2) });
  assert.deepEqual([cur.state, cur.workIds], ["in-progress", ["w2"]]);
});

test("filtering by a lane alias resolves through the registry; an exact id still wins over an alias", () => {
  const o = setup();
  const teamsConfig = { teams: [{ id: "site", paths: [o.rootDir], lanes: [{ id: "design", aliases: ["art"] }, { id: "other" }] }] };
  const rp = (t, l) => ({ proposals: [{ ...proposal, id: `p-${l}` }] });
  assert.deepEqual(scheduler.schedulerStatus({ ...o, teamsConfig, readProposalsFn: rp, project: "site", lane: "art" }).promises.map(p => p.lane), ["design"]);
  const both = { teams: [{ id: "site", paths: [o.rootDir], lanes: [{ id: "design", aliases: ["art"] }, { id: "art" }] }] };
  assert.deepEqual(scheduler.schedulerStatus({ ...o, teamsConfig: both, readProposalsFn: rp, project: "site", lane: "art" }).promises.map(p => p.lane), ["art"]);
});

test("listPromises emits verified unitIds by exact workId equality and matching project+lane only", () => {
  const dir = tmp("sched-promises-units-");
  mkdirSync(join(dir, "studio-scheduler"), { recursive: true });
  writeFileSync(join(dir, "studio-scheduler", "state.json"), JSON.stringify({
    projects: {},
    work: {
      w1: { workId: "w1", project: "site", lane: "art", promiseRef: "proposal:p1", authRevision: 2, state: "active" },
      w2: { workId: "w2", project: "site", lane: "art", promiseRef: "proposal:p1", authRevision: 2, state: "queued" },
      wDone: { workId: "wDone", project: "site", lane: "art", promiseRef: "proposal:p1", authRevision: 2, state: "done" },
    },
    events: [], opLog: {}, opOrder: [], pending: {},
    waves: {
      site: {
        wave: "w1", project: "site", lane: "art",
        units: [
          { id: "u-exact", workId: "w1" },
          { id: "u-case-mismatch", workId: "W1" },
          { id: "u-wrong-lane", workId: "w2", lane: "web" },
          { id: "u-wrong-proj", workId: "w2", project: "other" },
          { id: "u-done-work", workId: "wDone" },
          { id: "u-exact", workId: "w1" },
        ],
      },
      other: {
        wave: "w2", project: "other", lane: "art",
        units: [{ id: "u-other-proj", workId: "w1" }],
      },
    },
  }));
  const o = setup({ homeDir: dir });
  const p = scheduler.schedulerStatus({ ...o, project: "site", lane: "art" }).promises.find(x => x.proposalId === "p1");
  assert.deepEqual(p.workIds, ["w1", "w2"]);
  assert.deepEqual(p.unitIds, ["u-exact"]);
  const other = scheduler.schedulerStatus({ ...o, project: "other", lane: "art" }).promises.find(x => x.proposalId === "p9");
  assert.deepEqual(other.unitIds, []);
});
