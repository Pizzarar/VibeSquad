// W2-6 runner-link liveness truth (idea-3218, idea-3576, idea-3601, idea-3221, idea-3306, idea-3344).
// Verifies every remaining gap we fixed stays gated on runner link / liveness, including BoringPanePicker,
// BoringHome, WorkingBar, TreeCaret, ShellV2Timeline Waves, TimelineBoardView, BoringShellV2, and FeatureTimelineView Decide count.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { after, test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { transformSync } from "rolldown/utils";

const root = resolve(import.meta.dirname, "..");
const read = (file) => readFileSync(join(root, "src", file), "utf8");
const dir = mkdtempSync(join(tmpdir(), "vs-w26-liveness-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const reactUrl = import.meta.resolve("react");
const pickerCode = transformSync("BoringPanePicker.tsx", read("BoringPanePicker.tsx"), { lang: "tsx", jsx: { runtime: "classic" } }).code
  .replace(/from "react"/, `from ${JSON.stringify(reactUrl)}`);
writeFileSync(join(dir, "BoringPanePicker.mjs"), `import React from ${JSON.stringify(reactUrl)};\n` + pickerCode);
const { BoringPanePicker, BoringEmptyJumps, buildPickerData, buildQuickJumps } = await import(pathToFileURL(join(dir, "BoringPanePicker.mjs")).href);

const pickerModel = () => ({
  core: {
    overlord: { agentId: "ov1", status: "running", needsYou: 0, err: false, short: "ok" },
    riffbot: { agentId: null, status: "none", needsYou: 0, err: false, short: "" },
    bugs: { agentId: "bg1", pin: {}, needsYou: 0, err: false },
  },
  conversations: [
    {
      laneId: "ui", name: "UI", code: "@ui",
      pin: { lead: { agent: { id: "l1", status: "running" } }, brainstorm: { agent: { id: "b1", status: "idle" } }, workers: [{ agent: { id: "w1", status: "running", title: "Worker 1" } }] },
      brainstormId: "b1", brainstormStatus: "idle", leadId: "l1", leadStatus: "running", needsYou: 0, err: false, running: 2,
    },
    {
      laneId: "wiki", name: "Wiki", code: "@wiki",
      pin: { lead: null, brainstorm: null, workers: [] },
      brainstormId: null, brainstormStatus: "none", leadId: null, leadStatus: "none", needsYou: 0, err: false, running: 0,
    },
  ],
});
const h = { glyphCls: (s) => `g-${s}`, openAgent() {}, openCore() {}, openBugs() {}, openRole() {} };

test("idea-3218: BoringPanePicker suppresses Working/Active/live claims when runnerUp is false", () => {
  const strip = [
    { id: "n1", title: "Ask 1", sub: "Needs you", needs: true },
    { id: "w1", title: "Worker 1", sub: "Working", needs: false },
  ];
  const down = buildPickerData(pickerModel(), h, strip, false);
  assert.deepEqual(down.active.map((x) => x.key), ["n1"], "non-needs working agents excluded from strip when runner down");
  const ov = down.lanes.find((l) => l.key === "_overlord");
  assert.equal(ov.working, false);
  assert.equal(ov.sub, "Status unknown");
  assert.doesNotMatch(ov.dot, /\brunning\b/);
  const bugs = down.lanes.find((l) => l.key === "_bugs");
  assert.equal(bugs.sub, "Buddy");
  assert.doesNotMatch(bugs.sub, /live/i);
  const ui = down.lanes.find((l) => l.key === "ui");
  assert.equal(ui.working, false);
  assert.equal(ui.sub, "Lead status unknown · Buddy status unknown");
  assert.doesNotMatch(ui.dot, /\brunning\b/);

  const html = renderToStaticMarkup(React.createElement(BoringPanePicker, { getData: () => down, runnerUp: false }));
  assert.doesNotMatch(html, /Active now|Working|Buddy live/);
  assert.match(html, /Needs you/);

  const jumps = buildQuickJumps(pickerModel(), "ui", h, false);
  assert.equal(jumps.here.some((x) => x.key === "w:w1"), false, "running worker hidden when runner down");
  assert.equal(jumps.here.find((x) => x.key === "lead")?.sub, "Status unknown");
  assert.equal(jumps.others.length, 0);
  const jumpsHtml = renderToStaticMarkup(React.createElement(BoringEmptyJumps, {
    here: jumps.here,
    others: [{ key: "x", label: "Lane X", sub: "Needs you", dot: "boring-dot", onOpen() {} }],
    runnerUp: false,
  }));
  assert.match(jumpsHtml, /Other lanes/);
  assert.doesNotMatch(jumpsHtml, /Other active lanes/);

  // Control: runnerUp=true preserves live labels.
  const up = buildPickerData(pickerModel(), h, strip, true);
  assert.equal(up.lanes.find((l) => l.key === "_overlord").sub, "Working");
  assert.equal(up.lanes.find((l) => l.key === "_bugs").sub, "Buddy live");
  assert.equal(up.active.length, 2);
});

test("idea-3218: BoringHome, WorkingBar, TreeCaret, and BoringAde gate live roster claims on runner link", () => {
  const home = read("BoringHome.tsx");
  assert.match(home, /runnerLink === "up" && view\.running > 0 && <span className="home-mock-lane-state">\{view\.running\} active<\/span>/);
  assert.match(home, /runnerKnown && \(cardView\.running > 0 \|\| status\?\.running\) && <span className="home-badge" data-status="running">Running<\/span>/);
  assert.match(home, /!runnerKnown \? "Status unknown" : lane\.running \? "Running"/);

  const wb = read("WorkingBar.tsx");
  assert.match(wb, /useRunnerLink\(\) === "up"/);
  assert.match(wb, /if \(!runnerUp\) return \[\];/);
  assert.match(wb, /if \(!runnerUp \|\| !n\) return null;/);
  assert.match(wb, /if \(!runnerUp \|\| \(!members\.length && !subs\)\) return null;/);

  const ui = read("ui.tsx");
  assert.match(ui, /const runnerUp = useRunnerLink\(\) === "up";/);
  assert.match(ui, /const running = runnerUp \? rawRunning : 0;/);
  assert.match(ui, /title=\{runnerUp \? `\$\{total\} below \(\$\{running\} running\)` : `\$\{total\} below \(status unknown\)`\}/);

  const ade = read("BoringAde.tsx");
  assert.match(ade, /const runnerUp = useRunnerLink\(\) === "up";/);
  assert.match(ade, /const running = runnerUp \? view\.members\.filter/);
  assert.match(ade, /runnerUp && laneState === "Running"/);
  assert.match(ade, /<BoringPanePicker key=\{view\?\.team\.id\} getData=\{\(\) => buildPickerData\(model, pickerHandlers, pickerStrip\(\), runnerUp\)\} runnerUp=\{runnerUp\}/);
});

test("idea-3576 & idea-3221: Waves, Board, and Header gate Wave number, All/Cards counts, pill, and filter copy", () => {
  const tl = read("ShellV2Timeline.tsx");
  assert.match(tl, /data-active=\{gate\.known && \(building > 0 \|\| working > 0\)\}/);
  assert.match(tl, /data-active=\{gate\.known && building > 0\}/);
  assert.match(tl, /const count = gate\.known \? rawCount : "—";/);
  assert.match(tl, /\["Cards", gate\.known \? model\.cards\.length : "—"\]/);
  assert.match(tl, /\["Cards", gate\.known \? spaceCards\.length : "—"\]/);
  assert.match(tl, /\["Agents building", !gate\.known \? "—" :/);
  assert.match(tl, /gate\.known && model\.waveNumber \? ` · Wave \$\{model\.waveNumber\}` : ""/);

  const board = read("TimelineBoardView.tsx");
  assert.match(board, /aria-label=\{live \? "Idle lanes" : "Hidden lanes \(status unknown\)"\}/);
  assert.match(board, /live \? `\$\{layout\.hiddenByFilter\} lanes have none\.` : "status unknown\."/);

  const shell = read("BoringShellV2.tsx");
  assert.match(shell, /!statusUnknown && waveNumber \? `Wave \$\{waveNumber\}` : ""/);
  assert.match(shell, /Wave \{!statusUnknown && waveNumber \? waveNumber : "—"\}/);
});

test("idea-3601: FeatureTimelineView reads the published Decide count via decideBadgeCount", () => {
  const fx = read("FeatureTimelineView.tsx");
  assert.match(fx, /import \{ decideBadgeCount, usePublishedAttention \} from "\.\/shellV2AttentionCounts";/);
  assert.match(fx, /const published = usePublishedAttention\(\);/);
  assert.match(fx, /const openAsks = decideBadgeCount\(published, projectId, chip \? chip\.count \+ chip\.hidden : null\);/);
});
