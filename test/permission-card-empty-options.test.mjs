// idea-3324: PermissionCard renders a text input when a listed question has no options (or an empty options array),
// and includes the typed answer in buildQuestionSubmission.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { after, test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { transformSync } from "rolldown/utils";

const root = resolve(import.meta.dirname, "..");
const dir = mkdtempSync(join(tmpdir(), "vs-perm-empty-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const stub = (name, code) => writeFileSync(join(dir, name), code);
stub("demoFlag.mjs", `export const DEMO = false;`);
stub("IdeaInbox.mjs", `export const isImeComposing = () => false;`);
stub("Timeline.mjs", `export const MarkdownRenderer = () => null;`);
stub("AllowRulesModal.mjs", `export const AllowRulesModal = () => null;`);
stub("AngelBezel.mjs", `export const useVibe = () => "boring";`);
stub("oneChatFoldReady.mjs", `export const foldTarget = () => false; export const useFoldReady = () => false;`);
stub("oneChatPrefill.mjs", `export const getOneChatArmed = () => ({ chip: null }); export const setOneChatChip = () => {}; export const useOneChatArmed = () => ({ chip: null });`);
stub("prefillOverlordChat.mjs", `export const focusOneChat = () => {};`);
stub("paseoPermissionsLogic.mjs", `
  export const buildKeepPlanning = () => ({ behavior: "deny" });
  export const buildPlanApprove = () => ({ behavior: "allow" });
  export const orderPlanActions = (a) => a;
  export const planWasEdited = () => false;
  export const suggestionLabel = () => "";
  export const suggestionScope = () => "";
`);

const raw = readFileSync(join(root, "src", "PermissionCard.tsx"), "utf8");
let code = transformSync("PermissionCard.tsx", raw, { lang: "tsx", jsx: { runtime: "automatic" } }).code;
const reactUrl = JSON.stringify(import.meta.resolve("react"));
const jsxUrl = JSON.stringify(import.meta.resolve("react/jsx-runtime"));
code = code
  .replace(/from "react\/jsx-runtime"/g, `from ${jsxUrl}`)
  .replace(/from "react"/g, `from ${reactUrl}`)
  .replace(/from "\.\/([^"]+)"/g, (_, m) => `from "./${m}.mjs"`);
writeFileSync(join(dir, "PermissionCard.mjs"), code);

const { PermissionCard, areAllQuestionsAnswered, buildQuestionSubmission, respondToPermission } =
  await import(pathToFileURL(join(dir, "PermissionCard.mjs")).href);

const renderCard = (questions) => renderToStaticMarkup(React.createElement(PermissionCard, {
  p: { id: "req-1", kind: "question", input: { questions } },
  agentId: "rn-1",
  agentName: "Worker",
  permInputs: {},
  setPermInputs: () => {},
}));

test("listed question with missing or empty options renders a text input instead of dead space", () => {
  for (const questions of [
    [{ header: "Name", question: "What should we name it?" }],
    [{ header: "Scope", question: "Which lane?", options: [] }],
  ]) {
    const html = renderCard(questions);
    assert.match(html, /data-testid="perm-q-0-input"/);
    assert.match(html, /placeholder="Your answer…"/);
    assert.doesNotMatch(html, /data-testid="perm-q-0-other-btn"/);
    assert.doesNotMatch(html, /data-testid="perm-q-0-opt-0"/);
  }
});

test("mixed questions: no-option question gets text input while optioned question keeps choices", () => {
  const html = renderCard([
    { header: "Reason", question: "Why?", options: [] },
    { header: "Mode", question: "Pick one", options: [{ label: "Fast" }, { label: "Safe" }] },
  ]);
  assert.match(html, /data-testid="perm-q-0-input"/);
  assert.doesNotMatch(html, /data-testid="perm-q-1-input"/);
  assert.match(html, /data-testid="perm-q-1-opt-0"/);
  assert.match(html, /data-testid="perm-q-1-other-btn"/);
});

test("typed answers satisfy areAllQuestionsAnswered and populate buildQuestionSubmission", () => {
  const questions = [
    { header: "Reason", question: "Why?", options: [] },
    { header: "Mode", question: "Pick one", options: [{ label: "Fast" }] },
  ];
  assert.equal(areAllQuestionsAnswered(questions, {}, {}), false);
  assert.equal(areAllQuestionsAnswered(questions, { 0: "   ", 1: "Fast" }, {}), false);
  assert.equal(areAllQuestionsAnswered(questions, { 0: "Need speed" }, {}), false);
  assert.equal(areAllQuestionsAnswered(questions, { 0: "Need speed", 1: "Fast" }, {}), true);

  const sub = buildQuestionSubmission({ questions }, questions, { 0: " Need speed ", 1: "Fast" }, {});
  assert.equal(sub.behavior, "allow");
  assert.equal(sub.updatedInput.answer, "Need speed");
  assert.deepEqual(sub.updatedInput.answers, { "Why?": "Need speed", "Pick one": "Fast" });
});

test("non-DEMO respondToPermission rejects (runner agents raise no interactive permission prompts)", async () => {
  await assert.rejects(
    () => respondToPermission("rn-1", "req-1", { behavior: "allow", updatedInput: { answer: "Need speed" } }),
    /no permission prompt to answer/,
  );
});
