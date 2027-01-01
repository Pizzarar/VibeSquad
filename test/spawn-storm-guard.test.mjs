// idea-820/826/821 (dups 660/825/846/727/787): the spawn-storm guard.
// - providerFaultOf sorts runner events into provider faults (balance / binary-missing / upstream) vs task faults.
// - an "Insufficient Balance" error event caps the provider for 60 min and never shortens a longer cap.
// - a lane whose last 3 worker spawns failed at start is held; a completed first turn clears it.
// - spawn_worker into a held lane is refused, with exactly one needs-you line per hold.
// - a spawn ENOENT whose cwd is gone reads "working directory not found", not "binary not found".
import "./helpers/clean-env.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  BALANCE_CAP_TTL_MS, BALANCE_CONFIRM_WINDOW_MS, BALANCE_ERROR_RE, BALANCE_FIRST_TTL_MS, BINARY_CAP_TTL_MS, PROVIDER_ERROR_MAX_CHARS, SPAWN_FAIL_WINDOW_MS, UPSTREAM_CAP_TTL_MS,
  RunnerBackend, capProviderOnUpstreamExit, noteBalanceStrike, providerFaultOf, reduceTurn, spawnOutcomeOf,
} from "../server/backend/runner-backend.mjs";
import { openDecisions, mayCloseItem } from "../server/decisions.mjs";
import { appendVsLogEntry } from "../server/brainstorm.mjs";
import { PAYMENT_REQUIRED, isBillingError } from "../runner/provider-limit.mjs";
import { normalizeProviderFamily, readCappedProviders, setProviderCapped } from "../server/provider-failover.mjs";
import {
  FAIL_STREAK_COOLDOWN_MAX_MS, FAIL_STREAK_COOLDOWN_MS, FAIL_STREAK_MAX, HOLD_CLOSE_LEASE_MS, HOLD_CLOSE_MAX_ATTEMPTS,
  claimHoldNotice, claimPendingHoldCloses, holdText, laneSpawnHold, markHoldNoticeClosed, noteLaneSpawnOutcome, recordHoldNotice, releaseHoldNotice, releaseHoldNoticeClose, spawnStreakPath, stepLaneStreak,
} from "../server/spawn-streak.mjs";
import { spawnErrorMessage } from "../runner/spawn.mjs";
import { callTool, createContext } from "../server/mcp/tools.mjs";
import { verifiedIdentity } from "./helpers/agent-token.mjs";
import { USER_PROFILES } from "./helpers/route-golden.mjs";

process.env.VIBESQUAD_IGNORE_HOME_TEAMS = "1";
const dirs = [];
test.after(() => { for (const d of dirs) { try { rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch {} } });
const tmp = () => { const d = mkdtempSync(path.join(os.tmpdir(), "vs-storm-")); dirs.push(d); return d; };
const MIN = 60_000;
const BALANCE = "Internal error: Insufficient Balance";

// ---- providerFaultOf ----

test("providerFaultOf: balance on error and exit events is a 60-min balance fault", () => {
  for (const e of [
    { type: "error", message: BALANCE },
    { type: "exit", code: 1, error: `opencode exited (code 1) after: ${BALANCE}` },
    { type: "error", message: "Your credit balance is too low to access the API" },
    { type: "error", message: "429 insufficient_quota: You exceeded your current quota" },
  ]) {
    const f = providerFaultOf(e);
    assert.equal(f?.kind, "balance", JSON.stringify(e));
    assert.equal(f.ttlMs, BALANCE_CAP_TTL_MS);
  }
  assert.equal(BALANCE_CAP_TTL_MS, 60 * MIN);
});

test("providerFaultOf: a missing binary is a 10-min fault only while the agent's cwd exists", () => {
  const cwd = tmp();
  const e = { type: "exit", code: null, error: "claude binary not found at /home/u/.local/bin/claude" };
  assert.deepEqual(providerFaultOf(e, { cwd }), { kind: "binary-missing", ttlMs: BINARY_CAP_TTL_MS, msg: e.error });
  assert.equal(providerFaultOf({ type: "exit", error: 'executable "agy" not found on PATH' }, { cwd })?.kind, "binary-missing");
  // The cited runs: the binary was there, the swept worktree was not. Not a provider fault, so no cap.
  assert.equal(providerFaultOf(e, { cwd: path.join(cwd, "swept-worktree") }), null);
  assert.equal(providerFaultOf(e, { cwd: "/x", exists: () => { throw new Error("EACCES"); } }), null);
});

test("providerFaultOf: upstream exits keep idea-442; task errors, cancels and other events are not provider faults", () => {
  assert.equal(providerFaultOf({ type: "exit", code: 1, error: "Internal service failure", upstream: true })?.kind, "upstream");
  assert.equal(providerFaultOf({ type: "exit", code: 1, error: "Internal service failure", upstream: true }).ttlMs, UPSTREAM_CAP_TTL_MS);
  assert.equal(providerFaultOf({ type: "error", message: "x", upstream: true }), null); // upstream only via an exit
  for (const e of [
    { type: "exit", code: 1, error: "tool call failed: bad schema" },
    { type: "exit", code: 0 },
    { type: "error", message: "permission denied for Bash" },
    { type: "status", status: "idle", message: BALANCE },
    { type: "output", text: BALANCE },
    null,
  ]) assert.equal(providerFaultOf(e), null, JSON.stringify(e));
});

// ---- the provider breaker on a balance error event ----

test("an Insufficient Balance ERROR event (agent stays parked) caps 10 min alone; a second agent's confirms it to 60 min", () => {
  const calls = [], logs = [], now = Date.now(), strikes = new Map();
  const hit = (agentId, at = now) => capProviderOnUpstreamExit("opencode", { type: "error", message: BALANCE, ts: at }, { agentId, strikes, cap: (...a) => calls.push(a), readCaps: () => ({}), log: (m) => logs.push(m), now });
  const r = hit("rn-a");
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], "opencode");
  assert.equal(calls[0][2].ttlMs, BALANCE_FIRST_TTL_MS);
  assert.equal(calls[0][2].keepLonger, true); // the locked never-shorten guard (review M1)
  assert.match(calls[0][2].reason, /^insufficient balance \(unconfirmed\): /);
  assert.match(logs[0], /opencode capped for 10 min: insufficient balance \(unconfirmed\)/);
  assert.deepEqual([r.kind, r.confirmed], ["balance", false]);
  // The same agent repeating itself never confirms (review H1: one agent's false match must not cost the provider an hour).
  hit("rn-a", now + 1);
  assert.equal(calls[1][2].ttlMs, BALANCE_FIRST_TTL_MS);
  // A different agent within the window confirms: 60 min.
  assert.equal(hit("rn-b").confirmed, true);
  assert.equal(calls[2][2].ttlMs, BALANCE_CAP_TTL_MS);
  assert.match(calls[2][2].reason, /^insufficient balance: /);
  assert.match(logs[2], /opencode capped for 60 min: insufficient balance:/);
  assert.equal(BALANCE_FIRST_TTL_MS, 10 * MIN);
});

test("review H1: one false-positive balance match caps only 10 min; old strikes and unknown agents never confirm", () => {
  const fam = normalizeProviderFamily("claude"), now = 1_000_000_000;
  const strikes = new Map();
  assert.equal(noteBalanceStrike(strikes, fam, "rn-a", now), false);
  assert.equal(noteBalanceStrike(strikes, fam, "", now + 1), false); // unknown agent: no confirm
  assert.equal(noteBalanceStrike(strikes, fam, "rn-b", now + BALANCE_CONFIRM_WINDOW_MS + 1), false); // rn-a aged out
  assert.equal(noteBalanceStrike(strikes, normalizeProviderFamily("opencode"), "rn-c", now + BALANCE_CONFIRM_WINDOW_MS + 2), false); // other family
  assert.equal(noteBalanceStrike(strikes, fam, "rn-c", now + BALANCE_CONFIRM_WINDOW_MS + 3), true);
  assert.ok(BALANCE_CONFIRM_WINDOW_MS > BALANCE_FIRST_TTL_MS); // the first spawn after the short cap lapses can confirm
});

test("review H1: a Claude failed turn's own text (error_* subtype, long prose, bare 'payment required') is not a provider fault", () => {
  // error_max_turns in a billing codebase: the turn's result text mentions the phrases. Task failure, never a cap.
  for (const subtype of ["error_max_turns", "error_during_execution", "error_max_budget_usd"]) {
    assert.equal(providerFaultOf({ type: "error", message: "Insufficient Balance: handle HTTP 402 Payment Required", subtype }), null, subtype);
  }
  const prose = `I added the 402 handler. ${"The API returns Insufficient Balance when the wallet is empty. ".repeat(8)}`;
  assert.ok(prose.length > PROVIDER_ERROR_MAX_CHARS);
  assert.equal(providerFaultOf({ type: "error", message: prose }), null);
  assert.equal(providerFaultOf({ type: "error", message: "tests for the payment required screen failed" }), null);
  // The real provider lines still count: Claude's own is_error result (subtype success), OpenRouter's 402 status line.
  assert.equal(providerFaultOf({ type: "error", message: "Credit balance is too low", subtype: "success" })?.kind, "balance");
  assert.equal(providerFaultOf({ type: "error", message: "402 Payment Required" })?.kind, "balance");
  assert.equal(providerFaultOf({ type: "error", message: 'API Error: 402 {"error":{"message":"Payment Required"}}' }).classification, "confirmed-quota-exhausted"); // W4: HTTP 402 is sufficient
});

test("review M1: the never-shorten guard holds inside the file lock even when the pre-read is stale or throws", () => {
  const file = path.join(tmp(), "capped.json"), now = Date.now();
  const cap = (p, c, o) => setProviderCapped(p, c, { ...o, cappedProvidersPath: file });
  const live = () => readCappedProviders({ cappedProvidersPath: file, useDiskCaps: true, now }).opencode;
  const e = { type: "exit", upstream: true, error: "Internal service failure", ts: now };
  // A manual `vs cap` lands between the breaker's read ({}: stale) and its write: it must survive.
  setProviderCapped("opencode", true, { cappedProvidersPath: file, reason: "manual vs cap", now });
  assert.equal(capProviderOnUpstreamExit("opencode", e, { cap, readCaps: () => ({}), log() {}, now }), null);
  assert.equal(live().reason, "manual vs cap");
  assert.equal(live().resetsAt, undefined);
  // A longer breaker cap (60 min) with an unreadable pre-read: the 10-min one does not cut it.
  setProviderCapped("opencode", false, { cappedProvidersPath: file, now });
  setProviderCapped("opencode", true, { cappedProvidersPath: file, reason: "insufficient balance: x", ttlMs: BALANCE_CAP_TTL_MS, now });
  assert.equal(capProviderOnUpstreamExit("opencode", e, { cap, readCaps: () => { throw new Error("EIO"); }, log() {}, now }), null);
  assert.equal(live().resetsAt, now + BALANCE_CAP_TTL_MS);
  // A shorter live cap is still extended, and a plain (non-keepLonger) write still overwrites (vs cap semantics unchanged).
  setProviderCapped("opencode", true, { cappedProvidersPath: file, reason: "short", ttlMs: MIN, now });
  assert.equal(capProviderOnUpstreamExit("opencode", e, { cap, readCaps: () => ({}), log() {}, now })?.kind, "upstream");
  assert.equal(live().resetsAt, now + UPSTREAM_CAP_TTL_MS);
  setProviderCapped("opencode", true, { cappedProvidersPath: file, reason: "owner", ttlMs: MIN, now });
  assert.equal(live().reason, "owner");
  assert.ok(JSON.parse(readFileSync(file, "utf8")).capped.opencode);
});

test("the breaker never shortens a longer cap: manual (no resetsAt) and later resetsAt are kept; a shorter one is extended", () => {
  const now = Date.now();
  const run = (have) => {
    const calls = [], strikes = new Map();
    noteBalanceStrike(strikes, normalizeProviderFamily("opencode"), "rn-x", now); // confirmed: the 60-min balance cap
    const r = capProviderOnUpstreamExit("opencode", { type: "error", message: BALANCE, ts: now }, { agentId: "rn-y", strikes, cap: (...a) => calls.push(a), readCaps: () => have, log() {}, now });
    return { r, calls };
  };
  for (const have of [{ opencode: { reason: "manual vs cap" } }, { opencode: { resetsAt: now + 3 * 60 * MIN } }, { opencode: { resetsAt: now + BALANCE_CAP_TTL_MS } }]) {
    const { r, calls } = run(have);
    assert.equal(r, null, JSON.stringify(have));
    assert.equal(calls.length, 0, JSON.stringify(have));
  }
  // A 10-min upstream cap already on: the balance fault extends it to 60 min.
  const { calls } = run({ opencode: { resetsAt: now + UPSTREAM_CAP_TTL_MS } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][2].ttlMs, BALANCE_CAP_TTL_MS);
  // An upstream fault never cuts a live balance cap down to 10 min.
  const calls2 = [];
  assert.equal(capProviderOnUpstreamExit("opencode", { type: "exit", upstream: true, error: "Internal service failure", ts: now }, { cap: (...a) => calls2.push(a), readCaps: () => ({ opencode: { resetsAt: now + 50 * MIN } }), log() {}, now }), null);
  assert.equal(calls2.length, 0);
});

test("a gone-cwd 'binary not found' exit caps nothing (the provider is fine)", () => {
  const cap = () => assert.fail("must not cap");
  const e = { type: "exit", code: null, error: "claude binary not found at /home/u/.local/bin/claude" };
  assert.equal(capProviderOnUpstreamExit("claude", e, { cwd: path.join(tmp(), "gone"), cap, readCaps: () => ({}), log() {} }), null);
});

// ---- the lane streak ----

test("stepLaneStreak: 3 failed first turns trip a hold; a completed first turn clears it", () => {
  const now = 1_000_000_000;
  let rec;
  for (let i = 1; i <= FAIL_STREAK_MAX; i++) {
    const out = stepLaneStreak(rec, { agentId: `rn-f${i}`, outcome: "failed", error: BALANCE, now: now + i });
    rec = out.rec;
    assert.equal(out.tripped, i === FAIL_STREAK_MAX, `after ${i}`);
  }
  assert.equal(FAIL_STREAK_MAX, 3);
  assert.equal(rec.heldUntil, now + 3 + FAIL_STREAK_COOLDOWN_MS);
  assert.equal(rec.trips, 1);
  const cleared = stepLaneStreak(rec, { agentId: "rn-ok", outcome: "completed", now: now + 10 }).rec;
  assert.deepEqual([cleared.fails, cleared.trips, cleared.heldUntil], [[], 0, 0]);
});

test("stepLaneStreak: later turns of a worker that completed are ignored; repeat ids, cancels and stale fails don't count", () => {
  const now = 1_000_000_000;
  let { rec } = stepLaneStreak(undefined, { agentId: "rn-a", outcome: "completed", now });
  for (let i = 0; i < 5; i++) rec = stepLaneStreak(rec, { agentId: "rn-a", outcome: "failed", now: now + i }).rec; // a running worker's later turns
  rec = stepLaneStreak(rec, { agentId: "rn-b", outcome: "failed", now }).rec;
  rec = stepLaneStreak(rec, { agentId: "rn-b", outcome: "failed", now }).rec; // same id twice: one failure
  rec = stepLaneStreak(rec, { agentId: "rn-c", outcome: "cancelled", now }).rec;
  assert.equal(rec.fails.length, 1);
  assert.equal(rec.heldUntil, 0);
  // A failure older than the window drops out: two fresh fails after it do not trip.
  const later = now + 2 * 60 * MIN;
  rec = stepLaneStreak(rec, { agentId: "rn-d", outcome: "failed", now: later }).rec;
  const out = stepLaneStreak(rec, { agentId: "rn-e", outcome: "failed", now: later });
  assert.equal(out.tripped, false);
  assert.equal(out.rec.fails.length, 2);
});

test("stepLaneStreak: a failed probe after the cooldown re-trips with a doubled cooldown, capped at 60 min", () => {
  let now = 1_000_000_000, rec, n = 0;
  const fail = () => { const out = stepLaneStreak(rec, { agentId: `rn-${++n}`, outcome: "failed", now }); rec = out.rec; return out.tripped; };
  fail(); fail(); assert.equal(fail(), true);
  const cooldowns = [rec.heldUntil - now];
  for (let trip = 2; trip <= 5; trip++) {
    now = rec.heldUntil + 1;
    assert.equal(fail(), true, `trip ${trip}`);
    cooldowns.push(rec.heldUntil - now);
  }
  assert.deepEqual(cooldowns, [10, 20, 40, 60, 60].map((m) => m * MIN));
  assert.equal(FAIL_STREAK_COOLDOWN_MAX_MS, 60 * MIN);
  // A failure inside a live hold extends nothing.
  const held = rec.heldUntil;
  assert.equal(fail(), false);
  assert.equal(rec.heldUntil, held);
  // A hold that ended longer than the window ago starts fresh: one failure doesn't re-trip; the third trips a 10-min hold.
  now = held + 2 * 60 * MIN;
  assert.equal(fail(), false);
  assert.equal(fail(), false);
  assert.equal(fail(), true);
  assert.equal(rec.heldUntil - now, FAIL_STREAK_COOLDOWN_MS);
});

test("review L2b: a worker in flight before the hold ended failing late is not the probe; a post-hold spawn's failure is", () => {
  let now = 1_000_000_000, rec;
  for (let i = 1; i <= 3; i++) rec = stepLaneStreak(rec, { agentId: `rn-${i}`, outcome: "failed", bornAt: now - MIN, now }).rec;
  const held = rec.heldUntil;
  now = held + MIN;
  let out = stepLaneStreak(rec, { agentId: "rn-inflight", outcome: "failed", bornAt: held - 5 * MIN, now });
  assert.equal(out.tripped, false);
  assert.deepEqual([out.rec.trips, out.rec.heldUntil], [1, held]); // escalation kept for the real probe
  out = stepLaneStreak(out.rec, { agentId: "rn-probe", outcome: "failed", bornAt: held + 30_000, now: now + 1 });
  assert.equal(out.tripped, true);
  assert.equal(out.rec.trips, 2);
});

test("review L2c: a re-tripped hold with fewer than 3 fails in the window says it was the post-hold probe", () => {
  const until = Date.now() + 20 * MIN;
  assert.match(holdText("feat", { streak: 1, trips: 3, until, ids: ["rn-p"], lastError: "x" }), /^SPAWN HOLD lane feat: the first worker spawn after an earlier hold failed at start again \(hold #3, 1 failed in the last hour\)/);
  assert.match(holdText("feat", { streak: 3, trips: 1, until, ids: ["a", "b", "c"], lastError: "x" }), /^SPAWN HOLD lane feat: last 3 worker spawns failed at start/);
});

test("noteLaneSpawnOutcome + laneSpawnHold: the hold holds after 3 failures and clears on a success (shared file)", async () => {
  const file = path.join(tmp(), "lane-spawn-streaks.json");
  const now = Date.now();
  for (let i = 1; i <= 3; i++) await noteLaneSpawnOutcome({ team: "MX", lane: "Feat", agentId: `rn-${i}`, outcome: "failed", error: `boom ${i}`, now }, { file });
  const hold = laneSpawnHold({ team: "mx", lane: "feat", now }, { file }); // key is case-insensitive
  assert.ok(hold);
  assert.equal(hold.streak, 3);
  assert.deepEqual(hold.ids, ["rn-1", "rn-2", "rn-3"]);
  assert.equal(hold.lastError, "boom 3");
  assert.equal(hold.until, now + FAIL_STREAK_COOLDOWN_MS);
  assert.equal(laneSpawnHold({ team: "mx", lane: "other", now }, { file }), null);
  assert.equal(laneSpawnHold({ team: "mx", lane: "feat", now: hold.until }, { file }), null); // expired
  assert.equal(await claimHoldNotice({ team: "mx", lane: "feat", now }, { file }), true);
  assert.equal(await claimHoldNotice({ team: "mx", lane: "feat", now }, { file }), false);
  await noteLaneSpawnOutcome({ team: "mx", lane: "feat", agentId: "rn-ok", outcome: "completed", now }, { file });
  assert.equal(laneSpawnHold({ team: "mx", lane: "feat", now }, { file }), null);
  // Unknown outcomes and missing lanes are no-ops.
  assert.equal(await noteLaneSpawnOutcome({ team: "mx", lane: "feat", agentId: "rn-x", outcome: "cancelled", now }, { file }), null);
  assert.equal(await noteLaneSpawnOutcome({ team: "mx", lane: "", agentId: "rn-x", outcome: "failed", now }, { file }), null);
  assert.equal(spawnStreakPath({ VIBESQUAD_HOME: "/h" }), path.join("/h", "lane-spawn-streaks.json"));
});

test("spawnOutcomeOf: only a fresh worker's turn_ended in a lane feeds the streak", () => {
  const now = Date.now();
  const worker = (over = {}) => ({ id: "rn-w", createdAt: new Date(now - MIN).toISOString(), labels: { role: "worker", lane: "feat", team: "mx" }, ...over });
  const ended = (kind, message) => ({ kind: "turn_ended", outcome: kind === "failed" ? { kind, error: { message } } : { kind } });
  assert.deepEqual(spawnOutcomeOf(worker(), ended("failed", BALANCE), { at: now }), { team: "mx", lane: "feat", agentId: "rn-w", outcome: "failed", error: BALANCE, billing: true, bornAt: now - MIN });
  assert.equal(spawnOutcomeOf(worker(), ended("failed", "claude binary not found"), { at: now }).billing, false);
  assert.equal(spawnOutcomeOf(worker(), ended("failed", "request timed out after 402 ms"), { at: now }).billing, false);
  assert.equal(spawnOutcomeOf(worker(), ended("failed", "Insufficient credits. Add more at https://openrouter.ai/settings/credits"), { at: now }).billing, true);
  assert.equal(spawnOutcomeOf(worker(), { kind: "turn_ended", outcome: { kind: "failed", error: { message: "API request failed", status: 402 } } }, { at: now }).billing, true);
  assert.equal(spawnOutcomeOf(worker(), { kind: "turn_ended", outcome: { kind: "failed", error: { message: "Insufficient credits", subtype: "error_max_turns" } } }, { at: now }).billing, false);
  assert.equal(spawnOutcomeOf(worker(), { kind: "turn_ended", outcome: { kind: "failed", error: { message: "error_during_execution: Credit balance is too low", subtype: "error_during_execution", detail: "Credit balance is too low" } } }, { at: now }).billing, true);
  assert.equal(spawnOutcomeOf(worker(), { kind: "turn_ended", outcome: { kind: "failed", error: { message: "I checked credit balance is too low", subtype: "error_during_execution", detail: "Tool failed" } } }, { at: now }).billing, false);
  // End-to-end through reduceTurn: detail propagates on error_* failure and resets on a new turn.
  const t = {};
  reduceTurn(t, { type: "input", text: "go", seq: 1 });
  reduceTurn(t, { type: "status", status: "running", seq: 2 });
  reduceTurn(t, { type: "error", message: "error_during_execution: Credit balance is too low", subtype: "error_during_execution", detail: "Credit balance is too low", seq: 3 });
  const end1 = reduceTurn(t, { type: "status", status: "idle", seq: 4 });
  assert.equal(end1.outcome.error.detail, "Credit balance is too low");
  assert.equal(spawnOutcomeOf(worker(), end1, { at: now }).billing, true);
  // Next turn without detail must not inherit stale errorDetail from the previous turn.
  reduceTurn(t, { type: "input", text: "retry", seq: 5 });
  reduceTurn(t, { type: "status", status: "running", seq: 6 });
  reduceTurn(t, { type: "error", message: "Credit balance is too low", subtype: "error_during_execution", seq: 7 });
  const end2 = reduceTurn(t, { type: "status", status: "idle", seq: 8 });
  assert.equal(end2.outcome.error.detail, undefined);
  assert.equal(spawnOutcomeOf(worker(), end2, { at: now }).billing, false);
  // Pre-truncation detailBilling propagates through reduceTurn and resets on a new turn.
  reduceTurn(t, { type: "input", text: "trunc", seq: 9 });
  reduceTurn(t, { type: "status", status: "running", seq: 10 });
  reduceTurn(t, { type: "error", message: "error_during_execution: tail", subtype: "error_during_execution", detail: "y".repeat(600), detailBilling: true, seq: 11 });
  const end3 = reduceTurn(t, { type: "status", status: "idle", seq: 12 });
  assert.equal(end3.outcome.error.detailBilling, true);
  assert.equal(spawnOutcomeOf(worker(), end3, { at: now }).billing, true);
  reduceTurn(t, { type: "input", text: "after", seq: 13 });
  reduceTurn(t, { type: "status", status: "running", seq: 14 });
  reduceTurn(t, { type: "error", message: "success", subtype: "success", detail: "Tool failed: \"credit balance is too low\"", seq: 15 });
  const end4 = reduceTurn(t, { type: "status", status: "idle", seq: 16 });
  assert.equal(end4.outcome.error.detailBilling, undefined);
  assert.equal(spawnOutcomeOf(worker(), end4, { at: now }).billing, false);
  const longBilling = `${"x".repeat(200)} Insufficient credits remaining`;
  assert.equal(spawnOutcomeOf(worker(), ended("failed", longBilling), { at: now }).billing, true);
  assert.equal(spawnOutcomeOf(worker(), ended("completed"), { at: now }).outcome, "completed");
  assert.equal(spawnOutcomeOf(worker(), ended("cancelled"), { at: now }), null);
  assert.equal(spawnOutcomeOf(worker(), { kind: "turn_started" }, { at: now }), null);
  assert.equal(spawnOutcomeOf(worker({ labels: { role: "worker" } }), ended("failed", "x"), { at: now }), null); // no lane
  assert.equal(spawnOutcomeOf(worker({ labels: { role: "lead", lane: "feat", lead: "feat" } }), ended("failed", "x"), { at: now }), null);
  assert.equal(spawnOutcomeOf(worker({ labels: { role: "brainstorm", lane: "feat" } }), ended("failed", "x"), { at: now }), null);
  // A parked worker re-prompted hours later into a swept worktree (rn-bc6c5973958c) is stale reuse, not a failed spawn.
  const old = worker({ createdAt: new Date(now - SPAWN_FAIL_WINDOW_MS - 1).toISOString() });
  assert.equal(spawnOutcomeOf(old, ended("failed", "working directory not found: /w"), { at: now }), null);
  assert.equal(spawnOutcomeOf(old, ended("completed"), { at: now }).outcome, "completed"); // a success still clears
  assert.equal(spawnOutcomeOf(worker({ createdAt: undefined }), ended("failed", "x"), { at: now }), null);
});

// ---- spawn_worker refusal ----

const TEAMS = [{ id: "mx", name: "Matrix", paths: ["matrix"], lanes: [{ id: "feat", name: "Feat" }, { id: "calm", name: "Calm" }, { id: "hub", name: "Hub", hub: true }] }];

function spawnHome() {
  const home = tmp();
  // Missing settings enable quiet hours by default, which can mask lane-hold refusals.
  writeFileSync(path.join(home, "settings.json"), JSON.stringify({ runner: { quietHours: { enabled: false } } }));
  return home;
}

function spawnCtx(home, identity) {
  const creates = [], logs = [];
  const backend = {
    createAgent: async (req) => { creates.push(req); return { id: `rn-new${creates.length}`, title: req.config.title }; },
    sendAgentPrompt: async () => {},
    fetchAgents: async () => ({ entries: [] }),
  };
  const ctx = createContext({
    env: { VIBESQUAD_HOME: home, VS_EXP6_END: "2999-01-01T00:00:00Z" },
    ...verifiedIdentity(identity, { backend, teams: TEAMS }),
    cwd: "/w",
    now: () => Date.parse("2026-12-14T05:00:00Z"), // inside the default quiet window
    teams: TEAMS,
    loadProfiles: async () => USER_PROFILES,
    withBackend: async (_t, fn) => fn(backend),
    findLiveLeads: async () => [],
    writeLog: async (entry) => { logs.push(entry); return entry; },
  });
  return { ctx, creates, logs };
}
const spawn = (ctx, args) => callTool(ctx, "spawn_worker", { title: "t", prompt: "go", profile: "Implement", labels: { ab: "pin" }, ...args });
const callError = async (p) => { try { const r = await p; return r?.isError ? String(r.content?.[0]?.text ?? JSON.stringify(r)) : null; } catch (e) { return String(e?.message ?? e); } };

async function holdLane(home, lane = "feat", error = BALANCE) {
  const file = spawnStreakPath({ VIBESQUAD_HOME: home });
  for (let i = 1; i <= 3; i++) await noteLaneSpawnOutcome({ team: "mx", lane, agentId: `rn-dead${i}`, outcome: "failed", error }, { file });
  assert.ok(laneSpawnHold({ team: "mx", lane }, { file }));
}

test("spawn_worker into a billing-held lane is refused, and only the first refusal logs a money needs-you (no blocker)", async () => {
  const home = spawnHome();
  await holdLane(home);
  const { ctx, creates, logs } = spawnCtx(home, { agentId: "rn-lead1", team: "mx", lane: "feat", role: "lead" });
  const e1 = await callError(spawn(ctx));
  const e2 = await callError(spawn(ctx));
  assert.match(e1 ?? "", /SPAWN HOLD lane feat: last 3 worker spawns failed at start \(rn-dead1, rn-dead2, rn-dead3; last: Internal error: Insufficient Balance\)/);
  assert.match(e2 ?? "", /SPAWN HOLD lane feat/);
  assert.equal(creates.length, 0);
  assert.equal(logs.filter((l) => l.type === "blocker").length, 0);
  const needsYou = logs.filter((l) => l.type === "needs-you");
  assert.equal(needsYou.length, 1);
  assert.equal(needsYou[0].gate, "money");
  assert.match(needsYou[0].text, /^SPAWN HOLD lane feat: .* spawn_worker refused until \d{1,2}:\d{2} [AP]M E[SD]T/);
});

test("spawn_worker into a non-billing held lane logs one blocker and no needs-you", async () => {
  const home = spawnHome();
  await holdLane(home, "feat", "claude binary not found at /usr/bin/claude");
  const { ctx, creates, logs } = spawnCtx(home, { agentId: "rn-lead1", team: "mx", lane: "feat", role: "lead" });
  const e1 = await callError(spawn(ctx));
  const e2 = await callError(spawn(ctx));
  assert.match(e1 ?? "", /SPAWN HOLD lane feat: last 3 worker spawns failed at start \(rn-dead1, rn-dead2, rn-dead3; last: claude binary not found at \/usr\/bin\/claude\)/);
  assert.match(e2 ?? "", /SPAWN HOLD lane feat/);
  assert.equal(creates.length, 0);
  assert.equal(logs.filter((l) => l.type === "needs-you").length, 0);
  const blockers = logs.filter((l) => l.type === "blocker");
  assert.equal(blockers.length, 1);
  assert.match(blockers[0].text, /^SPAWN HOLD lane feat: .* spawn_worker refused until \d{1,2}:\d{2} [AP]M E[SD]T/);
});

test("a held lane does not block other lanes, lead spawns, or spawns after a success clears it", async () => {
  const home = spawnHome();
  await holdLane(home);
  const calm = spawnCtx(home, { agentId: "rn-lead2", team: "mx", lane: "calm", role: "lead" });
  assert.equal(await callError(spawn(calm.ctx)), null);
  assert.equal(calm.creates.length, 1);
  // A Buddy starting the lane's lead is exempt (the lead is how the owner's side fixes the cause).
  const bud = spawnCtx(home, { agentId: "rn-bud1", team: "mx", lane: "feat", role: "brainstorm" });
  assert.equal(await callError(spawn(bud.ctx, { profile: "lead", labels: { role: "lead" } })), null);
  assert.equal(bud.creates[0]?.labels.role, "lead");
  assert.equal(bud.logs.filter((l) => l.type === "needs-you").length, 0);
  assert.equal(bud.logs.filter((l) => l.type === "blocker").length, 0);
  await noteLaneSpawnOutcome({ team: "mx", lane: "feat", agentId: "rn-fine", outcome: "completed" }, { file: spawnStreakPath({ VIBESQUAD_HOME: home }) });
  const lead = spawnCtx(home, { agentId: "rn-lead1", team: "mx", lane: "feat", role: "lead" });
  assert.equal(await callError(spawn(lead.ctx)), null);
  assert.equal(lead.creates.length, 1);
});

test("a worker caller refused by a hold does not spend the one notice; the lead's refusal logs it", async () => {
  const home = spawnHome();
  await holdLane(home);
  const w = spawnCtx(home, { agentId: "rn-wk1", team: "mx", lane: "feat", role: "worker", profile: "Implement" });
  assert.match((await callError(spawn(w.ctx))) ?? "", /SPAWN HOLD/);
  assert.equal(w.logs.length, 0);
  const lead = spawnCtx(home, { agentId: "rn-lead1", team: "mx", lane: "feat", role: "lead" });
  assert.match((await callError(spawn(lead.ctx))) ?? "", /SPAWN HOLD/);
  assert.equal(lead.logs.filter((l) => l.type === "blocker").length, 0);
  const needsYou = lead.logs.filter((l) => l.type === "needs-you");
  assert.equal(needsYou.length, 1);
  assert.equal(needsYou[0].gate, "money");
});

// ---- the cwd-gone diagnosis ----

test("spawnErrorMessage: ENOENT with a gone cwd names the working directory, not the binary", () => {
  const live = tmp();
  const gone = path.join(live, "swept-worktree");
  const err = { code: "ENOENT", path: "/home/u/.local/bin/claude" };
  assert.equal(spawnErrorMessage("claude", err, { cwd: gone }), `working directory not found: ${gone} (spawn claude ENOENT; worktree removed?)`);
  assert.equal(spawnErrorMessage("claude", err, { cwd: live }), "claude binary not found at /home/u/.local/bin/claude");
  assert.equal(spawnErrorMessage("claude", err), "claude binary not found at /home/u/.local/bin/claude");
  // Its wording never matches the binary-missing provider fault, so a swept worktree never caps the provider.
  assert.equal(providerFaultOf({ type: "exit", error: spawnErrorMessage("agy", err, { cwd: gone }) }), null);
  writeFileSync(path.join(live, "f"), "x"); // a cwd that exists stays a binary miss even with content in it
  assert.match(spawnErrorMessage("agy", err, { cwd: live }), /^agy binary not found/);
});

test("review L1: a needs-you write that fails gives the claim back, so the next refused lead logs it", async () => {
  const home = spawnHome();
  await holdLane(home);
  const file = spawnStreakPath({ VIBESQUAD_HOME: home });
  const a = spawnCtx(home, { agentId: "rn-lead1", team: "mx", lane: "feat", role: "lead" });
  a.ctx.writeLog = async () => { throw new Error("VS server unreachable"); };
  assert.match((await callError(spawn(a.ctx))) ?? "", /SPAWN HOLD/);
  assert.equal(laneSpawnHold({ team: "mx", lane: "feat" }, { file }).notified, false);
  const b = spawnCtx(home, { agentId: "rn-lead1", team: "mx", lane: "feat", role: "lead" });
  assert.match((await callError(spawn(b.ctx))) ?? "", /SPAWN HOLD/);
  assert.equal(b.logs.filter((l) => l.type === "blocker").length, 0);
  const needsYou = b.logs.filter((l) => l.type === "needs-you");
  assert.equal(needsYou.length, 1);
  assert.equal(needsYou[0].gate, "money");
  assert.equal(laneSpawnHold({ team: "mx", lane: "feat" }, { file }).notified, true);
  assert.equal(await releaseHoldNotice({ team: "mx", lane: "other" }, { file }), false); // no hold there: no-op
});

// ---- idea-4638: billing hold classification (L1/L2) & closing money needs-you on clear (L3) ----

test("idea-4638 L1: BALANCE_ERROR_RE matches OpenRouter 'insufficient credits' without broad matches", () => {
  for (const msg of [
    "Insufficient credits",
    "API Error: insufficient credits. This account never purchased credits.",
    "INSUFFICIENT_CREDITS",
    "insufficient credits remaining",
  ]) {
    assert.ok(BALANCE_ERROR_RE.test(msg), `expected match: ${msg}`);
    assert.equal(isBillingError(msg), true, msg);
    assert.equal(providerFaultOf({ type: "error", message: msg })?.kind, "balance", msg);
  }
  for (const msg of ["insufficient credit score", "credit card declined", "insufficient disk space", "insufficient permissions"]) {
    assert.equal(BALANCE_ERROR_RE.test(msg), false, `unexpected match: ${msg}`);
    assert.equal(isBillingError(msg), false, msg);
  }
});

test("idea-4638 L2: PAYMENT_REQUIRED requires HTTP/status 402 context and ignores durations like 'after 402 ms'", () => {
  for (const msg of [
    "402",
    "402 Payment Required",
    "HTTP 402",
    "HTTP/1.1 402",
    "status: 402",
    "status code 402",
    'API Error: 402 {"error":{"message":"Payment Required"}}',
    "opencode exited (code 1) after: 402",
    "opencode exited (code 1) after: 402 Payment Required",
  ]) {
    assert.ok(PAYMENT_REQUIRED.test(msg), `expected match: ${msg}`);
    assert.equal(isBillingError(msg), true, msg);
  }
  for (const msg of [
    "request timed out after 402 ms",
    "retrying after 402 seconds",
    "exited after: 402 ms",
    "exit code 402",
    "failed on line 402",
    "402 ms timeout",
    "got 402 results",
  ]) {
    assert.equal(PAYMENT_REQUIRED.test(msg), false, `unexpected match: ${msg}`);
    assert.equal(isBillingError(msg), false, msg);
  }
  assert.equal(isBillingError("API error", { status: 402 }), true);
  assert.equal(isBillingError("API error", { status: 500 }), false);
});

test("idea-4638 L2: hold billing flag is classified from full error once and ignores later in-flight error or truncation", async () => {
  const home = spawnHome();
  const file = spawnStreakPath({ VIBESQUAD_HOME: home });
  const longBilling = `${"prefix ".repeat(30)}Insufficient credits on OpenRouter`;
  assert.ok(longBilling.slice(0, 160).toLowerCase().includes("insufficient credits") === false, "phrase must sit past 160-char truncation");
  for (let i = 1; i <= 3; i++) {
    await noteLaneSpawnOutcome({ team: "mx", lane: "feat", agentId: `rn-long${i}`, outcome: "failed", error: longBilling }, { file });
  }
  // An in-flight worker failing later with a non-billing error must not flip the live hold off billing.
  await noteLaneSpawnOutcome({ team: "mx", lane: "feat", agentId: "rn-late", outcome: "failed", error: "request timed out after 402 ms" }, { file });
  const hold = laneSpawnHold({ team: "mx", lane: "feat" }, { file });
  assert.equal(hold.billing, true);
  assert.ok(!hold.lastError.toLowerCase().includes("insufficient credits"));
  const lead = spawnCtx(home, { agentId: "rn-lead1", team: "mx", lane: "feat", role: "lead" });
  assert.match((await callError(spawn(lead.ctx))) ?? "", /SPAWN HOLD/);
  assert.equal(lead.logs.filter((l) => l.type === "blocker").length, 0);
  const ny = lead.logs.filter((l) => l.type === "needs-you");
  assert.equal(ny.length, 1);
  assert.equal(ny[0].gate, "money");
});

test("idea-4638 L2: 'after 402 ms' hold logs a blocker, not a money needs-you", async () => {
  const home = spawnHome();
  await holdLane(home, "feat", "request timed out after 402 ms");
  const lead = spawnCtx(home, { agentId: "rn-lead1", team: "mx", lane: "feat", role: "lead" });
  assert.match((await callError(spawn(lead.ctx))) ?? "", /SPAWN HOLD/);
  assert.equal(lead.logs.filter((l) => l.type === "needs-you").length, 0);
  assert.equal(lead.logs.filter((l) => l.type === "blocker").length, 1);
});

test("idea-4648 M4: HTTP 402 JSON error envelope classifies as billing and logs a money needs-you hold notice", async () => {
  const home = spawnHome();
  const file = spawnStreakPath({ VIBESQUAD_HOME: home });
  const now = Date.now();
  const detail = 'API Error: 402 {"error":{"message":"This request requires more credits..."}}';
  const worker = (id) => ({ id, createdAt: new Date(now - MIN).toISOString(), labels: { role: "worker", lane: "feat", team: "mx" } });
  const ev = { kind: "turn_ended", outcome: { kind: "failed", error: { message: "error_during_execution: x", subtype: "error_during_execution", detail } } };
  for (let i = 1; i <= 3; i++) {
    const out = spawnOutcomeOf(worker(`rn-402-${i}`), ev, { at: now });
    assert.equal(out.billing, true);
    await noteLaneSpawnOutcome(out, { file, now });
  }
  const hold = laneSpawnHold({ team: "mx", lane: "feat", now }, { file });
  assert.equal(hold?.billing, true);
  const lead = spawnCtx(home, { agentId: "rn-lead1", team: "mx", lane: "feat", role: "lead" });
  assert.match((await callError(spawn(lead.ctx))) ?? "", /SPAWN HOLD/);
  assert.equal(lead.logs.filter((l) => l.type === "blocker").length, 0);
  const ny = lead.logs.filter((l) => l.type === "needs-you");
  assert.equal(ny.length, 1);
  assert.equal(ny[0].gate, "money");
});

test("idea-4638 L2: reduceTurn preserves numeric HTTP status and subtype on failed turn_ended error", () => {
  const t = { status: "running", errored: false };
  reduceTurn(t, { type: "error", message: "API failure", statusCode: 402, seq: 1 });
  const ev = reduceTurn(t, { type: "status", status: "idle", seq: 2 });
  assert.equal(ev.outcome.error.status, 402);
  const t2 = { status: "running", errored: false };
  reduceTurn(t2, { type: "error", message: "Insufficient credits", subtype: "error_max_turns", seq: 3 });
  const ev2 = reduceTurn(t2, { type: "status", status: "idle", seq: 4 });
  assert.equal(ev2.outcome.error.subtype, "error_max_turns");
  const outcome = spawnOutcomeOf({ id: "rn-w", createdAt: new Date().toISOString(), labels: { role: "worker", lane: "feat", team: "mx" } }, ev2);
  assert.equal(outcome.billing, false);
});

test("idea-4638 L3: clearing a billing hold closes its money needs-you card via the existing decision closes path", async () => {
  const home = spawnHome();
  const file = spawnStreakPath({ VIBESQUAD_HOME: home });
  await holdLane(home, "feat", "Insufficient credits on OpenRouter");
  const lead = spawnCtx(home, { agentId: "rn-lead1", team: "mx", lane: "feat", role: "lead" });
  const loggedEntries = [];
  lead.ctx.writeLog = async (entry) => {
    const res = appendVsLogEntry({ teamId: "mx", laneId: "feat", agent: "rn-lead1", ...entry }, { homeDir: home });
    loggedEntries.push(res.entry);
    return res.entry;
  };
  assert.match((await callError(spawn(lead.ctx))) ?? "", /SPAWN HOLD/);
  assert.equal(loggedEntries.length, 1);
  assert.equal(loggedEntries[0].type, "needs-you");
  assert.equal(loggedEntries[0].gate, "money");

  // Confirm card is OPEN on the Decision Desk before hold clears.
  const openBefore = openDecisions({ squads: [{ id: "mx", name: "Matrix", entries: loggedEntries }], agents: [], teams: TEAMS });
  assert.equal(openBefore.length, 1);
  const cardId = openBefore[0].id;

  // First clear fails to append: pendingCloses keeps it so the next outcome retries.
  const rb = new RunnerBackend({ client: { home: path.join(home, "runner") }, hooks: false, buildPrefix: async () => "" });
  rb.spawnStreakFile = file;
  rb.homeDir = home;
  let failOnce = true;
  rb.appendLog = (entry, opts) => {
    if (failOnce) { failOnce = false; throw new Error("transient disk error"); }
    const res = appendVsLogEntry(entry, opts);
    loggedEntries.push(res.entry);
    return res;
  };
  await rb._noteSpawnOutcome({ team: "mx", lane: "feat", agentId: "rn-ok1", outcome: "completed" });
  assert.equal(openDecisions({ squads: [{ id: "mx", name: "Matrix", entries: loggedEntries }], agents: [], teams: TEAMS }).length, 1, "failed close keeps card open and pending");

  // Retry succeeds and closes the card under its own asker.
  await rb._noteSpawnOutcome({ team: "mx", lane: "feat", agentId: "rn-ok2", outcome: "completed" });
  const closeEntry = loggedEntries.find((e) => e.type === "decision");
  assert.ok(closeEntry, "closing decision entry written");
  assert.deepEqual(closeEntry.closes, [cardId]);
  assert.equal(closeEntry.withdrawn, true);
  assert.equal(closeEntry.agent, "rn-lead1");
  const openAfter = openDecisions({ squads: [{ id: "mx", name: "Matrix", entries: loggedEntries }], agents: [], teams: TEAMS });
  assert.equal(openAfter.length, 0, "money needs-you card must be closed after hold clears");
  // pendingCloses is cleared after successful write.
  const doc = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(doc.lanes["mx:feat"].pendingCloses, undefined);
});

test("idea-4638 M1: legacy hold record without billing fields falls back to last error text match", () => {
  const home = spawnHome();
  const file = spawnStreakPath({ VIBESQUAD_HOME: home });
  const now = Date.now();
  writeFileSync(file, JSON.stringify({
    lanes: {
      "mx:legacy-billing": {
        trips: 1,
        heldUntil: now + FAIL_STREAK_COOLDOWN_MS,
        fails: [
          { id: "rn-1", at: now - 2, error: "boom 1" },
          { id: "rn-2", at: now - 1, error: "boom 2" },
          { id: "rn-3", at: now, error: "Insufficient Balance" },
        ],
      },
      "mx:legacy-other": {
        trips: 1,
        heldUntil: now + FAIL_STREAK_COOLDOWN_MS,
        fails: [{ id: "rn-4", at: now, error: "claude binary not found" }],
      },
      "mx:explicit-false": {
        trips: 1,
        heldUntil: now + FAIL_STREAK_COOLDOWN_MS,
        fails: [{ id: "rn-5", at: now, error: "Insufficient Balance", billing: false }],
      },
    },
  }));
  assert.equal(laneSpawnHold({ team: "mx", lane: "legacy-billing", now }, { file })?.billing, true);
  assert.equal(laneSpawnHold({ team: "mx", lane: "legacy-other", now }, { file })?.billing, false);
  assert.equal(laneSpawnHold({ team: "mx", lane: "explicit-false", now }, { file })?.billing, false);
});

// ---- idea-4642 L1/L2 + idea-4643 L1/L3 ----

test("idea-4642 L1: owner-shell billing hold logs and closes as vibesquad-server, never the owner", async () => {
  const home = spawnHome();
  const file = spawnStreakPath({ VIBESQUAD_HOME: home });
  await holdLane(home, "feat", "Insufficient credits on OpenRouter");

  const loggedEntries = [];
  const ownerCtx = createContext({
    env: { VIBESQUAD_HOME: home, VS_EXP6_END: "2999-01-01T00:00:00Z" },
    identity: { team: "mx", lane: "feat" },
    cwd: "/w",
    now: () => Date.parse("2026-12-14T05:00:00Z"),
    teams: TEAMS,
    loadProfiles: async () => USER_PROFILES,
    withBackend: async (_t, fn) => fn({ createAgent: async () => assert.fail("held"), sendAgentPrompt: async () => {}, fetchAgents: async () => ({ entries: [] }) }),
    findLiveLeads: async () => [],
    writeLog: async (entry) => {
      assert.equal(entry.agent, "vibesquad-server", "owner shell notice must attribute to vibesquad-server");
      const res = appendVsLogEntry({ teamId: entry.team, laneId: entry.lane, ...entry }, { homeDir: home });
      loggedEntries.push(res.entry);
      return res.entry;
    },
  });
  assert.match((await callError(spawn(ownerCtx, { team: "mx", lane: "feat" }))) ?? "", /SPAWN HOLD/);
  assert.equal(loggedEntries.length, 1);
  assert.equal(loggedEntries[0].agent, "vibesquad-server");
  assert.equal(loggedEntries[0].type, "needs-you");
  assert.equal(loggedEntries[0].gate, "money");

  const openBefore = openDecisions({ squads: [{ id: "mx", name: "Matrix", entries: loggedEntries }], agents: [], teams: TEAMS });
  assert.equal(openBefore.length, 1);
  const cardId = openBefore[0].id;

  const rb = new RunnerBackend({ client: { home: path.join(home, "runner") }, hooks: false, buildPrefix: async () => "" });
  rb.spawnStreakFile = file;
  rb.homeDir = home;
  rb.appendLog = (entry, opts) => {
    const res = appendVsLogEntry(entry, opts);
    loggedEntries.push(res.entry);
    return res;
  };
  await rb._noteSpawnOutcome({ team: "mx", lane: "feat", agentId: "rn-ok1", outcome: "completed" });
  const closeEntry = loggedEntries.find((e) => e.type === "decision");
  assert.ok(closeEntry);
  assert.equal(closeEntry.agent, "vibesquad-server");
  assert.deepEqual(closeEntry.closes, [cardId]);
  assert.equal(openDecisions({ squads: [{ id: "mx", name: "Matrix", entries: loggedEntries }], agents: [], teams: TEAMS }).length, 0);
});

test("idea-4642 L1: legacy owner-authored ('you') money card closes as vibesquad-server and leaves Decision Desk; button-only stays protected", async () => {
  const home = spawnHome();
  const file = spawnStreakPath({ VIBESQUAD_HOME: home });
  const now = Date.now();
  const loggedEntries = [];
  const ask = appendVsLogEntry({
    teamId: "mx", laneId: "feat", agent: "you", type: "needs-you", gate: "money",
    text: "SPAWN HOLD lane feat: legacy card",
  }, { homeDir: home }).entry;
  loggedEntries.push(ask);
  const cardId = openDecisions({ squads: [{ id: "mx", name: "Matrix", entries: loggedEntries }], agents: [], teams: TEAMS })[0].id;
  writeFileSync(file, JSON.stringify({
    lanes: {
      "mx:feat": {
        fails: [], ok: [], trips: 0, heldUntil: 0,
        pendingCloses: [{ decisionId: cardId, agent: "you", team: "mx", lane: "feat" }],
      },
    },
  }));
  const rb = new RunnerBackend({ client: { home: path.join(home, "runner") }, hooks: false, buildPrefix: async () => "" });
  rb.spawnStreakFile = file;
  rb.homeDir = home;
  rb.appendLog = (entry, opts) => {
    const res = appendVsLogEntry(entry, opts);
    loggedEntries.push(res.entry);
    return res;
  };
  await rb._noteSpawnOutcome({ team: "mx", lane: "feat", agentId: "rn-ok1", outcome: "completed" });
  const closeEntry = loggedEntries.find((e) => e.type === "decision");
  assert.ok(closeEntry);
  assert.equal(closeEntry.agent, "vibesquad-server", "must never write automatic close as owner");
  assert.equal(openDecisions({ squads: [{ id: "mx", name: "Matrix", entries: loggedEntries }], agents: [], teams: TEAMS }).length, 0);
  // Button-only approval cards must never be closable by vibesquad-server.
  assert.equal(mayCloseItem("vibesquad-server", { id: cardId, squad: "mx", lane: "feat", askerId: "you", gate: "money", rawText: "SPAWN HOLD lane feat: legacy card", buttonOnly: true }, { byId: new Map(), teams: TEAMS, ownerNames: ["you"], squad: "mx" }), false);
});

test("idea-4642 M2: vibesquad-server may only close same-Squad SPAWN HOLD money cards asked by vibesquad-server or owner", () => {
  const ctx = { byId: new Map(), teams: TEAMS, ownerNames: ["you"], squad: "mx" };
  const base = { id: `ny-${"e".repeat(20)}`, squad: "mx", lane: "feat", askerId: "vibesquad-server", gate: "money", rawText: "SPAWN HOLD lane feat: last 3 worker spawns failed" };
  // Allowed: vibesquad-server or owner name, gate money, SPAWN HOLD text, same Squad.
  assert.equal(mayCloseItem("vibesquad-server", base, ctx), true);
  assert.equal(mayCloseItem("vibesquad-server", { ...base, askerId: "you" }, ctx), true);
  // Negative: secrets, delete, tierA-security, another Squad (and missing squad), non-spawn-hold money card.
  for (const askerId of ["vibesquad-server", "you"]) {
    assert.equal(mayCloseItem("vibesquad-server", { ...base, askerId, gate: "secrets" }, ctx), false, `secrets (${askerId})`);
    assert.equal(mayCloseItem("vibesquad-server", { ...base, askerId, gate: "delete" }, ctx), false, `delete (${askerId})`);
    assert.equal(mayCloseItem("vibesquad-server", { ...base, askerId, gate: "tierA-security" }, ctx), false, `tierA (${askerId})`);
    assert.equal(mayCloseItem("vibesquad-server", { ...base, askerId, squad: "other" }, ctx), false, `other squad (${askerId})`);
    assert.equal(mayCloseItem("vibesquad-server", { ...base, askerId }, { byId: new Map(), teams: TEAMS, ownerNames: ["you"] }), false, `missing squad (${askerId})`);
    assert.equal(mayCloseItem("vibesquad-server", { ...base, askerId, rawText: "Approve billing invoice #42" }, ctx), false, `non-spawn-hold money (${askerId})`);
  }
  assert.equal(mayCloseItem("vibesquad-server", { ...base, askerId: "rn-worker1" }, ctx), false, "agent-asked card");
  assert.equal(mayCloseItem("vibesquad-server", base, { ...ctx, byId: new Map([["vibesquad-server", { id: "vibesquad-server" }]]) }), false, "registered agent with reserved id");

  // Verify end-to-end through openDecisions: vibesquad-server decision --closes cannot close forbidden cards.
  const home = spawnHome();
  const secretsCard = appendVsLogEntry({ teamId: "mx", laneId: "feat", agent: "vibesquad-server", type: "needs-you", gate: "secrets", text: "SPAWN HOLD lane feat: rotate key" }, { homeDir: home }).entry;
  const deleteCard = appendVsLogEntry({ teamId: "mx", laneId: "feat", agent: "you", type: "needs-you", gate: "delete", text: "SPAWN HOLD lane feat: drop table" }, { homeDir: home }).entry;
  const tierACard = appendVsLogEntry({ teamId: "mx", laneId: "feat", agent: "you", type: "needs-you", gate: "tierA-security", text: "SPAWN HOLD lane feat: auth policy" }, { homeDir: home }).entry;
  const invoiceCard = appendVsLogEntry({ teamId: "mx", laneId: "feat", agent: "vibesquad-server", type: "needs-you", gate: "money", text: "Approve billing invoice #42" }, { homeDir: home }).entry;
  const otherSquadCard = appendVsLogEntry({ teamId: "other", laneId: "feat", agent: "vibesquad-server", type: "needs-you", gate: "money", text: "SPAWN HOLD lane feat: other squad" }, { homeDir: home }).entry;
  const mxCards = [secretsCard, deleteCard, tierACard, invoiceCard];
  const ids = [
    ...mxCards.map((e) => openDecisions({ squads: [{ id: "mx", name: "Matrix", entries: [e] }], agents: [], teams: TEAMS })[0].id),
    openDecisions({ squads: [{ id: "other", name: "Other", entries: [otherSquadCard] }], agents: [], teams: TEAMS })[0].id,
  ];
  const closeEntry = appendVsLogEntry({ teamId: "mx", laneId: "feat", agent: "vibesquad-server", type: "decision", text: "auto close attempt", closes: ids }, { homeDir: home }).entry;
  const stillOpen = openDecisions({
    squads: [
      { id: "mx", name: "Matrix", entries: [...mxCards, closeEntry] },
      { id: "other", name: "Other", entries: [otherSquadCard] },
    ],
    agents: [],
    teams: TEAMS,
  });
  assert.equal(stillOpen.length, 5, "all five protected cards must stay open");
});

test("idea-4642 L2: clear-before-record race queues notice to pendingCloses and closes once; replay after close is ignored", async () => {
  const home = spawnHome();
  const file = spawnStreakPath({ VIBESQUAD_HOME: home });
  await holdLane(home, "feat", "Insufficient credits on OpenRouter");
  const hold1 = laneSpawnHold({ team: "mx", lane: "feat" }, { file });
  assert.equal(await claimHoldNotice({ team: "mx", lane: "feat" }, { file }), true);

  const ask = appendVsLogEntry({
    teamId: "mx", laneId: "feat", agent: "vibesquad-server", type: "needs-you", gate: "money",
    text: holdText("feat", hold1),
  }, { homeDir: home }).entry;
  const loggedEntries = [ask];
  const cardId = openDecisions({ squads: [{ id: "mx", name: "Matrix", entries: loggedEntries }], agents: [], teams: TEAMS })[0].id;

  const rb = new RunnerBackend({ client: { home: path.join(home, "runner") }, hooks: false, buildPrefix: async () => "" });
  rb.spawnStreakFile = file;
  rb.homeDir = home;
  rb.appendLog = (entry, opts) => {
    const res = appendVsLogEntry(entry, opts);
    loggedEntries.push(res.entry);
    return res;
  };

  // Hold clears BEFORE recordHoldNotice runs.
  await rb._noteSpawnOutcome({ team: "mx", lane: "feat", agentId: "rn-clear-first", outcome: "completed" });
  assert.equal(loggedEntries.filter((e) => e.type === "decision").length, 0);

  // Delayed recordHoldNotice must NOT drop the id: it queues directly into pendingCloses.
  assert.equal(await recordHoldNotice({ team: "mx", lane: "feat", decisionId: cardId, agent: "vibesquad-server", teamId: "mx", laneId: "feat", holdUntil: hold1.until }, { file }), true);
  assert.equal(JSON.parse(readFileSync(file, "utf8")).lanes["mx:feat"].pendingCloses?.length, 1);

  // Next completed outcome closes the card exactly once.
  await rb._noteSpawnOutcome({ team: "mx", lane: "feat", agentId: "rn-after", outcome: "completed" });
  assert.equal(loggedEntries.filter((e) => e.type === "decision").length, 1);
  assert.equal(openDecisions({ squads: [{ id: "mx", name: "Matrix", entries: loggedEntries }], agents: [], teams: TEAMS }).length, 0);

  // Replaying recordHoldNotice after close is an idempotent no-op and never re-queues it.
  assert.equal(await recordHoldNotice({ team: "mx", lane: "feat", decisionId: cardId, agent: "vibesquad-server", teamId: "mx", laneId: "feat", holdUntil: hold1.until }, { file }), false);
  await rb._noteSpawnOutcome({ team: "mx", lane: "feat", agentId: "rn-replay", outcome: "completed" });
  assert.equal(loggedEntries.filter((e) => e.type === "decision").length, 1);
});

test("idea-4642 L2: delayed recordHoldNotice for hold #1 arriving after hold #2 trips queues for close instead of attaching to hold #2", async () => {
  const home = spawnHome();
  const file = spawnStreakPath({ VIBESQUAD_HOME: home });
  const now = Date.now();
  await holdLane(home, "feat", "Insufficient credits");
  const hold1 = laneSpawnHold({ team: "mx", lane: "feat" }, { file });
  // Clear hold #1 and trip hold #2 with a different heldUntil.
  await noteLaneSpawnOutcome({ team: "mx", lane: "feat", agentId: "rn-clear1", outcome: "completed", now: now + 10 }, { file });
  for (let i = 1; i <= 3; i++) {
    await noteLaneSpawnOutcome({ team: "mx", lane: "feat", agentId: `rn-h2-${i}`, outcome: "failed", error: "Insufficient credits", now: now + 20 + i }, { file });
  }
  await claimHoldNotice({ team: "mx", lane: "feat", now: now + 30 }, { file });
  const hold1CardId = `ny-${"a".repeat(20)}`;
  assert.equal(await recordHoldNotice({
    team: "mx", lane: "feat", decisionId: hold1CardId, agent: "vibesquad-server", teamId: "mx", laneId: "feat",
    holdUntil: hold1.until, now: now + 31,
  }, { file }), true);
  const rec = JSON.parse(readFileSync(file, "utf8")).lanes["mx:feat"];
  assert.equal(rec.notices, undefined, "hold #1 notice must not attach to hold #2");
  assert.deepEqual(rec.pendingCloses?.map((n) => n.decisionId), [hold1CardId]);
});

test("idea-4642 L2: concurrent retry claims close exactly once (no double-close)", async () => {
  const home = spawnHome();
  const file = spawnStreakPath({ VIBESQUAD_HOME: home });
  const cardId = `ny-${"b".repeat(20)}`;
  writeFileSync(file, JSON.stringify({
    lanes: {
      "mx:feat": {
        fails: [], ok: [], trips: 0, heldUntil: 0,
        pendingCloses: [{ decisionId: cardId, agent: "vibesquad-server", team: "mx", lane: "feat" }],
      },
    },
  }));
  const rb = new RunnerBackend({ client: { home: path.join(home, "runner") }, hooks: false, buildPrefix: async () => "" });
  rb.spawnStreakFile = file;
  rb.homeDir = home;
  let writes = 0;
  rb.appendLog = () => { writes++; return { entry: {} }; };

  await Promise.all([
    rb._noteSpawnOutcome({ team: "mx", lane: "feat", agentId: "rn-c1", outcome: "completed" }),
    rb._noteSpawnOutcome({ team: "mx", lane: "feat", agentId: "rn-c2", outcome: "completed" }),
    rb._noteSpawnOutcome({ team: "mx", lane: "feat", agentId: "rn-c3", outcome: "completed" }),
  ]);
  assert.equal(writes, 1, "concurrent completed outcomes must write the close entry exactly once");
  const rec = JSON.parse(readFileSync(file, "utf8")).lanes["mx:feat"];
  assert.equal(rec.pendingCloses, undefined);
  assert.deepEqual(rec.closedNotices, [cardId]);

  // Lease expiry allows recovery if a previous holder crashed before marking closed.
  const card2 = `ny-${"c".repeat(20)}`;
  const t0 = Date.now();
  writeFileSync(file, JSON.stringify({
    lanes: {
      "mx:feat": {
        fails: [], ok: [], trips: 0, heldUntil: 0,
        pendingCloses: [{ decisionId: card2, agent: "vibesquad-server", team: "mx", lane: "feat" }],
      },
    },
  }));
  const [a, b] = await Promise.all([
    claimPendingHoldCloses({ team: "mx", lane: "feat", now: t0 }, { file }),
    claimPendingHoldCloses({ team: "mx", lane: "feat", now: t0 }, { file }),
  ]);
  assert.equal(a.length + b.length, 1);
  assert.equal((await claimPendingHoldCloses({ team: "mx", lane: "feat", now: t0 + HOLD_CLOSE_LEASE_MS - 1 }, { file })).length, 0);
  assert.equal((await claimPendingHoldCloses({ team: "mx", lane: "feat", now: t0 + HOLD_CLOSE_LEASE_MS + 1 }, { file })).length, 1);
});

test("idea-4643 L1: legacy hold (rec.billing unset) followed by a billing:false failure stays billing:true", async () => {
  const home = spawnHome();
  const file = spawnStreakPath({ VIBESQUAD_HOME: home });
  const now = Date.now();
  writeFileSync(file, JSON.stringify({
    lanes: {
      "mx:legacy-then-nonbilling": {
        trips: 1,
        heldUntil: now + FAIL_STREAK_COOLDOWN_MS,
        fails: [
          { id: "rn-1", at: now - 3, error: "Insufficient Balance" },
          { id: "rn-2", at: now - 2, error: "Insufficient Balance" },
          { id: "rn-3", at: now - 1, error: "Insufficient Balance" },
        ],
      },
      "mx:rec-billing-false": {
        trips: 1,
        billing: false,
        heldUntil: now + FAIL_STREAK_COOLDOWN_MS,
        fails: [
          { id: "rn-a", at: now - 2, error: "Insufficient Balance", billing: true },
          { id: "rn-b", at: now - 1, error: "claude binary not found", billing: false },
        ],
      },
    },
  }));
  await noteLaneSpawnOutcome({
    team: "mx", lane: "legacy-then-nonbilling", agentId: "rn-4", outcome: "failed",
    error: "request timed out", billing: false, now,
  }, { file });
  assert.equal(laneSpawnHold({ team: "mx", lane: "legacy-then-nonbilling", now }, { file })?.billing, true);
  assert.equal(laneSpawnHold({ team: "mx", lane: "rec-billing-false", now }, { file })?.billing, false);
});

test("idea-4643 L3: failed outcomes do not retry pendingCloses, and persistent failures stop at HOLD_CLOSE_MAX_ATTEMPTS", async () => {
  const home = spawnHome();
  const file = spawnStreakPath({ VIBESQUAD_HOME: home });
  const cardId = `ny-${"d".repeat(20)}`;
  writeFileSync(file, JSON.stringify({
    lanes: {
      "mx:feat": {
        fails: [], ok: [], trips: 0, heldUntil: 0,
        pendingCloses: [{ decisionId: cardId, agent: "vibesquad-server", team: "mx", lane: "feat" }],
      },
    },
  }));
  const rb = new RunnerBackend({ client: { home: path.join(home, "runner") }, hooks: false, buildPrefix: async () => "" });
  rb.spawnStreakFile = file;
  rb.homeDir = home;
  let attempts = 0;
  let blockerAttempts = 0;
  rb.appendLog = (entry) => {
    if (entry.type === "decision") attempts++;
    if (entry.type === "blocker") blockerAttempts++;
    throw new Error("disk full");
  };

  // Failed outcomes must not retry pendingCloses.
  await rb._noteSpawnOutcome({ team: "mx", lane: "feat", agentId: "rn-f1", outcome: "failed", error: "boom" });
  await rb._noteSpawnOutcome({ team: "mx", lane: "feat", agentId: "rn-f2", outcome: "failed", error: "boom" });
  assert.equal(attempts, 0);

  // Completed outcomes retry only up to HOLD_CLOSE_MAX_ATTEMPTS, then prune the entry and log a blocker (L1).
  for (let i = 1; i <= HOLD_CLOSE_MAX_ATTEMPTS + 2; i++) {
    await rb._noteSpawnOutcome({ team: "mx", lane: "feat", agentId: `rn-ok${i}`, outcome: "completed" });
  }
  assert.equal(attempts, HOLD_CLOSE_MAX_ATTEMPTS);
  assert.equal(blockerAttempts, 1);
  const rec = JSON.parse(readFileSync(file, "utf8")).lanes["mx:feat"];
  assert.equal(rec.pendingCloses, undefined, "exhausted entry must be pruned from pendingCloses");
  assert.equal(rec.closedNotices?.includes(cardId) ?? false, false, "unclosed card must not be marked closed");
  assert.equal(await releaseHoldNoticeClose({ team: "mx", lane: "missing", decisionId: cardId }, { file }), false);

  // When only the decision close write fails and blocker logging works, one blocker with lastError is logged and pruned.
  const card2 = `ny-${"f".repeat(20)}`;
  writeFileSync(file, JSON.stringify({
    lanes: {
      "mx:feat": {
        fails: [], ok: [], trips: 0, heldUntil: 0,
        pendingCloses: [{ decisionId: card2, agent: "vibesquad-server", team: "mx", lane: "feat" }],
      },
    },
  }));
  const blockers = [];
  let closeAttempts = 0;
  rb.appendLog = (entry) => {
    if (entry.type === "decision") { closeAttempts++; throw new Error("permission denied on close"); }
    if (entry.type === "blocker") blockers.push(entry);
    return { entry };
  };
  for (let i = 1; i <= HOLD_CLOSE_MAX_ATTEMPTS + 1; i++) {
    await rb._noteSpawnOutcome({ team: "mx", lane: "feat", agentId: `rn-b${i}`, outcome: "completed" });
  }
  assert.equal(closeAttempts, HOLD_CLOSE_MAX_ATTEMPTS);
  assert.equal(blockers.length, 1);
  assert.match(blockers[0].text, new RegExp(card2));
  assert.match(blockers[0].text, /permission denied on close/);
  const rec2 = JSON.parse(readFileSync(file, "utf8")).lanes["mx:feat"];
  assert.equal(rec2.pendingCloses, undefined);
  assert.equal(rec2.closedNotices?.includes(card2) ?? false, false);
});
