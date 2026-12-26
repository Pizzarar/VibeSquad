import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { createPlugin } from "../server/hooks/agent-duties.ts";
import { readInboxCards, writeInboxCards } from "../server/inbox.mjs";
import { directionServer, team } from "./helpers/desk-direction.mjs";
import { ownerHeaders } from "./helpers/local-owner.mjs";

const cli = fileURLToPath(new URL("../cli/vs.mjs", import.meta.url));
const run = promisify(execFile);
const freeze = { commit: "a1b2c3d", at: "2026-12-12T12:00:00Z", release: "1.2.3", items: ["idea-2", "decision:3"] };
const stopped = { polishStopped: true, releaseFreeze: freeze };

async function setup(t) {
  const { home, file, base } = await directionServer(t);
  const configure = (direction, bug = { id: "repairs", kind: "bug" }) => {
    const lanes = [...team.lanes, { id: "desk" }, bug];
    writeFileSync(file, JSON.stringify({ teams: [{ ...team, lanes, direction }, { id: "other", lanes: [] }] }));
  };
  configure(stopped);
  writeInboxCards(["desk", "repairs", "desk", "desk"].map((laneId, i) => ({
    id: "idea-" + (i + 1), teamId: i === 3 ? "other" : team.id, laneId, title: "Card", text: "Card", status: "parked",
  })), home);
  const headers = ownerHeaders({ "content-type": "application/json" });
  const post = body => fetch(base + "/__vibesquad/inbox/triage", { method: "POST", headers, body: JSON.stringify(body) });
  const triage = (args, port = new URL(base).port) => run(process.execPath, [cli, "inbox", "triage", ...args], {
    env: { ...process.env, VIBESQUAD_PORT: port },
  });
  return { home, configure, post, triage, cards: () => readInboxCards(home) };
}

test("HTTP acceptance checks the stored Squad and lane, requires a real ref and records it", async t => {
  const { post, cards } = await setup(t);
  const accept = { action: "update", cardId: "idea-1", patch: { status: "accepted" } };
  for (const patch of [accept.patch, { ...accept.patch, teamId: "other" }, { ...accept.patch, laneId: "repairs" }]) {
    const res = await post({ ...accept, patch });
    assert.equal(res.status, 403);
    assert.match((await res.json()).error, /polishStopped.*--owner-go/);
  }
  for (const ownerGo of ["", "  ", 42]) assert.equal((await post({ ...accept, ownerGo })).status, 400);
  assert.equal(cards()[0].status, "parked");
  assert.equal((await post({ ...accept, ownerGo: " 12-15 GO " })).status, 200);
  assert.equal(cards()[0].ownerGo, "12-15 GO");
  assert.equal((await post({ ...accept, patch: { status: "parked" } })).status, 200);
  assert.equal((await post(accept)).status, 403, "a previous approval cannot be reused");
  assert.equal((await post({ ...accept, cardId: "idea-4" })).status, 200);
});

test("CLI through HTTP and offline fallback enforce the same acceptance rule", async t => {
  const { triage, cards } = await setup(t);
  const accept = ["--accept", "idea-1", "--lane", "desk"];
  await assert.rejects(triage(accept), e => e.code !== 0 && /403.*--owner-go/.test(e.stderr));
  await assert.rejects(triage(["--set-status", "idea-1", "--status", "accepted"], "1"), /--owner-go/);
  for (const ref of ["", "  ", "--lane"]) await assert.rejects(triage([...accept, "--owner-go", ref]), /non-empty/);
  await triage([...accept, "--owner-go", "12-15 GO"]);
  assert.equal(cards()[0].status, "accepted");
  assert.equal(cards()[0].ownerGo, "12-15 GO");
  await triage(["--accept", "idea-2"]);
  assert.equal(cards()[1].status, "accepted");
});

test("legacy bug flags and fallback ids stay exempt, freeze alone allows acceptance", async t => {
  const { post, configure } = await setup(t);
  const accept = { action: "update", cardId: "idea-1", patch: { status: "accepted" } };
  configure(stopped, { id: "repairs", bug: true });
  assert.equal((await post({ ...accept, cardId: "idea-2" })).status, 200);
  configure(stopped, { id: "bug-chaser" });
  assert.equal((await post({ action: "bounce", cardId: "idea-1", laneId: "bug-chaser" })).status, 200);
  assert.equal((await post(accept)).status, 200);
  assert.equal((await post({ ...accept, patch: { status: "parked" } })).status, 200);
  assert.equal((await post({ action: "merge", targetId: "idea-3", sourceIds: ["idea-1"] })).status, 200);
  assert.equal((await post({ action: "archive", cardId: "idea-2" })).status, 200);
  configure({ releaseFreeze: freeze });
  assert.equal((await post({ ...accept, cardId: "idea-3" })).status, 200);
});

test("lead and Buddy boots reflect current Squad Direction with or without lane artifacts", async t => {
  const { home, configure } = await setup(t);
  const hooks = new Map();
  const stop = createPlugin({ startWatcher: false, briefRoot: home })({
    before: (name, fn) => { hooks.set(name, fn); return () => hooks.delete(name); },
    on: () => () => {},
  });
  t.after(stop);
  async function boot(role, systemPrompt = "") {
    const request = { config: { provider: "claude", cwd: home, systemPrompt }, labels: { team: team.id, lane: "desk", role } };
    const out = await hooks.get("agent.create")({ request });
    return (out ?? request).config.systemPrompt;
  }
  const lead = await boot("lead");
  assert.match(lead, /^Direction: polishStopped=true .*--owner-go .*releaseFreeze=a1b2c3d release=1.2.3 items=2$/m);
  const dir = join(home, "docs", "lanes", "desk");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "SPEC.md"), "Lane spec");
  const buddy = await boot("brainstorm");
  assert.match(buddy, /Lane spec/);
  assert.match(buddy, /^Direction: polishStopped=true .*releaseFreeze=a1b2c3d/m);
  const worker = await boot("worker");
  assert.deepEqual(
    worker.match(/^Direction:.*$/gm),
    ['Direction: polishStopped=true — discretionary polish is stopped. Non-bug inbox accepts require --owner-go "<ref>". releaseFreeze=a1b2c3d release=1.2.3 items=2'],
  );
  configure({ releaseFreeze: { ...freeze, release: "next\nrelease" } });
  assert.deepEqual((await boot("lead", lead)).match(/^Direction:.*$/gm), ["Direction: releaseFreeze=a1b2c3d release=next release items=2"]);
  configure({ polishStopped: true });
  assert.match(await boot("lead"), /^Direction: polishStopped=true [^\n]+$/m);
  configure({ polishStopped: false });
  assert.doesNotMatch(await boot("brainstorm", buddy), /^Direction:/m);
  assert.doesNotMatch(await boot("lead"), /^Direction:/m);
  // Fresh plugin instance so the earlier worker boot's canary-in-flight slot doesn't block this check.
  const clearedHooks = new Map();
  const stopCleared = createPlugin({ startWatcher: false, briefRoot: home })({
    before: (name, fn) => { clearedHooks.set(name, fn); return () => clearedHooks.delete(name); },
    on: () => () => {},
  });
  t.after(stopCleared);
  const bootClearedWorker = async (systemPrompt = "") => {
    const request = { config: { provider: "claude", cwd: home, systemPrompt }, labels: { team: team.id, lane: "desk", role: "worker" } };
    const out = await clearedHooks.get("agent.create")({ request });
    return (out ?? request).config.systemPrompt;
  };
  assert.doesNotMatch(await bootClearedWorker(worker), /^Direction:/m);
});
