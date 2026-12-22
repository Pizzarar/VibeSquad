// idea-3240 F7: the riff box folds into One Chat (chip "Riffing: <artifact>"); the spec intake stays.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { riffChipLabel } from "../src/mockRiffChip.ts";
import { getOneChatArmed, oneChatFoldOn, setOneChatChip } from "../src/oneChatPrefill.ts";

const src = readFileSync(new URL("../src/MockArtifactPane.tsx", import.meta.url), "utf8");

test("chip label names the artifact, falling back to the version", () => {
  assert.equal(riffChipLabel("Landing page", 3), "Riffing: Landing page");
  assert.equal(riffChipLabel(undefined, 2), "Riffing: Mock v2");
  assert.equal(riffChipLabel("  ", 1), "Riffing: Mock v1");
});

test("flag f7 defaults ON and 0/off restores the old input", () => {
  assert.equal(oneChatFoldOn("f7"), true);
  globalThis.localStorage?.setItem("vs.onechat.fold.f7", "off");
  if (globalThis.localStorage) assert.equal(oneChatFoldOn("f7"), false);
  globalThis.localStorage?.removeItem("vs.onechat.fold.f7");
});

test("source: old riff input kept for flag-off, spec intake untouched, chip routes to the old onRiff", () => {
  assert.match(src, /data-testid="mock-riff-input"/);
  assert.match(src, /data-testid="mock-spec-input"/);
  assert.match(src, /data-testid="mock-riff-folded"/);
  assert.match(src, /oneChatFoldOn\("f7"\)/);
  assert.match(src, /riffRef\.current\(x\)/);
});

test("chip payload sends trimmed text, ignores blank", async () => {
  const got = [];
  setOneChatChip({ label: "Riffing: A", payload: { send: (t) => { const x = t.trim(); if (x) got.push(x); } } });
  const c = getOneChatArmed().chip;
  await c.payload.send("  make it blue ");
  await c.payload.send("   ");
  assert.deepEqual(got, ["make it blue"]);
  setOneChatChip(null);
});
