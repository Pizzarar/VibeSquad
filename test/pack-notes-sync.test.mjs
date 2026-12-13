// docs/profiles/vibesquad-profiles-pack.json must follow server/profiles.mjs DEFAULT_PACK_PROFILES (idea-714 drift guard).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { DEFAULT_PACK_PROFILES } from "../server/profiles.mjs";

test("profiles pack order, models and notes match DEFAULT_PACK_PROFILES", () => {
  const pack = JSON.parse(fs.readFileSync(new URL("../docs/profiles/vibesquad-profiles-pack.json", import.meta.url), "utf8"));
  assert.deepEqual(pack.profiles.map((p) => p.name), DEFAULT_PACK_PROFILES.map((p) => p.name));
  for (const [i, x] of pack.profiles.entries()) {
    const c = DEFAULT_PACK_PROFILES[i];
    assert.equal(x.model, c.model, `${x.name} pack model drifted from server/profiles.mjs`);
    assert.equal(x.notes, c.notes, `${x.name} pack notes drifted from server/profiles.mjs`);
  }
});
