import assert from "node:assert/strict";
import test from "node:test";
import { scratchNameOf } from "../cli/remote.mjs";
import { safeNameOf } from "../server/preview-read.mjs";

test("preview-read safeNameOf matches cli/remote scratchNameOf (accept and refuse)", () => {
  for (const v of ["abc", "feat/x", "a b", "x.git", "--x--", "A_b.c", "/a/", "a".repeat(150)]) {
    let a, b;
    try { a = scratchNameOf(v); } catch { a = "ERR"; }
    try { b = safeNameOf(v); } catch { b = "ERR"; }
    assert.equal(b, a, v);
  }
  for (const v of ["", "..", "a..b", null]) assert.throws(() => safeNameOf(v));
});
