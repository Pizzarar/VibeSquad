import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { rolldown } from "rolldown";
import {
  composerSendTitle,
  describeQueueWait,
  formatSteerEffect,
  ONE_CHAT_STEER_EFFECT_COPY,
} from "../src/oneChatQueueReason.ts";
import {
  cleanRevision,
  extractEntryOneChatAck,
  formatRevisionLabel,
  hasOneChatAck,
  isCommitmentReadyToTry,
  normalizeOneChatAck,
  ONE_CHAT_KIND_LABEL,
  ONE_CHAT_STATE_LABEL,
  parseOneChatAckFence,
  resolveSupersededBy,
} from "../src/oneChatAck.ts";
import {
  commitmentsEndpointUrl,
  fetchLiveCommitments,
  hydrateOneChatAck,
} from "../src/oneChatLiveAdapter.ts";
import {
  notifyCommitmentChange,
  subscribeCommitmentChanges,
} from "../src/runnerBridge.ts";
import {
  addCommitment,
  holdCommitment,
  markReady,
  onCommitmentChange,
  transitionCommitment,
} from "../server/commitments.mjs";
import {
  computeBackstageRuns,
  formatBackstageSummary,
} from "../src/oneChatBackstage.ts";
import { toTimeline } from "../server/backend/runner-backend.mjs";
import { browserSkipReason, findBrowser, resolvePlaywright, withBrowserSession } from "../scripts/ui-overlap/env.mjs";
import { BROWSER_SLOT_WAIT_MS } from "../scripts/ui-overlap/browser-slots.mjs";

const readSrc = (file) => readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8");

// ── 1. Mixed-intent acknowledgment card (idea-3077) ───────────────────────────

test("mixed-intent ack parses fenced vs:ack with feedback, bug, and idea in separate states + waitReason", () => {
  const fence = JSON.stringify({
    summary: "Split your message into 3 tracked items",
    commitments: [
      { id: "c1", kind: "feedback", title: "Tighten header spacing on narrow screens", state: "noted" },
      {
        id: "c2",
        kind: "bug",
        title: "Fix drag reorder snap-back",
        state: "building",
        waitReason: "queued because Reorder is building",
        revision: "rev-12",
      },
      { id: "c3", kind: "idea", title: "Add quick keyboard filter for Try builds", state: "ready_to_try" },
    ],
  });

  const ack = parseOneChatAckFence(fence);
  assert.ok(ack);
  assert.equal(ack.summary, "Split your message into 3 tracked items");
  assert.equal(ack.commitments.length, 3);
  assert.deepEqual(
    ack.commitments.map((c) => [c.kind, ONE_CHAT_KIND_LABEL[c.kind], c.state, ONE_CHAT_STATE_LABEL[c.state]]),
    [
      ["feedback", "Feedback", "noted", "Noted"],
      ["bug", "Bug", "building", "Building"],
      ["idea", "Idea", "ready_to_try", "Ready to try"],
    ],
  );
  assert.equal(ack.commitments[1].waitReason, "queued because Reorder is building");
  assert.equal(ack.commitments[1].revision, "rev-12");
});

test("mixed-intent ack parses structured entry.oneChatAck and entry.commitments + authorized work alias", () => {
  const fromAck = extractEntryOneChatAck({
    oneChatAck: {
      commitments: [
        { kind: "work", title: "Ship One Chat composer banner", state: "claimed" },
        { kind: "authorized work", title: "Wire backstage fold", state: "held", waitReason: "waiting for owner GO" },
      ],
    },
  });
  assert.ok(fromAck);
  assert.equal(fromAck.commitments.length, 2);
  assert.equal(ONE_CHAT_KIND_LABEL[fromAck.commitments[0].kind], "Authorized work");
  assert.equal(ONE_CHAT_STATE_LABEL[fromAck.commitments[0].state], "Claimed");
  assert.equal(fromAck.commitments[1].kind, "work");
  assert.equal(fromAck.commitments[1].state, "held");
  assert.equal(fromAck.commitments[1].waitReason, "waiting for owner GO");

  const fromCommitments = extractEntryOneChatAck({
    commitments: [{ kind: "idea", title: "Save Try filters", state: "adopted" }],
  });
  assert.ok(fromCommitments);
  assert.equal(fromCommitments.commitments[0].state, "adopted");
  assert.equal(ONE_CHAT_STATE_LABEL[fromCommitments.commitments[0].state], "Adopted");

  assert.equal(parseOneChatAckFence("{not json"), null);
  assert.equal(normalizeOneChatAck({ commitments: [{ kind: "bug", title: "   ", state: "noted" }] }), null);
});

test("Timeline wires OneChatAckCard for vs:ack and structured ack, with existing station:try hook", () => {
  const src = readSrc("Timeline.tsx");
  assert.match(src, /if \(lang === "vs:ack"\)/);
  assert.match(src, /const structuredAck = extractEntryOneChatAck\(e\)/);
  assert.match(src, /onOpenTry=\{\(\) => openAgent\("station:try"\)\}/);
  assert.match(src, /c\.state === "ready_to_try" && onOpenTry/);
  assert.match(src, /data-testid="one-chat-ack"/);
  assert.match(src, /one-chat-ack-row-superseded/);
  assert.match(src, /data-testid="one-chat-ack-superseded-by"/);
  assert.match(src, /data-superseded-by=\{replacedBy\.id\}/);
});

test("mixed-intent ack supports superseded state, supersededBy resolution, and locked commitment fields", () => {
  const ack = parseOneChatAckFence(
    JSON.stringify({
      commitments: [
        {
          id: "c-old",
          kind: "work",
          title: "Initial layout pass",
          state: "superseded",
          supersededBy: "c-new",
          waitReason: "replaced after owner feedback",
          waitNext: "No further work on c-old",
          workId: "work-101",
          previewRef: "preview/c-old",
          sha: "abc1234",
          buildRevision: "b-42",
        },
        {
          id: "c-new",
          kind: "work",
          title: "Compact header layout pass",
          state: "building",
          workId: "work-102",
        },
        {
          id: "c-orphan",
          kind: "bug",
          title: "Legacy scroll glitch",
          state: "superseded",
          supersededBy: "c-external-9",
        },
      ],
    }),
  );

  assert.ok(ack);
  assert.equal(ack.commitments.length, 3);

  const [oldItem, , orphanItem] = ack.commitments;
  assert.equal(oldItem.state, "superseded");
  assert.equal(ONE_CHAT_STATE_LABEL[oldItem.state], "Superseded");
  assert.equal(oldItem.waitNext, "No further work on c-old");
  assert.equal(oldItem.supersededBy, "c-new");
  assert.equal(oldItem.workId, "work-101");
  assert.equal(oldItem.previewRef, "preview/c-old");
  assert.equal(oldItem.sha, "abc1234");
  assert.equal(oldItem.buildRevision, "b-42");

  // Resolves title when replacing commitment is in the same ack list
  assert.deepEqual(resolveSupersededBy(ack, oldItem.supersededBy), {
    id: "c-new",
    label: "Compact header layout pass",
    foundInAck: true,
  });

  // Falls back to id when replacing commitment is outside this ack list
  assert.deepEqual(resolveSupersededBy(ack, orphanItem.supersededBy), {
    id: "c-external-9",
    label: "c-external-9",
    foundInAck: false,
  });

  assert.equal(resolveSupersededBy(ack, undefined), null);
});

test("oneChatAck parses numeric revision and buildRevision (including 0) alongside strings and enforces ready_to_try staleness", () => {
  assert.equal(cleanRevision(0), "0");
  assert.equal(cleanRevision(1), "1");
  assert.equal(cleanRevision(-1), undefined);
  assert.equal(cleanRevision(1.5), undefined);
  assert.equal(cleanRevision("  rev-12 "), "rev-12");

  const ack = normalizeOneChatAck({
    commitments: [
      { id: "cmt_1_aaaaaa", kind: "bug", title: "Numeric rev 1 / build 0", state: "building", revision: 1, buildRevision: 0 },
      { id: "cmt_2_bbbbbb", kind: "idea", title: "Numeric rev 0 / build 0", state: "ready_to_try", revision: 0, buildRevision: 0 },
      { id: "cmt_3_cccccc", kind: "work", title: "Numeric rev 2 / build 1 (stale)", state: "ready_to_try", revision: 2, buildRevision: 1 },
      { id: "cmt_4_dddddd", kind: "work", title: "Numeric rev 2 / build 2 (current)", state: "ready_to_try", revision: 2, buildRevision: 2 },
      { id: "cmt_5_eeeeee", kind: "feedback", title: "String rev-3 / build rev-3", state: "ready_to_try", revision: "rev-3", buildRevision: "rev-3" },
    ],
  });

  assert.ok(ack);
  assert.equal(ack.commitments.length, 5);
  assert.equal(ack.commitments[0].revision, "1");
  assert.equal(ack.commitments[0].buildRevision, "0");
  assert.equal(ack.commitments[1].revision, "0");
  assert.equal(ack.commitments[1].buildRevision, "0");
  assert.equal(ack.commitments[4].revision, "rev-3");
  assert.equal(ack.commitments[4].buildRevision, "rev-3");

  assert.equal(isCommitmentReadyToTry(ack.commitments[0]), false);
  assert.equal(isCommitmentReadyToTry(ack.commitments[1]), false);
  assert.equal(isCommitmentReadyToTry(ack.commitments[2]), false);
  assert.equal(isCommitmentReadyToTry(ack.commitments[3]), true);
  assert.equal(isCommitmentReadyToTry(ack.commitments[4]), true);
});

test("oneChatLiveAdapter fetches K2 commitments, hydrates state transitions + superseded links, and handles demo/errors gracefully", async () => {
  assert.equal(
    commitmentsEndpointUrl({ teamId: "vibesquad", laneId: "desk" }),
    "/api/commitments?teamId=vibesquad&laneId=desk",
  );

  // ?demo=1 skips network calls cleanly
  let demoCalls = 0;
  const demoRes = await fetchLiveCommitments(
    { teamId: "vibesquad", laneId: "desk" },
    {
      demo: true,
      fetchImpl: async () => {
        demoCalls += 1;
        throw new Error("should not be called in demo mode");
      },
    },
  );
  assert.deepEqual(demoRes, { ok: true, commitments: [], skipped: true });
  assert.equal(demoCalls, 0);

  // Network error / non-200 fails gracefully without throwing
  const errRes = await fetchLiveCommitments(
    { teamId: "vibesquad", laneId: "desk" },
    { demo: false, fetchImpl: async () => new Response("nope", { status: 503 }) },
  );
  assert.deepEqual(errRes, { ok: false, commitments: [] });

  const throwRes = await fetchLiveCommitments(
    { teamId: "vibesquad", laneId: "desk" },
    { demo: false, fetchImpl: async () => { throw new Error("ECONNREFUSED"); } },
  );
  assert.deepEqual(throwRes, { ok: false, commitments: [] });

  // Live K2 payload hydration
  let requestedUrl = "";
  const liveRes = await fetchLiveCommitments(
    { teamId: "vibesquad", laneId: "desk" },
    {
      demo: false,
      fetchImpl: async (url) => {
        requestedUrl = String(url);
        return new Response(
          JSON.stringify({
            ok: true,
            teamId: "vibesquad",
            laneId: "desk",
            commitments: [
              {
                id: "cmt_abc_111111",
                kind: "bug",
                title: "Fix drag reorder snap-back",
                state: "ready_to_try",
                revision: 2,
                buildRevision: 2,
                sourceMsgId: "msg-1",
                sourceIndex: 0,
                sha: "deadbeef",
                previewRef: "preview/desk-1",
              },
              {
                id: "cmt_abc_222222",
                kind: "idea",
                title: "Timeline beside Build",
                state: "superseded",
                revision: 2,
                buildRevision: 0,
                supersededBy: "cmt_abc_333333",
                sourceMsgId: "msg-1",
                sourceIndex: 1,
              },
              {
                id: "cmt_abc_333333",
                kind: "work",
                title: "Scope only Reorder fix",
                state: "adopted",
                revision: 1,
                buildRevision: 1,
                sourceMsgId: "msg-2",
                sourceIndex: 0,
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    },
  );

  assert.equal(requestedUrl, "/api/commitments?teamId=vibesquad&laneId=desk");
  assert.equal(liveRes.ok, true);
  assert.equal(liveRes.commitments.length, 3);

  const initialAck = normalizeOneChatAck({
    summary: "Split your message",
    commitments: [
      { id: "cmt_abc_111111", kind: "bug", title: "Fix drag reorder snap-back", state: "noted", revision: 1, buildRevision: 0 },
      { id: "cmt_abc_222222", kind: "idea", title: "Timeline beside Build", state: "claimed", revision: 1, buildRevision: 0 },
    ],
  });
  assert.ok(initialAck);

  const hydrated = hydrateOneChatAck(initialAck, liveRes.commitments);
  assert.equal(hydrated.commitments[0].state, "ready_to_try");
  assert.equal(isCommitmentReadyToTry(hydrated.commitments[0]), true);
  assert.equal(hydrated.commitments[0].sha, "deadbeef");
  assert.equal(hydrated.commitments[1].state, "superseded");
  assert.deepEqual(
    resolveSupersededBy(hydrated, hydrated.commitments[1].supersededBy, liveRes.commitments),
    { id: "cmt_abc_333333", label: "Scope only Reorder fix", foundInAck: false },
  );
});

test("hydrateOneChatAck clears waitReason, waitNext, and supersededBy when omitted on live ledger match (M2)", () => {
  const inlineAck = normalizeOneChatAck({
    commitments: [
      {
        id: "cmt_wait_111111",
        kind: "bug",
        title: "Fix drag reorder snap-back",
        state: "held",
        waitReason: "waiting for owner GO",
        waitNext: "Resume build after approval",
        supersededBy: "cmt_other_999999",
        revision: 1,
        buildRevision: 0,
      },
      {
        id: "cmt_wait_222222",
        kind: "work",
        title: "Wire live adapter",
        state: "building",
        waitReason: "queued behind Reorder",
        waitNext: "Starts next",
        revision: 2,
        buildRevision: 1,
      },
    ],
  });
  assert.ok(inlineAck);

  const live = [
    {
      id: "cmt_wait_111111",
      kind: "bug",
      title: "Fix drag reorder snap-back",
      state: "building",
      revision: "1",
      buildRevision: "1",
    },
    {
      id: "cmt_wait_222222",
      kind: "work",
      title: "Wire live adapter",
      state: "ready_to_try",
      revision: "2",
      buildRevision: "2",
      sha: "cafe1234",
    },
  ];

  const hydrated = hydrateOneChatAck(inlineAck, live);
  assert.equal(hydrated.commitments[0].state, "building");
  assert.equal(hydrated.commitments[0].waitReason, undefined);
  assert.equal(hydrated.commitments[0].waitNext, undefined);
  assert.equal(hydrated.commitments[0].supersededBy, undefined);
  assert.equal(hydrated.commitments[1].state, "ready_to_try");
  assert.equal(hydrated.commitments[1].waitReason, undefined);
  assert.equal(hydrated.commitments[1].waitNext, undefined);
  assert.equal(isCommitmentReadyToTry(hydrated.commitments[1]), true);
});

test("lane-scoped commitment change signal fires on idle ledger hold and scopes runnerBridge listeners (M1, L1)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-cmt-signal-"));
  const events = [];
  const offLedger = onCommitmentChange((ev) => events.push(ev), { rootDir: dir });

  let deskHits = 0;
  let otherHits = 0;
  const offDesk = subscribeCommitmentChanges({ teamId: "VibeSquad", laneId: "Desk" }, () => { deskHits += 1; });
  const offOther = subscribeCommitmentChanges({ teamId: "VibeSquad", laneId: "Bug" }, () => { otherHits += 1; });

  try {
    const scope = { teamId: "vibesquad", laneId: "desk" };
    const opts = { rootDir: dir };
    const added = await addCommitment(scope, {
      kind: "work",
      title: "Verify idle hold refresh",
      sourceMsgId: "msg-idle-1",
      sourceIndex: 0,
    }, opts);
    await transitionCommitment(scope, added.commitment.id, "claimed", {}, opts);
    await transitionCommitment(scope, added.commitment.id, "building", {}, opts);
    await markReady(scope, added.commitment.id, { buildRevision: 1, currentStampCommit: "abc1234", sha: "abc1234" }, opts);
    events.length = 0;

    // Simulate a hold arriving from the ledger while the chat timeline is idle (no new messages).
    const held = await holdCommitment(scope, added.commitment.id, { waitReason: "Owner paused slice" }, opts);
    assert.equal(held.commitment.state, "held");
    assert.equal(events.length, 1);
    assert.equal(events[0].teamId, "vibesquad");
    assert.equal(events[0].laneId, "desk");

    // Forward the SSE event payload through runnerBridge's lane-scoped listener.
    notifyCommitmentChange(events[0].teamId, events[0].laneId);
    assert.equal(deskHits, 1);
    assert.equal(otherHits, 0);
  } finally {
    offDesk();
    offOther();
    offLedger();
    rmSync(dir, { recursive: true, force: true });
  }

  // Verify useLiveCommitments keys snapshot by scopeKey and Timeline formats numeric revisions with r-prefix.
  const adapterSrc = readSrc("oneChatLiveAdapter.ts");
  assert.match(adapterSrc, /snapshot\.scopeKey === scopeKey \? snapshot\.commitments : \[\]/);
  assert.match(adapterSrc, /subscribeCommitmentChanges/);
  assert.equal(formatRevisionLabel("1"), "r1");
  assert.equal(formatRevisionLabel("rev-12"), "rev-12");
  const timelineSrc = readSrc("Timeline.tsx");
  assert.match(timelineSrc, /formatRevisionLabel\(c\.revision\)/);
});

// ── 2. Concrete delivery-wait reason in Composer (idea-3072) ──────────────────

test("describeQueueWait returns null when nothing is queued (hidden when not waiting)", () => {
  assert.equal(describeQueueWait({ status: "running", openToolName: "Bash" }, []), null);
  assert.equal(describeQueueWait({ status: "running", openToolName: "Bash" }, undefined), null);
});

test("describeQueueWait explains active tool, running turn, restart, provider queue, server waitReason, and fallback", () => {
  const item = [{ text: "Please check mobile padding next" }];

  // Active tool in flight
  const toolWait = describeQueueWait({ status: "running", title: "Overlord", openToolName: "Bash" }, item);
  assert.ok(toolWait);
  assert.match(toolWait.why, /Bash/);
  assert.match(toolWait.why, /Overlord/);
  assert.match(toolWait.next, /Sends automatically when this turn finishes/);
  assert.match(toolWait.steerEffect, /Interrupts Bash/);
  assert.equal(toolWait.canSteerNow, true);

  // Running turn without active tool
  const turnWait = describeQueueWait({ status: "running", title: "Overlord" }, item);
  assert.ok(turnWait);
  assert.match(turnWait.why, /Overlord's current turn to finish/);
  assert.match(turnWait.steerEffect, /Interrupts and steers the current turn right now/);

  // Restarting
  const restartWait = describeQueueWait({ status: "initializing", title: "Overlord" }, item);
  assert.ok(restartWait);
  assert.match(restartWait.why, /finish restarting/);
  assert.match(restartWait.next, /back online/);
  assert.equal(restartWait.canSteerNow, false);

  // Provider queue
  const slotWait = describeQueueWait({ status: "running", queued: { ahead: 2 } }, item);
  assert.ok(slotWait);
  assert.match(slotWait.why, /2 earlier turns/);
  assert.match(slotWait.next, /turn slot opens/);

  // Server-provided waitReason / waitNext / steerEffect
  const serverWait = describeQueueWait(
    { status: "running", openToolName: "Bash" },
    [{
      text: "Hold on",
      waitReason: "Waiting for CI verification step to finish",
      waitNext: "Sends right after CI reports back",
      steerEffect: "Pauses CI wait and steers Overlord immediately",
    }],
  );
  assert.ok(serverWait);
  assert.equal(serverWait.why, "Waiting for CI verification step to finish");
  assert.equal(serverWait.next, "Sends right after CI reports back");
  assert.equal(serverWait.steerEffect, "Pauses CI wait and steers Overlord immediately");

  // Truthful fallback when idle/unknown status still has a queued item (never invent a running turn)
  const fallbackWait = describeQueueWait({ status: "idle" }, item);
  assert.ok(fallbackWait);
  assert.equal(fallbackWait.why, "Waiting for the chat to be ready");
  assert.equal(fallbackWait.next, "Sends automatically");
  assert.equal(fallbackWait.steerEffect, "Sends right now instead of waiting");
  assert.equal(fallbackWait.canSteerNow, true);
});

test("describeQueueWait translates locked steerEffect enums and honors explicit deliveryBlocked === false", () => {
  assert.equal(
    formatSteerEffect("interrupt"),
    "Interrupts the current turn/build and steers right now",
  );
  assert.equal(
    formatSteerEffect("note"),
    "Adds a note to the current turn without stopping it",
  );
  assert.equal(
    formatSteerEffect("new"),
    "Starts a separate new commitment immediately",
  );
  assert.equal(formatSteerEffect("Custom steer message"), "Custom steer message");

  for (const effect of ["interrupt", "note", "new"]) {
    const wait = describeQueueWait(
      { status: "running", title: "Overlord" },
      [{ text: "Steer now", steerEffect: effect }],
    );
    assert.ok(wait);
    assert.equal(wait.steerEffect, ONE_CHAT_STEER_EFFECT_COPY[effect]);
  }

  // Explicit deliveryBlocked === false on all items + no blocking state => not delivery-blocked (hide banner)
  assert.equal(
    describeQueueWait(
      { status: "idle" },
      [
        { text: "Item 1", deliveryBlocked: false },
        { text: "Item 2", deliveryBlocked: false },
      ],
    ),
    null,
  );
  assert.equal(
    composerSendTitle({ status: "idle" }, [{ text: "Item 1", deliveryBlocked: false }]),
    undefined,
  );

  // Explicit deliveryBlocked === false still shows wait when a blocking state exists (e.g. running)
  const runningUnblocked = describeQueueWait(
    { status: "running", title: "Overlord" },
    [{ text: "Item 1", deliveryBlocked: false }],
  );
  assert.ok(runningUnblocked);
  assert.match(runningUnblocked.why, /Overlord's current turn/);

  // Explicit deliveryBlocked === true shows wait even when agent status is idle
  const explicitBlocked = describeQueueWait(
    { status: "idle" },
    [{ text: "Item 1", deliveryBlocked: true, waitReason: "Waiting on server delivery lock" }],
  );
  assert.ok(explicitBlocked);
  assert.equal(explicitBlocked.why, "Waiting on server delivery lock");
});

test("composerSendTitle reflects truthful wait/steer state and Composer renders wait details + steer tooltip", () => {
  assert.equal(composerSendTitle({ status: "idle" }, []), undefined);

  const busyTitle = composerSendTitle({ status: "running", openToolName: "Bash" }, []);
  assert.ok(busyTitle);
  assert.match(busyTitle, /Bash/);
  assert.match(busyTitle, /Send this now/);

  const queuedTitle = composerSendTitle(
    { status: "running", title: "Overlord" },
    [{ text: "Next task", waitReason: "Waiting for build check" }],
  );
  assert.ok(queuedTitle);
  assert.match(queuedTitle, /Waiting for build check/);
  assert.match(queuedTitle, /Send this now:/);

  const composerSrc = readSrc("Composer.tsx");
  assert.match(composerSrc, /queuedItems && queuedItems\.length > 0 && queueWait/);
  assert.match(composerSrc, /data-testid="composer-queue-wait"/);
  assert.match(composerSrc, /disabled=\{!queueWait\.canSteerNow\}/);
  assert.match(composerSrc, /aria-describedby=\{queueSteerId\}/);
  assert.match(composerSrc, /id=\{queueSteerId\} className="one-chat-queue-steer"/);
  assert.match(composerSrc, /role="status"/);
  assert.match(composerSrc, /aria-live="polite"/);
  assert.match(composerSrc, /aria-label="Remove queued message and restore to draft"/);
  assert.match(composerSrc, /Send now unavailable:/);
  assert.match(composerSrc, /title=\{queueWait\.steerEffect\}/);
  assert.match(composerSrc, /sendTitle=\{sendTitle\}/);
  const oneChatCss = readSrc("oneChat.css");
  assert.match(oneChatCss, /\.btn\.ok\.composer-send-now-btn:disabled\s*\{[^}]*cursor:\s*not-allowed;/);
  assert.match(oneChatCss, /\.composer-send-now-btn\s*\{[^}]*min-height:\s*44px;/);
  assert.match(oneChatCss, /\.composer-queued-cancel-btn\s*\{[^}]*min-width:\s*44px;[^}]*min-height:\s*44px;/);
});

// ── 3. Expandable backstage summary (src/Timeline.tsx + oneChatBackstage.ts) ──

test("backstage folds routine handoffs, restarts, routing, and check-ins while keeping decisions & mixed-intent acks visible", () => {
  const hasVsFence = (text) => /```[ \t]*vs:/i.test(text);
  const isFailedTool = (item) => item?.type === "tool_call" && item?.status === "error";

  const entries = [
    { seqStart: 0, turnOwner: "owner", item: { type: "user_message", text: "Fix bug, note feedback, log idea" } },
    {
      seqStart: 1,
      turnOwner: "agent",
      turnEnd: true,
      item: {
        type: "assistant_message",
        text: "Got it.\n```vs:ack\n{\"commitments\":[{\"kind\":\"bug\",\"title\":\"Fix snap-back\",\"state\":\"building\"}]}\n```",
      },
    },
    { seqStart: 2, turnOwner: "agent", turnEnd: true, item: { type: "handoff", text: "Handoff to @desk worker" } },
    { seqStart: 3, turnOwner: "agent", turnEnd: true, item: { type: "restart", text: "Restarted worker after context cap" } },
    { seqStart: 4, turnOwner: "agent", turnEnd: true, item: { type: "failover", text: "Routing failover to backup provider" } },
    { seqStart: 5, turnOwner: "agent", turnEnd: true, item: { type: "assistant_message", text: "Routine status check-in: all green" } },
    {
      seqStart: 6,
      turnOwner: "agent",
      turnEnd: true,
      oneChatAck: { commitments: [{ kind: "feedback", title: "Compact header", state: "noted" }] },
      item: { type: "assistant_message", text: "Tracked your feedback." },
    },
    { seqStart: 7, turnOwner: "agent", turnEnd: true, item: { type: "decision", text: "Need approval on scope" } },
    { seqStart: 8, turnOwner: "agent", turnEnd: true, item: { type: "blocker", text: "Material blocker: missing API key" } },
    { seqStart: 9, turnOwner: "agent", turnEnd: true, item: { type: "assistant_message", text: "Changed outcome", outcomeChanged: true } },
    { seqStart: 10, turnOwner: "agent", turnEnd: true, item: { type: "assistant_message", text: "Second routine check-in" } },
  ];

  assert.equal(hasOneChatAck(entries[1]), true);
  assert.equal(hasOneChatAck(entries[6]), true);

  const runs = computeBackstageRuns(entries, false, { hasVsFence, isFailedTool });

  // Owner message + mixed-intent acks + decision + blocker + changed outcome stay visible (not in runs)
  for (const idx of [0, 1, 6, 7, 8, 9]) {
    assert.equal(runs.has(entries[idx]), false, `entry ${idx} must stay visible in main thread`);
  }

  // Routine handoff + restart + failover + status check-in fold into one backstage run
  const firstRun = runs.get(entries[2]);
  assert.ok(firstRun);
  assert.equal(runs.get(entries[3]), firstRun);
  assert.equal(runs.get(entries[4]), firstRun);
  assert.equal(runs.get(entries[5]), firstRun);
  assert.equal(firstRun.count, 4);
  assert.deepEqual(firstRun.categories, ["handoffs", "restarts", "routing", "status"]);
  assert.equal(
    formatBackstageSummary(firstRun, false),
    "4 agent updates (handoffs, restarts, routing, status) · Show",
  );
  assert.equal(
    formatBackstageSummary(firstRun, true),
    "4 agent updates (handoffs, restarts, routing, status) · Hide",
  );

  // Plain routine check-in preserves concise label compatible with desk-backstage-e2e
  const secondRun = runs.get(entries[10]);
  assert.ok(secondRun);
  assert.notEqual(secondRun, firstRun);
  assert.equal(secondRun.count, 1);
  assert.equal(formatBackstageSummary(secondRun, false), "1 agent update · Show");
  assert.equal(formatBackstageSummary(secondRun, true), "1 agent update · Hide");
});

test("idea-3107: non-owner turns running vs log decision (including review-override-auth) stay collapsed in backstageRuns while needs-you & vs: callouts stay visible", () => {
  const hasVsFence = (text) => /```[ \t]*vs:/i.test(text);
  const isFailedTool = (item) => item?.type === "tool_call" && item?.status === "error";

  const entries = [
    // Turn 1: agent check-in triggering vs log decision "Overlord review-override-auth..."
    { seqStart: 0, turnOwner: "rn-agent-1", item: { type: "user_message", text: "Requesting review-override-auth" } },
    {
      seqStart: 1,
      turnOwner: "rn-agent-1",
      item: {
        type: "tool_call",
        name: "Bash",
        status: "done",
        detail: { command: 'vs log decision "Overlord review-override-auth granted for @desk"' },
      },
    },
    { seqStart: 2, turnOwner: "rn-agent-1", turnEnd: true, item: { type: "assistant_message", text: "Logged review-override-auth decision." } },

    // Turn 2: another non-owner turn running vs log decision via detail.input.command
    { seqStart: 3, turnOwner: "rn-agent-2", item: { type: "user_message", text: "Routine check-in" } },
    {
      seqStart: 4,
      turnOwner: "rn-agent-2",
      item: {
        type: "tool_call",
        name: "Bash",
        status: "done",
        detail: { input: { command: "vs log decision 'Routine bookkeeping'" } },
      },
    },
    { seqStart: 5, turnOwner: "rn-agent-2", turnEnd: true, item: { type: "assistant_message", text: "Ack." } },

    // Turn 3: non-owner turn with structured needs-you stays uncollapsed
    { seqStart: 6, turnOwner: "rn-agent-3", item: { type: "needs-you", text: "Owner decision needed" } },
    { seqStart: 7, turnOwner: "rn-agent-3", turnEnd: true, item: { type: "assistant_message", text: "Waiting on owner." } },

    // Turn 4: non-owner turn with fenced vs: callout stays uncollapsed
    {
      seqStart: 8,
      turnOwner: "rn-agent-4",
      turnEnd: true,
      item: { type: "assistant_message", text: "Need approval:\n```vs:decision\nsummary: Approve?\n```" },
    },
  ];

  const runs = computeBackstageRuns(entries, false, { hasVsFence, isFailedTool });

  const collapsedRun = runs.get(entries[0]);
  assert.ok(collapsedRun, "review-override-auth turn must collapse into backstage");
  for (const idx of [0, 1, 2, 3, 4, 5]) {
    assert.equal(runs.get(entries[idx]), collapsedRun, `entry ${idx} should be in the collapsed backstage run`);
  }
  assert.equal(collapsedRun.count, 2);

  for (const idx of [6, 7, 8]) {
    assert.equal(runs.has(entries[idx]), false, `entry ${idx} (needs-you / vs: callout) must stay uncollapsed`);
  }
});

// ── 4. Scoped CSS contract for src/oneChat.css ────────────────────────────────

test("src/oneChat.css scopes every selector under html[data-vibe=\"boring\"] with dark & light tokens", () => {
  const css = readSrc("oneChat.css").replace(/\/\*[\s\S]*?\*\//g, "");
  const selectors = css
    .split("}")
    .map((b) => b.replace(/@(?:media|container)[^{]*\{/g, "").split("{")[0])
    .flatMap((s) => s.split(","))
    .map((s) => s.trim())
    .filter(Boolean);
  assert.ok(selectors.length >= 20);
  for (const s of selectors) {
    assert.ok(s.startsWith('html[data-vibe="boring"]'), `unscoped selector in oneChat.css: ${s}`);
  }
  assert.match(css, /html\[data-vibe="boring"\]\[data-theme="light"\]/);
});

// ── 5. Phone layout (390x844 & 320x568, dark & light) Playwright regression ───

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skipBrowser = browserSkipReason({ pw, exe });

test("phone layout at 390x844 and 320x568 keeps mixed-intent ack titles readable and queued wait banner within viewport", { timeout: 180_000 + BROWSER_SLOT_WAIT_MS, skip: skipBrowser }, async (t) => {
  const agents = [
    {
      id: "rn-overlord",
      title: "Overlord",
      status: "running",
      openToolName: "Bash",
      cwd: "/workspace/project",
      provider: "codex",
      labels: { team: "project", lane: "hub", role: "lead" },
    },
  ];
  const teams = [{ id: "project", name: "Project", lanes: [{ id: "hub", name: "Hub", hub: true }] }];
  const ackFence = JSON.stringify({
    summary: "Split your message into 3 tracked items",
    commitments: [
      { id: "c1", kind: "feedback", title: "Tighten header spacing on narrow screens", state: "noted" },
      {
        id: "c2",
        kind: "work",
        title: "Ship One Chat composer delivery-wait banner",
        state: "building",
        waitReason: "queued because Reorder is building",
        revision: "rev-12",
      },
      { id: "c3", kind: "idea", title: "Add quick keyboard filter for Try builds", state: "ready_to_try" },
    ],
  });
  const events = [
    { type: "input", seq: 0, ts: 1700000000000, owner: true, text: "Tighten header, ship banner, add filter" },
    { type: "output", seq: 1, ts: 1700000000001, text: `Got it.\n\`\`\`vs:ack\n${ackFence}\n\`\`\`` },
    { type: "turn_done", seq: 2, ts: 1700000000002 },
  ];
  const entries = toTimeline(events);
  const queuedStorage = {
    "rn-overlord": [
      {
        id: "q-1",
        text: "Please check mobile padding next and make sure the queued wait banner wraps cleanly without clipping",
        createdAt: 1700000000100,
      },
    ],
  };

  await withBrowserSession({ signal: t.signal, workTimeoutMs: 180_000, chromium: pw.chromium, exe }, async ({ baseUrl, openPage }) => {
    for (const [width, height] of [[390, 844], [320, 568]]) {
      for (const theme of ["dark", "light"]) {
        await t.test(`${width}x${height} (${theme})`, async () => {
          const { page } = await openPage({
            url: null,
            contextOptions: { viewport: { width, height }, colorScheme: theme },
            initScript: `
              localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1");
              localStorage.setItem("vs.firstRunDone", "1");
              localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme": ${JSON.stringify(theme)}, "app.vibe": "boring"}));
              localStorage.setItem("vs.composer-queue", ${JSON.stringify(JSON.stringify(queuedStorage))});
              class FixtureEventSource {
                constructor() {
                  setTimeout(() => {
                    this.onopen?.();
                    this.onmessage?.({ data: JSON.stringify({ kind: "roster", agents: ${JSON.stringify(agents)} }) });
                  }, 50);
                }
                close() {}
              }
              window.EventSource = FixtureEventSource;
            `,
            routeHandlers: [
              ["**/api/teams", (route) => route.fulfill({ json: { teams, folders: [] } })],
              [/\/__vibesquad\/log(?:\?|$)/, (route) => route.fulfill({ json: [] })],
              ["**/__vibesquad/decisions", (route) => route.fulfill({ json: { ok: true, items: [], count: 0, agentsOk: true } })],
              ["**/__vibesquad/proposals/find*", (route) => route.fulfill({ json: { ok: true, items: [] } })],
              ["**/__vibesquad/scheduler/status", (route) => route.fulfill({ json: { ok: true, projects: {}, work: [] } })],
              ["**/__vibesquad/first-run/status", (route) => route.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
              ["**/__vibesquad/health", (route) => route.fulfill({ json: { ok: true, lanEnabled: false } })],
              ["**/__vibesquad/runner/status", (route) => route.fulfill({ json: { enabled: true } })],
              [/\/runner\/agents\/[^/]+\/timeline\?/, (route) => route.fulfill({ json: { entries, hasOlder: false } })],
            ],
          });

          await page.goto(`${baseUrl}/?team=project&agent=rn-overlord`);
          await page.getByTestId("phone-cockpit").waitFor({ timeout: 10_000 });
          const chatTab = page.locator("#shell-v2-phone-tab-chat");
          if (await chatTab.count()) await chatTab.click();
          const overlordTab = page.getByRole("tab", { name: "Overlord" });
          if (await overlordTab.count()) await overlordTab.click();
          const ackCard = page.getByTestId("one-chat-ack");
          const banner = page.getByTestId("composer-queued-banner");
          await ackCard.waitFor({ timeout: 10_000 });
          await banner.waitFor({ timeout: 10_000 });

          const measured = await page.evaluate(() => {
            const rectOf = (el) => {
              const r = el.getBoundingClientRect();
              return {
                left: Math.round(r.left * 10) / 10,
                right: Math.round(r.right * 10) / 10,
                width: Math.round(r.width * 10) / 10,
                height: Math.round(r.height * 10) / 10,
                scrollWidth: el.scrollWidth,
                clientWidth: el.clientWidth,
              };
            };
            const titles = Array.from(document.querySelectorAll(".one-chat-ack-title")).map((el) => ({
              text: el.textContent?.trim(),
              ...rectOf(el),
            }));
            const ack = rectOf(document.querySelector('[data-testid="one-chat-ack"]'));
            const bannerEl = document.querySelector('[data-testid="composer-queued-banner"]');
            const sendNowEl = document.querySelector('[data-testid="composer-send-now-btn"]');
            const cancelEl = document.querySelector('[data-testid="composer-queued-cancel-btn"]');
            const steerEl = document.querySelector('[data-testid="composer-queue-steer"]');
            return {
              ack,
              titles,
              banner: rectOf(bannerEl),
              sendNow: rectOf(sendNowEl),
              cancel: rectOf(cancelEl),
              steer: rectOf(steerEl),
            };
          });

          const minTitleWidth = width >= 390 ? 150 : 110;
          t.diagnostic(
            `${width}x${height} ${theme}: ack.right=${measured.ack.right} titles=[${measured.titles.map((x) => `${x.width}px(r=${x.right})`).join(", ")}] banner=${measured.banner.scrollWidth}/${measured.banner.clientWidth}(r=${measured.banner.right}) sendNow.r=${measured.sendNow.right} cancel.r=${measured.cancel.right} steer.r=${measured.steer.right}`,
          );
          assert.equal(measured.titles.length, 3);
          for (const title of measured.titles) {
            assert.ok(
              title.width > minTitleWidth,
              `${width}x${height} ${theme}: title "${title.text}" width=${title.width}px <= ${minTitleWidth}px`,
            );
            assert.ok(
              title.right <= width + 0.5,
              `${width}x${height} ${theme}: title "${title.text}" right=${title.right}px > ${width}px`,
            );
          }
          assert.ok(
            measured.ack.right <= width + 0.5,
            `${width}x${height} ${theme}: ack right=${measured.ack.right}px > ${width}px`,
          );
          assert.ok(
            measured.banner.scrollWidth <= measured.banner.clientWidth + 1,
            `${width}x${height} ${theme}: banner scrollWidth=${measured.banner.scrollWidth} > clientWidth=${measured.banner.clientWidth}`,
          );
          assert.ok(
            measured.banner.right <= width + 0.5,
            `${width}x${height} ${theme}: banner right=${measured.banner.right}px > ${width}px`,
          );
          assert.ok(
            measured.sendNow.right <= width + 0.5,
            `${width}x${height} ${theme}: sendNow right=${measured.sendNow.right}px > ${width}px`,
          );
          assert.ok(
            measured.cancel.right <= width + 0.5,
            `${width}x${height} ${theme}: cancel right=${measured.cancel.right}px > ${width}px`,
          );
          assert.ok(
            measured.steer.right <= width + 0.5,
            `${width}x${height} ${theme}: steer right=${measured.steer.right}px > ${width}px`,
          );
          await page.close();
        });
      }
    }
  });
});

// ── 6. One Chat UX polish: backstage preamble/unowned leaks + provider switcher ──

test("backstage folds thinking/tool_call preamble in owner-callout turns and unowned steps between non-owner turns", () => {
  const hasVsFence = (text) => /```[ \t]*vs:/i.test(text);
  const isFailedTool = (item) => item?.type === "tool_call" && item?.status === "error";

  const entries = [
    // Owner turn stays completely visible
    { seqStart: 0, turnOwner: "owner", item: { type: "user_message", text: "Status?" } },
    { seqStart: 1, turnOwner: "owner", item: { type: "reasoning", text: "Checking..." } },
    { seqStart: 2, turnOwner: "owner", item: { type: "tool_call", name: "Bash", status: "completed", detail: { type: "shell", command: "git status" } } },
    { seqStart: 3, turnOwner: "owner", turnEnd: true, item: { type: "assistant_message", text: "All good." } },

    // Non-owner routine turn followed by unowned reasoning/tool_call steps (missing turnOwner)
    { seqStart: 4, turnOwner: "rn-lane-1", item: { type: "user_message", senderId: "rn-lane-1", text: "Lane 1 ping" } },
    { seqStart: 5, item: { type: "reasoning", text: "Internal thinking without turnOwner" } },
    { seqStart: 6, item: { type: "tool_call", name: "Bash", status: "completed", detail: { type: "shell", command: "cd /home/user && ls" } } },
    { seqStart: 7, turnEnd: true, item: { type: "assistant_message", text: "Routine ack" } },

    // Orphan unowned reasoning + tool_call between non-owner turns
    { seqStart: 8, item: { type: "reasoning", text: "Between-turn thought" } },
    { seqStart: 9, turnEnd: true, item: { type: "tool_call", name: "Bash", status: "completed", detail: { type: "shell", command: "cd /home/user && pwd" } } },

    // Non-owner turn with thinking/tool_call preamble + owner-facing callout card
    { seqStart: 10, turnOwner: "rn-lane-2", item: { type: "user_message", senderId: "rn-lane-2", text: "Lane 2 needs decision" } },
    { seqStart: 11, turnOwner: "rn-lane-2", item: { type: "reasoning", text: "Evaluating decision" } },
    { seqStart: 12, turnOwner: "rn-lane-2", item: { type: "tool_call", name: "Bash", status: "completed", detail: { type: "shell", command: "cd /home/user && git diff" } } },
    { seqStart: 13, turnOwner: "rn-lane-2", item: { type: "tool_call", name: "Bash", status: "error", detail: { type: "shell", command: "failing cmd" } } },
    {
      seqStart: 14,
      turnOwner: "rn-lane-2",
      turnEnd: true,
      item: { type: "assistant_message", text: "Need approval\n```vs:decision\nsummary: Ship it?\ndo: Ship\n```" },
    },
  ];

  const runs = computeBackstageRuns(entries, true, { hasVsFence, isFailedTool });

  // Owner turn (0..3) stays visible
  for (const idx of [0, 1, 2, 3]) {
    assert.equal(runs.has(entries[idx]), false, `owner entry ${idx} must stay visible`);
  }

  // Non-owner routine turn + unowned work and reply (4..7), orphan steps (8..9), and preamble (11..12) fold
  for (const idx of [4, 5, 6, 7, 8, 9, 11, 12]) {
    assert.ok(runs.has(entries[idx]), `internal/non-owner entry ${idx} must fold into backstage`);
  }

  // Failed tool (13) and owner callout (14) stay visible
  assert.equal(runs.has(entries[13]), false, "failed tool in compactOverlordChat must stay visible");
  assert.equal(runs.has(entries[14]), false, "owner callout must stay visible");
});

test("backstage keeps an unowned assistant reply visible directly after non-owner input without turnEnd", () => {
  const entries = [
    { seqStart: 0, turnOwner: "rn-lane-1", item: { type: "user_message", senderId: "rn-lane-1", text: "Lane 1 ping" } },
    { seqStart: 1, item: { type: "assistant_message", text: "Unowned assistant reply" } },
  ];

  const runs = computeBackstageRuns(entries, true, {
    hasVsFence: (text) => /```[ \t]*vs:/i.test(text),
    isFailedTool: (item) => item?.type === "tool_call" && item?.status === "error",
  });

  assert.ok(runs.has(entries[0]), "non-owner input must fold into backstage");
  assert.equal(runs.has(entries[1]), false, "unowned assistant reply must stay visible");
});

test("backstage folds direct unowned one-line acks and system pings with clean turnEnd while keeping owner turns visible", () => {
  const opts = {
    hasVsFence: (text) => /```[ \t]*vs:/i.test(text),
    isFailedTool: (item) => item?.type === "tool_call" && item?.status === "error",
  };
  const entries = [
    { seqStart: 0, turnOwner: "owner", item: { type: "user_message", owner: true, text: "Before" } },
    { seqStart: 1, turnOwner: "owner", turnEnd: true, item: { type: "assistant_message", text: "Before reply" } },
    // Direct unowned ack after agent message (no tool/reasoning step)
    { seqStart: 2, turnOwner: "rn-lane-1", item: { type: "user_message", senderId: "rn-lane-1", text: "Lane 1 ping" } },
    { seqStart: 3, turnEnd: true, item: { type: "assistant_message", text: "Noted." } },
    // Direct unowned ack after system ping (legacy owner:true + serverPing:true without turnOwner)
    { seqStart: 4, item: { type: "user_message", owner: true, serverPing: true, text: "Watch ping" } },
    { seqStart: 5, turnEnd: true, item: { type: "assistant_message", text: "Checked." } },
    // Direct unowned ack after bare owner:false message without turnOwner
    { seqStart: 6, item: { type: "user_message", owner: false, text: "External ping" } },
    { seqStart: 7, turnEnd: true, item: { type: "assistant_message", text: "Ok." } },
    // Multi-row unowned stream replies in one closed non-owner turn
    { seqStart: 8, turnOwner: "rn-lane-2", item: { type: "user_message", senderId: "rn-lane-2", text: "Lane 2 ping" } },
    { seqStart: 9, item: { type: "assistant_message", text: "Checking..." } },
    { seqStart: 10, turnEnd: true, item: { type: "assistant_message", text: "All green." } },
    // Trailing owner turn
    { seqStart: 11, turnOwner: "owner", item: { type: "user_message", owner: true, text: "After" } },
    { seqStart: 12, turnOwner: "owner", turnEnd: true, item: { type: "assistant_message", text: "After reply" } },
  ];

  for (const compactOverlordChat of [true, false]) {
    const runs = computeBackstageRuns(entries, compactOverlordChat, opts);
    for (const idx of [0, 1, 11, 12]) {
      assert.equal(runs.has(entries[idx]), false, `owner entry ${idx} must stay visible (compact=${compactOverlordChat})`);
    }
    const run = runs.get(entries[2]);
    assert.ok(run, `direct agent ack must fold (compact=${compactOverlordChat})`);
    assert.equal(run.count, 4);
    assert.equal(formatBackstageSummary(run, false), "4 agent updates · Show");
    assert.equal(formatBackstageSummary(run, true), "4 agent updates · Hide");
    for (let idx = 2; idx <= 10; idx++) {
      assert.equal(runs.get(entries[idx]), run, `entry ${idx} must share one backstage run (compact=${compactOverlordChat})`);
    }
    // Expanding the run preserves exact chronology with surrounding owner entries.
    const expandedOrder = entries.filter((e) => !runs.has(e) || runs.get(e) === run).map((e) => e.seqStart);
    assert.deepEqual(expandedOrder, entries.map((e) => e.seqStart));
    const collapsedOrder = entries.filter((e) => !runs.has(e)).map((e) => e.seqStart);
    assert.deepEqual(collapsedOrder, [0, 1, 11, 12]);
  }
});

test("backstage keeps owner reply visible when non-owner input is queued or interleaved without closing the owner turn", () => {
  const opts = {
    hasVsFence: (text) => /```[ \t]*vs:/i.test(text),
    isFailedTool: (item) => item?.type === "tool_call" && item?.status === "error",
  };
  // 1. Unowned agent ping arriving while an owner turn is still open (no turnEnd/ownerBoundary before it).
  const unownedMidOwner = [
    { seqStart: 0, turnOwner: "owner", item: { type: "user_message", owner: true, text: "Owner question" } },
    { seqStart: 1, item: { type: "user_message", senderId: "rn-lane-1", text: "Unowned mid-turn ping" } },
    { seqStart: 2, turnEnd: true, item: { type: "assistant_message", text: "Owner answer" } },
  ];
  const r1 = computeBackstageRuns(unownedMidOwner, true, opts);
  assert.equal(r1.has(unownedMidOwner[2]), false, "unowned reply after unowned ping inside open owner turn must stay visible");

  // 2. Queued non-owner input with turnOwnerQueued while owner turn is active.
  const queuedMidOwner = [
    { seqStart: 0, turnOwner: "owner", item: { type: "user_message", owner: true, text: "Owner question" } },
    { seqStart: 1, turnOwner: "rn-lane-1", turnOwnerQueued: true, item: { type: "user_message", senderId: "rn-lane-1", text: "Queued agent ping" } },
    { seqStart: 2, turnEnd: true, item: { type: "assistant_message", text: "Owner answer" } },
  ];
  const r2 = computeBackstageRuns(queuedMidOwner, true, opts);
  assert.ok(r2.has(queuedMidOwner[1]), "queued agent input folds");
  assert.equal(r2.has(queuedMidOwner[2]), false, "unowned reply after queued agent input must stay visible");

  // 3. Agent steer stamped turnOwner: "owner" must not fold subsequent unowned reasoning or reply.
  const ownerSteer = [
    { seqStart: 0, turnOwner: "owner", item: { type: "user_message", owner: true, text: "Owner question" } },
    { seqStart: 1, turnOwner: "owner", item: { type: "user_message", senderId: "rn-lane-1", text: "Steered ping" } },
    { seqStart: 2, item: { type: "reasoning", text: "Owner-turn reasoning" } },
    { seqStart: 3, turnEnd: true, item: { type: "assistant_message", text: "Owner answer" } },
  ];
  const r3 = computeBackstageRuns(ownerSteer, true, opts);
  assert.equal(r3.has(ownerSteer[2]), false, "owner-turn reasoning after steered ping must stay visible");
  assert.equal(r3.has(ownerSteer[3]), false, "owner-turn reply after steered ping must stay visible");

  // 4. Real toTimeline interleaved queued ping followed by owner reply keeps owner reply visible.
  const interleaved = toTimeline([
    backstageTimelineEvent(0, "input", { text: "Owner ask", owner: true }),
    backstageTimelineEvent(1, "input", { text: "Queued ping", senderId: "rn-lane-1", ownTurn: true }),
    backstageTimelineEvent(2, "output", { text: "Reply to owner ask" }),
    backstageTimelineEvent(3, "turn_done"),
    backstageTimelineEvent(4, "inputs-consumed", { upTo: 1 }),
    backstageTimelineEvent(5, "output", { text: "Direct ack to queued ping" }),
    backstageTimelineEvent(6, "turn_done"),
    backstageTimelineEvent(7, "input", { text: "Next owner ask", owner: true }),
    backstageTimelineEvent(8, "output", { text: "Next owner reply" }),
    backstageTimelineEvent(9, "turn_done"),
  ]);
  const r4 = computeBackstageRuns(interleaved, true, opts);
  const byText = (text) => interleaved.find((e) => e.item?.text === text);
  assert.equal(r4.has(byText("Owner ask")), false);
  assert.equal(r4.has(byText("Reply to owner ask")), false);
  assert.ok(r4.has(byText("Queued ping")), "queued ping folds");
  assert.ok(r4.has(byText("Direct ack to queued ping")), "direct ack to queued ping folds once delivered and superseded");
  assert.equal(r4.has(byText("Next owner ask")), false);
  assert.equal(r4.has(byText("Next owner reply")), false);
});

test("backstage keeps owner-facing Try previews, decisions, needs-you, blockers, outcomes, and ambiguous/clipped direct replies visible", () => {
  const opts = {
    hasVsFence: (text) => /```[ \t]*vs:/i.test(text),
    isFailedTool: (item) => item?.type === "tool_call" && item?.status === "error",
  };
  const ownerFacingCases = [
    {
      label: "Try preview (oneChatAck ready_to_try)",
      entry: {
        seqStart: 2,
        turnEnd: true,
        oneChatAck: { commitments: [{ id: "c-try", kind: "work", title: "Try build", state: "ready_to_try", buildRevision: "rev-2" }] },
        item: { type: "assistant_message", text: "Preview is ready to try." },
      },
    },
    {
      label: "vs:decision with agent provenance",
      entry: {
        seqStart: 2,
        turnOwner: "rn-lane-1",
        turnEnd: true,
        item: { type: "assistant_message", text: "Approve?\n```vs:decision\nsummary: Ship it?\n```" },
      },
    },
    {
      label: "needs-you with agent provenance",
      entry: {
        seqStart: 2,
        turnOwner: "rn-lane-1",
        turnEnd: true,
        item: { type: "needs-you", text: "Owner action needed" },
      },
    },
    {
      label: "materialBlocker direct unowned reply",
      entry: {
        seqStart: 2,
        turnEnd: true,
        item: { type: "assistant_message", text: "Blocked on secret", materialBlocker: true },
      },
    },
    {
      label: "outcomeChanged direct unowned reply",
      entry: {
        seqStart: 2,
        turnEnd: true,
        item: { type: "assistant_message", text: "Plan changed", outcomeChanged: true },
      },
    },
  ];
  for (const tc of ownerFacingCases) {
    const entries = [
      { seqStart: 0, turnOwner: "rn-lane-1", item: { type: "user_message", senderId: "rn-lane-1", text: "Agent msg" } },
      { seqStart: 1, item: { type: "assistant_message", text: "Checking..." } },
      tc.entry,
      { seqStart: 3, turnOwner: "owner", item: { type: "user_message", owner: true, text: "Later" } },
      { seqStart: 4, turnOwner: "owner", turnEnd: true, item: { type: "assistant_message", text: "Later reply" } },
    ];
    const runs = computeBackstageRuns(entries, true, opts);
    assert.equal(runs.has(tc.entry), false, `${tc.label} must stay visible`);
    assert.equal(runs.has(entries[1]), false, `preceding unowned chunk before ${tc.label} fails open`);
  }

  // Clipped history starting at turnOwner-only assistant_message (no user_message) fails open.
  const clipped = [
    { seqStart: 0, turnOwner: "rn-lane-1", item: { type: "assistant_message", text: "Clipped row" } },
    { seqStart: 1, turnEnd: true, item: { type: "assistant_message", text: "Unowned reply after clipped row" } },
    { seqStart: 2, turnOwner: "owner", item: { type: "user_message", owner: true, text: "Owner" } },
    { seqStart: 3, turnOwner: "owner", turnEnd: true, item: { type: "assistant_message", text: "Owner reply" } },
  ];
  assert.equal(computeBackstageRuns(clipped, true, opts).has(clipped[1]), false, "clipped history without user_message stays visible");

  // Direct unowned reply interrupted by ownerBoundary or provider_switch fails open.
  const interrupted = [
    { seqStart: 0, turnOwner: "rn-lane-1", item: { type: "user_message", senderId: "rn-lane-1", text: "Ping" } },
    { seqStart: 1, ownerBoundary: true, item: { type: "assistant_message", text: "Interrupted reply" } },
    { seqStart: 2, turnOwner: "owner", item: { type: "user_message", owner: true, text: "Owner" } },
    { seqStart: 3, turnOwner: "owner", turnEnd: true, item: { type: "assistant_message", text: "Owner reply" } },
  ];
  assert.equal(computeBackstageRuns(interrupted, true, opts).has(interrupted[1]), false, "ownerBoundary-terminated direct unowned reply stays visible");

  const splitByBoundary = [
    { seqStart: 0, turnOwner: "rn-lane-1", item: { type: "user_message", senderId: "rn-lane-1", text: "Pre-handoff ping" } },
    { seqStart: 1, item: { type: "assistant_message", text: "Pre-handoff chunk" } },
    { seqStart: -1, item: { type: "handoff_pickup", label: "Picked up" } },
    { seqStart: 2, turnEnd: true, item: { type: "assistant_message", text: "Post-handoff unowned reply" } },
  ];
  const rBoundary = computeBackstageRuns(splitByBoundary, true, opts);
  assert.equal(rBoundary.has(splitByBoundary[1]), false, "chunk cut by handoff_pickup fails open");
  assert.equal(rBoundary.has(splitByBoundary[2]), false, "handoff_pickup stays visible");
  assert.equal(rBoundary.has(splitByBoundary[3]), false, "post-handoff unowned reply stays visible");
});

test("backstage folds unowned assistant replies to agent work into the same check-in run", () => {
  const entries = [
    { seqStart: 0, turnOwner: "owner", item: { type: "user_message", text: "Owner prompt" } },
    { seqStart: 1, item: { type: "reasoning", text: "Owner-turn thinking without turnOwner" } },
    { seqStart: 2, item: { type: "tool_call", name: "Bash", status: "completed" } },
    { seqStart: 3, turnEnd: true, item: { type: "assistant_message", text: "Owner reply without turnOwner" } },
  ];
  const addAgentWork = (lane, reply) => {
    const seqStart = entries.length;
    entries.push(
      { seqStart, turnOwner: lane, item: { type: "user_message", senderId: lane, text: `${lane} check-in` } },
      { seqStart: seqStart + 1, item: { type: "reasoning", text: "Unowned agent thinking" } },
      { seqStart: seqStart + 2, item: { type: "tool_call", name: "Bash", status: "completed" } },
      { seqStart: seqStart + 3, turnEnd: true, item: { type: "assistant_message", text: reply } },
    );
  };
  addAgentWork("rn-lane-1", "Logged review-override-auth decision.");
  addAgentWork("rn-lane-2", "Verified bug-3121 fix.");

  for (const compactOverlordChat of [true, false]) {
    const runs = computeBackstageRuns(entries, compactOverlordChat, {
      hasVsFence: (text) => /```[ \t]*vs:/i.test(text),
      isFailedTool: (item) => item?.type === "tool_call" && item?.status === "error",
    });

    for (const idx of [0, 1, 2, 3]) {
      assert.equal(runs.has(entries[idx]), false, `owner-context entry ${idx} must stay visible`);
    }
    const run = runs.get(entries[4]);
    assert.ok(run);
    const foldedEnd = compactOverlordChat ? 10 : 11;
    for (let idx = 5; idx <= foldedEnd; idx++) {
      assert.equal(runs.get(entries[idx]), run, `agent work and unowned reply ${idx} must share one backstage run`);
    }
    if (compactOverlordChat) {
      assert.equal(runs.has(entries[11]), false, "newest finished reply stays readable in One Chat");
    }
    assert.equal(run.count, 2);
  }
});

test("backstage keeps unowned agent replies with callouts, vs fences, or errors visible", () => {
  const opts = {
    hasVsFence: (text) => /```[ \t]*vs:/i.test(text),
    isFailedTool: (item) => item?.type === "tool_call" && item?.status === "error",
  };
  const replies = [
    { type: "assistant_message", text: "Material blocker", materialBlocker: true },
    { type: "assistant_message", text: "Need approval\n```vs:decision\nsummary: Ship it?\n```" },
    { type: "assistant_message", text: "Failed to verify", error: "command failed" },
  ];

  for (const reply of replies) {
    const entries = [
      { seqStart: 0, turnOwner: "rn-lane-1", item: { type: "user_message", senderId: "rn-lane-1", text: "Agent check-in" } },
      { seqStart: 1, item: { type: "tool_call", name: "Bash", status: "completed" } },
      { seqStart: 2, turnEnd: true, item: reply },
    ];
    const runs = computeBackstageRuns(entries, true, opts);
    assert.ok(runs.has(entries[0]));
    assert.ok(runs.has(entries[1]));
    assert.equal(runs.has(entries[2]), false, `${reply.text} must stay visible`);
  }

  const failedToolReply = { seqStart: 2, turnEnd: true, item: { type: "assistant_message", text: "Tool failed" } };
  const failedToolEntries = [
    { seqStart: 0, turnOwner: "rn-lane-1", item: { type: "user_message", senderId: "rn-lane-1", text: "Agent check-in" } },
    { seqStart: 1, turnOwner: "rn-lane-1", item: { type: "tool_call", name: "Bash", status: "error" } },
    failedToolReply,
  ];
  const failedToolRuns = computeBackstageRuns(failedToolEntries, true, opts);
  assert.equal(failedToolRuns.has(failedToolEntries[1]), false, "failed tool must stay visible");
  assert.equal(failedToolRuns.has(failedToolReply), false, "reply after a failed tool must stay visible");
});

const backstageTimelineOpts = {
  hasVsFence: (text) => /```[ \t]*vs:/i.test(text),
  isFailedTool: (item) => item?.type === "tool_call" && item?.status === "error",
};
const backstageTimelineEvent = (seq, type, fields = {}) => ({ seq, ts: 1700000000000 + seq, type, ...fields });

test("backstage keeps an unowned reply visible after the real converter crosses an idle boundary", () => {
  const entries = toTimeline([
    backstageTimelineEvent(0, "input", { text: "Agent check-in", senderId: "rn-lane-1" }),
    backstageTimelineEvent(1, "status", { status: "idle" }),
    backstageTimelineEvent(2, "thought", { text: "Unowned post-idle reasoning" }),
    backstageTimelineEvent(3, "output", { text: "Unowned post-idle reply" }),
  ]);
  const input = entries.find((entry) => entry.item.text === "Agent check-in");
  const reply = entries.find((entry) => entry.item.text === "Unowned post-idle reply");
  assert.equal(input.ownerBoundary, true, "idle must expose an ownership boundary to the fold");
  assert.equal(input.turnEnd, undefined, "idle must not masquerade as a completed turn");
  assert.equal(reply.turnOwner, undefined, "the converter must not carry agent ownership across idle");

  for (const compactOverlordChat of [true, false]) {
    const runs = computeBackstageRuns(entries, compactOverlordChat, backstageTimelineOpts);
    assert.equal(runs.has(reply), false, `post-idle reply must stay visible (compact=${compactOverlordChat})`);
  }
});

test("backstage respects a lost ownership boundary without treating the interrupted reply as completed", () => {
  const entries = toTimeline([
    backstageTimelineEvent(0, "input", { text: "Agent check-in", senderId: "rn-lane-1" }),
    backstageTimelineEvent(1, "output", { text: "Working on it" }),
    backstageTimelineEvent(2, "status", { status: "lost" }),
    backstageTimelineEvent(3, "thought", { text: "Unowned post-loss reasoning" }),
    backstageTimelineEvent(4, "output", { text: "Unowned post-loss reply" }),
  ]);
  const interrupted = entries.find((entry) => entry.item.text === "Working on it");
  const reply = entries.find((entry) => entry.item.text === "Unowned post-loss reply");
  assert.ok(interrupted, "the interrupted reply must remain a separate row");
  assert.ok(reply, "the post-loss reply must not rejoin the interrupted reply");
  assert.equal(interrupted.ownerBoundary, true, "lost must expose an ownership boundary to the fold");
  assert.equal(interrupted.turnEnd, undefined, "lost must not complete the interrupted turn");
  assert.equal(reply.turnOwner, undefined, "the converter must not carry agent ownership across lost");

  for (const compactOverlordChat of [true, false]) {
    const runs = computeBackstageRuns(entries, compactOverlordChat, backstageTimelineOpts);
    assert.equal(runs.has(reply), false, `post-loss reply must stay visible (compact=${compactOverlordChat})`);
  }
});

test("backstage never lets a queued agent row claim an open owner turn's unowned reply", () => {
  const entries = toTimeline([
    backstageTimelineEvent(0, "input", { text: "Owner question", owner: true }),
    backstageTimelineEvent(1, "input", { text: "Queued agent check-in", senderId: "rn-lane-1", ownTurn: true }),
    backstageTimelineEvent(2, "status", { status: "idle" }),
    backstageTimelineEvent(3, "thought", { text: "Unowned reasoning after the boundary" }),
    backstageTimelineEvent(4, "output", { text: "Ambiguous reply after the owner turn" }),
  ]);
  const queued = entries.find((entry) => entry.item.text === "Queued agent check-in");
  const reply = entries.find((entry) => entry.item.text === "Ambiguous reply after the owner turn");
  assert.equal(queued.turnOwner, "rn-lane-1", "the queued row keeps its own display owner");
  assert.equal(queued.turnOwnerQueued, true, "queued provenance is distinct from the run that produced output");
  assert.equal(queued.ownerBoundary, true, "idle closes ownership on the last visible row");
  assert.equal(queued.turnEnd, undefined, "idle must not complete the owner turn");
  assert.equal(reply.turnOwner, undefined, "idle clears the open owner turn before the ambiguous reply");

  for (const compactOverlordChat of [true, false]) {
    const runs = computeBackstageRuns(entries, compactOverlordChat, backstageTimelineOpts);
    assert.equal(runs.has(reply), false, `queued input must not fold the reply (compact=${compactOverlordChat})`);
  }
});

test("backstage keeps an owner reply visible when agent input is interleaved with its open turn", () => {
  const entries = toTimeline([
    backstageTimelineEvent(0, "input", { text: "Owner question", owner: true }),
    backstageTimelineEvent(1, "input", { text: "Agent steer", senderId: "rn-lane-1", steerOnly: true }),
    backstageTimelineEvent(2, "input", { text: "Queued agent check-in", senderId: "rn-lane-2", ownTurn: true }),
    backstageTimelineEvent(3, "thought", { text: "Reasoning for the owner" }),
    backstageTimelineEvent(4, "output", { text: "Reply to the owner" }),
  ]);
  const reasoning = entries.find((entry) => entry.item.text === "Reasoning for the owner");
  const reply = entries.find((entry) => entry.item.text === "Reply to the owner");
  assert.equal(reasoning.turnOwner, "owner");
  assert.equal(reply.turnOwner, "owner");

  for (const compactOverlordChat of [true, false]) {
    const runs = computeBackstageRuns(entries, compactOverlordChat, backstageTimelineOpts);
    assert.equal(runs.has(reasoning), false, "owner-turn reasoning must stay visible");
    assert.equal(runs.has(reply), false, "interleaved agent input must not fold the owner reply");
  }
});

test("backstage handles an empty streaming assistant entry with positive same-turn agent ownership", () => {
  const entries = toTimeline([
    backstageTimelineEvent(0, "input", { text: "Agent check-in", senderId: "rn-lane-1" }),
    backstageTimelineEvent(1, "thought", { text: "Working" }),
    backstageTimelineEvent(2, "output", { text: "" }),
  ]);
  const reply = entries.find((entry) => entry.item.type === "assistant_message");
  assert.equal(reply.turnOwner, "rn-lane-1");

  for (const compactOverlordChat of [true, false]) {
    const runs = computeBackstageRuns(entries, compactOverlordChat, backstageTimelineOpts);
    assert.ok(runs.has(reply), `an empty owned check-in may fold without hiding text (compact=${compactOverlordChat})`);
  }
});

test("backstage reveals a partial streaming reply when it later gains a vs fence", () => {
  const events = [
    backstageTimelineEvent(0, "input", { text: "Agent check-in", senderId: "rn-lane-1" }),
    backstageTimelineEvent(1, "thought", { text: "Working" }),
    backstageTimelineEvent(2, "output", { text: "Partial reply" }),
  ];
  const entries = toTimeline(events);
  const reply = entries.find((entry) => entry.item.type === "assistant_message");
  assert.ok(computeBackstageRuns(entries, true, backstageTimelineOpts).has(reply));

  events.push(backstageTimelineEvent(3, "output", { text: "\n```vs:decision\nsummary: Owner approval needed\n```" }));
  const updatedEntries = toTimeline(events);
  const updatedReply = updatedEntries.find((entry) => entry.item.type === "assistant_message");
  assert.equal(updatedEntries.filter((entry) => entry.item.type === "assistant_message").length, 1, "the fence extends the same streaming reply");
  const updated = computeBackstageRuns(updatedEntries, true, backstageTimelineOpts);
  assert.equal(updated.has(updatedReply), false, "the newly streamed owner callout must immediately leave backstage");
});

test("One Chat composer exposes Provider switcher, handoff-to-provider button, and onSuccessor wiring", () => {
  const composerSrc = readSrc("Composer.tsx");
  const composerMoreSrc = readSrc("ComposerMore.tsx");
  const rightStackSrc = readSrc("ShellV2RightStack.tsx");
  const shellV2Src = readSrc("BoringShellV2.tsx");
  const boringAdeSrc = readSrc("BoringAde.tsx");

  // Composer passes providerSelect, modeSelect, providerSwitchBtn, and staged hint into compactOverlordChat config
  assert.match(composerSrc, /provider:\s*boringConfig\.staged\s*\?\s*`→ \$\{boringConfig\.effectiveProv\.name\}`\s*:\s*boringConfig\.effectiveProv\.name/);
  assert.match(composerSrc, /<span>Provider<\/span>\{boringConfig\.providerSelect\}/);
  assert.match(composerSrc, /boringConfig\.providerSwitchBtn/);
  assert.match(composerSrc, /Switching to \{boringConfig\.effectiveProv\.name\} on your next message/);

  // ComposerMore renders provider on the config toggle button
  assert.match(composerMoreSrc, /config\.provider && <span className="shell-v2-chat-config-provider" data-staged=\{config\.staged \|\| undefined\}>\{config\.provider\}<\/span>/);

  // BoringAde -> BoringShellV2 -> ShellV2RightStack -> AgentDrawer wires onSuccessor for Overlord One Chat
  assert.match(boringAdeSrc, /<BoringShellV2[\s\S]*?onSuccessor=\{onSuccessor\}/);
  // The shell hands it over in chatProps, which every place that draws the chat must spread, with nothing overriding it after.
  assert.match(shellV2Src, /export function BoringShellV2\(\{[^}]*\bonSuccessor\b[^}]*\}/);
  assert.match(shellV2Src, /const chatProps = \{[^\n]*[{,]\s*onSuccessor\s*[,}][^\n]*;/);
  const chats = shellV2Src.match(/<ShellV2RightStack\b[^\n]*/g) ?? [];
  assert.ok(chats.length >= 1, "the shell draws the chat");
  for (const chat of chats) {
    assert.match(chat, /\{\.\.\.chatProps\}/);
    assert.doesNotMatch(chat, /\bonSuccessor\b/);
  }
  assert.match(rightStackSrc, /<AgentDrawer[\s\S]*?compactOverlordChat[\s\S]*?onSuccessor=/);
});

test("backstage keeps provider_switch dividers and unowned assistant replies uncollapsed and splits runs across them", () => {
  const hasVsFence = (text) => /```[ \t]*vs:/i.test(text);
  const isFailedTool = (item) => item?.type === "tool_call" && item?.status === "error";

  const entries = [
    // Non-owner turn followed by unowned internal steps (no turnEnd before provider_switch)
    { seqStart: 1, turnOwner: "rn-lane-1", turnEnd: true, item: { type: "user_message", senderId: "rn-lane-1", text: "Pre-switch ping" } },
    { seqStart: 2, item: { type: "reasoning", text: "Pre-switch unowned reasoning" } },
    { seqStart: 3, item: { type: "tool_call", name: "Bash", status: "completed", detail: { type: "shell", command: "echo pre" } } },
    // provider_switch divider must end the backstage run and stay visible
    { seqStart: -1, item: { type: "provider_switch", label: "Claude" } },
    // Post-switch unowned internal steps followed by an unowned assistant reply
    { seqStart: 4, item: { type: "reasoning", text: "Post-switch unowned reasoning" } },
    { seqStart: 5, item: { type: "tool_call", name: "Bash", status: "completed", detail: { type: "shell", command: "echo post" } } },
    { seqStart: 6, turnEnd: true, item: { type: "assistant_message", text: "Unowned assistant reply must stay visible" } },
    // Another non-owner turn + unowned reasoning after the unowned assistant reply
    { seqStart: 7, turnOwner: "rn-lane-2", turnEnd: true, item: { type: "user_message", senderId: "rn-lane-2", text: "Lane 2 ping" } },
    { seqStart: 8, item: { type: "reasoning", text: "Trailing unowned reasoning" } },
  ];

  const runs = computeBackstageRuns(entries, true, { hasVsFence, isFailedTool });

  // provider_switch divider (index 3) and unowned assistant reply (index 6) must NOT be in runs
  assert.equal(runs.has(entries[3]), false, "provider_switch divider must stay uncollapsed");
  assert.equal(runs.has(entries[6]), false, "unowned assistant reply must stay uncollapsed");

  // Pre-switch steps (0, 1, 2) fold into a previous:* run
  const preRun = runs.get(entries[0]);
  assert.ok(preRun);
  assert.equal(runs.get(entries[1]), preRun);
  assert.equal(runs.get(entries[2]), preRun);
  assert.ok(preRun.key.startsWith("previous:"), `expected previous:* key, got ${preRun.key}`);

  // Post-switch steps (4, 5) fold into a separate current:* run (not merged across provider_switch)
  const postRun = runs.get(entries[4]);
  assert.ok(postRun);
  assert.equal(runs.get(entries[5]), postRun);
  assert.notEqual(postRun, preRun, "provider_switch must split backstage runs");
  assert.ok(postRun.key.startsWith("current:"), `expected current:* key, got ${postRun.key}`);

  // Trailing run after unowned assistant reply (7, 8) is also separate from postRun
  const trailingRun = runs.get(entries[7]);
  assert.ok(trailingRun);
  assert.equal(runs.get(entries[8]), trailingRun);
  assert.notEqual(trailingRun, postRun, "unowned assistant reply must end the backstage run");
});

test("ComposerMore closes its config popover when providerSwitchBtn is clicked so handoff dialog receives Escape", { timeout: 45_000 + BROWSER_SLOT_WAIT_MS, skip: skipBrowser }, async (t) => {
  const entry = fileURLToPath(new URL("./composer-more-switch-harness.jsx", import.meta.url));
  const bundle = await rolldown({
    input: entry,
    platform: "browser",
    transform: { define: { "process.env.NODE_ENV": '"development"' } },
    plugins: [{
      name: "composer-more-switch-fixture",
      resolveId(source) {
        if (source === entry) return entry;
      },
      load(id) {
        if (id !== entry) return;
        return `
          import { useEffect, useState } from "react";
          import { createRoot } from "react-dom/client";
          import { ComposerMore } from "../src/ComposerMore.tsx";

          function Harness() {
            const [handoffOpen, setHandoffOpen] = useState(false);
            const [escapeCount, setEscapeCount] = useState(0);
            useEffect(() => {
              if (!handoffOpen) return;
              const onKey = (e) => {
                if (e.key === "Escape") {
                  setEscapeCount((c) => c + 1);
                  setHandoffOpen(false);
                }
              };
              window.addEventListener("keydown", onKey);
              return () => window.removeEventListener("keydown", onKey);
            }, [handoffOpen]);

            return (
              <div>
                <ComposerMore
                  compact
                  config={{
                    provider: "Codex",
                    model: "Default",
                    fields: <label><span>Provider</span><select aria-label="Provider"><option>Codex</option></select></label>,
                    switchBtn: (
                      <button
                        type="button"
                        data-testid="drawer-switch-provider-btn"
                        onClick={() => setHandoffOpen(true)}
                      >
                        Switch to Claude
                      </button>
                    ),
                  }}
                  items={[{ key: "attach", label: "Attach", onSelect: () => {} }]}
                />
                {handoffOpen && <div role="dialog" data-testid="handoff-dialog">Handoff</div>}
                <output data-testid="escape-count">{escapeCount}</output>
              </div>
            );
          }

          createRoot(document.body.appendChild(document.createElement("div"))).render(<Harness />);
        `;
      },
    }],
  });
  try {
    const { output } = await bundle.generate({ format: "iife" });
    await withBrowserSession({ chromium: pw.chromium, exe, signal: t.signal, workTimeoutMs: 45_000, ensure: null, serve: null }, async ({ openPage }) => {
      const { page } = await openPage({ routes: null });
      await page.addScriptTag({ content: output[0].code });

      await page.getByTestId("composer-more-btn").click();
      await page.getByTestId("composer-more-menu").waitFor({ state: "visible" });

      await page.getByTestId("drawer-switch-provider-btn").click();
      await page.getByTestId("handoff-dialog").waitFor({ state: "visible" });
      assert.equal(await page.getByTestId("composer-more-menu").count(), 0, "ComposerMore popover must close when switch button is clicked");

      await page.keyboard.press("Escape");
      assert.equal(await page.getByTestId("handoff-dialog").count(), 0, "Escape must reach handoff dialog without being intercepted by ComposerMore");
      assert.equal(await page.getByTestId("escape-count").textContent(), "1");
    });
  } finally {
    await bundle.close();
  }
});
