// idea-3556 / 3193 / 3710 / 3627 / 3558 / 3220: one table of verdict lines and what the gate makes of each.
// Hard limit under test: a FAIL, an unclear line or a contradictory line never becomes a PASS.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CONTRADICTORY_PASS_TAG, digestVerdictText, entryVerdict, evaluateVerdictGate, failureVerdictLine, parseContinueSignal, reviewVerdict } from "../server/verdict.mjs";

const TIP = "abc1234def5678abc1234def5678abc1234def5";
const OTHER = "fff1234def5678abc1234def5678abc1234def5";
const reviewer = { id: "rn-t", title: "Review", labels: { profile: "Review" } };
const gate = (text) => evaluateVerdictGate({ agent: reviewer, lastMessage: text, tip: TIP });

// [name, message, expected gate code: pass | fail | none, reason substring?]
const TABLE = [
  ["plain PASS", "PASS 0/0/1 abc1234", "pass"],
  ["plain FAIL", "FAIL 1/0/0 abc1234", "fail"],
  // 3556: four fields are critical/high/medium/low.
  ["4-field PASS, no crit/high", "PASS 0/0/3/0 abc1234", "pass"],
  ["4-field PASS with 3 high is contradictory", "PASS 0/3/3/0 abc1234", "none", "contradictory"],
  ["4-field PASS with a critical is contradictory", "PASS 1/0/0/0 abc1234", "none", "contradictory"],
  ["3-field PASS with a high is contradictory", "PASS 1/0/0 abc1234", "none", "contradictory"],
  ["4-field FAIL", "FAIL 0/2/0/0 abc1234", "fail"],
  // 3193: `<short> <full>` of the same commit.
  ["short + full twin", `PASS 0/0/1 abc1234 ${TIP}`, "pass"],
  ["short + full twin, bold", `**PASS 0/0/1 abc1234 ${TIP}**`, "pass"],
  ["twin of a different commit", `PASS 0/0/1 abc1234 ${OTHER}`, "none", "contradictory"],
  ["twin that is a different tip than the branch", `PASS 0/0/1 fff1234 ${OTHER}`, "stale"],
  ["twin after a range", `PASS 0/0/0 1111111..abc1234 ${TIP}`, "none"],
  ["twin line beside the full line", `PASS 0/0/1 abc1234 ${TIP}\nPASS 0/0/1 ${TIP}`, "pass"],
  ["FAIL with a mismatched twin still fails", `FAIL 0/1/0 abc1234 ${OTHER}`, "fail"],
  // 3710: a leading label never decides over the nested Verdict line.
  ["PASS label over nested FAIL", "PASS: Verdict: FAIL 0/1/0 abc1234", "fail"],
  ["PASS label over nested FAIL, dash", "PASS - FAIL 0/1/0 abc1234", "fail"],
  ["FAIL label over nested PASS", "FAIL: Verdict: PASS 0/0/0 abc1234", "none"],
  ["FAIL label over nested PASS beside a real PASS", "PASS 0/0/0 abc1234\nFAIL: Verdict: PASS 0/0/0 abc1234", "none"],
  ["PASS label over nested PASS is not a verdict", "PASS: Verdict: PASS 0/0/0 abc1234", "none"],
  ["PASS label over untyped nested FAIL blocks a PASS", "PASS 0/0/0 abc1234\nPASS: Verdict: FAIL, see H1", "none"],
  // 3627 / 3558: markdown leads, the same for PASS and FAIL.
  ["list dash PASS", "- PASS 0/0/0 abc1234", "pass"],
  ["heading PASS", "## PASS 0/0/0 abc1234", "pass"],
  ["bold Verdict label PASS", "**Verdict:** PASS 0/0/0 abc1234", "pass"],
  ["list + bold label PASS", "- **Verdict:** PASS 0/0/0 abc1234", "pass"],
  ["list dash FAIL", "- FAIL 0/1/0 abc1234", "fail"],
  ["heading FAIL", "## FAIL 0/1/0 abc1234", "fail"],
  ["bold Verdict label FAIL", "**Verdict:** FAIL 0/1/0 abc1234", "fail"],
  ["list FAIL beats a PASS", "- FAIL 0/1/0 abc1234\nPASS 0/0/0 abc1234", "fail"],
  ["heading FAIL beats a PASS", "PASS 0/0/0 abc1234\n### FAIL 0/1/0 abc1234", "fail"],
  ["numbered FAIL beats a PASS", "PASS 0/0/0 abc1234\n1. FAIL 0/1/0 abc1234", "fail"],
  ["a quoted earlier FAIL round does not block (idea-2804)", "> FAIL 0/1/0 1111111\nPASS 0/0/0 abc1234", "pass"],
  ["a quoted PASS is not a verdict", "> PASS 0/0/0 abc1234", "none"],
  ["tipless list FAIL blocks a PASS", "PASS 0/0/0 abc1234\n- FAIL 0/1/0", "none"],
  ["bold-label tipless FAIL blocks a PASS", "PASS 0/0/0 abc1234\n- **Verdict:** FAIL (see H1)", "none"],
  ["list key=value FAIL blocks a PASS", "PASS 0/0/0 abc1234\n- FAIL crit=0 major=1", "none"],
  // Solid62 M3: a markdown lead before a colon-less `Verdict FAIL` is a FAIL attempt too.
  ["list colon-less Verdict key=value FAIL blocks a PASS", "PASS 0/0/0 abc1234\n- Verdict FAIL crit=0 major=1", "none"],
  ["list colon-less Verdict tipless FAIL blocks a PASS", "PASS 0/0/0 abc1234\n- Verdict FAIL 0/1/0", "none"],
  ["heading colon-less Verdict tipless FAIL blocks a PASS", "PASS 0/0/0 abc1234\n## Verdict FAIL 0/1/0", "none"],
  ["list bold colon-less Verdict tipless FAIL blocks a PASS", "PASS 0/0/0 abc1234\n- **Verdict** FAIL 0/1/0", "none"],
  ["bold colon-less Verdict tipless FAIL blocks a PASS", "PASS 0/0/0 abc1234\n**Verdict** FAIL 0/1/0", "none"],
  ["numbered colon-less Verdict FAIL blocks a PASS", "PASS 0/0/0 abc1234\n1. Verdict FAIL 0/1/0", "none"],
  ["list colon-less Verdict FAIL in prose is prose", "PASS 0/0/0 abc1234\n- Verdict FAIL is not warranted here", "pass"],
  ["a bulleted fail count in prose is prose", "PASS 0/0/0 abc1234\n- fail 3 times before the retry", "pass"],
  ["a fail-closed findings bullet is prose", "PASS 0/0/0 abc1234\n- fail-closed when the base is missing", "pass"],
  ["a bulleted FAIL word in prose is prose", "PASS 0/0/0 abc1234\n- FAIL paths are covered by the new test", "pass"],
  // idea-3848: hyphenated Fail-* headings/prose are not FAIL attempts; real untyped FAILs still block.
  ["bold Fail-closed check heading is prose", "**Fail-closed check:**\nchecked.\nPASS 0/1/3 abc1234", "pass"],
  ["bold Fail-closed spot-check heading is prose", "**Fail-closed spot-check (scripts/foo.mjs)**\nPASS 0/1/3 abc1234", "pass"],
  ["markdown Fail-closed checks heading is prose", "### Fail-closed checks\nPASS 0/1/3 abc1234", "pass"],
  ["bare Fail-closed heading is prose", "Fail-closed checks\nPASS 0/1/3 abc1234", "pass"],
  ["Verdict heading Fail-closed is prose", "### Verdict: Fail-closed checks\nPASS 0/1/3 abc1234", "pass"],
  ["bold Fail-safe heading is prose", "**Fail-safe check:**\nPASS 0/1/3 abc1234", "pass"],
  ["bold Fail-open heading is prose", "**Fail-open guard:**\nPASS 0/1/3 abc1234", "pass"],
  ["bold Fail-fast heading is prose", "**Fail-fast check:**\nPASS 0/1/3 abc1234", "pass"],
  ["bold Fail-soft heading is prose", "**Fail-soft fallback:**\nPASS 0/1/3 abc1234", "pass"],
  ["bold Fail-over heading is prose", "**Fail-over path:**\nPASS 0/1/3 abc1234", "pass"],
  ["bold Fail-back heading is prose", "**Fail-back check:**\nPASS 0/1/3 abc1234", "pass"],
  ["bold FAIL hyphen-closed is prose", "**FAIL**-closed\nPASS 0/1/3 abc1234", "pass"],
  ["bold-italic FAIL hyphen-closed is prose", "***FAIL***-closed\nPASS 0/1/3 abc1234", "pass"],
  ["untyped FAIL colon blocks a PASS", "FAIL: broken\nPASS 0/1/3 abc1234", "none"],
  ["untyped bold FAIL blocks a PASS", "**FAIL**\nPASS 0/1/3 abc1234", "none"],
  ["untyped bold-italic FAIL blocks a PASS", "***FAIL***\nPASS 0/1/3 abc1234", "none"],
  ["untyped FAIL dash-space blocks a PASS", "FAIL - missing tests\nPASS 0/1/3 abc1234", "none"],
  ["untyped FAIL hyphen-counts blocks a PASS", "FAIL-0/1/0 abc1234\nPASS 0/1/3 abc1234", "none"],
  // Solid498 M1: non-compound or capitalized hyphen tails still block beside a typed PASS.
  ["untyped FAIL-high blocks a PASS", "FAIL-high: auth bypass\nPASS 0/1/3 abc1234", "none"],
  ["untyped FAIL-H/M/L blocks a PASS", "FAIL-H/M/L\nPASS 0/1/3 abc1234", "none"],
  ["untyped FAIL-Closed capitalized blocks a PASS", "FAIL-Closed: missing check\nPASS 0/1/3 abc1234", "none"],
  // idea-3906 (Solid506 M1): malformed/mixed emphasis markers still block beside a typed PASS.
  ["FAIL*1 blocks a PASS", "FAIL*1\nPASS 0/1/3 abc1234", "none"],
  ["**FAIL**1 blocks a PASS", "**FAIL**1\nPASS 0/1/3 abc1234", "none"],
  ["**FAIL**_x blocks a PASS", "**FAIL**_x\nPASS 0/1/3 abc1234", "none"],
  ["FAIL****: blocks a PASS", "FAIL****:\nPASS 0/1/3 abc1234", "none"],
  ["Verdict: FAIL*x blocks a PASS", "Verdict: FAIL*x\nPASS 0/1/3 abc1234", "none"],
  ["_**FAIL**_ blocks a PASS", "_**FAIL**_\nPASS 0/1/3 abc1234", "none"],
  ["__**FAIL**__ blocks a PASS", "__**FAIL**__\nPASS 0/1/3 abc1234", "none"],
  ["****FAIL**** blocks a PASS", "****FAIL****\nPASS 0/1/3 abc1234", "none"],
  // Solid692 H1/M1: malformed underscore emphasis and >3-char emphasis behind Markdown leads still block.
  ["__FAIL__1 blocks a PASS", "__FAIL__1\nPASS 0/1/3 abc1234", "none"],
  ["FAIL____: blocks a PASS", "FAIL____:\nPASS 0/1/3 abc1234", "none"],
  ["____FAIL____ blocks a PASS", "____FAIL____\nPASS 0/1/3 abc1234", "none"],
  ["____FAIL____-closed blocks a PASS", "____FAIL____-closed\nPASS 0/1/3 abc1234", "none"],
  ["FAIL____-closed blocks a PASS", "FAIL____-closed\nPASS 0/1/3 abc1234", "none"],
  ["FAIL__1 blocks a PASS", "FAIL__1\nPASS 0/1/3 abc1234", "none"],
  ["**__FAIL__** blocks a PASS", "**__FAIL__**\nPASS 0/1/3 abc1234", "none"],
  ["### Verdict: ****FAIL**** blocks a PASS", "### Verdict: ****FAIL****\nPASS 0/1/3 abc1234", "none"],
  ["### Verdict: ____FAIL____ blocks a PASS", "### Verdict: ____FAIL____\nPASS 0/1/3 abc1234", "none"],
  ["### Verdict: __FAIL__1 blocks a PASS", "### Verdict: __FAIL__1\nPASS 0/1/3 abc1234", "none"],
  ["### Verdict: FAIL____: blocks a PASS", "### Verdict: FAIL____:\nPASS 0/1/3 abc1234", "none"],
  ["### Verdict: ****FAIL****-closed blocks a PASS", "### Verdict: ****FAIL****-closed\nPASS 0/1/3 abc1234", "none"],
  ["### Verdict: ____FAIL____-closed blocks a PASS", "### Verdict: ____FAIL____-closed\nPASS 0/1/3 abc1234", "none"],
  ["### ****FAIL**** blocks a PASS", "### ****FAIL****\nPASS 0/1/3 abc1234", "none"],
  ["### ____FAIL____ blocks a PASS", "### ____FAIL____\nPASS 0/1/3 abc1234", "none"],
  ["- ****FAIL**** 0/1/0 blocks a PASS", "- ****FAIL**** 0/1/0\nPASS 0/1/3 abc1234", "none"],
  ["- ____FAIL____ 0/1/0 blocks a PASS", "- ____FAIL____ 0/1/0\nPASS 0/1/3 abc1234", "none"],
  ["### ****Verdict:**** FAIL blocks a PASS", "### ****Verdict:**** FAIL\nPASS 0/1/3 abc1234", "none"],
  // Solid696 H1: opening-underscore emphasis before FAIL closes on `_` even when followed by alnum.
  ["_FAIL_1 blocks a PASS", "_FAIL_1\nPASS 0/1/3 abc1234", "none"],
  ["_FAIL_x blocks a PASS", "_FAIL_x\nPASS 0/1/3 abc1234", "none"],
  ["__FAIL_1__ blocks a PASS", "__FAIL_1__\nPASS 0/1/3 abc1234", "none"],
  ["Verdict: _FAIL_1 blocks a PASS", "Verdict: _FAIL_1\nPASS 0/1/3 abc1234", "none"],
  ["**Verdict:** _FAIL_1 blocks a PASS", "**Verdict:** _FAIL_1\nPASS 0/1/3 abc1234", "none"],
  ["### Verdict: _FAIL_1 blocks a PASS", "### Verdict: _FAIL_1\nPASS 0/1/3 abc1234", "none"],
  ["### **Verdict:** _FAIL_1 blocks a PASS", "### **Verdict:** _FAIL_1\nPASS 0/1/3 abc1234", "none"],
  ["### **Verdict**: _FAIL_1 blocks a PASS", "### **Verdict**: _FAIL_1\nPASS 0/1/3 abc1234", "none"],
  // Solid696 H2: emphasis-wrapped Verdict labels with >3 or separate emphasis on FAIL still block.
  ["### **Verdict**: ****FAIL**** blocks a PASS", "### **Verdict**: ****FAIL****\nPASS 0/1/3 abc1234", "none"],
  ["### Verdict ****FAIL**** blocks a PASS", "### Verdict ****FAIL****\nPASS 0/1/3 abc1234", "none"],
  ["### **Verdict:** ****FAIL**** blocks a PASS", "### **Verdict:** ****FAIL****\nPASS 0/1/3 abc1234", "none"],
  ["### **Verdict:** **FAIL** blocks a PASS", "### **Verdict:** **FAIL**\nPASS 0/1/3 abc1234", "none"],
  ["### **Verdict**: ____FAIL____ blocks a PASS", "### **Verdict**: ____FAIL____\nPASS 0/1/3 abc1234", "none"],
  ["### Verdict ____FAIL____ blocks a PASS", "### Verdict ____FAIL____\nPASS 0/1/3 abc1234", "none"],
  ["### **Verdict:** ____FAIL____ blocks a PASS", "### **Verdict:** ____FAIL____\nPASS 0/1/3 abc1234", "none"],
  ["**Verdict**: ****FAIL**** blocks a PASS", "**Verdict**: ****FAIL****\nPASS 0/1/3 abc1234", "none"],
  ["**Verdict:** **FAIL** blocks a PASS", "**Verdict:** **FAIL**\nPASS 0/1/3 abc1234", "none"],
  ["Verdict ****FAIL**** blocks a PASS", "Verdict ****FAIL****\nPASS 0/1/3 abc1234", "none"],
  ["Verdict ____FAIL____ blocks a PASS", "Verdict ____FAIL____\nPASS 0/1/3 abc1234", "none"],
  ["### ****Verdict****: ****FAIL**** blocks a PASS", "### ****Verdict****: ****FAIL****\nPASS 0/1/3 abc1234", "none"],
  ["### ****Verdict**** ****FAIL**** blocks a PASS", "### ****Verdict**** ****FAIL****\nPASS 0/1/3 abc1234", "none"],
  ["### **Verdict**: ****FAIL****-closed blocks a PASS", "### **Verdict**: ****FAIL****-closed\nPASS 0/1/3 abc1234", "none"],
  ["### **Verdict:** ____FAIL____-closed blocks a PASS", "### **Verdict:** ____FAIL____-closed\nPASS 0/1/3 abc1234", "none"],
  // Solid700 H1: colonless Verdict with emphasized underscore FAIL before counts still blocks.
  ["### Verdict _FAIL_1/0/0 abc1234 blocks a PASS", "### Verdict _FAIL_1/0/0 abc1234\nPASS 0/1/3 abc1234", "none"],
  ["Verdict _FAIL_1/0/0 abc1234 blocks a PASS", "Verdict _FAIL_1/0/0 abc1234\nPASS 0/1/3 abc1234", "none"],
  ["### Verdict __FAIL__1/0/0 abc1234 blocks a PASS", "### Verdict __FAIL__1/0/0 abc1234\nPASS 0/1/3 abc1234", "none"],
  ["### Verdict **FAIL**1/0/0 abc1234 blocks a PASS", "### Verdict **FAIL**1/0/0 abc1234\nPASS 0/1/3 abc1234", "none"],
  // Solid700 M1: bold Verdict label closing `**` directly before FAIL still blocks, and before FAIL_CODE stays prose.
  ["### **Verdict:**FAIL blocks a PASS", "### **Verdict:**FAIL\nPASS 0/1/3 abc1234", "none"],
  ["**Verdict:**FAIL blocks a PASS", "**Verdict:**FAIL\nPASS 0/1/3 abc1234", "none"],
  ["### **Verdict:**_FAIL_1 blocks a PASS", "### **Verdict:**_FAIL_1\nPASS 0/1/3 abc1234", "none"],
  ["### **Verdict:****FAIL** blocks a PASS", "### **Verdict:****FAIL**\nPASS 0/1/3 abc1234", "none"],
  ["### **Verdict:** **FAIL_1** blocks a PASS", "### **Verdict:** **FAIL_1**\nPASS 0/1/3 abc1234", "none"],
  // Solid703 H1: markdown heading/list leads with emphasized FAIL running directly into counts/tail still block.
  ["heading _FAIL_1/0/0 blocks a PASS", "### _FAIL_1/0/0 abc1234\nPASS 0/1/3 abc1234", "none"],
  ["heading **FAIL**1/0/0 blocks a PASS", "### **FAIL**1/0/0 abc1234\nPASS 0/1/3 abc1234", "none"],
  ["heading __FAIL__1/0/0 blocks a PASS", "### __FAIL__1/0/0 abc1234\nPASS 0/1/3 abc1234", "none"],
  ["list _FAIL_1/0/0 blocks a PASS", "- _FAIL_1/0/0 abc1234\nPASS 0/1/3 abc1234", "none"],
  ["list **FAIL**1/0/0 blocks a PASS", "- **FAIL**1/0/0 abc1234\nPASS 0/1/3 abc1234", "none"],
  ["numbered _FAIL_1/0/0 blocks a PASS", "1. _FAIL_1/0/0 abc1234\nPASS 0/1/3 abc1234", "none"],
  ["heading _FAIL_crit=1 blocks a PASS", "### _FAIL_crit=1 abc1234\nPASS 0/1/3 abc1234", "none"],
  ["heading _FAIL_abc1234 blocks a PASS", "### _FAIL_abc1234\nPASS 0/1/3 abc1234", "none"],
  ["heading FAIL_CODE stays prose", "### FAIL_CODE\nPASS 0/1/3 abc1234", "pass"],
  ["heading unemphasized FAIL_1/0/0 stays prose", "### FAIL_1/0/0\nPASS 0/1/3 abc1234", "pass"],
  ["quoted emphasized FAIL does not block (idea-2804)", "> _FAIL_1/0/0 abc1234\nPASS 0/1/3 abc1234", "pass"],
  // Solid705 H1: optional horizontal whitespace after the opening emphasis marker still blocks.
  ["heading Verdict spaced triple-star fail blocks a PASS", "### Verdict: *** fail 1/0/0 abc1234 ***\nPASS 0/0/0 abc1234", "none"],
  ["spaced triple-star fail blocks a PASS", "*** fail 1/0/0 abc1234 ***\nPASS 0/0/0 abc1234", "none"],
  ["heading spaced triple-star fail blocks a PASS", "### *** fail 1/0/0 abc1234 ***\nPASS 0/0/0 abc1234", "none"],
  ["colonless Verdict spaced triple-star fail blocks a PASS", "Verdict *** fail 1/0/0 abc1234 ***\nPASS 0/0/0 abc1234", "none"],
  ["heading colonless Verdict spaced triple-star fail blocks a PASS", "### Verdict *** fail 1/0/0 abc1234 ***\nPASS 0/0/0 abc1234", "none"],
  ["heading Verdict spaced triple-underscore fail blocks a PASS", "### Verdict: ___ fail ___\nPASS 0/0/0 abc1234", "none"],
  ["heading bold Verdict: spaced triple-star fail blocks a PASS", "### **Verdict:** *** fail 1/0/0 abc1234 ***\nPASS 0/0/0 abc1234", "none"],
  ["heading bold Verdict : spaced triple-star fail blocks a PASS", "### **Verdict**: *** fail 1/0/0 abc1234 ***\nPASS 0/0/0 abc1234", "none"],
  ["heading Verdict tab triple-star fail blocks a PASS", "### Verdict: ***\tfail 1/0/0 abc1234 ***\nPASS 0/0/0 abc1234", "none"],
  ["Verdict spaced triple-star fail blocks a PASS", "Verdict: *** fail 1/0/0 abc1234 ***\nPASS 0/0/0 abc1234", "none"],
  ["spaced prefix before emphasized FAIL blocks a PASS", "*** **FAIL** ***\nPASS 0/0/0 abc1234", "none"],
  // Exempt compounds and snake_case identifiers stay prose.
  ["### **Verdict:**FAIL_CODE is prose", "### **Verdict:**FAIL_CODE\nPASS 0/1/3 abc1234", "pass"],
  ["### **Verdict:** FAIL_CODE is prose", "### **Verdict:** FAIL_CODE\nPASS 0/1/3 abc1234", "pass"],
  ["### **Verdict: ** FAIL_CODE is prose", "### **Verdict: ** FAIL_CODE\nPASS 0/1/3 abc1234", "pass"],
  ["*** FAIL_CODE *** is prose", "*** FAIL_CODE ***\nPASS 0/1/3 abc1234", "pass"],
  ["### Verdict: *** fail_1 is prose", "### Verdict: *** fail_1\nPASS 0/1/3 abc1234", "pass"],
  ["*** fail-closed is prose", "*** fail-closed\nPASS 0/1/3 abc1234", "pass"],
  ["### Verdict: *** fail-closed is prose", "### Verdict: *** fail-closed\nPASS 0/1/3 abc1234", "pass"],
  ["**Verdict:**FAIL_CODE is prose", "**Verdict:**FAIL_CODE\nPASS 0/1/3 abc1234", "pass"],
  ["### __Verdict:__FAIL_CODE is prose", "### __Verdict:__FAIL_CODE\nPASS 0/1/3 abc1234", "pass"],
  ["### *Verdict:*FAIL_CODE is prose", "### *Verdict:*FAIL_CODE\nPASS 0/1/3 abc1234", "pass"],
  ["single underscore FAIL hyphen-closed is prose", "_FAIL_-closed\nPASS 0/1/3 abc1234", "pass"],
  ["underscore bold-italic FAIL hyphen-closed is prose", "___FAIL___-closed\nPASS 0/1/3 abc1234", "pass"],
  ["underscore bold FAIL hyphen-closed is prose", "__FAIL__-closed\nPASS 0/1/3 abc1234", "pass"],
  ["### Verdict: ***FAIL***-closed is prose", "### Verdict: ***FAIL***-closed\nPASS 0/1/3 abc1234", "pass"],
  ["### Verdict: ___FAIL___-closed is prose", "### Verdict: ___FAIL___-closed\nPASS 0/1/3 abc1234", "pass"],
  ["### **Verdict**: ***FAIL***-closed is prose", "### **Verdict**: ***FAIL***-closed\nPASS 0/1/3 abc1234", "pass"],
  ["### **Verdict:** ___FAIL___-closed is prose", "### **Verdict:** ___FAIL___-closed\nPASS 0/1/3 abc1234", "pass"],
  ["### **Verdict**: Fail-closed checks is prose", "### **Verdict**: Fail-closed checks\nPASS 0/1/3 abc1234", "pass"],
  ["FAIL_CODE identifier is prose", "FAIL_CODE stays defined\nPASS 0/1/3 abc1234", "pass"],
  ["TEST_FAIL_1 identifier is prose", "TEST_FAIL_1 passed after retry\nPASS 0/1/3 abc1234", "pass"],
  // 3220: glued to prose.
  ["glued PASS stays no verdict", "...the last assertion.PASS 0/1/1 abc1234", "none"],
  ["glued FAIL blocks a PASS", "PASS 0/0/0 abc1234\n...the last assertion.FAIL 0/1/1 abc1234", "none"],
  // Quoted / mixed.
  ["two PASS lines that disagree", "PASS 0/0/0 abc1234\nPASS 0/0/1 abc1234", "none"],
  ["inline-code PASS", "`PASS 0/0/0 abc1234`", "none"],
  ["Bug66 UX line", "Verdict: PASS (abc1234): no critical or major findings open", "none"],
  // Solid91/118 M1: LABELED_RE closing emphasis after colon/dash.
  ["bold-colon PASS label over nested FAIL", "**PASS:** Verdict: FAIL 0/1/0 abc1234", "fail"],
  ["italic-colon PASS label over nested FAIL", "*PASS:* Verdict: FAIL 0/1/0 abc1234", "fail"],
  ["underscore-bold-colon PASS label over nested FAIL", "__PASS:__ Verdict: FAIL 0/1/0 abc1234", "fail"],
  ["bold-colon PASS label over bold Verdict FAIL", "**PASS:** **Verdict:** FAIL 0/1/0 abc1234", "fail"],
  ["plain PASS label over bold nested FAIL", "PASS: **Verdict: FAIL 0/1/0 abc1234**", "fail"],
  ["bold-colon PASS label over untyped nested FAIL blocks a PASS", "PASS 0/0/0 abc1234\n**PASS:** Verdict: FAIL, see H1", "none"],
  ["bold-colon FAIL label over nested PASS blocks a PASS", "PASS 0/0/0 abc1234\n**FAIL:** Verdict: PASS 0/0/0 abc1234", "none"],
  ["bold-colon PASS label over nested PASS is not a verdict", "**PASS:** Verdict: PASS 0/0/0 abc1234", "none"],
  // Solid84 gap: colon-less `Verdict FAIL (see H1)` blocks a PASS without loosening PASS parsing.
  ["colon-less Verdict FAIL parenthetical blocks a PASS", "PASS 0/0/0 abc1234\nVerdict FAIL (see H1)", "none"],
  ["bold colon-less Verdict FAIL parenthetical blocks a PASS", "PASS 0/0/0 abc1234\n**Verdict** FAIL (see H1)", "none"],
  ["list colon-less Verdict FAIL parenthetical blocks a PASS", "PASS 0/0/0 abc1234\n- Verdict FAIL (see H1)", "none"],
  ["bold-colon PASS label over colon-less Verdict FAIL parenthetical blocks a PASS", "PASS 0/0/0 abc1234\n**PASS:** Verdict FAIL (see H1)", "none"],
  ["colon-less Verdict PASS is still not accepted by the PASS gate", "Verdict PASS 0/0/0 abc1234", "none"],
];

const CODE = { pass: 0, fail: 1, none: 2, stale: 3 };

for (const [name, text, want, reason] of TABLE) {
  test(`verdict table: ${name}`, () => {
    const g = gate(text);
    assert.equal(g.code, CODE[want], `${JSON.stringify(text)} -> ${g.reason}`);
    if (reason) assert.match(g.reason, new RegExp(reason));
    if (want !== "pass") assert.notEqual(reviewVerdict(text)?.verdict === "PASS" && g.ok, true);
  });
}

test("3193: the gate and the digest agree on the twin's full sha", () => {
  const line = `PASS 0/0/1 abc1234 ${TIP}`;
  assert.equal(reviewVerdict(line).sha, TIP);
  const d = digestVerdictText({ workerText: line, digestText: "ok", reviewer: true, profile: "Review" });
  assert.ok(d.text.startsWith(`${line} reviewer=Review`), d.text);
  const e = entryVerdict({ type: "done", verdict: { reviewer: "rn-t", line } });
  assert.equal(e.hash, TIP);
  // A tip the twin does not name stays stale.
  assert.equal(evaluateVerdictGate({ agent: reviewer, lastMessage: line, tip: OTHER }).code, CODE.stale);
});

test("3556: a contradictory PASS digests as contradictory, never as a PASS", () => {
  const d = digestVerdictText({ workerText: "PASS 0/3/3/0 abc1234", digestText: "PASS looks fine", reviewer: true });
  assert.equal(d.noVerdict, true);
  assert.ok(d.text.startsWith(`NO-VERDICT: ${CONTRADICTORY_PASS_TAG}`), d.text);
  assert.equal(failureVerdictLine("PASS 0/3/3/0 abc1234"), "PASS 0/3/3/0 abc1234");
});

test("2067-1: parseContinueSignal matches only exact line-start CONTINUE: on the last non-empty line", () => {
  assert.equal(parseContinueSignal("Done step 1.\nCONTINUE: finish tests"), "finish tests");
  assert.equal(parseContinueSignal("Done step 1.\nCONTINUE: finish tests\n\n  \n"), "finish tests");
  assert.equal(parseContinueSignal("CONTINUE: mid-text\nActually all done."), null);
  assert.equal(parseContinueSignal("  CONTINUE: indented"), null);
  assert.equal(parseContinueSignal("- CONTINUE: bulleted"), null);
  assert.equal(parseContinueSignal("**CONTINUE:** bold"), null);
  assert.equal(parseContinueSignal("continue: lowercase"), null);
  assert.equal(parseContinueSignal("CONTINUE:   "), null);
  assert.equal(parseContinueSignal("PASS: all done"), null);
  assert.equal(parseContinueSignal(""), null);
});
