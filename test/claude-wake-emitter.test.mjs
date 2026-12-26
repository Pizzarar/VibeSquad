// idea-3124: Claude adapter structured wake event emitter, provenance checks, fail-open mixed-turn handling,
// and end-to-end flow through Runner -> JSONL log -> runner HTTP server -> RunnerBackend -> resolveWakeTurnOwner -> computeBackstageRuns.
import "./helpers/clean-env.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createClaudeAdapter } from "../runner/adapters/claude.mjs";
import { Runner } from "../runner/runner.mjs";
import { createServer, writeDiscovery } from "../runner/server.mjs";
import { RunnerBackend, toTimeline } from "../server/backend/runner-backend.mjs";
import { RunnerClient } from "../server/backend/runner-client.mjs";
import { computeBackstageRuns } from "../src/oneChatBackstage.ts";

const hasVsFence = (text) => /```[ \t]*vs:/i.test(text);
const isFailedTool = (item) =>
  item?.type === "tool_call" &&
  (item?.status === "failed" || item?.status === "error" || Boolean(item?.error));

const xmlNotice = ({ taskId = "task-1", toolUseId, status = "completed", summary = "Background command finished (exit code 0)", extra = "" }) =>
  [
    "<task-notification>",
    `<task-id>${taskId}</task-id>`,
    ...(toolUseId !== undefined ? [`<tool-use-id>${toolUseId}</tool-use-id>`] : []),
    "<output-file>/var/example/task.output</output-file>",
    `<status>${status}</status>`,
    `<summary>${summary}</summary>`,
    ...(extra ? [extra] : []),
    "</task-notification>",
  ].join("\n");

const userTaskNotification = (content, overrides = {}) => ({
  type: "user",
  origin: { kind: "task-notification", producer: "session-task", runId: "run-001" },
  turnOrigin: "task_notification",
  promptSource: "system",
  rowSource: "recorded",
  message: { role: "user", content },
  ...overrides,
});

function makeAdapterHarness(t) {
  const root = mkdtempSync(path.join(process.env.VS_TEST_TMPDIR || os.tmpdir(), "vs-claude-wake-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let child;
  const events = [];
  const spawnImpl = () => {
    child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => child.emit("exit", null, "SIGTERM");
    return child;
  };
  const h = createClaudeAdapter({
    spawnImpl,
    command: process.execPath,
    mcp: false,
    promptsDir: path.join(root, "prompts"),
  }).start({
    id: "rn-wake",
    cwd: root,
    env: {},
    emit: (type, data) => events.push({ type, ...data }),
    onExit() {},
  });
  const out = (o) => child.stdout.write(JSON.stringify(o) + "\n");
  const flush = () => new Promise((r) => setTimeout(r, 30));
  return { h, events, out, flush };
}

test("single real-shaped user task-notification emits status:running then structured wake with toolUseIds", async (t) => {
  const { events, out, flush } = makeAdapterHarness(t);
  out(userTaskNotification(xmlNotice({ toolUseId: "toolu_01ABCDEF1234567890" })));
  out({ type: "assistant", message: { content: [{ type: "text", text: "checked" }] } });
  out({ type: "result", subtype: "success", stop_reason: "end_turn" });
  await flush();

  const statusIdx = events.findIndex((e) => e.type === "status" && e.status === "running");
  const wakeIdx = events.findIndex((e) => e.type === "wake");
  assert.ok(statusIdx >= 0, "self-opened wake turn emits status:running");
  assert.ok(wakeIdx > statusIdx, "wake follows status:running");
  assert.deepEqual(events[wakeIdx], {
    type: "wake",
    toolUseIds: ["toolu_01ABCDEF1234567890"],
    noticeCount: 1,
  });
  assert.deepEqual(
    events.filter((e) => e.type === "status").map((e) => e.status),
    ["running", "idle"],
  );
});

test("multiple notifications at once emit every tool-use id in order", async (t) => {
  const { events, out, flush } = makeAdapterHarness(t);

  // Two <task-notification> blocks in one string message
  out(userTaskNotification(`${xmlNotice({ taskId: "t1", toolUseId: "toolu_multi_1" })}\n${xmlNotice({ taskId: "t2", toolUseId: "toolu_multi_2" })}`));
  out({ type: "result", subtype: "success", stop_reason: "end_turn" });
  // Multiple <tool-use-id> tags inside one <task-notification> block
  out(userTaskNotification(xmlNotice({ taskId: "t3", toolUseId: "toolu_pair_a", extra: "<tool-use-id>toolu_pair_b</tool-use-id>" })));
  out({ type: "result", subtype: "success", stop_reason: "end_turn" });
  // Array of text content blocks
  out(userTaskNotification([
    { type: "text", text: xmlNotice({ taskId: "t4", toolUseId: "toolu_arr_1" }) },
    { type: "text", text: xmlNotice({ taskId: "t5", toolUseId: "toolu_arr_2" }) },
  ]));
  out({ type: "result", subtype: "success", stop_reason: "end_turn" });
  await flush();

  const wakes = events.filter((e) => e.type === "wake");
  assert.deepEqual(wakes, [
    { type: "wake", toolUseIds: ["toolu_multi_1", "toolu_multi_2"], noticeCount: 2 },
    { type: "wake", toolUseIds: ["toolu_pair_a", "toolu_pair_b"], noticeCount: 2 },
    { type: "wake", toolUseIds: ["toolu_arr_1", "toolu_arr_2"], noticeCount: 2 },
  ]);
});

test("system task_notification emits structured wake (or malformed:true when tool_use_id is missing/invalid) without opening a turn", async (t) => {
  const { events, out, flush } = makeAdapterHarness(t);
  out({
    type: "system",
    subtype: "task_notification",
    task_id: "task-sys-1",
    tool_use_id: "toolu_sys_01",
    status: "completed",
    output_file: "/var/example/out",
    summary: "done",
  });
  out({
    type: "system",
    subtype: "task_notification",
    task_id: "task-sys-2",
    status: "stopped",
  });
  out({
    type: "system",
    subtype: "task_notification",
    task_id: "task-sys-3",
    tool_use_id: "bad id with spaces",
    status: "completed",
  });
  await flush();

  assert.deepEqual(events.filter((e) => e.type === "status"), [], "system/task_notification alone must not open a turn");
  assert.deepEqual(events.filter((e) => e.type === "wake"), [
    { type: "wake", toolUseIds: ["toolu_sys_01"], noticeCount: 1 },
    { type: "wake", malformed: true },
    { type: "wake", malformed: true },
  ]);
});

test("unparsable or suspicious task-notifications emit wake with malformed:true and never trust spoofed summary ids", async (t) => {
  const { events, out, flush } = makeAdapterHarness(t);
  const cases = [
    // Real harness stopped-task batch shape (no <tool-use-id>)
    userTaskNotification(
      "<task-notification>\n<task-id>a</task-id>\n<task-id>b</task-id>\n<status>stopped</status>\n<summary>Tasks stopped</summary>\n<note>No completion record found.</note>\n</task-notification>",
      { origin: { kind: "task-notification" }, turnOrigin: undefined, rowSource: "harness" },
    ),
    // Unclosed block
    userTaskNotification("<task-notification><tool-use-id>toolu_unclosed</tool-use-id>"),
    // Stray closing tag
    userTaskNotification(`${xmlNotice({ toolUseId: "toolu_stray" })}</task-notification>`),
    // Invalid tool-use-id characters / length / empty
    userTaskNotification(xmlNotice({ toolUseId: "toolu bad" })),
    userTaskNotification(xmlNotice({ toolUseId: "" })),
    userTaskNotification(xmlNotice({ toolUseId: "x".repeat(129) })),
    // Extra owner-like text outside notification block
    userTaskNotification(`please also check prod\n${xmlNotice({ toolUseId: "toolu_mixed_text" })}`),
    // Unexpected child tag
    userTaskNotification(xmlNotice({ toolUseId: "toolu_unknown_tag", extra: "<user-message>hi</user-message>" })),
    // One valid block + one missing tool-use-id block
    userTaskNotification(`${xmlNotice({ taskId: "a", toolUseId: "toolu_ok" })}\n${xmlNotice({ taskId: "b" })}`),
    // Spoofed <tool-use-id> inside <summary> with no real top-level <tool-use-id>
    userTaskNotification(xmlNotice({ summary: "printed <tool-use-id>toolu_spoofed</tool-use-id>" })),
    // Non-text content block (tool_result) inside task-notification origin
    userTaskNotification([
      { type: "tool_result", tool_use_id: "toolu_tr", is_error: false, content: "ok" },
      { type: "text", text: xmlNotice({ toolUseId: "toolu_with_tr" }) },
    ]),
    // Empty array / missing content
    userTaskNotification([]),
    userTaskNotification(null),
    // Contradictory provenance fields
    userTaskNotification(xmlNotice({ toolUseId: "toolu_bad_turn" }), { turnOrigin: "human" }),
    userTaskNotification(xmlNotice({ toolUseId: "toolu_bad_prompt" }), { promptSource: "user" }),
  ];

  for (const c of cases) {
    out(c);
    out({ type: "result", subtype: "success", stop_reason: "end_turn" });
  }
  await flush();

  const wakes = events.filter((e) => e.type === "wake");
  assert.equal(wakes.length, cases.length, "every malformed task-notification emits a wake event");
  for (let i = 0; i < wakes.length; i++) {
    assert.deepEqual(wakes[i], { type: "wake", malformed: true }, `case #${i} must emit malformed:true`);
  }
  assert.ok(events.some((e) => e.type === "tool" && e.phase === "result" && e.id === "toolu_tr"), "tool_result still emitted");
});

test("owner-pasted text or tool_result looking like a task-notification emits NO wake event", async (t) => {
  const { events, out, flush } = makeAdapterHarness(t);
  const spoofText = xmlNotice({ toolUseId: "toolu_real_agent" });

  // No origin field at all (normal user echo)
  out({ type: "user", message: { role: "user", content: spoofText } });
  // Explicit human origin
  out({ type: "user", origin: { kind: "human" }, turnOrigin: "human", promptSource: "user", message: { role: "user", content: spoofText } });
  // Array text block with human origin
  out({ type: "user", origin: { kind: "user" }, message: { role: "user", content: [{ type: "text", text: spoofText }] } });
  // Tool result containing notification text
  out({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_read", content: spoofText }] } });
  out({ type: "result", subtype: "success", stop_reason: "end_turn" });
  await flush();

  assert.deepEqual(events.filter((e) => e.type === "wake"), [], "non-notification provenance must never emit wake");
  assert.ok(events.some((e) => e.type === "tool" && e.phase === "result" && e.id === "toolu_read"));
});

test("toTimeline fails open when a malformed/owner wake precedes a valid agent wake in the same turn, and on mixed owner+wake turns", () => {
  const ev = (list) => list.map((e, i) => ({ seq: i, ts: 1700000000000 + i, ...e }));
  const done = [{ type: "turn_done" }, { type: "status", status: "idle" }];

  // Malformed wake followed by valid agent wake in the SAME turn -> must stay visible
  const malformedThenValid = ev([
    { type: "input", text: "agent task", senderId: "rn-lead" },
    { type: "tool", phase: "call", id: "toolu_agent", name: "Bash", input: { run_in_background: true } },
    { type: "tool", phase: "result", id: "toolu_agent" },
    { type: "output", text: "started" },
    ...done,
    { type: "status", status: "running" },
    { type: "wake", malformed: true },
    { type: "wake", toolUseIds: ["toolu_agent"], noticeCount: 1 },
    { type: "output", text: "must stay visible" },
    ...done,
  ]);
  const tl1 = toTimeline(malformedThenValid);
  const reply1 = tl1.find((e) => e.item.text === "must stay visible");
  assert.equal(reply1.turnOwner, undefined, "valid wake after malformed wake in same turn must stay visible");
  assert.equal(computeBackstageRuns(tl1, true, { hasVsFence, isFailedTool }).has(reply1), false);

  // Owner-origin wake followed by valid agent wake in the SAME turn -> must stay visible
  const ownerWakeThenAgentWake = ev([
    { type: "input", text: "owner cmd", owner: true },
    { type: "tool", phase: "call", id: "toolu_owner", name: "Bash", input: { run_in_background: true } },
    { type: "tool", phase: "result", id: "toolu_owner" },
    { type: "output", text: "owner started" },
    ...done,
    { type: "input", text: "agent cmd", senderId: "rn-lead" },
    { type: "tool", phase: "call", id: "toolu_agent", name: "Bash", input: { run_in_background: true } },
    { type: "tool", phase: "result", id: "toolu_agent" },
    { type: "output", text: "agent started" },
    ...done,
    { type: "status", status: "running" },
    { type: "wake", toolUseIds: ["toolu_owner"], noticeCount: 1 },
    { type: "wake", toolUseIds: ["toolu_agent"], noticeCount: 1 },
    { type: "output", text: "mixed wake reply" },
    ...done,
  ]);
  const tl2 = toTimeline(ownerWakeThenAgentWake);
  const reply2 = tl2.find((e) => e.item.text === "mixed wake reply");
  assert.equal(reply2.turnOwner, undefined, "agent wake after owner wake in same turn must stay visible");
  assert.equal(computeBackstageRuns(tl2, true, { hasVsFence, isFailedTool }).has(reply2), false);

  // Owner turn with agent wake arriving mid-turn -> stays owner
  const ownerPlusWake = ev([
    { type: "input", text: "agent cmd", senderId: "rn-lead" },
    { type: "tool", phase: "call", id: "toolu_agent", name: "Bash", input: { run_in_background: true } },
    { type: "tool", phase: "result", id: "toolu_agent" },
    { type: "output", text: "agent started" },
    ...done,
    { type: "input", text: "owner question", owner: true },
    { type: "wake", toolUseIds: ["toolu_agent"], noticeCount: 1 },
    { type: "output", text: "owner answer" },
    ...done,
  ]);
  const tl3 = toTimeline(ownerPlusWake);
  const reply3 = tl3.find((e) => e.item.text === "owner answer");
  assert.equal(reply3.turnOwner, "owner");
  assert.equal(computeBackstageRuns(tl3, true, { hasVsFence, isFailedTool }).has(reply3), false);

  // Agent wake turn into which owner steers -> owner message and reply stay owner
  const wakeThenOwner = ev([
    { type: "input", text: "agent cmd", senderId: "rn-lead" },
    { type: "tool", phase: "call", id: "toolu_agent", name: "Bash", input: { run_in_background: true } },
    { type: "tool", phase: "result", id: "toolu_agent" },
    { type: "output", text: "agent started" },
    ...done,
    { type: "status", status: "running" },
    { type: "wake", toolUseIds: ["toolu_agent"], noticeCount: 1 },
    { type: "input", text: "owner steer", owner: true },
    { type: "output", text: "reply after owner steer" },
    ...done,
  ]);
  const tl4 = toTimeline(wakeThenOwner);
  const ownerInput = tl4.find((e) => e.item.text === "owner steer");
  const reply4 = tl4.find((e) => e.item.text === "reply after owner steer");
  assert.equal(ownerInput.turnOwner, "owner");
  assert.equal(reply4.turnOwner, "owner");
  const runs4 = computeBackstageRuns(tl4, true, { hasVsFence, isFailedTool });
  assert.equal(runs4.has(ownerInput), false);
  assert.equal(runs4.has(reply4), false);
});

test("old stored logs without wake events keep existing visibility behavior", () => {
  const ev = (list) => list.map((e, i) => ({ seq: i, ts: 1700000000000 + i, ...e }));
  const done = [{ type: "turn_done" }, { type: "status", status: "idle" }];
  const oldLog = ev([
    { type: "input", text: "agent task", senderId: "rn-lead" },
    { type: "tool", phase: "call", id: "toolu_old", name: "Bash", input: { run_in_background: true } },
    { type: "tool", phase: "result", id: "toolu_old" },
    { type: "output", text: "started" },
    ...done,
    // Legacy self-opened turn with no wake event
    { type: "status", status: "running" },
    { type: "output", text: "legacy bg reply" },
    ...done,
    { type: "input", text: "owner q", owner: true },
    { type: "output", text: "owner a" },
    ...done,
  ]);
  const tl = toTimeline(oldLog);
  const legacyReply = tl.find((e) => e.item.text === "legacy bg reply");
  const ownerReply = tl.find((e) => e.item.text === "owner a");
  assert.equal(legacyReply.turnOwner, undefined);
  assert.equal(ownerReply.turnOwner, "owner");
  const runs = computeBackstageRuns(tl, true, { hasVsFence, isFailedTool });
  assert.equal(runs.has(legacyReply), false);
  assert.equal(runs.has(ownerReply), false);
});

test("end-to-end: claude stdout task-notification flows through Runner, stored JSONL, runner HTTP server, RunnerBackend, resolveWakeTurnOwner, and backstage fold", async (t) => {
  const root = mkdtempSync(path.join(process.env.VS_TEST_TMPDIR || os.tmpdir(), "vs-claude-wake-e2e-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let child;
  const spawnImpl = () => {
    child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => child.emit("exit", null, "SIGTERM");
    return child;
  };
  const out = (o) => child.stdout.write(JSON.stringify(o) + "\n");
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (pred, label) => {
    const end = Date.now() + 3000;
    while (Date.now() < end) {
      if (pred()) return;
      await wait(15);
    }
    throw new Error(`timed out waiting for ${label}`);
  };

  const runnerHome = path.join(root, "runner");
  const adapter = createClaudeAdapter({
    spawnImpl,
    command: process.execPath,
    mcp: false,
    promptsDir: path.join(root, "prompts"),
  });
  const runner = new Runner({ dir: runnerHome, adapters: { claude: adapter }, parkGraceMs: 60_000, bgProbe: null });
  t.after(() => runner.shutdown());
  const srv = createServer(runner, { token: "test-tok" });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => srv.close(() => resolve())));
  writeDiscovery(runnerHome, { port: srv.address().port, token: "test-tok", lockStartedAt: Date.now() });

  const id = runner.create({ provider: "claude", cwd: root, meta: { role: "lead" } });
  const events = () => runner.timeline(id);

  // Turn 1: agent-origin turn starts background task toolu_e2e_agent_0001
  runner.send(id, "run background check", { senderId: "rn-lead" });
  await until(() => Boolean(child), "child spawned");
  out({ type: "system", subtype: "init", session_id: "s-e2e", model: "m" });
  out({ type: "assistant", message: { content: [{ type: "tool_use", id: "toolu_e2e_agent_0001", name: "Bash", input: { command: "echo hi", run_in_background: true } }] } });
  out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_e2e_agent_0001", is_error: false }] } });
  out({ type: "assistant", message: { content: [{ type: "text", text: "agent task launched" }] } });
  out({ type: "result", subtype: "success", stop_reason: "end_turn" });
  await until(() => runner.status(id).status === "idle", "turn 1 idle");

  // Turn 2: owner-origin turn starts background task toolu_e2e_owner_0002
  runner.send(id, "owner background build", { owner: true });
  await until(() => runner.status(id).status === "running", "turn 2 running");
  out({ type: "assistant", message: { content: [{ type: "tool_use", id: "toolu_e2e_owner_0002", name: "Bash", input: { command: "echo build", run_in_background: true } }] } });
  out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_e2e_owner_0002", is_error: false }] } });
  out({ type: "assistant", message: { content: [{ type: "text", text: "owner task launched" }] } });
  out({ type: "result", subtype: "success", stop_reason: "end_turn" });
  await until(() => runner.status(id).status === "idle", "turn 2 idle");

  // Turn 3: real background task-notification for agent task -> MUST fold
  out(userTaskNotification(xmlNotice({ taskId: "bg-1", toolUseId: "toolu_e2e_agent_0001" })));
  out({ type: "assistant", message: { content: [{ type: "text", text: "agent bg completed" }] } });
  out({ type: "result", subtype: "success", stop_reason: "end_turn" });
  await until(() => events().some((e) => e.type === "output" && e.text === "agent bg completed") && runner.status(id).status === "idle", "turn 3 idle");

  // Turn 4: real background task-notification for owner task -> MUST stay visible
  out(userTaskNotification(xmlNotice({ taskId: "bg-2", toolUseId: "toolu_e2e_owner_0002" })));
  out({ type: "assistant", message: { content: [{ type: "text", text: "owner bg completed" }] } });
  out({ type: "result", subtype: "success", stop_reason: "end_turn" });
  await until(() => events().some((e) => e.type === "output" && e.text === "owner bg completed") && runner.status(id).status === "idle", "turn 4 idle");

  // Turn 5: owner pastes text resembling a task-notification referencing agent's tool id -> NO wake, stays owner & visible
  runner.send(id, xmlNotice({ taskId: "spoof", toolUseId: "toolu_e2e_agent_0001" }), { owner: true });
  await until(() => runner.status(id).status === "running", "turn 5 running");
  out({ type: "user", origin: { kind: "human" }, turnOrigin: "human", promptSource: "user", message: { role: "user", content: xmlNotice({ taskId: "spoof", toolUseId: "toolu_e2e_agent_0001" }) } });
  out({ type: "assistant", message: { content: [{ type: "text", text: "reply to pasted xml" }] } });
  out({ type: "result", subtype: "success", stop_reason: "end_turn" });
  await until(() => events().some((e) => e.type === "output" && e.text === "reply to pasted xml") && runner.status(id).status === "idle", "turn 5 idle");

  // Verify the stored JSONL log directly contains exactly the two real wake events
  const logRaw = readFileSync(runner.store.file(id), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  const loggedWakes = logRaw.filter((e) => e.type === "wake");
  assert.deepEqual(
    loggedWakes.map((e) => ({ toolUseIds: e.toolUseIds, noticeCount: e.noticeCount })),
    [
      { toolUseIds: ["toolu_e2e_agent_0001"], noticeCount: 1 },
      { toolUseIds: ["toolu_e2e_owner_0002"], noticeCount: 1 },
    ],
  );

  // Verify through real RunnerClient (via discovery) + RunnerBackend (both full and tail-windowed reads)
  const rc = new RunnerClient({ home: runnerHome, caller: null });
  const backend = Object.create(RunnerBackend.prototype);
  backend.rc = rc;

  for (const page of [
    await backend.fetchAgentTimeline(id),
    await backend.fetchAgentTimeline(id, { direction: "tail", limit: 20 }),
  ]) {
    const byText = (txt) => page.entries.find((e) => e.item.text === txt);
    const agentBg = byText("agent bg completed");
    const ownerBg = byText("owner bg completed");
    const pastedReply = byText("reply to pasted xml");
    assert.ok(agentBg && ownerBg && pastedReply);
    assert.equal(agentBg.turnOwner, "rn-lead");
    assert.equal(ownerBg.turnOwner, undefined);
    assert.equal(pastedReply.turnOwner, "owner");

    const runs = computeBackstageRuns(page.entries, true, { hasVsFence, isFailedTool });
    assert.equal(runs.has(agentBg), true, "agent background wake reply MUST be folded");
    assert.equal(runs.has(ownerBg), false, "owner background wake reply MUST stay visible");
    assert.equal(runs.has(pastedReply), false, "reply to owner-pasted notification XML MUST stay visible");
  }
});
