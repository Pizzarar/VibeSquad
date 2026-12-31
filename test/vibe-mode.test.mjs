import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  BRAINSTORM_PACK,
  CRUNCH_MODE_RULES,
  LANE_CRUNCH_MODE_RULES,
  VIBE_MODE_BUDDY_RULES,
  createPlugin,
  crunchModeRules,
  injectedPrefix,
  rolePack,
} from "../server/hooks/agent-duties.ts";
import { VIBE_HEARTBEAT_LINE, buildBrainstormInitialPrompt, performBrainstormRestart, resetBrainstormRestartState } from "../server/brainstorm.mjs";

function makeTempDir(prefix) {
  const base = join(homedir(), ".cache", "vibesquad-tests");
  mkdirSync(base, { recursive: true });
  return mkdtempSync(join(base, prefix));
}

test("Buddy pack is byte-identical with Crunch mode off and gains only the rule block when on", () => {
  assert.equal(rolePack("brainstorm", ""), BRAINSTORM_PACK);
  assert.equal(rolePack("brainstorm", "", false), BRAINSTORM_PACK);
  const on = rolePack("brainstorm", "", true);
  assert.equal(on, `${BRAINSTORM_PACK}\n${CRUNCH_MODE_RULES}`);
  assert.equal(VIBE_MODE_BUDDY_RULES, CRUNCH_MODE_RULES);
  assert.match(on, /Crunch mode is ON for this Squad:/);
  assert.match(on, /\(auto\)/);
  assert.match(on, /Collect hard-gate owner asks in ONE needs-you digest/);
  // R0: UX Review runs alongside the merge gates, not as one of them.
  assert.match(on, /Review, suite and merge gates still apply/);
  assert.match(on, /UX Review runs alongside \(not a gate\)/);
  assert.doesNotMatch(on, /UX Review and merge gates/);
  console.log(`crunch pack char delta: +${on.length - BRAINSTORM_PACK.length}`);
});

test("lane-scoped Crunch rules replace 'for this Squad' with 'for this lane' and keep everything else", () => {
  assert.equal(crunchModeRules(false), CRUNCH_MODE_RULES);
  assert.equal(crunchModeRules(true), LANE_CRUNCH_MODE_RULES);
  assert.match(LANE_CRUNCH_MODE_RULES, /^Crunch mode is ON for this lane:/);
  assert.doesNotMatch(LANE_CRUNCH_MODE_RULES, /for this Squad/);
  assert.equal(LANE_CRUNCH_MODE_RULES.replace("for this lane:", "for this Squad:"), CRUNCH_MODE_RULES);
  assert.equal(rolePack("brainstorm", "", true, false, true), `${BRAINSTORM_PACK}\n${LANE_CRUNCH_MODE_RULES}`);
  assert.equal(rolePack("brainstorm", "", "lane"), `${BRAINSTORM_PACK}\n${LANE_CRUNCH_MODE_RULES}`);
  assert.equal(rolePack("lead", "", true, false, true), `${rolePack("lead", "", false)}\n${LANE_CRUNCH_MODE_RULES}`);
});

test("Crunch mode touches Buddy and Lead packs but never the worker pack", () => {
  assert.equal(rolePack("worker", "", true), rolePack("worker", "", false));
  assert.equal(rolePack("worker", "", true, false, true), rolePack("worker", "", false));
  assert.doesNotMatch(rolePack("worker", "", true), /Crunch mode is ON/);
  assert.equal(rolePack("lead", "", false), rolePack("lead", ""));
  const on = rolePack("lead", "", true);
  assert.equal(on, `${rolePack("lead", "", false)}\n${CRUNCH_MODE_RULES}`);
  assert.match(on, /Crunch mode is ON/);
  assert.equal(injectedPrefix("brainstorm", "", false), injectedPrefix("brainstorm", ""));
});

test("restart boot prompt carries the heartbeat line only when Vibe mode is on", () => {
  const args = { laneId: "x", laneUpper: "X", buddyName: "X Buddy", summaryContent: "brief", latestPlan: "none" };
  const off = buildBrainstormInitialPrompt(args);
  const on = buildBrainstormInitialPrompt({ ...args, vibeMode: true });
  assert.ok(!off.includes("create_heartbeat"));
  assert.ok(on.includes(VIBE_HEARTBEAT_LINE));
  assert.equal(on.replace(`${VIBE_HEARTBEAT_LINE}\n`, ""), off);
});

test("spawn rules pack carries Crunch rules iff effectiveCrunch is on, with lane vs Squad wording", async () => {
  const dir = makeTempDir("lane-crunch-spawn-");
  const prev = { h: process.env.VIBESQUAD_HOME, t: process.env.VIBESQUAD_TEAMS_FILE };
  const home = join(dir, "h");
  mkdirSync(home, { recursive: true });
  const teamsFile = join(home, "teams.json");
  const writeTeams = (teams) => {
    // Bump size/content so agent-duties stat cache reloads immediately
    writeFileSync(teamsFile, JSON.stringify({ teams }, null, 2) + "\n", "utf8");
  };
  process.env.VIBESQUAD_HOME = home;
  process.env.VIBESQUAD_TEAMS_FILE = teamsFile;

  let stop;
  try {
    // 1) Squad OFF, @bug explicit ON, @art unset
    writeTeams([
      {
        id: "vibesquad",
        vibeMode: false,
        lanes: [
          { id: "vibesquad", hub: true },
          { id: "bug", crunch: true },
          { id: "art" },
        ],
        paths: ["VibeSquad"],
      },
    ]);
    const before1 = new Map();
    stop = createPlugin({ startWatcher: false, briefRoot: home })({
      before: (n, f) => (before1.set(n, f), () => {}),
      on: () => () => {},
    });
    const spawn1 = async (role, lane) => {
      const req = {
        config: { cwd: "/work/VibeSquad", provider: "claude", model: "claude-opus-5-5", title: `${lane} ${role}` },
        env: { VS_ROLE: role, VS_LANE: lane, VS_TEAM: "vibesquad", VS_BRIEF_INLINE: "1" },
      };
      return (await before1.get("agent.create")({ request: req })) ?? req;
    };

    const bugBuddy = String((await spawn1("brainstorm", "bug")).config.systemPrompt ?? "");
    const bugLead = String((await spawn1("lead", "bug")).config.systemPrompt ?? "");
    const bugWorker = String((await spawn1("worker", "bug")).config.systemPrompt ?? "");
    const artBuddy = String((await spawn1("brainstorm", "art")).config.systemPrompt ?? "");

    assert.ok(bugBuddy.includes(LANE_CRUNCH_MODE_RULES), "bug Buddy gets lane-scoped Crunch rules");
    assert.ok(!bugBuddy.includes(CRUNCH_MODE_RULES), "bug Buddy does not get Squad-scoped Crunch rules");
    assert.ok(bugLead.includes(LANE_CRUNCH_MODE_RULES), "bug Lead gets lane-scoped Crunch rules");
    assert.ok(!bugWorker.includes("Crunch mode is ON"), "worker never gets Crunch rules");
    assert.ok(!artBuddy.includes("Crunch mode is ON"), "unset lane stays off when Squad is off");
    stop?.();

    // 2) Squad ON, @ui explicit OFF, @bug explicit ON, @art unset
    writeTeams([
      {
        id: "vibesquad",
        vibeMode: true,
        lanes: [
          { id: "vibesquad", hub: true },
          { id: "bug", crunch: true },
          { id: "ui", crunch: false },
          { id: "art" },
        ],
        paths: ["VibeSquad"],
      },
    ]);
    const before2 = new Map();
    stop = createPlugin({ startWatcher: false, briefRoot: home })({
      before: (n, f) => (before2.set(n, f), () => {}),
      on: () => () => {},
    });
    const spawn2 = async (role, lane) => {
      const req = {
        config: { cwd: "/work/VibeSquad", provider: "claude", model: "claude-opus-5-5", title: `${lane} ${role}` },
        env: { VS_ROLE: role, VS_LANE: lane, VS_TEAM: "vibesquad", VS_BRIEF_INLINE: "1" },
      };
      return (await before2.get("agent.create")({ request: req })) ?? req;
    };

    const uiLead = String((await spawn2("lead", "ui")).config.systemPrompt ?? "");
    const artLead = String((await spawn2("lead", "art")).config.systemPrompt ?? "");
    const bugLead2 = String((await spawn2("lead", "bug")).config.systemPrompt ?? "");

    assert.ok(!uiLead.includes("Crunch mode is ON"), "explicit crunch=false overrides Squad vibeMode=true");
    assert.ok(artLead.includes(CRUNCH_MODE_RULES), "inheriting lane gets Squad Crunch rules when Squad is on");
    assert.ok(bugLead2.includes(LANE_CRUNCH_MODE_RULES), "explicit crunch=true keeps lane Crunch rules even when Squad is on");
  } finally {
    stop?.();
    for (const [k, v] of [["VIBESQUAD_HOME", prev.h], ["VIBESQUAD_TEAMS_FILE", prev.t]]) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Buddy boot (performBrainstormRestart) carries VIBE_HEARTBEAT_LINE iff effectiveCrunch is on", async () => {
  const dir = makeTempDir("lane-crunch-boot-");
  const prev = { h: process.env.VIBESQUAD_HOME, t: process.env.VIBESQUAD_TEAMS_FILE, b: process.env.VS_DEFAULT_BACKEND };
  const home = join(dir, ".vibesquad");
  mkdirSync(home, { recursive: true });
  mkdirSync(join(dir, "docs", "brainstorm"), { recursive: true });
  const teamsFile = join(home, "teams.json");
  process.env.VIBESQUAD_HOME = home;
  process.env.VIBESQUAD_TEAMS_FILE = teamsFile;
  process.env.VS_DEFAULT_BACKEND = "paseo";

  try {
    const bootPromptFor = async (teamDef, laneId, idx) => {
      writeFileSync(teamsFile, JSON.stringify({ teams: [teamDef] }, null, 2) + "\n", "utf8");
      resetBrainstormRestartState();
      let captured = null;
      const daemon = {
        async createAgent(payload) {
          captured = payload;
          return { id: `new-${idx}` };
        },
        async cancelAgent() {},
        async updateAgent() {},
        async archiveAgent() {},
        async fetchAgents() { return []; },
      };
      await performBrainstormRestart(
        {
          agentId: `bs-${idx}`,
          teamId: teamDef.id,
          laneId,
          reason: "manual",
          backstopDelayMs: 0,
          emptyRetryMs: 0,
          oldAgent: { id: `bs-${idx}`, title: "Buddy", cwd: dir, labels: { team: teamDef.id, lane: laneId, role: "brainstorm" } },
          agentClient: daemon,
        },
        dir,
      );
      return String(captured?.initialPrompt ?? "");
    };

    const squadOff = { id: "sq", vibeMode: false, lanes: [{ id: "bug", crunch: true }, { id: "art" }] };
    const pBugOn = await bootPromptFor(squadOff, "bug", 1);
    const pArtInheritOff = await bootPromptFor(squadOff, "art", 2);
    assert.ok(pBugOn.includes(VIBE_HEARTBEAT_LINE), "Squad off + lane on -> heartbeat line present");
    assert.ok(!pArtInheritOff.includes(VIBE_HEARTBEAT_LINE), "Squad off + lane unset -> heartbeat line absent");

    const squadOn = { id: "sq", vibeMode: true, lanes: [{ id: "ui", crunch: false }, { id: "art" }] };
    const pUiOff = await bootPromptFor(squadOn, "ui", 3);
    const pArtInheritOn = await bootPromptFor(squadOn, "art", 4);
    assert.ok(!pUiOff.includes(VIBE_HEARTBEAT_LINE), "Squad on + lane off -> heartbeat line absent");
    assert.ok(pArtInheritOn.includes(VIBE_HEARTBEAT_LINE), "Squad on + lane unset -> heartbeat line present");
  } finally {
    for (const [k, v] of [["VIBESQUAD_HOME", prev.h], ["VIBESQUAD_TEAMS_FILE", prev.t], ["VS_DEFAULT_BACKEND", prev.b]]) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
