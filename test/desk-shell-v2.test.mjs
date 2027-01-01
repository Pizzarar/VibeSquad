import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  applyPlain, exploringLaneKey, exploringLanes, formatTokens, formatUsd, holdTargets, onShellStorage, parseExploringLaneKey, parseSchedulerStatus, PLAIN_KEY, promiseTrack, readPlain,
  readShell, SHELL_KEY, spendPillText, spendSummary, TRACK_COLLAPSE_AT, WEIRD_SLOTS, writePlain, writeShell,
} from "../src/shellV2Logic.ts";

const work = (workId, lane, state, extra = {}) => ({ workId, project: "Studio", lane, state, ...extra });
const status = {
  projects: { studio: { project: "Studio", held: false, spendingLimit: { maxUsd: 600, maxTokens: 2_000_000 } }, other: { project: "other", held: true } },
  work: [
    work("w1", "art", "done", { spend: { usd: 10.5, tokens: 400_000 } }),
    work("w2", "art", "active", { nextAction: "Draw the title", spend: { usd: 2, tokens: 100_500 } }),
    work("w3", "art", "blocked"),
    work("w4", "code", "queued"),
    work("w5", "code", "held"),
    { workId: "o1", project: "other", lane: "x", state: "active", spend: { usd: 99, tokens: 1 } },
  ],
};

function fakeBrowser(t) {
  const names = ["localStorage", "window", "document", "fetch"];
  const saved = names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
  const storage = new Map();
  const calls = { events: [], fetches: 0 };
  const define = (name, value) => Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  define("localStorage", { getItem: k => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, String(v)), removeItem: k => storage.delete(k) });
  define("window", { dispatchEvent: event => calls.events.push(event.type) });
  define("document", { documentElement: { dataset: {} } });
  define("fetch", () => { calls.fetches += 1; throw new Error("the shell toggle must not use the network"); });
  t.after(() => {
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  });
  return { storage, calls };
}

test("vs.shell defaults to classic on desktop, v2 on phones, saves explicit classic, and makes no network call", t => {
  const { storage, calls } = fakeBrowser(t);
  assert.equal(readShell(), "classic");
  storage.set(SHELL_KEY, "something-else");
  assert.equal(readShell(), "classic");
  writeShell("v2");
  assert.equal(storage.get(SHELL_KEY), "v2");
  assert.equal(readShell(), "v2");
  writeShell("classic");
  assert.equal(storage.get(SHELL_KEY), "classic");
  assert.equal(readShell(), "classic");
  assert.deepEqual(calls.events, ["vs:shell-changed", "vs:shell-changed"]);
  assert.equal(calls.fetches, 0);

  // Phone viewport (and Android UA) default to v2 when unset, unknown, or unreadable, while honoring saved "classic".
  const savedWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const savedNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  t.after(() => {
    if (savedWindow) Object.defineProperty(globalThis, "window", savedWindow); else delete globalThis.window;
    if (savedNav) Object.defineProperty(globalThis, "navigator", savedNav); else delete globalThis.navigator;
  });
  Object.defineProperty(globalThis, "window", { configurable: true, writable: true, value: { innerWidth: 390, dispatchEvent: event => calls.events.push(event.type) } });
  Object.defineProperty(globalThis, "navigator", { configurable: true, writable: true, value: { userAgent: "Mozilla/5.0 (Linux; Android 15)" } });
  storage.clear();
  assert.equal(readShell(), "v2");
  storage.set(SHELL_KEY, "something-else");
  assert.equal(readShell(), "v2");
  storage.set(SHELL_KEY, "classic");
  assert.equal(readShell(), "classic");
  storage.set(SHELL_KEY, "v2");
  assert.equal(readShell(), "v2");

  // Phone with saved vs.skin="off" and no saved vs.shell falls back to "classic"; explicit vs.shell="v2" still wins.
  storage.clear();
  storage.set("vs.skin", "off");
  assert.equal(readShell(), "classic");
  storage.set(SHELL_KEY, "v2");
  assert.equal(readShell(), "v2");
  storage.delete(SHELL_KEY);
  storage.set("vs.skin", "final-mock");
  assert.equal(readShell(), "v2");
  storage.clear();
  assert.equal(readShell(), "v2");

  // Desktop stays "classic" when vs.shell is unset regardless of vs.skin, and honors explicit vs.shell="v2".
  Object.defineProperty(globalThis, "window", { configurable: true, writable: true, value: { innerWidth: 1440, dispatchEvent: event => calls.events.push(event.type) } });
  Object.defineProperty(globalThis, "navigator", { configurable: true, writable: true, value: { userAgent: "Mozilla/5.0 (X11; Linux x86_64)" } });
  storage.clear();
  assert.equal(readShell(), "classic");
  storage.set("vs.skin", "off");
  assert.equal(readShell(), "classic");
  storage.set("vs.skin", "final-mock");
  assert.equal(readShell(), "classic");
  storage.set(SHELL_KEY, "v2");
  assert.equal(readShell(), "v2");

  // Restore phone viewport for the blocked-storage check below.
  Object.defineProperty(globalThis, "window", { configurable: true, writable: true, value: { innerWidth: 390, dispatchEvent: event => calls.events.push(event.type) } });
  Object.defineProperty(globalThis, "navigator", { configurable: true, writable: true, value: { userAgent: "Mozilla/5.0 (Linux; Android 15)" } });

  // Unreadable / throwing storage counts as unset (v2 on phone) and in-tab writes still work until another tab writes.
  const prevStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true, writable: true,
    value: { getItem: () => { throw new Error("denied"); }, setItem: () => { throw new Error("denied"); }, removeItem: () => { throw new Error("denied"); } },
  });
  assert.equal(readShell(), "v2");
  writeShell("classic");
  assert.equal(readShell(), "classic");
  onShellStorage({ key: "other" });
  assert.equal(readShell(), "classic");
  onShellStorage({ key: SHELL_KEY });
  assert.equal(readShell(), "v2");
  Object.defineProperty(globalThis, "localStorage", prevStorage);
});

test("vs.plain persists and mirrors onto html[data-plain]", t => {
  const { storage } = fakeBrowser(t);
  assert.equal(readPlain(), false);
  writePlain(true);
  assert.equal(storage.get(PLAIN_KEY), "1");
  assert.equal(document.documentElement.dataset.plain, "1");
  delete document.documentElement.dataset.plain;
  applyPlain();
  assert.equal(document.documentElement.dataset.plain, "1");
  writePlain(false);
  assert.equal(storage.has(PLAIN_KEY), false);
  assert.equal("plain" in document.documentElement.dataset, false);
});

test("weird-layer slot sizes match the @art contract and plain mode hides contents without resizing", () => {
  assert.deepEqual(WEIRD_SLOTS, {
    mascot: { width: 40, height: 40, extra: 24 }, chrome: { height: 6 }, stamp: { width: 72, height: 20 },
    vignette: { width: 160, height: 120 }, statbar: { height: 8 },
  });
  const css = readFileSync(new URL("../src/boringShellV2.css", import.meta.url), "utf8");
  assert.match(css, /html\[data-plain="1"\] \[data-weird-slot\] > \* \{ visibility: hidden; \}/);
  assert.match(css, /\.shell-v2-slot-mascot \{ width: 40px; height: 40px; \}/);
  assert.match(css, /\.shell-v2-slot-mascot-more \{ width: 24px; height: 24px; \}/);
  assert.match(css, /\.shell-v2-slot-chrome \{ position: relative; width: 100%; height: 6px; \}/);
  assert.match(css, /\.shell-v2-slot-stamp \{ position: absolute;[^}]*width: 72px; height: 20px; \}/);
  assert.match(css, /\.shell-v2-slot-vignette \{ width: 160px; max-width: 100%; height: 120px; overflow: clip; \}/);
  // Every v2 layout rule is scoped to the v2 frame, the v2 app attribute or the v2-only pill.
  for (const rule of css.split("\n").filter(line => /^html\[data-vibe/.test(line))) {
    assert.match(rule, /shell-v2|data-shell="v2"|station-spend/, rule);
  }
  // The stamp row moved from the removed Promise track card to the Timeline inspector (idea-3140).
  const frame = ["BoringShellV2", "ShellV2PromiseTrack", "ShellV2Timeline"].map(name =>
    readFileSync(new URL(`../src/${name}.tsx`, import.meta.url), "utf8")).join("\n");
  // Slots are mounted through the shared components, never as loose markup.
  for (const slot of ["mascot", "chrome", "stamp"]) assert.ok(!frame.includes(`data-weird-slot="${slot}"`), slot);
  assert.match(frame, /<ChromeStrip /);
  assert.match(frame, /<StampRow /);
});

test("spend sums the project's recorded work spend against its cap", () => {
  assert.equal(spendSummary(null, "studio"), null);
  const studio = spendSummary(status, "studio");
  assert.deepEqual(studio, { usd: 12.5, tokens: 500_500, capUsd: 600, capTokens: 2_000_000 });
  assert.deepEqual(spendPillText(studio), {
    usd: "$12.50 / $600", tokens: "501k / 2M tok",
    label: "Spend: $12.50 dollars spent of a $600 dollars cap; 501k tokens spent of a 2M tokens cap. Open Usage.",
  });
  const all = spendSummary(status, null);
  assert.deepEqual(all, { usd: 111.5, tokens: 500_501, capUsd: null, capTokens: null });
  assert.equal(spendPillText(all).usd, "$112");
  assert.match(spendPillText(all).label, /no cap set/);
  const perWork = spendSummary({ projects: {}, work: [work("a", "l", "active", { spendingLimit: { maxUsd: 5 } }), work("b", "l", "queued", { spendingLimit: { maxUsd: 7 } })] }, "studio");
  assert.equal(perWork.capUsd, 12);
  assert.equal(perWork.capTokens, null);
  assert.equal(formatUsd(0), "$0");
  assert.equal(formatTokens(999), "999");
  assert.equal(formatTokens(1_500), "1.5k");
  assert.equal(formatTokens(999_900), "1M");
  assert.equal(formatTokens(1_250_000), "1.3M");
});

test("the Promise track keeps one stationary segment per card and jumps to blocked first", () => {
  const stages = { Studio: { art: { stage: "authorized", authorizationStates: [], hasAuthorizedPromise: true }, code: { stage: "exploring", authorizationStates: [], hasAuthorizedPromise: false } },
    other: { x: { stage: "exploring", authorizationStates: [], hasAuthorizedPromise: false } } };
  const track = promiseTrack(status, "studio", stages);
  assert.deepEqual(track.segments.map(s => [s.workId, s.tone]), [["w1", "done"], ["w2", "run"], ["w3", "blocked"], ["w4", "wait"], ["w5", "held"]]);
  assert.equal(track.summary, "1/5 done · 1 blocked · 1 held · +1 exploring");
  assert.deepEqual(track.jump, { workId: "w3", lane: "art" });
  assert.equal(track.segments[1].title, "Draw the title · art · active");
  assert.equal(track.noAuthorizedWork, false);

  const empty = promiseTrack({ projects: {}, work: [] }, "other", stages);
  assert.equal(empty.total, 0);
  assert.equal(empty.jump, null);
  assert.equal(empty.noAuthorizedWork, true);
  assert.equal(promiseTrack(null, "studio", null).noAuthorizedWork, false);

  const many = { projects: {}, work: [...Array.from({ length: TRACK_COLLAPSE_AT }, (_, i) => work(`d${i}`, "art", "done")), work("live", "art", "active")] };
  const folded = promiseTrack(many, "studio", null);
  assert.deepEqual(folded.segments.map(s => [s.workId, s.count]), [[null, TRACK_COLLAPSE_AT], ["live", 1]]);
  assert.equal(folded.summary, `${TRACK_COLLAPSE_AT}/${TRACK_COLLAPSE_AT + 1} done`);
});

test("Hold Card, Lane and All use the existing scheduler hold and unhold routes", () => {
  const HOLD = "/__vibesquad/scheduler/hold", UNHOLD = "/__vibesquad/scheduler/unhold";
  const none = holdTargets(status, { projectId: "studio", projectName: "Studio", laneId: null, workId: null, finalMock: false });
  assert.equal(none.card.disabled, "Pick a card first: open the project's Timeline and pick a Features row or a card in the Board view");
  assert.equal(none.lane.disabled, "Open a lane or select a card first");
  assert.equal(none.all.disabled, null);
  assert.deepEqual(none.all.place, [{ path: HOLD, body: { project: "studio", reason: "Hold all (Shell v2)" } }]);
  assert.deepEqual(none.all.lift, [{ path: UNHOLD, body: { project: "studio", reason: "Lift hold on all (Shell v2)" } }]);
  assert.equal(none.all.held, false);

  const card = holdTargets(status, { projectId: "studio", laneId: null, workId: "w2" });
  assert.equal(card.card.held, false);
  assert.equal(card.card.label, "Draw the title");
  assert.deepEqual(card.card.place, [{ path: HOLD, body: { workId: "w2", reason: "Hold card (Shell v2)" } }]);
  // With no lane on screen, Lane follows the selected card's lane and holds every holdable card in it.
  assert.deepEqual(card.lane.place.map(r => [r.path, r.body.workId]), [[HOLD, "w2"], [HOLD, "w3"]]);
  assert.equal(card.lane.held, false);

  const lane = holdTargets(status, { projectId: "studio", laneId: "code", laneName: "Code", workId: "w2" });
  assert.equal(lane.lane.label, "Code");
  assert.deepEqual(lane.lane.place.map(r => r.body.workId), ["w4"]);
  assert.deepEqual(lane.lane.lift.map(r => [r.path, r.body.workId]), [[UNHOLD, "w5"]]);
  const heldLane = holdTargets({ projects: {}, work: [work("w5", "code", "held"), work("w6", "code", "done")] }, { projectId: "studio", laneId: "code", workId: "w5" });
  assert.equal(heldLane.lane.held, true);
  assert.equal(heldLane.card.held, true);
  assert.deepEqual(heldLane.card.lift, [{ path: UNHOLD, body: { workId: "w5", reason: "Lift card hold (Shell v2)" } }]);

  assert.equal(holdTargets(status, { projectId: "studio", laneId: "nope", workId: "w1" }).lane.disabled, "No scheduled work in nope to hold");
  assert.equal(holdTargets(status, { projectId: "studio", laneId: null, workId: "w1" }).card.disabled, "A done card cannot be held");
  assert.equal(holdTargets(status, { projectId: "studio", laneId: null, workId: "o1", finalMock: false }).card.disabled, "Pick a card first: open the project's Timeline and pick a Features row or a card in the Board view");
  assert.equal(holdTargets(status, { projectId: "other", laneId: null, workId: null }).all.held, true);
  assert.equal(holdTargets(status, { projectId: null, laneId: null, workId: null }).all.disabled, "Open a project to hold all of its work");
  assert.equal(holdTargets(null, { projectId: "studio", laneId: null, workId: null }).all.disabled, "Scheduler status is not loaded");
});

test("scheduler status parsing drops malformed work and rejects other bodies", () => {
  assert.equal(parseSchedulerStatus({ ok: true }), null);
  assert.equal(parseSchedulerStatus(null), null);
  assert.deepEqual(parseSchedulerStatus({ ok: true, work: [work("a", "l", "active"), { workId: 1 }, null] }), { projects: {}, work: [work("a", "l", "active")] });
});

test("Hold Lane on Home is scoped to the selected card's project (same lane id in two projects)", () => {
  const HOLD = "/__vibesquad/scheduler/hold";
  const both = { projects: {}, work: [
    { ...work("vs-1", "main-game", "queued"), project: "vibesquad" },
    { ...work("efi-1", "main-game", "active"), project: "efi" },
    { ...work("efi-2", "main-game", "held"), project: "efi" },
  ] };
  const t = holdTargets(both, { projectId: null, laneId: null, workId: "efi-1" });
  assert.deepEqual(t.lane.place, [{ path: HOLD, body: { workId: "efi-1", reason: "Hold lane (Shell v2)" } }]);
  assert.deepEqual(t.lane.lift.map(r => r.body.workId), ["efi-2"]);
  assert.equal(t.lane.label, "main-game in efi");
  const other = holdTargets(both, { projectId: null, laneId: null, workId: "vs-1" });
  assert.deepEqual(other.lane.place.map(r => r.body.workId), ["vs-1"]);
  // No card and no lane: nothing to hold, so a lane can never span projects.
  assert.equal(holdTargets(both, { projectId: null, laneId: null, workId: null }).lane.disabled, "Open a lane or select a card first");
});

import { oneChatLaneIds, revertConfirmText, revertLabel, revertNote, revertProjectToClassic, revertState } from "../src/shellV2Logic.ts";

test("One Chat W2-6: lane count follows lane override, then Squad default, and counts case-duplicate ids once", () => {
  assert.deepEqual(oneChatLaneIds(null), []);
  assert.deepEqual(oneChatLaneIds({ id: "p", lanes: [{ id: "a" }, { id: "b", controller: "one-chat" }] }), ["b"]);
  assert.deepEqual(oneChatLaneIds({ id: "p", controller: "one-chat", lanes: [{ id: "a" }, { id: "b", controller: "classic" }, { id: "c", controller: "bogus" }] }), ["a", "c"]);
  assert.deepEqual(oneChatLaneIds({ id: "p", controller: "one-chat", lanes: [{ id: "a" }, { id: "A" }] }), ["a"]);
  // The label is the project-settings action, never the shell toggle "Back to Classic".
  assert.equal(revertLabel(1), "Revert One Chat (1)");
  assert.equal(revertLabel(3), "Revert One Chat (3)");
  assert.equal(revertLabel(0), "Revert One Chat (0)");
});

test("One Chat W2-6: the control is enabled whenever the server has something to clear, with a matching title", () => {
  assert.deepEqual(revertState({ id: "p", lanes: [{ id: "a" }] }, "P").enabled, false);
  assert.match(revertState({ id: "p", lanes: [{ id: "a" }] }, "P").title, /already on the classic controller/);
  assert.equal(revertState(undefined, "P").enabled, false);
  // Count 0 but the project default is still one-chat (every lane pinned classic): the server clears it, so enabled.
  const pinned = revertState({ id: "p", controller: "one-chat", lanes: [{ id: "a", controller: "classic" }] }, "P");
  assert.deepEqual([pinned.count, pinned.enabled], [0, true]);
  assert.match(pinned.title, /no One Chat lanes, but .*clears them/);
  // Count 0, default classic, but a stale classic override: still something to clear.
  assert.equal(revertState({ id: "p", lanes: [{ id: "a", controller: "classic" }] }, "P").enabled, true);
  const live = revertState({ id: "p", lanes: [{ id: "a", controller: "one-chat" }, { id: "b", controller: "one-chat" }] }, "P");
  assert.deepEqual([live.count, live.enabled], [2, true]);
  assert.match(live.title, /2 One Chat lanes go classic\. Asks first\./);
  assert.equal(revertConfirmText("Studio", 2),
    "Revert Studio to the classic controller? 2 One Chat lanes go back to classic: the project default becomes classic and every lane override is cleared.");
  assert.match(revertConfirmText("Studio", 1), /1 One Chat lane goes back/);
});

test("One Chat W2-6: success copy follows the server's reverted and cleared lists", () => {
  assert.equal(revertNote({ reverted: ["a", "b"], cleared: [] }), "2 lanes back to classic");
  assert.equal(revertNote({ reverted: ["a"], cleared: ["a", "b"] }), "1 lane back to classic; 2 lane overrides cleared");
  // Overrides cleared but no lane changed controller: never "Already classic".
  assert.equal(revertNote({ reverted: [], cleared: ["b"] }), "1 lane override cleared; all lanes classic");
  assert.equal(revertNote({ reverted: [], cleared: [] }), "Already classic");
});

test("One Chat W2-6: revert always sends the revision guard and maps failures", async () => {
  const sha = "a".repeat(40);
  const sha2 = "b".repeat(40);
  const calls = [];
  const reply = (status, body) => async (url, init) => { calls.push({ url, init }); return { ok: status < 300, status, json: async () => body }; };
  const deps = (revision, fetchImpl, refresh = async () => {}) => ({ revision: () => revision, refresh, fetchImpl });
  const ok = await revertProjectToClassic("studio", deps(sha, reply(200, { ok: true, teamId: "studio", reverted: ["a", "b"], cleared: ["b"], revision: sha2 })));
  assert.deepEqual(ok, { ok: true, reverted: ["a", "b"], cleared: ["b"], revision: sha2 });
  assert.equal(calls[0].url, "/api/teams");
  assert.equal(calls[0].init.method, "PATCH");
  assert.deepEqual(JSON.parse(calls[0].init.body), { op: "revertAllControllers", teamId: "studio", revision: sha });
  const stale = await revertProjectToClassic("studio", deps(sha, reply(409, { error: "teams.json changed" })));
  assert.equal(stale.ok, false);
  assert.match(stale.error, /changed/);
  assert.deepEqual(await revertProjectToClassic("x", deps("none", reply(404, { error: "unknown team" }))), { ok: false, error: "unknown team" });
  assert.deepEqual(await revertProjectToClassic("x", deps(sha, async () => { throw new Error("offline"); })), { ok: false, error: "offline" });
  // A response without a usable revision is still a success; the caller just has nothing to adopt.
  assert.deepEqual(await revertProjectToClassic("x", deps(sha, reply(200, { reverted: [], cleared: [] }))), { ok: true, reverted: [], cleared: [], revision: null });
});

test("One Chat W2-6: an unusable revision refreshes first and never sends an unguarded write", async () => {
  const sha = "c".repeat(40);
  const sent = [];
  const fetchImpl = async (url, init) => { sent.push(JSON.parse(init.body)); return { ok: true, status: 200, json: async () => ({ reverted: [], cleared: [], revision: sha }) }; };
  // "unknown" (before the first GET) -> refresh lands a real revision -> the write carries it.
  let revision = "unknown";
  let refreshes = 0;
  const fixed = await revertProjectToClassic("studio", { revision: () => revision, refresh: async () => { refreshes++; revision = sha; }, fetchImpl });
  assert.equal(fixed.ok, true);
  assert.equal(refreshes, 1);
  assert.deepEqual(sent, [{ op: "revertAllControllers", teamId: "studio", revision: sha }]);
  // Still unusable after the refresh (or the refresh throws): blocked with a clear message, nothing sent.
  for (const refresh of [async () => {}, async () => { throw new Error("offline"); }]) {
    const blocked = await revertProjectToClassic("studio", { revision: () => "unknown", refresh, fetchImpl });
    assert.equal(blocked.ok, false);
    assert.match(blocked.error, /nothing was changed/);
  }
  assert.equal(sent.length, 1);
});

test("One Chat W2-6: the shell wires a confirmed, focus-safe revert for the owner with a selected project only", () => {
  const src = readFileSync(new URL("../src/BoringShellV2.tsx", import.meta.url), "utf8");
  const flipSrc = readFileSync(new URL("../src/DeskControllerFlip.tsx", import.meta.url), "utf8");
  assert.match(src, /const revert = owner && project && !\(projectOneChat && controllerFlip\) && <RevertToClassic key=\{`revert-to-classic:\$\{project\.id\}`\} project=\{project\} \/>/);
  // One Chat projects already render RevertToClassic inside DeskControllerFlip, so suppressing `revert` prevents a duplicate control.
  assert.match(flipSrc, /if \(oneChat\) \{\s*return \(\s*<RevertToClassic\b[\s\S]*?testId="project-controller-flip-btn"/);
  assert.match(src, /testId = "shell-v2-revert-classic"/);
  assert.match(src, /data-testid=\{testId\}[^>]*\n?[^>]*disabled=\{busy \|\| !enabled\}/);
  // The trigger only opens the confirm; only the confirm's yes button writes.
  assert.match(src, /role="alertdialog"[^>]*data-testid="shell-v2-revert-confirm"/);
  assert.match(src, /data-testid="shell-v2-revert-yes" onClick=\{\(\) => void run\(\)\}/);
  assert.match(src, /aria-busy=\{busy \|\| undefined\}/);
  assert.match(src, /revertProjectToClassic\(project\.id, \{ revision: \(\) => snapshotTeams\(\)\.revision, refresh: refreshTeams \}\)/);
  assert.match(src, /applyControllerRevert\(project\.id, result\.revision\)/);
});

test("exploration combines real lane stages with unscheduled activity and scopes selection", () => {
  const stages = { Studio: {
    art: { stage: "exploring" },
    code: { stage: "captured" },
    parked: { stage: "captured" },
  }, Other: { art: { stage: "exploring" } } };
  const live = [
    { projectId: "studio", laneId: "ART", state: "Running" },
    { projectId: "studio", laneId: "code", state: "Running" },
    { projectId: "studio", laneId: "notes", state: "Needs you" },
    { projectId: "other", laneId: "art", state: "Running" },
  ];
  assert.deepEqual(exploringLanes(status, "studio", stages, live)
    .map(({ laneId, stage, state }) => [laneId, stage, state]), [
    // R6: Needs you first, then Running, then passive rows.
    ["notes", "unknown", "Needs you"],
    ["ART", "exploring", "Running"],
  ]);
  assert.deepEqual(exploringLanes(null, null, null, []), []);
  const key = exploringLaneKey("Studio", "ART");
  assert.deepEqual(parseExploringLaneKey(key), { projectId: "studio", laneId: "art" });
  assert.notEqual(key, exploringLaneKey("Other", "art"));
  assert.equal(parseExploringLaneKey("w2"), null);
  assert.equal(parseExploringLaneKey("exploring:broken"), null);
});

test("exploration omits synthetic lanes from stage summaries and live activity in all projects", () => {
  const stages = {
    Studio: { art: { stage: "exploring" }, _other: { stage: "exploring" } },
    _unassigned: { _other: { stage: "exploring" } },
  };
  const live = [
    { projectId: "studio", laneId: "_other", state: "Running" },
    { projectId: "_unassigned", laneId: "_other", state: "Needs you" },
    { projectId: "studio", laneId: "_unassigned", state: "Running" },
    { projectId: "other", laneId: "art", state: "Running" },
  ];
  assert.deepEqual(exploringLanes(null, null, stages, live), [
    // R6: a running lane sorts before a passive Exploring one.
    { projectId: "other", laneId: "art", stage: "unknown", state: "Running" },
    { projectId: "Studio", laneId: "art", stage: "exploring", state: "Exploring" },
  ]);
  assert.deepEqual(exploringLanes(null, "Studio", null, live), []);
});

test("exploration selection keys round-trip punctuation and empty IDs", () => {
  for (const [projectId, laneId] of [['A:"/B[', 'C["/:D'], ["", "Art"], ["Studio", ""], ["", ""]]) {
    assert.deepEqual(parseExploringLaneKey(exploringLaneKey(projectId, laneId)), {
      projectId: projectId.toLowerCase(),
      laneId: laneId.toLowerCase(),
    });
  }
  assert.equal(parseExploringLaneKey(null), null);
});

test("an explicit selection never resolves to a different card; the first active card is only the nothing-selected fallback", async () => {
  const { resolveSelectedWork } = await import("../src/shellV2Logic.ts");
  const status = {
    projects: {},
    work: [
      { workId: "live", project: "Studio", lane: "code", state: "active", nextAction: "Other lane's work" },
      { workId: "elsewhere", project: "Other", lane: "x", state: "active" },
    ],
    promises: [{ project: "Studio", lane: "art", proposalId: "p1", title: "Ship the logo", workIds: [] }],
  };
  // Authorized Promise: resolves to its own slot in its own lane, not the first active card.
  const promise = resolveSelectedWork(status, "studio", "promise:p1", true);
  assert.deepEqual([promise?.workId, promise?.lane, promise?.promiseRef], ["promise:p1", "art", "proposal:p1"]);
  // Unknown, stale or other-project selections do not become another card, even in the cockpit.
  for (const id of ["promise:gone", "missing", "elsewhere"]) assert.equal(resolveSelectedWork(status, "studio", id, true), null, id);
  // A promise that now has a live row resolves to that row's id only if selected by that id.
  const started = { ...status, work: [...status.work, { workId: "w9", project: "Studio", lane: "art", state: "queued", promiseRef: "proposal:p1" }],
    promises: [{ ...status.promises[0], workIds: ["w9"] }] };
  assert.equal(resolveSelectedWork(started, "studio", "promise:p1", true), null);
  assert.equal(resolveSelectedWork(started, "studio", "w9", true)?.lane, "art");
  // Fallback only when nothing is selected (undefined) and the cockpit asks for it. null means the user deselected.
  assert.equal(resolveSelectedWork(status, "studio", undefined, true)?.workId, "live");
  assert.equal(resolveSelectedWork(status, "studio", undefined, false), null);
  assert.equal(resolveSelectedWork(status, "studio", null, true), null);
  // Hold never targets the Promise.
  assert.equal(holdTargets(status, { projectId: "studio", laneId: "art", workId: "promise:p1" }).card.place.length, 0);
});

test("Revert One Chat in the new look says older chat, never classic, lane or controller", () => {
  const team = { controller: "one-chat", lanes: [{ id: "a", controller: "one-chat" }] };
  const texts = [revertConfirmText("Studio", 1, true), revertConfirmText("Studio", 2, true), revertState(team, "Studio", true).title, revertState({ lanes: [] }, "Studio", true).title,
    revertNote({ reverted: ["a"], cleared: [] }, true), revertNote({ reverted: [], cleared: [] }, true)];
  for (const text of texts) {
    assert.match(text, /older chat/);
    assert.doesNotMatch(text, /classic|lane|controller/i);
  }
  assert.match(texts[0], /1 area of work gets a separate chat/);
  assert.match(texts[1], /2 areas of work get a separate chat/);
});

test("station frame names the agent in a tooltip and the +N badge says what it counts", () => {
  const src = readFileSync(new URL("../src/ShellV2StationFrame.tsx", import.meta.url), "utf8");
  assert.equal((src.match(/className="shell-v2-station-agent" title=\{`Agent: \$\{agentName\}`\}/g) ?? []).length, 2);
  assert.match(src, /moreLabel=\{`\$\{moreLanes\} more live /);
});

test("station frame LANE_ASK names all six canonical hard gates and continues ordinary reversible work", () => {
  const src = readFileSync(new URL("../src/ShellV2StationFrame.tsx", import.meta.url), "utf8");
  const match = src.match(/^const LANE_ASK = "([^"]+)";$/m);
  assert.ok(match, "LANE_ASK constant must exist");
  const ask = match[1];
  for (const term of [
    /secrets/i,
    /\bdelete\b/i,
    /money/i,
    /Tier A review independence/i,
    /irreversible,\s*public-outward/i,
    /continue ordinary reversible work/i,
  ]) {
    assert.match(ask, term);
  }
});
