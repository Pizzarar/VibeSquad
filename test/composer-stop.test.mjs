import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

// Composer ■ Stop button: source assertions (Node-only, no DOM). desk-one-chat-bars-browser.test.mjs clicks it in a real page.
const src = readFileSync(new URL("../src/Composer.tsx", import.meta.url), "utf8");
const block = /const turnButtons = running && !\(compactOverlordChat && switching\) && \(\s*<>([\s\S]*?)<\/>\s*\);\n/.exec(src);
const [stopBtn, interruptBtn] = block?.[1].match(/<button\b[\s\S]*?<\/button>/g) ?? [];

test("composer-stop: rendered only while running", () => {
  assert.ok(block, "Stop and Interrupt gated on running");
  assert.equal(block[1].match(/<button\b/g).length, 2);
  // Both rows render that gated block and nothing else.
  assert.equal((src.match(/\{compactOverlordChat && turnButtons\}/g) ?? []).length, 1);
  assert.equal((src.match(/\{!compactOverlordChat && turnButtons\}/g) ?? []).length, 1);
  assert.equal((src.match(/\bturnButtons\b/g) ?? []).length, 3);
  assert.match(src, /const running = agent.status === "running"/);
  assert.equal((src.match(/composer-stop-btn"/g) ?? []).length, 2); // className + testid, one button
  assert.match(stopBtn, /data-testid="composer-stop-btn"/);
  assert.equal((src.match(/composer-interrupt-btn"/g) ?? []).length, 2);
  assert.match(interruptBtn, /data-testid="composer-interrupt-btn"/);
});

test("composer-stop: always enabled (no disabled prop)", () => {
  assert.doesNotMatch(stopBtn, /disabled/);
});

test("composer-stop: click calls stopAgent(agent.id) exactly once", () => {
  assert.match(src, /import \{[^}]*\bstopAgent\b[^}]*\} from "\.\/paseo"/);
  assert.match(stopBtn, /onClick=\{stop\}/);
  assert.match(src, /const stop = \(\) => stopAgent\(agent\.id\)\.catch\(\(e\) => atts.setNotice\(/);
  assert.doesNotMatch(src, /key: "(?:stop|interrupt)"/); // not hidden in the menu any more
  assert.match(interruptBtn, /onClick=\{onInterrupt\}/);
});
