import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const src = readFileSync(new URL("../src/DrawerHeader.tsx", import.meta.url), "utf8") + readFileSync(new URL("../src/useAgentConfig.tsx", import.meta.url), "utf8");

test("compact header requires a focused agent so Spin Up never portals drawer-head-compact", () => {
  assert.match(src, /const compact = !!pinFocus && shownHere && inLane/);
});

test("switching provider on a Lead passes the target profile to onSuccessor and preserves labels.profile", () => {
  const drawerSrc = readFileSync(new URL("../src/AgentDrawer.tsx", import.meta.url), "utf8");
  for (const source of [src, drawerSrc]) {
    assert.match(source, /if \(kindOf\(agent\) !== "lead"\) await updateAgent\(agent\.id, \{ labels: nextLabels \}\);/);
    assert.doesNotMatch(source, /^\s*await updateAgent\(agent\.id, \{ labels: nextLabels \}\);/m);
  }
  assert.match(src, /kindOf\(agent\) === "lead" && onSuccessor\) \{\s*onSuccessor\(nextProfile\);/);
  assert.match(drawerSrc, /const openHandoff = switching && !isBs && kindOf\(agent\) === "lead" \? onSuccessor : undefined;/);
  assert.match(drawerSrc, /openHandoff\(switchTarget\.profile,\s*\{\s*text: snapshot\.text,\s*onSpawned\(\) \{\s*snapshot\.onSpawned\(\);/);
});
