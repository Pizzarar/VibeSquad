import assert from "node:assert/strict";
import test from "node:test";
import { isOverrideAuthorityStamped } from "../cli/vs.mjs";
import { fitReviewOverrideAuthText, parseReviewOverrideAuth } from "../server/route-override.mjs";

test("idea-2958: only server-stamped owner/overlord rows earn an override-auth-ref", () => {
  assert.equal(isOverrideAuthorityStamped({ reviewOverrideAuthority: "owner" }), true);
  assert.equal(isOverrideAuthorityStamped({ reviewOverrideAuthority: "overlord" }), true);
  assert.equal(isOverrideAuthorityStamped({ reviewOverrideAuthority: "lead" }), false);
  assert.equal(isOverrideAuthorityStamped({ ts: "x" }), false);
  assert.equal(isOverrideAuthorityStamped(null), false);
});

test("idea-2958 L1: tabs and outer whitespace/NBSP on bare records parse and store trimmed", () => {
  for (const t of ["review-override-auth\tcaller=a\tlane=b", " review-override-auth caller=a lane=b", "review-override-auth caller=a lane=b\t", "  review-override-auth caller=a lane=b  "]) {
    assert.deepEqual(parseReviewOverrideAuth(t), { caller: "a", lane: "b", note: "" }, JSON.stringify(t));
    assert.equal(fitReviewOverrideAuthText(t), t.trim());
  }
  assert.equal(parseReviewOverrideAuth("review-override-auth caller=a lane=b"), null);
});
