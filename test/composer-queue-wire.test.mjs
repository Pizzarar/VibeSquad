import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "vite";

const storage = new Map();
globalThis.localStorage = {
  getItem: (k) => (storage.has(k) ? storage.get(k) : null),
  setItem: (k, v) => void storage.set(k, String(v)),
  removeItem: (k) => void storage.delete(k),
};

const vite = await createServer({ configFile: false, server: { middlewareMode: true, hmr: false, ws: false }, appType: "custom", logLevel: "silent" });
const wire = await vite.ssrLoadModule("/src/composerQueueWire.ts");
const q = await vite.ssrLoadModule("/src/composerQueue.ts");
const drafts = await vite.ssrLoadModule("/src/drafts.ts");
await vite.close();

const item = (id, text) => ({ id, text, createdAt: 1 });
const lead = (id, opts = {}) => ({
  id,
  status: opts.status ?? "idle",
  ...(opts.archivedAt ? { archivedAt: opts.archivedAt } : {}),
  labels: {
    team: "vibesquad",
    lane: "vibesquad",
    role: "lead",
    ...(opts.labels ?? {}),
  },
});

function reset(ids = []) {
  storage.clear();
  q.__resetQueueForTest();
  for (const id of ids) {
    drafts.setDraft(`${id}:draft`, "");
    wire.consumeQueuedMovedToDraft(id);
  }
}

test("rescueHandedOffQueues: gone lead moves queue to live lead successor and fires notice once", () => {
  reset(["old", "succ"]);
  q.enqueueQueued("old", item("q1", "first"));
  q.enqueueQueued("old", item("q2", "second"));
  drafts.setDraft("succ:draft", "typing now");

  const notices = [];
  const unsub = wire.subscribeQueuedMovedToDraft(() => {
    if (wire.consumeQueuedMovedToDraft("succ")) notices.push("succ");
  });
  try {
    const succ = lead("succ", { labels: { "vs.handoff-from": "old" } });
    const keep = wire.rescueHandedOffQueues(new Map([["succ", succ]]));
    assert.equal(keep.size, 0);
    assert.deepEqual(q.getQueued("old"), []);
    assert.equal(drafts.getDraft("succ:draft"), "first\n\nsecond\ntyping now");
    assert.deepEqual(notices, ["succ"]);
    assert.equal(wire.consumeQueuedMovedToDraft("succ"), false, "notice is consumed once");
  } finally {
    unsub();
  }
});

test("rescueHandedOffQueues: archived lead moves queue to live same-lane lead", () => {
  reset(["old", "succ"]);
  q.enqueueQueued("old", item("q1", "wait for me"));

  const old = lead("old", { status: "closed", archivedAt: "2026-12-24T19:00:00Z", labels: { role: "former-lead" } });
  const succ = lead("succ", { labels: { "vs.handoff-from": "old" } });
  const keep = wire.rescueHandedOffQueues(new Map([["old", old], ["succ", succ]]));

  assert.equal(keep.size, 0);
  assert.deepEqual(q.getQueued("old"), []);
  assert.equal(drafts.getDraft("succ:draft"), "wait for me");
  assert.equal(wire.consumeQueuedMovedToDraft("succ"), true);
  assert.equal(wire.consumeQueuedMovedToDraft("succ"), false);
});

test("rescueHandedOffQueues: chain of two handoffs follows archived former-lead to live lead", () => {
  reset(["old", "mid", "live"]);
  q.enqueueQueued("old", item("q1", "across two hops"));

  const mid = lead("mid", { status: "closed", archivedAt: "2026-12-24T19:05:00Z", labels: { role: "former-lead", "vs.handoff-from": "old" } });
  const live = lead("live", { labels: { "vs.handoff-from": "mid" } });
  const keep = wire.rescueHandedOffQueues(new Map([["mid", mid], ["live", live]]));

  assert.equal(keep.size, 0);
  assert.deepEqual(q.getQueued("old"), []);
  assert.equal(drafts.getDraft("mid:draft"), "");
  assert.equal(drafts.getDraft("live:draft"), "across two hops");
  assert.equal(wire.consumeQueuedMovedToDraft("live"), true);
});

test("rescueHandedOffQueues: never crosses lanes (direct, second hop, or ambiguous gone lead)", () => {
  // 1. Direct wrong lane with archived old lead present.
  reset(["old", "other"]);
  q.enqueueQueued("old", item("q1", "stay put"));
  const old = lead("old", { status: "closed", archivedAt: "2026-12-24T19:00:00Z", labels: { role: "former-lead" } });
  const other = lead("other", { labels: { lane: "bugs", "vs.handoff-from": "old" } });
  wire.rescueHandedOffQueues(new Map([["old", old], ["other", other]]));
  assert.deepEqual(q.getQueued("old").map((i) => i.text), ["stay put"]);
  assert.equal(drafts.getDraft("other:draft"), "");
  assert.equal(wire.consumeQueuedMovedToDraft("other"), false);

  // 2. Chain of two handoffs where hop 2 crosses to another lane.
  reset(["old", "mid", "other"]);
  q.enqueueQueued("old", item("q2", "stay put 2"));
  const mid = lead("mid", { status: "closed", archivedAt: "2026-12-24T19:05:00Z", labels: { role: "former-lead", "vs.handoff-from": "old" } });
  const other2 = lead("other", { labels: { team: "otherproj", lane: "otherproj", "vs.handoff-from": "mid" } });
  wire.rescueHandedOffQueues(new Map([["mid", mid], ["other", other2]]));
  assert.deepEqual(q.getQueued("old").map((i) => i.text), ["stay put 2"]);
  assert.equal(drafts.getDraft("other:draft"), "");

  // 3. Gone lead with two direct lead children in different lanes: ambiguous, do not guess, keep recoverable.
  reset(["old", "laneA", "laneB"]);
  q.enqueueQueued("old", item("q3", "ambiguous"));
  const laneA = lead("laneA", { labels: { lane: "alpha", "vs.handoff-from": "old" } });
  const laneB = lead("laneB", { labels: { lane: "beta", "vs.handoff-from": "old" } });
  const keepAmb = wire.rescueHandedOffQueues(new Map([["laneA", laneA], ["laneB", laneB]]));
  assert.equal(keepAmb.has("old"), true);
  assert.deepEqual(q.getQueued("old").map((i) => i.text), ["ambiguous"]);
  assert.equal(drafts.getDraft("laneA:draft"), "");
  assert.equal(drafts.getDraft("laneB:draft"), "");

  // 4. Gone lead with direct lead child missing lane/team: unestablishable lane, keep recoverable.
  reset(["old", "nolane"]);
  q.enqueueQueued("old", item("q4", "no lane"));
  const noLane = { id: "nolane", status: "idle", labels: { role: "lead", "vs.handoff-from": "old" } };
  const keepNoLane = wire.rescueHandedOffQueues(new Map([["nolane", noLane]]));
  assert.equal(keepNoLane.has("old"), true);
  assert.deepEqual(q.getQueued("old").map((i) => i.text), ["no lane"]);
  assert.equal(drafts.getDraft("nolane:draft"), "");
});

test("rescueHandedOffQueues: ignores non-lead children, non-lead predecessors, and unarchived former-leads", () => {
  // Non-lead child of gone lead must not receive the message.
  reset(["old", "worker", "buddy"]);
  q.enqueueQueued("old", item("q1", "lead only"));
  const worker = lead("worker", { labels: { role: "worker", "vs.handoff-from": "old" } });
  const buddy = lead("buddy", { labels: { role: "brainstorm", "vs.handoff-from": "old" } });
  wire.rescueHandedOffQueues(new Map([["worker", worker], ["buddy", buddy]]));
  assert.deepEqual(q.getQueued("old").map((i) => i.text), ["lead only"]);
  assert.equal(drafts.getDraft("worker:draft"), "");
  assert.equal(drafts.getDraft("buddy:draft"), "");

  // Non-lead child alongside one valid lead successor does not make the lane ambiguous.
  reset(["old", "worker", "succ"]);
  q.enqueueQueued("old", item("q2", "pick lead"));
  const succ = lead("succ", { labels: { "vs.handoff-from": "old" } });
  wire.rescueHandedOffQueues(new Map([["worker", worker], ["succ", succ]]));
  assert.deepEqual(q.getQueued("old"), []);
  assert.equal(drafts.getDraft("succ:draft"), "pick lead");

  // Archived worker with a lead child must not move the worker's queue.
  reset(["oldw", "succ"]);
  q.enqueueQueued("oldw", item("q3", "worker msg"));
  const oldW = lead("oldw", { status: "closed", archivedAt: "2026-12-24T19:00:00Z", labels: { role: "worker" } });
  const succOfW = lead("succ", { labels: { "vs.handoff-from": "oldw" } });
  wire.rescueHandedOffQueues(new Map([["oldw", oldW], ["succ", succOfW]]));
  assert.deepEqual(q.getQueued("oldw").map((i) => i.text), ["worker msg"]);
  assert.equal(drafts.getDraft("succ:draft"), "");

  // Unarchived former-lead is walked through, not targeted.
  reset(["old", "former", "live"]);
  q.enqueueQueued("old", item("q4", "skip former"));
  const former = lead("former", { status: "idle", labels: { role: "former-lead", "vs.handoff-from": "old" } });
  const live = lead("live", { labels: { "vs.handoff-from": "former" } });
  wire.rescueHandedOffQueues(new Map([["former", former], ["live", live]]));
  assert.equal(drafts.getDraft("former:draft"), "");
  assert.equal(drafts.getDraft("live:draft"), "skip former");
});

test("rescueHandedOffQueues: no live successor leaves queue untouched", () => {
  reset(["old", "mid"]);
  q.enqueueQueued("old", item("q1", "no successor"));
  const mid = lead("mid", { status: "closed", archivedAt: "2026-12-24T19:00:00Z", labels: { role: "former-lead", "vs.handoff-from": "old" } });
  wire.rescueHandedOffQueues(new Map([["mid", mid]]));
  assert.deepEqual(q.getQueued("old").map((i) => i.text), ["no successor"]);
  assert.equal(drafts.getDraft("mid:draft"), "");
});

test("rescueHandedOffQueues + flusher: never auto-sends to idle successor and keeps ambiguous gone lead unpruned", async () => {
  reset(["old", "succ", "amb", "a1", "a2", "stray"]);
  q.enqueueQueued("old", item("q1", "do not send"));
  q.enqueueQueued("amb", item("q2", "keep me"));
  q.enqueueQueued("stray", item("q3", "prune me"));

  const succ = lead("succ", { status: "idle", labels: { "vs.handoff-from": "old" } });
  const a1 = lead("a1", { status: "idle", labels: { lane: "one", "vs.handoff-from": "amb" } });
  const a2 = lead("a2", { status: "idle", labels: { lane: "two", "vs.handoff-from": "amb" } });
  const agents = new Map([["succ", succ], ["a1", a1], ["a2", a2]]);

  const sent = [];
  const stop = q.startQueueFlusher({
    getStatus: (id) => agents.get(id)?.status,
    subscribe: () => () => {},
    send: async (id, text) => void sent.push([id, text]),
    roster: () => {
      const keepIds = wire.rescueHandedOffQueues(agents);
      return { loaded: true, has: (id) => agents.has(id) || keepIds.has(id) };
    },
  });
  await new Promise((r) => setTimeout(r, 0));
  stop();

  assert.deepEqual(sent, [], "rescued queue must never auto-send to the idle successor");
  assert.equal(drafts.getDraft("succ:draft"), "do not send");
  assert.deepEqual(q.getQueued("old"), []);
  assert.deepEqual(q.getQueued("amb").map((i) => i.text), ["keep me"], "ambiguous gone lead stays recoverable");
  assert.deepEqual(q.getQueued("stray"), [], "unrelated gone agent is still pruned");
});

test("bug790 item 15: gone worker and gone lead with no successor preserve queued text word-for-word", () => {
  reset(["worker", "lead-solo", "old-lead", "succ"]);
  const exactWorker = "Keep every   space\nand newline — exact!";
  const exactLead = "Unanswered lead note: check §15.";
  q.enqueueQueued("worker", item("w1", exactWorker));
  q.enqueueQueued("lead-solo", item("l1", exactLead));
  q.enqueueQueued("old-lead", item("o1", "goes to successor"));

  const succ = lead("succ", { status: "idle", labels: { "vs.handoff-from": "old-lead" } });
  const agents = new Map([["succ", succ]]);

  const keepIds = wire.rescueHandedOffQueues(agents);
  q.pruneQueued((id) => agents.has(id) || keepIds.has(id));

  assert.deepEqual(q.getQueued("worker"), []);
  assert.deepEqual(q.getQueued("lead-solo"), []);
  assert.equal(drafts.getDraft("succ:draft"), "goes to successor");

  const saved = q.getDroppedQueued();
  assert.deepEqual(saved.map((d) => [d.agentId, d.id, d.text]), [
    ["worker", "w1", exactWorker],
    ["lead-solo", "l1", exactLead],
  ], "worker and no-successor lead messages must survive word-for-word");

  // Reloading from localStorage keeps them intact.
  q.__resetQueueForTest({ keepStorage: true });
  assert.deepEqual(q.getDroppedQueued().map((d) => d.text), [exactWorker, exactLead]);

  // Dismiss removes only the chosen item.
  q.dismissDroppedQueued("w1");
  assert.deepEqual(q.getDroppedQueued().map((d) => d.id), ["l1"]);
});
