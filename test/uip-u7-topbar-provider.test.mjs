import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const src = readFileSync(new URL("../src/DrawerHeader.tsx", import.meta.url), "utf8") + readFileSync(new URL("../src/useAgentConfig.tsx", import.meta.url), "utf8");
const pin = readFileSync(new URL("../src/PinRail.tsx", import.meta.url), "utf8");

test("provider dropdown renders the shared provider options", () => {
  assert.match(src, /data-testid="drawer-provider-select"/);
  assert.match(src, /providerOptions\.map\(\(\{ provider, label \}\)/);
});

test("compact bar order: provider, model, thinking, mode, working chip", () => {
  const i = src.indexOf('data-testid="drawer-head-compact"');
  const blk = src.slice(i, i + 900);
  const order = ["{providerSelect}", "{modelControl}", "{thinkingSelect}", "{modeSelect}", "<WorkingChip"].map((k) => blk.indexOf(k));
  assert.ok(order.every((n) => n > 0));
  assert.deepEqual([...order].sort((x, y) => x - y), order);
  assert.doesNotMatch(blk, /agent\.provider\}\//);
  assert.doesNotMatch(blk, /providerSwitchBtn/);
});

test("lane handle sits right after the breadcrumb", () => {
  assert.ok(pin.indexOf("<TopBreadcrumb") < pin.indexOf('data-testid="pin-focus-handle"'));
  assert.ok(pin.indexOf('data-testid="pin-focus-handle"') < pin.indexOf('ref={slotRef("bar")}'));
});
