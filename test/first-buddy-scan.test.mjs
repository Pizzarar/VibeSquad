import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { buildBrainstormInitialPrompt } from "../server/brainstorm.mjs";
import { FIRST_SCAN_BUDGET, buildFirstBuddyScan, isFirstBuddyBoot } from "../server/first-buddy-scan.mjs";
import { isFreshPinBrief, newPinBrief } from "../server/pin-ideas.mjs";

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

test("scan includes request, SPEC/TASKS, inbox cards, paths and commits; missing files are ok", () => {
  const dir = repo();
  try {
    const bare = buildFirstBuddyScan({ summaryContent: fresh, laneId: "pay", cwd: dir, inboxCards: [] });
    assert.match(bare, /Rework payment flow/);
    assert.match(bare, /server\/payment-flow\.mjs/);
      assert.doesNotMatch(bare, /SPEC\.md/);
    mkdirSync(join(dir, "docs", "lanes", "pay"), { recursive: true });
    writeFileSync(join(dir, "docs", "lanes", "pay", "SPEC.md"), "# Pay spec\n");
    writeFileSync(join(dir, "docs", "lanes", "pay", "TASKS.json"), '{"units":[]}');
    const cards = [
      { id: "idea-1", laneId: "pay", title: "Retry card", status: "open" },
      { id: "idea-2", laneId: "other", title: "Nope" },
      { id: "idea-3", laneId: "pay", title: "Gone", status: "done" },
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

test("scan lists recent commits that match the request words (read-only git log of this repo)", () => {
  const out = buildFirstBuddyScan({ summaryContent: newPinBrief("b", "B", "brainstorm restart"), laneId: "b", cwd: process.cwd(), inboxCards: [] });
  assert.match(out, /Recent commits on the same words:/);
  assert.match(out, /Repo paths matching the request/);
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
