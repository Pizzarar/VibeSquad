// B7 rework 4: owner-reply chip design (atomic/ordered writes, lane scope, accepted-only + lead-stamped, restart re-prime)
// and the decision cap. Pilot lane only.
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
const { reprimePilotLeads } = await import("../scripts/restart-runtime.mjs");

const pilot = { id: "rn-lead", createdAt: "2026-11-01T00:00:00.000Z", status: "idle", labels: { team: "vibesquad", lane: "vibesquad", role: "lead" } };
const S = { teamId: "vibesquad", laneId: "vibesquad" };
const read = () => lh.readOwnerReply({ ...S, baseHome: vsHome });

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

test("1: atomic temp+rename write leaves no temp files; an older seq cannot overwrite a newer reply", () => {
  assert.equal(lh.recordOwnerReply({ ...S, text: "newer", baseHome: vsHome, seq: 200, agentId: "a" }), true);
  assert.equal(lh.recordOwnerReply({ ...S, text: "older", baseHome: vsHome, seq: 100, agentId: "a" }), false);
  assert.equal(read().text, "newer");
  const leftovers = readdirSync(join(vsHome, "teams", "vibesquad")).filter((f) => f.endsWith(".tmp"));
  assert.deepEqual(leftovers, []);
});

test("1: a failed write is logged, not swallowed silently", () => {
  const warns = [];
  const orig = console.warn; console.warn = (m) => warns.push(String(m));
  try {
    writeFileSync(join(dir, "blocker"), "x");
    assert.equal(lh.recordOwnerReply({ ...S, text: "x", baseHome: join(dir, "blocker") }), false); // a file where a dir is needed
  } finally { console.warn = orig; }
  assert.ok(warns.some((w) => /owner-reply: could not save/.test(w)));
});

test("2: scope uses the lead's own team; storage key keeps hyphenated ids and includes the team", () => {
  const odd = { id: "rn-odd", labels: { team: "vibesquad", lane: "-odd-", role: "lead" } };
  assert.deepEqual(lh.ownerReplyScope(odd, dir), { teamId: "vibesquad", laneId: "-odd-" });
  // lane "odd" exists only in team "site": a vibesquad lead naming it has no scope (no cross-team match).
  assert.equal(lh.ownerReplyScope({ id: "x", labels: { team: "vibesquad", lane: "odd", role: "lead" } }, dir), null);
  lh.recordOwnerReply({ teamId: "vibesquad", laneId: "-odd-", text: "A", baseHome: vsHome, agentId: "rn-odd" });
  lh.recordOwnerReply({ teamId: "site", laneId: "odd", text: "B", baseHome: vsHome, agentId: "s" });
  assert.equal(lh.readOwnerReply({ teamId: "vibesquad", laneId: "-odd-", baseHome: vsHome }).text, "A");
  assert.equal(lh.readOwnerReply({ teamId: "vibesquad", laneId: "odd", baseHome: vsHome }), null);
  assert.equal(lh.readOwnerReply({ teamId: "site", laneId: "odd", baseHome: vsHome }).text, "B");
});

test("3: a rejected input records nothing; an accepted one is stamped with the lead; another lead ignores it", async () => {
  rmSync(join(vsHome, "teams", "vibesquad", "owner-reply-vibesquad.json"), { force: true });
  await post(backend([pilot], async () => { throw new Error("runner rejected"); }), "rn-lead", "rejected words").catch(() => {});
  assert.equal(read(), null);
  await post(backend([pilot]), "rn-lead", "accepted words");
  assert.equal(read().text, "accepted words");
  assert.equal(read().agentId, "rn-lead");
  assert.match(lh.laneChipsContext({ ...S, lead: pilot, baseHome: vsHome }), /accepted words/);
  assert.doesNotMatch(lh.laneChipsContext({ ...S, lead: { ...pilot, id: "rn-later" }, baseHome: vsHome }), /accepted words/);
});

test("3: a not-delivered input does not become the latest reply", async () => {
  await post(backend([pilot], async () => ({ delivered: false })), "rn-lead", "dropped words");
  assert.notEqual(read().text, "dropped words");
});

test("6: inherited decisions sit inside the cap (12 + '…and N more'), total under 6000", () => {
  const decisions = Array.from({ length: 40 }, (_, i) => ({ id: `ny-${i}`, ask: "q".repeat(300) }));
  const out = buildContextChips({ laneId: "x", decisions });
  assert.equal((out.match(/^- ny-\d+ /gm) || []).length, 12);
  assert.match(out, /…and 28 more/);
  assert.ok(out.length <= 6000);
  assert.ok(buildContextChips({ laneId: "x", decisions, work: Array.from({ length: 8 }, (_, i) => ({ workId: `w${i}`, summary: "s".repeat(400) })) }).length <= 6000);
});

test("5: restart re-primes a resumed pilot lead once with the owner reply; skips non-pilot and already-primed", async () => {
  lh.recordOwnerReply({ ...S, text: "after restart: keep going", baseHome: vsHome, agentId: "rn-lead" });
  const classic = { id: "rn-cl", status: "idle", labels: { team: "site", lane: "site-polish", role: "lead" } };
  const sent = [];
  const det = { runner: { port: 1, token: "t" } };
  const d = { httpCall: async (url, o) => { sent.push({ url, body: JSON.parse(o.body ? JSON.stringify(o.body) : "{}") }); return { status: 200, body: {} }; } };
  const run = async () => {
    const result = { resumedAgents: [{ id: "rn-lead", ok: true }, { id: "rn-cl", ok: true }] };
    await reprimePilotLeads(det, { ...d, pilotPrime: async (a, all) => { const chips = lh.pilotResumePrime(a, all, { rootDir: dir, baseHome: vsHome }); return chips ? { text: chips, done: () => lh.markResumePrimed(a, { rootDir: dir, baseHome: vsHome }) } : null; } }, result, () => {}, [pilot, classic]);
    return result;
  };
  const r1 = await run();
  assert.equal(sent.length, 1);
  assert.match(sent[0].url, /agents\/rn-lead\/input/);
  assert.match(sent[0].body.text, /after restart: keep going/);
  assert.equal(r1.reprimed.length, 1);
  await run();
  assert.equal(sent.length, 1, "already delivered since the reply was written: not re-sent");
  lh.recordOwnerReply({ ...S, text: "a newer reply", baseHome: vsHome, agentId: "rn-lead" });
  await run();
  assert.equal(sent.length, 2);
});

test.after(() => rmSync(dir, { recursive: true, force: true }));
