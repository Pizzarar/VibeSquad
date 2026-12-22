import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import test from "node:test";
import { createSuccessorSpawn, stageHandoffDraft } from "../src/handoffDraft.ts";

const text = "line one\n\nline three";
const successor = { id: "next" };

function stage() {
  const composer = { value: text };
  const draft = stageHandoffDraft(text, composer.value, () => composer.value, () => { composer.value = ""; });
  return { composer, draft, confirm: createSuccessorSpawn() };
}

test("staged switch carries the message once and clears only on confirmed spawn", async () => {
  const { composer, draft, confirm } = stage();
  const pending = Promise.withResolvers();
  let prompt;
  const result = confirm((p) => { prompt = p; return pending.promise; }, "Edited handoff", draft);
  assert.equal(prompt, `Edited handoff\n\nOwner message:\n${text}`);
  assert.equal(composer.value, text);
  pending.resolve(successor);
  assert.equal(await result, successor);
  assert.equal(composer.value, "");
});

test("cancel discards the request without clearing or leaking into a manual handoff", async () => {
  const { composer } = stage();
  assert.equal(composer.value, text);
  await createSuccessorSpawn()(async (prompt) => {
    assert.equal(prompt, "Manual");
    return successor;
  }, "Manual");
  assert.equal(composer.value, text);
});

test("failed spawn keeps draft for retry", async () => {
  const { composer, draft, confirm } = stage();
  await assert.rejects(confirm(async () => { throw Error("failed"); }, "Prompt", draft), /failed/);
  assert.equal(composer.value, text);
  await confirm(async () => successor, "Prompt", draft);
  assert.equal(composer.value, "");
});

test("newer composer edits survive confirmation", async () => {
  const { composer, draft, confirm } = stage();
  const result = confirm(async () => successor, "Prompt", draft);
  composer.value = "edited";
  await result;
  assert.equal(composer.value, "edited");
});

test("double confirm rejects synchronously competing spawn and reuses success on retirement retry", async () => {
  const { draft, confirm } = stage();
  let calls = 0;
  const spawn = async () => { calls++; return successor; };
  const first = confirm(spawn, "Prompt", draft);
  await assert.rejects(confirm(spawn, "Prompt", draft), /already in progress/);
  assert.equal(await first, successor);
  assert.equal(await confirm(spawn, "Prompt", draft), successor);
  assert.equal(calls, 1);
});

test("drawer defers optimistic clear and the modal uses the staged request for spawn", () => {
  const src = (name) => readFileSync(new URL(`../src/${name}.tsx`, import.meta.url), "utf8");
  assert.match(src("AgentDrawer"), /if \(!openHandoff\) clearDraft\(\);[\s\S]*?openHandoff\(switchTarget.profile,/);
  assert.match(src("App"), /draft=\{successor\?\.draft\}/);
  const modal = src("HandoffModal");
  assert.match(modal, /handoffInFlight\.current\) return;\s*handoffInFlight\.current = true;/);
  assert.match(modal, /runLeadSuccessor\(\{[\s\S]*?\bdraft\b[\s\S]*?\bspawnOnce\b/);
  const sequence = readFileSync(new URL("../src/leadSuccessor.ts", import.meta.url), "utf8");
  assert.match(sequence, /spawnOnce\(\(prompt\) => \{\s*beforeSpawn\?\.\(\);\s*return spawnTeamAgent\(successorSpawnRequest\([\s\S]*?\}\)\);\s*\}, prompt, draft\)/);
  // M2: a Send in flight (Composer busy) blocks the one-click switch
  assert.match(src("AgentDrawer"), /swapBlockedReason\(agent, queuedItems\.length, busy\)/);
});
