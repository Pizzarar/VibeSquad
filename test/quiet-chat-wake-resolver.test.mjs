// idea-3124, idea-3155, idea-3006: allowlist wake resolver, shared read paths, non-owner provenance,
// and One Chat / Classic coordinator visibility rules.
import "./setup/hermetic.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { RunnerBackend, resolveWakeTurnOwner, toTimeline } from "../server/backend/runner-backend.mjs";
import { computeBackstageRuns, hasOwnerReadableMessage, isRoutineBackstageEntry } from "../src/oneChatBackstage.ts";
import { isRealConversationEntry } from "../src/oneChatHandoff.ts";

const ev = (list) => list.map((e, i) => ({ seq: i, ts: 1700000000000 + i, ...e }));
const call = (id, name = "Bash") => ({ type: "tool", phase: "call", id, name, input: { run_in_background: true } });
const result = (id) => ({ type: "tool", phase: "result", id });
const done = [{ type: "turn_done" }, { type: "status", status: "idle" }];
const wake = (payload, extra = []) => [
  { type: "status", status: "running" },
  { type: "wake", ...payload },
  { type: "output", text: "wake reply" },
  ...extra,
  ...done,
];
const replies = (tl) => tl.filter((e) => e.item.type === "assistant_message").map((e) => ({ text: e.item.text, turnOwner: e.turnOwner }));
const owners = (tl) => tl.filter((e) => e.item.type === "assistant_message").map((e) => e.turnOwner);

function backendFor(events) {
  const b = Object.create(RunnerBackend.prototype);
  b.calls = [];
  b.rc = {
    request: async (_m, p) => {
      b.calls.push(p);
      const q = new URLSearchParams(p.split("?")[1] ?? "");
      const tail = Number(q.get("tail") ?? 0);
      const after = tail > 0 ? Math.max(0, events.length - tail) : Number(q.get("after") ?? 0);
      const until = q.has("until") ? Number(q.get("until")) : Infinity;
      const types = q.get("types");
      const out = events.slice(after).filter((e) => e.seq < until && (!types || e.type === types));
      return { events: out, from: after, total: events.length };
    },
  };
  return b;
}

const hasVsFence = (text) => /```[ \t]*vs:/i.test(text);
const isFailedTool = (item) => item?.type === "tool_call" && (item?.status === "failed" || item?.status === "error" || Boolean(item?.error));

// ── 1. Allowlist wake resolver (idea-3155) ───────────────────────────────────

test("allowlist wake folds single & multiple well-formed notices resolving in-window to one non-owner turn", () => {
  const single = ev([
    { type: "input", text: "ping", senderId: "rn-agent" },
    call("t1"), result("t1"),
    { type: "output", text: "agent ack" },
    ...done,
    ...wake({ toolUseIds: ["t1"] }),
  ]);
  assert.deepEqual(owners(toTimeline(single)), ["rn-agent", "rn-agent"]);

  const multiSameTurn = ev([
    { type: "input", text: "ping", senderId: "rn-agent" },
    call("t1"), result("t1"),
    call("t2"), result("t2"),
    { type: "output", text: "started both" },
    ...done,
    ...wake({ notices: [{ toolUseId: "t1" }, { toolUseId: "t2" }], noticeCount: 2 }),
  ]);
  assert.deepEqual(owners(toTimeline(multiSameTurn)), ["rn-agent", "rn-agent"]);

  const legacySingle = ev([
    { type: "input", text: "watch", serverPing: true },
    call("t-srv"), result("t-srv"),
    { type: "output", text: "watching" },
    ...done,
    ...wake({ toolUseId: "t-srv" }),
  ]);
  assert.deepEqual(owners(toTimeline(legacySingle)), ["server", "server"]);
});

test("malformed wake payloads always stay visible", () => {
  const head = [
    { type: "input", text: "ping", senderId: "rn-agent" },
    call("t1"), result("t1"),
    { type: "output", text: "agent ack" },
    ...done,
  ];
  const badPayloads = [
    {},
    { malformed: true, toolUseIds: ["t1"] },
    { toolUseIds: [] },
    { toolUseIds: "t1" },
    { toolUseIds: ["t1", ""] },
    { toolUseIds: ["t1", 123] },
    { toolUseIds: ["t1", "bad id with spaces"] },
    { toolUseIds: ["t1"], noticeCount: 2 },
    { toolUseId: "t1", toolUseIds: ["t1"] },
    { toolUseId: "" },
    { toolUseId: "x".repeat(129) },
    { notices: [] },
    { notices: [{ toolUseId: "t1" }, { malformed: true, toolUseId: "t1" }] },
    { notices: [{ toolUseId: "t1" }, {}] },
    { notices: [{ toolUseId: "t1" }], noticeCount: 2 },
    { notices: [{ toolUseId: "t1" }], toolUseIds: ["t1"] },
  ];
  for (const payload of badPayloads) {
    const tl = toTimeline(ev([...head, ...wake(payload)]));
    assert.equal(owners(tl).at(-1), undefined, `expected visible for ${JSON.stringify(payload)}`);
  }
  assert.equal(resolveWakeTurnOwner(null, new Map()), undefined);
  assert.equal(resolveWakeTurnOwner("wake", new Map()), undefined);
});

test("unresolved, owner-origin, mixed-turn, multi-turn, reused-id, and post-cut wakes stay visible", () => {
  // Unresolved id (alone or paired with a valid id)
  const unresolved = ev([
    { type: "input", text: "ping", senderId: "rn-agent" },
    call("t1"), result("t1"),
    { type: "output", text: "a" }, ...done,
    ...wake({ toolUseIds: ["t1", "t-missing"] }),
  ]);
  assert.equal(owners(toTimeline(unresolved)).at(-1), undefined);

  // Owner-origin tool call
  const ownerOrigin = ev([
    { type: "input", text: "run check", owner: true },
    call("tc"), result("tc"),
    { type: "output", text: "running" }, ...done,
    { type: "input", text: "ping", senderId: "rn-agent" },
    call("ta"), result("ta"),
    { type: "output", text: "agent" }, ...done,
    ...wake({ toolUseIds: ["tc"] }),
  ]);
  assert.deepEqual(owners(toTimeline(ownerOrigin)), ["owner", "rn-agent", undefined]);

  // Mixed wake (one agent task + one owner task, both orders)
  for (const ids of [["ta", "tc"], ["tc", "ta"]]) {
    const mixedWake = ev([
      { type: "input", text: "run check", owner: true },
      call("tc"), result("tc"),
      { type: "output", text: "running" }, ...done,
      { type: "input", text: "ping", senderId: "rn-agent" },
      call("ta"), result("ta"),
      { type: "output", text: "agent" }, ...done,
      ...wake({ toolUseIds: ids }),
    ]);
    assert.equal(owners(toTimeline(mixedWake)).at(-1), undefined, `mixed order ${ids.join(",")}`);
  }

  // Two different non-owner turns (even with the SAME sender!) must stay visible
  const twoTurnsSameSender = ev([
    { type: "input", text: "ping 1", senderId: "rn-agent" },
    call("t1"), result("t1"),
    { type: "output", text: "a1" }, ...done,
    { type: "input", text: "ping 2", senderId: "rn-agent" },
    call("t2"), result("t2"),
    { type: "output", text: "a2" }, ...done,
    ...wake({ toolUseIds: ["t1", "t2"] }),
  ]);
  assert.equal(owners(toTimeline(twoTurnsSameSender)).at(-1), undefined);

  // Mixed turn: agent starts turn, calls tool, then owner steers into the same turn
  const agentThenOwnerMix = ev([
    { type: "input", text: "ping", senderId: "rn-agent" },
    call("t1"), result("t1"),
    { type: "input", text: "owner jump-in", owner: true },
    { type: "output", text: "owner reply" }, ...done,
    ...wake({ toolUseIds: ["t1"] }),
  ]);
  assert.equal(owners(toTimeline(agentThenOwnerMix)).at(-1), undefined);

  // Mixed turn: owner starts turn, calls tool, then agent steers into it
  const ownerThenAgentMix = ev([
    { type: "input", text: "owner start", owner: true },
    call("t1"), result("t1"),
    { type: "input", text: "agent steer", senderId: "rn-agent" },
    { type: "output", text: "owner reply" }, ...done,
    ...wake({ toolUseIds: ["t1"] }),
  ]);
  assert.equal(owners(toTimeline(ownerThenAgentMix)).at(-1), undefined);

  // Reused tool_use id across owner and agent turns (ambiguous)
  const reused = ev([
    { type: "input", text: "owner", owner: true },
    call("dup"), result("dup"),
    { type: "output", text: "o" }, ...done,
    { type: "input", text: "ping", senderId: "rn-agent" },
    call("dup"), result("dup"),
    { type: "output", text: "a" }, ...done,
    ...wake({ toolUseIds: ["dup"] }),
  ]);
  assert.equal(owners(toTimeline(reused)).at(-1), undefined);

  // Post exit / parked / lost boundary invalidates earlier tool turn
  for (const cut of [{ type: "exit" }, { type: "status", status: "parked" }, { type: "status", status: "lost" }]) {
    const afterCut = ev([
      { type: "input", text: "ping", senderId: "rn-agent" },
      call("t1"), result("t1"),
      { type: "output", text: "a" }, ...done,
      cut,
      ...wake({ toolUseIds: ["t1"] }),
    ]);
    assert.equal(owners(toTimeline(afterCut)).at(-1), undefined, `cut ${cut.type}/${cut.status ?? ""}`);
  }

  // Malformed wake arriving mid non-owner turn fails open instead of keeping non-owner tag
  const midTurnBadWake = ev([
    { type: "input", text: "ping", senderId: "rn-agent" },
    { type: "wake", malformed: true, toolUseIds: ["t1"] },
    { type: "output", text: "ambiguous mid-turn reply" },
    ...done,
  ]);
  assert.equal(owners(toTimeline(midTurnBadWake)).at(-1), undefined);
});

// ── 2. Outside loaded window + shared resolver across both read paths ────────

test("out-of-window wake stays visible without widening the window scan", async () => {
  const ownerTurns = (n, prefix) => Array.from({ length: n }, (_, i) => ([
    { type: "input", text: `${prefix}-${i}`, owner: true },
    { type: "output", text: `${prefix}-reply-${i}` },
    ...done,
  ])).flat();
  const events = ev([
    { type: "input", text: "ping", senderId: "rn-agent" },
    call("t-old"), result("t-old"),
    { type: "output", text: "started" }, ...done,
    ...Array.from({ length: 500 }, (_, i) => ({ type: "error", message: `spacer-${i}` })),
    ...done,
    ...ownerTurns(5, "before"),
    ...wake({ toolUseIds: ["t-old"] }),
    ...ownerTurns(2, "after"),
  ]);
  const b = backendFor(events);
  const page = await b.fetchAgentTimeline("a", { direction: "tail", limit: 10 });
  const wakeReply = page.entries.find((e) => e.item.text === "wake reply");
  assert.ok(wakeReply, "wake reply must be in tail page");
  assert.equal(wakeReply.turnOwner, undefined, "originating call outside window must stay visible");
  assert.equal(b.calls.length, 1, "must not widen window scan to chase wake provenance");

  // Pre-boundary tool call in a truncated chunk (cut-off owner input before `from`) is untrusted and stays visible.
  const preBoundary = ev([
    { type: "input", text: "owner started this", owner: true },
    ...Array.from({ length: 450 }, (_, i) => ({ type: "error", message: `pad-${i}` })),
    call("t-cut"), result("t-cut"),
    { type: "input", text: "agent steer", senderId: "rn-agent" },
    { type: "output", text: "cut reply" }, ...done,
    ...wake({ toolUseIds: ["t-cut"] }),
    ...ownerTurns(2, "after"),
  ]);
  const b2 = backendFor(preBoundary);
  const cutPage = await b2.fetchAgentTimeline("a", { direction: "tail", limit: 10 });
  const cutWake = cutPage.entries.find((e) => e.item.text === "wake reply");
  assert.ok(cutWake);
  assert.equal(cutWake.turnOwner, undefined, "pre-boundary cut-off call must never trust a rogue steer owner");

  // Real `before`-window read whose wake's originating tool call lies before the window must stay visible.
  const beforeEvents = ev([
    { type: "input", text: "ping", senderId: "rn-agent" },
    call("t-before-win"), result("t-before-win"),
    { type: "output", text: "started" }, ...done,
    ...Array.from({ length: 500 }, (_, i) => ({ type: "error", message: `spacer-b-${i}` })),
    ...done,
    ...ownerTurns(3, "mid"),
    ...wake({ toolUseIds: ["t-before-win"] }),
    ...ownerTurns(20, "after-b"),
  ]);
  const cursorSeq = beforeEvents.find((e) => e.type === "output" && e.text === "after-b-reply-2").seq;
  const bBefore = backendFor(beforeEvents);
  const beforePage = await bBefore.fetchAgentTimeline("a", {
    direction: "before",
    cursor: { epoch: "runner", seq: cursorSeq },
    limit: 10,
  });
  const beforeWake = beforePage.entries.find((e) => e.item.text === "wake reply");
  assert.ok(beforeWake, "wake reply must be in before page");
  assert.equal(beforeWake.turnOwner, undefined, "before-window wake whose tool call lies before the window must stay visible");
  assert.equal(bBefore.calls.length, 1, "before-window read must not widen the scan to chase wake provenance");
});

test("both read paths (unwindowed and windowed tail/before) give the same answer via the shared resolver", async () => {
  const events = ev([
    { type: "input", text: "owner q", owner: true },
    { type: "output", text: "owner a" }, ...done,
    ...Array.from({ length: 120 }, (_, i) => ([
      { type: "input", text: `q${i}`, ...(i % 3 === 0 ? { senderId: "rn-lane" } : { owner: true }) },
      call(`c${i}`), result(`c${i}`),
      { type: "output", text: `a${i}` }, ...done,
      ...(i % 3 === 0 ? wake({ toolUseIds: [`c${i}`] }) : []),
    ])).flat(),
  ]);
  const fullPage = await backendFor(events).fetchAgentTimeline("a");
  const tailPage = await backendFor(events).fetchAgentTimeline("a", { direction: "tail", limit: 30 });
  assert.deepEqual(tailPage.entries, fullPage.entries.slice(-30));

  // Paging older from tail cursor to the very start matches the full unwindowed read identically.
  let paged = [];
  let cursor = null;
  let guard = 0;
  for (;;) {
    const r = await backendFor(events).fetchAgentTimeline("a", cursor ? { direction: "before", cursor, limit: 25 } : { direction: "tail", limit: 25 });
    paged = [...r.entries, ...paged];
    cursor = r.startCursor;
    if (!r.hasOlder || ++guard > 100) break;
  }
  assert.deepEqual(paged, fullPage.entries);
});

test("live turn settling into history keeps the same turnOwner and backstage fold decision", () => {
  const events = ev([
    { type: "input", text: "owner q", owner: true },
    { type: "output", text: "owner a" }, ...done,
    { type: "input", text: "agent ping", senderId: "rn-lane" },
    call("t-live"), result("t-live"),
    { type: "output", text: "agent ack" }, ...done,
    // Live partial wake turn (no turn_done yet)
    { type: "status", status: "running" },
    { type: "wake", toolUseIds: ["t-live"] },
    { type: "output", text: "live wake reply" },
  ]);
  const liveTl = toTimeline(events);
  const liveWake = liveTl.find((e) => e.item.text === "live wake reply");
  assert.equal(liveWake.turnOwner, "rn-lane");
  const liveRuns = computeBackstageRuns(liveTl, true, { hasVsFence, isFailedTool });
  assert.ok(liveRuns.has(liveWake), "live non-owner wake reply folds while streaming");

  // Same turn settles with turn_done + idle + subsequent owner turn
  const settledEvents = ev([
    ...events.map(({ seq: _s, ts: _t, ...rest }) => rest),
    ...done,
    { type: "input", text: "follow-up owner question", owner: true },
    { type: "output", text: "answer to owner" }, ...done,
  ]);
  const settledTl = toTimeline(settledEvents);
  const settledWake = settledTl.find((e) => e.item.text === "live wake reply");
  const ownerReply = settledTl.find((e) => e.item.text === "answer to owner");
  assert.equal(settledWake.turnOwner, "rn-lane");
  assert.equal(ownerReply.turnOwner, "owner");
  const settledRuns = computeBackstageRuns(settledTl, true, { hasVsFence, isFailedTool });
  assert.ok(settledRuns.has(settledWake), "settled wake reply stays folded");
  assert.equal(settledRuns.has(ownerReply), false, "owner reply stays visible");
});

// ── 3. Non-owner provenance (`whoOf`, `owner: false`, coordinator audit) ─────

test("whoOf gives sender marks (origin/senderId/serverPing) precedence over owner:true", () => {
  const tl = toTimeline(ev([
    { type: "input", text: "bg wake standalone", origin: "bg-wake" },
    { type: "output", text: "wake handled" }, ...done,
    { type: "input", text: "agent priority ping", senderId: "rn-peer" },
    { type: "output", text: "peer handled" }, ...done,
    { type: "input", text: "server priority ping", owner: true, serverPing: true },
    { type: "output", text: "server handled" }, ...done,
    { type: "input", text: "agent senderId beats owner:true", owner: true, senderId: "rn-peer" },
    { type: "output", text: "owner handled" }, ...done,
  ]));
  assert.deepEqual(replies(tl), [
    { text: "wake handled", turnOwner: "bg-wake" },
    { text: "peer handled", turnOwner: "rn-peer" },
    { text: "server handled", turnOwner: "server" },
    { text: "owner handled", turnOwner: "rn-peer" },
  ]);
});

test("owner: false without senderId/origin is treated as non-owner traffic by backstage and handoff helpers", () => {
  const nonOwnerInput = { seqStart: 1, turnOwner: "server", item: { type: "user_message", owner: false, text: "tester line" } };
  const nonOwnerReply = { seqStart: 2, turnOwner: "server", turnEnd: true, item: { type: "assistant_message", text: "tester ack" } };
  const ownerInput = { seqStart: 3, turnOwner: "owner", item: { type: "user_message", owner: true, text: "real owner" } };
  assert.equal(isRoutineBackstageEntry(nonOwnerInput), true);
  assert.equal(isRoutineBackstageEntry({ item: { type: "user_message", owner: false, text: "bare non-owner" } }), true);
  assert.equal(hasOwnerReadableMessage([nonOwnerInput, nonOwnerReply]), false);
  assert.equal(hasOwnerReadableMessage([nonOwnerInput, nonOwnerReply, ownerInput]), true);
  assert.equal(isRealConversationEntry({ item: { type: "user_message", owner: false, text: "bare" } }), false);
});

test("AgentDrawer enables backstage for One Chat fallback leads and Timeline labels owner: false as non-owner", () => {
  const drawer = readFileSync(new URL("../src/AgentDrawer.tsx", import.meta.url), "utf8");
  assert.match(drawer, /backstageEnabled=\{isBs \|\| bustRoleForAgent\(agent\) === "overlord" \|\| \(Boolean\(compactOverlordChat\) && bustRoleForAgent\(agent\) !== "worker"\)\}/);

  const timeline = readFileSync(new URL("../src/Timeline.tsx", import.meta.url), "utf8");
  assert.match(timeline, /export function agentTrafficSender\([\s\S]*?inputSender\(/);
  const provenance = readFileSync(new URL("../server/input-provenance.mjs", import.meta.url), "utf8");
  assert.match(provenance, /if \(row\.owner === false\) return "server";/);
  assert.match(timeline, /className="tl-agent-sender" data-testid="tl-agent-sender"/);
});
