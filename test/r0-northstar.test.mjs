import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { SHARED_NOTE_PREFIX, UX_REVIEWER_NOTE_BODY } from "../server/profiles.mjs";
import { GATE_JUSTIFICATION_NOTE, reviewerDutyText } from "../server/review-rule.mjs";

const R0 = "R0 (North star): VS is a swarm of scarabs building in place. Crash course: develop and try fast, jump between areas, while the team gets the scaffolding ready for the final flesh-out phases. Act, keep it reversible, try it live, fix forward. Hard gates only for secrets, master push, deletes, money, Tier A security review independence, and irreversible or outward actions. Any other gate, refusal or wait that blocks harmless work or leaves capacity idle is a bug: card it to @bug, don't obey it silently.";
const PROCESS = "Process: after one repair pass the owner can try safe slices and residuals are carded (an H on a protected boundary still escalates); to try, run affected tests + typecheck, the full suite at merge only; preview UX to the owner first, UX Review runs alongside, not as a gate, on normal UI; for reversible choices act on your lean, log it, keep the undo, and ask only at hard gates (secrets, master push, deletes, money, Tier A security review independence, and irreversible or outward actions).";

test("R0 is the first rule in the server prefix", () => {
  const lines = SHARED_NOTE_PREFIX.split("\n");
  assert.equal(lines.findIndex((l) => l.includes("R0 (North star)")), lines.findIndex((l) => l.includes("R1 (Search")) - 2);
  assert.ok(SHARED_NOTE_PREFIX.includes("- " + R0 + "\n- " + PROCESS));
});

test("R0 precedes R1 in agent-duties and src/profiles.ts", () => {
  for (const f of ["server/hooks/agent-duties.ts", "src/profiles.ts"]) {
    const s = fs.readFileSync(new URL("../" + f, import.meta.url), "utf8");
    const r0 = s.indexOf("R0 (North star)"), r1 = s.indexOf("R1 (Search");
    assert.ok(r0 > 0 && r0 < r1, f);
    assert.ok(s.includes(R0.replace(/"/g, '\\"') + '",\n  "- ' + PROCESS.replace(/"/g, '\\"')), f);
  }
});

test("pack json: R0 first in every note, gate note in Review and UX Review", () => {
  const d = JSON.parse(fs.readFileSync(new URL("../docs/profiles/vibesquad-profiles-pack.json", import.meta.url), "utf8"));
  for (const p of d.profiles) {
    const n = p.notes;
    assert.ok(n.includes("- " + R0 + "\n- " + PROCESS), p.name);
    assert.ok(n.indexOf("R0 (North star)") < n.indexOf("R1 (Search"), p.name);
    if (/^(Review|UX Reviewer)\b/.test(p.name)) assert.ok(n.includes(GATE_JUSTIFICATION_NOTE), p.name);
  }
});

test("gate note is in reviewer duty text and the UX note body", () => {
  assert.ok(reviewerDutyText("claude").includes(GATE_JUSTIFICATION_NOTE));
  assert.ok(UX_REVIEWER_NOTE_BODY.includes(GATE_JUSTIFICATION_NOTE));
  for (const g of ["secrets", "master push", "deletes", "money", "Tier A security review independence"]) assert.ok(GATE_JUSTIFICATION_NOTE.includes(g));
});

test("R0 carries the four process clauses (rows 2/3/7/9) and the docs agree", () => {
  for (const c of ["after one repair pass the owner can try safe slices", "an H on a protected boundary still escalates", "affected tests + typecheck", "full suite at merge only", "preview UX to the owner first", "not as a gate, on normal UI", "act on your lean, log it, keep the undo", "ask only at hard gates"]) assert.ok(PROCESS.includes(c) && !R0.includes("Process:"), c);
  assert.ok(R0.length + PROCESS.length < 1500);
  const rules = fs.readFileSync(new URL("../guide/Setup/templates/LEAD_RULES.md", import.meta.url), "utf8");
  assert.ok(rules.includes("one repair pass") && rules.includes("full suite runs at merge only") && !rules.includes("and wait.\n"));
  assert.ok(!fs.readFileSync(new URL("../docs/UX_REVIEW_PROCESS.md", import.meta.url), "utf8").includes("- **Gate:**"));
});

test("core worker prefix keeps R0 first and the Process line", async () => {
  const { coreWorkerRules } = await import("../server/exp-worker-prefix.mjs");
  const out = coreWorkerRules("header\n- " + R0 + "\n- " + PROCESS + "\n- R1 (Search/Read): x\n- R5 (drop): y");
  assert.equal(out, "header\n- " + R0 + "\n- " + PROCESS + "\n- R1 (Search/Read): x");
});
