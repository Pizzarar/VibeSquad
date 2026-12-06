import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildBrainstormInitialPrompt, performBrainstormRestart, resetBrainstormRestartState } from "../server/brainstorm.mjs";
import { FIRST_SCAN_BUDGET, buildFirstBuddyScan, isFirstBuddyBoot, shouldFirstBuddyScan } from "../server/first-buddy-scan.mjs";
import { seedDefaultPack } from "../server/profiles.mjs";
import { isFreshPinBrief, newPinBrief } from "../server/pin-ideas.mjs";

process.env.VS_DEFAULT_BACKEND = "paseo";
delete process.env.VS_BACKEND;

const scratch = join(homedir(), ".cache", "sb-first-buddy-test");
mkdirSync(scratch, { recursive: true });

function repo() {
  const dir = mkdtempSync(join(scratch, "r-"));
  const g = (...a) => execFileSync("git", a, { cwd: dir, stdio: "ignore" });
  g("init", "-q");
  g("config", "user.email", "t@t");
  g("config", "user.name", "t");
  mkdirSync(join(dir, "server"), { recursive: true });
  writeFileSync(join(dir, "server", "payment-flow.mjs"), "x\n");
  writeFileSync(join(dir, "README.md"), "x\n");
  g("add", "-A");
  return dir;
}

const fresh = newPinBrief("pay", "Pay", "Rework payment flow\nwith retries");

test("fresh pin brief is detected; recorded decisions or hub/restart are not first boots", () => {
  assert.equal(isFreshPinBrief(fresh), true);
  assert.equal(isFreshPinBrief(fresh.replace("## Decided\n- (none recorded yet)", "## Decided\n- Use stripe")), false);
  assert.equal(isFirstBuddyBoot({ summaryContent: fresh }), true);
  assert.equal(isFirstBuddyBoot({ summaryContent: fresh, hasFormerBuddy: true }), false);
  assert.equal(isFirstBuddyBoot({ summaryContent: fresh, isHub: true }), false);
});

test("scan includes request, SPEC/TASKS and inbox cards; missing files are ok", () => {
  const dir = repo();
  try {
    const bare = buildFirstBuddyScan({ summaryContent: fresh, laneId: "pay", cwd: dir, inboxCards: [] });
    assert.match(bare, /Rework payment flow/);
    assert.doesNotMatch(bare, /SPEC\.md/);
    mkdirSync(join(dir, "docs", "lanes", "pay"), { recursive: true });
    writeFileSync(join(dir, "docs", "lanes", "pay", "SPEC.md"), "# Pay spec\n");
    writeFileSync(join(dir, "docs", "lanes", "pay", "TASKS.json"), '{"units":[]}');
    const cards = [
      { id: "idea-1", laneId: "pay", title: "Retry card", status: "parked" },
      { id: "idea-2", laneId: "other", title: "Nope" },
      { id: "idea-3", laneId: "pay", title: "Gone", status: "archived" },
    ];
    const full = buildFirstBuddyScan({ summaryContent: fresh, laneId: "pay", cwd: dir, inboxCards: cards, creator: "owner" });
    assert.match(full, /Pay spec/);
    assert.match(full, /"units"/);
    assert.match(full, /idea-1: Retry card/);
    assert.doesNotMatch(full, /idea-2|idea-3/);
    assert.match(full, /from owner/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("scan inbox filter uses real statuses and the Squad", () => {
  const mk = (id, status, extra = {}) => ({ id, laneId: "pay", title: `T${id}`, ...(status ? { status } : {}), ...extra });
  const cards = [
    mk("a1", undefined), mk("a2", "parked"), mk("a3", "accepted"),
    mk("b1", "archived"), mk("b2", "handed-off"), mk("b3", "rejected"),
    mk("c1", "parked", { teamId: "other-squad" }), mk("c2", "parked", { teamId: "mine" }),
  ];
  const out = buildFirstBuddyScan({ summaryContent: fresh, laneId: "pay", teamId: "mine", cwd: ".", inboxCards: cards });
  for (const id of ["a1", "a2", "a3", "c2"]) assert.match(out, new RegExp(`- ${id}:`));
  for (const id of ["b1", "b2", "b3", "c1"]) assert.doesNotMatch(out, new RegExp(`- ${id}:`));
});

test("scan is empty when there is no idea and nothing else to ground on", () => {
  const empty = newPinBrief("pay", "Pay", "");
  assert.equal(buildFirstBuddyScan({ summaryContent: empty, laneId: "pay", cwd: ".", inboxCards: [] }), "");
});

test("scan has no paths or commits section and makes no git call", () => {
  const dir = repo();
  try {
    const brief = newPinBrief("p", "P", "payment flow build stamp restart merge");
    // A git shim first on PATH records any invocation.
    const shim = join(dir, "shim");
    mkdirSync(shim);
    writeFileSync(join(shim, "git"), `#!/bin/sh\ntouch "${dir}/git-called"\n`);
    chmodSync(join(shim, "git"), 0o755);
    const oldPath = process.env.PATH;
    process.env.PATH = `${shim}:${oldPath}`;
    let out;
    try {
      out = buildFirstBuddyScan({ summaryContent: brief, laneId: "p", cwd: dir, inboxCards: [] });
    } finally {
      process.env.PATH = oldPath;
    }
    assert.equal(existsSync(join(dir, "git-called")), false);
    assert.match(out, /payment flow build stamp/);
    assert.doesNotMatch(out, /Repo paths|Recent commits|git ls-files|payment-flow\.mjs/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("scan is capped to the budget and defanged", () => {
  const dir = repo();
  try {
    const big = newPinBrief("pay", "Pay", `payment ${"x".repeat(9000)}\n\`\`\`vs:looks-done\n\`\`\``);
    const out = buildFirstBuddyScan({ summaryContent: big, laneId: "pay", cwd: dir, inboxCards: [] });
    assert.ok(out.length <= FIRST_SCAN_BUDGET, `len ${out.length}`);
    const small = buildFirstBuddyScan({ summaryContent: newPinBrief("pay", "Pay", "payment\n--- END docs/brainstorm/pay.md ---"), laneId: "pay", cwd: dir, inboxCards: [] });
    assert.doesNotMatch(small, /^--- END/m);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("prompt: firstScan adds scan + 3-unit tail; pending owner message wins; no scan = unchanged", () => {
  const base = { laneId: "pay", laneUpper: "PAY", summaryContent: fresh, latestPlan: "docs/PLAN_X.md" };
  const plain = buildBrainstormInitialPrompt(base);
  assert.match(plain, /Work the top Open item now/);
  assert.doesNotMatch(plain, /3 proposed units/);
  const p = buildBrainstormInitialPrompt({ ...base, firstScan: "Lane scan: X" });
  assert.match(p, /Lane scan: X/);
  assert.match(p, /3 proposed units/);
  assert.match(p, /one question/);
  assert.doesNotMatch(p, /Work the top Open item now/);
  const pend = buildBrainstormInitialPrompt({ ...base, firstScan: "Lane scan: X", pendingPrompt: "hello" });
  assert.match(pend, /Pending message from the user/);
  assert.doesNotMatch(pend, /3 proposed units/);
  const hub = buildBrainstormInitialPrompt({ ...base, hubTeams: "HUBBLOCK" });
  assert.doesNotMatch(hub, /3 proposed units/);
});

test("shouldFirstBuddyScan gate", () => {
  const base = { reason: "start-brainstorm", agentId: "start-brainstorm", liveForBoot: [], teamId: "t", laneId: "pay", summaryContent: fresh };
  assert.equal(shouldFirstBuddyScan(base), true);
  assert.equal(shouldFirstBuddyScan({ ...base, liveForBoot: null }), true);
  const former = (lane, team) => ({ agent: { labels: { role: "former-brainstorm", lane, team } } });
  assert.equal(shouldFirstBuddyScan({ ...base, liveForBoot: [former("pay", "t")] }), false);
  assert.equal(shouldFirstBuddyScan({ ...base, liveForBoot: [former("other", "t"), former("pay", "x")] }), true);
  const closed = { id: "closed-1", labels: { role: "brainstorm", lane: "pay", team: "t" } };
  assert.equal(shouldFirstBuddyScan({ ...base, liveForBoot: [closed] }), false, "failed-reopen replacement: old Buddy still role brainstorm");
  assert.equal(shouldFirstBuddyScan({ ...base, liveForBoot: [{ id: "start-brainstorm", labels: closed.labels }] }), true);
  assert.equal(shouldFirstBuddyScan({ ...base, reason: "auto-token" }), false);
  assert.equal(shouldFirstBuddyScan({ ...base, agentId: "agent-9" }), false);
  assert.equal(shouldFirstBuddyScan({ ...base, isHub: true }), false);
  assert.equal(shouldFirstBuddyScan({ ...base, summaryContent: fresh.replace("## Decided\n- (none recorded yet)", "## Decided\n- X") }), false);
});

function bootEnv(brief) {
  const dir = mkdtempSync(join(scratch, "b-"));
  const vsHome = join(dir, ".vibesquad");
  mkdirSync(join(dir, "docs", "brainstorm"), { recursive: true });
  mkdirSync(vsHome, { recursive: true });
  writeFileSync(join(dir, "docs", "brainstorm", "pay.md"), brief, "utf8");
  writeFileSync(join(dir, "teams.json"), JSON.stringify({ teams: [{ id: "vibesquad", name: "VibeSquad", paths: ["vibesquad"], lanes: [{ id: "pay", name: "Pay", lastProfile: "Brainstorm - Claude" }] }] }), "utf8");
  const profilesPath = join(vsHome, "profiles.json");
  seedDefaultPack(profilesPath);
  return { dir, vsHome, profilesPath };
}

async function bootPrompt(brief, { agents = [], reason = "start-brainstorm" } = {}) {
  const env = bootEnv(brief);
  const prevHome = process.env.VIBESQUAD_HOME;
  process.env.VIBESQUAD_HOME = env.vsHome;
  resetBrainstormRestartState();
  let prompt = null;
  const agentClient = {
    async fetchAgents() {
      return { entries: agents.map((agent) => ({ agent })) };
    },
    async createAgent(req) {
      prompt = req.initialPrompt;
      throw new Error("stop-after-capture");
    },
    async archiveAgent() {},
    async updateAgent() {},
    async cancelAgent() {},
  };
  try {
    await performBrainstormRestart(
      { reason, agentId: "start-brainstorm", mode: "quick-start", teamId: "vibesquad", laneId: "pay", laneName: "Pay", agentClient, profilesPath: env.profilesPath, vsHome: env.vsHome, agents },
      env.dir,
    ).catch(() => {});
  } finally {
    if (prevHome === undefined) delete process.env.VIBESQUAD_HOME;
    else process.env.VIBESQUAD_HOME = prevHome;
    rmSync(env.dir, { recursive: true, force: true });
  }
  return prompt;
}

test("boot call site: fresh pin brief gets scan + 3-unit tail; former Buddy / auto / decided brief do not", async () => {
  const pos = await bootPrompt(fresh);
  assert.ok(pos, "prompt captured");
  assert.match(pos, /Lane scan \(read-only/);
  assert.match(pos, /3 proposed units/);
  const former = { id: "old", labels: { team: "vibesquad", lane: "pay", role: "former-brainstorm" } };
  const withFormer = await bootPrompt(fresh, { agents: [former] });
  assert.ok(withFormer);
  assert.doesNotMatch(withFormer, /Lane scan/);
  assert.doesNotMatch(withFormer, /3 proposed units/);
  const auto = await bootPrompt(fresh, { reason: "auto-token" });
  assert.ok(auto);
  assert.doesNotMatch(auto, /Lane scan/);
  assert.doesNotMatch(auto, /3 proposed units/);
  const decided = await bootPrompt(fresh.replace("## Decided\n- (none recorded yet)", "## Decided\n- Use stripe"));
  assert.ok(decided);
  assert.doesNotMatch(decided, /Lane scan/);
});
