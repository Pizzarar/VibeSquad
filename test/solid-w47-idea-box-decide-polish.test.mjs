import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (...p) => fs.readFileSync(path.join(root, ...p), "utf8");
const styles = read("src", "styles.css");
const boring = read("src", "boring.css");
const desk = read("src", "BoringDecisionDesk.tsx");

test("idea-4069 M1: Idea Box chip override is scoped to .idea-box-chips, never the shared .pin-profile-chips", () => {
  assert.doesNotMatch(styles, /:root:root:root[^{]*\.pin-profile-chips \.tchip/);
  assert.match(styles, /\.idea-box-chips \.tchip\):disabled \{ border-style: dashed; \}/);
  assert.match(read("src", "PinIdeas.tsx"), /className="pin-profile-chips idea-box-chips"/);
  assert.match(read("src", "PinRail.tsx"), /className="pin-profile-chips idea-box-chips"/);
  const modal = read("src", "NewSquadModal.tsx");
  assert.match(modal, /className="pin-profile-chips" data-testid="new-squad-profile-chips"/);
  assert.doesNotMatch(modal, /idea-box-chips/);
});

test("idea-4069 L1: need-a-look resting border is the strong text colour", () => {
  assert.match(boring, /\.boring-decision-need-look \{ border: 1px solid var\(--text-2\); \}/);
});

test("idea-3603: Decide counts name the total next to shown/deferred and the project remainder", () => {
  assert.match(desk, /in view of \$\{totalText\} total/);
  assert.match(desk, /total in \$\{decideCounts\.asleepCount > 0 \? "awake" : "all"\} projects/);
  assert.match(desk, /total in this project, \$\{pillCount - nonOlderHere\} listed elsewhere/);
});

test("idea-3603: loading text contrast and 320px name truncation rules exist", () => {
  assert.match(boring, /boring-decision-empty-loading"\] \{ color: var\(--text-1\); \}/);
  assert.match(boring, /\.boring-decision-squad-name \{[^}]*text-overflow: ellipsis/);
  assert.match(desk, /className="boring-decision-squad-name"/);
});

test("solid923: shared disabled chip rule has no dashed border; only Idea Box chips get it", () => {
  const m = styles.match(/:root \.pin-profile-chips button:disabled \{[^}]*\}/);
  assert.ok(m);
  assert.doesNotMatch(m[0], /border-style/);
  assert.match(styles, /:root \.pin-profile-chips\.idea-box-chips button:disabled \{ border-style: dashed; \}/);
});

test("solid923: project summary does not subtract older deferred decisions twice", () => {
  assert.doesNotMatch(desk, /\$\{pillCount - grp\.items\.length\} listed elsewhere/);
  assert.match(desk, /\$\{pillCount - nonOlderHere\} listed elsewhere/);
});

test("solid923: heading names proposals apart from asks", async () => {
  const src = read("src", "decideCounts.ts");
  const fn = src.slice(src.indexOf("export function decideHeadingLabel"));
  const js = fn.replace(/export function/, "function").replace(/: (number|boolean|string)/g, "").replace(/ = false\)/, " = false)");
  const label = new Function(js + "; return decideHeadingLabel;")();
  assert.equal(label(2, 0), "2 asks need you");
  assert.equal(label(1, 0), "1 ask needs you");
  assert.equal(label(3, 3), "3 proposals need you");
  assert.equal(label(3, 1), "3 items need you (2 asks, 1 proposal)");
  assert.equal(label(3, 1, true), "3+ items need you (2 asks, 1 proposal)");
  assert.match(desk, /decideHeadingLabel\(decideCounts\.total, decideCounts\.proposalTotal/);
});

test("solid923: 320px project filter pill keeps its count visible", () => {
  assert.match(boring, /\.boring-decision-pill \{ box-sizing: border-box; max-width: 100%; min-width: 0; \}/);
  assert.match(boring, /\.boring-decision-pill-name \{ min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; \}/);
  assert.match(boring, /\.boring-decision-pill-count \{ flex-shrink: 0;/);
});

test("solid924: filter row and pill group can shrink so a long project name ellipsizes at 320px", () => {
  assert.match(boring, /\.boring-decision-pills \{ min-width: 0; max-width: 100%;/);
  assert.match(boring, /\.boring-decision-pill-group \{ min-width: 0; max-width: 100%;/);
});

test("solid924: feed summary uses a neutral item label when proposals are included", () => {
  assert.match(desk, /const itemLabel = waitingProposals > 0 \? "item" : "ask"/);
  assert.match(desk, /\$\{itemLabel\}\$\{activeFeedTotal === 1 \? "" : "s"\}/);
});

test("solid924: deferred breakdown condition uses the non-older count", () => {
  assert.match(desk, /const nonOlderHere = grp\.items\.filter\(\(i\) => !i\.older\)\.length;\n\s+if \(pillCount !== undefined && pillCount > nonOlderHere\)/);
  assert.doesNotMatch(desk, /pillCount > grp\.items\.length/);
});

test("idea-4083/4090: feed summary scope names awake projects when asleep is revealed and never hides a partial count", () => {
  // revealed asleep project: never "in view of N total" where view can exceed total
  assert.match(desk, /const feedScope = asleepInView\s*\? `in view \(incl\. asleep\) · \$\{totalText\} in awake projects`/);
  // an exact-match "asks"/"items" label is not used while asleep items are in view
  assert.match(desk, /const feedScope = asleepInView[\s\S]*?: activeFeedTotal === decideCounts\.total \? `\$\{itemLabel\}/);
  // "all projects" only when nothing is asleep
  assert.match(desk, /decideCounts\.asleepCount > 0 \? "awake" : "all"/);
  // unreadable chats or incomplete proposals: same condition as the heading's +
  assert.match(desk, /const decidePartial = decideCounts\.unreadableCount > 0 \|\| countIncomplete;/);
  assert.match(desk, /const feedPlus = decidePartial \? "\+" : "";/);
  assert.match(desk, /\$\{activeFeedTotal\}\$\{activeFeedTotal > 0 \? feedPlus : ""\} \$\{feedScope\}/);
});
