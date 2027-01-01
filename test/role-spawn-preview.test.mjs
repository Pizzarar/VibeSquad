import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_TIER_LADDER as ladder } from "../server/provider-registry.mjs";
import { reviewableWriterFamilies } from "../server/review-eligibility.mjs";
import { resolveRoute, ROLE_TABLE } from "../server/role-route.mjs";
import { roleSpawnProfile } from "../server/spawn-route.mjs";
import { landingPick, ladderPick } from "../src/roleSpawn.ts";

const claude = "claude";
const codex = "codex";
const gemini = "antigravity-cli";
const go = "opencode-go";
const implement = providers => ({ ...ROLE_TABLE.implement, providers });
const routeFor = (role, stakes, input) => resolveRoute({
  role: "implement", stakes, ladder, advertisedModels: {}, ...input,
}, { roles: { ...ROLE_TABLE, implement: role } });
const landing = ({ provider, model }) => ({ provider, model });

test("saved Implement chain keeps first eligible provider at forced stakes", () => {
  // The frozen idea-4111 server change is separate from this preview change.
  // Resolve the expected provider's eligible rung without the base's tier reordering.
  for (const [stakes, providers] of [
    ["mechanical", [claude, gemini, go, codex]],
    ["tierA-invariant", [codex, gemini, claude, go]],
    ["tierA-security", [codex, gemini, claude, go]],
  ]) {
    const role = implement(providers);
    const expected = landing(routeFor(implement([providers[0]]), stakes));
    assert.deepEqual(ladderPick(role, ladder, stakes), expected, stakes);
    assert.deepEqual(landing(landingPick(role, ladder, stakes)), expected, stakes);
  }
});

test("unmarked v2 Implement chain uses automatic ordering in the spawn preview", () => {
  const role = { ...implement([codex, gemini, claude]), providersExplicit: false };
  for (const stakes of ["normal", "mechanical"]) {
    const expected = landing(routeFor(role, stakes));
    assert.equal(expected.provider, gemini, stakes);
    assert.deepEqual(ladderPick(role, ladder, stakes), expected, stakes);
    assert.deepEqual(landing(landingPick(role, ladder, stakes)), expected, stakes);
  }
});

test("saved Implement chain keeps its order within the quota bucket on spill", () => {
  const stakes = "normal";
  const role = implement([gemini, claude, codex]);
  const capped = [gemini];
  const quota = { [claude]: { hard: 95, usedPct: 90 }, [codex]: { hard: 95, usedPct: 10 } };
  const expected = landing(routeFor(role, stakes, { caps: capped, quota }));
  assert.equal(expected.provider, claude);
  assert.deepEqual(landing(landingPick(role, ladder, stakes, { capped, margins: { [claude]: 5, [codex]: 85 } })), expected);

  const softCaps = { [claude]: true };
  const underSoft = routeFor(role, stakes, { caps: capped, quota, softCaps });
  assert.equal(underSoft.provider, codex);
  assert.deepEqual(landing(landingPick(role, ladder, stakes, { capped, softCapped: softCaps, margins: { [claude]: 5, [codex]: 85 } })), landing(underSoft));
});

for (const [name, providers, reason, via] of [
  ["fallback", [go, codex], "review-coverage", "review-coverage"],
  ["original first", [codex, go], "default", "ladder"],
]) {
  test(`stranded self-review-capable Implement writer matches spawn reason (${name})`, () => {
    const stakes = "normal";
    const role = implement(providers);
    const roles = { ...ROLE_TABLE, implement: role, review: { ...ROLE_TABLE.review, providers: [claude] } };
    const caps = [claude, "agy-claude"];
    const writerLadder = { ...ladder, [go]: { mid: { model: "opencode-go/kimi-k3.1-pro" } } };
    const reviewableWriters = reviewableWriterFamilies({ roles, ladder: writerLadder, caps });
    assert.ok(reviewableWriters.normal.includes(codex));
    assert.ok(!reviewableWriters.normal.includes("kimi"));

    // Writer admission retries resolveRoute with the uncovered lineage excluded.
    const initial = routeFor(role, stakes, { caps, ladder: writerLadder });
    assert.equal(initial.provider, providers[0]);
    const resolved = initial.provider === go ? routeFor(role, stakes, { caps, ladder: writerLadder, writers: ["kimi"] }) : initial;
    const { route } = roleSpawnProfile("implement", { roles, ladder: writerLadder, stakes, caps, advertisedModels: {} });
    assert.equal(route.reviewAdmission, "self-review");
    assert.equal(route.reason, reason);
    assert.deepEqual(landing(route), landing(resolved));

    const preview = landingPick(role, writerLadder, stakes, { capped: caps, reviewableWriters });
    assert.deepEqual(landing(preview), landing(route));
    assert.equal(preview.via, via);
  });
}
