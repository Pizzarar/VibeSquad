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
  assert.match(desk, /in view of \$\{decideCounts\.total\} total/);
  assert.match(desk, /total in all projects/);
  assert.match(desk, /total in this project, \$\{pillCount - grp\.items\.length\} listed elsewhere/);
});

test("idea-3603: loading text contrast and 320px name truncation rules exist", () => {
  assert.match(boring, /boring-decision-empty-loading"\] \{ color: var\(--text-1\); \}/);
  assert.match(boring, /\.boring-decision-squad-name \{[^}]*text-overflow: ellipsis/);
  assert.match(desk, /className="boring-decision-squad-name"/);
});
