// idea-2821 r9 (rn-a383d8212122): every reader of the needs-you label goes through ONE predicate (token-flag-text.mjs
// ownerNeedsYouOf). Fixture: an older build's UNSTAMPED token flag on a live lead, which cleanup deliberately keeps
// (tokenFlagClearOps -> []) until the lead retires. No reader may treat it as an owner request.
import assert from "node:assert/strict";
import test, { after } from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { transformSync } from "rolldown/utils";
import { SOFT_FLAG_REASON, TOKEN_FLAG_REASONS, needsYouLabelOf, ownerNeedsYouOf } from "../server/token-flag-text.mjs";
import { tokenFlagClearOps } from "../server/token-flag.mjs";
import { LEGACY_NEEDS_LABEL, LEGACY_NEEDS_REASON, LEGACY_NEEDS_UNTIL } from "../server/user-settings.mjs";
import { laneHasOpenNeedsYou } from "../server/idle-lane-kick.mjs";
import { evaluateAgentTransition, watchRunnerTransitions } from "../server/push.mjs";
import { attentionOf } from "../src/teams.ts";

const LEGACY_150K = TOKEN_FLAG_REASONS[1];
const ROOT = resolve(import.meta.dirname, "..");
const tmp = mkdtempSync(join(tmpdir(), "vs-tokenflag-readers-"));
after(() => rmSync(tmp, { recursive: true, force: true }));

const base = { role: "lead", team: "vs", lane: "bug" };
// Unstamped (no needs-you-at) token flags an older build left on a live lead: current keys, legacy keys, marker format.
const LEGACY_FLAGS = {
  "current keys, 150k text": { ...base, "needs-you": LEGACY_150K, "needs-you-reason": LEGACY_150K },
  "current keys, value only": { ...base, "needs-you": SOFT_FLAG_REASON },
  "legacy keys": { ...base, [LEGACY_NEEDS_LABEL]: LEGACY_150K, [LEGACY_NEEDS_REASON]: LEGACY_150K },
  "marker format": { ...base, "needs-you": "1", "needs-you-reason": SOFT_FLAG_REASON },
};
const OWNER_ASK = { ...base, "needs-you": "pick", "needs-you-reason": "Pick option A or B", "needs-you-at": "2026-12-19T00:00:00.000Z" };
const lead = (labels, extra = {}) => ({ id: "rn-lead-1", title: "Lead", status: "idle", labels, ...extra });

test("fixture: cleanup keeps the unstamped flag on a live lead (no ops), and the shared reader says no owner request", () => {
  for (const [name, labels] of Object.entries(LEGACY_FLAGS)) {
    assert.deepEqual(tokenFlagClearOps(lead(labels)), [], `${name}: cleanup keeps it`);
    assert.equal(needsYouLabelOf(labels)?.tokenFlag, true, `${name}: read as a token flag`);
    assert.equal(ownerNeedsYouOf(labels), null, `${name}: not an owner needs-you`);
    assert.equal(ownerNeedsYouOf(lead(labels)), null, `${name}: agent form too`);
    assert.equal(attentionOf(lead(labels)), null, `${name}: attentionOf`);
  }
  const ny = ownerNeedsYouOf(OWNER_ASK);
  assert.deepEqual({ value: ny.value, reason: ny.reason, at: ny.at, snoozed: ny.snoozed }, { value: "pick", reason: "Pick option A or B", at: OWNER_ASK["needs-you-at"], snoozed: false });
  assert.equal(ownerNeedsYouOf({ "needs-you": "cleared" }), null);
  assert.equal(ownerNeedsYouOf({ [LEGACY_NEEDS_LABEL]: "x" })?.reason, "x");
  const snoozed = ownerNeedsYouOf({ ...OWNER_ASK, [LEGACY_NEEDS_UNTIL]: new Date(Date.now() + 60_000).toISOString() });
  assert.equal(snoozed?.snoozed, true, "a snoozed owner ask is still an owner ask; readers decide on .snoozed");
});

test("idle-kick: an unstamped token flag on a live lead is no owner hold; an owner ask still holds", async () => {
  const args = { teamId: "vs", laneId: "bug", baseHome: tmp }; // no lane log under tmp: only labels decide
  for (const [name, labels] of Object.entries(LEGACY_FLAGS)) {
    assert.equal(await laneHasOpenNeedsYou({ ...args, agents: [lead(labels)] }), false, name);
  }
  assert.equal(await laneHasOpenNeedsYou({ ...args, agents: [lead(OWNER_ASK)] }), true);
  assert.equal(await laneHasOpenNeedsYou({ ...args, agents: [lead({ ...base, [LEGACY_NEEDS_LABEL]: "blocked" })] }), true, "legacy-key owner ask holds");
  assert.equal(await laneHasOpenNeedsYou({ ...args, agents: [lead({ ...base, "needs-you": "cleared" })] }), false, "a cleared label is no hold");
});

const needsNotes = (notes) => notes.filter((n) => n.kind === "needs-you");

test("push: an unseeded upsert carrying the unstamped flag never pages the owner; an owner ask still does", () => {
  for (const [name, labels] of Object.entries(LEGACY_FLAGS)) {
    assert.deepEqual(needsNotes(evaluateAgentTransition(undefined, lead(labels), new Set())), [], `${name}: unseeded`);
    assert.deepEqual(needsNotes(evaluateAgentTransition(lead(base), lead(labels), new Set())), [], `${name}: transition`);
  }
  // A flag changing into an owner ask pages once.
  const notes = needsNotes(evaluateAgentTransition(lead(LEGACY_FLAGS["current keys, 150k text"]), lead(OWNER_ASK), new Set()));
  assert.equal(notes.length, 1);
});

test("push: watchRunnerTransitions roster seed + upsert path ignores the flag, pages an owner ask raised later", () => {
  let emit;
  const runner = { subscribeEvents: (cb) => { emit = cb; return () => {}; } };
  const sent = [];
  watchRunnerTransitions(runner, { notify: (n) => sent.push(n) });
  emit({ kind: "agent", agent: lead(LEGACY_FLAGS["legacy keys"]) }); // never seen in a roster
  emit({ kind: "agent", agent: lead(LEGACY_FLAGS["marker format"]) });
  assert.deepEqual(needsNotes(sent), []);
  emit({ kind: "agent", agent: lead(OWNER_ASK) });
  assert.equal(needsNotes(sent).length, 1);
});

// Render the drawer's real NeedsYouControls (sliced from src/DrawerHeader.tsx) with the real shared reader and stub UI deps.
async function loadNeedsYouControls() {
  const src = readFileSync(join(ROOT, "src", "DrawerHeader.tsx"), "utf8");
  const body = src.slice(src.indexOf("export function NeedsYouControls"), src.indexOf("function HardeningBanner"));
  assert.match(body, /ownerNeedsYouOf\(agent\)/, "the drawer reads needs-you through the shared predicate");
  const reactUrl = import.meta.resolve("react");
  const tokenFlagUrl = pathToFileURL(join(ROOT, "server", "token-flag-text.mjs")).href;
  const code = transformSync("NeedsYouControls.tsx", body, { lang: "tsx", jsx: { runtime: "classic" } }).code;
  const file = join(tmp, "NeedsYouControls.mjs");
  writeFileSync(file, `import React, { useState } from ${JSON.stringify(reactUrl)};
import { ownerNeedsYouOf } from ${JSON.stringify(tokenFlagUrl)};
const useDraft = () => ["", () => {}, () => {}];
const useUserName = () => "you";
const needsYouBadge = () => "NEEDS YOU";
const isMarkedUnread = () => false;
const isImeComposing = () => false;
const etClock = () => "now";
const markAgentRead = async () => {}, snoozeNeedsYou = async () => {}, setNeedsYou = async () => {};
${code}`);
  return (await import(pathToFileURL(file).href)).NeedsYouControls;
}

test("drawer: the unstamped flag shows no Needs You badge and no Clear/Snooze; an owner ask still does", async () => {
  const NeedsYouControls = await loadNeedsYouControls();
  const html = (labels) => renderToStaticMarkup(React.createElement(NeedsYouControls, { agent: lead(labels) }));
  for (const [name, labels] of Object.entries(LEGACY_FLAGS)) {
    const out = html(labels);
    assert.doesNotMatch(out, /NEEDS YOU|Snooze|>Clear</, `${name}: no owner request controls`);
    assert.match(out, /\+ Flag needs you/, `${name}: the plain flag input instead`);
    assert.doesNotMatch(out, /150k|100k/, `${name}: token text never shown as an ask`);
  }
  const owner = html(OWNER_ASK);
  assert.match(owner, /NEEDS YOU/);
  assert.match(owner, /Pick option A or B/);
  assert.match(owner, /Snooze 30m/);
});

test("every needs-you label reader routes through the shared predicate (no raw needs-you label reads left)", () => {
  const read = (p) => readFileSync(join(ROOT, p), "utf8");
  const raw = /\[\s*["'](?:needs-you|needs-you-reason|needs-you-until)["']\s*\]|\[LEGACY_NEEDS_(?:LABEL|REASON|UNTIL)\]/;
  // Readers that must be raw-free: each reads the owner-hold state and now calls ownerNeedsYouOf / needsYouLabelOf.
  for (const p of ["server/idle-lane-kick.mjs", "src/teams.ts", "src/DrawerHeader.tsx", "src/BoringAgentHeader.tsx", "cli/vs.mjs"]) {
    assert.doesNotMatch(read(p), raw, p);
    assert.match(read(p), /ownerNeedsYouOf\(/, p);
  }
  // One Decide (9b62b69b3): DecisionCard no longer clears needs-you or answers inline; it only jumps to Decide.
  const decisionCard = read("src/DecisionCard.tsx");
  assert.doesNotMatch(decisionCard, raw, "src/DecisionCard.tsx");
  assert.doesNotMatch(decisionCard, /\b(clearNeedsYou|sendMessage)\b/, "src/DecisionCard.tsx");
  // push.mjs keeps LEGACY_NEEDS_LABEL only as a pref-kind map key; decisions.mjs only in the answer-path clear write; paseo.ts
  // only in its label writers (set/clear/snooze).
  assert.match(read("server/push.mjs"), /ownerNeedsYouOf\(labels\)/);
  assert.match(read("server/decisions.mjs"), /const ny = ownerNeedsYouOf\(agent\?\.labels, now\)/);
  assert.match(read("src/paseo.ts"), /if \(ownerNeedsYouOf\(agent\)\) await clearNeedsYou/);
});
