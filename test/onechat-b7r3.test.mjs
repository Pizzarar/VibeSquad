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
const { laneChipsContext, recordOwnerReply, withPilotChatChips } = await import("../server/lead-handoff.mjs");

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

test("owner reply recorded on chat is in the chips for handoff/re-prime, truncated, and not resent on chat", () => {
  const opts = { rootDir: dir, baseHome: vsHome };
  const long = "Please ship B7 now. " + "x".repeat(2000);
  withPilotChatChips({ ...pilot, id: "rn-lead2" }, [], long, opts);
  const chips = laneChipsContext({ teamId: "vibesquad", laneId: "vibesquad", lead: { ...pilot, id: "rn-lead2" }, baseHome: vsHome });
  assert.match(chips, /## Latest owner reply/);
  assert.match(chips, /Please ship B7 now\./);
  assert.ok(chips.length <= 6000);
  assert.ok(!chips.includes("x".repeat(700)), "reply is capped");
  // Chat chips exclude the reply, so the next chat turn's unchanged-chip dedup still holds.
  assert.equal(withPilotChatChips({ ...pilot, id: "rn-lead2" }, [], "again", opts), "again");
  // Lane with no recorded reply: block has no reply section (byte-identical to before).
  recordOwnerReply({ teamId: "vibesquad", laneId: "other", text: "x", baseHome: vsHome });
  assert.doesNotMatch(laneChipsContext({ teamId: "vibesquad", laneId: "nolane", baseHome: vsHome }), /owner reply/);
});

test.after(() => rmSync(dir, { recursive: true, force: true }));
