import "./helpers/clean-env.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AUTO_250_AT_LABEL,
  HARD_300_AT_LABEL,
  TURN_ROTATION_AT_LABEL,
  TURN_ROTATION_LABEL,
  createLeadHandoffCoordinator,
  getHandoffPacketPath,
  resetLeadHandoffState,
} from "../server/lead-handoff.mjs";

const tmp = () => mkdtempSync(path.join(os.tmpdir(), "vs-stale-stamp-"));

function makeEnv(t) {
  resetLeadHandoffState();
  const dir = tmp();
  t.after(() => {
    resetLeadHandoffState();
    rmSync(dir, { recursive: true, force: true });
  });
  const pkt = getHandoffPacketPath("sq", "feat", dir);
  mkdirSync(path.dirname(pkt), { recursive: true });
  writeFileSync(pkt, "# Handoff packet\n", "utf8");
  const profilesPath = path.join(dir, "profiles.json");
  writeFileSync(
    profilesPath,
    JSON.stringify({
      profiles: [{ name: "Lead - Claude", provider: "claude", model: "claude-sonnet-4-6", role: "lead" }],
    }),
    "utf8",
  );
  return { dir, profilesPath };
}

function makeHarness(env, { lead, extraAgents = [], nowRef = { ms: Date.parse("2026-12-26T12:00:00Z") }, ttlMs = 60_000, listThrows = false, onCreate } = {}) {
  const agents = new Map();
  agents.set(lead.id, lead);
  for (const a of extraAgents) agents.set(a.id, a);
  let createCount = 0;

  const coord = createLeadHandoffCoordinator({
    rootDir: env.dir,
    baseHome: env.dir,
    profilesPath: env.profilesPath,
    now: () => nowRef.ms,
    handoffClaimTtlMs: ttlMs,
    listAgents: async () => {
      if (listThrows) throw new Error("runner unavailable");
      return [...agents.values()];
    },
    getAgent: async (id) => agents.get(id) ?? null,
    setLabels: async (id, labels, title) => {
      const a = agents.get(id);
      if (!a) return;
      if (labels) a.labels = { ...a.labels, ...labels };
      if (title) a.title = title;
    },
    clearLabelsIf: async (id, op) => {
      const a = agents.get(id);
      if (!a) return { applied: false };
      if (op.ifArchived !== undefined && Boolean(a.archivedAt) !== op.ifArchived) return { applied: false };
      for (const [k, allowed] of Object.entries(op.ifLabels ?? {})) {
        const cur = String(a.labels?.[k] ?? "").trim();
        if (!allowed.includes(cur)) return { applied: false };
      }
      a.labels = { ...a.labels, ...op.labels };
      return { applied: true };
    },
    createAgent: async (req) => {
      createCount += 1;
      if (onCreate) return await onCreate(req, createCount);
      const created = {
        id: `rn-succ-${createCount}`,
        title: req.title,
        provider: req.provider,
        model: req.model,
        cwd: req.cwd,
        status: "idle",
        labels: { ...req.labels },
      };
      agents.set(created.id, created);
      return created;
    },
    sendMessage: async () => {},
    reownWatches: async () => ({ reowned: [] }),
  });

  return { coord, agents, getCreateCount: () => createCount };
}

test("handoff-stale-stamp: legacy stamp=1 with no successor (crash between stamp and spawn) retries and spawns for hard-300, auto-250, and turn-rotation", async (t) => {
  const cases = [
    { stage: "hard-300", stampKey: "handoff-hard-300", atKey: HARD_300_AT_LABEL, tokens: 310_000, turns: 5 },
    { stage: "auto-250", stampKey: "handoff-auto-250", atKey: AUTO_250_AT_LABEL, tokens: 260_000, turns: 5 },
    { stage: "turn-rotation", stampKey: TURN_ROTATION_LABEL, atKey: TURN_ROTATION_AT_LABEL, tokens: 50_000, turns: 85, turnHandoff: "80" },
  ];

  for (const c of cases) {
    const env = makeEnv(t);
    const lead = {
      id: `rn-lead-${c.stage}`,
      title: "FEAT ord1",
      provider: "claude",
      model: "claude-sonnet-4-6",
      cwd: env.dir,
      status: "idle",
      turns: c.turns,
      usage: { inputTokens: c.tokens, outputTokens: 0 },
      labels: {
        team: "sq",
        lane: "feat",
        role: "lead",
        ord: "1",
        profile: "Lead - Claude",
        "handoff-flagged": "1",
        [c.stampKey]: "1", // left behind by a crash before spawnSuccessor ran
      },
    };
    const { coord, getCreateCount } = makeHarness(env, { lead });
    const prevTurnHandoff = process.env.VS_LEAD_TURN_HANDOFF;
    if (c.turnHandoff !== undefined) process.env.VS_LEAD_TURN_HANDOFF = c.turnHandoff;
    let res;
    try {
      res = await coord.evaluateLead(lead);
    } finally {
      if (c.turnHandoff !== undefined) {
        if (prevTurnHandoff === undefined) delete process.env.VS_LEAD_TURN_HANDOFF;
        else process.env.VS_LEAD_TURN_HANDOFF = prevTurnHandoff;
      }
    }
    assert.equal(res.stage, c.stage, `${c.stage}: stage matches`);
    assert.equal(res.triggered, true, `${c.stage}: stale stamp with no successor must retry and trigger`);
    assert.equal(res.successorId, "rn-succ-1", `${c.stage}: successor created`);
    assert.equal(getCreateCount(), 1, `${c.stage}: exactly one successor created`);
    assert.ok(lead.labels[c.atKey], `${c.stage}: new claim timestamp ${c.atKey} written`);
  }
});

test("handoff-stale-stamp: unexpired claim timestamp holds off (active handoff), then retries once TTL expires with no successor", async (t) => {
  const env = makeEnv(t);
  const t0 = Date.parse("2026-12-26T12:00:00Z");
  const nowRef = { ms: t0 + 15_000 }; // 15s into a 60s TTL
  const lead = {
    id: "rn-lead-ttl",
    title: "FEAT ord1",
    provider: "claude",
    model: "claude-sonnet-4-6",
    cwd: env.dir,
    status: "idle",
    usage: { inputTokens: 315_000, outputTokens: 0 },
    labels: {
      team: "sq",
      lane: "feat",
      role: "lead",
      ord: "1",
      profile: "Lead - Claude",
      "handoff-flagged": "1",
      "handoff-hard-300": "1",
      [HARD_300_AT_LABEL]: new Date(t0).toISOString(),
    },
  };
  const { coord, getCreateCount } = makeHarness(env, { lead, nowRef, ttlMs: 60_000 });

  // Inside TTL: must NOT treat as stale (another process may still be spawning).
  const pending = await coord.evaluateLead(lead);
  assert.equal(pending.stage, "hard-300");
  assert.equal(pending.triggered, false);
  assert.equal(pending.claimPending, true);
  assert.equal(getCreateCount(), 0);
  assert.equal(lead.labels["handoff-hard-300"], "1", "stamp stays intact while claim TTL is open");

  // Past TTL with still no successor: stale stamp is cleared and retry succeeds.
  nowRef.ms = t0 + 61_000;
  const retried = await coord.evaluateLead(lead);
  assert.equal(retried.stage, "hard-300");
  assert.equal(retried.triggered, true);
  assert.equal(retried.successorId, "rn-succ-1");
  assert.equal(getCreateCount(), 1);
});

test("handoff-stale-stamp: live successor or unreadable roster keeps stamp intact and never double-spawns", async (t) => {
  // Case 1: live successor already exists
  {
    const env = makeEnv(t);
    const lead = {
      id: "rn-lead-has-succ",
      title: "FEAT ord1",
      provider: "claude",
      model: "claude-sonnet-4-6",
      cwd: env.dir,
      status: "idle",
      usage: { inputTokens: 320_000, outputTokens: 0 },
      labels: {
        team: "sq",
        lane: "feat",
        role: "lead",
        ord: "1",
        profile: "Lead - Claude",
        "handoff-flagged": "1",
        "handoff-hard-300": "1",
      },
    };
    const liveSucc = {
      id: "rn-succ-live",
      title: "FEAT ord2",
      provider: "claude",
      model: "claude-sonnet-4-6",
      cwd: env.dir,
      status: "running",
      labels: { team: "sq", lane: "feat", role: "lead", ord: "2", "vs.handoff-from": lead.id },
    };
    const { coord, getCreateCount } = makeHarness(env, { lead, extraAgents: [liveSucc] });
    const res = await coord.evaluateLead(lead);
    assert.equal(res.triggered, false);
    assert.equal(res.successorId, liveSucc.id);
    assert.equal(getCreateCount(), 0);
    assert.equal(lead.labels["handoff-hard-300"], "1");
  }

  // Case 2: roster unreadable -> fail closed
  {
    const env = makeEnv(t);
    const lead = {
      id: "rn-lead-unreadable",
      title: "FEAT ord1",
      provider: "claude",
      model: "claude-sonnet-4-6",
      cwd: env.dir,
      status: "idle",
      usage: { inputTokens: 320_000, outputTokens: 0 },
      labels: {
        team: "sq",
        lane: "feat",
        role: "lead",
        ord: "1",
        profile: "Lead - Claude",
        "handoff-flagged": "1",
        "handoff-hard-300": "1",
      },
    };
    const { coord, getCreateCount } = makeHarness(env, { lead, listThrows: true });
    const res = await coord.evaluateLead(lead);
    assert.equal(res.triggered, false);
    assert.equal(getCreateCount(), 0);
    assert.equal(lead.labels["handoff-hard-300"], "1");
  }
});
