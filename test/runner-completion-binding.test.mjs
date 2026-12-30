import "./helpers/clean-env.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { RunnerBackend, reduceTurn, toTimeline, findCompletedTurnAssistant } from "../server/backend/runner-backend.mjs";
import { lastTurnAssistantText, reviewTurnText } from "../server/verdict.mjs";
import { completedTurnText } from "../server/watch-sets.mjs";

function makeLog() {
  const events = [];
  const add = (type, data = {}) => {
    const ev = { seq: events.length, ts: 1700000000000 + events.length, type, ...data };
    events.push(ev);
    return ev;
  };
  return { events, add };
}

function runReducer(events) {
  const state = { status: "initializing", errored: false };
  const transitions = [];
  for (const e of events) {
    const ev = reduceTurn(state, e);
    if (ev) transitions.push({ seq: e.seq, ...ev });
  }
  return { state, transitions };
}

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

test("idea-4392 E2b: successful turn_done then closing idle stamps completedIdleSeq matching reduceTurn turn_ended", () => {
  const { events, add } = makeLog();
  add("created", { provider: "gemini", cwd: "/tmp/wt" });
  add("input", { text: "Review commit abcdef1", senderId: "lead-1" });
  add("status", { status: "running" });
  add("output", { text: "PASS 0/0/0 abcdef1\nAll checks passed." });
  add("turn_done", { stopReason: "end_turn" });
  add("usage", { inputTokens: 100, outputTokens: 20 });
  add("stderr", { line: "benign trailing stderr" });
  add("steer_dropped", { reason: "turn-ended", chars: 0 });
  const idle = add("status", { status: "idle" });

  const { transitions } = runReducer(events);
  assert.deepEqual(transitions, [
    { seq: 2, kind: "turn_started" },
    { seq: idle.seq, kind: "turn_ended", turnId: String(idle.seq), outcome: { kind: "completed" } },
  ]);

  const entries = toTimeline(events);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].item.type, "user_message");
  assert.equal(entries[0].completedIdleSeq, undefined);
  assert.equal(entries[1].item.type, "assistant_message");
  assert.equal(entries[1].turnEnd, true);
  assert.equal(entries[1].completedIdleSeq, idle.seq);

  const bound = findCompletedTurnAssistant(entries, String(idle.seq));
  assert.equal(bound, entries[1]);
  assert.equal(findCompletedTurnAssistant(entries, idle.seq), entries[1]);

  // Existing verdict and completion helpers remain intact.
  assert.equal(lastTurnAssistantText(entries), "PASS 0/0/0 abcdef1\nAll checks passed.");
  assert.equal(reviewTurnText(entries), "PASS 0/0/0 abcdef1\nAll checks passed.");
  assert.equal(completedTurnText(entries), "PASS 0/0/0 abcdef1\nAll checks passed.");
});

test("idea-4392 E2b: last assistant followed by tool_call or reasoning stamps only the assistant_message", () => {
  // Case 1: assistant_message followed by tool_call before turn_done + idle
  {
    const { events, add } = makeLog();
    add("input", { text: "Review diff" });
    add("status", { status: "running" });
    add("output", { text: "PASS 0/0/0 1111111" });
    add("tool", { phase: "call", id: "t1", name: "cleanup", input: {} });
    add("tool", { phase: "result", id: "t1", status: "completed" });
    add("turn_done", { stopReason: "end_turn" });
    const idle = add("status", { status: "idle" });

    const { transitions } = runReducer(events);
    const ended = transitions.find((t) => t.kind === "turn_ended");
    assert.equal(ended?.turnId, String(idle.seq));
    assert.deepEqual(ended?.outcome, { kind: "completed" });

    const entries = toTimeline(events);
    const assistant = entries.find((e) => e.item.type === "assistant_message");
    const tool = entries.find((e) => e.item.type === "tool_call");
    assert.equal(assistant.completedIdleSeq, idle.seq);
    assert.equal(tool.completedIdleSeq, undefined);
    assert.equal(tool.turnEnd, true);
    assert.equal(findCompletedTurnAssistant(entries, ended.turnId), assistant);
  }

  // Case 2: output -> thought -> output (coalesced reply with trailing reasoning row)
  {
    const { events, add } = makeLog();
    add("input", { text: "Review diff" });
    add("status", { status: "running" });
    add("output", { text: "FAIL 1/0/0 2222222\n" });
    add("thought", { text: "double checking line 10" });
    add("output", { text: "H1: missing guard" });
    add("turn_done", { stopReason: "end_turn" });
    const idle = add("status", { status: "idle" });

    const { transitions } = runReducer(events);
    const ended = transitions.find((t) => t.kind === "turn_ended");
    const entries = toTimeline(events);
    assert.equal(entries.length, 3);
    assert.equal(entries[1].item.type, "assistant_message");
    assert.equal(entries[1].item.text, "FAIL 1/0/0 2222222\nH1: missing guard");
    assert.equal(entries[1].completedIdleSeq, idle.seq);
    assert.equal(entries[2].item.type, "reasoning");
    assert.equal(entries[2].turnEnd, true);
    assert.equal(entries[2].completedIdleSeq, undefined);
    assert.equal(findCompletedTurnAssistant(entries, ended.turnId), entries[1]);
    assert.equal(completedTurnText(entries), "FAIL 1/0/0 2222222\nH1: missing guard");
  }

  // Case 3: multiple assistant messages separated by tool_call -> only the last assistant_message gets the stamp
  {
    const { events, add } = makeLog();
    add("input", { text: "Review diff" });
    add("status", { status: "running" });
    add("output", { text: "Checking tests first." });
    add("tool", { phase: "call", id: "t1", name: "run_command" });
    add("tool", { phase: "result", id: "t1", status: "completed" });
    add("output", { text: "PASS 0/0/0 3333333" });
    add("turn_done", { stopReason: "end_turn" });
    const idle = add("status", { status: "idle" });

    const entries = toTimeline(events);
    const assistants = entries.filter((e) => e.item.type === "assistant_message");
    assert.equal(assistants.length, 2);
    assert.equal(assistants[0].completedIdleSeq, undefined);
    assert.equal(assistants[1].completedIdleSeq, idle.seq);
    assert.equal(findCompletedTurnAssistant(entries, String(idle.seq)), assistants[1]);
  }
});

test("idea-4392 E2b: turn without assistant_message never stamps tool/reasoning or prior turn assistant", () => {
  const { events, add } = makeLog();
  add("input", { text: "turn 1" });
  add("status", { status: "running" });
  add("output", { text: "PASS 0/0/0 4444444" });
  add("turn_done", { stopReason: "end_turn" });
  const idle1 = add("status", { status: "idle" });

  add("input", { text: "turn 2" });
  add("status", { status: "running" });
  add("tool", { phase: "call", id: "t2", name: "noop" });
  add("tool", { phase: "result", id: "t2", status: "completed" });
  add("turn_done", { stopReason: "end_turn" });
  const idle2 = add("status", { status: "idle" });

  const entries = toTimeline(events);
  assert.equal(entries[1].completedIdleSeq, idle1.seq);
  assert.equal(entries[3].item.type, "tool_call");
  assert.equal(entries[3].completedIdleSeq, undefined);
  assert.equal(findCompletedTurnAssistant(entries, String(idle2.seq)), null);
  assert.equal(findCompletedTurnAssistant(entries, String(idle1.seq)), null);
});

test("idea-4392 E2b: missing or pruned boundaries produce no completedIdleSeq association", () => {
  // Missing closing idle (turn_done only)
  {
    const { events, add } = makeLog();
    add("input", { text: "review" });
    add("status", { status: "running" });
    add("output", { text: "PASS 0/0/0 aaaaaaa" });
    const done = add("turn_done", { stopReason: "end_turn" });

    const { transitions } = runReducer(events);
    assert.equal(transitions.some((t) => t.kind === "turn_ended"), false);
    const entries = toTimeline(events);
    assert.equal(entries[1].turnEnd, true);
    assert.equal(entries[1].completedIdleSeq, undefined);
    assert.equal(findCompletedTurnAssistant(entries, String(done.seq)), null);
  }

  // Missing turn_done (idle only)
  {
    const { events, add } = makeLog();
    add("input", { text: "review" });
    add("status", { status: "running" });
    add("output", { text: "PASS 0/0/0 bbbbbbb" });
    const idle = add("status", { status: "idle" });

    const entries = toTimeline(events);
    assert.equal(entries[1].turnEnd, undefined);
    assert.equal(entries[1].completedIdleSeq, undefined);
    assert.equal(findCompletedTurnAssistant(entries, String(idle.seq)), null);
  }

  // Pruned turn start (no input or status: running before output/turn_done/idle)
  {
    const { events, add } = makeLog();
    add("output", { text: "PASS 0/0/0 ccccccc" });
    add("turn_done", { stopReason: "end_turn" });
    const idle = add("status", { status: "idle" });

    const { transitions } = runReducer(events);
    assert.deepEqual(transitions, []);
    const entries = toTimeline(events);
    assert.equal(entries[0].completedIdleSeq, undefined);
    assert.equal(findCompletedTurnAssistant(entries, String(idle.seq)), null);
  }

  // Prompt-less resume idle (resume: true) never stamps completion
  {
    const { events, add } = makeLog();
    add("input", { text: "review" });
    add("status", { status: "running" });
    add("output", { text: "PASS 0/0/0 ddddddd" });
    add("turn_done", { stopReason: "end_turn" });
    const idle = add("status", { status: "idle", resume: true });

    const { transitions } = runReducer(events);
    assert.equal(transitions.some((t) => t.kind === "turn_ended"), false);
    const entries = toTimeline(events);
    assert.equal(entries[1].completedIdleSeq, undefined);
    assert.equal(findCompletedTurnAssistant(entries, String(idle.seq)), null);
  }
});

test("idea-4392 E2b: page beginning mid-turn fails closed until a clean reducer reset, and windowed fetch matches full read", async () => {
  // Direct toTimeline on a mid-turn slice (including a steered input after a pre-window error)
  {
    const { events, add } = makeLog();
    add("input", { text: "review" });
    add("status", { status: "running" });
    add("error", { message: "boom before window" });
    const sliceStart = add("input", { text: "steer mid-turn", steerOnly: true });
    add("output", { text: "PASS 0/0/0 eeeeeee" });
    add("turn_done", { stopReason: "end_turn" });
    const idle1 = add("status", { status: "idle" });
    // Next turn starts cleanly AFTER idle1
    add("input", { text: "second review" });
    add("status", { status: "running" });
    add("output", { text: "PASS 0/0/0 fffffff" });
    add("turn_done", { stopReason: "end_turn" });
    const idle2 = add("status", { status: "idle" });

    const fullEntries = toTimeline(events);
    const midTurnEntries = toTimeline(events.slice(sliceStart.seq), { windowStart: sliceStart.seq });
    const fullTurn1Assistant = fullEntries.find((e) => e.item.text === "PASS 0/0/0 eeeeeee");
    const midTurn1Assistant = midTurnEntries.find((e) => e.item.text === "PASS 0/0/0 eeeeeee");
    const fullTurn2Assistant = fullEntries.find((e) => e.item.text === "PASS 0/0/0 fffffff");
    const midTurn2Assistant = midTurnEntries.find((e) => e.item.text === "PASS 0/0/0 fffffff");

    assert.equal(fullTurn1Assistant.completedIdleSeq, undefined);
    assert.equal(midTurn1Assistant.completedIdleSeq, undefined);
    assert.equal(fullTurn2Assistant.completedIdleSeq, idle2.seq);
    assert.equal(midTurn2Assistant.completedIdleSeq, idle2.seq);
    assert.equal(findCompletedTurnAssistant(midTurnEntries, String(idle1.seq)), null);
    assert.equal(findCompletedTurnAssistant(midTurnEntries, String(idle2.seq)), midTurn2Assistant);
  }

  // Windowed tail & before pages via RunnerBackend.fetchAgentTimeline match full toTimeline even across a long mid-turn slice
  {
    const { events, add } = makeLog();
    for (let t = 0; t < 25; t++) {
      add("input", { text: `prompt ${t}` });
      add("status", { status: "running" });
      for (let k = 0; k < 20; k++) add("thought", { text: `step ${k}` });
      add("output", { text: `PASS 0/0/0 ${String(t).padStart(7, "0")}` });
      add("turn_done", { stopReason: "end_turn" });
      // Every 5th turn omits idle (ACP queued next turn directly) to verify _timelinePage regrows when needed.
      if (t % 5 !== 0) add("status", { status: "idle" });
    }
    const fullAll = toTimeline(events);
    const backend = backendFor(events);
    for (const limit of [2, 5, 12]) {
      const tailPage = await backend.fetchAgentTimeline("rn-rev", { direction: "tail", limit });
      assert.deepEqual(tailPage.entries, fullAll.slice(-limit));
    }
    const lastEntry = fullAll[fullAll.length - 1];
    assert.ok(Number.isSafeInteger(lastEntry.completedIdleSeq));
    const cursor = { epoch: "runner", seq: lastEntry.seqStart };
    const beforePage = await backend.fetchAgentTimeline("rn-rev", { direction: "before", cursor, limit: 6 });
    const expectedBefore = fullAll.filter((e) => e.seqStart < cursor.seq).slice(-6);
    assert.deepEqual(beforePage.entries, expectedBefore);
  }
});

test("idea-4392 E2b: failed and cancelled turns keep reducer transitions intact and never stamp completedIdleSeq", () => {
  // Error before turn_done + idle
  {
    const { events, add } = makeLog();
    add("input", { text: "review" });
    add("status", { status: "running" });
    add("output", { text: "PASS 0/0/0 1234567" });
    add("error", { message: "execution failed" });
    add("turn_done", { stopReason: "error" });
    const idle = add("status", { status: "idle" });

    const { transitions } = runReducer(events);
    const ended = transitions.find((t) => t.kind === "turn_ended");
    assert.equal(ended?.outcome.kind, "failed");
    const entries = toTimeline(events);
    assert.equal(entries.find((e) => e.item.type === "assistant_message").completedIdleSeq, undefined);
    assert.equal(findCompletedTurnAssistant(entries, String(idle.seq)), null);
  }

  // Error between turn_done and idle
  {
    const { events, add } = makeLog();
    add("input", { text: "review" });
    add("status", { status: "running" });
    add("output", { text: "PASS 0/0/0 2345678" });
    add("turn_done", { stopReason: "end_turn" });
    add("error", { message: "late error" });
    const idle = add("status", { status: "idle" });

    const { transitions } = runReducer(events);
    assert.equal(transitions.find((t) => t.kind === "turn_ended")?.outcome.kind, "failed");
    const entries = toTimeline(events);
    assert.equal(entries.find((e) => e.item.type === "assistant_message").completedIdleSeq, undefined);
    assert.equal(findCompletedTurnAssistant(entries, String(idle.seq)), null);
  }

  // Process exit mid-turn
  {
    const { events, add } = makeLog();
    add("input", { text: "review" });
    add("status", { status: "running" });
    add("output", { text: "PASS 0/0/0 3456789" });
    const ex = add("exit", { code: 1, error: "crash" });

    const { transitions } = runReducer(events);
    assert.equal(transitions.find((t) => t.kind === "turn_ended")?.outcome.kind, "failed");
    const entries = toTimeline(events);
    assert.equal(entries.find((e) => e.item.type === "assistant_message").completedIdleSeq, undefined);
    assert.equal(findCompletedTurnAssistant(entries, String(ex.seq)), null);
  }

  // Explicit cancel event + turn_done + idle
  {
    const { events, add } = makeLog();
    add("input", { text: "review" });
    add("status", { status: "running" });
    add("output", { text: "PASS 0/0/0 4567890" });
    add("cancel");
    add("turn_done", { stopReason: "end_turn" });
    const idle = add("status", { status: "idle" });

    const { transitions } = runReducer(events);
    assert.equal(transitions.find((t) => t.kind === "turn_ended")?.outcome.kind, "cancelled");
    const entries = toTimeline(events);
    assert.equal(entries.find((e) => e.item.type === "assistant_message").completedIdleSeq, undefined);
    assert.equal(findCompletedTurnAssistant(entries, String(idle.seq)), null);
  }

  // Adapter-cancelled turn_done (stopReason: "cancelled") + idle
  {
    const { events, add } = makeLog();
    add("input", { text: "review" });
    add("status", { status: "running" });
    add("output", { text: "PASS 0/0/0 5678901" });
    add("turn_done", { stopReason: "cancelled", note: "refused command" });
    const idle = add("status", { status: "idle" });

    const { transitions } = runReducer(events);
    assert.deepEqual(transitions.find((t) => t.kind === "turn_ended")?.outcome, { kind: "cancelled", reason: "refused command" });
    const entries = toTimeline(events);
    assert.equal(entries.find((e) => e.item.type === "assistant_message").completedIdleSeq, undefined);
    assert.equal(findCompletedTurnAssistant(entries, String(idle.seq)), null);
  }
});

test("idea-4392 E2b: newer prompt, queued state, and active turn prevent binding; queued turn that runs and completes binds cleanly", () => {
  // Completed turn followed by newer prompt + queued status
  {
    const { events, add } = makeLog();
    add("input", { text: "review 1" });
    add("status", { status: "running" });
    add("output", { text: "PASS 0/0/0 111aaaa" });
    add("turn_done", { stopReason: "end_turn" });
    const idle1 = add("status", { status: "idle" });
    add("input", { text: "review 2" });
    add("status", { status: "queued", ahead: 1 });

    const entries = toTimeline(events);
    assert.equal(entries[1].completedIdleSeq, idle1.seq);
    assert.equal(entries[2].item.type, "user_message");
    assert.equal(findCompletedTurnAssistant(entries, String(idle1.seq)), null);
  }

  // Completed turn followed by active in-flight turn
  {
    const { events, add } = makeLog();
    add("input", { text: "review 1" });
    add("status", { status: "running" });
    add("output", { text: "PASS 0/0/0 222bbbb" });
    add("turn_done", { stopReason: "end_turn" });
    const idle1 = add("status", { status: "idle" });
    add("input", { text: "review 2" });
    add("status", { status: "running" });
    add("output", { text: "working on review 2..." });

    const entries = toTimeline(events);
    assert.equal(entries[1].completedIdleSeq, idle1.seq);
    assert.equal(entries[3].completedIdleSeq, undefined);
    assert.equal(findCompletedTurnAssistant(entries, String(idle1.seq)), null);
  }

  // Queued prompt that survives owed park, starts running, and completes cleanly
  {
    const { events, add } = makeLog();
    add("input", { text: "queued review" });
    add("status", { status: "queued", ahead: 2 });
    add("status", { status: "parked", queued: true });
    add("status", { status: "starting" });
    add("status", { status: "running" });
    add("output", { text: "PASS 0/0/0 333cccc" });
    add("turn_done", { stopReason: "end_turn" });
    const idle = add("status", { status: "idle" });

    const { transitions } = runReducer(events);
    const ended = transitions.find((t) => t.kind === "turn_ended");
    assert.equal(ended?.turnId, String(idle.seq));
    assert.deepEqual(ended?.outcome, { kind: "completed" });
    const entries = toTimeline(events);
    assert.equal(entries[1].completedIdleSeq, idle.seq);
    assert.equal(findCompletedTurnAssistant(entries, ended.turnId), entries[1]);
  }

  // ownTurn prompt queued mid-turn before turn_done + idle leaves a newer user_message at tail -> no binding
  {
    const { events, add } = makeLog();
    add("input", { text: "review 1", senderId: "lead-1" });
    add("status", { status: "running" });
    add("output", { text: "PASS 0/0/0 444dddd" });
    add("input", { text: "follow-up", owner: true, ownTurn: true });
    add("turn_done", { stopReason: "end_turn" });
    const idle = add("status", { status: "idle" });

    const entries = toTimeline(events);
    assert.equal(findCompletedTurnAssistant(entries, String(idle.seq)), null);
  }
});

test("idea-4392 E2b: stale pairing between an earlier turn_done and a later idle is rejected", () => {
  // ACP-style queued Turn 2 after Turn 1's turn_done (no idle between turns), Turn 2 closes with idle but no turn_done
  for (const intervening of [
    [{ type: "inputs-consumed", upTo: 2 }],
    [{ type: "input", text: "next prompt" }],
    [{ type: "output", text: "turn 2 text" }],
    [{ type: "tool", phase: "call", id: "t2", name: "check" }],
    [{ type: "thought", text: "turn 2 thought" }],
    [{ type: "status", status: "queued", ahead: 0 }, { type: "status", status: "running" }],
    [{ type: "status", status: "running" }],
    [{ type: "turn_done", stopReason: "end_turn" }],
  ]) {
    const { events, add } = makeLog();
    add("input", { text: "turn 1" });
    add("status", { status: "running" });
    add("output", { text: "PASS 0/0/0 555eeee" });
    add("turn_done", { stopReason: "end_turn" });
    for (const ev of intervening) add(ev.type, ev);
    const lateIdle = add("status", { status: "idle" });

    const entries = toTimeline(events);
    const firstAssistant = entries.find((e) => e.item.text === "PASS 0/0/0 555eeee");
    assert.equal(firstAssistant.completedIdleSeq, undefined, `must not pair across ${JSON.stringify(intervening)}`);
    assert.equal(findCompletedTurnAssistant(entries, String(lateIdle.seq)), null);
  }

  // Two completed turns: stale hook turnId from Turn 1 does not bind once Turn 2 completed
  {
    const { events, add } = makeLog();
    add("input", { text: "turn 1" });
    add("status", { status: "running" });
    add("output", { text: "FAIL 1/0/0 666ffff" });
    add("turn_done", { stopReason: "end_turn" });
    const idle1 = add("status", { status: "idle" });

    add("input", { text: "turn 2" });
    add("status", { status: "running" });
    add("output", { text: "PASS 0/0/0 7770000" });
    add("turn_done", { stopReason: "end_turn" });
    const idle2 = add("status", { status: "idle" });

    const entries = toTimeline(events);
    assert.equal(entries[1].completedIdleSeq, idle1.seq);
    assert.equal(entries[3].completedIdleSeq, idle2.seq);
    assert.equal(findCompletedTurnAssistant(entries, String(idle1.seq)), null);
    assert.equal(findCompletedTurnAssistant(entries, String(idle2.seq)), entries[3]);
    // Non-canonical or malformed turnIds fail closed
    for (const bad of ["", null, undefined, "0" + String(idle2.seq), "-1", "abc", `${idle2.seq}.0`, NaN]) {
      assert.equal(findCompletedTurnAssistant(entries, bad), null, `reject ${String(bad)}`);
    }
  }
});
