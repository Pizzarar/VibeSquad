import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// Composer ■ Stop button: source assertions (Node-only, no DOM).
const src = readFileSync(new URL("../src/Composer.tsx", import.meta.url), "utf8");
const m = /\{running && !compactOverlordChat && \(\s*<button\s+className="btn ghost composer-stop-btn"[\s\S]*?<\/button>\s*\)\}/.exec(src);

test("composer-stop: rendered only while running", () => {
  assert.ok(m, "inline stop button gated on running and Classic layout");
  assert.match(src, /const running = agent.status === "running"/);
  assert.equal((src.match(/composer-stop-btn"/g) ?? []).length, 2); // className + testid, one button
  assert.match(m[0], /data-testid="composer-stop-btn"/);
});

test("composer-stop: always enabled (no disabled prop)", () => {
  assert.doesNotMatch(m[0], /disabled/);
});

test("composer-stop: click calls stopAgent(agent.id) exactly once", () => {
  assert.match(src, /import \{[^}]*\bstopAgent\b[^}]*\} from "\.\/paseo"/);
  assert.match(m[0], /onClick=\{stop\}/);
  assert.match(src, /const stop = \(\) => stopAgent\(agent\.id\)\.catch\(\(e\) => atts.setNotice\(/);
  assert.match(src, /compactOverlordChat && running \? \[\s*\{ key: "stop", [^}]*onSelect: stop \}/);
});
