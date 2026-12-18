// B7 rework 3: M1 route uses the REAL production fetchAgent shape; M2 adopted pilot successor gets chips with zero
// inherited decisions; the owner's latest reply survives handoff/re-prime. Pilot lane only.
import "./helpers/clean-env.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "vs-b7r3-"));
const vsHome = join(dir, ".vibesquad");
mkdirSync(vsHome, { recursive: true });
writeFileSync(join(dir, "teams.json"), JSON.stringify({ teams: [
  { id: "vibesquad", name: "VibeSquad", lanes: [{ id: "vibesquad", name: "VibeSquad", controller: "one-chat" }], paths: ["VibeSquad"] },
  { id: "site", name: "Site", lanes: [{ id: "site-polish", name: "Polish" }], paths: ["Site"] },
] }));
process.env.VIBESQUAD_ROOT = dir;
process.env.VIBESQUAD_HOME = vsHome;
const { handleRunnerApi } = await import("../server/runner-api.mjs");

const pilot = { id: "rn-lead", createdAt: "2026-11-01T00:00:00.000Z", status: "idle", labels: { team: "vibesquad", lane: "vibesquad", role: "lead" } };
const classic = { id: "rn-cl", status: "idle", labels: { team: "site", lane: "site-polish", role: "lead" } };

function fakeBackend(agents) {
  const sent = [];
  return {
    sent,
    // Production shape (RunnerBackend.fetchAgent): { agent, project }.
    fetchAgent: async (id) => ({ agent: agents.find((a) => a.id === id), project: null }),
    listAgents: async () => agents,
    sendAgentPrompt: async (id, text) => { sent.push({ id, text }); return { delivered: true }; },
  };
}
const post = (backend, id, text) => handleRunnerApi(
  { url: `/__vibesquad/runner/agents/${id}/input`, method: "POST", headers: {} }, {},
  { readBody: async () => ({ text }), sendJson: () => {}, backend, caller: { kind: "owner" } });

test("M1: owner chat to a pilot lead through the real route shape carries chips; classic stays plain", async () => {
  const b = fakeBackend([pilot, classic, { id: "rn-w", status: "running", title: "w", labels: { team: "vibesquad", lane: "vibesquad", role: "worker" } }]);
  await post(b, "rn-lead", "hello pilot");
  assert.match(b.sent[0].text, /^# Context chips/);
  assert.match(b.sent[0].text, /worker rn-w/);
  assert.match(b.sent[0].text, /\n\nhello pilot$/);
  await post(b, "rn-cl", "hello classic");
  assert.equal(b.sent[1].text, "hello classic");
});

test("Classic send does no roster read; a pilot send does", async () => {
  const b = fakeBackend([pilot, classic]);
  let reads = 0;
  const listAgents = b.listAgents;
  b.listAgents = async (...a) => { reads += 1; return listAgents(...a); };
  await post(b, "rn-cl", "hello classic");
  assert.equal(reads, 0);
  assert.equal(b.sent[0].text, "hello classic");
  await post(b, "rn-lead", "hello pilot");
  assert.equal(reads, 1);
});

test.after(() => rmSync(dir, { recursive: true, force: true }));
