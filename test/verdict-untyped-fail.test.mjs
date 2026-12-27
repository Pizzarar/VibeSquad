// idea-3381 / idea-3380: a reviewer FAIL the gate cannot type still reads FAIL (never NO VERDICT, never PASS), and a turn the
// adapter ended `cancelled` on its own is a cancelled turn, not a completed one (no NO-VERDICT digest).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { digestVerdictText, reportsFailure, reviewVerdict, untypedFailLine } from "../server/verdict.mjs";
import { itemVerdict, verdictBlock } from "../server/watch-sets.mjs";
import { reduceTurn } from "../server/backend/runner-backend.mjs";

// The real final of Codex Review rn-b7f53029fa4f (its brief asked for `VERDICT: FAIL <H>/<M>/<L>`, with no target).
const REAL = readFileSync(new URL("./fixtures/review-final-rn-b7f53029fa4f.txt", import.meta.url), "utf8");
const TIP = "704a06c625a8464b996fac041e8ce1883d349613";
const reviewer = (extra) => ({ kind: "agent", ref: "rn-r", state: "done", labels: { role: "worker", profile: "Review" }, ...extra });

test("3381: the real rn-b7f53029fa4f final is an untyped FAIL: the gate refuses it, the watch reads FAIL", () => {
  assert.match(REAL, /^VERDICT: FAIL 4\/3\/0\n/);
  assert.equal(reviewVerdict(REAL), null, "the merge gate still needs a typed line with a target");
  assert.equal(untypedFailLine(REAL), "VERDICT: FAIL 4/3/0");
  assert.equal(itemVerdict(reviewer({ final: REAL })), "FAIL (untyped) VERDICT: FAIL 4/3/0");
  assert.match(verdictBlock({ items: [reviewer({ final: REAL })] }), /agent rn-r: FAIL \(untyped\)/);
  assert.doesNotMatch(verdictBlock({ items: [reviewer({ final: REAL })] }), /NO VERDICT/);
});

test("3381: the reviewer digest keeps NO-VERDICT (format fail) but carries the FAIL line; a bare digest FAIL word is no longer stripped", () => {
  const d = digestVerdictText({ workerText: REAL, digestText: "FAIL 4 high", reviewer: true });
  assert.equal(d.noVerdict, true);
  assert.equal(d.text, "NO-VERDICT: untyped FAIL (no PASS|FAIL H/M/L <target> line): VERDICT: FAIL 4/3/0 — 4 high");
  assert.ok(reportsFailure(d.text));
  // The watch reads the FAIL from the digest alone too (no final on the item), also behind an UNVERIFIED prefix.
  assert.equal(itemVerdict(reviewer({ report: d.text })), "FAIL (untyped) VERDICT: FAIL 4/3/0");
  assert.equal(itemVerdict(reviewer({ report: `UNVERIFIED (digest failed): ${d.text}` })), "FAIL (untyped) VERDICT: FAIL 4/3/0");
});

test("3381 fail-closed: an untyped FAIL beside a typed PASS is FAIL; a typed FAIL keeps its full tag", () => {
  const mixed = `VERDICT: FAIL 1/0/0\n\nPASS 0/0/0 ${TIP}`;
  assert.equal(reviewVerdict(mixed), null);
  assert.equal(itemVerdict(reviewer({ final: mixed })), "FAIL (untyped) VERDICT: FAIL 1/0/0");
  const glued = `PASS 0/0/0 ${TIP}\n**FAIL** 2/0/0`;
  assert.match(itemVerdict(reviewer({ final: glued })), /^FAIL \(untyped\)/);
  assert.equal(itemVerdict(reviewer({ final: `VERDICT: FAIL 4/3/0 ${TIP}\nmore` })), `FAIL 4/3/0 ${TIP}`);
});

test("3381 null paths: no verdict stays NO VERDICT, a typed PASS stays PASS, prose FAIL is not a verdict, implementers keep done (impl)", () => {
  assert.equal(itemVerdict(reviewer({ final: "looked fine, nothing to flag" })), null);
  assert.equal(itemVerdict(reviewer({ final: `PASS 0/0/1 ${TIP}` })), `PASS 0/0/1 ${TIP}`);
  assert.equal(itemVerdict(reviewer({ final: "the old test would FAIL here, now fixed" })), null);
  assert.equal(digestVerdictText({ workerText: "all good", digestText: "PASS: all good", reviewer: true }).text, "NO-VERDICT: all good");
  const impl = { kind: "agent", ref: "w", state: "done", labels: { role: "worker", profile: "Implement" }, final: "FAIL: 2 tests still red" };
  assert.equal(itemVerdict(impl), null);
  assert.match(verdictBlock({ items: [impl] }), /done \(impl\)/);
  assert.equal(untypedFailLine(""), null);
  assert.equal(untypedFailLine(undefined), null);
});

test("3848: hyphenated Fail-* headings/prose (fixed lowercase compounds only) are not FAIL verdicts", () => {
  const headings = [
    "**Fail-closed check:**",
    "**Fail-closed spot-check (scripts/foo.mjs)**",
    "### Fail-closed checks",
    "Fail-closed checks",
    "fail-closed checks",
    "**FAIL-closed**",
    "**FAIL**-closed",
    "***FAIL***-closed",
    "***Fail***-closed",
    "_FAIL_-closed",
    "__FAIL__-closed",
    "___FAIL___-closed",
    "### Verdict: ***FAIL***-closed",
    "### Verdict: ___FAIL___-closed",
    "### **Verdict**: ***FAIL***-closed",
    "### **Verdict:** ___FAIL___-closed",
    "### **Verdict:**FAIL_CODE",
    "### **Verdict:** FAIL_CODE",
    "### **Verdict: ** FAIL_CODE",
    "*** FAIL_CODE ***",
    "### Verdict: *** fail_1",
    "*** fail-closed",
    "### Verdict: *** fail-closed",
    "**Verdict:**FAIL_CODE",
    "### __Verdict:__FAIL_CODE",
    "### *Verdict:*FAIL_CODE",
    "### FAIL_CODE",
    "### FAIL_1/0/0",
    "### FAIL_1/0/0 abc1234",
    "> _FAIL_1/0/0 abc1234",
    "### Verdict: Fail-closed checks",
    "### **Verdict**: Fail-closed checks",
    "FAIL_CODE stays defined",
    "TEST_FAIL_1 passed after retry",
    "FAIL_ON_ERROR=1 stays set in CI",
    "__failsafe__ mode is untouched",
    "- **Verdict:** Fail-closed check",
    "**Fail-safe check:**",
    "fail-safe fallback",
    "**Fail-open guard:**",
    "Fail-open mode",
    "**Fail-fast behavior**",
    "fail-fast check",
    "fail-soft degradation",
    "fail-over recovery",
    "fail-back procedure",
  ];
  for (const h of headings) {
    const report = `Summary\n\n${h}\nVerified everything fails closed.\n\nPASS 0/1/3 ${TIP}`;
    assert.deepEqual(reviewVerdict(report), {
      line: `PASS 0/1/3 ${TIP}`,
      kind: "code",
      sha: TIP,
      base: null,
      verdict: "PASS",
      high: 0,
      medium: 1,
      low: 3,
    }, h);
    assert.equal(untypedFailLine(report), null, h);
    assert.equal(itemVerdict(reviewer({ final: report })), `PASS 0/1/3 ${TIP}`, h);
    assert.equal(reportsFailure(report), false, h);
    const d = digestVerdictText({ workerText: report, digestText: "PASS: ok", reviewer: true });
    assert.equal(d.noVerdict, false, h);
    assert.equal(d.verdictLine, `PASS 0/1/3 ${TIP}`, h);
  }
  // Real untyped FAIL lines (including non-compound / capitalized hyphen tails and triple-emphasis FAIL) still fail closed.
  for (const line of [
    "FAIL",
    "FAIL: broken",
    "**FAIL**",
    "***FAIL***",
    "**FAIL**: broken",
    "FAIL - missing tests",
    "FAIL-0/1/0 abc1234",
    "FAIL- 2 tests red",
    "FAIL-high: auth bypass",
    "FAIL-H/M/L",
    "FAIL-Closed: missing check",
    "### Verdict: FAIL-high: auth bypass",
    "### Verdict: FAIL-Closed: missing check",
    // idea-3906 (Solid506 M1): emphasis markers followed by non-compound chars or >3/mixed markers still block.
    "FAIL*1",
    "**FAIL**1",
    "**FAIL**_x",
    "FAIL****:",
    "Verdict: FAIL*x",
    "_**FAIL**_",
    "__**FAIL**__",
    "****FAIL****",
    "FAIL****-closed",
    // Solid692 H1/M1: malformed underscore emphasis and >3-char emphasis behind Markdown leads still block.
    "__FAIL__1",
    "FAIL____:",
    "____FAIL____",
    "____FAIL____-closed",
    "FAIL____-closed",
    "FAIL__1",
    "FAIL__x",
    "**__FAIL__**",
    "*_FAIL_*",
    "_*FAIL*_",
    "### Verdict: ****FAIL****",
    "### Verdict: ____FAIL____",
    "### Verdict: __FAIL__1",
    "### Verdict: FAIL____:",
    "### Verdict: ****FAIL****-closed",
    "### Verdict: ____FAIL____-closed",
    "### ****FAIL****",
    "### ____FAIL____",
    "- ****FAIL**** 0/1/0",
    "- ____FAIL____ 0/1/0",
    "### ****Verdict:**** FAIL",
    // Solid696 H1: opening-underscore emphasis before FAIL closes on `_` even when followed by alnum.
    "_FAIL_1",
    "_FAIL_x",
    "__FAIL_1__",
    "Verdict: _FAIL_1",
    "**Verdict:** _FAIL_1",
    "### Verdict: _FAIL_1",
    "### **Verdict:** _FAIL_1",
    "### **Verdict**: _FAIL_1",
    // Solid696 H2: emphasis-wrapped Verdict labels with >3 or separate emphasis on FAIL still block.
    "### **Verdict**: ****FAIL****",
    "### Verdict ****FAIL****",
    "### **Verdict:** ****FAIL****",
    "### **Verdict:** **FAIL**",
    "### **Verdict**: ____FAIL____",
    "### Verdict ____FAIL____",
    "### **Verdict:** ____FAIL____",
    "**Verdict**: ****FAIL****",
    "**Verdict:** **FAIL**",
    "Verdict ****FAIL****",
    "Verdict ____FAIL____",
    "### ****Verdict****: ****FAIL****",
    "### ****Verdict**** ****FAIL****",
    "### **Verdict**: ****FAIL****-closed",
    "### **Verdict:** ____FAIL____-closed",
    // Solid700 H1: colonless Verdict with emphasized FAIL running into counts still blocks.
    "### Verdict _FAIL_1/0/0 abc1234",
    "Verdict _FAIL_1/0/0 abc1234",
    "### Verdict __FAIL__1/0/0 abc1234",
    "### Verdict **FAIL**1/0/0 abc1234",
    // Solid700 M1: bold Verdict label closing `**` directly before FAIL / _FAIL_1 / **FAIL** still blocks.
    "### **Verdict:**FAIL",
    "**Verdict:**FAIL",
    "### **Verdict:**_FAIL_1",
    "### **Verdict:****FAIL**",
    "### **Verdict:** **FAIL_1**",
    // Solid703 H1: markdown heading/list leads with emphasized FAIL running straight into counts/tail still block.
    "### _FAIL_1/0/0 abc1234",
    "### **FAIL**1/0/0 abc1234",
    "### __FAIL__1/0/0 abc1234",
    "### *FAIL*1/0/0 abc1234",
    "- _FAIL_1/0/0 abc1234",
    "- **FAIL**1/0/0 abc1234",
    "1. _FAIL_1/0/0 abc1234",
    "### _FAIL_crit=1 abc1234",
    "### _FAIL_H abc1234",
    "### _FAIL_abc1234",
    "### FAIL**1/0/0 abc1234",
    "### FAIL__1/0/0 abc1234",
    // Solid705 H1: optional horizontal whitespace after opening emphasis marker still blocks.
    "### Verdict: *** fail 1/0/0 abc1234 ***",
    "*** fail 1/0/0 abc1234 ***",
    "### *** fail 1/0/0 abc1234 ***",
    "Verdict *** fail 1/0/0 abc1234 ***",
    "### Verdict *** fail 1/0/0 abc1234 ***",
    "### Verdict: ___ fail ___",
    "### **Verdict:** *** fail 1/0/0 abc1234 ***",
    "### **Verdict**: *** fail 1/0/0 abc1234 ***",
    "### Verdict: ***\tfail 1/0/0 abc1234 ***",
    "Verdict: *** fail 1/0/0 abc1234 ***",
    "*** **FAIL** ***",
  ]) {
    const mixed = `Notes\n${line}\n\nPASS 0/1/3 ${TIP}`;
    assert.equal(reviewVerdict(mixed), null, line);
    assert.equal(untypedFailLine(mixed), line, line);
    assert.equal(itemVerdict(reviewer({ final: mixed })), `FAIL (untyped) ${line.replace(/\t/g, " ")}`, line);
    assert.equal(reportsFailure(mixed), true, line);
    assert.equal(reportsFailure(line), true, line);
  }
});

test("3906: FAIL_END and FAIL_ATTEMPT_RE stay linear on long emphasis runs (no ReDoS)", () => {
  const starRun = "*".repeat(50_000);
  const underRun = "_".repeat(50_000);
  const spaceRun = " ".repeat(40_000);
  const inputs = [
    `FAIL${starRun}x\nPASS 0/1/3 ${TIP}`,
    `${starRun}FAIL${starRun}-closed\nPASS 0/1/3 ${TIP}`,
    `${underRun}FAIL${underRun}x\nPASS 0/1/3 ${TIP}`,
    `${starRun}x\nPASS 0/1/3 ${TIP}`,
    `Verdict: ${starRun}x\nPASS 0/1/3 ${TIP}`,
    `VERDICT: ${"*_".repeat(25_000)}x\nPASS 0/1/3 ${TIP}`,
    `### Verdict: ${starRun}x\nPASS 0/1/3 ${TIP}`,
    `### Verdict: ${underRun}FAIL${underRun}-closed\nPASS 0/1/3 ${TIP}`,
    `### ${starRun}FAIL${starRun}x\nPASS 0/1/3 ${TIP}`,
    `- ${"_*".repeat(25_000)}FAIL${"*_".repeat(25_000)} 0/1/0\nPASS 0/1/3 ${TIP}`,
    // Solid696 M1: long emphasis + long whitespace near-missing FAIL ending in unexpected text.
    `- FAIL${spaceRun}x\nPASS 0/1/3 ${TIP}`,
    `- FAIL${starRun}${spaceRun}x\nPASS 0/1/3 ${TIP}`,
    `### ${starRun}FAIL${spaceRun}x\nPASS 0/1/3 ${TIP}`,
    `### ${starRun}FAIL${starRun}${spaceRun}x\nPASS 0/1/3 ${TIP}`,
    `### **Verdict**: ${starRun}${spaceRun}x\nPASS 0/1/3 ${TIP}`,
    `### **Verdict:**${starRun}${spaceRun}x\nPASS 0/1/3 ${TIP}`,
    `### **Verdict:**${underRun}${spaceRun}x\nPASS 0/1/3 ${TIP}`,
    `### ${starRun}Verdict:${starRun}${spaceRun}x\nPASS 0/1/3 ${TIP}`,
    `### Verdict ${underRun}FAIL${underRun}${spaceRun}x\nPASS 0/1/3 ${TIP}`,
    `Verdict ${starRun}FAIL${starRun}1/0/0 abc1234\nPASS 0/1/3 ${TIP}`,
    `${starRun}FAIL${starRun}${spaceRun}x\nPASS 0/1/3 ${TIP}`,
    // Solid703 M1: emphasized colonless Verdict label followed by long whitespace + nonmatch (no adjacent [ \t]*[ \t]+).
    `### **Verdict**${spaceRun}x\nPASS 0/1/3 ${TIP}`,
    `### **Verdict**${"\t".repeat(40_000)}x\nPASS 0/1/3 ${TIP}`,
    `**Verdict**${spaceRun}x\nPASS 0/1/3 ${TIP}`,
    `- **Verdict**${spaceRun}x\nPASS 0/1/3 ${TIP}`,
    `### __Verdict__${spaceRun}x\nPASS 0/1/3 ${TIP}`,
    `### *Verdict*${spaceRun}x\nPASS 0/1/3 ${TIP}`,
    `### ${starRun}Verdict${starRun}${spaceRun}x\nPASS 0/1/3 ${TIP}`,
    `### ${underRun}Verdict${underRun}${spaceRun}x\nPASS 0/1/3 ${TIP}`,
    // Solid705 H1: whitespace after opening emphasis marker stays strictly linear.
    `### Verdict: ***${spaceRun}x\nPASS 0/1/3 ${TIP}`,
    `### Verdict: ***${"\t".repeat(40_000)}x\nPASS 0/1/3 ${TIP}`,
    `### Verdict: ${starRun}${spaceRun}x\nPASS 0/1/3 ${TIP}`,
    `### Verdict: ${underRun}${spaceRun}x\nPASS 0/1/3 ${TIP}`,
    `***${spaceRun}x\nPASS 0/1/3 ${TIP}`,
    `***${spaceRun}***${spaceRun}x\nPASS 0/1/3 ${TIP}`,
    `Verdict ***${spaceRun}x\nPASS 0/1/3 ${TIP}`,
    `### Verdict ***${spaceRun}x\nPASS 0/1/3 ${TIP}`,
    `### **Verdict:** ***${spaceRun}x\nPASS 0/1/3 ${TIP}`,
    `### **Verdict:**${spaceRun}***${spaceRun}x\nPASS 0/1/3 ${TIP}`,
  ];
  const t0 = performance.now();
  for (const s of inputs) {
    reviewVerdict(s);
    reportsFailure(s);
  }
  const elapsedMs = performance.now() - t0;
  assert.ok(elapsedMs < 500, `expected linear runtime (<500ms), got ${elapsedMs.toFixed(1)}ms`);
});

test("no-verdict-label: authoritative item.final or empty item.verdictLine ignores a digest-synthesized FAIL in item.report", () => {
  const ux = { kind: "agent", ref: "rn-ux", state: "done", labels: { role: "worker", profile: "UX Review" } };
  const cleanFinal = "Verdict for be3972f0e: PASS. No critical or major issues.\n| Send error | Partly fixed | Banner says \"Not sent: 1 failed (kept open below)\" |";
  const staleReport = "FAIL: Verdict for be3972f0e: PASS. No critical or major issues.";
  assert.equal(itemVerdict({ ...ux, final: cleanFinal, report: staleReport }), null);
  assert.match(verdictBlock({ items: [{ ...ux, final: cleanFinal, report: staleReport }] }), /agent rn-ux: NO VERDICT/);
  assert.equal(itemVerdict({ ...ux, verdictLine: "", report: staleReport }), null);
  // Real untyped FAIL in item.final still reports FAIL (untyped).
  assert.equal(itemVerdict({ ...ux, final: "Verdict FAIL (see H1)", report: "PASS: ok" }), "FAIL (untyped) Verdict FAIL (see H1)");
});

test("3380: reduceTurn reads an adapter's own turn_done stopReason cancelled as a cancelled turn, with the runner's note", () => {
  const t = { status: "idle", errored: false };
  reduceTurn(t, { type: "input" });
  assert.deepEqual(reduceTurn(t, { type: "status", status: "running" }), { kind: "turn_started" });
  reduceTurn(t, { type: "turn_done", stopReason: "cancelled", cancelledByRefusedCommand: "git show x | sed -n 1p", note: "cancelled by refused command: git show x | sed -n 1p" });
  assert.deepEqual(reduceTurn(t, { type: "status", status: "idle", seq: 9 }).outcome, { kind: "cancelled", reason: "cancelled by refused command: git show x | sed -n 1p" });
  // The next turn starts clean and an end_turn completes.
  reduceTurn(t, { type: "input" });
  reduceTurn(t, { type: "status", status: "running" });
  reduceTurn(t, { type: "turn_done", stopReason: "end_turn" });
  assert.deepEqual(reduceTurn(t, { type: "status", status: "idle", seq: 12 }).outcome, { kind: "completed" });
  // A bare cancelled turn_done (no note) is still cancelled; a turn_done outside a turn changes nothing.
  reduceTurn(t, { type: "input" });
  reduceTurn(t, { type: "status", status: "running" });
  reduceTurn(t, { type: "turn_done", stopReason: "cancelled" });
  assert.deepEqual(reduceTurn(t, { type: "status", status: "idle", seq: 15 }).outcome, { kind: "cancelled" });
  const idle = { status: "idle", errored: false };
  assert.equal(reduceTurn(idle, { type: "turn_done", stopReason: "cancelled" }), null);
  assert.equal(idle.cancelled, undefined);
});
