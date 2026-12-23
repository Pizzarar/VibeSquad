// @desk weird slots: when a stamp may show, and where the @art K3 slots are mounted in Shell v2.
import assert from "node:assert/strict";
import test from "node:test";
import { STAMP_TEXT, STAMPS, stampFor } from "../src/shellV2Stamp.ts";
import { parseSchedulerStatus } from "../src/shellV2Logic.ts";

const review = (extra = {}) => ({ profile: "Review", outcome: "passed", family: "gpt", ...extra });
const reviewed = (attempts, writers = [{ family: "claude" }], extra = {}) =>
  ({ workId: "w1", state: "active", dispatch: { attempts }, writerProvenance: writers, ...extra });

test("stampFor: no fact means no stamp", () => {
  for (const item of [null, undefined, {}, { workId: "w1", state: "active" }, { workId: "w1", state: "blocked", dispatch: {} },
    { authorizationState: "stale" }, { workId: "w1", state: "active", dispatch: { attempts: "bad" }, writerProvenance: "bad" }])
    assert.equal(stampFor(item), null, JSON.stringify(item));
});

test("stampFor: HELD for held and parked, and it wins over the other two", () => {
  assert.equal(stampFor({ state: "held" }), "HELD");
  assert.equal(stampFor({ state: "parked" }), "HELD");
  assert.equal(stampFor(reviewed([review()], undefined, { state: "held" }), [{ workIds: ["w1"] }]), "HELD");
});

test("stampFor: CROSS-CHECKED needs a passed latest review from a family no writer used", () => {
  assert.equal(stampFor(reviewed([{ profile: "Implement", family: "claude" }, review()])), "CROSS-CHECKED");
  const no = {
    "same family": reviewed([review({ family: "Claude " })]),
    "one writer shares it": reviewed([review()], [{ family: "claude" }, { family: "gpt" }]),
    "writer unknown": reviewed([review()], [{ family: "claude" }, { family: null }]),
    "no writers": reviewed([review()], []),
    "reviewer unknown": reviewed([review({ family: null })]),
    "failed": reviewed([review({ outcome: "failed" })]),
    "work after the review": reviewed([review(), { profile: "Implement", family: "claude" }]),
  };
  for (const [name, item] of Object.entries(no)) assert.equal(stampFor(item), null, name);
});

test("stampFor: PROMISED only while the server ties the card to an authorized Promise", () => {
  assert.equal(stampFor({ workId: "promise:prop-1", state: "queued" }), "PROMISED");
  assert.equal(stampFor({ authorizationState: "authorized" }), "PROMISED");
  const started = { workId: "w1", state: "active", promiseRef: "proposal:prop-1", authRevision: 3 };
  assert.equal(stampFor(started, [{ proposalId: "prop-1", workIds: ["w1"] }]), "PROMISED");
  assert.equal(stampFor(started, []), null, "a revoked Promise leaves authRevision on the row, not a stamp");
  assert.equal(stampFor(started, [{ proposalId: "prop-1", workIds: ["w2"] }, { proposalId: "prop-2" }]), null);
  assert.equal(stampFor({}, [{ workIds: [""] }]), null);
});

test("parseSchedulerStatus keeps the fields stampFor reads", () => {
  const status = parseSchedulerStatus({ projects: {}, work: [{ project: "p", lane: "l", ...reviewed([review()]) }],
    promises: [{ project: "p", lane: "l", proposalId: "prop-1", workIds: ["w9"] }] });
  assert.equal(stampFor(status.work[0], status.promises), "CROSS-CHECKED");
  assert.equal(stampFor({ workId: "w9", state: "active" }, status.promises), "PROMISED");
});

test("every stamp has read-layer words", () => {
  for (const stamp of STAMPS) assert.ok(STAMP_TEXT[stamp].length > 3);
});
