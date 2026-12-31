import { failedCompactRetry } from "./helpers/compact-retry.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { createLeadHandoffCoordinator, getHandoffPacketPath, handoffPacketIsCurrent } from "../server/lead-handoff.mjs";
import { seedDefaultPack } from "../server/vibesquad-api.mjs";

test("idea-3054: a packet older than the lead's creation counts as missing", () => {
  const dir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "pkt-"));
  try {
    const p = join(dir, "packet.md");
    assert.equal(handoffPacketIsCurrent(p, { createdAt: new Date().toISOString() }), false, "absent");
    writeFileSync(p, "x");
    const old = new Date(Date.now() - 3600_000);
    utimesSync(p, old, old);
    assert.equal(handoffPacketIsCurrent(p, { createdAt: new Date().toISOString() }), false, "stale");
    assert.equal(handoffPacketIsCurrent(p, { createdAt: new Date(Date.now() - 7200_000).toISOString() }), true, "fresh");
    assert.equal(handoffPacketIsCurrent(p, {}), true, "no createdAt");
    assert.equal(handoffPacketIsCurrent(p, { createdAt: "junk" }), true, "bad createdAt");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("idea-3054 L1: an unreadable/missing packet fails closed", () => {
  assert.equal(handoffPacketIsCurrent("/nonexistent/dir/packet.md", {}), false);
});

test("idea-3054 M1: at 250k an idle lead with a predecessor's stale packet prompts first, and rotates only after a fresh packet", async (t) => {
  const dir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "pkt-wired-"));
  const vsHome = join(dir, ".vibesquad");
  const profilesPath = join(vsHome, "profiles.json");
  mkdirSync(join(dir, "docs", "brainstorm"), { recursive: true });
  writeFileSync(join(dir, "docs", "PLAN_LEAD_HANDOFF.md"), "# Plan Lead Handoff\n", "utf8");
  writeFileSync(join(dir, "teams.json"), JSON.stringify({ teams: [{ id: "vibesquad", name: "VibeSquad", lanes: [{ id: "vibesquad", name: "VibeSquad" }], paths: ["VibeSquad"] }] }), "utf8");
  seedDefaultPack(profilesPath);
  const prevHome = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = vsHome;
  t.after(() => {
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME; else process.env.VIBESQUAD_HOME = prevHome;
    rmSync(dir, { recursive: true, force: true });
  });
  const lead = {
    id: "lead-ord1", title: "★ VIBESQUAD ord1", provider: "claude", model: "claude-opus-5-5", cwd: dir, status: "idle",
    createdAt: new Date(Date.now() - 600_000).toISOString(),
    labels: { ...failedCompactRetry, team: "vibesquad", lane: "vibesquad", role: "lead", ord: "1", profile: "Lead" },
  };
  const agents = new Map([[lead.id, lead]]);
  const messages = [];
  const created = [];
  const coordinator = createLeadHandoffCoordinator({
    rootDir: dir, baseHome: vsHome, profilesPath, usageProviders: () => [],
    listAgents: async () => [...agents.values()],
    getAgent: async (id) => agents.get(id) ?? null,
    setLabels: async (id, labels) => { const a = agents.get(id); if (a) a.labels = { ...a.labels, ...labels }; },
    clearLabelsIf: async (id, { labels, ifLabels }) => {
      const a = agents.get(id);
      for (const [k, allowed] of Object.entries(ifLabels)) if (!allowed.includes(String(a.labels?.[k] ?? "").trim())) return { applied: false };
      a.labels = { ...a.labels, ...labels };
      return { applied: true };
    },
    sendMessage: async (id, text) => { messages.push({ id, text }); },
    createAgent: async (p) => {
      const a = { id: `succ-${created.length}`, title: p.title, provider: p.config?.provider, status: "idle", cwd: dir, labels: { ...p.labels } };
      created.push(a);
      agents.set(a.id, a);
      return a;
    },
    deleteHeartbeat: async () => {},
  });
  const packetPath = getHandoffPacketPath("vibesquad", "vibesquad", vsHome);
  mkdirSync(dirname(packetPath), { recursive: true });
  writeFileSync(packetPath, "# predecessor packet\n", "utf8");
  const old = new Date(Date.now() - 3600_000);
  utimesSync(packetPath, old, old);

  const first = await coordinator.evaluateLead(lead, { usedTokens: 250_000 });
  assert.equal(first.stage, "prompt-250", "a predecessor's stale packet does not count");
  assert.equal(created.length, 0);
  assert.equal(messages.length, 1, "the write-handoff prompt went out");

  writeFileSync(packetPath, "# fresh packet\n", "utf8");
  const second = await coordinator.evaluateLead(lead, { usedTokens: 255_000 });
  assert.equal(second.stage, "auto-250");
  assert.equal(second.triggered, true);
  assert.equal(created.length, 1);
});
