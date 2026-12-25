import assert from "node:assert/strict";
import test from "node:test";
import { mockPhonePickerLabel, mockPickerLabel, readChatSpot, restoreChatSpot, splitBareRefs, toolRunSummary, unfoldMixedWork } from "../src/mockChat.ts";
import { groupToolRuns, isWorkEntry } from "../src/toolRuns.ts";

const tool = (name, extra = {}) => ({ item: { type: "tool_call", name, status: "completed", detail: {}, ...extra } });
const failed = name => tool(name, { status: "failed" });
const running = name => tool(name, { status: "running" });
const row = type => ({ item: { type, text: type } });
const refs = text => splitBareRefs(text).filter(part => part.ref).map(part => part.text);

test("toolRunSummary counts tools, failures and what is still running", () => {
  const all = () => true, none = () => false;
  assert.equal(toolRunSummary([tool("Read")], all), "1 tool");
  assert.equal(toolRunSummary([tool("Read"), tool("Bash")], all), "2 tools");
  const mixed = [row("reasoning"), tool("Read"), failed("Bash"), running("Grep"), running("Edit"), tool("Read")];
  assert.equal(toolRunSummary(mixed, all), "5 tools, 1 failed, 2 still running");
  assert.equal(toolRunSummary(mixed, none), "5 tools, 1 failed", "left open by a turn that ended");
  assert.equal(toolRunSummary(mixed, entry => entry === mixed[3]), "5 tools, 1 failed, 1 still running");
  assert.equal(toolRunSummary([tool("Bash", { detail: { exitCode: 2 } })], all), "1 tool, 1 failed");
});

test("toolRunSummary names a run without tools", () => {
  assert.equal(toolRunSummary([row("reasoning")], () => true), "Thinking");
  assert.equal(toolRunSummary([row("reasoning"), row("todo")], () => true), "Plan");
  assert.equal(toolRunSummary([], () => true), "Thinking");
  assert.equal(toolRunSummary([{}, tool("Read")], () => true), "1 tool", "an entry without an item is skipped");
});

test("unfoldMixedWork takes out a stretch that is only partly folded, and nothing else", () => {
  const partly = [row("reasoning"), failed("Bash"), tool("Read")];
  const whole = [row("reasoning"), tool("Read")];
  const never = [failed("Bash"), running("Read")];
  const message = row("assistant_message"), input = row("user_message");
  const run = { key: "a" };
  const folded = new Map([[partly[0], run], [partly[2], run], [message, run], [whole[0], run], [whole[1], run]]);
  unfoldMixedWork([...partly, message, ...whole, input, ...never], folded);
  assert.deepEqual([...folded.keys()], [message, ...whole]);
});

test("unfoldMixedWork: two different folds in one stretch, a stretch at the end, and empty input", () => {
  const steps = [tool("Read"), tool("Bash")];
  const folded = new Map([[steps[0], { key: "a" }], [steps[1], { key: "b" }]]);
  unfoldMixedWork([row("user_message"), ...steps], folded);
  assert.equal(folded.size, 0);
  const untouched = new Map([[steps[0], {}]]);
  unfoldMixedWork([], untouched);
  assert.equal(untouched.size, 1);
});

test("mockPickerLabel", () => {
  assert.equal(mockPickerLabel({ provider: "Gemini", model: "gemini-4-neon", thinking: "Medium" }), "gemini-4-neon, medium thinking");
  assert.equal(mockPickerLabel({ model: "claude-opus-5-6" }), "claude-opus-5-6");
  assert.equal(mockPickerLabel({ provider: "Claude", model: "Default", thinking: "Default" }), "Claude default");
  assert.equal(mockPickerLabel({ model: "Default" }), "Default");
  assert.equal(mockPickerLabel({ provider: "→ Codex", model: "gpt-6.2-sol", thinking: "High" }), "→ gpt-6.2-sol, high thinking", "a switch that is still pending keeps its arrow");
});

test("mockPhonePickerLabel", () => {
  assert.equal(mockPhonePickerLabel({ provider: "Gemini", model: "gemini-4-neon", thinking: "Medium" }), "gemini-4-neon");
  assert.equal(mockPhonePickerLabel({ provider: "Claude", model: "claude-sonnet-4-20250514", thinking: "High" }), "claude-sonnet-4");
  assert.equal(mockPhonePickerLabel({ provider: "Claude", model: "Default", thinking: "Default" }), "Claude default");
  assert.equal(mockPhonePickerLabel({ model: "Default" }), "Default");
  assert.equal(mockPhonePickerLabel({ provider: "→ Codex", model: "gpt-6.2-sol", thinking: "High" }), "→ gpt-6.2-sol");
});

test("splitBareRefs links bare mentions and loses no text", () => {
  assert.deepEqual(splitBareRefs("That's idea-729; msg:-1 is gone."), [
    { text: "That's ", ref: false }, { text: "idea-729", ref: true }, { text: "; ", ref: false },
    { text: "msg:-1", ref: true }, { text: " is gone.", ref: false },
  ]);
  assert.deepEqual(refs("(msg:-20), idea-999."), ["msg:-20", "idea-999"]);
  for (const text of ["", "plain", "idea-1", "a idea-1 b msg:-2", "src/idea-12/x"]) {
    assert.equal(splitBareRefs(text).map(part => part.text).join(""), text);
  }
  assert.deepEqual(splitBareRefs(""), []);
});

test("splitBareRefs leaves paths, longer words and out-of-range numbers alone", () => {
  for (const text of ["src/idea-12/x", "my-idea-12", "idea-12-b", "idea-12.md", "idea-0", "idea-", "msg:-0", "msg:-21", "msg:-100", "msg:3", "#idea-4", "@idea-4"]) {
    assert.deepEqual(refs(text), [], text);
  }
});

test("reader's place: newest message, no list, and an unmounted message", () => {
  assert.equal(readChatSpot(null), null);
  assert.equal(readChatSpot({ scrollHeight: 1000, scrollTop: 541, clientHeight: 400 }), "bottom", "within 60px of the end");
  const list = { scrollHeight: 1200, scrollTop: 0, getBoundingClientRect: () => ({ top: 50 }) };
  restoreChatSpot(list, "bottom");
  assert.equal(list.scrollTop, 1200);
  const message = { isConnected: true, getBoundingClientRect: () => ({ top: 250 }) };
  list.scrollTop = 300;
  restoreChatSpot(list, { el: message, offset: 20 });
  assert.equal(list.scrollTop, 480, "the message is back 20px below the top edge");
  restoreChatSpot(list, { el: { ...message, isConnected: false }, offset: 20 });
  restoreChatSpot(list, null);
  restoreChatSpot(null, "bottom");
  assert.equal(list.scrollTop, 480);
});

test("foldAll puts failed, running, sub-agent and plan rows in one run", () => {
  const steps = [row("reasoning"), tool("Read"), failed("Bash"), tool("Task"), row("todo"), running("Edit")];
  const entries = [row("user_message"), ...steps, row("assistant_message")];
  assert.ok(steps.every(isWorkEntry));
  assert.equal(isWorkEntry(entries[0]), false);
  assert.equal(isWorkEntry(undefined), false);
  const on = groupToolRuns(entries, true, undefined, undefined, true, true);
  assert.deepEqual(on.map(group => group.kind), ["entry", "run", "entry"]);
  assert.deepEqual(on[1].entries, steps);
  assert.equal(on[1].startIndex, 1);
  assert.equal(on[2].index, 7);
  const off = groupToolRuns(entries, true, undefined, undefined, true);
  assert.ok(off.some(group => group.kind === "entry" && group.entry === steps[2]), "without it a failed tool keeps its own row");
});

test("foldAll makes one tool a line of its own, but not one thought or plan", () => {
  const kinds = (entry, foldAll) => groupToolRuns([entry], true, undefined, undefined, true, foldAll).map(group => group.kind);
  assert.deepEqual(kinds(failed("Bash"), true), ["run"]);
  assert.deepEqual(kinds(tool("Read"), true), ["run"]);
  assert.deepEqual(kinds(tool("Read"), false), ["entry"]);
  assert.deepEqual(kinds(row("reasoning"), true), ["entry"]);
  assert.deepEqual(kinds(row("todo"), true), ["entry"]);
});

test("foldAll still respects sameGroup and collapse off", () => {
  const steps = [tool("Read"), failed("Bash"), tool("Read"), tool("Read")];
  const apart = groupToolRuns(steps, true, undefined, (a, b) => steps.indexOf(a) < 2 === steps.indexOf(b) < 2, true, true);
  assert.deepEqual(apart.map(group => group.count), [2, 2]);
  assert.deepEqual(groupToolRuns(steps, false, undefined, undefined, true, true).map(group => group.kind), ["entry", "entry", "entry", "entry"]);
});
