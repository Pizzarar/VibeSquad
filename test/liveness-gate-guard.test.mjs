import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// idea-3221: source-level guard. A cockpit liveness surface must read roster-derived "running / building / working" values through
// the one gate in src/workingSignalLogic.ts (liveClaim / liveRunning / liveProjectState / lastKnownText) or the shared <WorkingSignal>.
// Line-based on purpose: each rule names the exact shape it forbids, and the self-check below proves the rules can fail.
const FILES = ["ShellV2ProjectRail.tsx", "BoringShellV2.tsx", "ShellV2Timeline.tsx", "TimelineBoardView.tsx", "ShellV2BuildTimelineStrip.tsx", "ShellV2StationFrame.tsx", "ShellV2PhoneTabs.tsx"];
// ShellV2PromiseTrack.tsx left the list 12-22 (idea-3140): the track column is gone and the file renders no liveness copy; its lane-state
// helper (liveLaneState) only computes a state word for BoringAde (not a gated surface in this list; card to @bug if it should be).
const GATE = /\b(liveClaim|liveRunning|liveProjectState|lastKnownText|lastKnownCopy|useRunnerLink)\b|\buseLiveness\(|<WorkingSignal\b|<LiveProjectState\b|<StatusUnknownState\b/;
// Specific tokens only: a bare `gate` / `link` / `live` word is not a runner-link check.
const LINK_NEAR = /\b(runnerLink|useRunnerLink|isLive|stale|liveClaim|liveRunning|lastKnownText|lastKnownCopy)\b|\bgate\.(known|note)\b|\blink\s*[!=]==|!live\b|\blive\s*[?&]/;
const LIVENESS_CHECK = /\b(?:live|liveGate|gate)\.known\b/;

export function violations(name, src) {
  const lines = src.split("\n");
  const out = [];
  if (!GATE.test(src)) out.push(`${name}: never reads the runner-link gate`);
  const claims = new Set([...src.matchAll(/\bconst (\w+) = liveClaim\(/g)].map(m => m[1]));
  const gatedIds = new Set([...src.matchAll(/\bconst (\w+) = (?:liveRunning|liveClaim)\(/g)].map(m => m[1]));
  for (const m of src.matchAll(/\bconst (\w+) = (\w+)\.n;/g)) if (claims.has(m[2])) gatedIds.add(m[1]);
  lines.forEach((line, i) => {
    const at = `${name}:${i + 1}`;
    const code = line.replace(/\/\/.*$/, "");
    // 1. runningCopy / agentsCopy may only be fed gated identifiers (never model.running, view.running, board totals).
    for (const m of code.matchAll(/\b(?:runningCopy|agentsCopy)\(([^)]*)\)/g)) {
      if (/function/.test(code)) continue;
      for (const arg of m[1].split(",").map(a => a.trim()).filter(Boolean)) {
        if (!gatedIds.has(arg)) out.push(`${at}: ${m[0]} argument "${arg}" is not from liveRunning()/liveClaim()`);
      }
    }
    // 2. A roster count read off a view / project / model needs the gate on the same line (or a link-aware ternary).
    if (/\b(?:view\??|project|railProject|model|team)\.running\b/.test(code) && !GATE.test(code) && !/\bisLive\b/.test(code) && !/\brailRunning\b/.test(code)) {
      out.push(`${at}: raw roster running count without the gate: ${code.trim()}`);
    }
    // 3. The project state word ("building") is a live claim: it must come from liveProjectState, never be rendered or data-state'd raw.
    if (/\b(?:project|railProject)\.state\b/.test(code) && !/state [!=]== "(?:asleep|on hold)"/.test(code) && !GATE.test(code)) {
      out.push(`${at}: raw project state (building is a live claim): ${code.trim()}`);
    }
    // 4. "Nothing is happening" copy is a live claim too: a link check must be within two lines.
    if (/no agent running|nothing running|[Nn]othing building|lanes idle|0 agents building|["'`][^"'`]*(?<![-\w.])quiet\b/.test(code) && !/^\s*(?:\/\/|\*)/.test(line)) {
      const near = lines.slice(Math.max(0, i - 2), i + 3).join("\n");
      if (!LINK_NEAR.test(near)) out.push(`${at}: idle/none-running copy without a runner-link check: ${code.trim()}`);
    }
    // 5. Phone Home running/working counts and copy must check the liveness gate on the same line (never render agentsWorking or `${running} running` raw).
    if (!/^\s*const\s+agentsWorking\s*=/.test(code) && !LIVENESS_CHECK.test(code) && !GATE.test(code)) {
      if (/\bagentsWorking\b|\bagents?\s+working\b|\$\{running\}\s+running\b/.test(code)) {
        out.push(`${at}: raw running/working count without a liveness gate check: ${code.trim()}`);
      }
    }
  });
  return out;
}

for (const file of FILES) {
  test(`liveness gate: ${file} reads running/building/working only through the runner-link gate`, () => {
    assert.deepEqual(violations(file, readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8")), []);
  });
}

test("liveness gate: the shared Rail/Header state components use the gate, and the rail CSS has no live dot for the stale state", () => {
  assert.match(readFileSync(new URL("../src/WorkingSignal.tsx", import.meta.url), "utf8"), /export function LiveProjectState/);
  const css = readFileSync(new URL("../src/shellV2ProjectRail.css", import.meta.url), "utf8");
  assert.match(css, /data-state="stale"\] \.shell-v2-rail-dot \{ background: transparent/);
});

test("liveness gate self-check: the rules fail on the original bugs", () => {
  const bad = [
    'const model = useModel();', 'const x = liveRunning(1, l);',
    'const chip = runningCopy(model.building, model.running);',
    'const s = project.state; <button data-state={project.state}>{project.state}</button>',
    'const n = view.running;',
    '<span title="Nothing building · lanes idle">x</span>',
  ].join("\n");
  const found = violations("bad.tsx", bad);
  assert.ok(found.some(v => /runningCopy.*"model\.building"/.test(v)), found.join("\n"));
  assert.ok(found.some(v => /raw project state/.test(v)));
  assert.ok(found.some(v => /raw roster running count/.test(v)));
  assert.ok(found.some(v => /idle\/none-running copy/.test(v)));
  const bareGate = violations("gate.tsx", 'const gate = x;\n// gate\n<span title="Nothing building · lanes idle">x</span>\n// the gate here');
  assert.ok(bareGate.some(v => /idle\/none-running copy/.test(v)), "a nearby bare `gate` must not satisfy the link check: " + bareGate.join());
  assert.deepEqual(violations("ok.tsx", 'useRunnerLink();\n<span title={gate.known ? "Nothing building · lanes idle" : x}>x</span>'), []);
  const rawPhone = violations("phone.tsx", [
    "const live = useLiveness(schedulerFresh);",
    "const agentsWorking = views.reduce((s, v) => s + v.running, 0);",
    "<span>{agentsWorking}</span>",
    '<span>{agentsWorking === 1 ? "agent working" : "agents working"}</span>',
    "<span>{`${running} running`}</span>",
  ].join("\n"));
  assert.equal(rawPhone.length, 3, rawPhone.join("\n"));
  assert.ok(rawPhone.every(v => /raw running\/working count/.test(v)), rawPhone.join("\n"));
  assert.deepEqual(violations("phone-ok.tsx", [
    "const live = useLiveness(schedulerFresh);",
    "const agentsWorking = views.reduce((s, v) => s + v.running, 0);",
    '<span>{live.known ? agentsWorking : "—"}</span>',
    '<span>{live.known ? (agentsWorking === 1 ? "agent working" : "agents working") : "unknown"}</span>',
    '<span>{live.known ? `${running} running` : "unknown"}</span>',
  ].join("\n")), []);
  assert.ok(found.some(v => /never reads the runner-link gate/.test(violations("none.tsx", "const a = 1;").join())));
});
