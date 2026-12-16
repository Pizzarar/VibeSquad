import assert from "node:assert/strict";
import { test } from "node:test";
import { buildRewireIntent, formatRewirePrompt, transitionRewire } from "../src/blueprintRewire.ts";

const project = { projectName: "Studio", projectRoot: "/projects/studio" };
const screen = { id: "home", label: "Home", kind: "screen", file: "src/Home.tsx", line: 8 };
const control = { id: "play", label: "Play", kind: "control", file: "src/Controls.tsx", line: 19 };
const connection = { id: "nav", label: "Play → Old Home", kind: "nav", file: "src/routes.tsx", line: 6 };
const related = { id: "copy", label: "Home Copy", file: "src/HomeCopy.tsx", line: 24 };

test("wire and redirect pick a distinct screen or system before composing", () => {
  const source = transitionRewire({ step: "off" }, { type: "toggle" });
  assert.deepEqual(source, { step: "source" });
  for (const [action, item] of [["wire", control], ["redirect", connection]]) {
    const pending = transitionRewire(source, { type: "start", action, source: item });
    assert.equal(pending.step, "target");
    assert.equal(transitionRewire(pending, { type: "choose-target", target: control }), pending);
    const draft = transitionRewire(pending, { type: "choose-target", target: screen });
    assert.equal(draft.step, "compose");
    const intent = buildRewireIntent(draft, { ...project, note: "  Preserve Back.  " });
    assert.deepEqual(intent, { ...project, action, source: item, target: screen, note: "Preserve Back." });
    const prompt = formatRewirePrompt(intent);
    for (const snippet of [action, `${item.file}:${item.line}`, "src/Home.tsx:8", "Preserve Back.", "R17", "managed worktree", "main checkout"]) {
      assert.ok(prompt.includes(snippet), snippet);
    }
    assert.deepEqual(transitionRewire(draft, { type: "cancel" }), { step: "off" });
  }
});

test("remove and merge compose immediately and changing to wire requests a target", () => {
  for (const action of ["remove-dead", "merge-duplicate"]) {
    const draft = transitionRewire({ step: "off" }, { type: "start", action, source: screen, related: [related] });
    assert.equal(draft.step, "compose");
    const intent = buildRewireIntent(draft, project);
    assert.deepEqual(intent, { ...project, action, source: screen, ...(action === "merge-duplicate" && { related: [related] }) });
    const prompt = formatRewirePrompt(intent);
    assert.ok(prompt.includes(`Requested action: ${action}`));
    assert.equal(prompt.includes("src/HomeCopy.tsx:24"), action === "merge-duplicate");
    assert.equal(transitionRewire(draft, { type: "change-action", action: "wire" }).step, "target");
  }
});

test("intent validation rejects invalid locations, actions, and targets", () => {
  const draft = { action: "wire", source: control, target: screen };
  for (const invalid of [
    { ...draft, source: { ...control, file: "../not-in-project.ts" } },
    { ...draft, source: { ...control, file: "/tmp/control.ts" } },
    { ...draft, source: { ...control, line: 0 } },
    { ...draft, target: undefined }, { ...draft, target: control },
    { ...draft, source: screen }, { ...draft, action: "unknown" },
    { ...draft, action: "merge-duplicate", related: [{ ...related, line: 0 }] },
  ]) assert.throws(() => buildRewireIntent(invalid, project));
  assert.throws(() => buildRewireIntent(draft, { ...project, projectRoot: "" }), /project/);
});
