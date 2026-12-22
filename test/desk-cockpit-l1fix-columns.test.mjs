import assert from "node:assert/strict";
import test from "node:test";
import { CHAT_MIN, resolveColumns } from "../src/shellV2Columns.ts";

const centerOf = (grid, hasTrack, l) => grid - (66 + 12 + (hasTrack ? 2 * 12 + 5 * 6 : 12 + 3 * 6)) - l.track - l.chat;

test("M3: chat is never wider than the center column, at any saved width or window size", () => {
  for (const grid of [1100, 1440, 1920, 2560, 3840]) for (const hasTrack of [true, false]) {
    for (const chat of [null, 300, 5000, 1e100, Infinity]) {
      const l = resolveColumns(grid, hasTrack, { track: null, chat });
      assert.ok(l.chat <= Math.max(CHAT_MIN, centerOf(grid, hasTrack, l)), `${grid} ${hasTrack} ${chat}: chat ${l.chat} center ${centerOf(grid, hasTrack, l)}`);
      assert.ok(l.chat >= CHAT_MIN && l.chat <= l.chatMax && l.chat >= l.chatMin, "aria range holds the rendered value");
      assert.ok(l.track <= l.trackMax || !hasTrack);
    }
  }
  assert.ok(resolveColumns(2560, true, { track: null, chat: 1764 }).chatMax < 1764, "End cannot reach 1764 at 2560");
});

test("M3: saved widths that are huge, NaN, negative or zero clamp or fall back to the default", () => {
  const def = resolveColumns(1440, true, { track: null, chat: null });
  for (const bad of [NaN, -40, 0, -Infinity, "wide", undefined]) {
    const l = resolveColumns(1440, true, { track: bad, chat: bad });
    assert.equal(l.chat, def.chat, `chat ${bad}`);
    assert.equal(l.track, def.track, `track ${bad}`);
  }
  const huge = resolveColumns(1440, true, { track: 1e100, chat: 1e100 });
  assert.ok(Number.isFinite(huge.chat) && huge.chat >= CHAT_MIN && huge.chat <= huge.chatMax, "huge chat 1 px rail is gone");
  assert.ok(huge.track <= huge.trackMax && huge.chat + huge.track + 360 <= 1440);
});
