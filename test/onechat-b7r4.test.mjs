// B7 rework 5: chip plumbing only (accepted-only delivery, decision cap). The owner-reply store returns as unit B7b.
import "./helpers/clean-env.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "vs-b7r4-"));
const vsHome = join(dir, ".vibesquad");
mkdirSync(vsHome, { recursive: true });
writeFileSync(join(dir, "teams.json"), JSON.stringify({ teams: [
  { id: "vibesquad", name: "VibeSquad", lanes: [{ id: "vibesquad", name: "VibeSquad", controller: "one-chat" }, { id: "-odd-", name: "Odd", controller: "one-chat" }], paths: ["VibeSquad"] },
  { id: "site", name: "Site", lanes: [{ id: "site-polish", name: "Polish" }, { id: "odd", name: "Odd2", controller: "one-chat" }], paths: ["Site"] },
] }));
process.env.VIBESQUAD_ROOT = dir;
process.env.VIBESQUAD_HOME = vsHome;
const { handleRunnerApi } = await import("../server/runner-api.mjs");
const lh = await import("../server/lead-handoff.mjs");
const { buildContextChips } = await import("../server/context-chips.mjs");
const { answerCommitment, listCommitments } = await import("../server/commitments.mjs");

const pilot = { id: "rn-lead", createdAt: "2026-11-01T00:00:00.000Z", status: "idle", labels: { team: "vibesquad", lane: "vibesquad", role: "lead" } };

function backend(agents, sendImpl) {
  return {
    fetchAgent: async (id) => ({ agent: agents.find((a) => a.id === id), project: null }),
    listAgents: async () => agents,
    sendAgentPrompt: sendImpl ?? (async () => ({ delivered: true })),
  };
}
const post = (b, id, text) => handleRunnerApi(
  { url: `/__vibesquad/runner/agents/${id}/input`, method: "POST", headers: {} }, {},
  { readBody: async () => ({ text }), sendJson: () => {}, backend: b, caller: { kind: "owner" } });

test("6: inherited decisions sit inside the cap (12 + '…and N more'), total under 6000", () => {
  const decisions = Array.from({ length: 40 }, (_, i) => ({ id: `ny-${i}`, ask: "q".repeat(300) }));
  const out = buildContextChips({ laneId: "x", decisions });
  assert.equal((out.match(/^- ny-\d+ /gm) || []).length, 12);
  assert.match(out, /…and 28 more/);
  assert.ok(out.length <= 6000);
  assert.ok(buildContextChips({ laneId: "x", decisions, work: Array.from({ length: 8 }, (_, i) => ({ workId: `w${i}`, summary: "s".repeat(400) })) }).length <= 6000);
});

test("chips count as delivered only after the runner accepts: a not-delivered input re-sends them", async () => {
  const p = { ...pilot, id: "rn-lead-acc" };
  const sent = [];
  let ok = false;
  const b = backend([p], async (id, text) => { sent.push(text); return { delivered: ok }; });
  await post(b, p.id, "one");
  ok = true;
  await post(b, p.id, "two");
  // K6 auto-intake creates an open `ask` for "two"; closing it as answered returns chips to their delivered hash.
  const scope = { teamId: "vibesquad", laneId: "vibesquad" };
  for (const c of listCommitments(scope, { open: true }, { rootDir: vsHome })) {
    await answerCommitment(scope, c.id, {}, { rootDir: vsHome });
  }
  await post(b, p.id, "three");
  assert.match(sent[0], /^# Context chips/);
  assert.match(sent[1], /^# Context chips/, "first send was dropped, so chips go again");
  assert.equal(sent[2], "three");
});

test("r6 L1: Classic sends make no fetchAgent call (pre-B7 baseline); pilot lead send still gets chips", async () => {
  const classic = { id: "rn-classic", createdAt: "2026-11-01T00:00:00.000Z", status: "idle", labels: { team: "site", lane: "site-polish", role: "lead" } };
  let fetches = 0;
  const b = backend([classic, { ...pilot, id: "rn-lead-l1" }]);
  const f = b.fetchAgent; b.fetchAgent = async (id) => { fetches++; return f(id); };
  const sent = [];
  b.sendAgentPrompt = async (id, text) => { sent.push({ id, text }); return { delivered: true }; };
  b.live = { known: new Map([["rn-classic", classic]]) };
  await post(b, "rn-classic", "hello");
  assert.equal(fetches, 0, "known classic agent: no runner read");
  assert.equal(sent[0].text, "hello");
  await post(b, "rn-lead-l1", "hi");
  assert.equal(fetches, 1, "unknown agent falls back to one fetch");
  assert.match(sent[1].text, /^# Context chips/);
});
