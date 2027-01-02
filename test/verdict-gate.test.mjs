// idea-170 + idea-175: reviewer verdicts are handled in code. (1) the standing rule, (2) a digest's done entry starts with the
// worker's own `PASS|FAIL H/M/L <hash>` line byte-for-byte (code wins over the digest's word; reviewer without one -> NO-VERDICT),
// (3) `vs verdict <reviewer> --branch <b>` exits 0 only on the reviewer's first-line PASS matching the branch tip.
// A real Runner + runner HTTP server + VS middleware on a temp VIBESQUAD_HOME, as in api-caller-gate.test.mjs.
import "./setup/hermetic.mjs"; // hermetic env for a direct `node --test <file>` run (run-tests.mjs preloads this)
import test, { after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const dirs = [];
after(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const tmp = (p) => { const d = mkdtempSync(path.join(os.tmpdir(), p)); dirs.push(d); return d; };
const listen = (srv) => new Promise((r) => srv.listen(0, "127.0.0.1", () => r(srv.address().port)));
const close = (srv) => new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()); });

const HOME = tmp("vs-verdict-home-");
const ROOT = tmp("vs-verdict-root-");
process.env.VIBESQUAD_HOME = HOME;
process.env.VIBESQUAD_IGNORE_HOME_TEAMS = "1";
delete process.env.VS_AGENT_ID;
delete process.env.PASEO_AGENT_ID;
delete process.env.VS_AGENT_TOKEN;
writeFileSync(path.join(ROOT, "teams.json"), JSON.stringify({ teams: [{ id: "sq", name: "Squad", paths: [], lanes: [{ id: "sq", name: "Hub", hub: true }, { id: "art", name: "Art" }] }] }), "utf8");

import { budget } from "./helpers/load-budget.mjs";
const { Runner } = await import("../runner/runner.mjs");
const { createServer: createRunnerServer, writeDiscovery } = await import("../runner/server.mjs");
const { RunnerClient } = await import("../server/backend/runner-client.mjs");
const { RunnerBackend } = await import("../server/backend/runner-backend.mjs");
const { createVibesquadMiddleware, digestLogRecord, verbatimDigestText } = await import("../server/vibesquad-api.mjs");
const { STANDING_RULES, renderLessonsDigest } = await import("../server/lessons.mjs");
const { classifyItem, itemVerdict, verdictBlock } = await import("../server/watch-sets.mjs");
const { resolveInRepo } = await import("../server/push-guard.mjs");
const { reviewVerdict, attestedVerdict, latestRecordedVerdict, runnerRecordVerdict, extractVerdictLine, digestVerdictText, evaluateVerdictGate, classifyVerdict, isReviewerAgent, isDocsTarget, GATE_EXIT, parseVerdictLine, IMPLEMENTER_PROFILE_FAMILIES, IMPLEMENTER_ROLE_KEYS, VERDICT_LINE_RE, EMPHASIS_CHARS, reportsFailure } = await import("../server/verdict.mjs");
const { LEGACY_PROFILE_ALIASES } = await import("../server/profile-aliases.mjs");
const { LEGACY_PROFILE_ROLES } = await import("../server/legacy-profile-roles.mjs");
const { commandVerdict } = await import("../cli/vs.mjs");
const { unverifiedDigestText, formatInlineDigest } = await import("../server/hooks/agent-duties.ts").catch(() => ({})); // .ts loads under tsx only

/** Fake provider: the reply is the prompt itself, so a test controls the agent's last assistant message exactly. */
function fakeAdapter() {
  return {
    canPark: true,
    start({ id, emit }) {
      setImmediate(() => emit("session", { sessionId: `sess-${id}` }));
      return { pid: 5000, ready: Promise.resolve(), send(text) { emit("status", { status: "running" }); emit("output", { text }); emit("status", { status: "idle" }); }, cancel() {}, kill() {} };
    },
  };
}
const ADMIN = "adm1n-t0k";
const runnerHome = path.join(HOME, "runner");
const runner = new Runner({ dir: path.join(runnerHome, "agents"), adapters: { claude: fakeAdapter() }, parkGraceMs: 60_000, bgProbe: null });
const runnerSrv = createRunnerServer(runner, { token: ADMIN, hash: "h" });
// The runner server shares this process with spawnSync(git): under load the loop stalls past node's 5s keep-alive, the server then
// reaps an idle socket the client's pool is about to reuse -> ECONNRESET -> RunnerClient 504. Never reap idle sockets here.
runnerSrv.keepAliveTimeout = 0;
writeDiscovery(runnerHome, { port: await listen(runnerSrv), token: ADMIN });
const backend = new RunnerBackend({ client: new RunnerClient({ home: runnerHome, env: {}, requestTimeoutMs: budget(15000) }), hooks: false, buildPrefix: async () => "", whosHere: async () => {} });
const api = createVibesquadMiddleware(ROOT, { backend });
const vsSrv = http.createServer((req, res) => api(req, res, () => { res.statusCode = 404; res.end("no"); }));
const vsPort = await listen(vsSrv);
after(async () => { await close(vsSrv); await close(runnerSrv); runner.shutdown(); });

const lead = runner.create({ provider: "claude", cwd: ROOT, meta: { team: "sq", lane: "art", role: "lead", labels: {} } });
/** A worker whose last assistant message is `reply`; resolves once the reply is on its timeline. */
async function worker(reply, { profile, title, labels } = {}) {
  const id = runner.create({ provider: "claude", cwd: ROOT, prompt: reply, meta: { team: "sq", lane: "art", role: "worker", ...(profile ? { profile } : {}), ...(title ? { title } : {}), labels: { "vs.parent": lead, ...labels } } });
  for (let i = 0; i < 100; i++) {
    const tl = await backend.fetchAgentTimeline(id, { direction: "tail" });
    if (tl.entries.some((e) => e.item?.type === "assistant_message" && e.item.text)) return id;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`no reply on ${id}`);
}
const digestFor = (workerId) => runner.create({ provider: "claude", cwd: ROOT, meta: { team: "sq", lane: "art", role: "worker", profile: "Pre-check - Flash", labels: { digestFor: workerId } } });
async function digestLog(digestId, text) {
  const r = await fetch(`http://127.0.0.1:${vsPort}/__vibesquad/vs-log`, {
    method: "POST",
    headers: { "x-vs-agent-id": digestId, "x-vs-agent-token": runner.tokensById.get(digestId), "content-type": "application/json" },
    body: JSON.stringify({ team: "sq", lane: "art", type: "done", text, refs: [] }),
  });
  const body = await r.json();
  assert.equal(r.status, 200, JSON.stringify(body));
  return body.entry;
}

// ---------------------------------------------------------------------------- (1) standing rule

test("standing rule: merge only on the reviewer's own final-turn verdict (verbatim, rendered into the lessons digest)", () => {
  const rule = "Merge only on the reviewer's own final-turn verdict PASS|FAIL H/M/L <tip-hash>, never a digest summary; the hash must match the branch tip.";
  assert.ok(STANDING_RULES.includes(rule));
  assert.ok(renderLessonsDigest({ storePath: path.join(HOME, "no-lessons.jsonl") }).includes(`- ${rule}`));
});

// ---------------------------------------------------------------------------- (2) verdict extraction

test("extractVerdictLine: the whole PASS/FAIL line byte-for-byte (any line of the message), null when missing", () => {
  assert.equal(extractVerdictLine("FAIL 1/0/1 3528a4c stale lock in watch\r\nH1: ..."), "FAIL 1/0/1 3528a4c stale lock in watch");
  assert.equal(extractVerdictLine("Review done.\nPASS 0/0/0 ecba323\n"), "PASS 0/0/0 ecba323");
  assert.equal(extractVerdictLine("PASS: looks good 74/74"), null, "no H/M/L + hash shape");
  assert.equal(extractVerdictLine("I would say PASS 0/0/0 ecba323"), null, "must start a line");
  assert.equal(extractVerdictLine(""), null);
});

test("extractVerdictLine: VERDICT: prefix, letter form and bold markers are returned byte-for-byte", () => {
  assert.equal(extractVerdictLine("VERDICT: PASS 0/1/2 abc1234"), "VERDICT: PASS 0/1/2 abc1234");
  assert.equal(extractVerdictLine("**PASS H abc1234**"), "**PASS H abc1234**");
  assert.equal(extractVerdictLine("done\n**FAIL 2/0/1 deadbeef** trailing"), "**FAIL 2/0/1 deadbeef** trailing");
  assert.equal(extractVerdictLine("**VERDICT:** PASS 0/1/2 abc1234"), "**VERDICT:** PASS 0/1/2 abc1234");
  assert.equal(extractVerdictLine("VERDICT: **PASS 0/1/2 abc1234**"), "VERDICT: **PASS 0/1/2 abc1234**");
  // Agrees with the fail-closed gate: the first FAIL wins over an earlier PASS.
  assert.equal(extractVerdictLine("PASS 0/0/0 abc1234\nFAIL 1/0/0 deadbeef"), "FAIL 1/0/0 deadbeef");
});

test("digestVerdictText: PASS kept, FAIL copied verbatim, inverted digest word -> the code's line wins and is marked", () => {
  const pass = digestVerdictText({ workerText: "PASS 0/0/0 ecba323\nall good", digestText: "PASS: review clean, 67/67", reviewer: true });
  assert.equal(pass.text, "PASS 0/0/0 ecba323 — review clean, 67/67");
  assert.equal(pass.mismatch, false);
  const fail = digestVerdictText({ workerText: "FAIL 1/2/1 683e4b4 escalation never closes\nH1 ...", digestText: "FAIL: 1 high", reviewer: true });
  assert.ok(fail.text.startsWith("FAIL 1/2/1 683e4b4 escalation never closes"), fail.text);
  const inverted = digestVerdictText({ workerText: "FAIL 1/0/1 3528a4c\nH1: race", digestText: "PASS: reviewer approved the fix", reviewer: true });
  assert.ok(inverted.text.startsWith("FAIL 1/0/1 3528a4c — VERDICT-MISMATCH: digest said PASS"), inverted.text);
  assert.equal(inverted.mismatch, true);
  assert.ok(!/^\s*PASS\b/.test(inverted.text));
  const already = digestVerdictText({ workerText: "PASS 0/0/1 47f3310", digestText: "PASS 0/0/1 47f3310 — guard fixed", reviewer: true });
  assert.equal(already.text, "PASS 0/0/1 47f3310 — guard fixed", "a digest that already copied the line is left as is");
});

test("digestVerdictText: a reviewer with no verdict line logs NO-VERDICT; a non-reviewer's text is unchanged", () => {
  const nv = digestVerdictText({ workerText: "Looks fine to me, PASS overall.", digestText: "PASS: reviewer is happy", reviewer: true });
  assert.equal(nv.text, "NO-VERDICT: reviewer is happy");
  assert.equal(nv.noVerdict, true);
  const impl = digestVerdictText({ workerText: "PASS, 12/12 tests", digestText: "PASS: unit done, 12/12", reviewer: false });
  assert.equal(impl.text, "PASS: unit done, 12/12");
  assert.ok(isReviewerAgent({ labels: { profile: "Review - Gemini" } }));
  assert.ok(isReviewerAgent({ title: "R2 re-review idea-160", labels: {} }));
  assert.ok(!isReviewerAgent({ title: "Review fix R2", labels: { profile: "Implement - Sonnet" } }));
  assert.ok(!isReviewerAgent({ title: "Implement unit", labels: { profile: "Implement - Sonnet" } }));
});

test("digestVerdictText stamps reviewer=<profile> after the verdict prefix; the gate still parses the stamped line", () => {
  const stamped = digestVerdictText({ workerText: "PASS 0/0/0 ecba323\nall good", digestText: "PASS: review clean, 67/67", reviewer: true, profile: "Review - Gemini" });
  assert.equal(stamped.text, "PASS 0/0/0 ecba323 reviewer=Review - Gemini — review clean, 67/67");
  assert.equal(stamped.verdictLine, "PASS 0/0/0 ecba323", "verdictLine stays the unstamped prefix");
  // no profile -> no stamp (back-compat)
  const plain = digestVerdictText({ workerText: "PASS 0/0/0 ecba323\nall good", digestText: "PASS: review clean, 67/67", reviewer: true });
  assert.equal(plain.text, "PASS 0/0/0 ecba323 — review clean, 67/67");
  // trailing text on the same line: the stamp goes right after the hash, before the trailing text
  const trail = digestVerdictText({ workerText: "FAIL 1/0/1 3528a4c stale lock\nH1", digestText: "FAIL: 1 high", reviewer: true, profile: "Review - Sonnet" });
  assert.equal(trail.text, "FAIL 1/0/1 3528a4c reviewer=Review - Sonnet stale lock — 1 high");
  // idea-300 M1: a digest that already copies the verdict line verbatim (the prompt's happy path) still gets the stamp
  const copied = digestVerdictText({ workerText: "PASS 0/0/0 ecba323", digestText: "PASS 0/0/0 ecba323 — all clean", reviewer: true, profile: "Review - Gemini" });
  assert.equal(copied.text, "PASS 0/0/0 ecba323 reviewer=Review - Gemini — all clean");
  // ...and it is never double-stamped when the digest already carries a reviewer= stamp
  const restamped = digestVerdictText({ workerText: "PASS 0/0/0 ecba323", digestText: "PASS 0/0/0 ecba323 reviewer=Review - Gemini — all clean", reviewer: true, profile: "Review - Gemini" });
  assert.equal(restamped.text, "PASS 0/0/0 ecba323 reviewer=Review - Gemini — all clean");
  // the merge gate's strict parser still reads PASS|FAIL H/M/L <hash> off the stamped line's front
  assert.deepEqual(parseVerdictLine("PASS 0/0/0 ecba323 reviewer=Review - Gemini"), { verdict: "PASS", high: 0, medium: 0, low: 0, severity: null, hash: "ecba323" });
  assert.deepEqual(parseVerdictLine("FAIL 1/0/1 3528a4c reviewer=Review - Sonnet stale lock"), { verdict: "FAIL", high: 1, medium: 0, low: 1, severity: null, hash: "3528a4c" });
});

test("digestVerdictText stamps bold and letter-severity verdicts after the full prefix; the gate still parses the stamped line", () => {
  // letter severity: stamp goes after the hash, before nothing else
  const letter = digestVerdictText({ workerText: "PASS H abc1234", digestText: "PASS: ok", reviewer: true, profile: "Review - Gemini" });
  assert.equal(letter.text, "PASS H abc1234 reviewer=Review - Gemini — ok");
  assert.deepEqual(parseVerdictLine(letter.text), { verdict: "PASS", high: null, medium: null, low: null, severity: "H", hash: "abc1234" });
  // bold around the whole line: stamp lands after the hash, before the closing `**`
  const bold = digestVerdictText({ workerText: "**FAIL 1/0/0 deadbeef**", digestText: "FAIL: rework", reviewer: true, profile: "Review - Gemini" });
  assert.equal(bold.text, "**FAIL 1/0/0 deadbeef reviewer=Review - Gemini** — rework");
  assert.deepEqual(parseVerdictLine(bold.text), { verdict: "FAIL", high: 1, medium: 0, low: 0, severity: null, hash: "deadbeef" });
  // VERDICT: prefix + bold verdict + letter severity, all combined
  const combined = digestVerdictText({ workerText: "VERDICT: **PASS M abc1234**", digestText: "PASS: ok", reviewer: true, profile: "Review - Sonnet" });
  assert.equal(combined.text, "VERDICT: **PASS M abc1234 reviewer=Review - Sonnet** — ok");
  assert.deepEqual(parseVerdictLine(combined.text), { verdict: "PASS", high: null, medium: null, low: null, severity: "M", hash: "abc1234" });
});

test("UX Reviewer is not an H/M/L code reviewer: digest 'done' is not rewritten to NO-VERDICT and the gate says not-a-reviewer", () => {
  for (const agent of [{ labels: { profile: "UX Reviewer - Opus" } }, { title: "UX Reviewer · R3", labels: {} }, { title: "UX review R3", labels: {} }]) {
    assert.equal(isReviewerAgent(agent), false, JSON.stringify(agent));
  }
  const d = digestVerdictText({ workerText: "PASS (no critical or major open)", digestText: "PASS: round 3 clean", reviewer: isReviewerAgent({ labels: { profile: "UX Reviewer - Opus" } }) });
  assert.ok(!d.noVerdict);
  assert.ok(!d.text.startsWith("NO-VERDICT"), d.text);
  const g = evaluateVerdictGate({ agent: { labels: { profile: "UX Reviewer - Opus" } }, lastMessage: "PASS", tip: "abcdef1" });
  assert.equal(g.exitCode ?? g.code, GATE_EXIT.notReviewer);
});

test("idea-1798: the gate accepts a claude-cross reviewer's verdict like any reviewer's (no family check in the gate)", () => {
  const tip = "ed4da6e6aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const cross = {
    id: "rn-rev-cross",
    provider: "claude",
    model: "claude-opus-5-5",
    title: "Review · unit",
    labels: { role: "worker", profile: "Review", "vs.claude-cross": "reviewer=opus model=claude-opus-5-5 writers=sonnet scope=branch branch=unit tip=ed4da6e6" },
  };
  assert.equal(isReviewerAgent(cross), true);
  assert.equal(evaluateVerdictGate({ agent: cross, lastMessage: "PASS 0/0/0 ed4da6e6", tip, branch: "unit" }).code, GATE_EXIT.pass);
  assert.equal(evaluateVerdictGate({ agent: cross, lastMessage: "FAIL 1/0/0 ed4da6e6", tip, branch: "unit" }).code, GATE_EXIT.fail);
  assert.equal(evaluateVerdictGate({ agent: cross, lastMessage: "PASS 0/0/0 1234567", tip, branch: "unit" }).code, GATE_EXIT.staleHash);
  // Known limit: the gate has no writer evidence, so it would accept a same-model verdict too; the spawn hook is the only
  // family guard (server/hooks/agent-duties.ts final invariant + claudeCrossVerdict).
});

test("idea-1200: profile and role label decide before the title; the title is only a fallback", () => {
  const tip = "ed4da6e6aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  // Repro (Per4 rn-7a04150cd996 / rn-52607d95dc8a): a Review profile whose title mentions "UX Review" is a code reviewer.
  const per4 = { id: "rn-7a04150cd996", profile: "Review", title: "Per4 · UX Review role re-review", labels: { role: "worker", "vs.route": "stakes=normal model=claude-sonnet-5-5 effort=medium reason=override tier=mid role=review why=override" } };
  assert.equal(isReviewerAgent(per4), true);
  assert.equal(evaluateVerdictGate({ agent: per4, lastMessage: "PASS 0/0/0 ed4da6e6", tip }).code, GATE_EXIT.pass);
  for (const agent of [
    { title: "Per4 · UX Review role review", labels: { profile: "Review" } },
    { title: "UX Reviewer · R3", labels: { profile: "Review - Gemini" } },
    { title: "UX review R3", labels: { profile: "Review - Sonnet" } },
  ]) assert.equal(isReviewerAgent(agent), true, JSON.stringify(agent));
  // A UX Reviewer profile (legacy name, new role label, normalized key) is refused whatever its title.
  for (const p of ["UX Reviewer - Opus", "UX Review", "ux-review", "UX_Reviewer"]) {
    for (const title of ["Review - Gemini", "R2 re-review", "R1 review", "", "UX review R3"]) {
      const agent = { title, labels: { profile: p } };
      assert.equal(isReviewerAgent(agent), false, JSON.stringify(agent));
      assert.equal(evaluateVerdictGate({ agent, lastMessage: "PASS 0/0/0 ed4da6e6", tip }).code, GATE_EXIT.notReviewer);
    }
  }
  assert.equal(isReviewerAgent({ profile: "UX Reviewer - Opus", title: "R2 review", labels: {} }), false); // top-level profile
  // A ux-review role label refuses even under a Review profile (conflicting signals fail closed).
  assert.equal(isReviewerAgent({ title: "R1 review", labels: { profile: "Review", role: "ux-review" } }), false);
  assert.equal(isReviewerAgent({ title: "R1 review", labels: { profile: "Review", "vs.route": "stakes=normal tier=top role=ux-review" } }), false);
  assert.equal(isReviewerAgent({ title: "Review - Gemini", role: "ux-reviewer", labels: {} }), false);
  // No profile: the old title fallback still refuses a UX title and accepts a reviewer title.
  assert.equal(isReviewerAgent({ title: "Per4 · UX Review role re-review", labels: { role: "worker" } }), false);
  assert.equal(isReviewerAgent({ title: "UX review R3", labels: {} }), false);
  assert.equal(isReviewerAgent({ title: "R2 re-review idea-160", labels: { role: "worker" } }), true);
  // Implementer profiles never count as reviewers, whatever the title says.
  for (const p of ["Implement", "Implement - Sonnet", "Implement - Gemini (trial)", "Planner", "Spec - Opus", "Work Order - DSP", "Mechanical - DSF", "Senior Reasoning - DSP", "Art Director", "Art Painter - Opus", "Lead", "Brainstorm"]) {
    for (const title of ["Review - Gemini", "R2 re-review", "R1 review", "Reviewer pass"]) {
      const agent = { title, labels: { profile: p } };
      assert.equal(isReviewerAgent(agent), false, JSON.stringify(agent));
    }
  }
  assert.equal(evaluateVerdictGate({ agent: { title: "Review - Gemini", labels: { profile: "Implement" } }, lastMessage: "PASS 0/0/0 ed4da6e6", tip }).code, GATE_EXIT.notReviewer);
  // An unknown profile keeps exactly today's title fallback (no widening): reviewer title passes, UX / plain titles don't.
  assert.equal(isReviewerAgent({ title: "R2 review", labels: { profile: "CustomUnknown" } }), true);
  assert.equal(isReviewerAgent({ title: "UX review R3", labels: { profile: "CustomUnknown" } }), false);
  assert.equal(isReviewerAgent({ title: "Per4 · UX Review role re-review", labels: { profile: "CustomUnknown" } }), false);
  assert.equal(isReviewerAgent({ title: "fix the bug", labels: { profile: "CustomUnknown" } }), false);
  assert.equal(isReviewerAgent({ title: "Review fix R2", labels: { profile: "Pre-check - Flash" } }), false);
});

test("idea-1200 review M1: every profile is read; a blank labels.profile can't shadow agent.profile; conflicts refuse", () => {
  for (const blank of ["", "   ", null, undefined]) {
    assert.equal(isReviewerAgent({ profile: "Implement - Sonnet", title: "R2 review", labels: { profile: blank } }), false, `labels.profile=${JSON.stringify(blank)}`);
    assert.equal(isReviewerAgent({ profile: "Review - Gemini", title: "fix the bug", labels: { profile: blank } }), true, `labels.profile=${JSON.stringify(blank)}`);
  }
  // labels.profile Review + agent.profile Implement (either way round): refused.
  assert.equal(isReviewerAgent({ profile: "Implement", title: "Review - Gemini", labels: { profile: "Review" } }), false);
  assert.equal(isReviewerAgent({ profile: "Review", title: "Review - Gemini", labels: { profile: "Implement - Sonnet" } }), false);
  // Review + UX in the other slot: refused.
  assert.equal(isReviewerAgent({ profile: "UX Reviewer - Opus", title: "R2 review", labels: { profile: "Review" } }), false);
  // Review + an unknown profile: a conflict, refused (no title fallback).
  assert.equal(isReviewerAgent({ profile: "CustomUnknown", title: "R2 review", labels: { profile: "Review - Gemini" } }), false);
  // Two review profiles agree: reviewer.
  assert.equal(isReviewerAgent({ profile: "Review - Sonnet", title: "x", labels: { profile: "Review" } }), true);
});

test("idea-1200 review M2: lead/Buddy identity roles and implementer vs.route roles are never reviewers", () => {
  for (const role of ["lead", "brainstorm", "buddy", "former-lead", "former-brainstorm", "old-lead", "retired", "old", "overlord", "Lead", "digest"]) {
    for (const agent of [
      { title: "Bug7 · review queue", labels: { role } },
      { title: "R2 re-review", role, labels: {} },
      { title: "Review - Gemini", labels: { role, profile: "Review - Gemini" } },
    ]) assert.equal(isReviewerAgent(agent), false, JSON.stringify(agent));
  }
  assert.equal(evaluateVerdictGate({ agent: { id: "rn-l", title: "Bug7 · review queue", labels: { role: "lead" } }, lastMessage: "PASS 0/0/0 abc1234", tip: "abc1234ffff" }).code, GATE_EXIT.notReviewer);
  // A worker role is fine: real reviewers are workers.
  assert.equal(isReviewerAgent({ title: "Bug7 · review queue", labels: { role: "worker" } }), true);
  assert.equal(isReviewerAgent({ title: "x", labels: { role: "worker", profile: "Review" } }), true);
  // vs.route role= of an implementer type refuses, whatever the profile/title.
  for (const r of ["implement", "planner", "work-order", "art-director", "art-painter", "lead", "brainstorm"]) {
    const agent = { title: "R2 review", labels: { role: "worker", profile: "Review", "vs.route": `stakes=normal model=m effort=medium reason=default tier=mid role=${r}` } };
    assert.equal(isReviewerAgent(agent), false, r);
  }
  // vs.route role=review / pre-check doesn't refuse (and doesn't accept on its own).
  assert.equal(isReviewerAgent({ title: "x", labels: { role: "worker", profile: "Review", "vs.route": "tier=mid role=review" } }), true);
  assert.equal(isReviewerAgent({ title: "fix the bug", labels: { role: "worker", "vs.route": "tier=mid role=review" } }), false);
});

test("idea-1200 review M3: legacy aliases from server/profile-aliases.mjs resolve; implementer lists are derived and can't drift", () => {
  for (const p of ["Builder - Gemini", "RiffBot", "riffbot", "Buddy", "Worker", "Coder", "Lead", "Brainstorm", "Lead - Opus", "Brainstorm - Opus", "Art - Gemini", "Art - Opus", "builder - gemini"]) {
    for (const title of ["Review - Gemini", "R2 re-review", "R1 review"]) {
      assert.equal(isReviewerAgent({ title, labels: { profile: p } }), false, `${p} / ${title}`);
    }
  }
  for (const p of ["Reviewer", "Reviewer - Gemini", "reviewer - gemini", "Review - Gemini", "Review - Sonnet", "Review"]) {
    assert.equal(isReviewerAgent({ title: "fix the bug", labels: { profile: p } }), true, p);
  }
  // Drift guard: every alias / old name maps to the side its role says.
  const reviewNames = [...Object.keys(LEGACY_PROFILE_ROLES), ...Object.keys(LEGACY_PROFILE_ALIASES)]
    .filter((n) => (LEGACY_PROFILE_ROLES[n] ?? LEGACY_PROFILE_ROLES[LEGACY_PROFILE_ALIASES[n]]) === "review");
  for (const n of reviewNames) assert.equal(isReviewerAgent({ title: "x", labels: { profile: n } }), !/UX/.test(n), n);
  for (const [n, target] of [...Object.entries(LEGACY_PROFILE_ALIASES), ...Object.keys(LEGACY_PROFILE_ROLES).map((k) => [k, k])]) {
    const role = LEGACY_PROFILE_ROLES[target];
    if (role === "review" || role === "pre-check") continue;
    assert.ok(IMPLEMENTER_ROLE_KEYS.includes(role), `${n} -> ${role}`);
    assert.equal(isReviewerAgent({ title: "R2 review", labels: { profile: n } }), false, n);
  }
  for (const f of ["builder", "riffbot", "worker", "coder", "senior-reasoning", "spec", "mechanical", "art"]) assert.ok(IMPLEMENTER_PROFILE_FAMILIES.includes(f), f);
  // Pre-check aliases stay unknown: the title fallback decides (as before idea-1200).
  assert.equal(isReviewerAgent({ title: "R2 review", labels: { profile: "Fast" } }), true);
  assert.equal(isReviewerAgent({ title: "fix the bug", labels: { profile: "Fast" } }), false);
});

test("idea-1200 review L1: UX and Review(er) may be joined by spaces, _ or -; the census case stays profile-first", () => {
  for (const p of ["UX-Review", "UX_Reviewer", "ux  review", "UX - Reviewer", "UX-Reviewer - Opus"]) {
    assert.equal(isReviewerAgent({ title: "R2 review", labels: { profile: p } }), false, p);
  }
  for (const t of ["UX-Review R3", "UX_reviewer pass", "ux  review"]) assert.equal(isReviewerAgent({ title: t, labels: {} }), false, t);
  // rn-337e76f208c4: profile Review - Sonnet, title "UX review B16 r2": the profile defines the role.
  assert.equal(isReviewerAgent({ id: "rn-337e76f208c4", title: "UX review B16 r2", labels: { role: "worker", profile: "Review - Sonnet" } }), true);
});

test("/vs-log: a digest's done entry is rewritten in code from the worker's own message (FAIL kept over a PASS digest, NO-VERDICT, passthrough)", async () => {
  const failing = await worker("FAIL 1/0/1 3528a4c lock not released\nH1: watch-sets.mjs:88", { profile: "Review - Gemini" });
  const e1 = await digestLog(digestFor(failing), "PASS: review approved");
  assert.ok(e1.text.startsWith("FAIL 1/0/1 3528a4c reviewer=Review - Gemini lock not released — VERDICT-MISMATCH: digest said PASS"), e1.text);
  assert.deepEqual(e1.refs, [failing]);
  const vague = await worker("Overall this looks like a PASS to me.", { profile: "Review - Sonnet" });
  assert.equal((await digestLog(digestFor(vague), "PASS: reviewer happy")).text, "NO-VERDICT: reviewer happy");
  const impl = await worker("PASS, 12/12 tests, commit abc1234", { profile: "Implement - Sonnet" });
  assert.equal((await digestLog(digestFor(impl), "PASS: unit done 12/12")).text, "PASS: unit done 12/12");
  // idea-382: a docs-target verdict line is kept (stamped), not rewritten to NO-VERDICT.
  const docs = await worker("PASS 0/0/0 docs:docs/lanes/perfection/EXP3.md", { profile: "Review - Gemini" });
  assert.equal((await digestLog(digestFor(docs), "PASS: docs reviewed")).text, "PASS 0/0/0 docs:docs/lanes/perfection/EXP3.md reviewer=Review - Gemini — docs reviewed");
  // A long reviewer message: the verdict line at the top is not lost to the 2000-char tail cap.
  const long = await worker(`FAIL 2/0/0 deadbee\n${"x".repeat(5000)}`, { profile: "Review - Gemini" });
  assert.ok((await digestLog(digestFor(long), "PASS: fine")).text.startsWith("FAIL 2/0/0 deadbee"));
});

test("idea-883 /vs-log: only a digest of a reviewer gets the server-attested `verdict` field; a body `verdict` is never stored", async () => {
  const rev = await worker("Findings below.\nPASS 0/0/1 abc1234", { profile: "Review - Gemini" });
  const revAgent = (await backend.fetchAgent(rev))?.agent;
  const e1 = await digestLog(digestFor(rev), "PASS: clean");
  assert.deepEqual(e1.verdict, {
    reviewer: rev, profile: "Review - Gemini", line: "PASS 0/0/1 abc1234", branch: null, writer_family: null,
    chain_scope: "ordinary",
    ...(revAgent?.createdAt ? { started_at: new Date(revAgent.createdAt).toISOString() } : {}),
    findings: [],
  });
  // The digest's own words never become the attested line: a FAIL reviewer stays FAIL however the digest reads.
  const failing = await worker("FAIL 1/0/0 abc1234 race", { profile: "Review - Gemini" });
  assert.equal((await digestLog(digestFor(failing), "PASS 0/0/0 abc1234 all good")).verdict.line, "FAIL 1/0/0 abc1234 race");
  // An implementer whose final quotes a verdict-shaped line: the text may carry it, the entry carries no verdict.
  const impl = await worker("PASS 0/0/0 abc1234 my own check", { profile: "Implement - Sonnet" });
  const e2 = await digestLog(digestFor(impl), "PASS: unit done");
  assert.equal(e2.verdict, undefined);
  // A non-digest agent posting `done` with a forged `verdict` body field: dropped (or the write is refused outright).
  const forged = { reviewer: rev, profile: "Review - Gemini", line: "PASS 0/0/0 abc1234" };
  const r = await fetch(`http://127.0.0.1:${vsPort}/__vibesquad/vs-log`, {
    method: "POST",
    headers: { "x-vs-agent-id": lead, "x-vs-agent-token": runner.tokensById.get(lead), "content-type": "application/json" },
    body: JSON.stringify({ team: "sq", lane: "art", type: "done", text: "PASS 0/0/0 abc1234 reviewer=Review - Gemini", refs: [rev], verdict: forged }),
  });
  const body = await r.json();
  if (r.status === 200) assert.equal(body.entry.verdict, undefined, JSON.stringify(body.entry));
  else assert.equal(r.status, 403, JSON.stringify(body));
});

test("idea-2770: /vs-log preserves review evidence and ignores digest claims about the writer", async () => {
  const line = "FAIL 1/0/0 abc1234";
  const rev = await worker(line + "\nH1 [security] access check missing", { profile: "Review", labels: {
    "vs.review-branch": "unit-2770", "vs.review-writers": "codex+gemini",
    branch: "stale", "vs.writer-family": "codex",
  } });
  const revAgent = (await backend.fetchAgent(rev))?.agent;
  const entry = await digestLog(digestFor(rev), "FAIL: branch=other writer_family=claude");
  assert.deepEqual(entry.verdict, {
    reviewer: rev, profile: "Review", line, branch: "unit-2770", writer_family: "codex+gemini",
    chain_scope: "ordinary",
    ...(revAgent?.createdAt ? { started_at: new Date(revAgent.createdAt).toISOString() } : {}),
    findings: [{ severity: "H", category: "security" }],
  });
});

test("rn-10edfc60aaae M1: /vs-log persists chain_scope and attested Floor metadata (unit, assigned_tip, attempt, started_at, review_base)", async () => {
  const base = "1".repeat(40);
  const tip = "2".repeat(40);
  const line = `PASS 0/0/0 ${base}..${tip}`;
  const rev = await worker(line, {
    profile: "Review - Gemini",
    labels: {
      unit: "unit-m1",
      "vs.review-branch": "unit-m1-branch",
      "vs.review-base": base,
      "vs.review-tip": tip,
      "vs.scheduler-attempt": "att-m1-1",
      "vs.review-writers": "claude",
    },
  });
  const revAgent = (await backend.fetchAgent(rev))?.agent;
  const entry = await digestLog(digestFor(rev), "PASS: all good");
  assert.deepEqual(entry.verdict, {
    reviewer: rev,
    profile: "Review - Gemini",
    line,
    branch: "unit-m1-branch",
    writer_family: "claude",
    chain_scope: "ordinary",
    unit: "unit-m1",
    assigned_tip: tip,
    attempt: "att-m1-1",
    ...(revAgent?.createdAt ? { started_at: new Date(revAgent.createdAt).toISOString() } : {}),
    review_base: base,
    findings: [],
  });
});

test("idea-2770: missing or partial writer evidence stays unknown even with a known reviewer", () => {
  for (const writers of [undefined, "", "unknown", "codex+unknown", "claude+"]) {
    const worker = { id: "rn-old", model: "gemini-4-pro", labels: { profile: "Review", "vs.review-writers": writers } };
    const record = attestedVerdict({ worker, workerText: "PASS 0/0/0 abc1234" });
    assert.equal(record.branch, null);
    assert.equal(record.writer_family, null);
  }
});

test("idea-2804: digest reads only final-turn assistant rows and refetches a cut-off review before attesting", async () => {
  const pass = "VERDICT: PASS 0/0/0/1 e5548595";
  const fail = "FAIL 1/0/0 e5548595";
  const assistant = text => ({ item: { type: "assistant_message", text } });
  const prompt = { item: { type: "user_message", text: fail } };
  const tool = { item: { type: "tool_call", text: fail } };
  const cleanProv = { createdRespawnOf: null, respawnOfMalformed: false, respawnOfMutated: false, createdRespawnedAs: false, respawnedAsMutated: false, targetStampSeen: false };
  const digest = (entries, profile = "Review", truncated = false) =>
    digestLogRecord({ digest: true, digestFor: "rn-split" }, "done", "PASS: checked", {
      fetchAgent: async () => ({ labels: { profile }, chainProvenance: cleanProv }),
      fetchAgentTimeline: async (_id, { limit }) => ({
        entries: limit ? entries.slice(-limit) : entries,
        hasOlder: truncated || entries.length > limit,
      }),
    });
  const split = [assistant(fail), prompt, assistant(pass), tool,
    { item: { type: "reasoning", text: fail } }, assistant("Tests passed.")];
  const record = await digest(split);
  assert.equal(record.text, pass + " reviewer=Review — checked");
  assert.equal(record.verdict.line, pass);
  assert.equal((await digest(split, "Implement")).verdict, null);
  const long = [prompt, assistant(fail), ...Array(400).fill(tool), assistant(pass)];
  assert.equal((await digest(long)).verdict.line, fail);
  assert.equal((await digest(long.slice(2), "Review", true)).verdict, null);
  for (const entries of [
    [assistant(pass), prompt, tool],
    [{ ...assistant(pass), turnEnd: true }, assistant("Next turn")],
    [{ ...assistant(pass), turnId: "a" }, { ...assistant("Next turn"), turnId: "b" }],
    [prompt, assistant("PASS 0/0/1 e554"), tool, assistant("8595")],
  ]) {
    const missing = await digest(entries);
    assert.equal(missing.verdict, null);
    assert.match(missing.text, /^NO-VERDICT:/);
  }
});

test("verbatimDigestText: non-digest callers and non-done types pass through; an unreadable worker report is marked UNVERIFIED", async () => {
  assert.equal(await verbatimDigestText({ id: "rn-x", role: "worker" }, "done", "PASS: x", backend), "PASS: x");
  assert.equal(await verbatimDigestText({ id: "rn-d", digest: true, digestFor: "rn-w" }, "metric", "m", backend), "m");
  const broken = { fetchAgent: async () => { throw new Error("runner down"); }, fetchAgentTimeline: async () => ({ entries: [] }) };
  assert.equal(await verbatimDigestText({ id: "rn-d", digest: true, digestFor: "rn-w" }, "done", "PASS: x", broken), "UNVERIFIED (worker report unreadable): PASS: x");
});

test("unverifiedDigestText (agent-duties fallback): the verdict line verbatim, NO-VERDICT for a reviewer, unchanged otherwise", { skip: !unverifiedDigestText && "agent-duties.ts needs tsx" }, () => {
  assert.equal(unverifiedDigestText("failed", "Summary first\nFAIL 1/0/0 abc1234 x", { labels: { profile: "Review - Gemini" } }), "UNVERIFIED (digest failed): FAIL 1/0/0 abc1234 x");
  assert.equal(unverifiedDigestText("orphaned", "PASS looks fine", { labels: { profile: "Review - Gemini" } }), "UNVERIFIED (digest orphaned): NO-VERDICT: PASS looks fine");
  assert.equal(unverifiedDigestText("failed", "PASS 12/12\nmore", { labels: { profile: "Implement - Sonnet" } }), "UNVERIFIED (digest failed): PASS 12/12");
  assert.equal(unverifiedDigestText("failed", "still thinking", {}), null);
});

// ---------------------------------------------------------------------------- (3) merge gate

test("evaluateVerdictGate: PASS on the tip -> 0; FAIL, stale hash, no verdict, not a reviewer -> non-zero", () => {
  const tip = "ecba3231f00dfeedbeefcafe0123456789abcdef";
  const rev = { id: "rn-r", title: "Review - Gemini", labels: { profile: "Review - Gemini" } };
  assert.equal(evaluateVerdictGate({ agent: rev, lastMessage: "PASS 0/0/0 ecba323\nnotes", tip }).code, GATE_EXIT.pass);
  assert.equal(evaluateVerdictGate({ agent: rev, lastMessage: "FAIL 1/0/1 ecba323", tip }).code, GATE_EXIT.fail);
  const stale = evaluateVerdictGate({ agent: rev, lastMessage: "PASS 0/0/0 3528a4c", tip, branch: "unit-x" });
  assert.equal(stale.code, GATE_EXIT.staleHash);
  assert.match(stale.reason, /stale review/);
  assert.equal(evaluateVerdictGate({ agent: rev, lastMessage: "Notes first\nPASS 0/0/0 ecba323", tip }).code, GATE_EXIT.pass, "the verdict on the last line counts");
  assert.equal(evaluateVerdictGate({ agent: rev, lastMessage: "", tip }).code, GATE_EXIT.noVerdict);
  assert.equal(evaluateVerdictGate({ agent: { id: "rn-i", title: "Implement", labels: { profile: "Implement - Sonnet" } }, lastMessage: "PASS 0/0/0 ecba323", tip }).code, GATE_EXIT.notReviewer);
  assert.equal(evaluateVerdictGate({ agent: rev, lastMessage: "PASS 0/0/0 ecba323", tip: "" }).code, GATE_EXIT.noBranch);
});

// idea-427/437/444/449: accept the canonical numeric counts, a `VERDICT:` prefix,
// markdown bold, and a verdict on the first OR last non-empty line; a bare PASS (no hash) stays unverified.
test("evaluateVerdictGate accepts formatted numeric verdicts and requires counts and a hash", () => {
  const tip = "abc1234def5678abc1234def5678abc1234def56";
  const rev = { id: "rn-r", title: "Review - Gemini", labels: { profile: "Review - Gemini" } };
  const code = (msg) => evaluateVerdictGate({ agent: rev, lastMessage: msg, tip }).code;
  assert.equal(code("PASS 0/1/2 abc1234"), GATE_EXIT.pass, "canonical numeric counts");
  assert.equal(code("PASS H abc1234"), GATE_EXIT.noVerdict, "highest-severity letter H");
  assert.equal(code("PASS M abc1234"), GATE_EXIT.noVerdict, "highest-severity letter M");
  assert.equal(code("PASS L abc1234"), GATE_EXIT.noVerdict, "highest-severity letter L");
  assert.equal(code("VERDICT: PASS 0/1/2 abc1234"), GATE_EXIT.pass, "VERDICT: prefix");
  assert.equal(code("**PASS 0/1/2 abc1234**"), GATE_EXIT.pass, "markdown bold");
  assert.equal(code("**VERDICT:** PASS 0/1/2 abc1234"), GATE_EXIT.pass, "bold around the VERDICT: prefix");
  assert.equal(code("VERDICT: **PASS 0/1/2 abc1234**"), GATE_EXIT.pass, "bold around the verdict after the prefix");
  assert.equal(code("Findings first.\nPASS 0/1/2 abc1234"), GATE_EXIT.pass, "verdict on the last line");
  const fail = evaluateVerdictGate({ agent: rev, lastMessage: "FAIL H abc1234", tip });
  assert.equal(fail.code, GATE_EXIT.noVerdict);
  assert.equal(code("PASS"), GATE_EXIT.noVerdict, "bare PASS has no hash");
  assert.equal(code("VERDICT: PASS 0/1/2"), GATE_EXIT.noVerdict, "VERDICT: prefix without a hash");
  assert.equal(code("The review FAILed because of a stale lock"), GATE_EXIT.noVerdict, "FAIL inside prose is not a verdict line");
  assert.equal(code("All checks PASS on abc1234"), GATE_EXIT.noVerdict, "PASS inside prose (no H/M/L hash) is not a verdict line");
});

test("evaluateVerdictGate fails closed: any FAIL verdict fails even with a PASS on the first or last line", () => {
  const tip = "abc1234def5678abc1234def5678abc1234def56";
  const rev = { id: "rn-r", title: "Review - Gemini", labels: { profile: "Review - Gemini" } };
  const code = (msg) => evaluateVerdictGate({ agent: rev, lastMessage: msg, tip }).code;
  assert.equal(code("FAIL 1/0/0 abc1234\nPASS 0/0/0 abc1234"), GATE_EXIT.fail, "a FAIL above a last-line PASS still fails");
  assert.equal(code("PASS 0/0/0 abc1234\nFAIL 1/0/0 abc1234"), GATE_EXIT.fail, "a PASS on line 1 above a FAIL still fails");
  assert.equal(code("FAIL 1/0/0 abc1234\nPASS 0/0/0 abc1234\n⚠ API error (attempt 1) EOF"), GATE_EXIT.fail, "a FAIL with trailing transport noise after a last-line PASS still fails");
});

test("parseVerdictLine: canonical numeric, letter form, VERDICT: prefix, bold; negatives return null", () => {
  assert.deepEqual(parseVerdictLine("PASS 0/1/2 abc1234"), { verdict: "PASS", high: 0, medium: 1, low: 2, severity: null, hash: "abc1234" });
  assert.deepEqual(parseVerdictLine("FAIL 1/0/0 deadbeef"), { verdict: "FAIL", high: 1, medium: 0, low: 0, severity: null, hash: "deadbeef" });
  assert.deepEqual(parseVerdictLine("PASS H abc1234"), { verdict: "PASS", high: null, medium: null, low: null, severity: "H", hash: "abc1234" });
  assert.deepEqual(parseVerdictLine("FAIL m 4f110d9"), { verdict: "FAIL", high: null, medium: null, low: null, severity: "M", hash: "4f110d9" });
  assert.deepEqual(parseVerdictLine("VERDICT: PASS 0/1/2 abc1234"), { verdict: "PASS", high: 0, medium: 1, low: 2, severity: null, hash: "abc1234" });
  assert.deepEqual(parseVerdictLine("**PASS 0/1/2 abc1234**"), { verdict: "PASS", high: 0, medium: 1, low: 2, severity: null, hash: "abc1234" });
  assert.deepEqual(parseVerdictLine("**VERDICT:** PASS 0/1/2 abc1234"), { verdict: "PASS", high: 0, medium: 1, low: 2, severity: null, hash: "abc1234" });
  assert.deepEqual(parseVerdictLine("VERDICT: **PASS 0/1/2 abc1234**"), { verdict: "PASS", high: 0, medium: 1, low: 2, severity: null, hash: "abc1234" });
  assert.equal(parseVerdictLine("PASS 0/1/2"), null);
  assert.equal(parseVerdictLine("FAIL"), null);
  assert.equal(parseVerdictLine("the build FAILed for a reason"), null);
});

// idea-2408: reviewers briefed with critical/high/medium/low emit `PASS|FAIL C/H/M/L <hash>` (rn-04f3e480f37a wrote
// `PASS 0/0/0/2 9c961780`); before the fix `vs verdict` and the watch digest read these as NO VERDICT. The 4-count form folds
// critical into high (H = C + H) so every consumer sees the canonical 3-count shape. 2- and 5-count lines stay unparsed.
test("idea-2408 parseVerdictLine: a 4-count C/H/M/L line folds critical into high; 2- and 5-count lines stay null", () => {
  assert.deepEqual(parseVerdictLine("PASS 0/0/0/2 9c961780"), { verdict: "PASS", high: 0, medium: 0, low: 2, severity: null, hash: "9c961780" });
  assert.deepEqual(parseVerdictLine("PASS 0/0/0/2 ea5e2799"), { verdict: "PASS", high: 0, medium: 0, low: 2, severity: null, hash: "ea5e2799" });
  assert.deepEqual(parseVerdictLine("FAIL 0/1/1/2 abc1234"), { verdict: "FAIL", high: 1, medium: 1, low: 2, severity: null, hash: "abc1234" });
  assert.deepEqual(parseVerdictLine("FAIL 2/1/0/3 abc1234"), { verdict: "FAIL", high: 3, medium: 0, low: 3, severity: null, hash: "abc1234" }, "C>0 folds into H");
  // idea-2838: a PASS reporting a critical (or high) finding contradicts itself: not a verdict, as the key=value form.
  assert.equal(parseVerdictLine("PASS 1/0/0/0 abc1234"), null, "a PASS with C>0 is not a verdict");
  assert.deepEqual(parseVerdictLine("**VERDICT:** PASS 0/0/0/2 9c961780"), { verdict: "PASS", high: 0, medium: 0, low: 2, severity: null, hash: "9c961780" }, "prefix + bold");
  assert.deepEqual(parseVerdictLine("PASS 0/0/0/1 docs:docs/lanes/x/SPEC.md"), { verdict: "PASS", high: 0, medium: 0, low: 1, severity: null, hash: "docs:docs/lanes/x/SPEC.md" }, "docs target");
  assert.equal(parseVerdictLine("PASS 0/2 abc1234"), null, "2-count stays unparsed");
  assert.equal(parseVerdictLine("PASS 0/0/0/0/2 abc1234"), null, "5-count stays unparsed");
  assert.equal(parseVerdictLine("FAIL 0/1/1/2/0 abc1234"), null, "5-count FAIL stays unparsed");
  assert.equal(extractVerdictLine("Findings.\nPASS 0/0/0/2 9c961780"), "PASS 0/0/0/2 9c961780", "byte-for-byte line");
  assert.equal(extractVerdictLine("PASS 0/0/0/0/2 9c961780"), null);
});

test("idea-2408 evaluateVerdictGate: 4-count PASS on the tip passes, FAIL fails (3-count reason), stale hash still refused", () => {
  const tip = "9c961780f00dfeedbeefcafe0123456789abcdef";
  const rev = { id: "rn-r", title: "Review - Gemini", labels: { profile: "Review - Gemini" } };
  const gate = (msg, extra = {}) => evaluateVerdictGate({ agent: rev, lastMessage: msg, tip, ...extra });
  assert.equal(gate("PASS 0/0/0/2 9c961780").code, GATE_EXIT.pass);
  const fail = gate("FAIL 0/1/1/2 9c961780");
  assert.equal(fail.code, GATE_EXIT.fail);
  assert.match(fail.reason, /\(1\/1\/2\)/, "reason shows the canonical H/M/L counts");
  assert.match(gate("FAIL 2/1/0/3 9c961780").reason, /\(3\/0\/3\)/, "C>0 folds into H in the reason");
  assert.equal(gate("PASS 0/0/0/2 9c961780\nFAIL 0/1/0/0 9c961780").code, GATE_EXIT.fail, "fail closed across forms");
  const stale = gate("PASS 0/0/0/2 ea5e2799", { branch: "unit-x" });
  assert.equal(stale.code, GATE_EXIT.staleHash);
  // idea-2838: a 4-count PASS with C+H>0 behaves exactly as a 3-count PASS with H>0 does: neither passes (fail closed).
  assert.equal(gate("PASS 1/0/0/0 9c961780").code, GATE_EXIT.noVerdict);
  // idea-3556: both name the contradictory line as the reason.
  assert.match(gate("PASS 1/0/0/0 9c961780").reason, /^no verdict line \(contradictory: PASS 1\/0\/0\/0 9c961780\)/);
  assert.match(gate("PASS 1/0/0 9c961780").reason, /^no verdict line \(contradictory: PASS 1\/0\/0 9c961780\)/);
  assert.equal(gate("PASS 0/0/0/0/2 9c961780").code, GATE_EXIT.noVerdict, "5-count is not a verdict");
});

test("idea-2408 digestVerdictText: a 4-count line is kept byte-for-byte and stamped reviewer=<profile>", () => {
  const r = digestVerdictText({ workerText: "notes\nPASS 0/0/0/2 9c961780", digestText: "PASS: clean", reviewer: true, profile: "Review - Gemini" });
  assert.equal(r.noVerdict, false);
  assert.equal(r.verdictLine, "PASS 0/0/0/2 9c961780");
  assert.match(r.text, /^PASS 0\/0\/0\/2 9c961780 reviewer=Review - Gemini/);
  assert.deepEqual(parseVerdictLine(r.text), { verdict: "PASS", high: 0, medium: 0, low: 2, severity: null, hash: "9c961780" });
});

test("parseVerdictLine accepts a repo-relative docs target (idea-382) and hex shas keep working", () => {
  assert.deepEqual(parseVerdictLine("PASS 0/0/0 docs:docs/lanes/perfection/EXP3.md"), { verdict: "PASS", high: 0, medium: 0, low: 0, severity: null, hash: "docs:docs/lanes/perfection/EXP3.md" });
  assert.deepEqual(parseVerdictLine("FAIL 1/0/0 EXP3.md"), { verdict: "FAIL", high: 1, medium: 0, low: 0, severity: null, hash: "EXP3.md" });
  assert.deepEqual(parseVerdictLine("PASS 0/0/0 docs/lanes/x/SPEC.md"), { verdict: "PASS", high: 0, medium: 0, low: 0, severity: null, hash: "docs/lanes/x/SPEC.md" });
  assert.deepEqual(parseVerdictLine("VERDICT: **PASS 0/0/0 EXP3.md**"), { verdict: "PASS", high: 0, medium: 0, low: 0, severity: null, hash: "EXP3.md" });
  // idea-382 L4: a .md file whose stem is 7-40 hex chars is a docs target, not a sha.
  assert.deepEqual(parseVerdictLine("PASS 0/0/0 deadbeef.md"), { verdict: "PASS", high: 0, medium: 0, low: 0, severity: null, hash: "deadbeef.md" });
  assert.deepEqual(parseVerdictLine("PASS 0/0/0 abcdef1.md"), { verdict: "PASS", high: 0, medium: 0, low: 0, severity: null, hash: "abcdef1.md" });
  // hex shas still parse as before.
  assert.deepEqual(parseVerdictLine("PASS 0/0/0 abc1234"), { verdict: "PASS", high: 0, medium: 0, low: 0, severity: null, hash: "abc1234" });
});

test("parseVerdictLine rejects non-repo-relative docs tokens (idea-382 M3)", () => {
  // URLs / schemes
  assert.equal(parseVerdictLine("PASS 0/0/0 https://example.com/notes.md"), null);
  assert.equal(parseVerdictLine("PASS 0/0/0 docs:https://example.com/notes.md"), null);
  // absolute / drive / traversal paths
  assert.equal(parseVerdictLine("PASS 0/0/0 /etc/passwd.md"), null);
  assert.equal(parseVerdictLine("PASS 0/0/0 ../outside.md"), null);
  assert.equal(parseVerdictLine("PASS 0/0/0 C:/path/notes.md"), null);
  // partial-extension match (no boundary after .md)
  assert.equal(parseVerdictLine("PASS 0/0/0 foo.mdx"), null);
  assert.equal(parseVerdictLine("PASS 0/0/0 foo.md.bak"), null);
  // a truncated docs: token (path with a space) is not a docs target
  assert.equal(parseVerdictLine("PASS 0/0/0 docs:my file.md"), null);
  // in-prose PASS with no H/M/L + docs shape
  assert.equal(parseVerdictLine("PASS 0/0/0 see notes.md"), null);
});

test("parseVerdictLine leaves trailing __ / ** bold markers out of a docs target (idea-382 M3)", () => {
  assert.deepEqual(parseVerdictLine("__PASS 0/0/0 docs:docs/lanes/x/EXP3.md__"), { verdict: "PASS", high: 0, medium: 0, low: 0, severity: null, hash: "docs:docs/lanes/x/EXP3.md" });
  assert.deepEqual(parseVerdictLine("**PASS 0/0/0 EXP3.md**"), { verdict: "PASS", high: 0, medium: 0, low: 0, severity: null, hash: "EXP3.md" });
});

test("isDocsTarget is consistent with DOCS_SRC (idea-382 M3/L4)", () => {
  assert.equal(isDocsTarget("docs:docs/lanes/perfection/EXP3.md"), true);
  assert.equal(isDocsTarget("EXP3.md"), true);
  assert.equal(isDocsTarget("docs/lanes/x/SPEC.md"), true);
  assert.equal(isDocsTarget("deadbeef.md"), true);
  assert.equal(isDocsTarget("3528a4c"), false);
  assert.equal(isDocsTarget("ecba3231f00dfeedbeefcafe0123456789abcdef"), false);
  assert.equal(isDocsTarget("https://example.com/notes.md"), false);
  assert.equal(isDocsTarget("foo.mdx"), false);
  assert.equal(isDocsTarget("/etc/passwd.md"), false);
  assert.equal(isDocsTarget("../outside.md"), false);
  assert.equal(isDocsTarget("C:/path/notes.md"), false);
});

test("extractVerdictLine and digestVerdictText: a docs-target line is kept byte-for-byte, not NO-VERDICT (idea-382)", () => {
  assert.equal(extractVerdictLine("PASS 0/0/0 docs:docs/lanes/perfection/EXP3.md\nnotes"), "PASS 0/0/0 docs:docs/lanes/perfection/EXP3.md");
  assert.equal(extractVerdictLine("Review done.\nFAIL 1/0/0 EXP3.md"), "FAIL 1/0/0 EXP3.md");
  const d = digestVerdictText({ workerText: "PASS 0/0/0 docs:docs/lanes/perfection/EXP3.md\nall good", digestText: "PASS: docs clean", reviewer: true });
  assert.equal(d.text, "PASS 0/0/0 docs:docs/lanes/perfection/EXP3.md — docs clean");
  assert.equal(d.noVerdict, false);
  const inverted = digestVerdictText({ workerText: "PASS 0/0/0 EXP3.md", digestText: "FAIL: no", reviewer: true });
  assert.equal(inverted.mismatch, true);
  assert.ok(inverted.text.startsWith("PASS 0/0/0 EXP3.md — VERDICT-MISMATCH: digest said FAIL"), inverted.text);
});

test("a legacy docs path is display-only and cannot approve a plan or a branch", () => {
  const agent = { labels: { profile: "Review" } };
  for (const lastMessage of ["PASS 0/0/0 docs:docs/PLAN_X.md", "PASS 0/0/0 notes.md"]) {
    for (const target of [{}, { branch: "unit-x", tip: "a".repeat(40) }, { planSha: "a".repeat(64) }]) {
      assert.equal(evaluateVerdictGate({ agent, lastMessage, ...target }).code, GATE_EXIT.noVerdict);
    }
  }
});

test("digestVerdictText: new forms are copied byte-for-byte and the word is still recognized", () => {
  assert.equal(digestVerdictText({ workerText: "VERDICT: PASS 0/1/2 abc1234", digestText: "PASS: ok", reviewer: true }).text, "VERDICT: PASS 0/1/2 abc1234 — ok");
  const bold = digestVerdictText({ workerText: "**FAIL 1/0/0 deadbeef**", digestText: "PASS: fine", reviewer: true });
  assert.equal(bold.mismatch, true);
  assert.ok(bold.text.startsWith("**FAIL 1/0/0 deadbeef** — VERDICT-MISMATCH: digest said PASS"), bold.text);
  assert.equal(digestVerdictText({ workerText: "PASS H abc1234", digestText: "FAIL: no", reviewer: true }).mismatch, true);
});

test("vs verdict <reviewer> --branch <b>: real runner + real git: PASS on the tip exits 0; FAIL, stale hash, missing verdict, not a reviewer exit non-zero", async () => {
  const repo = tmp("vs-verdict-repo-");
  const git = (...a) => {
    const r = spawnSync("git", a, { cwd: repo, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git("init", "-q", "-b", "unit-x");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "c1");
  const old = git("rev-parse", "HEAD");
  // idea-2834: c2 changes content, so a review of c1 does not cover it (an empty commit on the same tree would).
  writeFileSync(path.join(repo, "f.txt"), "c2\n");
  git("add", "f.txt");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "c2");
  const tip = git("rev-parse", "HEAD");
  const makeContext = () => ({ withBackend: (_opts, fn) => fn(backend) });
  const run = async (id, branch = "unit-x") => {
    let out = "";
    let err = "";
    const code = await commandVerdict({ _: [id], branch, cwd: repo }, makeContext, { out: (s) => (out += s), err: (s) => (err += s) });
    return { code, out, err };
  };
  const pass = await run(await worker(`PASS 0/0/1 ${tip.slice(0, 7)}\nL1: nit`, { profile: "Review - Gemini" }));
  assert.equal(pass.code, 0, pass.err);
  assert.equal(pass.out.split("\n")[0], `PASS 0/0/1 ${tip.slice(0, 7)}`, "prints the verdict line");
  // idea-2718: only the corrected line can authorize the tip. FAIL still wins anywhere.
  const malformed = `PASS ${tip} 0/0/4`;
  const valid = `PASS 0/0/4 ${tip}`;
  const failure = `FAIL 1/0/4 ${tip}`;
  for (const [message, code, line] of [
    [`${malformed}\nFindings below.\n${valid}`, GATE_EXIT.pass, valid],
    [`${malformed}\nPASS 0/4 ${tip}`, GATE_EXIT.noVerdict, ""],
    [`${malformed}\n${failure}`, GATE_EXIT.fail, failure],
    [`${failure}\n${malformed}\n${valid}`, GATE_EXIT.fail, failure],
    [`${malformed}\n${valid}\n${failure}`, GATE_EXIT.fail, failure],
    [`FAIL ${tip} 1/0/4\n${valid}`, GATE_EXIT.noVerdict, ""],
  ]) {
    const result = await run(await worker(message, { profile: "Review - Gemini" }));
    assert.equal(result.code, code, `${message}\n${result.err}`);
    assert.equal(result.out.split("\n")[0], line, message);
  }
  const fail = await run(await worker(`FAIL 1/0/0 ${tip.slice(0, 7)}\nH1: bug`, { profile: "Review - Gemini" }));
  assert.equal(fail.code, GATE_EXIT.fail);
  assert.match(fail.err, /REFUSED: FAIL/);
  // idea-2770: category metadata never affects the CLI's original exit code or verdict line.
  for (const [line, finding, code] of [
    [`PASS 0/1/0 ${tip}`, "M1", GATE_EXIT.pass],
    [`FAIL 1/0/0 ${tip}`, "H1", GATE_EXIT.fail],
  ]) {
    for (const tag of ["", " [validation]"]) {
      const result = await run(await worker(`${line}\n${finding}${tag} unchecked input`, { profile: "Review" }));
      assert.equal(result.code, code);
      assert.equal(result.out.split("\n")[0], line);
    }
  }
  const stale = await run(await worker(`PASS 0/0/0 ${old.slice(0, 7)}`, { profile: "Review - Gemini" }));
  assert.equal(stale.code, GATE_EXIT.staleHash);
  assert.match(stale.err, /hash mismatch \(stale review\)/);
  // idea-2827: the key=value form gates like the numeric one; without a tip it is still NO-VERDICT, with a clearer reason.
  for (const [message, code, line] of [
    [`VERDICT PASS crit=0 major=0 minor=1 ${tip.slice(0, 7)}\nM1 meta overflows`, GATE_EXIT.pass, `VERDICT PASS crit=0 major=0 minor=1 ${tip.slice(0, 7)}`],
    [`VERDICT FAIL crit=0 major=1 minor=0 ${tip}`, GATE_EXIT.fail, `VERDICT FAIL crit=0 major=1 minor=0 ${tip}`],
    [`VERDICT PASS crit=0 major=1 minor=0 ${tip}`, GATE_EXIT.noVerdict, ""],
    [`VERDICT PASS crit=0 major=0 minor=1 ${old.slice(0, 7)}`, GATE_EXIT.staleHash, ""],
  ]) {
    const result = await run(await worker(message, { profile: "Review - Haiku" }));
    assert.equal(result.code, code, `${message}\n${result.err}`);
    assert.equal(result.out.split("\n")[0], line, message);
  }
  const tipless = await run(await worker("VERDICT PASS crit=0 major=0 minor=1\n\nThe delta is two files.", { profile: "Review - Haiku" }));
  assert.equal(tipless.code, GATE_EXIT.noVerdict);
  assert.match(tipless.err, /no verdict line \(a verdict line names no tip\)/);
  const missing = await run(await worker("Looks good, PASS.", { profile: "Review - Gemini" }));
  assert.equal(missing.code, GATE_EXIT.noVerdict);
  assert.match(missing.err, /no verdict line/);
  const notReviewer = await run(await worker(`PASS 0/0/0 ${tip.slice(0, 7)}`, { profile: "Implement - Sonnet", title: "Implement unit-x" }));
  assert.equal(notReviewer.code, GATE_EXIT.notReviewer);
  assert.match(notReviewer.err, /not a reviewer/);
  const noBranch = await run(await worker(`PASS 0/0/0 ${tip.slice(0, 7)}`, { profile: "Review - Gemini" }), "no-such-branch");
  assert.equal(noBranch.code, GATE_EXIT.noBranch);
  await assert.rejects(commandVerdict({ _: ["rn-x"] }, makeContext), /usage: vs verdict/);
  await assert.rejects(commandVerdict({ _: ["rn-x"], branch: "--all" }, makeContext), /--branch must name/);
});

test("vs verdict (idea-177 L1): a verdict message buried under a long tool tail (>50 entries) is still found; no verdict still fails closed", async () => {
  const repo = tmp("vs-verdict-repo-");
  const git = (...a) => { const r = spawnSync("git", a, { cwd: repo, encoding: "utf8" }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
  git("init", "-q", "-b", "unit-x");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "c1");
  const tip = git("rev-parse", "HEAD");
  const tail = Array.from({ length: 120 }, (_, i) => ({ item: { type: "tool_call", name: `t${i}` } }));
  const cleanProv = { createdRespawnOf: null, respawnOfMalformed: false, respawnOfMutated: false, createdRespawnedAs: false, respawnedAsMutated: false, targetStampSeen: false };
  const mk = (msg) => ({
    withBackend: (_o, fn) => fn({
      fetchAgent: async () => ({ agent: { id: "rn-r", title: "Review", labels: { profile: "Review - Gemini" }, chainProvenance: cleanProv } }),
      // honours `limit` like the real backend: only the newest N entries
      fetchAgentTimeline: async (_id, opts = {}) => {
        const all = Array.isArray(msg) ? msg : [...(msg ? [{ item: { type: "assistant_message", text: msg } }] : []), ...tail];
        return { entries: Number(opts.limit) > 0 ? all.slice(-Number(opts.limit)) : all };
      },
    }),
  });
  const run = async (msg) => { let out = ""; let err = ""; const code = await commandVerdict({ _: ["rn-r"], branch: "unit-x", cwd: repo }, () => mk(msg), { out: (s) => (out += s), err: (s) => (err += s) }); return { code, out, err }; };
  const ok = await run(`PASS 0/0/0 ${tip.slice(0, 7)}`);
  assert.equal(ok.code, 0, ok.err);
  assert.equal((await run("")).code, GATE_EXIT.noVerdict);
  const assistant = text => ({ item: { type: "assistant_message", text } });
  const pass = assistant(`PASS 0/0/0 ${tip}`);
  const fail = assistant(`FAIL 1/0/0 ${tip}`);
  const prompt = { item: { type: "user_message", text: "New round" } };
  assert.equal((await run([fail, prompt, pass, ...tail, assistant("All done.")])).code, GATE_EXIT.pass);
  assert.equal((await run([prompt, fail, ...tail, pass])).code, GATE_EXIT.fail);
  assert.equal((await run([pass, prompt, ...tail])).code, GATE_EXIT.noVerdict);
});

// idea-265: provider transport noise before the verdict line is skipped; the hash/tip rule is unchanged.
test("evaluateVerdictGate skips transport-noise lines but still needs PASS H/M/L <hash> matching the tip", async () => {
  const { evaluateVerdictGate } = await import("../server/verdict.mjs");
  const agent = { id: "r", title: "Review - Gemini", labels: { profile: "Review - Gemini" } };
  const tip = "abc1234def5678abc1234def5678abc1234def56";
  const noise = "⚠ API error (attempt 1): Post \"https://x/y\": EOF\nAPI error (attempt 2) EOF\n\n";
  assert.equal(evaluateVerdictGate({ agent, lastMessage: `${noise}PASS 0/0/0 abc1234`, tip }).code, 0);
  assert.equal(evaluateVerdictGate({ agent, lastMessage: `${noise}PASS 0/0/0 ffff111`, tip }).code, 3);
  assert.equal(evaluateVerdictGate({ agent, lastMessage: `${noise}VERDICT: PASS 0/0/0`, tip }).code, 2);
  assert.equal(evaluateVerdictGate({ agent, lastMessage: `Some prose\nPASS 0/0/0 abc1234`, tip }).code, 0, "the verdict on the last line counts");
});

// B4: one typed line, independently checked against a branch or the plan bytes.
const reviewer = { id: "rn-review", labels: { profile: "Review" } };
test("idea-2770: classify H/M findings in the full reviewer turn, keeping untagged and unknown categories as other", () => {
  const workerText = [
    "H/M/L counts below",
    "H1 [validation] unchecked input",
    "M1: stale warning",
    "H2 [race-state] concurrent write",
    "M2 [weak-test] missing assertion",
    "M3 [unknown] follow-up",
    "- **M4** [ui] clipped label",
    "M5 [docs-scope] outdated example",
    "L1 [security] low",
    "VERDICT: FAIL 0/2/5/1 abc1234",
    "FAIL 2/5/1 abc1234",
  ].join("\r\n");
  const record = attestedVerdict({ worker: reviewer, workerText });
  assert.equal(record.line, "VERDICT: FAIL 0/2/5/1 abc1234");
  assert.deepEqual(record.findings, [
    { severity: "H", category: "validation" },
    { severity: "M", category: "other" },
    { severity: "H", category: "race-state" },
    { severity: "M", category: "weak-test" },
    { severity: "M", category: "other" },
    { severity: "M", category: "ui" },
    { severity: "M", category: "docs-scope" },
  ]);
});

test("idea-2770: legacy findings default to other without expanding arbitrary counts", () => {
  const findings = workerText => attestedVerdict({ worker: reviewer, workerText }).findings;
  assert.deepEqual(findings("**VERDICT:** FAIL m docs:SPEC.md"), [{ severity: "M", category: "other" }]);
  assert.deepEqual(findings("FAIL 1/1/0/0 abc1234\nH1 [validation] invalid path"), [
    { severity: "H", category: "validation" }, { severity: "H", category: "other" },
  ]);
  assert.deepEqual(findings("PASS 0/0/1 abc1234\nL1: minor"), []);
  assert.deepEqual(findings("FAIL 9007199254740991/0/0 abc1234"), [
    { severity: "H", category: "other", count: Number.MAX_SAFE_INTEGER },
  ]);
});

test("review prompts specify numeric counts, code ranges and plan content hashes", async () => {
  const { buildDefaultPackNotesMap } = await import("../server/profiles.mjs");
  const notes = buildDefaultPackNotesMap();
  for (const profile of ["Review - Sonnet", "Review - Gemini"]) {
    assert.match(notes[profile], /numeric high\/medium\/low/);
    assert.match(notes[profile], /<base>\.\.<tip>/);
    assert.match(notes[profile], /plan:<sha256>/);
  }
});

test("typed range preserves both endpoints and counts in gate, watch and recorded review", () => {
  const tip = "b".repeat(40);
  const line = "PASS 0/2/3 aaaaaaa..bbbbbbb";
  const lastMessage = "Findings first.\n" + line;
  const res = evaluateVerdictGate({ agent: reviewer, lastMessage, tip });
  assert.equal(res.code, GATE_EXIT.pass);
  assert.deepEqual(res.review, { kind: "code", verdict: "PASS", high: 0, medium: 2, low: 3, base: "aaaaaaa", sha: "bbbbbbb", line });
  assert.equal(evaluateVerdictGate({ agent: reviewer, lastMessage, tip: "a".repeat(40) }).code, GATE_EXIT.staleHash);
  const stamped = { labels: { profile: "Review", "vs.review-base": "c".repeat(40) } };
  assert.equal(evaluateVerdictGate({ agent: stamped, lastMessage, tip }).code, GATE_EXIT.staleHash);
  assert.equal(attestedVerdict({ worker: stamped, workerText: lastMessage }), null);
  assert.equal(itemVerdict({ kind: "agent", final: lastMessage }), line);
  const entry = { type: "done", verdict: attestedVerdict({ worker: reviewer, workerText: lastMessage }) };
  assert.equal(latestRecordedVerdict([entry], tip).line, line);
  assert.equal(latestRecordedVerdict([entry], "a".repeat(40)), null);
  assert.equal(runnerRecordVerdict({ agent: reviewer, lastMessage, tip }).line, line);
});

test("legacy sentence punctuation is display-only and cannot truncate a range", () => {
  assert.equal(parseVerdictLine("FAIL 0/1/0 abc1234. Tests passed.").verdict, "FAIL");
  assert.equal(parseVerdictLine("FAIL 0/1/0 abc1234..def5678.").hash, "def5678");
  assert.equal(parseVerdictLine("PASS 0/0/0 abc1234.."), null);
  assert.equal(parseVerdictLine("PASS 0/0/0 abc1234...def5678"), null);
  for (const suffix of [".", ". Tests passed."]) {
    const lastMessage = "PASS 0/0/0 abc1234" + suffix;
    assert.equal(evaluateVerdictGate({ agent: reviewer, lastMessage, tip: "abc1234" }).code, GATE_EXIT.noVerdict);
    assert.equal(attestedVerdict({ worker: reviewer, workerText: lastMessage }), null);
  }
});

test("idea-2718: skip malformed PASS lines without losing FAIL precedence or target binding", () => {
  const tip = "b".repeat(40);
  const malformed = "PASS bbbbbbb 0/0/4";
  const pass = "PASS 0/0/4 bbbbbbb";
  const fail = "FAIL 1/0/4 bbbbbbb";
  const gate = lastMessage => evaluateVerdictGate({ agent: reviewer, lastMessage, tip });
  const corrected = [malformed, "All checks PASS", pass].join("\n");
  assert.equal(gate(corrected).code, GATE_EXIT.pass);
  assert.equal(attestedVerdict({ worker: reviewer, workerText: corrected }).line, pass);
  assert.equal(runnerRecordVerdict({ agent: reviewer, lastMessage: corrected, tip }).line, pass);
  assert.equal(gate(malformed).code, GATE_EXIT.noVerdict);
  assert.equal(gate(malformed + "\n" + fail).code, GATE_EXIT.fail);
  assert.equal(gate(corrected + "\n" + fail).code, GATE_EXIT.fail);
  assert.equal(gate(malformed + "\nPASS 0/0/4 aaaaaaa").code, GATE_EXIT.staleHash);
  assert.equal(gate("PASS 0/0/4 aaaaaaa (draft)\n" + pass).line, pass);
});

test("idea-2804: the final verdict can follow prose, a quoted round or an equivalent compatibility line", () => {
  const tip = "457277ac";
  const explicit = "VERDICT: PASS 0/0/0/1 457277ac";
  const plain = "PASS 0/0/1 457277ac";
  for (const [lastMessage, line] of [
    [`Findings first.\n\n${explicit}`, explicit],
    [`Earlier review:\n> VERDICT: FAIL 0/1/0/0 cb9332d4\n\n${explicit}\nChecks passed.`, explicit],
    [`Notes\n\n${explicit}\n${plain}`, plain],
    [`${plain}\r\nNotes\r\n${explicit}`, explicit],
  ]) {
    const gate = evaluateVerdictGate({ agent: reviewer, lastMessage, tip });
    assert.equal(gate.code, GATE_EXIT.pass);
    assert.equal(gate.line, line);
    assert.equal(digestVerdictText({ workerText: lastMessage, reviewer: true }).verdictLine, line);
    assert.equal(attestedVerdict({ worker: reviewer, workerText: lastMessage }).line, line);
    assert.equal(runnerRecordVerdict({ agent: reviewer, lastMessage, tip }).line, line);
    assert.equal(itemVerdict({ kind: "agent", final: lastMessage }), plain);
  }
  const agent = { labels: { profile: "Implement" } };
  const lastMessage = `${explicit}\n${plain}`;
  assert.equal(evaluateVerdictGate({ agent, lastMessage, tip }).code, GATE_EXIT.notReviewer);
  assert.equal(attestedVerdict({ worker: agent, workerText: lastMessage }), null);
});

test("idea-2812: the VERDICT prefix is optional on either compatibility line", () => {
  const tip = "c03a33d3";
  for (const [first, last] of [
    ["PASS 0/0/0/0 c03a33d3", "PASS 0/0/0 c03a33d3"],
    ["PASS 0/0/1/2 c03a33d3", "VERDICT: PASS 0/1/2 c03a33d3"],
    ["VERDICT: PASS 0/1/2 c03a33d3", "PASS 0/0/1/2 c03a33d3"],
    ["VERDICT: PASS 0/0/1/2 c03a33d3", "VERDICT: PASS 0/1/2 c03a33d3"],
  ]) {
    const lastMessage = [first, last].join("\n");
    assert.equal(evaluateVerdictGate({ agent: reviewer, lastMessage, tip }).code, GATE_EXIT.pass, lastMessage);
    assert.equal(attestedVerdict({ worker: reviewer, workerText: lastMessage }).line, last);
  }
});

test("idea-2804: a tail PASS cannot override FAIL, conflicting counts or a different target", () => {
  const tip = "457277ac";
  const pass = "PASS 0/0/1 457277ac";
  const fail = "VERDICT: FAIL 0/1/0/0 457277ac";
  for (const lastMessage of [`${pass}\n${fail}`, `${fail}\n${pass}`]) {
    assert.equal(evaluateVerdictGate({ agent: reviewer, lastMessage, tip }).code, GATE_EXIT.fail);
    assert.equal(attestedVerdict({ worker: reviewer, workerText: lastMessage }).line, fail);
  }
  for (const lastMessage of [
    "All checks PASS on 457277ac", "Notes\nVERDICT: PASS 457277ac",
    "Notes\nVERDICT: PASS 0/0/1", "Notes\nVERDICT: PASS 0/1 457277ac",
    `VERDICT: PASS 0/0/0/2 457277ac\n${pass}`,
    `VERDICT: PASS 0/0/0/1 cb9332d4\n${pass}`,
    `VERDICT: PASS 0/0/0/1 cb9332d4..457277ac\n${pass}`,
    "VERDICT: PASS 1/0/0/1 457277ac\nPASS 1/0/1 457277ac",
    "PASS 1/0/0/1 457277ac\nPASS 1/0/1 457277ac",
    `PASS 0/0/0/1 cb9332d4\n${pass}`,
  ]) {
    assert.equal(evaluateVerdictGate({ agent: reviewer, lastMessage, tip }).code, GATE_EXIT.noVerdict, lastMessage);
    assert.equal(digestVerdictText({ workerText: lastMessage, reviewer: true }).noVerdict, true, lastMessage);
    assert.equal(attestedVerdict({ worker: reviewer, workerText: lastMessage }), null, lastMessage);
  }
});

test("idea-2727: repeated PASS lines agree across the gate, digest, watch and recorded review", () => {
  const tip = "b".repeat(40);
  for (const line of ["PASS 0/0/2 bbbbbbb", "PASS 0/0/0/2 aaaaaaa..bbbbbbb"]) {
    for (const lastMessage of [`${line}\nNotes\n${line}`, `${line}  \r\nNotes\r\n\t${line} \t`]) {
      const gate = evaluateVerdictGate({ agent: reviewer, lastMessage, tip });
      assert.equal(gate.code, GATE_EXIT.pass);
      assert.equal(gate.line, line);
      const digest = digestVerdictText({ workerText: lastMessage, digestText: "PASS: clean", reviewer: true });
      assert.equal(digest.text, line + " — clean");
      assert.equal(attestedVerdict({ worker: reviewer, workerText: lastMessage }).line, line);
      assert.equal(runnerRecordVerdict({ agent: reviewer, lastMessage, tip }).line, line);
      assert.equal(itemVerdict({ kind: "agent", final: lastMessage }), itemVerdict({ kind: "agent", final: line }));
    }
  }
});

test("idea-2727: matching first and last lines cannot hide a conflicting verdict", () => {
  const tip = "b".repeat(40);
  const pass = "PASS 0/0/2 aaaaaaa..bbbbbbb";
  for (const other of [
    "PASS 0/0/3 aaaaaaa..bbbbbbb", "PASS 0/0/1/2 aaaaaaa..bbbbbbb",
    "PASS 0/0/2 ccccccc..bbbbbbb", "PASS 0/0/2 aaaaaaa..ccccccc",
    "PASS  0/0/2 aaaaaaa..bbbbbbb",
  ]) {
    const lastMessage = [pass, other, pass].join("\n");
    assert.equal(evaluateVerdictGate({ agent: reviewer, lastMessage, tip }).code, GATE_EXIT.noVerdict, other);
    assert.equal(attestedVerdict({ worker: reviewer, workerText: lastMessage }), null);
    assert.equal(digestVerdictText({ workerText: lastMessage, reviewer: true }).noVerdict, true);
  }
  const fail = "FAIL 0/0/2 aaaaaaa..bbbbbbb";
  const lastMessage = [pass, fail, pass].join("\n");
  assert.equal(evaluateVerdictGate({ agent: reviewer, lastMessage, tip }).code, GATE_EXIT.fail);
  assert.equal(digestVerdictText({ workerText: lastMessage, reviewer: true }).verdictLine, fail);
});

// idea-2883: rn-e3429d1c1342's real final (trimmed prose): the verdict once with H/M/L + the full tip, once with C/H/M/L + the
// 8-char tip. Same verdict, so it counts once; the more specific (full-sha) line is the one the gate checks against the tip.
const RN_E342_TIP = "04ebd8b80d1bbc5e5c454542bef446943c9bed51";
const RN_E342_FIRST = `PASS 0/0/2 ${RN_E342_TIP}`;
const RN_E342_LAST = "PASS 0/0/0/2 04ebd8b8";
const RN_E342_FINAL = [
  "Shell is blocked in Ask mode, so I’ll reconstruct the merge from the worktree files and git metadata I can read.",
  RN_E342_FIRST, "",
  `Tip \`${RN_E342_TIP}\` is the merge of unit \`0bb293d4763a68ac832ae79c5580d11a96510b77\` with origin/master \`627db4b4f3ff2ee2ee51969d11127623aaf37d63\`.`,
  "L1 [docs-scope] `server/push-guard.mjs:769` — if post-merge undo fails while `MERGE_HEAD` exists, the printed recovery is `git reset --keep <orig>`.",
  "L2 [docs-scope] `docs/WORKFLOWS.md:45` — the syntax-gate row still says a failed post-merge is undone with `git reset --keep ORIG_HEAD` only.",
  "Tests: not run (Ask mode blocked the shell).", "",
  RN_E342_LAST,
].join("\n");

test("idea-2883: H/M/L + full sha and C/H/M/L + short sha prefix count as one verdict (rn-e3429d1c1342)", () => {
  const tip = RN_E342_TIP;
  for (const lastMessage of [RN_E342_FINAL, `${RN_E342_LAST}\nNotes\n${RN_E342_FIRST}`, `VERDICT: ${RN_E342_FIRST}\n${RN_E342_LAST}`,
    `${RN_E342_FIRST}\nVERDICT PASS crit=0 major=0 minor=0 low=2 04ebd8b8`]) {
    const gate = evaluateVerdictGate({ agent: reviewer, lastMessage, tip });
    assert.equal(gate.code, GATE_EXIT.pass, gate.reason);
    assert.ok(gate.line.endsWith(RN_E342_TIP), gate.line); // the full-sha line wins over its short twin
    assert.equal(reviewVerdict(lastMessage).sha, RN_E342_TIP);
    assert.equal(digestVerdictText({ workerText: lastMessage, reviewer: true }).verdictLine, gate.line);
    assert.equal(attestedVerdict({ worker: reviewer, workerText: lastMessage }).line, gate.line);
    assert.equal(runnerRecordVerdict({ agent: reviewer, lastMessage, tip }).line, gate.line);
    assert.equal(itemVerdict({ kind: "agent", final: lastMessage }), gate.line.replace(/^VERDICT: /, ""));
  }
  // The full sha stays binding: a tip sharing only the 8-char prefix is a stale review, not a PASS.
  const other = "04ebd8b8" + "f".repeat(32);
  assert.equal(evaluateVerdictGate({ agent: reviewer, lastMessage: RN_E342_FINAL, tip: other }).code, GATE_EXIT.staleHash);
  // Ranges fold per end: a full base..tip and its short twin agree.
  const base = "627db4b4f3ff2ee2ee51969d11127623aaf37d63";
  const range = `PASS 0/0/2 ${base}..${tip}\nPASS 0/0/0/2 627db4b4..04ebd8b8`;
  assert.equal(evaluateVerdictGate({ agent: reviewer, lastMessage: range, tip }).code, GATE_EXIT.pass);
  assert.equal(reviewVerdict(range).sha, tip);
  assert.equal(reviewVerdict(range).base, base);
});

test("idea-2883 rn-207d3b427405 H1: mixed base/tip abbreviations never gate on a short tip", () => {
  const tip = RN_E342_TIP;
  const base = "627db4b4f3ff2ee2ee51969d11127623aaf37d63";
  const fullTip = `PASS 0/0/2 627db4b..${tip}`; // 49 chars of target: full tip
  const fullBase = `PASS 0/0/2 ${base}..04ebd8b8`; // 50 chars of target: 8-char tip
  const eqA = `PASS 0/0/2 627db4b4..04ebd8b80d`; // equal length: longer tip
  const eqB = `PASS 0/0/2 627db4b4f3..04ebd8b8`; // equal length: longer base, short tip
  const colliding = "04ebd8b8" + "f".repeat(32);
  for (const lastMessage of [`${fullTip}\n${fullBase}`, `${fullBase}\n${fullTip}`, `${eqA}\n${eqB}`, `${eqB}\n${eqA}`]) {
    // No single written line carries both most-specific ends: refuse, as before idea-2883.
    assert.equal(reviewVerdict(lastMessage), null, lastMessage);
    assert.equal(evaluateVerdictGate({ agent: reviewer, lastMessage, tip }).code, GATE_EXIT.noVerdict, lastMessage);
    assert.equal(evaluateVerdictGate({ agent: reviewer, lastMessage, tip: colliding }).code, GATE_EXIT.noVerdict, lastMessage);
    assert.equal(attestedVerdict({ worker: reviewer, workerText: lastMessage }), null, lastMessage);
    assert.equal(digestVerdictText({ workerText: lastMessage, reviewer: true }).noVerdict, true, lastMessage);
    assert.equal(runnerRecordVerdict({ agent: reviewer, lastMessage, tip }), null, lastMessage);
  }
  // A third line carrying both full ends settles it, in any position; the gate then binds the full tip.
  const full = `PASS 0/0/0/2 ${base}..${tip}`;
  for (const lastMessage of [`${fullTip}\n${fullBase}\n${full}`, `${full}\n${fullBase}\n${fullTip}`, `${fullBase}\n${full}\n${fullTip}`]) {
    const review = reviewVerdict(lastMessage);
    assert.equal(review.sha, tip, lastMessage);
    assert.equal(review.base, base, lastMessage);
    assert.equal(evaluateVerdictGate({ agent: reviewer, lastMessage, tip }).code, GATE_EXIT.pass, lastMessage);
    assert.equal(evaluateVerdictGate({ agent: reviewer, lastMessage, tip: colliding }).code, GATE_EXIT.staleHash, lastMessage);
  }
  // Dominated twins still fold: the short pair under a full-full line, the line with both longer ends wins regardless of order.
  for (const lastMessage of [`PASS 0/0/2 627db4b..04ebd8b8\n${full}`, `${full}\nPASS 0/0/2 627db4b..04ebd8b8`]) {
    assert.equal(reviewVerdict(lastMessage).sha, tip, lastMessage);
    assert.equal(evaluateVerdictGate({ agent: reviewer, lastMessage, tip: colliding }).code, GATE_EXIT.staleHash, lastMessage);
  }
});

test("idea-2883: a short/full sha pair still refuses a different outcome, counts or sha", () => {
  const tip = RN_E342_TIP;
  // PASS vs FAIL: the FAIL wins, never folded into the PASS.
  for (const lastMessage of [`${RN_E342_FIRST}\nFAIL 0/0/1/2 04ebd8b8`, `FAIL 0/1/2 ${tip}\n${RN_E342_LAST}`]) {
    assert.equal(evaluateVerdictGate({ agent: reviewer, lastMessage, tip }).code, GATE_EXIT.fail, lastMessage);
    assert.equal(attestedVerdict({ worker: reviewer, workerText: lastMessage }).line.startsWith("FAIL"), true);
  }
  for (const lastMessage of [
    `${RN_E342_FIRST}\nPASS 0/0/0/3 04ebd8b8`, // count mismatch
    `${RN_E342_FIRST}\nPASS 0/0/1/2 04ebd8b8`, // medium count mismatch
    `PASS 0/0/3 ${tip}\n${RN_E342_LAST}`,
    `${RN_E342_FIRST}\nPASS 0/0/0/2 04ebd8b9`, // short sha is not a prefix of the full one
    `${RN_E342_FIRST}\nPASS 0/0/0/2 ${"04ebd8b8" + "0".repeat(32)}`, // two different full shas
    `${RN_E342_LAST}\nPASS 0/0/2 04ebd8b8aa\nPASS 0/0/2 04ebd8b8bb`, // each extends the short one, not each other
    `${RN_E342_FIRST}\nPASS 0/0/0/2 627db4b4..04ebd8b8`, // a range is not the bare tip
    `PASS 0/0/2 627db4b4..${tip}\nPASS 0/0/0/2 627db4b5..04ebd8b8`, // bases disagree
    `${RN_E342_FIRST}\nPASS  0/0/0/2 04ebd8b8`, // spelling still compares byte-for-byte outside the sha
  ]) {
    assert.equal(evaluateVerdictGate({ agent: reviewer, lastMessage, tip }).code, GATE_EXIT.noVerdict, lastMessage);
    assert.equal(attestedVerdict({ worker: reviewer, workerText: lastMessage }), null, lastMessage);
    assert.equal(digestVerdictText({ workerText: lastMessage, reviewer: true }).noVerdict, true, lastMessage);
    assert.equal(runnerRecordVerdict({ agent: reviewer, lastMessage, tip }), null, lastMessage);
  }
  // Plan targets stay exact (a plan hash is always the full 64 hex).
  const plan = "a".repeat(64);
  assert.equal(evaluateVerdictGate({ agent: reviewer, lastMessage: `PASS 0/0/2 plan:${plan}\nPASS 0/0/0/2 plan:${plan}`, planSha: plan }).code, GATE_EXIT.pass);
});

test("idea-2727: repeated PASS still requires the reviewed tip and a reviewer", () => {
  const lastMessage = "PASS 0/0/0 bbbbbbb\nPASS 0/0/0 bbbbbbb";
  const agent = { labels: { profile: "Implement" } };
  assert.equal(evaluateVerdictGate({ agent: reviewer, lastMessage, tip: "aaaaaaa" }).code, GATE_EXIT.staleHash);
  assert.equal(evaluateVerdictGate({ agent, lastMessage, tip: "bbbbbbb" }).code, GATE_EXIT.notReviewer);
  assert.equal(attestedVerdict({ worker: agent, workerText: lastMessage }), null);
});

test("unparseable, ambiguous or partial verdicts never yield a binding PASS", () => {
  const tip = "a".repeat(40);
  const pass = "PASS 0/0/0 aaaaaaa";
  for (const lastMessage of [
    "", "Reported R2 PASS (aaaaaaa)", "PASS 0/0 aaaaaaa", "PASS H aaaaaaa",
    "PASS 999999999999999999/0/0 aaaaaaa", pass + "..", pass + "...bbbbbbb", pass + "..HEAD",
    pass + "-dirty", pass + "/foo", "**" + pass, pass + " FAIL", pass + "\nFAIL no counts",
    pass + "\nPASS 0/0/1 bbbbbbb", "PASS 0/0/0 plan:" + "a".repeat(63),
  ]) {
    assert.equal(reviewVerdict(lastMessage), null, lastMessage);
    assert.equal(evaluateVerdictGate({ agent: reviewer, lastMessage, tip }).code, GATE_EXIT.noVerdict, lastMessage);
    assert.equal(attestedVerdict({ worker: reviewer, workerText: lastMessage }), null, lastMessage);
    assert.equal(runnerRecordVerdict({ agent: reviewer, lastMessage, tip }), null, lastMessage);
    // idea-3381: the watch never reads a PASS here; a FAIL attempt (a PASS reporting highs, a garbled FAIL) reads FAIL (untyped).
    const watched = itemVerdict({ kind: "agent", final: lastMessage || "no verdict", report: pass });
    assert.ok(watched === null || watched.startsWith("FAIL (untyped) "), `${lastMessage} -> ${watched}`);
  }
});

test("typed FAIL beats a PASS line, test counts and an inverted watch or digest summary", () => {
  const tip = "b".repeat(40);
  const pass = "PASS 0/0/0 bbbbbbb";
  const fail = "FAIL 0/1/0 aaaaaaa..bbbbbbb";
  const lastMessage = [pass, "Tests 65/65 pass", fail].join("\n");
  const item = { kind: "agent", ref: reviewer.id, state: "done", final: lastMessage, report: pass };
  assert.equal(itemVerdict(item), fail);
  assert.equal(verdictBlock({ items: [item] }).split("\n")[1], "- agent rn-review: " + fail);
  assert.equal(digestVerdictText({ workerText: lastMessage, digestText: pass, reviewer: true }).verdictLine, fail);
  assert.equal(evaluateVerdictGate({ agent: reviewer, lastMessage, tip }).code, GATE_EXIT.fail);
  const verdict = attestedVerdict({ worker: reviewer, workerText: lastMessage });
  assert.equal(latestRecordedVerdict([{ type: "done", text: pass, verdict }], tip).verdict, "FAIL");
  assert.equal(runnerRecordVerdict({ agent: reviewer, lastMessage, tip }).verdict, "FAIL");
  assert.equal(latestRecordedVerdict([{ type: "done", verdict: { ...verdict, line: lastMessage } }], tip), null);
});

test("watch without a timeline uses the attested line over an inverted summary", () => {
  const line = "FAIL 0/0/1 aaaaaaa..bbbbbbb";
  const done = { type: "done", ts: "2026-12-17T12:00:00Z", agent: "digest", text: "PASS 0/0/0 bbbbbbb",
    verdict: { reviewer: reviewer.id, line } };
  const item = { kind: "agent", ref: reviewer.id };
  const info = classifyItem(item, { createdAt: done.ts }, {
    now: Date.parse(done.ts), reports: new Map([[item.ref, [done]]]), agents: new Map([[item.ref, { status: "idle" }]]),
  });
  assert.equal(itemVerdict({ ...item, ...info }), line);
  assert.equal(itemVerdict({ ...item, report: "PASS 0/0/0 bbbbbbb FAIL" }), null);
  assert.equal(itemVerdict({ ...item, report: line + " reviewer=Review — notes" }), line);
});

test("a watch self-report cannot supersede a failed or malformed final", () => {
  const item = { kind: "agent", ref: reviewer.id };
  const done = { type: "done", ts: "2026-12-17T12:00:00Z", agent: reviewer.id, text: "PASS 0/0/0 bbbbbbb" };
  for (const finalText of ["FAIL 1/0/0 bbbbbbb", "FAIL missing counts"]) {
    const info = classifyItem(item, { createdAt: done.ts }, {
      now: Date.parse(done.ts), reports: new Map([[item.ref, [done]]]), agents: new Map([[item.ref, { status: "idle", finalText }]]),
    });
    // idea-3381: an untyped FAIL final stays a FAIL in the watch (it was NO VERDICT), never the self-report's PASS.
    assert.equal(itemVerdict({ ...item, ...info }), finalText.includes("missing") ? "FAIL (untyped) FAIL missing counts" : finalText);
  }
});

async function jsonVerdict(id, cwd, target, revParse) {
  let text = "";
  const code = await commandVerdict({ _: [id], cwd, json: true, ...target }, () => ({
    withBackend: (_opts, fn) => fn(backend),
  }), { out: chunk => { text += chunk; }, revParse });
  const result = JSON.parse(text);
  assert.equal(result.code, code);
  assert.equal(result.ok, code === 0);
  assert.equal(result.reviewer, id);
  return result;
}

test("vs verdict --plan binds even an untracked plan to its exact bytes and never authorizes code", async () => {
  const cwd = tmp("vs-verdict-plan-");
  const plan = "PLAN_X.md";
  const bytes = Buffer.from("Version 1\r\n");
  const sha = createHash("sha256").update(bytes).digest("hex");
  writeFileSync(path.join(cwd, plan), bytes);
  const line = "PASS 0/0/2 plan:" + sha;
  const id = await worker(line, { profile: "Review" });
  const result = await jsonVerdict(id, cwd, { plan });
  assert.equal(result.code, GATE_EXIT.pass);
  assert.deepEqual(result.review, { kind: "plan", sha, base: null, line, verdict: "PASS", high: 0, medium: 0, low: 2 });
  const failed = await worker("FAIL 0/1/0 plan:" + sha, { profile: "Review" });
  assert.equal((await jsonVerdict(failed, cwd, { plan })).code, GATE_EXIT.fail);
  assert.equal((await jsonVerdict(id, cwd, { branch: "HEAD" })).code, GATE_EXIT.staleHash);
  assert.equal((await jsonVerdict(id, cwd, { plan: "absent.md" })).code, GATE_EXIT.noBranch);
  await assert.rejects(jsonVerdict(id, cwd, { branch: "HEAD", plan }), /usage: vs verdict/);
  const code = await worker("PASS 0/0/0 " + sha.slice(0, 7), { profile: "Review" });
  assert.equal((await jsonVerdict(code, cwd, { plan })).code, GATE_EXIT.staleHash);
  const verdict = attestedVerdict({ worker: reviewer, workerText: line });
  assert.equal(latestRecordedVerdict([{ type: "done", verdict }], sha), null);
  writeFileSync(path.join(cwd, plan), "Version 1\n");
  assert.equal((await jsonVerdict(id, cwd, { plan })).code, GATE_EXIT.staleHash);
});

test("classifyVerdict resolves single-tip commits with an undefined base", () => {
  const cwd = tmp("vs-verdict-single-tip-");
  const git = (...args) => {
    const r = spawnSync("git", args, { cwd, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git("init", "-q");
  git("-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", "commit", "-q", "--allow-empty", "-m", "tip");
  const commit = git("rev-parse", "HEAD");
  const tip = commit.slice(0, 12);
  const binding = { commit, artifactHash: "a".repeat(64) };
  const resolveCommit = resolveInRepo({ cwd });
  const calls = [];
  const resolve = (sha, base) => {
    calls.push([sha, base]);
    return resolveCommit(sha, base);
  };
  const args = { reviewed: binding, current: binding, resolve };
  const result = classifyVerdict({ ...args, text: `PASS 0/0/0 ${tip}` });
  assert.equal(result.status, "pass", result.reason);
  assert.equal(result.commit, commit);
  assert.deepEqual(calls, [[commit, undefined], [tip, undefined], [commit, undefined]]);

  const invalidRange = classifyVerdict({ ...args, text: `PASS 0/0/0 ${tip}..${tip}` });
  assert.equal(invalidRange.status, "unchecked");
});

test("vs verdict --branch --json validates the reviewed range and rejects a moved tip", async () => {
  const cwd = tmp("vs-verdict-range-");
  const git = (...args) => {
    const r = spawnSync("git", args, { cwd, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git("init", "-q", "-b", "unit-x");
  const commit = title => {
    git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", title);
    return git("rev-parse", "HEAD");
  };
  const base = commit("base");
  const tip = commit("tip");
  const run = id => jsonVerdict(id, cwd, { branch: "unit-x" });
  const review = line => worker(line, { profile: "Review" });
  const id = await review("PASS 0/0/0 " + base + ".." + tip);
  const result = await run(id);
  assert.equal(result.code, GATE_EXIT.pass, result.reason);
  assert.equal(result.target, tip);
  assert.equal(result.review.base, base);
  const tips = [tip, base];
  const moved = await jsonVerdict(id, cwd, { branch: "unit-x" }, () => tips.shift());
  assert.equal(moved.code, GATE_EXIT.staleHash);
  assert.match(moved.reason, /moved during verification/);
  assert.equal((await run(await review("PASS 0/0/0 " + tip + ".." + tip))).code, GATE_EXIT.staleHash);
  assert.equal((await run(await review("PASS 0/0/0 " + tip + "..bad"))).code, GATE_EXIT.noVerdict);
  // idea-2834: an empty commit keeps the reviewed tree, so the review still covers it; a content change is stale.
  const empty = commit("empty");
  const same = await run(id);
  assert.equal(same.code, GATE_EXIT.pass, same.reason);
  assert.match(same.reason, /covers it: tree/);
  writeFileSync(path.join(cwd, "next.txt"), "next\n");
  git("add", "next.txt");
  const next = commit("next");
  assert.notEqual(next, empty);
  assert.equal((await run(id)).code, GATE_EXIT.staleHash);
  const resolve = resolveInRepo({ cwd });
  const valid = { type: "done", verdict: { reviewer: id, line: result.review.line } };
  const invalid = { type: "done", verdict: { reviewer: id, line: "PASS 0/0/0 " + next + ".." + tip } };
  assert.equal(latestRecordedVerdict([valid], tip, { resolve }).verdict, "PASS");
  assert.equal(latestRecordedVerdict([valid, invalid], tip, { resolve }).line, valid.verdict.line);
  assert.equal(runnerRecordVerdict({ agent: reviewer, lastMessage: invalid.verdict.line, tip, resolve }), null);
});

// idea-2946 (gate audit 12-19 row 11): below Tier A a PASS on a reviewed tip holds for the same change cherry-picked onto a
// newer origin/master (new SHA, not a descendant); a tierA-* reviewer, a changed change and a free-text PASS still refuse.
test("idea-2946 vs verdict: a patch-equivalent cherry-pick keeps a normal PASS; Tier A, non-equivalent, free-text refuse", async () => {
  const cwd = tmp("vs-verdict-cherry-");
  const git = (...args) => {
    const r = spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const commit = (file, text, msg) => {
    writeFileSync(path.join(cwd, file), text);
    git("add", file);
    git("commit", "-q", "-m", msg);
    return git("rev-parse", "HEAD");
  };
  git("init", "-q", "-b", "master");
  const base = commit("a.txt", "a\n", "base");
  git("checkout", "-q", "-b", "unit-old");
  const R = commit("u.txt", "unit\n", "unit");
  git("checkout", "-q", "master");
  const U = commit("up.txt", "up\n", "upstream");
  git("update-ref", "refs/remotes/origin/master", U);
  git("checkout", "-q", "-b", "unit-x");
  git("cherry-pick", R);
  const C = git("rev-parse", "HEAD");
  assert.notEqual(C, R);
  const run = id => jsonVerdict(id, cwd, { branch: "unit-x" });
  const line = "PASS 0/0/0 " + R.slice(0, 12);
  const normal = await run(await worker(line, { profile: "Review" }));
  assert.equal(normal.code, GATE_EXIT.pass, normal.reason);
  assert.equal(normal.target, C);
  assert.match(normal.reason, new RegExp(`via patch-equivalent of ${R.slice(0, 12)}`));
  const ranged = await run(await worker("PASS 0/0/0 " + base + ".." + R, { profile: "Review" }));
  assert.equal(ranged.code, GATE_EXIT.pass, ranged.reason);
  const tierA = await run(await worker(line, { profile: "Review", labels: { stakes: "tierA-invariant" } }));
  assert.equal(tierA.code, GATE_EXIT.staleHash);
  assert.match(tierA.reason, /hash mismatch/);
  assert.doesNotMatch(tierA.reason, /patch-equivalent/);
  for (const text of [`PASS — looks good, cherry-picked from ${R.slice(0, 12)}`, "LGTM, PASS"]) {
    const free = await run(await worker(text, { profile: "Review" }));
    assert.equal(free.code, GATE_EXIT.noVerdict, text);
  }
  // M1 (rn-3fa14ffe113a): a ref named like hex never stands in for the commit; a short id never carries a PASS across.
  git("branch", "abcabcabcabc", C);
  const shadow = await run(await worker("PASS 0/0/0 abcabcabcabc", { profile: "Review" }));
  assert.equal(shadow.code, GATE_EXIT.staleHash, shadow.reason);
  const short = await run(await worker("PASS 0/0/0 " + R.slice(0, 8), { profile: "Review" }));
  assert.equal(short.code, GATE_EXIT.staleHash, short.reason);
  assert.match(short.reason, /12\+ hex SHA/);
  assert.equal(resolveInRepo({ cwd })("abcabcabcabc"), "");
  assert.equal(resolveInRepo({ cwd })("unit-x"), "");
  assert.equal(resolveInRepo({ cwd })(R.slice(0, 8)), R);
  git("checkout", "-q", "-b", "unit-y", U);
  git("cherry-pick", R);
  commit("u.txt", "unit changed\n", "edit after review");
  const changed = await jsonVerdict(await worker(line, { profile: "Review" }), cwd, { branch: "unit-y" });
  assert.equal(changed.code, GATE_EXIT.staleHash);
  assert.match(changed.reason, /not patch-equivalent/);
});

// idea-2827: a Haiku Review (rn-a41bb0c6fe01) ended `VERDICT PASS crit=0 major=0 minor=1` and the gate read NO-VERDICT. The
// key=value form maps by key name onto C/H/M/L (crit=C, major=H, minor=M, low=L, absent low = 0) and folds like the 4-count
// form, so `crit=0 major=0 minor=1 low=0` == `0/0/1/0` == `0/1/0`. Every fail-closed rule of the numeric form still applies.
test("idea-2827 parseVerdictLine: crit/major/minor[/low] key=value counts parse like C/H/M/L", () => {
  const v = (high, medium, low, hash = "abc1234", extra = {}) => ({ verdict: "PASS", high, medium, low, severity: null, hash, ...extra });
  for (const line of [
    "VERDICT PASS crit=0 major=0 minor=1 abc1234",
    "PASS crit=0 major=0 minor=1 abc1234",
    "VERDICT: PASS crit=0 major=0 minor=1 low=0 abc1234",
    "verdict pass Crit=0, Major=0, Minor=1 abc1234",
    "PASS: crit=0,major=0,minor=1,low=0, abc1234",
    "PASS minor=1 crit=0 major=0 abc1234",
    "**VERDICT:** PASS crit=0 major=0 minor=1 abc1234",
    "VERDICT: **PASS crit=0 major=0 minor=1 abc1234**",
  ]) assert.deepEqual(parseVerdictLine(line), v(0, 1, 0), line);
  assert.deepEqual(parseVerdictLine("PASS 0/0/1/0 abc1234"), v(0, 1, 0), "same counts as the 4-count form");
  assert.deepEqual(parseVerdictLine("PASS 0/1/0 abc1234"), v(0, 1, 0), "and its folded 3-count form");
  assert.deepEqual(parseVerdictLine("PASS crit=0 major=0 minor=2 low=3 abc1234"), v(0, 2, 3));
  assert.deepEqual(parseVerdictLine("PASS crit=0 major=0 minor=0 aaaaaaa..bbbbbbb"), v(0, 0, 0, "bbbbbbb", { base: "aaaaaaa" }));
  assert.deepEqual(parseVerdictLine("FAIL crit=2 major=1 minor=0 low=3 abc1234"), { verdict: "FAIL", high: 3, medium: 0, low: 3, severity: null, hash: "abc1234" }, "crit folds into high");
  assert.deepEqual(parseVerdictLine("fail crit=0 major=1 minor=0 abc1234")?.verdict, "FAIL", "words are case-insensitive");
  assert.equal(parseVerdictLine(`PASS crit=0 major=0 minor=0 plan:${"c".repeat(64)}`)?.hash, `plan:${"c".repeat(64)}`);
  for (const line of [
    "VERDICT PASS crit=0 major=0 minor=1", // no tip: as today, never a verdict
    "PASS crit=0 major=1 minor=0 abc1234", "PASS crit=1 major=0 minor=0 low=0 abc1234", // a PASS with crit/major is not a pass
    "PASS crit=0 major=0 abc1234", "PASS crit=0 minor=1 low=0 abc1234", // a required key missing
    "PASS crit=0 crit=0 minor=1 abc1234", "PASS crit=0 major=0 minor=1 minor=1 abc1234", // a repeated key
    "PASS crit=0 major=0 nit=1 abc1234", "PASS crit=0 major=0 minor=1 nit=0 abc1234", "PASS crit=0 major=0 minor=1 foo abc1234",
    "PASS crit=0 major=0 minor=1 low=0 low=0 abc1234", "PASS crit=0 major=0 minor=x abc1234", "PASS crit=-1 major=0 minor=0 abc1234",
    "PASS crit = 0 major = 0 minor = 1 abc1234", "PASS crit=0 major=0 minor=1 ABC1234", "PASS crit=0 major=0 minor=99999999999999999999 abc1234",
    "PASSED crit=0 major=0 minor=1 abc1234", "the PASS crit=0 major=0 minor=1 abc1234",
  ]) assert.equal(parseVerdictLine(line), null, line);
});

test("idea-2827 evaluateVerdictGate: key=value PASS on the tip passes; FAIL, crit/major PASS, stale and tipless fail closed", () => {
  const tip = "9c961780f00dfeedbeefcafe0123456789abcdef";
  const rev = { id: "rn-r", title: "Review - Haiku", labels: { profile: "Review - Haiku" } };
  const gate = (msg, extra = {}) => evaluateVerdictGate({ agent: rev, lastMessage: msg, tip, ...extra });
  const pass = gate("VERDICT PASS crit=0 major=0 minor=1 9c961780\n\n- Minor: meta has no truncation rule.");
  assert.equal(pass.code, GATE_EXIT.pass);
  assert.equal(pass.line, "VERDICT PASS crit=0 major=0 minor=1 9c961780");
  assert.deepEqual([pass.review.high, pass.review.medium, pass.review.low], [0, 1, 0]);
  assert.equal(gate("PASS crit=0 major=0 minor=1 low=0 9c961780").code, GATE_EXIT.pass);
  const fail = gate("VERDICT FAIL crit=1 major=1 minor=0 low=2 9c961780");
  assert.equal(fail.code, GATE_EXIT.fail);
  assert.match(fail.reason, /\(2\/0\/2\)/, "reason shows the folded H/M/L counts");
  assert.equal(gate("PASS crit=0 major=0 minor=1 ea5e2799", { branch: "unit-x" }).code, GATE_EXIT.staleHash);
  assert.equal(gate("PASS crit=0 major=0 minor=1 aaaaaaa..ea5e2799").code, GATE_EXIT.staleHash);
  for (const msg of [
    "VERDICT PASS crit=0 major=0 minor=1", "VERDICT PASS crit=0 major=0 minor=1\nNotes", "PASS 0/0/1",
  ]) {
    const r = gate(msg);
    assert.equal(r.code, GATE_EXIT.noVerdict, msg);
    assert.match(r.reason, /a verdict line names no tip/, msg);
  }
  assert.doesNotMatch(gate("Looks good.").reason, /names no tip/);
  for (const msg of [
    "PASS crit=0 major=1 minor=0 9c961780",
    // a contradictory PASS blocks the whole message, even beside a clean line
    "PASS crit=1 major=0 minor=0 9c961780\nPASS 0/0/0 9c961780", "PASS 0/0/0 9c961780\nVERDICT PASS crit=0 major=2 minor=0",
    // a FAIL attempt in the key=value form blocks even when it is tipless or garbled
    "PASS 0/0/0 9c961780\nVERDICT FAIL crit=1 major=0 minor=0", "PASS 0/0/0 9c961780\nverdict fail crit=1 junk=2 9c961780",
    "PASS crit=0 major=0 minor=1 foo=1 9c961780", "PASS crit=0 major=0 minor=1 9c961780 extra",
    "**PASS crit=0 major=0 minor=1 9c961780", "PASS crit=0 major=0 minor=1 9c961780..",
  ]) assert.equal(gate(msg).code, GATE_EXIT.noVerdict, msg);
  assert.equal(gate("PASS crit=0 major=0 minor=0 9c961780\nFAIL 0/1/0 9c961780").code, GATE_EXIT.fail, "FAIL wins across forms");
  assert.equal(gate("VERDICT FAIL crit=0 major=1 minor=0 9c961780\nPASS 0/0/0 9c961780").code, GATE_EXIT.fail);
  const notReviewer = { id: "rn-i", labels: { profile: "Implement" } };
  assert.equal(evaluateVerdictGate({ agent: notReviewer, lastMessage: "PASS crit=0 major=0 minor=0 9c961780", tip }).code, GATE_EXIT.notReviewer);
});

test("idea-2838: a numeric PASS reporting crit/high findings fails closed like the key=value form", () => {
  const tip = "9c961780f00dfeedbeefcafe0123456789abcdef";
  const rev = { id: "rn-r", title: "Review - Haiku", labels: { profile: "Review - Haiku" } };
  const gate = (msg) => evaluateVerdictGate({ agent: rev, lastMessage: msg, tip });
  for (const line of ["PASS 1/0/0/0 9c961780", "PASS 0/1/0/0 9c961780", "PASS 1/0/0 9c961780", "VERDICT: PASS 2/0/1 9c961780", "**PASS 0/3/0/0 9c961780**"]) {
    assert.equal(parseVerdictLine(line.replace(/\*\*/g, "")), null, line);
    assert.equal(gate(line).code, GATE_EXIT.noVerdict, line);
    // a contradictory PASS blocks the whole message, even beside a clean line, and reads as a failure
    assert.equal(gate(`PASS 0/0/0 9c961780\n${line}`).code, GATE_EXIT.noVerdict, line);
    assert.equal(reportsFailure(line), true, line);
    assert.equal(attestedVerdict({ worker: rev, workerText: line }), null, line);
  }
  // tipless contradictory PASS also blocks a clean line
  assert.equal(gate("PASS 0/0/0 9c961780\nPASS 1/0/0").code, GATE_EXIT.noVerdict);
  // medium/low findings still pass; FAIL with highs is still a FAIL
  assert.equal(gate("PASS 0/0/2/3 9c961780").code, GATE_EXIT.pass);
  assert.equal(gate("PASS 0/2/3 9c961780").code, GATE_EXIT.pass);
  assert.equal(gate("FAIL 1/0/0/0 9c961780").code, GATE_EXIT.fail);
  assert.equal(reportsFailure("PASS 0/0/1 9c961780"), false);
  // a recorded log entry carrying such a line is not a recorded PASS
  assert.equal(latestRecordedVerdict([{ type: "done", verdict: { reviewer: "rn-r", line: "PASS 1/0/0/0 9c961780" } }], tip), null);
});

test("idea-2827: repeats count once, equal numeric lines agree, and different counts or targets conflict", () => {
  const tip = "b".repeat(40);
  const kv = "VERDICT PASS crit=0 major=0 minor=1 bbbbbbb";
  for (const [lastMessage, line] of [
    [`${kv}\nNotes\n${kv}`, kv],
    [`${kv}\nNotes\nPASS 0/1/0 bbbbbbb`, "PASS 0/1/0 bbbbbbb"],
    [`PASS 0/0/1/0 bbbbbbb\n${kv}`, kv],
    [`VERDICT: PASS 0/1/0 bbbbbbb\nPASS crit=0, major=0, minor=1, low=0 bbbbbbb`, "PASS crit=0, major=0, minor=1, low=0 bbbbbbb"],
    // idea-2883: a longer prefix of the same tip is the same target (was a conflict under byte-for-byte targets).
    [`${kv}\nPASS crit=0 major=0 minor=1 bbbbbbbb`, "PASS crit=0 major=0 minor=1 bbbbbbbb"],
  ]) {
    const gate = evaluateVerdictGate({ agent: reviewer, lastMessage, tip });
    assert.equal(gate.code, GATE_EXIT.pass, lastMessage);
    assert.equal(gate.line, line);
    assert.equal(attestedVerdict({ worker: reviewer, workerText: lastMessage }).line, line);
    assert.equal(runnerRecordVerdict({ agent: reviewer, lastMessage, tip }).line, line);
    assert.equal(digestVerdictText({ workerText: lastMessage, reviewer: true }).verdictLine, line);
  }
  for (const other of [
    "PASS 0/0/1 bbbbbbb", // 3-count H/M/L: low=1, not minor=1
    "PASS crit=0 major=0 minor=2 bbbbbbb", "PASS crit=0 major=0 minor=1 low=1 bbbbbbb",
    "PASS crit=0 major=0 minor=1 aaaaaaa..bbbbbbb", "PASS crit=0 major=0 minor=1 cbbbbbb",
  ]) {
    const lastMessage = [kv, other, kv].join("\n");
    assert.equal(evaluateVerdictGate({ agent: reviewer, lastMessage, tip }).code, GATE_EXIT.noVerdict, other);
    assert.equal(attestedVerdict({ worker: reviewer, workerText: lastMessage }), null, other);
    assert.equal(digestVerdictText({ workerText: lastMessage, reviewer: true }).noVerdict, true, other);
  }
});

// idea-2827 fix round (rn-75f2ed0cadc1 M1): only a verdict-shaped `VERDICT FAIL ...` tail blocks; prose that starts with
// "Verdict FAIL"/"verdict fail" beside a clean PASS line does not, while a garbled or tipless key=value FAIL still does.
test("idea-2827: prose starting with 'Verdict FAIL' is not a FAIL attempt; garbled key=value FAILs still block", () => {
  const tip = "9c961780f00dfeedbeefcafe0123456789abcdef";
  const rev = { id: "rn-r", title: "Review - Haiku", labels: { profile: "Review - Haiku" } };
  const gate = (msg) => evaluateVerdictGate({ agent: rev, lastMessage: msg, tip });
  for (const prose of ["Verdict FAIL is not warranted here.", "verdict fail-closed is the right default for the gate"]) {
    const r = gate(`PASS 0/0/0 9c961780\n${prose}`);
    assert.equal(r.code, GATE_EXIT.pass, prose);
    assert.equal(r.line, "PASS 0/0/0 9c961780");
    assert.equal(reviewVerdict(`${prose}\nPASS crit=0 major=0 minor=0 9c961780`)?.verdict, "PASS", prose);
  }
  for (const garbled of [
    "VERDICT FAIL crit=1 major=x minor=0 9c961780", "verdict fail: crit=1, major=0", "Verdict FAIL major: 1 minor: 0",
    "VERDICT FAIL 0/1", "VERDICT FAIL 9c961780", "VERDICT FAIL H 9c961780", "**VERDICT FAIL**", "verdict fail.",
  ]) assert.equal(gate(`PASS 0/0/0 9c961780\n${garbled}`).code, GATE_EXIT.noVerdict, garbled);
});

// idea-2827 fix round (rn-41e0d915d4a8 M1): the whole count clause is a FAIL attempt before its keys are validated, so a
// colonless FAIL whose first key is unknown (`high=`, `severity:`) still blocks a separate PASS in either order.
test("idea-2827: a colonless FAIL with an unknown first count key still blocks a PASS elsewhere", () => {
  const tip = "9c961780f00dfeedbeefcafe0123456789abcdef";
  const rev = { id: "rn-r", title: "Review - Haiku", labels: { profile: "Review - Haiku" } };
  for (const fail of [
    "VERDICT FAIL high=1 medium=0 low=0 9c961780", "VERDICT FAIL nit=1 crit=1 major=0 minor=0 9c961780",
    "verdict fail, blockers=2", "Verdict FAIL severity: major", "VERDICT FAIL; H=1 M=0 L=0", "VERDICT FAIL — crit=1 major=0 minor=0",
    "VERDICT FAIL (crit=1, major=0, minor=0)", "VERDICT FAIL - high=1", "**VERDICT FAIL** high=1", "VERDICT FAIL **foo=1**",
    "**Verdict:** FAIL bar=1", "VERDICT FAIL plan:" + "d".repeat(64),
  ]) {
    for (const msg of [`PASS 0/0/0 9c961780\n${fail}`, `${fail}\nNotes\nVERDICT PASS crit=0 major=0 minor=0 9c961780`]) {
      assert.equal(evaluateVerdictGate({ agent: rev, lastMessage: msg, tip }).code, GATE_EXIT.noVerdict, msg);
      assert.equal(reviewVerdict(msg), null, msg);
      assert.equal(attestedVerdict({ worker: rev, workerText: msg }), null, msg);
      assert.equal(runnerRecordVerdict({ agent: rev, lastMessage: msg, tip }), null, msg);
      assert.equal(digestVerdictText({ workerText: msg, reviewer: true }).noVerdict, true, msg);
    }
  }
  for (const prose of ["Verdict FAIL is not warranted here.", "verdict fail-closed is the right default", "Verdict failure modes: none"]) {
    assert.equal(evaluateVerdictGate({ agent: rev, lastMessage: `PASS 0/0/0 9c961780\n${prose}`, tip }).code, GATE_EXIT.pass, prose);
  }
});

// idea-2827 fix round (rn-f1a71bf4c7cd M1): one emphasis-marker set (EMPHASIS_CHARS) drives both parsers. Every wrapper a PASS
// line accepts (each marker doubled) wraps a FAIL clause into a FAIL attempt too, as does each marker single, so an
// underscore-bold colonless FAIL blocks a valid PASS exactly like the asterisk one, in either line order.
test("idea-2827: every emphasis wrapper a PASS accepts also makes a FAIL clause block, asterisks and underscores alike", () => {
  const tip = "9c961780f00dfeedbeefcafe0123456789abcdef";
  const rev = { id: "rn-r", title: "Review - Haiku", labels: { profile: "Review - Haiku" } };
  const plain = "PASS 0/0/1 9c961780";
  const wrappers = [
    (m, s) => `${m}${s}${m}`, (m, s) => `${m}VERDICT: ${s}${m}`, (m, s) => `${m}VERDICT:${m} ${s}`,
    (m, s) => `VERDICT: ${m}${s}${m}`, (m, s) => `${m}VERDICT ${s}${m}`, (m, s) => `${m}Verdict:${m} ${s}`,
  ];
  const passes = ["PASS 0/0/1 9c961780", "PASS crit=0 major=0 minor=1 9c961780"];
  const fails = ["FAIL", "FAIL.", "FAIL crit=1", "FAIL 0/1/0", "FAIL crit=1 major=x minor=0 9c961780", "FAIL high=1", "fail crit=1"];
  assert.deepEqual([...EMPHASIS_CHARS], ["*", "_"]);
  const doubled = EMPHASIS_CHARS.map((c) => c + c);
  // The PASS side of the table: each doubled marker in each wrapper is accepted for at least one PASS form; singles never are.
  for (const m of doubled) {
    for (const [i, wrap] of wrappers.entries()) {
      const ok = passes.filter((p) => reviewVerdict(wrap(m, p))?.verdict === "PASS");
      assert.ok(ok.length, `wrapper #${i} with ${m} accepts a PASS`);
      for (const p of ok) assert.equal(evaluateVerdictGate({ agent: rev, lastMessage: wrap(m, p), tip }).code, GATE_EXIT.pass, wrap(m, p));
    }
  }
  for (const c of EMPHASIS_CHARS) assert.equal(reviewVerdict(`${c}${passes[0]}${c}`), null, `single ${c} is not a PASS wrapper`);
  // The FAIL side: every marker (doubled and single) in every wrapper, around every FAIL clause, next to a valid PASS.
  for (const m of [...doubled, ...EMPHASIS_CHARS]) {
    for (const wrap of wrappers) {
      for (const f of fails) {
        const clause = wrap(m, f);
        for (const msg of [`${plain}\n${clause}`, `${clause}\nNotes\n${plain}`]) {
          assert.equal(evaluateVerdictGate({ agent: rev, lastMessage: msg, tip }).code, GATE_EXIT.noVerdict, msg);
          assert.equal(reviewVerdict(msg), null, msg);
          assert.equal(attestedVerdict({ worker: rev, workerText: msg }), null, msg);
          assert.equal(runnerRecordVerdict({ agent: rev, lastMessage: msg, tip }), null, msg);
        }
      }
    }
  }
  // A marker glued to a longer word is still not FAIL: `FAIL_ON_ERROR=1` and `__failsafe__` are prose.
  for (const prose of ["FAIL_ON_ERROR=1 stays set in CI", "__failsafe__ mode is untouched", "*Verdict fail-closed* is right"]) {
    assert.equal(evaluateVerdictGate({ agent: rev, lastMessage: `${plain}\n${prose}`, tip }).code, GATE_EXIT.pass, prose);
  }
});

// idea-2827 fix round (rn-f1a71bf4c7cd L1): the archive sweep and watch coverage share reportsFailure with the gate, so a
// lowercase compact FAIL (and an emphasis-wrapped one, also behind an UNVERIFIED digest prefix) reads as a failure there too.
test("idea-2827 reportsFailure: uppercase words, lowercase compact and wrapped FAILs fail; PASS reports and prose do not", () => {
  for (const t of [
    "FAIL: broke", "3 tests FAILED", "NO-VERDICT: reviewer wrote no verdict line", "verdict fail crit=1 major=0 minor=0 9c961780",
    "fail crit=0 major=1 minor=0 9c961780", "Verdict fail: crit=1, major=0", "__verdict fail__", "notes\nverdict fail crit=1",
    "UNVERIFIED (digest failed): verdict fail crit=1 major=0 minor=0 9c961780", "PASS crit=1 major=0 minor=0 9c961780",
  ]) assert.equal(reportsFailure(t), true, t);
  for (const t of ["PASS: w1", "PASS crit=0 major=0 minor=1 9c961780", "verdict fail-closed is the right default", "Verdict failure modes: none", "", undefined]) {
    assert.equal(reportsFailure(t), false, String(t));
  }
});

// idea-2827 fix round (rn-50c9aed38f39 M1): for a non-reviewer (plain worker or UX reviewer) every digest path keeps an unparsed
// FAIL attempt (bare or emphasis-wrapped, anywhere in the final) as a failure, so the archive sweep and watch coverage, which read
// the digest line with reportsFailure, never see it as a pass.
const FAIL_ATTEMPT_FINALS = [
  "PASS: all green\nFAIL crit=1 major=0 minor=0",
  "PASS: all green\n**FAIL** crit=1 major=0 minor=0",
  "Summary of the round\n**FAIL**: header overlaps the toolbar",
  "Summary of the round\n__FAIL__ header overlaps the toolbar",
  "PASS — done\n_fail_: button missing on mobile",
  "Summary of the round\nFAIL — header overlaps the toolbar",
  "Summary of the round\nfail crit=0 major=1 minor=0",
  "**PASS** — looks good\nVERDICT: FAIL crit=0 major=1",
  "Summary of the round\n*FAIL* 1/0/0",
];
const NON_REVIEWERS = {
  worker: { id: "w1", title: "Implement - Sonnet", labels: { profile: "Implement - Sonnet" } },
  ux: { id: "u1", title: "UX Reviewer - Opus", labels: { profile: "UX Reviewer - Opus" } },
};
test("idea-2827 digestVerdictText: a non-reviewer's unparsed FAIL attempt is never digested into a pass", () => {
  for (const [kind, worker] of Object.entries(NON_REVIEWERS)) {
    assert.equal(isReviewerAgent(worker), false, kind);
    for (const workerText of FAIL_ATTEMPT_FINALS) {
      const d = digestVerdictText({ workerText, digestText: "PASS: round done, 12/12", reviewer: isReviewerAgent(worker) });
      assert.equal(reportsFailure(d.text), true, `${kind}: ${workerText} -> ${d.text}`);
      assert.doesNotMatch(d.text, /^PASS\b/, `${kind}: ${workerText}`);
      assert.equal(d.mismatch, true, `${kind}: ${workerText}`);
    }
  }
  // The worker's own FAIL line leads; the digest summary stays after the mismatch mark.
  assert.equal(digestVerdictText({ workerText: "Summary\n**FAIL** crit=1 major=0 minor=0", digestText: "PASS: ok", reviewer: false }).text,
    "FAIL: **FAIL** crit=1 major=0 minor=0 — VERDICT-MISMATCH: digest said PASS, the worker's FAIL line wins; ok");
  // A digest that already reports the failure, and a PASS final with failure only in prose, are unchanged.
  assert.equal(digestVerdictText({ workerText: "Summary\nFAIL crit=1 major=0 minor=0", digestText: "FAIL: 1 crit", reviewer: false }).text, "FAIL: 1 crit");
  assert.equal(digestVerdictText({ workerText: "PASS: fixed the fail-closed path\nFailed runs before the fix: 2", digestText: "PASS: fixed", reviewer: false }).text, "PASS: fixed");
});

test("idea-2827 unverifiedDigestText: a non-reviewer's unparsed FAIL attempt is logged as a failure", { skip: !unverifiedDigestText && "agent-duties.ts needs tsx" }, () => {
  for (const [kind, worker] of Object.entries(NON_REVIEWERS)) {
    for (const last of FAIL_ATTEMPT_FINALS) {
      const text = unverifiedDigestText("orphaned", last, worker);
      assert.ok(text?.startsWith("UNVERIFIED (digest orphaned): "), `${kind}: ${last} -> ${text}`);
      assert.equal(reportsFailure(text), true, `${kind}: ${last} -> ${text}`);
    }
  }
  assert.equal(unverifiedDigestText("failed", "PASS: all green\n__FAIL__ crit=1 major=0 minor=0", NON_REVIEWERS.ux), "UNVERIFIED (digest failed): FAIL: __FAIL__ crit=1 major=0 minor=0");
  // A lowercase-only FAIL attempt states a verdict, so the fallback still writes it.
  assert.equal(unverifiedDigestText("failed", "notes\nfail crit=1 major=0 minor=0", NON_REVIEWERS.worker), "UNVERIFIED (digest failed): FAIL: fail crit=1 major=0 minor=0");
  assert.equal(unverifiedDigestText("failed", "PASS: all green\nFailed runs before the fix: 2", NON_REVIEWERS.worker), "UNVERIFIED (digest failed): PASS: all green");
});

test("idea-2827 formatInlineDigest: a non-reviewer's unparsed FAIL attempt is never a passing label", { skip: !formatInlineDigest && "agent-duties.ts needs tsx" }, () => {
  for (const [kind, worker] of Object.entries(NON_REVIEWERS)) {
    for (const last of FAIL_ATTEMPT_FINALS) {
      const text = formatInlineDigest(last, worker);
      assert.equal(reportsFailure(text), true, `${kind}: ${last} -> ${text}`);
      assert.doesNotMatch(String(text), /^PASS\b/, `${kind}: ${last}`);
    }
  }
  assert.equal(formatInlineDigest("PASS: all green\n**FAIL** crit=1 major=0 minor=0", NON_REVIEWERS.ux), "FAIL: **FAIL** crit=1 major=0 minor=0");
  assert.equal(formatInlineDigest("PASS: all green\nFAIL crit=1 major=0 minor=0", NON_REVIEWERS.worker), "FAIL crit=1 major=0 minor=0");
  // Unchanged: a clean PASS, and a first-line FAIL keeps its existing label.
  assert.equal(formatInlineDigest("PASS: all green\nFailed runs before the fix: 2", NON_REVIEWERS.worker), "PASS: all green");
  assert.equal(formatInlineDigest("**FAIL** crit=1 major=0 minor=0", NON_REVIEWERS.worker), "FAIL: **FAIL** crit=1 major=0 minor=0");
});

// idea-2827 fix round (rn-75f2ed0cadc1 M2): a key=value plan verdict folds before the plan: key, so it agrees with the equal
// numeric plan line exactly as it does on a commit tip; different counts or plan hashes still conflict.
test("idea-2827: key=value and numeric plan: verdicts with equal counts agree; different ones conflict", () => {
  const plan = "plan:" + "d".repeat(64);
  const kv = `PASS crit=0 major=0 minor=0 ${plan}`;
  for (const [msg, line] of [[`PASS 0/0/0 ${plan}\n${kv}`, kv], [`${kv}\nNotes\nPASS 0/0/0 ${plan}`, `PASS 0/0/0 ${plan}`]]) {
    const r = reviewVerdict(msg);
    assert.equal(r?.kind, "plan", msg);
    assert.equal(r.line, line);
    assert.equal(digestVerdictText({ workerText: msg, reviewer: true }).verdictLine, line);
  }
  for (const other of [`PASS 0/1/0 ${plan}`, `PASS crit=0 major=0 minor=1 ${plan}`, `PASS 0/0/0 plan:${"e".repeat(64)}`]) {
    assert.equal(reviewVerdict(`${kv}\n${other}`), null, other);
  }
});

// idea-2827 fix round (rn-41e0d915d4a8 L1): four-count and VERDICT:-prefixed numeric plan: lines fold with the canonical and
// key=value plan lines exactly as commit tips do; a nonzero critical count, other counts, another plan hash or other spacing
// in a numeric line (byte-for-byte, as on tips) still conflict.
test("idea-2827: four-count and prefixed numeric plan: spellings fold with the key=value plan key", () => {
  const sha = "d".repeat(64);
  const plan = `plan:${sha}`;
  const rev = { id: "rn-r", title: "Review - Haiku", labels: { profile: "Review - Haiku" } };
  const gate = (lastMessage) => evaluateVerdictGate({ agent: rev, lastMessage, planSha: sha });
  const same = [
    `PASS 0/0/1 ${plan}`, `PASS 0/0/0/1 ${plan}`, `VERDICT: PASS 0/0/0/1 ${plan}`, `VERDICT: PASS 0/0/1 ${plan}`,
    `PASS crit=0 major=0 minor=0 low=1 ${plan}`, `VERDICT PASS crit=0, major=0, minor=0, low=1 ${plan}`,
  ];
  for (const a of same) for (const b of same) {
    const msg = `${a}\nNotes\n${b}`;
    const r = gate(msg);
    assert.equal(r.code, GATE_EXIT.pass, msg);
    assert.equal(r.line, b, msg);
    assert.deepEqual([r.review.kind, r.review.high, r.review.medium, r.review.low], ["plan", 0, 0, 1], msg);
    assert.equal(digestVerdictText({ workerText: msg, reviewer: true }).verdictLine, b, msg);
  }
  // The same fold on a commit tip, for parity.
  const tip = "9c961780f00dfeedbeefcafe0123456789abcdef";
  assert.equal(evaluateVerdictGate({ agent: rev, lastMessage: "VERDICT: PASS 0/0/0/1 9c961780\nPASS crit=0 major=0 minor=0 low=1 9c961780", tip }).code, GATE_EXIT.pass);
  for (const [a, b] of [
    [`PASS 1/0/0/0 ${plan}`, `PASS 0/1/0/0 ${plan}`], // a nonzero critical count is not dropped
    [`VERDICT: PASS 0/0/0/1 ${plan}`, `PASS 0/0/1/0 ${plan}`], [`PASS 0/0/0/1 ${plan}`, `PASS crit=0 major=0 minor=1 ${plan}`],
    [`VERDICT: PASS 0/0/0/0 ${plan}`, `PASS crit=0 major=0 minor=0 plan:${"e".repeat(64)}`], [`PASS 0/0/1 ${plan}`, `PASS  0/0/1 ${plan}`],
  ]) {
    assert.equal(gate(`${a}\n${b}`).code, GATE_EXIT.noVerdict, `${a} | ${b}`);
    assert.equal(reviewVerdict(`${b}\n${a}`), null, `${b} | ${a}`);
  }
});

test("idea-2827 digest and attested record: the key=value line is kept byte-for-byte, stamped, and re-parses", () => {
  const workerText = "VERDICT PASS crit=0 major=0 minor=1 9c961780\n\n- Minor: meta overflows.";
  const r = digestVerdictText({ workerText, digestText: "PASS: one minor", reviewer: true, profile: "Review - Haiku" });
  assert.equal(r.noVerdict, false);
  assert.equal(r.verdictLine, "VERDICT PASS crit=0 major=0 minor=1 9c961780");
  assert.equal(r.text, "VERDICT PASS crit=0 major=0 minor=1 9c961780 reviewer=Review - Haiku — one minor");
  assert.deepEqual(parseVerdictLine(r.text), { verdict: "PASS", high: 0, medium: 1, low: 0, severity: null, hash: "9c961780" });
  const tipless = digestVerdictText({ workerText: "VERDICT PASS crit=0 major=0 minor=1\nNotes", digestText: "PASS: fine", reviewer: true });
  assert.equal(tipless.noVerdict, true);
  const rev = { id: "rn-h", labels: { profile: "Review - Haiku" } };
  const att = attestedVerdict({ worker: rev, workerText });
  assert.equal(att.line, "VERDICT PASS crit=0 major=0 minor=1 9c961780");
  assert.deepEqual(att.findings, [{ severity: "M", category: "other" }], "minor counts as one medium finding");
  const entry = { type: "done", ts: "2026-12-19T00:00:00Z", verdict: att };
  assert.equal(latestRecordedVerdict([entry], "9c961780f00dfeedbeefcafe0123456789abcdef")?.verdict, "PASS");
  assert.equal(reviewVerdict(workerText)?.line, "VERDICT PASS crit=0 major=0 minor=1 9c961780");
});

// idea-2827 fix round (rn-41e0d915d4a8 M2): no verdict regex backtracks polynomially. Each whitespace run is consumed once
// (`[ \t]*(?:**[ \t]*)?`, never `[ \t]*(?:**)?[ \t]*`), so a ~50k-char near-miss line parses in well under 100 ms on every
// path that runs a verdict regex: the line parser, the FAIL-attempt and contradictory-PASS scans, the complete-line check, the
// tipless NO-VERDICT reason, the shared multiline VERDICT_LINE_RE, and the digest stamp.
test("idea-2827: ~50k-char adversarial lines parse in well under 100 ms on every verdict regex", () => {
  const N = 50_000;
  const W = " \t".repeat(N / 4) + " ".repeat(N / 2);
  const tip = "9c961780f00dfeedbeefcafe0123456789abcdef";
  const rev = { id: "rn-r", title: "Review - Haiku", labels: { profile: "Review - Haiku" } };
  const lines = [
    W + "x", "**" + W + "x", "__" + W + "**" + W + "x", "VERDICT" + W + "x", "VERDICT:" + W + "x", "VERDICT:" + W + "**" + W + "x",
    "verdict" + W + "**" + W + "x", "**" + W + "VERDICT" + W + ":" + W + "**" + W + "x",
    "VERDICT FAIL" + W + "x", "VERDICT FAIL" + W + "**" + W + "." + W + "x", "VERDICT FAIL" + W + "-" + W + "**x",
    "VERDICT FAIL ," + W + "x", "VERDICT FAIL**" + W + "x", "VERDICT FAIL " + "a".repeat(N) + W + "x", "VERDICT FAIL " + "a".repeat(N) + "!",
    "VERDICT FAIL " + "zz".repeat(N / 2) + W + "!", "VERDICT FAIL " + "crit".repeat(N / 4) + W + "x",
    "PASS crit=0 major=0 minor=0" + W + "x", "PASS crit=0 major=0 minor=0" + W + "**" + W + "x",
    "PASS crit=0" + W + "," + W + "major=0" + W + "minor=0" + W + "x", "PASS," + W + "crit=0" + W + "x",
    "PASS crit=0 major=0 minor=" + "1".repeat(N) + "x", "PASS crit=0 major=0 minor=0 " + "a.".repeat(N / 2),
    "PASS crit=0 major=0 minor=0 " + "a/".repeat(N / 2) + "x", "PASS crit=0 major=0 minor=0 abc1234" + W + "x",
    "PASS crit=0 major=0 minor=0 low=0" + W + "abc1234" + W + "**" + W + "x",
    "PASS 0/0/0" + W + "x", "PASS 0/0/0" + W + "**" + W + "x", "VERDICT: PASS 0/0/0 abc1234" + W + "**" + W + "x",
    "PASS 0/0/0 " + "a/".repeat(N / 2) + "x", "PASS 0/0/0/" + "0".repeat(N) + "x", "FAIL " + "1/".repeat(N / 2) + "x",
    // rn-f1a71bf4c7cd M1: single and doubled emphasis markers on the FAIL-attempt paths.
    "_" + W + "x", "*" + W + "VERDICT:" + W + "_" + W + "x", "VERDICT FAIL_" + W + "x", "VERDICT FAIL*" + W + "_" + W + "x",
    "__VERDICT FAIL__" + W + "_" + W + "." + W + "x", "VERDICT FAIL" + W + "." + W + "__" + W + "x", "*".repeat(N) + "x", "_".repeat(N) + "x", "FAIL" + "_".repeat(N) + "x",
  ];
  const slow = [];
  const time = (label, fn) => {
    const t0 = performance.now();
    fn();
    const ms = performance.now() - t0;
    if (ms >= 100) slow.push(`${label}: ${ms.toFixed(0)} ms`);
  };
  for (const [i, line] of lines.entries()) {
    assert.ok(line.length >= 40_000, `line ${i} is long`);
    time(`parseVerdictLine #${i}`, () => parseVerdictLine(line));
    time(`reviewVerdict #${i}`, () => reviewVerdict(`PASS 0/0/0 9c961780\n${line}`));
    time(`evaluateVerdictGate #${i}`, () => evaluateVerdictGate({ agent: rev, lastMessage: line, tip }));
    time(`VERDICT_LINE_RE #${i}`, () => VERDICT_LINE_RE.test(`notes\n${line}\n${line}`));
    time(`digestVerdictText #${i}`, () => digestVerdictText({ workerText: line, digestText: line, reviewer: true, profile: "Review - Haiku" }));
  }
  assert.deepEqual(slow, []);
});

test("idea-3584: non-reviewer digests ignore only bare unadorned typed FAIL H/M/L <sha-or-range> body audit rows; wrapped/prefixed/suffixed/final FAILs still win", () => {
  const passWithAuditRow = [
    "PASS: committed fix abc1234",
    "Audit rows:",
    "FAIL 1/0/0 deadbeef",
    "FAIL 0/1/0/2 cafebabe",
    "FAIL 1/0/0 deadbeef..cafebabe",
    "All tests green.",
  ].join("\n");
  const bodyProseFail = "PASS: tried fix\nFAIL: 2 tests red\nDone.";
  const bodyTiplessThenFail = "PASS: tried fix\nFAIL 1/0/0\nFAIL: 2 tests red\nDone.";
  const bodyTiplessThenProse = "PASS: tried fix\nFAIL 1/0/0\nother failure prose\nDone.";
  const bodyAuditThenFail = "PASS: tried fix\nFAIL 1/0/0 deadbeef\nFAIL: 2 tests red\nDone.";
  const bodyKvFail = "PASS: tried fix\nFAIL crit=1 major=0 minor=0 (fixture)\nDone.";
  const bodyBoldWrapped = "PASS: tried fix\n**FAIL 1/0/0 deadbeef**\nAll tests green.";
  const bodyUnderscoreWrapped = "PASS: tried fix\n__FAIL 1/0/0 deadbeef__\nAll tests green.";
  const bodyVerdictPrefix = "PASS: tried fix\nVERDICT: FAIL 1/0/0 deadbeef\nAll tests green.";
  const bodyBoldVerdictPrefix = "PASS: tried fix\n**VERDICT:** FAIL 1/0/0 deadbeef\nAll tests green.";
  const bodySuffixedOutcome = "PASS: tried fix\nFAIL 1/0/0 deadbeef — 2 tests still red\nAll tests green.";
  const bodySuffixedParen = "PASS: tried fix\nFAIL 1/0/0 deadbeef (historical)\nAll tests green.";
  const bodyZeroCountsSingle = "FAIL 0/0/0 deadbeef";
  const bodyZeroCountsHead = "FAIL 0/0/0 deadbeef\nDetails\nDone.";
  const bodyZeroCountsTail = "PASS: tried fix\nNotes\nFAIL 0/0/0 deadbeef";
  // idea-3643: CRLF line endings and trailing spaces/tabs change nothing: audit rows stay ignored, real FAILs still win.
  const passWithAuditRowCrlf = passWithAuditRow.replaceAll("\n", "\r\n");
  const passWithAuditRowTrailing = passWithAuditRow.split("\n").map((l, i) => l + (i % 2 ? " \t " : "  ")).join("\n");
  const crlfFails = [bodyProseFail, bodyTiplessThenFail, bodyAuditThenFail, bodyBoldWrapped, bodySuffixedOutcome, bodyZeroCountsTail].map((t) => t.replaceAll("\n", "\r\n"));
  const trailingFails = [bodyProseFail, bodyTiplessThenFail, bodyAuditThenFail, bodyBoldWrapped, bodySuffixedOutcome, bodyZeroCountsTail].map((t) => t.split("\n").map((l) => l + " \t").join("\n"));
  const mustFail = [
    ...crlfFails,
    ...trailingFails,
    bodyProseFail,
    bodyTiplessThenFail,
    bodyTiplessThenProse,
    bodyAuditThenFail,
    bodyKvFail,
    bodyBoldWrapped,
    bodyUnderscoreWrapped,
    bodyVerdictPrefix,
    bodyBoldVerdictPrefix,
    bodySuffixedOutcome,
    bodySuffixedParen,
    bodyZeroCountsSingle,
    bodyZeroCountsHead,
    bodyZeroCountsTail,
  ];

  // digestVerdictText
  const dPass = digestVerdictText({ workerText: passWithAuditRow, digestText: "PASS: committed fix", reviewer: false });
  assert.equal(dPass.text, "PASS: committed fix");
  assert.equal(dPass.mismatch, false);
  for (const text of [passWithAuditRowCrlf, passWithAuditRowTrailing]) {
    const d = digestVerdictText({ workerText: text, digestText: "PASS: committed fix", reviewer: false });
    assert.equal(d.text, "PASS: committed fix", JSON.stringify(text));
    assert.equal(d.mismatch, false, JSON.stringify(text));
  }
  for (const workerText of mustFail) {
    const d = digestVerdictText({ workerText, digestText: "PASS: ok", reviewer: false });
    assert.equal(reportsFailure(d.text), true, workerText);
    assert.equal(d.mismatch, true, workerText);
  }
  // Real FAIL at head or tail still overrides a PASS digest.
  const headFail = digestVerdictText({ workerText: "FAIL crit=1 major=0 minor=0\nDetails\nDone.", digestText: "PASS: ok", reviewer: false });
  assert.equal(reportsFailure(headFail.text), true);
  assert.equal(headFail.mismatch, true);
  const tailFail = digestVerdictText({ workerText: "PASS: tried fix\nNotes\nFAIL 1/0/0 deadbeef", digestText: "PASS: ok", reviewer: false });
  assert.equal(reportsFailure(tailFail.text), true);
  assert.equal(tailFail.mismatch, true);
  // Reviewers still catch a FAIL in the body (idea-2727 invariant).
  const revFail = digestVerdictText({ workerText: "PASS 0/0/0 abc1234\nFAIL 1/0/0 abc1234\nPASS 0/0/0 abc1234", digestText: "PASS: ok", reviewer: true });
  assert.equal(revFail.verdictLine, "FAIL 1/0/0 abc1234");

  if (unverifiedDigestText && formatInlineDigest) {
    // unverifiedDigestText
    assert.equal(unverifiedDigestText("orphaned", passWithAuditRow, NON_REVIEWERS.worker), "UNVERIFIED (digest orphaned): PASS: committed fix abc1234");
    for (const text of [passWithAuditRowCrlf, passWithAuditRowTrailing]) {
      assert.equal(unverifiedDigestText("orphaned", text, NON_REVIEWERS.worker), "UNVERIFIED (digest orphaned): PASS: committed fix abc1234", JSON.stringify(text));
    }
    for (const workerText of mustFail) {
      assert.equal(reportsFailure(unverifiedDigestText("orphaned", workerText, NON_REVIEWERS.worker)), true, workerText);
    }
    assert.equal(unverifiedDigestText("orphaned", "FAIL 1/0/0 deadbeef\nDetails\nDone.", NON_REVIEWERS.worker), "UNVERIFIED (digest orphaned): FAIL 1/0/0 deadbeef");
    // formatInlineDigest
    assert.equal(formatInlineDigest(passWithAuditRow, NON_REVIEWERS.worker), "PASS: committed fix abc1234");
    for (const text of [passWithAuditRowCrlf, passWithAuditRowTrailing]) {
      assert.equal(formatInlineDigest(text, NON_REVIEWERS.worker), "PASS: committed fix abc1234", JSON.stringify(text));
    }
    for (const workerText of mustFail) {
      assert.equal(reportsFailure(formatInlineDigest(workerText, NON_REVIEWERS.worker)), true, workerText);
    }
  }
});

test("idea-3614 B4: formatVerdictRefusal names the two-id pair command when pair coverage is incomplete", async () => {
  const { incompletePairCoverage, evaluateMergeVerdicts, formatVerdictRefusal } = await import("../server/verdict.mjs");
  const base = "1".repeat(40);
  const tip = "2".repeat(40);
  const onePairPass = [
    {
      verdict: "PASS",
      line: `PASS 0/0/0 ${base}..${tip}`,
      ts: "2026-12-24T12:00:00.000Z",
      reviewer: "rn-c",
      mode: "pair",
      reviewerFamily: "claude",
      writers: ["claude", "gemini"],
      reviewBase: base,
      reviewTip: tip,
    },
  ];
  const pair = incompletePairCoverage(onePairPass, tip);
  assert.deepEqual(pair, {
    writers: ["claude", "gemini"],
    covered: ["claude"],
    missing: ["gemini"],
    base,
    tip,
  });

  const merges = [{ sha: "3".repeat(40), subject: "Merge unit-pair (@bug)", tip }];
  const recorded = () => null;
  recorded.incompletePair = (t) => (t === tip ? pair : null);
  const res = evaluateMergeVerdicts({ merges, recorded });
  assert.equal(res.ok, false);
  assert.equal(res.refused[0].reason, "no-verdict");
  assert.deepEqual(res.refused[0].pair, pair);
  const msg = formatVerdictRefusal(res, { action: "merge", squads: ["vibesquad"] });
  assert.match(msg, /incomplete pair review coverage \(covered: claude; missing: gemini; required: claude\+gemini\)/);
  assert.match(msg, /vs verdict <id1> <id2> --branch <unit> --cwd <worktree>/);

  // Regular missing verdict keeps the single-reviewer hint.
  const plain = evaluateMergeVerdicts({ merges, recorded: () => null });
  const plainMsg = formatVerdictRefusal(plain, { action: "merge", squads: ["vibesquad"] });
  assert.match(plainMsg, /vs verdict <reviewer> --branch <unit> exits 0/);
  assert.doesNotMatch(plainMsg, /<id1> <id2>/);

  // Complete pair returns null from incompletePairCoverage.
  const fullPair = [
    ...onePairPass,
    {
      ...onePairPass[0],
      ts: "2026-12-24T12:01:00.000Z",
      reviewer: "rn-g",
      reviewerFamily: "gemini",
    },
  ];
  assert.equal(incompletePairCoverage(fullPair, tip), null);
});

test("rn-3e2c7f16c1ab H1: a narrowed Tier A delta stamp never yields a merge-gating tip PASS (digest, runner record, vs verdict)", () => {
  const tip = "ed4da6e6".padEnd(40, "0");
  const base = "1a2b3c4d".padEnd(40, "0");
  const stamp = { role: "worker", profile: "Review", stakes: "tierA-security", "vs.review-base": base, "vs.review-tip": tip, "vs.review-branch": "unit" };
  const full = { id: "rn-full", provider: "gemini", title: "Review · unit", labels: stamp };
  // The range label is not meta-protected: the hook-only delta stamp must hold on its own.
  const delta = { ...full, id: "rn-delta", labels: { ...stamp, "vs.review-evidence": "delta" } };
  const pass = `PASS 0/0/0 ${tip.slice(0, 8)}`;
  assert.equal(evaluateVerdictGate({ agent: full, lastMessage: pass, tip }).code, GATE_EXIT.pass);
  const gate = evaluateVerdictGate({ agent: delta, lastMessage: pass, tip });
  assert.equal(gate.code, GATE_EXIT.staleHash);
  assert.match(gate.reason, /delta review/);
  assert.ok(attestedVerdict({ worker: full, workerText: pass }));
  assert.equal(attestedVerdict({ worker: delta, workerText: pass }), null);
  assert.equal(runnerRecordVerdict({ agent: full, lastMessage: pass, tip })?.verdict, "PASS");
  assert.equal(runnerRecordVerdict({ agent: delta, lastMessage: pass, tip }), null);
  // A delta FAIL still blocks (fail closed).
  assert.equal(runnerRecordVerdict({ agent: delta, lastMessage: `FAIL 1/0/0 ${tip.slice(0, 8)}`, tip })?.verdict, "FAIL");
  assert.equal(attestedVerdict({ worker: delta, workerText: `FAIL 1/0/0 ${tip.slice(0, 8)}` })?.line, `FAIL 1/0/0 ${tip.slice(0, 8)}`);
});

test("idea-2668 / idea-2963: watch itemVerdict agrees with vs verdict on bold/underscore stamped digests and final-turn verdicts", () => {
  const tip44 = "44bb2dc100000000000000000000000000000000";
  const tipBe = "beaeaeef00000000000000000000000000000000";
  const rev = { id: "rn-rev", labels: { role: "worker", profile: "Review" } };
  const item = (report, extra = {}) => ({ kind: "agent", ref: "rn-rev", state: "done", labels: rev.labels, report, ...extra });

  // idea-2963: opening line + final VERDICT: PASS 0/0/1/2 beaeaeef
  const turn2963 = "I'll review the diff now.\n\nVERDICT: PASS 0/0/1/2 beaeaeef\n\nLooks good.";
  assert.equal(evaluateVerdictGate({ agent: rev, lastMessage: turn2963, tip: tipBe }).ok, true);
  assert.equal(itemVerdict(item(turn2963, { final: turn2963 })), "PASS 0/1/2 beaeaeef");

  // idea-2668: Working tree clean first, typed PASS at end
  const turn2668 = "Working tree clean.\n\nPASS 0/2/0 44bb2dc1";
  assert.equal(evaluateVerdictGate({ agent: rev, lastMessage: turn2668, tip: tip44 }).ok, true);
  assert.equal(itemVerdict(item(turn2668, { final: turn2668 })), "PASS 0/2/0 44bb2dc1");

  // stampReviewer places reviewer=<profile> inside closing ** / __; itemVerdict must preserve the closing marker.
  const boldPass = digestVerdictText({ workerText: "**PASS 0/2/0 44bb2dc1**", digestText: "ok", reviewer: true, profile: "Review · gemini-4-pro" }).text;
  assert.equal(itemVerdict(item(boldPass)), "PASS 0/2/0 44bb2dc1");
  const boldFail = digestVerdictText({ workerText: "**FAIL 1/0/0 44bb2dc1**", digestText: "rework", reviewer: true, profile: "Review - Gemini" }).text;
  assert.equal(itemVerdict(item(boldFail)), "FAIL 1/0/0 44bb2dc1");
  const boldPrefix = digestVerdictText({ workerText: "VERDICT: **PASS 0/2/0 44bb2dc1**", digestText: "ok", reviewer: true, profile: "Review - Sonnet" }).text;
  assert.equal(itemVerdict(item(boldPrefix)), "PASS 0/2/0 44bb2dc1");
  const boldLabel = digestVerdictText({ workerText: "**Verdict: PASS 0/2/0 44bb2dc1**", digestText: "ok", reviewer: true, profile: "Review" }).text;
  assert.equal(itemVerdict(item(boldLabel)), "PASS 0/2/0 44bb2dc1");
  const boldWrap = digestVerdictText({ workerText: "**VERDICT:** PASS 0/2/0 44bb2dc1", digestText: "ok", reviewer: true, profile: "Review" }).text;
  assert.equal(itemVerdict(item(boldWrap)), "PASS 0/2/0 44bb2dc1");
  const underPass = digestVerdictText({ workerText: "__PASS 0/2/0 44bb2dc1__", digestText: "ok", reviewer: true, profile: "Review_bot" }).text;
  assert.equal(itemVerdict(item(underPass)), "PASS 0/2/0 44bb2dc1");
  // Multi-line report: a trailing FAIL line must still win over a bold stamped PASS line.
  assert.equal(itemVerdict(item(`${boldPass}\nFAIL 1/0/0 44bb2dc1`)), "FAIL 1/0/0 44bb2dc1");
  // Fail closed: never invent a closing ** from summary text or accept non-summary text after the closing **.
  assert.equal(itemVerdict(item("PASS 0/2/0 44bb2dc1 reviewer=Review — **bold**")), "PASS 0/2/0 44bb2dc1");
  assert.equal(itemVerdict(item("**PASS 0/2/0 44bb2dc1 reviewer=Review** extra")), null);
  assert.equal(itemVerdict(item("PASS 0/2/0 44bb2dc1 — ok")), null);
});

test("idea-1587: digestLogRecord includes safe structured cause when worker report is unreadable", async () => {
  const caller = { id: "rn-d", digest: true, digestFor: "rn-w" };
  const failing = (err) => ({ fetchAgent: async () => { throw err; }, fetchAgentTimeline: async () => ({ entries: [] }) });
  const http404 = Object.assign(new Error("404 secret-ish detail"), { status: 404 });
  assert.equal(await verbatimDigestText(caller, "done", "PASS: x", failing(http404)), "UNVERIFIED (worker report unreadable - runner HTTP 404): PASS: x");
  const http0 = Object.assign(new Error("runner is not running"), { status: 0 });
  assert.equal(await verbatimDigestText(caller, "done", "PASS: x", failing(http0)), "UNVERIFIED (worker report unreadable - runner not running): PASS: x");
  const econn = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:9999"), { code: "ECONNREFUSED" });
  assert.equal(await verbatimDigestText(caller, "done", "PASS: x", failing(econn)), "UNVERIFIED (worker report unreadable - ECONNREFUSED): PASS: x");
  const down = Object.assign(new Error("down"), { name: "RunnerDownError" });
  assert.equal(await verbatimDigestText(caller, "done", "PASS: x", failing(down)), "UNVERIFIED (worker report unreadable - runner down): PASS: x");
  // Generic Error stays free of arbitrary message text (never leaks secrets), and stripUnverifiedPrefix strips the caused prefix cleanly.
  const secretErr = new Error("Bearer sk-should-never-leak");
  assert.equal(await verbatimDigestText(caller, "done", "PASS: x", failing(secretErr)), "UNVERIFIED (worker report unreadable): PASS: x");
  const unvFail = await verbatimDigestText(caller, "done", "FAIL 1/0/0 44bb2dc1", failing(http404));
  assert.equal(itemVerdict({ kind: "agent", ref: "rn-w", state: "done", labels: { role: "worker", profile: "Review" }, report: unvFail }), "FAIL 1/0/0 44bb2dc1");
});

test("idea-2719 / idea-3175: vs.review-evidence=non-code refuses code PASS (digest, runner record, vs verdict) while allowing plan PASS", () => {
  const tip = "ed4da6e6".padEnd(40, "0");
  const planSha = "a".repeat(64);
  const baseLabels = { role: "worker", profile: "Review", stakes: "normal", "vs.review-evidence": "non-code" };
  const nonCode = { id: "rn-noncode", provider: "gemini", title: "Review · plan", labels: baseLabels };
  const codePass = `PASS 0/0/0 ${tip.slice(0, 8)}`;
  const gate = evaluateVerdictGate({ agent: nonCode, lastMessage: codePass, tip });
  assert.equal(gate.code, GATE_EXIT.staleHash);
  assert.match(gate.reason, /non-code review/);
  assert.equal(attestedVerdict({ worker: nonCode, workerText: codePass }), null);
  assert.equal(runnerRecordVerdict({ agent: nonCode, lastMessage: codePass, tip }), null);
  // A code FAIL still blocks (fail closed).
  assert.equal(runnerRecordVerdict({ agent: nonCode, lastMessage: `FAIL 1/0/0 ${tip.slice(0, 8)}`, tip })?.verdict, "FAIL");
  assert.equal(attestedVerdict({ worker: nonCode, workerText: `FAIL 1/0/0 ${tip.slice(0, 8)}` })?.line, `FAIL 1/0/0 ${tip.slice(0, 8)}`);
  // Plan PASS still works on a non-code review.
  const planPass = `PASS 0/0/0 plan:${planSha}`;
  assert.equal(evaluateVerdictGate({ agent: nonCode, lastMessage: planPass, planSha }).code, GATE_EXIT.pass);
  assert.ok(attestedVerdict({ worker: nonCode, workerText: planPass }));
});

test("idea-3834: matchesStamp accepts SHA prefixes in both directions for vs.review-base and vs.review-tip, and fails closed on mismatch or malformed/short stamps", () => {
  const fullBase = "b6dd1a2be0123456789abcdef0123456789abcde";
  const shortBase = fullBase.slice(0, 9);
  const fullTip = "ecba3231f00dfeedbeefcafe0123456789abcdef";
  const shortTip = fullTip.slice(0, 9);
  const mkAgent = (extra) => ({ id: "rn-rev-3834", labels: { role: "worker", profile: "Review", ...extra } });

  // Short vs.review-base (9 chars) + full 40-char review.base -> PASS
  const shortStamp = mkAgent({ "vs.review-base": shortBase, "vs.review-tip": shortTip });
  const fullRangeMsg = `PASS 0/0/0 ${fullBase}..${fullTip}`;
  assert.equal(evaluateVerdictGate({ agent: shortStamp, lastMessage: fullRangeMsg, tip: fullTip }).code, GATE_EXIT.pass);
  assert.ok(attestedVerdict({ worker: shortStamp, workerText: fullRangeMsg }));
  assert.equal(runnerRecordVerdict({ agent: shortStamp, lastMessage: fullRangeMsg, tip: fullTip })?.verdict, "PASS");

  // Full 40-char vs.review-base + short 9-char review.base -> PASS
  const fullStamp = mkAgent({ "vs.review-base": fullBase, "vs.review-tip": fullTip });
  const shortRangeMsg = `PASS 0/0/0 ${shortBase}..${shortTip}`;
  assert.equal(evaluateVerdictGate({ agent: fullStamp, lastMessage: shortRangeMsg, tip: fullTip }).code, GATE_EXIT.pass);
  assert.ok(attestedVerdict({ worker: fullStamp, workerText: shortRangeMsg }));

  // Uppercase / whitespace-padded valid hex stamp normalizes cleanly -> PASS
  const upperStamp = mkAgent({ "vs.review-base": ` ${shortBase.toUpperCase()} `, "vs.review-tip": ` ${shortTip.toUpperCase()} ` });
  assert.equal(evaluateVerdictGate({ agent: upperStamp, lastMessage: fullRangeMsg, tip: fullTip }).code, GATE_EXIT.pass);

  // Mismatched base -> still fails closed
  const wrongBaseStamp = mkAgent({ "vs.review-base": "deadbeef0", "vs.review-tip": fullTip });
  const mismatch = evaluateVerdictGate({ agent: wrongBaseStamp, lastMessage: fullRangeMsg, tip: fullTip });
  assert.equal(mismatch.code, GATE_EXIT.staleHash);
  assert.match(mismatch.reason, /assigned review range/);
  assert.equal(attestedVerdict({ worker: wrongBaseStamp, workerText: fullRangeMsg }), null);

  // Mismatched tip -> fails closed
  const wrongTipStamp = mkAgent({ "vs.review-base": shortBase, "vs.review-tip": "123456789" });
  assert.equal(evaluateVerdictGate({ agent: wrongTipStamp, lastMessage: fullRangeMsg, tip: fullTip }).code, GATE_EXIT.staleHash);
  assert.equal(attestedVerdict({ worker: wrongTipStamp, workerText: fullRangeMsg }), null);

  // Too-short (<7 hex chars), whitespace-only, or non-hex vs.review-base -> fails closed (both ranged and bare-tip verdicts)
  for (const badBase of ["b", "b6dd1a", "not-a-sha", "zzzzzzzzz", "   "]) {
    const badAgent = mkAgent({ "vs.review-base": badBase, "vs.review-tip": fullTip });
    assert.equal(evaluateVerdictGate({ agent: badAgent, lastMessage: fullRangeMsg, tip: fullTip }).code, GATE_EXIT.staleHash, `ranged badBase=${JSON.stringify(badBase)}`);
    assert.equal(evaluateVerdictGate({ agent: badAgent, lastMessage: `PASS 0/0/0 ${shortTip}`, tip: fullTip }).code, GATE_EXIT.staleHash, `bare badBase=${JSON.stringify(badBase)}`);
    assert.equal(attestedVerdict({ worker: badAgent, workerText: fullRangeMsg }), null, `attested badBase=${JSON.stringify(badBase)}`);
  }

  // Too-short or non-hex vs.review-tip -> fails closed
  for (const badTip of ["e", "ecba32", "not-a-sha", "   "]) {
    const badAgent = mkAgent({ "vs.review-base": shortBase, "vs.review-tip": badTip });
    assert.equal(evaluateVerdictGate({ agent: badAgent, lastMessage: fullRangeMsg, tip: fullTip }).code, GATE_EXIT.staleHash, `badTip=${JSON.stringify(badTip)}`);
    assert.equal(attestedVerdict({ worker: badAgent, workerText: fullRangeMsg }), null, `attested badTip=${JSON.stringify(badTip)}`);
  }
});
