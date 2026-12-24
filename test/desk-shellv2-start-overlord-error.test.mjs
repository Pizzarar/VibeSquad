import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createRequire } from "node:module";
import { transformSync } from "rolldown/utils";

// The component is pure JSX; compile just its source with a classic createElement so the test can walk the element tree.
const req = createRequire(import.meta.url);
const React = req("react");
const rightStackSrc = readFileSync(new URL("../src/ShellV2RightStack.tsx", import.meta.url), "utf8");
const start = rightStackSrc.indexOf("export function StartOverlordRecovery");
const compSrc = rightStackSrc.slice(start, rightStackSrc.indexOf("\n}\n", start) + 3).replace("export function", "function");
const js = transformSync("c.tsx", compSrc, { lang: "tsx", jsx: { runtime: "classic" } }).code;
const StartOverlordRecovery = new Function("React", `${js}; return StartOverlordRecovery;`)(React);


const walk = (node, out = []) => {
  if (node && typeof node === "object") {
    out.push(node);
    for (const c of [].concat(node.props?.children ?? [])) walk(c, out);
  }
  return out;
};
const tree = props => walk(StartOverlordRecovery(props));

test("a failed Overlord start shows what failed, the project, and a Try again that starts again", () => {
  let starts = 0;
  const nodes = tree({ name: "Load Bearing", error: "no project folder", busy: false, onStart: () => { starts++; } });
  const alert = nodes.find(n => n.props?.role === "alert");
  assert.ok(alert, "inline error present");
  assert.match(JSON.stringify(alert.props.children), /no project folder/);
  assert.match(JSON.stringify(alert.props.children), /Load Bearing/);
  assert.doesNotMatch(JSON.stringify(alert.props.children), /terminal|vs spawn/);
  const btn = nodes.find(n => n.type === "button");
  assert.equal(btn.props.children, "Try again");
  btn.props.onClick();
  btn.props.onClick();
  assert.equal(starts, 2, "Retry re-invokes start each time");
});

test("with no failure the button says Start Overlord and no error shows; busy hides the stale error", () => {
  const fresh = tree({ error: null, onStart: () => {} });
  assert.equal(fresh.find(n => n.props?.role === "alert"), undefined);
  assert.equal(fresh.find(n => n.type === "button").props.children, "Start Overlord");
  const busy = tree({ error: "x", busy: true, onStart: () => {} });
  assert.equal(busy.find(n => n.props?.role === "alert"), undefined);
  assert.equal(busy.find(n => n.type === "button").props.disabled, true);
});

test("the error reaches the fallback chat from App on every surface (one right stack) and the label names the recipient", () => {
  const stack = readFileSync(new URL("../src/ShellV2RightStack.tsx", import.meta.url), "utf8");
  assert.match(stack, /<StartOverlordRecovery error=\{startView && overlordError/);
  assert.match(readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8"), /overlordError=\{overlordErr\}/);
  assert.match(stack, /data-chat-label=\{chatLabel\}/);
  assert.match(stack, /project-overlord" \? "Overlord chat" : `\$\{target\.label\.split/);
});

test("L1/M2/M3/M1: error is scoped to its Squad, landmark names the recipient, fallback keeps logged decisions, ask is unclamped", () => {
  const stack = readFileSync(new URL("../src/ShellV2RightStack.tsx", import.meta.url), "utf8");
  assert.match(stack, /overlordError\?\.squadId\.toLowerCase\(\) === startView\.team\.id\.toLowerCase\(\) \? overlordError\.message : null/);
  assert.match(stack, /aria-label=\{overlord \? chatLabel : "Chat"\}/);
  assert.doesNotMatch(stack, /className="shell-v2-right-chat-panel" aria-label="Overlord chat"/);
  // B4 moved mirror suppression into the cockpitNeeds selector: a hub fallback's chat offers belong to no project, so
  // the selector is told offersBelong=false and keeps every logged decision (nothing is hidden as a chat mirror).
  assert.match(stack, /const cardInput = \{ decisions: items, offers: chatOffers, offersBelong: !hubFallback,/);
  assert.match(stack, /cockpitNeeds\(\{ \.\.\.cardInput, projectId \}\)/);
  assert.match(stack, /const hubFallback = target\.kind !== "project-overlord" && projectId !== null;/);
  const css = readFileSync(new URL("../src/boringShellV2.css", import.meta.url), "utf8");
  assert.doesNotMatch(css, /boring-needs-reason:not\(\.expanded\)[^}]*line-clamp: 5/);
  assert.match(css, /shell-v2-attention-body \.boring-needs-reason:not\(\.expanded\) \{ display: block; -webkit-line-clamp: unset/);
});
