import "./setup/hermetic.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CONFERENCE_LAST_QUOTA_FAMILIES,
  isProviderOverQuota,
  quotaHardLine,
  readCappedProviders,
  resolveProfileWithFailover,
} from "../server/provider-failover.mjs";
import { guestSeats, createCouncilAsk, withLastQuota } from "../server/council-ask.mjs";
import { createConferenceRoom } from "../server/conference-room.mjs";
import { shadowSeat } from "../server/shadow-review.mjs";
import { plainReplyError, plainSeatReason } from "../src/conferenceRoomLogic.ts";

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

test("Part A: mid-round quota refusal marks provider capped and finishes round (including last seat)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-conf-mid-"));
  const cappedPath = join(dir, "capped-providers.json");
  try {
    const capOpts = {
      disabledProviders: [],
      cappedProvidersPath: cappedPath,
      useDiskCaps: true,
      guestCliVersion: () => "codex-cli 0.177.3",
      usageProviders: [usageAt("codex", 98), usageAt("claude", 40)],
    };
    const allSeats = guestSeats(withLastQuota(capOpts));
    const codexSeat = find(allSeats, "gpt-6.2-sol");
    const claudeSeat = find(allSeats, "claude-sonnet-5-5");
    assert.equal(codexSeat.available, true);
    assert.equal(codexSeat.almostUsedUp, true);

    // 1) Middle seat hits quota mid-round: round finishes with the finalizer's slate.
    const roomSvc = createConferenceRoom({
      baseHome: dir,
      capOpts,
      runGuest: async ({ seat }) => {
        if (seat.provider === "codex") {
          return { ok: false, error: "You've hit your Codex usage limit. Try again in 2 hours." };
        }
        return { ok: true, text: "Claude answer\n\n```slate\nFinal outcome\n```" };
      },
    });
    const room = await roomSvc.create({ title: "Mid-round", squad: "alpha", lineup: [codexSeat, claudeSeat] });
    const { room: done, round: r1 } = await roomSvc.round(room.id, { message: "Discuss" });
    assert.equal(r1.status, "done");
    assert.equal(r1.replies[0].status, "error");
    assert.equal(r1.replies[0].quotaExhausted, true);
    assert.equal(plainReplyError(r1.replies[0].error), "usage limit reached");
    assert.equal(r1.replies[1].status, "ok");
    assert.equal(done.slate, "Final outcome");
    const capsAfter = readCappedProviders({ cappedProvidersPath: cappedPath, useDiskCaps: true });
    assert.ok(capsAfter.codex, "codex should be marked capped after mid-round quota refusal");
    assert.equal(find(guestSeats(withLastQuota(capOpts)), "gpt-6.2-sol").available, false, "codex now shows unavailable");

    // 2) Last seat (finalizer) hits quota mid-round: round still ends cleanly ("done"), never hangs, flags slate.
    const cappedPath2 = join(dir, "capped-providers-2.json");
    const capOpts2 = { ...capOpts, cappedProvidersPath: cappedPath2 };
    const roomSvc2 = createConferenceRoom({
      baseHome: dir,
      capOpts: capOpts2,
      runGuest: async ({ seat }) => {
        if (seat.provider === "codex") {
          return { ok: false, error: "You've hit your Codex usage limit. Try again in 3 hours." };
        }
        return { ok: true, text: "Claude opinion" };
      },
    });
    const room2 = await roomSvc2.create({ title: "Last-seat", squad: "alpha", lineup: [claudeSeat, codexSeat] });
    const { room: done2, round: r2 } = await roomSvc2.round(room2.id, { message: "Finish" });
    assert.equal(r2.status, "done", "round ends cleanly instead of hanging");
    assert.equal(r2.replies[0].status, "ok");
    assert.equal(r2.replies[1].status, "error");
    assert.equal(r2.replies[1].quotaExhausted, true);
    assert.equal(done2.slateFlagged, true);
    assert.equal(r2.slateParseOk, false);
    const capsAfter2 = readCappedProviders({ cappedProvidersPath: cappedPath2, useDiskCaps: true });
    assert.ok(capsAfter2.codex, "finalizer codex should be marked capped after quota refusal");

    // Verify raw error text is NOT leaked into capped-providers.json (seat: true).
    const rawCap = readFileSync(cappedPath2, "utf8");
    assert.doesNotMatch(rawCap, /Try again in 3 hours/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Part A: Council Ask records quota refusal when guest hits limit", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-council-mid-"));
  const cappedPath = join(dir, "capped-providers.json");
  try {
    const capOpts = {
      disabledProviders: [],
      cappedProvidersPath: cappedPath,
      useDiskCaps: true,
      guestCliVersion: () => "codex-cli 0.177.3",
      usageProviders: [usageAt("codex", 99)],
    };
    const svc = createCouncilAsk({
      baseHome: dir,
      capOpts,
      runGuest: async () => ({ ok: false, error: "You've hit your Codex usage limit. Try again in 1 hour." }),
      sendToAgent: async () => {},
    });
    const teams = [{ id: "alpha", name: "Alpha", lanes: [{ id: "alpha", name: "Alpha", hub: true }] }];
    const agents = [{ id: "rn-riffbot", role: "brainstorm", status: "running", cwd: dir, labels: { team: "alpha", lane: "alpha", role: "brainstorm" } }];
    const res = await svc.ask({ agentId: "rn-riffbot", guest: { provider: "codex", model: "gpt-6.2-sol" }, packet: "hi", question: "q" }, { agents, teams });
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, false);
    assert.equal(res.body.ask.status, "error");
    assert.ok(readCappedProviders({ cappedProvidersPath: cappedPath, useDiskCaps: true }).codex);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
