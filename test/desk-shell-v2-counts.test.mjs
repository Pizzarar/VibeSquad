import assert from "node:assert/strict";
import test from "node:test";
import { hasRecordedSpend } from "../src/shellV2Logic.ts";
import { readFileSync } from "node:fs";
import { attentionBadges, decideBadgeCount } from "../src/shellV2AttentionCounts.ts";
import { withoutChatDecisionMirrors } from "../src/attentionItems.ts";
import { cockpitNeeds } from "../src/shellV2CockpitNeeds.ts";

const card = (workId, fields = {}) => ({ workId, project: "Studio", lane: "desk", state: "active", ...fields });

test("scheduler work with no recorded spend is no data, not $0 / 0 tok", () => {
  assert.equal(hasRecordedSpend({ projects: {}, work: [card("a")] }, "studio"), false);
  assert.equal(hasRecordedSpend({ projects: {}, work: [card("a", { spend: {} })] }, "studio"), false);
  assert.equal(hasRecordedSpend({ projects: {}, work: [card("a", { spend: { usd: -1 } })] }, "studio"), false);
  assert.equal(hasRecordedSpend(null, "studio"), false);
});

test("reported zero and other-project spend are scoped correctly", () => {
  const status = { projects: {}, work: [card("a", { spend: { usd: 0 } }), card("b", { project: "Other" })] };
  assert.equal(hasRecordedSpend(status, "studio"), true);
  assert.equal(hasRecordedSpend(status, "other"), false);
});

test("Decide is one portfolio number and Direction queue is its project subset, so surfaces cannot disagree", () => {
  const snapshot = { total: 22, counts: new Map([["vibesquad", 8], ["site", 14]]) };
  const badges = attentionBadges(snapshot, "vibesquad");
  assert.deepEqual(badges, { decide: 22, direction: 8 });
  assert.equal(attentionBadges(snapshot, null).decide, badges.decide);
  assert.equal(attentionBadges(snapshot, "missing").direction, 0);
  assert.ok(badges.direction <= badges.decide);
  assert.equal(attentionBadges(null, "vibesquad"), null);
});


test("the Decide badge every surface renders comes from decideBadgeCount: snapshot wins, local count only while no snapshot exists", () => {
  const snapshot = { total: 22, counts: new Map([["vibesquad", 8]]) };
  assert.equal(decideBadgeCount(snapshot, "vibesquad", 5), 22);
  assert.equal(decideBadgeCount(snapshot, null, 5), 22);
  assert.equal(decideBadgeCount(null, "vibesquad", 5), 5, "snapshot missing: the local fallback, never 0 or NaN");
  assert.equal(decideBadgeCount({ total: 0, counts: new Map() }, null, 5), 0, "a published zero is real, not missing");
  const ade = readFileSync(new URL("../src/BoringAde.tsx", import.meta.url), "utf8");
  assert.match(ade, /decideBadgeCount\(publishedAttention,/);
  assert.doesNotMatch(ade, /publishedAttention\.total/);
});

test("station spend pill hides whenever nothing is recorded, with or without a scheduler snapshot", () => {
  const ade = readFileSync(new URL("../src/BoringAde.tsx", import.meta.url), "utf8");
  assert.match(ade, /hasRecordedSpend\(schedulerFeed\.status, [^)]*\) \? spendSummary\([^)]*\) : undefined/);
  assert.equal(hasRecordedSpend(null, null), false, "503 / no snapshot is no data");
});

test("a hub chat offer suppresses its mirrored decision record on Home (resolved hub project, not the null route)", () => {
  const items = [{ id: "d1", squad: "vibesquad", decisionId: "offer-1" }, { id: "d2", squad: "other" }];
  const offers = [{ id: "offer-1" }];
  assert.deepEqual(withoutChatDecisionMirrors(items, "vibesquad", offers).map(i => i.id), ["d2"]);
  assert.equal(withoutChatDecisionMirrors(items, null, offers).length, 2, "null project mirrors nothing: the caller must pass the hub id");
  // B4: the rail goes through the one selector; on Home (projectId null) it must still mirror-suppress against the resolved hub id.
  const decisions = [{ id: "d1", squad: "vibesquad", decisionId: "offer-1", ask: "Pick", kind: "answer" }, { id: "d2", squad: "other", ask: "Other", kind: "answer" }];
  const home = cockpitNeeds({ decisions, projectId: null, chatProjectId: "vibesquad", offers: [{ id: "offer-1", summary: "Pick", answered: false }], attention: [], extra: [] });
  assert.deepEqual(home.map(card => card.id), ["offer-1", "d2"]);
  const stack = readFileSync(new URL("../src/ShellV2RightStack.tsx", import.meta.url), "utf8");
  assert.match(stack, /chatProjectId, attention: attentionRows/);
});

test("the All-projects / no-Overlord fallback chat only ever targets the hub Overlord, never another project's", async () => {
  const { hubOverlordView } = await import("../src/skyZonesLogic.ts");
  const mk = (id, withLead) => ({
    team: { id, name: id, color: "#fff", lanes: [] }, lanes: [],
    members: withLead ? [{ kind: "lead", laneId: id, agent: { id: `lead-${id}`, status: "idle", labels: { role: "lead", lane: id } }, state: "idle" }] : [],
  });
  assert.equal(hubOverlordView([mk("site", true), mk("vibesquad", false)]), undefined, "other project's Overlord is not a fallback");
  assert.equal(hubOverlordView([mk("site", true), mk("vibesquad", true)])?.team.id, "vibesquad");
  assert.equal(hubOverlordView([]), undefined);
});
