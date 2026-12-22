import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { railInitials } from "../src/shellV2RailInitials.ts";

test("rail badges show two-letter initials", () => {
  assert.equal(railInitials("VibeSquad"), "VS");
  assert.equal(railInitials("Bug Chaser"), "BC");
  assert.equal(railInitials("RiffBot"), "RB");
  assert.equal(railInitials("Ui Bois"), "UB");
  assert.equal(railInitials("shell"), "SH");
  assert.equal(railInitials("SlimeDrift (Godot)"), "SD");
  assert.equal(railInitials("X"), "X");
  assert.equal(railInitials(""), "?");
});
