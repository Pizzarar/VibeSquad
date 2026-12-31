import "./setup/hermetic.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import {
  CONFERENCE_LAST_QUOTA_FAMILIES,
  isProviderOverQuota,
  quotaHardLine,
  readCappedProviders,
  resolveProfileWithFailover,
} from "../server/provider-failover.mjs";
import {
  GUEST_QUOTA_EXHAUSTED_CODE,
  GUEST_QUOTA_EXHAUSTED_ERROR,
  classifyGuestQuotaError,
  clearGuestCliVersionCache,
  createCouncilAsk,
  guestSeats,
  recordGuestQuotaRefusal,
  runGuestSeat,
  withLastQuota,
} from "../server/council-ask.mjs";
import { BALANCE_FIRST_TTL_MS } from "../server/backend/runner-backend.mjs";
import { createConferenceRoom } from "../server/conference-room.mjs";
import { shadowSeat } from "../server/shadow-review.mjs";
import { plainSeatReason } from "../src/conferenceRoomLogic.ts";
import { isTransientSeatCheckFailure } from "../src/seatWatch.ts";

// Real/existing wording taken from repo tests (no invented wording):
// - Claude: test/midrun-quota-resume.test.mjs:98 (captured Claude CLI 5h/weekly notice)
// - Gemini/agy: test/compact-step-agy.test.mjs:134 (captured agy individual quota, rn-e294498aae33)
//   and test/midrun-quota-resume.test.mjs:99 (Gemini capacity notice)
// - Codex: NO real captured Codex quota refusal exists in this repo (see PLACEHOLDER comment at
//   server/backend/runner-backend.mjs:850); using the existing placeholder from test/provider-limit.test.mjs:25.
const CLAUDE_SAMPLE = "You've hit your limit · resets 5pm (America/New_York)";
const AGY_INDIVIDUAL_SAMPLE = "⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 10h39m9s.";
const GEMINI_CAPACITY_SAMPLE = "You have exhausted your capacity on this model. Your quota will reset after 2h15m.";
const CODEX_PLACEHOLDER = "ChatGPT usage limit reached. Upgrade to Pro";
const SECRET_SENTINEL = "SK_LIVE_DO_NOT_LEAK_9911";

/** Fake child_process.spawn that drives the real runGuestCli stdout/stderr/close/exit path. */
function fakeCliSpawn(handler) {
  return (cmd, args, opts) => {
    const child = new EventEmitter();
    child.pid = 90001;
    child.exitCode = null;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => true;
    const chunks = [];
    child.stdin.on("data", (d) => chunks.push(d));
    child.stdin.on("end", () => {
      queueMicrotask(() => {
        const res = handler({ cmd, args, opts, stdin: Buffer.concat(chunks).toString("utf8") }) ?? {};
        if (res.stdout) child.stdout.write(res.stdout);
        if (res.stderr) child.stderr.write(res.stderr);
        child.stdout.end();
        child.stderr.end();
        child.exitCode = res.code ?? 0;
        child.emit("close", child.exitCode, null);
      });
    });
    return child;
  };
}

function withFakeHome(dir, fn) {
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  process.env.HOME = dir;
  process.env.USERPROFILE = dir;
  // Dummy oauth token so Gemini (requireAuthFiles: true) passes staging in this temp home.
  const gemDir = join(dir, ".gemini", "antigravity-cli");
  mkdirSync(gemDir, { recursive: true });
  writeFileSync(join(gemDir, "antigravity-oauth-token"), "dummy-test-token");
  return Promise.resolve().then(fn).finally(() => {
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUserProfile;
  });
}

const NOW = Date.parse("2026-12-26T06:00:00.000Z");
const usageAt = (id, usedPct, extra = {}) => ({
  id,
  status: "ok",
  usedPct,
  checkedAt: new Date(NOW - 60_000).toISOString(),
  windows: [{ window: "5h", usedPct, checkedAt: new Date(NOW - 60_000).toISOString(), resetsAt: new Date(NOW + 3600_000).toISOString() }],
  ...extra,
});
const baseCaps = (extra = {}) => ({
  disabledProviders: [],
  cappedProviders: {},
  ignoreDiskCaps: true,
  guestCliVersion: () => "codex-cli 0.177.3",
  now: NOW,
  ...extra,
});
const find = (seats, model) => seats.find((s) => s.model === model);

test("Part A: Codex and grok-sub conference seats at 94, 97, 99, 100%", () => {
  for (const [id, model] of [
    ["codex", "gpt-6.2-sol"],
    ["grok-sub", "grok-sub/grok-4.7"],
  ]) {
    const s94 = find(guestSeats(withLastQuota(baseCaps({ usageProviders: [usageAt(id, 94)] }))), model);
    assert.equal(s94.available, true, `${id} 94% available`);
    assert.equal(s94.almostUsedUp, undefined, `${id} 94% not almost used up`);

    const s97 = find(guestSeats(withLastQuota(baseCaps({ usageProviders: [usageAt(id, 97)] }))), model);
    assert.equal(s97.available, true, `${id} 97% available`);
    assert.equal(s97.almostUsedUp, true, `${id} 97% almost used up`);

    const s99 = find(guestSeats(withLastQuota(baseCaps({ usageProviders: [usageAt(id, 99)] }))), model);
    assert.equal(s99.available, true, `${id} 99% available`);
    assert.equal(s99.almostUsedUp, true, `${id} 99% almost used up`);

    const s100 = find(guestSeats(withLastQuota(baseCaps({ usageProviders: [usageAt(id, 100)] }))), model);
    assert.equal(s100.available, false, `${id} 100% blocked`);
    assert.equal(s100.reason, "capped", `${id} 100% reason capped`);
    assert.equal(plainSeatReason(s100.reason), "usage limit reached");
  }
});

test("Part A: active provider quota refusal blocks even below 100%", () => {
  for (const [id, model] of [
    ["codex", "gpt-6.2-sol"],
    ["grok-sub", "grok-sub/grok-4.7"],
  ]) {
    const row = usageAt(id, 80, { status: "exhausted", resetsAt: new Date(NOW + 3600_000).toISOString() });
    const s = find(guestSeats(withLastQuota(baseCaps({ usageProviders: [row] }))), model);
    assert.equal(s.available, false, `${id} exhausted blocked`);
    assert.equal(s.reason, "capped");
  }
});

test("Part A: manual cap and disabled provider/model still block under useLastQuota", () => {
  const manualCodex = find(
    guestSeats(withLastQuota(baseCaps({ cappedProviders: { codex: { reason: "manual cap" } }, usageProviders: [usageAt("codex", 20)] }))),
    "gpt-6.2-sol",
  );
  assert.equal(manualCodex.available, false);
  assert.equal(manualCodex.reason, "capped");

  const manualGrok = find(
    guestSeats(withLastQuota(baseCaps({ cappedProviders: { "grok-sub": { reason: "manual cap" } }, usageProviders: [usageAt("grok-sub", 20)] }))),
    "grok-sub/grok-4.7",
  );
  assert.equal(manualGrok.available, false);
  assert.equal(manualGrok.reason, "capped");

  const disabledProvider = find(
    guestSeats(withLastQuota(baseCaps({ disabledProviders: ["codex"], usageProviders: [usageAt("codex", 10)] }))),
    "gpt-6.2-sol",
  );
  assert.equal(disabledProvider.available, false);
  assert.equal(disabledProvider.reason, "disabled");
});

test("Part A: opencode-go and metered/API-key routes keep their old quota lines", () => {
  assert.equal(CONFERENCE_LAST_QUOTA_FAMILIES.has("opencode-go"), false);
  assert.equal(CONFERENCE_LAST_QUOTA_FAMILIES.has("opencode-xai"), false);
  assert.equal(CONFERENCE_LAST_QUOTA_FAMILIES.has("deepseek"), false);
  assert.equal(CONFERENCE_LAST_QUOTA_FAMILIES.has("opencode-qwen"), false);
  assert.equal(CONFERENCE_LAST_QUOTA_FAMILIES.has("opencode-llama"), false);

  for (const pool of ["opencode-go", "opencode-xai", "deepseek", "opencode-qwen", "opencode-llama"]) {
    const oldLine = quotaHardLine(pool, undefined, { useLastQuota: false, explicitPick: true });
    assert.equal(quotaHardLine(pool, undefined, { useLastQuota: true, explicitPick: true }), oldLine, `${pool} keeps its old explicitPick line (${oldLine})`);
    assert.equal(quotaHardLine(pool, undefined, { useLastQuota: true, explicitPick: false }), quotaHardLine(pool, undefined, { useLastQuota: false, explicitPick: false }), `${pool} keeps its old default line`);
    const qAtOld = isProviderOverQuota(pool, [usageAt(pool, oldLine)], undefined, { useLastQuota: true, explicitPick: true, ignoreDiskCaps: true, now: NOW });
    assert.equal(qAtOld.overQuota, true, `${pool} blocked at ${oldLine}%`);
  }
  assert.equal(quotaHardLine("opencode-go", undefined, { useLastQuota: true, explicitPick: true }), 95, "opencode-go stays 95");
  assert.equal(quotaHardLine("opencode-xai", undefined, { useLastQuota: true, explicitPick: true }), 95, "opencode-xai stays 95");
});

test("Part A: ordinary Review and Implement routing keep their exact old lines", () => {
  assert.equal(quotaHardLine("codex", undefined, { role: "implement" }), 95);
  assert.equal(quotaHardLine("grok-sub", undefined, { role: "implement" }), 95);
  assert.equal(quotaHardLine("grok-sub", undefined, { role: "review", explicitPick: true }), 95);
  assert.equal(quotaHardLine("codex", undefined, { role: "review", explicitPick: true }), 99);
  assert.equal(quotaHardLine("agy-claude", undefined, { role: "implement" }), 85);

  const codex97Impl = isProviderOverQuota("codex", [usageAt("codex", 97)], undefined, { role: "implement", ignoreDiskCaps: true, now: NOW });
  assert.equal(codex97Impl.overQuota, true, "implement blocks codex at 97%");
  const grok97Rev = isProviderOverQuota("grok-sub", [usageAt("grok-sub", 97)], undefined, { role: "review", explicitPick: true, ignoreDiskCaps: true, now: NOW });
  assert.equal(grok97Rev.overQuota, true, "review blocks grok-sub at 97%");

  const resolved = resolveProfileWithFailover("Lead - Codex", {
    usageProviders: [usageAt("codex", 97), usageAt("claude", 20), usageAt("antigravity-cli", 20)],
    ignoreDiskCaps: true,
    cappedProviders: {},
    now: NOW,
  });
  assert.notEqual(resolved?.provider, "codex", "ordinary routing fails over off codex at 97%");
});

test("Part A: shadow review keeps old behavior (does not opt into last quota)", () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-shadow-lq-"));
  try {
    mkdirSync(join(dir, "runner"), { recursive: true });
    writeFileSync(
      join(dir, "runner", "limits.jsonl"),
      JSON.stringify({ provider: "grok-sub", status: "ok", usedPct: 97, ts: NOW - 60_000, windows: [{ window: "weekly", usedPct: 97, resetsAt: NOW + 3600_000 }] }) + "\n",
    );
    const grokDefault = find(guestSeats(baseCaps({ usageProviders: [usageAt("grok-sub", 97)] })), "grok-sub/grok-4.7");
    assert.equal(grokDefault.available, false, "default guestSeats (used by shadow-review) blocks grok-sub at 97%");
    const picked = shadowSeat(dir, { writerFamilies: ["claude"], stakes: "mechanical" }, "claude-opus-5-5", {
      disabledProviders: [],
      cappedProviders: {},
      guestCliVersion: () => "codex-cli 0.177.3",
      now: NOW,
    });
    assert.ok(!picked || picked.provider !== "grok", "shadowSeat must not pick grok-sub at 97%");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Part A: real runner classifies withheld CLI stderr and parsed error events without leaking raw text", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-cli-quota-"));
  const cappedPath = join(dir, "capped-providers.json");
  const capOpts = {
    disabledProviders: [],
    cappedProvidersPath: cappedPath,
    useDiskCaps: true,
    guestCliVersion: () => "codex-cli 0.177.3",
    usageProviders: [usageAt("codex", 98), usageAt("claude", 98), usageAt("antigravity-cli", 98)],
    now: NOW,
  };
  try {
    await withFakeHome(dir, async () => {
      // 1) Claude non-zero exit with real captured stderr wording + secret sentinel.
      const claudeErr = await runGuestSeat(
        { provider: "claude", model: "claude-sonnet-5-5" },
        {
          prompt: "hello",
          capOpts: withLastQuota(capOpts),
          baseHome: dir,
          spawnImpl: fakeCliSpawn(() => ({ code: 1, stderr: `${CLAUDE_SAMPLE} ${SECRET_SENTINEL}` })),
        },
      );
      assert.equal(claudeErr.ok, false);
      assert.equal(claudeErr.errorCode, GUEST_QUOTA_EXHAUSTED_CODE);
      assert.equal(claudeErr.error, GUEST_QUOTA_EXHAUSTED_ERROR);
      assert.doesNotMatch(JSON.stringify(claudeErr), new RegExp(SECRET_SENTINEL));
      assert.doesNotMatch(claudeErr.error, /hit your limit|5pm/i);

      // 2) Claude exit 0 JSON is_error:true subtype:"success" (runner/adapters/claude.mjs path).
      const claudeJsonErr = await runGuestSeat(
        { provider: "claude", model: "claude-sonnet-5-5" },
        {
          prompt: "hello",
          capOpts: withLastQuota(capOpts),
          baseHome: dir,
          spawnImpl: fakeCliSpawn(() => ({
            code: 0,
            stdout: JSON.stringify({ type: "result", is_error: true, subtype: "success", result: `${CLAUDE_SAMPLE} ${SECRET_SENTINEL}` }),
          })),
        },
      );
      assert.equal(claudeJsonErr.ok, false);
      assert.equal(claudeJsonErr.errorCode, GUEST_QUOTA_EXHAUSTED_CODE);
      assert.equal(claudeJsonErr.error, GUEST_QUOTA_EXHAUSTED_ERROR);
      assert.doesNotMatch(JSON.stringify(claudeJsonErr), new RegExp(SECRET_SENTINEL));

      // 3) Claude task error (error_during_execution) is NOT quota exhaustion even if text matches.
      const claudeTaskErr = await runGuestSeat(
        { provider: "claude", model: "claude-sonnet-5-5" },
        {
          prompt: "hello",
          capOpts: withLastQuota(capOpts),
          baseHome: dir,
          spawnImpl: fakeCliSpawn(() => ({
            code: 0,
            stdout: JSON.stringify({ type: "result", is_error: true, subtype: "error_during_execution", result: CLAUDE_SAMPLE }),
          })),
        },
      );
      assert.equal(claudeTaskErr.ok, true, "raw error text returned to caller for non-quota error");
      assert.equal(claudeTaskErr.errorCode, undefined);

      // 4) Normal answer quoting the Claude limit wording is NOT classified as exhaustion.
      const claudeQuote = await runGuestSeat(
        { provider: "claude", model: "claude-sonnet-5-5" },
        {
          prompt: CLAUDE_SAMPLE,
          capOpts: withLastQuota(capOpts),
          baseHome: dir,
          spawnImpl: fakeCliSpawn(() => ({
            code: 0,
            stdout: JSON.stringify({ type: "result", is_error: false, subtype: "success", result: `The doc says: ${CLAUDE_SAMPLE}` }),
          })),
        },
      );
      assert.equal(claudeQuote.ok, true);
      assert.equal(claudeQuote.errorCode, undefined);

      // 5) Gemini/agy non-zero exit with captured individual quota wording + reset duration.
      const agyErr = await runGuestSeat(
        { provider: "antigravity-cli", model: "gemini-4-neon" },
        {
          prompt: "hello",
          capOpts: withLastQuota(capOpts),
          baseHome: dir,
          spawnImpl: fakeCliSpawn(() => ({ code: 1, stderr: `${AGY_INDIVIDUAL_SAMPLE} ${SECRET_SENTINEL}` })),
        },
      );
      assert.equal(agyErr.ok, false);
      assert.equal(agyErr.errorCode, GUEST_QUOTA_EXHAUSTED_CODE);
      assert.equal(agyErr.error, GUEST_QUOTA_EXHAUSTED_ERROR);
      assert.equal(agyErr.quotaTtlMs, (10 * 3600 + 39 * 60 + 9) * 1000);
      assert.doesNotMatch(JSON.stringify(agyErr), new RegExp(SECRET_SENTINEL));

      // 6) Gemini/agy exit 0 stream-json ERROR result.
      const gemStreamErr = await runGuestSeat(
        { provider: "antigravity-cli", model: "gemini-4-neon" },
        {
          prompt: "hello",
          capOpts: withLastQuota(capOpts),
          baseHome: dir,
          spawnImpl: fakeCliSpawn(() => ({
            code: 0,
            stdout: JSON.stringify({ event: "result", result: { status: "ERROR", error: `${GEMINI_CAPACITY_SAMPLE} ${SECRET_SENTINEL}` } }) + "\n",
          })),
        },
      );
      assert.equal(gemStreamErr.ok, false);
      assert.equal(gemStreamErr.errorCode, GUEST_QUOTA_EXHAUSTED_CODE);
      assert.equal(gemStreamErr.error, GUEST_QUOTA_EXHAUSTED_ERROR);
      assert.equal(gemStreamErr.quotaTtlMs, (2 * 3600 + 15 * 60) * 1000);
      assert.doesNotMatch(JSON.stringify(gemStreamErr), new RegExp(SECRET_SENTINEL));

      // 7) Codex (PLACEHOLDER wording: no captured real Codex sample in repo) stderr exit.
      const codexErr = await runGuestSeat(
        { provider: "codex", model: "gpt-6.2-sol" },
        {
          prompt: "hello",
          capOpts: withLastQuota(capOpts),
          baseHome: dir,
          spawnImpl: fakeCliSpawn(() => ({ code: 1, stderr: `${CODEX_PLACEHOLDER} ${SECRET_SENTINEL}` })),
        },
      );
      assert.equal(codexErr.ok, false);
      assert.equal(codexErr.errorCode, GUEST_QUOTA_EXHAUSTED_CODE);
      assert.equal(codexErr.error, GUEST_QUOTA_EXHAUSTED_ERROR);
      assert.doesNotMatch(JSON.stringify(codexErr), new RegExp(SECRET_SENTINEL));

      // 8) Codex exit 0 codex-jsonl turn.failed error event.
      const codexEventErr = await runGuestSeat(
        { provider: "codex", model: "gpt-6.2-sol" },
        {
          prompt: "hello",
          capOpts: withLastQuota(capOpts),
          baseHome: dir,
          spawnImpl: fakeCliSpawn(() => ({
            code: 0,
            stdout: JSON.stringify({ type: "turn.failed", error: { message: `${CODEX_PLACEHOLDER} ${SECRET_SENTINEL}` } }) + "\n",
          })),
        },
      );
      assert.equal(codexEventErr.ok, false);
      assert.equal(codexEventErr.errorCode, GUEST_QUOTA_EXHAUSTED_CODE);
      assert.equal(codexEventErr.error, GUEST_QUOTA_EXHAUSTED_ERROR);
      assert.doesNotMatch(JSON.stringify(codexEventErr), new RegExp(SECRET_SENTINEL));

      // 9) Codex item.type:"error" notice quoting placeholder + normal answer + turn.completed is NOT exhaustion.
      const codexNotice = await runGuestSeat(
        { provider: "codex", model: "gpt-6.2-sol" },
        {
          prompt: CODEX_PLACEHOLDER,
          capOpts: withLastQuota(capOpts),
          baseHome: dir,
          spawnImpl: fakeCliSpawn(() => ({
            code: 0,
            stdout: [
              JSON.stringify({ type: "item.completed", item: { id: "i0", type: "error", message: CODEX_PLACEHOLDER } }),
              JSON.stringify({ type: "item.completed", item: { id: "i1", type: "agent_message", text: `Quoted: ${CODEX_PLACEHOLDER}` } }),
              JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } }),
            ].join("\n"),
          })),
        },
      );
      assert.equal(codexNotice.ok, true);
      assert.equal(codexNotice.errorCode, undefined);

      // 10) Prompt quoting a quota wall on an unrelated CLI failure writes no code.
      const promptQuote = await runGuestSeat(
        { provider: "claude", model: "claude-sonnet-5-5" },
        {
          prompt: CLAUDE_SAMPLE,
          capOpts: withLastQuota(capOpts),
          baseHome: dir,
          spawnImpl: fakeCliSpawn(() => ({ code: 2, stderr: "unrelated crash" })),
        },
      );
      assert.equal(promptQuote.ok, false);
      assert.equal(promptQuote.errorCode, undefined);
      assert.equal(promptQuote.error, "guest CLI exited with code 2");

      // 11) Transient rate limits ("429", "rate limit exceeded", "Codex rate limit exceeded") are NOT plan exhaustion.
      for (const msg of ["429", "HTTP 429", "rate limit exceeded", "Codex rate limit exceeded"]) {
        const rate = await runGuestSeat(
          { provider: "codex", model: "gpt-6.2-sol" },
          {
            prompt: "hi",
            capOpts: withLastQuota(capOpts),
            baseHome: dir,
            spawnImpl: fakeCliSpawn(() => ({ code: 1, stderr: msg })),
          },
        );
        assert.equal(rate.ok, false, msg);
        assert.equal(rate.errorCode, undefined, `${msg} must not set errorCode`);
        assert.equal(rate.error, "guest CLI exited with code 1", `${msg} must not leak stderr`);
      }
      assert.deepEqual(readCappedProviders({ cappedProvidersPath: cappedPath, useDiskCaps: true, now: NOW }), {});
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Part A: mid-round quota refusal through real runner marks provider capped and finishes round (including last seat)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-conf-mid-"));
  const cappedPath = join(dir, "capped-providers.json");
  try {
    const capOpts = {
      disabledProviders: [],
      cappedProvidersPath: cappedPath,
      useDiskCaps: true,
      guestCliVersion: () => "codex-cli 0.177.3",
      usageProviders: [usageAt("codex", 98), usageAt("claude", 40)],
      now: NOW,
    };
    const allSeats = guestSeats(withLastQuota(capOpts));
    const codexSeat = find(allSeats, "gpt-6.2-sol");
    const claudeSeat = find(allSeats, "claude-sonnet-5-5");
    assert.equal(codexSeat.available, true);
    assert.equal(codexSeat.almostUsedUp, true);

    const runRealGuest = (spawnImpl) => ({ prompt, seat, timeoutMs, signal, baseHome, capOpts: cOpts, teamId, laneId }) =>
      runGuestSeat(seat, { prompt, spawnImpl, timeoutMs, signal, baseHome, capOpts: cOpts, teamId, laneId });

    // 1) Middle seat hits quota mid-round (stderr): round finishes with the finalizer's slate.
    const roomSvc = createConferenceRoom({
      baseHome: dir,
      capOpts,
      runGuest: runRealGuest(fakeCliSpawn(({ cmd }) => {
        if (cmd === "codex") return { code: 1, stderr: `${CODEX_PLACEHOLDER} ${SECRET_SENTINEL}` };
        return { code: 0, stdout: JSON.stringify({ type: "result", is_error: false, result: "Claude answer\n\n```slate\nFinal outcome\n```" }) };
      })),
    });
    const room = await roomSvc.create({ title: "Mid-round", squad: "alpha", lineup: [codexSeat, claudeSeat] });
    const { room: done, round: r1 } = await roomSvc.round(room.id, { message: "Discuss" });
    assert.equal(r1.status, "done");
    assert.equal(r1.replies[0].status, "error");
    assert.equal(r1.replies[0].quotaExhausted, true);
    assert.equal(r1.replies[0].error, GUEST_QUOTA_EXHAUSTED_ERROR);
    assert.equal(r1.replies[1].status, "ok");
    assert.equal(done.slate, "Final outcome");
    assert.doesNotMatch(JSON.stringify(done), new RegExp(SECRET_SENTINEL));
    const capsAfter = readCappedProviders({ cappedProvidersPath: cappedPath, useDiskCaps: true, now: NOW });
    assert.ok(capsAfter.codex, "codex should be marked capped after mid-round quota refusal");
    assert.equal(find(guestSeats(withLastQuota(capOpts)), "gpt-6.2-sol").available, false, "codex now shows unavailable");

    // 2) Last seat (finalizer) hits quota mid-round (turn.failed event): round still ends cleanly, flags slate.
    const cappedPath2 = join(dir, "capped-providers-2.json");
    const capOpts2 = { ...capOpts, cappedProvidersPath: cappedPath2 };
    const roomSvc2 = createConferenceRoom({
      baseHome: dir,
      capOpts: capOpts2,
      runGuest: runRealGuest(fakeCliSpawn(({ cmd }) => {
        if (cmd === "codex") {
          return { code: 0, stdout: JSON.stringify({ type: "turn.failed", error: { message: `${CODEX_PLACEHOLDER} ${SECRET_SENTINEL}` } }) + "\n" };
        }
        return { code: 0, stdout: JSON.stringify({ type: "result", is_error: false, result: "Claude opinion" }) };
      })),
    });
    const room2 = await roomSvc2.create({ title: "Last-seat", squad: "alpha", lineup: [claudeSeat, codexSeat] });
    const { room: done2, round: r2 } = await roomSvc2.round(room2.id, { message: "Finish" });
    assert.equal(r2.status, "error", "round reports the finalizer quota refusal");
    assert.equal(r2.replies[0].status, "ok");
    assert.equal(r2.replies[1].status, "error");
    assert.equal(r2.replies[1].quotaExhausted, true);
    assert.equal(r2.replies[1].error, GUEST_QUOTA_EXHAUSTED_ERROR);
    assert.equal(done2.slateFlagged, true);
    assert.equal(r2.slateParseOk, false);
    const capsAfter2 = readCappedProviders({ cappedProvidersPath: cappedPath2, useDiskCaps: true, now: NOW });
    assert.ok(capsAfter2.codex, "finalizer codex should be marked capped after quota refusal");

    // Verify raw error text is NOT leaked into capped-providers.json or room record.
    const rawCap = readFileSync(cappedPath2, "utf8");
    assert.doesNotMatch(rawCap, /Upgrade to Pro|SK_LIVE_DO_NOT_LEAK_9911/);
    assert.doesNotMatch(JSON.stringify(done2), new RegExp(SECRET_SENTINEL));

    // 3) Transient 429 / rate limit in a conference round writes NO cap and does NOT set quotaExhausted.
    const cappedPath3 = join(dir, "capped-providers-3.json");
    const capOpts3 = { ...capOpts, cappedProvidersPath: cappedPath3 };
    const roomSvc3 = createConferenceRoom({
      baseHome: dir,
      capOpts: capOpts3,
      runGuest: runRealGuest(fakeCliSpawn(({ cmd }) => {
        if (cmd === "codex") return { code: 1, stderr: "429 rate limit exceeded" };
        return { code: 0, stdout: JSON.stringify({ type: "result", is_error: false, result: "Claude opinion\n\n```slate\nOK\n```" }) };
      })),
    });
    const room3 = await roomSvc3.create({ title: "Transient-429", squad: "alpha", lineup: [codexSeat, claudeSeat] });
    const { round: r3 } = await roomSvc3.round(room3.id, { message: "Discuss" });
    assert.equal(r3.status, "done");
    assert.equal(r3.replies[0].status, "error");
    assert.equal(r3.replies[0].quotaExhausted, undefined);
    assert.equal(r3.replies[0].error, "guest CLI exited with code 1");
    assert.deepEqual(readCappedProviders({ cappedProvidersPath: cappedPath3, useDiskCaps: true, now: NOW }), {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Part A: Council Ask through real runner records quotaExhausted and cap, and ignores transient 429", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-council-mid-"));
  const cappedPath = join(dir, "capped-providers.json");
  try {
    const capOpts = {
      disabledProviders: [],
      cappedProvidersPath: cappedPath,
      useDiskCaps: true,
      guestCliVersion: () => "codex-cli 0.177.3",
      usageProviders: [usageAt("codex", 99), usageAt("claude", 99)],
      now: NOW,
    };
    const teams = [{ id: "alpha", name: "Alpha", lanes: [{ id: "alpha", name: "Alpha", hub: true }] }];
    const agents = [{ id: "rn-riffbot", role: "brainstorm", status: "running", cwd: dir, labels: { team: "alpha", lane: "alpha", role: "brainstorm" } }];

    const svc = createCouncilAsk({
      baseHome: dir,
      capOpts,
      spawnImpl: fakeCliSpawn(() => ({ code: 1, stderr: `${CLAUDE_SAMPLE} ${SECRET_SENTINEL}` })),
      sendToAgent: async () => {},
    });
    const res = await svc.ask({ agentId: "rn-riffbot", guest: { provider: "claude", model: "claude-sonnet-5-5" }, packet: "hi", question: "q" }, { agents, teams });
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, false);
    assert.equal(res.body.ask.status, "error");
    assert.equal(res.body.ask.quotaExhausted, true);
    assert.equal(res.body.ask.error, GUEST_QUOTA_EXHAUSTED_ERROR);
    assert.doesNotMatch(JSON.stringify(res.body.ask), new RegExp(SECRET_SENTINEL));
    assert.ok(readCappedProviders({ cappedProvidersPath: cappedPath, useDiskCaps: true, now: NOW }).claude);
    assert.doesNotMatch(readFileSync(cappedPath, "utf8"), /hit your limit|SK_LIVE_DO_NOT_LEAK_9911/);

    const cappedPath2 = join(dir, "capped-providers-429.json");
    const svc429 = createCouncilAsk({
      baseHome: dir,
      capOpts: { ...capOpts, cappedProvidersPath: cappedPath2 },
      spawnImpl: fakeCliSpawn(() => ({ code: 1, stderr: "429 rate limit exceeded" })),
      sendToAgent: async () => {},
    });
    const r429 = await svc429.ask({ agentId: "rn-riffbot", guest: { provider: "codex", model: "gpt-6.2-sol" }, packet: "hi", question: "q" }, { agents, teams });
    assert.equal(r429.status, 200);
    assert.equal(r429.body.ok, false);
    assert.equal(r429.body.ask.status, "error");
    assert.equal(r429.body.ask.quotaExhausted, undefined);
    assert.equal(r429.body.ask.error, "guest CLI exited with code 1");
    assert.deepEqual(readCappedProviders({ cappedProvidersPath: cappedPath2, useDiskCaps: true, now: NOW }), {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Part A: missing CLI binary is distinct from unreadable so transient auto-recheck skips it", () => {
  clearGuestCliVersionCache();
  const emptyBin = mkdtempSync(join(tmpdir(), "vs-no-bin-"));
  try {
    const seat = find(guestSeats(withLastQuota({
      disabledProviders: [],
      cappedProviders: {},
      ignoreDiskCaps: true,
      guestCliEnv: { PATH: emptyBin },
      now: NOW,
    })), "gpt-6.2-sol");
    assert.equal(seat.available, false);
    assert.match(seat.reason, /is not installed/);
    assert.equal(isTransientSeatCheckFailure(seat), false);
    assert.equal(plainSeatReason(seat.reason), "its app is not installed");
  } finally {
    clearGuestCliVersionCache();
    rmSync(emptyBin, { recursive: true, force: true });
  }
});

test("M1: stderr is classified line-by-line newest-first, never as a joined block or stale retry fragment", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-m1-lines-"));
  const cappedPath = join(dir, "capped-providers.json");
  const capOpts = {
    disabledProviders: [],
    cappedProvidersPath: cappedPath,
    useDiskCaps: true,
    guestCliVersion: () => "codex-cli 0.177.3",
    usageProviders: [usageAt("codex", 98), usageAt("claude", 98), usageAt("antigravity-cli", 98)],
    now: NOW,
  };
  const notExhaustedCases = [
    ["codex", "gpt-6.2-sol", "note: upgrade to 0.180\nerror: 429 Too Many Requests"],
    ["claude", "claude-sonnet-5-5", "stream error: 429; retrying\nThe daily summary job failed"],
    [
      "antigravity-cli",
      "gemini-4-neon",
      [
        "{",
        '  "error": {',
        '    "code": 429,',
        '    "message": "Resource has been exhausted (e.g. check quota).",',
        '    "status": "RESOURCE_EXHAUSTED"',
        "  }",
        "}",
        "Error: read ECONNRESET",
      ].join("\n"),
    ],
    // Long stderr: older quota line followed by newer transient 429 must not cap.
    [
      "codex",
      "gpt-6.2-sol",
      `${CODEX_PLACEHOLDER}\n${"debug line padding\n".repeat(30)}error: 429 Too Many Requests`,
    ],
  ];
  try {
    await withFakeHome(dir, async () => {
      for (const [provider, model, stderr] of notExhaustedCases) {
        if (stderr.length <= 400) {
          assert.equal(classifyGuestQuotaError(provider, stderr), null, `direct classify not exhausted: ${provider}`);
        }
        const res = await runGuestSeat(
          { provider, model },
          {
            prompt: "hello",
            capOpts: withLastQuota(capOpts),
            baseHome: dir,
            spawnImpl: fakeCliSpawn(() => ({ code: 1, stderr })),
          },
        );
        assert.equal(res.ok, false, provider);
        assert.equal(res.errorCode, undefined, `${provider} must not classify as quota-exhausted`);
        assert.equal(res.error, "guest CLI exited with code 1", `${provider} must withhold raw stderr`);
      }

      // Long stderr: older transient 429 followed by newer Gemini TerminalQuotaError MUST classify as exhausted.
      const gemLong = await runGuestSeat(
        { provider: "antigravity-cli", model: "gemini-4-neon" },
        {
          prompt: "hello",
          capOpts: withLastQuota(capOpts),
          baseHome: dir,
          spawnImpl: fakeCliSpawn(() => ({
            code: 1,
            stderr: `error: 429 Too Many Requests\n${"debug line padding\n".repeat(30)}TerminalQuotaError: quota exhausted`,
          })),
        },
      );
      assert.equal(gemLong.ok, false);
      assert.equal(gemLong.errorCode, GUEST_QUOTA_EXHAUSTED_CODE);
      assert.equal(gemLong.error, GUEST_QUOTA_EXHAUSTED_ERROR);

      // Direct checks keep real wordings passing for Claude, Codex, Gemini TerminalQuotaError, Grok.
      assert.equal(classifyGuestQuotaError("claude", CLAUDE_SAMPLE)?.code, GUEST_QUOTA_EXHAUSTED_CODE);
      assert.equal(classifyGuestQuotaError("codex", CODEX_PLACEHOLDER)?.code, GUEST_QUOTA_EXHAUSTED_CODE);
      assert.equal(classifyGuestQuotaError("antigravity-cli", "TerminalQuotaError: exhausted")?.code, GUEST_QUOTA_EXHAUSTED_CODE);
      assert.equal(classifyGuestQuotaError("grok-sub", "You've hit the weekly limit")?.code, GUEST_QUOTA_EXHAUSTED_CODE);
      assert.deepEqual(readCappedProviders({ cappedProvidersPath: cappedPath, useDiskCaps: true, now: NOW }), {});
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("L1: CLI stderr keeps the last 4 KB (not the first) for classification", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-l1-tail-"));
  const cappedPath = join(dir, "capped-providers.json");
  const capOpts = {
    disabledProviders: [],
    cappedProvidersPath: cappedPath,
    useDiskCaps: true,
    guestCliVersion: () => "codex-cli 0.177.3",
    usageProviders: [usageAt("claude", 98)],
    now: NOW,
  };
  try {
    await withFakeHome(dir, async () => {
      const preamble = `${"warning: verbose startup line\n".repeat(200)}`; // > 5 KB
      assert.ok(Buffer.byteLength(preamble) > 4096);
      const lateHit = await runGuestSeat(
        { provider: "claude", model: "claude-sonnet-5-5" },
        {
          prompt: "hello",
          capOpts: withLastQuota(capOpts),
          baseHome: dir,
          spawnImpl: fakeCliSpawn(() => ({ code: 1, stderr: `${preamble}${CLAUDE_SAMPLE} ${SECRET_SENTINEL}` })),
        },
      );
      assert.equal(lateHit.ok, false);
      assert.equal(lateHit.errorCode, GUEST_QUOTA_EXHAUSTED_CODE);
      assert.equal(lateHit.error, GUEST_QUOTA_EXHAUSTED_ERROR);
      assert.doesNotMatch(JSON.stringify(lateHit), new RegExp(SECRET_SENTINEL));

      const oldHitEvicted = await runGuestSeat(
        { provider: "claude", model: "claude-sonnet-5-5" },
        {
          prompt: "hello",
          capOpts: withLastQuota(capOpts),
          baseHome: dir,
          spawnImpl: fakeCliSpawn(() => ({ code: 1, stderr: `${CLAUDE_SAMPLE}\n${preamble}unrelated failure` })),
        },
      );
      assert.equal(oldHitEvicted.ok, false);
      assert.equal(oldHitEvicted.errorCode, undefined);
      assert.equal(oldHitEvicted.error, "guest CLI exited with code 1");
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("L3: recordGuestQuotaRefusal keeps fault family scope and unconfirmed-balance policy", () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-l3-policy-"));
  const cappedPath = join(dir, "capped-providers.json");
  const capOpts = { cappedProvidersPath: cappedPath, useDiskCaps: true, now: NOW };
  try {
    // 1) Notice belonging to another family must NOT classify or cap this seat's family.
    const claudeSeat = { provider: "claude", model: "claude-sonnet-5-5" };
    const codexSeat = { provider: "codex", model: "gpt-6.2-sol" };
    assert.equal(classifyGuestQuotaError("claude", "⚠ Third-party quota reached. Please switch to Gemini models. Resets in 3h."), null);
    assert.equal(recordGuestQuotaRefusal(claudeSeat, "⚠ Third-party quota reached. Please switch to Gemini models. Resets in 3h.", { capOpts }), false);
    assert.equal(recordGuestQuotaRefusal(codexSeat, CLAUDE_SAMPLE, { capOpts }), false);
    assert.equal(recordGuestQuotaRefusal(claudeSeat, "You've hit the weekly limit", { capOpts }), false);
    assert.equal(
      recordGuestQuotaRefusal(claudeSeat, GUEST_QUOTA_EXHAUSTED_ERROR, {
        capOpts,
        errorCode: GUEST_QUOTA_EXHAUSTED_CODE,
        quotaFamilies: ["antigravity-cli", "agy-claude"],
      }),
      false,
    );
    assert.deepEqual(readCappedProviders({ cappedProvidersPath: cappedPath, useDiskCaps: true, now: NOW }), {});

    // 2) Balance fault keeps unconfirmed-balance policy (10 min cap, unconfirmed reason), not 30-min quota cap.
    const hit = classifyGuestQuotaError("codex", `credit balance is too low ${SECRET_SENTINEL}`);
    assert.equal(hit?.code, GUEST_QUOTA_EXHAUSTED_CODE);
    assert.equal(hit?.faultKind, "balance");
    assert.equal(hit?.ttlMs, null);
    assert.equal(
      recordGuestQuotaRefusal(codexSeat, `credit balance is too low ${SECRET_SENTINEL}`, { capOpts }),
      true,
    );
    const caps = readCappedProviders({ cappedProvidersPath: cappedPath, useDiskCaps: true, now: NOW });
    assert.ok(caps.codex, "codex capped");
    assert.equal(caps.codex.resetsAt, NOW + BALANCE_FIRST_TTL_MS, "unconfirmed balance cap is 10 min, not 30 min");
    assert.match(caps.codex.reason, /^insufficient balance \(unconfirmed\):/);
    assert.doesNotMatch(caps.codex.reason, new RegExp(SECRET_SENTINEL));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("classifier stays conservative: skips JSON property lines, stops at connection drops, rejects transient Gemini regressions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-review-lows-"));
  const cappedPath = join(dir, "capped-providers.json");
  const capOpts = {
    disabledProviders: [],
    cappedProvidersPath: cappedPath,
    useDiskCaps: true,
    guestCliVersion: () => "codex-cli 0.177.3",
    usageProviders: [usageAt("antigravity-cli", 98), usageAt("claude", 98), usageAt("codex", 98)],
    now: NOW,
  };
  const prettyDailyQuota = [
    "{",
    '  "error": {',
    '    "code": 429,',
    '    "message": "Quota exceeded for quota metric \'Generate Content API requests per day\' of service \'generativelanguage.googleapis.com\'.",',
    '    "status": "RESOURCE_EXHAUSTED"',
    "  }",
    "}",
  ].join("\n");
  const prettyGeneric429 = [
    "{",
    '  "error": {',
    '    "code": 429,',
    '    "message": "Resource has been exhausted (e.g. check quota).",',
    '    "status": "RESOURCE_EXHAUSTED"',
    "  }",
    "}",
  ].join("\n");
  const prettyRetryMetric = [
    "{",
    '  "error": {',
    '    "code": 429,',
    '    "message": "Quota exceeded for quota metric \'Generate Content API requests per day\', retrying in 5s",',
    '    "status": "RESOURCE_EXHAUSTED"',
    "  }",
    "}",
  ].join("\n");

  const agyRegressions = [
    ["a: 429 retry GaxiosError + RESOURCE_EXHAUSTED + ECONNRESET", [
      "Attempt 1 failed with status 429. Retrying with backoff... GaxiosError: x",
      "  status: 'RESOURCE_EXHAUSTED'",
      "}",
      "Error: read ECONNRESET",
    ].join("\n")],
    ["b: RESOURCE_EXHAUSTED + ECONNRESET", [
      "RESOURCE_EXHAUSTED",
      "Error: read ECONNRESET",
    ].join("\n")],
    ["c: exhausted capacity + fallback + socket hang up", [
      "You have exhausted your capacity on this model.",
      "Switching to fallback model",
      "Error: socket hang up",
    ].join("\n")],
    ["d: 429 retry JSON per-minute quota + fetch failed", [
      "Attempt 1 failed with status 429. Retrying with backoff...",
      "{",
      '"message": "Quota exceeded for quota metric \'Generate Content API requests per minute\',',
      "}",
      "Error: fetch failed",
    ].join("\n")],
    ["d: 429 retry JSON per-minute quota + ECONNRESET", [
      "Attempt 1 failed with status 429. Retrying with backoff...",
      "{",
      '"message": "Quota exceeded for quota metric \'Generate Content API requests per minute\',',
      "}",
      "Error: read ECONNRESET",
    ].join("\n")],
  ];

  try {
    await withFakeHome(dir, async () => {
      // 1) Regression cases for antigravity-cli must all stay NOT exhausted.
      for (const [label, stderr] of [
        ...agyRegressions,
        ["pretty daily quota JSON message skipped", prettyDailyQuota],
        ["generic 429 json", prettyGeneric429],
        ["generic 429 json + ECONNRESET", `${prettyGeneric429}\nError: read ECONNRESET`],
        ["retry inside message", prettyRetryMetric],
        ["daily quota followed by retrying", `${prettyDailyQuota}\nRetrying in 2s (attempt 1/3)`],
        ["daily quota followed by 429", `${prettyDailyQuota}\nerror: 429 Too Many Requests`],
        ["429 followed by socket hang up", "error: 429 Too Many Requests\nsocket hang up"],
        ["daily quota followed by ECONNREFUSED", `${prettyDailyQuota}\nError: connect ECONNREFUSED`],
        ["other JSON property still skipped", '{\n  "status": "RESOURCE_EXHAUSTED",\n  "note": "Quota exceeded for quota metric foo"\n}'],
      ]) {
        assert.equal(classifyGuestQuotaError("antigravity-cli", stderr), null, `direct must stay null: ${label}`);
        const res = await runGuestSeat(
          { provider: "antigravity-cli", model: "gemini-4-neon" },
          {
            prompt: "hello",
            capOpts: withLastQuota(capOpts),
            baseHome: dir,
            spawnImpl: fakeCliSpawn(() => ({ code: 1, stderr })),
          },
        );
        assert.equal(res.errorCode, undefined, `runGuestSeat must stay non-quota: ${label}`);
      }

      // 2) Confirmed usage-limit lines followed by connection drops stop at the drop (stay NOT exhausted).
      for (const [provider, model, stderr] of [
        ["claude", "claude-sonnet-5-5", `${CLAUDE_SAMPLE}\nsocket hang up`],
        ["codex", "gpt-6.2-sol", `${CODEX_PLACEHOLDER}\nError: read ECONNRESET`],
        ["antigravity-cli", "gemini-4-neon", `${AGY_INDIVIDUAL_SAMPLE}\nconnection closed`],
        ["antigravity-cli", "gemini-4-neon", `${prettyDailyQuota}\nsocket hang up`],
      ]) {
        assert.equal(classifyGuestQuotaError(provider, stderr), null, `direct drop must stay null: ${provider}`);
        const res = await runGuestSeat(
          { provider, model },
          {
            prompt: "hello",
            capOpts: withLastQuota(capOpts),
            baseHome: dir,
            spawnImpl: fakeCliSpawn(() => ({ code: 1, stderr })),
          },
        );
        assert.equal(res.errorCode, undefined, `runGuestSeat drop must stay non-quota: ${provider}`);
      }
      assert.deepEqual(readCappedProviders({ cappedProvidersPath: cappedPath, useDiskCaps: true, now: NOW }), {});
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
