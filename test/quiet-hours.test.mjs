// idea-2153: overnight quiet-hours spawn gate (server/quiet-hours.mjs, wired into spawn_worker in server/mcp/tools.mjs).
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { callTool, createContext } from "../server/mcp/tools.mjs";
import { DEFAULT_PACK_PROFILES } from "../server/profiles.mjs";
import {
  QUIET_HOURS_DEFAULTS,
  inQuietWindow,
  normalizeQuietHours,
  parseHHMM,
  quietHoursActive,
  quietHoursRefusal,
  readQuietHoursConfig,
  resetQuietHoursWarnings,
} from "../server/quiet-hours.mjs";
import { verifiedIdentity } from "./helpers/agent-token.mjs";

// hermetic.mjs switches the gate off for the rest of the suite; this file tests it, so it runs with the switch cleared.
delete process.env.VS_QUIET_HOURS;

const at = (iso) => Date.parse(iso);
const DAY = "2026-12-12";
const IN = at(`${DAY}T05:00:00Z`);
const OUT = at(`${DAY}T13:00:00Z`);

function home(settings) {
  const dir = mkdtempSync(join(tmpdir(), "vs-quiet-"));
  if (settings !== undefined) writeFileSync(join(dir, "settings.json"), typeof settings === "string" ? settings : JSON.stringify(settings), "utf8");
  return { dir, env: { VIBESQUAD_HOME: dir }, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}
const refusal = (h, opts) => quietHoursRefusal({ env: h.env, processEnv: {}, warn: () => {}, ...opts });

// ---------------------------------------------------------------- window math
test("default window edges: 03:59Z open, 04:00Z quiet, 11:59Z quiet, 12:00Z open", () => {
  const s = parseHHMM(QUIET_HOURS_DEFAULTS.start);
  const e = parseHHMM(QUIET_HOURS_DEFAULTS.end);
  assert.equal(inQuietWindow(at(`${DAY}T03:59:59Z`), s, e), false);
  assert.equal(inQuietWindow(at(`${DAY}T04:00:00Z`), s, e), true);
  assert.equal(inQuietWindow(at(`${DAY}T11:59:59Z`), s, e), true);
  assert.equal(inQuietWindow(at(`${DAY}T12:00:00Z`), s, e), false);
});

test("start > end wraps past midnight; start == end is an empty window", () => {
  const s = parseHHMM("22:00");
  const e = parseHHMM("06:00");
  assert.equal(inQuietWindow(at(`${DAY}T21:59:00Z`), s, e), false);
  assert.equal(inQuietWindow(at(`${DAY}T22:00:00Z`), s, e), true);
  assert.equal(inQuietWindow(at(`${DAY}T23:59:00Z`), s, e), true);
  assert.equal(inQuietWindow(at(`${DAY}T00:00:00Z`), s, e), true);
  assert.equal(inQuietWindow(at(`${DAY}T05:59:00Z`), s, e), true);
  assert.equal(inQuietWindow(at(`${DAY}T06:00:00Z`), s, e), false);
  assert.equal(inQuietWindow(at(`${DAY}T12:00:00Z`), s, e), false);
  assert.equal(inQuietWindow(at(`${DAY}T05:00:00Z`), 300, 300), false);
});

test("defaults: enabled, 04:00Z-12:00Z, exempt efi, expiry 2026-12-17T13:00Z", () => {
  const { config } = normalizeQuietHours(undefined);
  assert.equal(config.enabled, true);
  assert.equal(config.start, "04:00");
  assert.equal(config.end, "12:00");
  assert.deepEqual(config.exemptSquads, ["efi"]);
  assert.equal(config.untilMs, at("2026-12-17T13:00:00Z"));
  assert.deepEqual(quietHoursActive(config, IN), { active: true, reason: "in-window" });
  assert.equal(quietHoursActive(config, OUT).reason, "outside-window");
});

// ---------------------------------------------------------------- refusal + config
test("no settings.json: defaults refuse a non-exempt Squad in the window, naming ET + UTC window and expiry", () => {
  const h = home();
  try {
    const text = refusal(h, { squad: "merc", nowMs: IN });
    assert.match(text, /^quiet hours 11 PM-7 AM ET \(04:00Z-12:00Z\) until 12-17 8 AM ET \(2026-12-17T13:00Z\): no new spawns for Squad merc; in-flight runs continue/);
    assert.match(text, /settings\.json runner\.quietHours\.enabled=false/);
    assert.equal(refusal(h, { squad: "merc", nowMs: OUT }), "");
    assert.equal(refusal(h, { squad: "merc", nowMs: at(`${DAY}T03:59:00Z`) }), "");
    assert.notEqual(refusal(h, { squad: "merc", nowMs: at(`${DAY}T11:59:00Z`) }), "");
    assert.equal(refusal(h, { squad: "merc", nowMs: at(`${DAY}T12:00:00Z`) }), "");
  } finally { h.cleanup(); }
});

test("ET text follows DST: a summer 04:00Z-12:00Z window reads 12 AM-8 AM ET", () => {
  const h = home({ runner: { quietHours: { until: null } } });
  try {
    const text = refusal(h, { squad: "merc", nowMs: at("2026-07-01T05:00:00Z") });
    assert.match(text, /^quiet hours 12 AM-8 AM ET \(04:00Z-12:00Z\): no new spawns/);
  } finally { h.cleanup(); }
});

test("exempt Squad: default efi (case-insensitive) passes; a configured list replaces the default", () => {
  const h = home();
  try {
    assert.equal(refusal(h, { squad: "efi", nowMs: IN }), "");
    assert.equal(refusal(h, { squad: "EFI", nowMs: IN }), "");
  } finally { h.cleanup(); }
  const h2 = home({ runner: { quietHours: { exemptSquads: ["merc"] } } });
  try {
    assert.equal(refusal(h2, { squad: "merc", nowMs: IN }), "");
    assert.notEqual(refusal(h2, { squad: "efi", nowMs: IN }), "");
  } finally { h2.cleanup(); }
});

test("after expiry the gate is off; until may be moved (extended) or null (no expiry)", () => {
  const h = home();
  try {
    assert.notEqual(refusal(h, { squad: "merc", nowMs: at("2026-12-17T05:00:00Z") }), "");
    assert.equal(refusal(h, { squad: "merc", nowMs: at("2026-12-18T05:00:00Z") }), "");
  } finally { h.cleanup(); }
  const h2 = home({ runner: { quietHours: { until: "2026-12-24T13:00:00Z" } } });
  try {
    assert.match(refusal(h2, { squad: "merc", nowMs: at("2026-12-18T05:00:00Z") }), /until 12-24 8 AM ET/);
    assert.equal(refusal(h2, { squad: "merc", nowMs: at("2026-12-25T05:00:00Z") }), "");
  } finally { h2.cleanup(); }
  const h3 = home({ runner: { quietHours: { until: null } } });
  try {
    assert.notEqual(refusal(h3, { squad: "merc", nowMs: at("2027-03-01T05:00:00Z") }), "");
  } finally { h3.cleanup(); }
});

test("disabled (owner lifts it) and the VS_QUIET_HOURS=off process switch allow", () => {
  const h = home({ runner: { quietHours: { enabled: false } } });
  try {
    assert.equal(refusal(h, { squad: "merc", nowMs: IN }), "");
  } finally { h.cleanup(); }
  const h2 = home();
  try {
    assert.equal(refusal(h2, { squad: "merc", nowMs: IN, processEnv: { VS_QUIET_HOURS: "off" } }), "");
    assert.notEqual(refusal(h2, { squad: "merc", nowMs: IN, processEnv: { VS_QUIET_HOURS: "" } }), "");
  } finally { h2.cleanup(); }
});

test("custom window from settings.json, and other settings.json keys are ignored", () => {
  const h = home({ userName: "x", runner: { providers: {}, quietHours: { start: "22:00", end: "06:00" } } });
  try {
    assert.match(refusal(h, { squad: "merc", nowMs: at(`${DAY}T23:00:00Z`) }), /\(22:00Z-06:00Z\)/);
    assert.equal(refusal(h, { squad: "merc", nowMs: IN.valueOf() + 3 * 3600_000 }), "");
  } finally { h.cleanup(); }
});

test("unreadable config fails open (gate off) with one logged warning per distinct problem", () => {
  resetQuietHoursWarnings();
  const cases = [
    ["{not json", /quiet hours gate OFF \(fail open\)/],
    ["[1,2]", /not a JSON object/],
    [{ runner: "x" }, /runner is not an object/],
    [{ runner: { quietHours: "on" } }, /quietHours must be an object/],
    [{ runner: { quietHours: { start: "25:00" } } }, /quietHours\.start "25:00" is not UTC HH:MM/],
    [{ runner: { quietHours: { enabled: "yes" } } }, /enabled must be true or false/],
    [{ runner: { quietHours: { until: "soon" } } }, /until "soon" is not an ISO date/],
    [{ runner: { quietHours: { exemptSquads: "efi" } } }, /exemptSquads must be an array/],
  ];
  for (const [settings, re] of cases) {
    const h = home(settings);
    try {
      const warnings = [];
      assert.equal(refusal(h, { squad: "merc", nowMs: IN, warn: (m) => warnings.push(m) }), "", String(re));
      assert.equal(warnings.length, 1, String(re));
      assert.match(warnings[0], re);
      assert.equal(readQuietHoursConfig({ env: h.env }).config, null);
      // Same problem again: allowed, not re-logged.
      refusal(h, { squad: "merc", nowMs: IN, warn: (m) => warnings.push(m) });
      assert.equal(warnings.length, 1);
    } finally { h.cleanup(); }
  }
});

test("idea-4046: two bad values that alternate warn once each, not on every flip", () => {
  resetQuietHoursWarnings();
  const h = home({ runner: { quietHours: { start: "25:00" } } });
  const file = join(h.dir, "settings.json");
  const bad = (start) => writeFileSync(file, JSON.stringify({ runner: { quietHours: { start } } }), "utf8");
  try {
    const warnings = [];
    for (const start of ["25:00", "26:00", "25:00", "26:00", "25:00"]) {
      bad(start);
      refusal(h, { squad: "merc", nowMs: IN, warn: (m) => warnings.push(m) });
    }
    assert.equal(warnings.length, 2, warnings.join("\n"));
    // a good read ends the problem: the same breakage later is reported again
    writeFileSync(file, JSON.stringify({ runner: { quietHours: { start: "04:00" } } }), "utf8");
    refusal(h, { squad: "merc", nowMs: IN, warn: (m) => warnings.push(m) });
    bad("25:00");
    refusal(h, { squad: "merc", nowMs: IN, warn: (m) => warnings.push(m) });
    assert.equal(warnings.length, 3);
  } finally { h.cleanup(); }
});

// ---------------------------------------------------------------- spawn_worker integration
const TEAMS = [
  { id: "merc", name: "Merc", paths: ["merc"], lanes: [{ id: "feat", name: "Feat" }, { id: "hub", name: "Hub", hub: true }] },
  { id: "efi", name: "Efi", paths: ["efi"], lanes: [{ id: "game", name: "Game" }] },
];

function toolCtx(h, identity, { now = IN } = {}) {
  const creates = [];
  const warnings = [];
  let n = 0;
  const backend = {
    createAgent: async (req) => {
      creates.push(req);
      return { id: `rn-w${++n}`, title: req.config.title };
    },
    sendAgentPrompt: async () => {},
    fetchAgents: async () => ({ entries: [] }),
  };
  const ids = identity?.agentId ? verifiedIdentity(identity, { backend, teams: TEAMS }) : { identity: identity ?? {} };
  const ctx = createContext({
    env: h.env,
    ...ids,
    cwd: h.dir,
    teams: TEAMS,
    loadProfiles: async () => DEFAULT_PACK_PROFILES,
    readCaps: async () => ({}),
    withBackend: async (_o, fn) => fn(backend),
    findLiveLeads: async () => [],
    writeLog: async () => {},
  });
  ctx.now = () => now;
  ctx.quietHoursWarn = (m) => warnings.push(m);
  return { ctx, creates, warnings };
}
const laneLead = { agentId: "rn-lead", team: "merc", lane: "feat", role: "lead" };

test("spawn_worker: a lane lead's Implement and Review spawns are refused in the window, allowed at 12:00Z", async () => {
  const h = home();
  try {
    const { ctx, creates } = toolCtx(h, laneLead);
    for (const profile of ["Implement", "Review"]) {
      await assert.rejects(callTool(ctx, "spawn_worker", { profile, prompt: "go", title: `w ${profile}` }), (e) => {
        assert.equal(e.code, "QUIET_HOURS");
        assert.match(e.message, /quiet hours 11 PM-7 AM ET \(04:00Z-12:00Z\) until 12-17 .*Squad merc; in-flight runs continue/);
        return true;
      });
    }
    assert.equal(creates.length, 0);
    const open = toolCtx(h, laneLead, { now: at(`${DAY}T12:00:00Z`) });
    await callTool(open.ctx, "spawn_worker", { profile: "Implement", prompt: "go", title: "w" });
    assert.equal(open.creates.length, 1);
  } finally { h.cleanup(); }
});

test("spawn_worker: exempt Squad lead, owner shell, hub Overlord and hub Buddy spawn in the window", async () => {
  const h = home();
  try {
    const efi = toolCtx(h, { agentId: "rn-efi-lead", team: "efi", lane: "game", role: "lead" });
    await callTool(efi.ctx, "spawn_worker", { profile: "Implement", prompt: "go", title: "efi w" });
    assert.equal(efi.creates.length, 1);

    const owner = toolCtx(h, null);
    await callTool(owner.ctx, "spawn_worker", { profile: "Implement", prompt: "go", title: "owner w", labels: { team: "merc", lane: "feat" } });
    assert.equal(owner.creates.length, 1);
    assert.equal(owner.creates[0].labels.team, "merc");

    const overlord = toolCtx(h, { agentId: "rn-hub-lead", team: "merc", lane: "hub", role: "lead" });
    // idea-3135: a plain hub Overlord dispatch (no promiseRef) spawns freely, writer or not.
    await callTool(overlord.ctx, "spawn_worker", { profile: "Implement", prompt: "go", title: "hub w" });
    await callTool(overlord.ctx, "spawn_worker", { profile: "Pre-check", prompt: "go", title: "hub w" });
    assert.equal(overlord.creates.length, 2);

    const hubBuddy = toolCtx(h, { agentId: "rn-hub-buddy", team: "merc", lane: "hub", role: "brainstorm" });
    await callTool(hubBuddy.ctx, "spawn_worker", { profile: "Review", prompt: "go", title: "hub buddy w" });
    assert.equal(hubBuddy.creates.length, 1);
  } finally { h.cleanup(); }
});

test("spawn_worker: a lane Buddy's worker spawn is refused, but its lead spawn for a leaderless lane is allowed", async () => {
  const h = home();
  try {
    const buddy = { agentId: "rn-buddy", team: "merc", lane: "feat", role: "brainstorm" };
    const w = toolCtx(h, buddy);
    await assert.rejects(callTool(w.ctx, "spawn_worker", { profile: "Implement", prompt: "go", title: "w" }), /quiet hours/);
    assert.equal(w.creates.length, 0);
    const l = toolCtx(h, buddy);
    await callTool(l.ctx, "spawn_worker", { profile: "lead", prompt: "lead the lane", title: "★ Feat", labels: { role: "lead" } });
    assert.equal(l.creates.length, 1);
    assert.equal(l.creates[0].labels.role, "lead");
  } finally { h.cleanup(); }
});

test("spawn_worker: disabled, expired or unreadable config spawns (unreadable logs a warning)", async () => {
  resetQuietHoursWarnings();
  const off = home({ runner: { quietHours: { enabled: false } } });
  const bad = home("{nope");
  const def = home();
  try {
    const a = toolCtx(off, laneLead);
    await callTool(a.ctx, "spawn_worker", { profile: "Implement", prompt: "go", title: "w" });
    assert.equal(a.creates.length, 1);
    const b = toolCtx(bad, laneLead);
    await callTool(b.ctx, "spawn_worker", { profile: "Implement", prompt: "go", title: "w" });
    assert.equal(b.creates.length, 1);
    assert.equal(b.warnings.length, 1);
    assert.match(b.warnings[0], /quiet hours gate OFF \(fail open\)/);
    const c = toolCtx(def, laneLead, { now: at("2026-12-18T05:00:00Z") });
    await callTool(c.ctx, "spawn_worker", { profile: "Implement", prompt: "go", title: "w" });
    assert.equal(c.creates.length, 1);
  } finally { off.cleanup(); bad.cleanup(); def.cleanup(); }
});

test("handoff successor (handoff_lead) and Buddy restart (restart_buddy) are not gated in the window", async () => {
  const h = home();
  try {
    const lead = { id: "rn-lead", title: "★ Feat", status: "idle", labels: { team: "merc", lane: "feat", role: "lead" } };
    const buddy = { id: "rn-buddy", title: "Feat Buddy", status: "idle", labels: { team: "merc", lane: "feat", role: "brainstorm" } };
    const roster = new Map([[lead.id, lead], [buddy.id, buddy]]);
    const backend = {
      fetchAgent: async (id) => ({ agent: roster.get(id) ?? null }),
      fetchAgents: async () => ({ entries: [...roster.values()].map((agent) => ({ agent })) }),
      createAgent: async () => { throw new Error("not used"); },
    };
    const mk = (identity) => {
      const ctx = createContext({ env: h.env, ...verifiedIdentity(identity, { backend, teams: TEAMS }), teams: TEAMS, withBackend: async (_o, fn) => fn(backend) });
      ctx.now = () => IN;
      // Not process.cwd(): from a main checkout the R17 refusal (MAIN_CHECKOUT_WRITER) fires before the quiet-hours gate.
      ctx.cwd = h.dir;
      return ctx;
    };
    // Same caller, same moment: a worker spawn is refused...
    const spawnCtx = mk(laneLead);
    spawnCtx.loadProfiles = async () => DEFAULT_PACK_PROFILES;
    spawnCtx.readCaps = async () => ({});
    await assert.rejects(callTool(spawnCtx, "spawn_worker", { profile: "Implement", prompt: "go", title: "w" }), /quiet hours/);
    // ...but its handoff successor and its Buddy restart go through.
    const handoffCtx = mk(laneLead);
    const handoffs = [];
    handoffCtx.performHandoff = async (body) => { handoffs.push(body); return { ok: true, successorId: "rn-lead-2", title: "★ Feat", oldLeadId: "rn-lead" }; };
    const r = await callTool(handoffCtx, "handoff_lead", { reason: "wedged" });
    assert.equal(r.id, "rn-lead-2");
    assert.equal(handoffs.length, 1);
    const restartCtx = mk(laneLead);
    const restarts = [];
    restartCtx.restartBuddyRequest = async (body) => { restarts.push(body); return { ok: true, newAgentId: "rn-buddy-2", title: "Feat Buddy" }; };
    const rb = await callTool(restartCtx, "restart_buddy", {});
    assert.equal(rb.id, "rn-buddy-2");
    assert.equal(restarts.length, 1);
  } finally { h.cleanup(); }
});

test("idea-2247: a good read re-arms the warning, so the same breakage is logged again later", () => {
  resetQuietHoursWarnings();
  const h = home("{not json");
  try {
    const warnings = [];
    const run = () => refusal(h, { squad: "merc", nowMs: IN, warn: (m) => warnings.push(m) });
    run(); run();
    assert.equal(warnings.length, 1);
    writeFileSync(join(h.dir, "settings.json"), JSON.stringify({ runner: { quietHours: { enabled: false } } }));
    run();
    writeFileSync(join(h.dir, "settings.json"), "{not json");
    run();
    assert.equal(warnings.length, 2);
  } finally { h.cleanup(); }
});

test("idea-2247: a good read of one config file forgets only that file's warning", () => {
  resetQuietHoursWarnings();
  const warnings = [];
  const a = home("{not json");
  const b = home("{not json");
  try {
    const run = (h) => refusal(h, { squad: "merc", nowMs: IN, warn: (m) => warnings.push(m) });
    run(a); run(b);
    assert.equal(warnings.length, 2, "same message from two files: each file warns once");
    writeFileSync(join(a.dir, "settings.json"), JSON.stringify({ runner: { quietHours: { enabled: false } } }));
    run(a); // good read of a only
    writeFileSync(join(a.dir, "settings.json"), "{not json");
    run(a); run(b);
    assert.equal(warnings.length, 3, "a warns again after its good read; b, never read well, stays quiet");
  } finally { a.cleanup(); b.cleanup(); }
});

test("idea-2247: saveRunnerSettings keeps runner.quietHours", async () => {
  const { saveRunnerSettings } = await import("../server/providers-catalog.mjs");
  const quietHours = { enabled: true, start: "05:00", end: "06:00", exemptSquads: ["efi"], until: null };
  const h = home({ runner: { quietHours }, other: 1 });
  try {
    saveRunnerSettings({ usageReview: { interval: "30m" } }, h.dir);
    const saved = JSON.parse(readFileSync(join(h.dir, "settings.json"), "utf8"));
    assert.deepEqual(saved.runner.quietHours, quietHours);
    assert.equal(saved.other, 1);
  } finally { h.cleanup(); }
});

test("idea-4079: the 17th distinct warning evicts only the oldest, so recent ones stay deduplicated", () => {
  resetQuietHoursWarnings();
  const h = home("{}");
  try {
    const warnings = [];
    const run = (i) => {
      writeFileSync(join(h.dir, "settings.json"), JSON.stringify({ runner: { quietHours: { until: `nope${"abcdefghijklmnopqrstuvwxyz"[i]}${"abcdefghijklmnopqrstuvwxyz"[i]}` } } }));
      refusal(h, { squad: "merc", nowMs: IN, warn: (m) => warnings.push(m) });
    };
    for (let i = 1; i <= 17; i++) run(i);
    assert.equal(warnings.length, 17);
    for (let i = 2; i <= 17; i++) run(i);
    assert.equal(warnings.length, 17, "2nd-17th stay deduplicated");
    run(1);
    assert.equal(warnings.length, 18, "the oldest was evicted and warns again");
  } finally { h.cleanup(); }
});
