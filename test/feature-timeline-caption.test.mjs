// Desk184: the Needs-you caption next to the Timeline tiles, rendered from the real FeatureTimelineView.tsx (imports stubbed).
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
const dir = mkdtempSync(join(tmpdir(), "vs-fx-caption-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const src = readFileSync(join(root, "src", "FeatureTimelineView.tsx"), "utf8");
const code = transformSync("FeatureTimelineView.tsx", src, { lang: "tsx", jsx: { runtime: "classic" } }).code
  .replace(/^import \{([^}]*)\} from "react";$/m, (_, names) => `const {${names.replace(/\btype \w+,?/g, "")}} = React;`)
  .replace(/^import \{([^}]*)\} from "\.\/[^"]+";$/gm, (_, names) => `const {${names.replace(/\btype \w+,?/g, "")}} = new Proxy({}, { get: (_, k) => k === "useInboxCards" ? () => [] : () => null });`)
  .replace(/^import type .*$/gm, "");
writeFileSync(join(dir, "FeatureTimelineView.mjs"), `import React from ${JSON.stringify(import.meta.resolve("react"))};\n` + code);
const { NeedsCaption, FeatureTimelineView, comingLineText, shownHead } = await import(pathToFileURL(join(dir, "FeatureTimelineView.mjs")).href);
const caption = (features, openAsks) => renderToStaticMarkup(React.createElement(NeedsCaption, { features, openAsks })).replace(/<button[\s\S]*$/, "").replace(/<[^>]+>/g, "");

test("caption: with no feature waiting, the other open asks read 'none tied to a feature' (not 'a running feature')", () => {
  assert.equal(caption(0, 3), "Features only. 3 open asks wait in Needs you, none tied to a feature.");
  assert.equal(caption(0, 1), "Features only. 1 open ask waits in Needs you, none tied to a feature.");
  assert.doesNotMatch(caption(0, 3), /running/);
});

test("caption: a feature waiting drops the clause; zero and unknown asks keep their own words", () => {
  assert.equal(caption(2, 5), "Features only. 5 open asks wait in Needs you.");
  assert.equal(caption(2, 73), "Features only. 73 open asks wait in Needs you.");
  assert.equal(caption(2, 1), "Features only. 1 open ask waits in Needs you.");
  assert.doesNotMatch(caption(2, 73), /in all/);
  assert.equal(caption(0, 0), "Features only. No other ask is open.");
  assert.equal(caption(null, null), "Features only. Other open asks are in Needs you.");
  assert.equal(caption(0, 1234), "Features only. 1,234 open asks wait in Needs you, none tied to a feature.");
});

// Desk189: the Now view of the real component, rendered to markup.
const row = (key, state, over = {}) => ({ key, name: key, state, nameSource: "job", agentIds: ["a"], laneIds: [], next: null, reason: null, reasonCode: null, ask: null, tool: null, ...over });
const cRow = (i, name = `Unit ${i}`) => ({ key: `c${i}`, name, source: "laneNext", state: "todo", awaitingOwnerOk: false });
const tl = (over = {}) => ({ known: true, shown: [], quiet: [], coming: [], approved: [], counts: { now: 0, needsYou: 0, coming: 0, done: null }, doneWindow: "", ...over });
const render = (timeline, live = true) => renderToStaticMarkup(React.createElement(FeatureTimelineView, { timeline, live, gateNote: "Link down", selectedKey: null, onSelect() {}, onAsk() {}, laneName: x => x }));
const text = html => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
const comingLine = html => { const m = html.match(/<button[^>]*data-testid="fx-coming-line"[^>]*>([\s\S]*?)<\/button>/); return m && m[1].replace(/<[^>]+>/g, ""); };

test("Desk189 major: the Now view names what is coming, in order, after the shown rows and before Quiet", () => {
  const coming = Array.from({ length: 11 }, (_, i) => cRow(i + 1));
  const html = render(tl({ shown: [row("r1", "running")], quiet: [row("q1", "idle")], coming, counts: { now: 1, needsYou: 0, coming: 11, done: null } }));
  assert.equal(comingLine(html), "Coming: Unit 1 · Unit 2 · Unit 3 · +8 more");
  assert.ok(html.indexOf('data-feature="r1"') < html.indexOf("fx-coming-line") && html.indexOf("fx-coming-line") < html.indexOf('data-testid="fx-quiet"'), "between the rows and Quiet");
  assert.doesNotMatch(comingLine(html), /next/i);
});

test("Desk189 major: Coming line edges: 0, 1-3 with no '+0 more', unknown never 0, long names stay on the line", () => {
  assert.equal(comingLineText([]), "Coming: nothing is lined up");
  assert.equal(comingLineText([cRow(1)]), "Coming: Unit 1");
  assert.equal(comingLineText([cRow(1), cRow(2), cRow(3)]), "Coming: Unit 1 · Unit 2 · Unit 3");
  assert.equal(comingLineText([cRow(1), cRow(2), cRow(3), cRow(4)]), "Coming: Unit 1 · Unit 2 · Unit 3 · +1 more");
  assert.equal(comingLineText(null), "Coming: status unknown");
  // Failed load (counts.coming null) and a stale link both say unknown, never 0.
  assert.equal(comingLine(render(tl({ shown: [row("r1", "running")], counts: { now: 1, needsYou: 0, coming: null, done: null } }))), "Coming: status unknown");
  assert.equal(comingLine(render(tl({ shown: [row("r1", "running")], coming: [cRow(1)], counts: { now: 1, needsYou: 0, coming: 1, done: null } }), false)), "Coming: status unknown");
  const css = readFileSync(join(root, "src", "shellV2Timeline.css"), "utf8");
  assert.match(css, /\.fx-coming-line > span \{[^}]*white-space: nowrap;[^}]*text-overflow: ellipsis;/);
});

test("Desk189 minor 2: the Now list header says what it counts, matching the Now tile", () => {
  const shown = [...["a", "b", "c", "d"].map(k => row(k, "running")), ...Array.from({ length: 11 }, (_, i) => row(`e${i}`, "errored"))];
  assert.equal(shownHead(shown, true), "4 running · 11 errored");
  assert.equal(shownHead([row("n", "needs-owner"), row("r", "running")], true), "1 running · 1 need you");
  assert.equal(shownHead([row("r", "running")], false), "last known: 1 running");
  assert.equal(shownHead([], true), "Shown · 0");
  const html = render(tl({ shown, counts: { now: 4, needsYou: 0, coming: 0, done: null } }));
  assert.match(text(html), /4 running · 11 errored/);
  assert.doesNotMatch(text(html), /Shown · 15/);
});
