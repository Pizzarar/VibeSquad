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
  .replace(/^import \{([^}]*)\} from "\.\/decideCounts";$/m, `import { formatDecideCount, isDecideCountDash } from ${JSON.stringify(pathToFileURL(join(root, "src", "decideCounts.ts")).href)};`)
  .replace(/^import \{([^}]*)\} from "\.\/shellV2AttentionCounts";$/m, `import { decideBadgeCount } from ${JSON.stringify(pathToFileURL(join(root, "src", "shellV2AttentionCounts.ts")).href)};\nconst usePublishedAttention = () => globalThis.__fxPublished ?? null;`)
  .replace(/^import \{([^}]*)\} from "\.\/shellV2NeedsChip";$/m, `const useNeedsChip = () => globalThis.__fxChip ?? null;`)
  .replace(/^import \{([^}]*)\} from "\.\/[^"]+";$/gm, (_, names) => `const {${names.replace(/\btype \w+,?/g, "")}} = new Proxy({}, { get: (_, k) => k === "useInboxCards" ? () => [] : () => null });`)
  .replace(/^import type .*$/gm, "");
writeFileSync(join(dir, "FeatureTimelineView.mjs"), `import React from ${JSON.stringify(import.meta.resolve("react"))};\n` + code);
const { NeedsCaption, FeatureTimelineView, comingLineText, shownHead } = await import(pathToFileURL(join(dir, "FeatureTimelineView.mjs")).href);
const caption = (features, openAsks, extra = {}) => renderToStaticMarkup(React.createElement(NeedsCaption, { features, openAsks, ...extra })).replace(/<button[\s\S]*$/, "").replace(/<[^>]+>/g, "");

test("caption: with no feature waiting, the other open asks read 'none tied to a feature' (not 'a running feature')", () => {
  assert.equal(caption(0, 3), "Features only. 3 open asks wait in Decide, none tied to a feature.");
  assert.equal(caption(0, 1), "Features only. 1 open ask waits in Decide, none tied to a feature.");
  assert.doesNotMatch(caption(0, 3), /running/);
});

test("caption: a feature waiting drops the clause; zero and unknown asks keep their own words", () => {
  assert.equal(caption(2, 5), "Features only. 5 open asks wait in Decide.");
  assert.equal(caption(2, 73), "Features only. 73 open asks wait in Decide.");
  assert.equal(caption(2, 1), "Features only. 1 open ask waits in Decide.");
  assert.doesNotMatch(caption(2, 73), /in all/);
  assert.equal(caption(0, 0), "Features only. No other ask is open.");
  assert.equal(caption(null, null), "Features only. Other open asks are in Decide.");
  assert.equal(caption(0, 1234), "Features only. 1,234 open asks wait in Decide, none tied to a feature.");
});

test("bug-4792 H1: NeedsCaption honors incomplete and unreadable states and keeps confirmed zero all-clear", () => {
  const errHtml = renderToStaticMarkup(React.createElement(NeedsCaption, { features: 0, openAsks: 0, incomplete: true }));
  assert.match(errHtml, /Features only\. Other open asks are in Decide\./);
  assert.doesNotMatch(errHtml, /No other ask is open/);
  assert.match(errHtml, /Open in Decide/);

  const partialHtml = renderToStaticMarkup(React.createElement(NeedsCaption, { features: 0, openAsks: 1, incomplete: true }));
  assert.match(partialHtml, /Features only\. 1\+ open asks wait in Decide, none tied to a feature\./);
  assert.doesNotMatch(partialHtml, /No other ask is open/);
  assert.match(partialHtml, /Open in Decide/);

  const unreadHtml = renderToStaticMarkup(React.createElement(NeedsCaption, { features: 0, openAsks: 0, unreadable: 1 }));
  assert.match(unreadHtml, /Features only\. Other open asks are in Decide\./);
  assert.match(unreadHtml, /Open in Decide/);

  const zeroHtml = renderToStaticMarkup(React.createElement(NeedsCaption, { features: 0, openAsks: 0, incomplete: false, unreadable: 0 }));
  assert.match(zeroHtml, /Features only\. No other ask is open\./);
  assert.doesNotMatch(zeroHtml, /Open in Decide/);

  // Full FeatureTimelineView reads published.incomplete and chip.incomplete
  try {
    globalThis.__fxChip = null;
    globalThis.__fxPublished = { total: 0, counts: new Map(), unreadable: 0, incomplete: true };
    const tlErr = render(tl());
    assert.match(tlErr, /Features only\. Other open asks are in Decide\./);
    assert.doesNotMatch(tlErr, /No other ask is open/);

    globalThis.__fxPublished = { total: 3, counts: new Map([["alpha", 3]]), unreadable: 0, incomplete: true };
    const tlPartial = render(tl());
    assert.match(tlPartial, /Features only\. 3\+ open asks wait in Decide, none tied to a feature\./);
    assert.doesNotMatch(tlPartial, /No other ask is open/);

    globalThis.__fxPublished = { total: 0, counts: new Map(), unreadable: 0, incomplete: false };
    const tlZero = render(tl());
    assert.match(tlZero, /Features only\. No other ask is open\./);

    // Chip fallback also propagates incomplete
    globalThis.__fxPublished = null;
    globalThis.__fxChip = { count: 0, hidden: 0, incomplete: true, unreadable: 0 };
    const tlChipErr = render(tl());
    assert.match(tlChipErr, /Features only\. Other open asks are in Decide\./);
    assert.doesNotMatch(tlChipErr, /No other ask is open/);
  } finally {
    delete globalThis.__fxPublished;
    delete globalThis.__fxChip;
  }
});

// Desk189: the Now view of the real component, rendered to markup.
const row = (key, state, over = {}) => ({ key, name: key, state, nameSource: "job", agentIds: ["a"], laneIds: [], next: null, reason: null, reasonCode: null, ask: null, tool: null, ...over });
const cRow = (i, name = `Unit ${i}`) => ({ key: `c${i}`, name, source: "laneNext", state: "todo", awaitingOwnerOk: false });
const tl = (over = {}) => ({ known: true, shown: [], quiet: [], coming: [], approved: [], counts: { now: 0, needsYou: 0, coming: 0, done: null }, doneWindow: "", ...over });
const render = (timeline, live = true) => renderToStaticMarkup(React.createElement(FeatureTimelineView, { timeline, live, gateNote: "Link down", selectedKey: null, onSelect() {}, onAsk() {}, laneName: x => x }));
const text = html => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
// The line's words: names, then "+N more"; the aria-hidden ▸ cue is not words.
const comingLine = html => { const m = html.match(/<button[^>]*data-testid="fx-coming-line"[^>]*>([\s\S]*?)<\/button>/); return m && m[1].replace(/<span class="chev"[^>]*>[^<]*<\/span>/g, "").replace(/<\/span><span/g, "</span> <span").replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim(); };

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
  assert.match(css, /\.fx-coming-line > \.fx-cl-names \{[^}]*white-space: nowrap;[^}]*text-overflow: ellipsis;/);
});

test("Desk197 minor 2: only the names truncate; '+N more' and a ▸ cue sit in a tail that never shrinks", () => {
  const coming = Array.from({ length: 9 }, (_, i) => cRow(i + 1, `A very long feature name number ${i + 1} that will not fit`));
  const html = render(tl({ shown: [row("r1", "running")], coming, counts: { now: 1, needsYou: 0, coming: 9, done: null } }));
  const m = html.match(/<span class="fx-cl-tail">([\s\S]*?)<\/span><\/button>/);
  assert.ok(m, "the tail is the button's last child");
  assert.match(m[1], /data-testid="fx-coming-more">· \+6 more</);
  assert.match(m[1], /<span class="chev" aria-hidden="true">▸ Show<\/span>/);
  assert.doesNotMatch(html.match(/<span class="fx-cl-names">([^<]*)</)[1], /more/, "the names part never carries +N more");
  // Nothing lined up and unknown still show the cue (it is a button), and no "+N more".
  for (const t of [tl({ shown: [row("r1", "running")], counts: { now: 1, needsYou: 0, coming: 0, done: null } }), tl({ shown: [row("r1", "running")], counts: { now: 1, needsYou: 0, coming: null, done: null } })]) {
    const h = render(t);
    assert.match(h, /fx-cl-tail"><span class="chev"/);
    assert.doesNotMatch(h, /fx-coming-more/);
  }
  const css = readFileSync(join(root, "src", "shellV2Timeline.css"), "utf8");
  assert.match(css, /\.fx-coming-line > \.fx-cl-tail \{[^}]*flex: none;[^}]*white-space: nowrap;/);
});

test("Desk196 M1: unknown never reads as 0 on the Now view: an empty last-known list heads 'Shown · —'", () => {
  assert.equal(shownHead([], false), "Shown · —");
  // Loaded once (timeline.known), now not live, nothing shown: header, empty note, tiles and Coming all say unknown.
  const html = render(tl({ counts: { now: 0, needsYou: 0, coming: 0, done: null } }), false);
  assert.doesNotMatch(text(html), /Shown · 0|\b0\b/);
  assert.match(text(html), /Shown · —/);
  assert.match(html, /<p class="fx-empty" role="status">/, "the empty note renders (UnknownNote is stubbed here; the browser test reads its words)");
  assert.equal(comingLine(html), "Coming: status unknown");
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

test("w26 holds UX major: plain Features view surfaces real failures above the fold and never says 'nothing needs you' when something failed or needs you", () => {
  const withFailAndNeeds = tl({
    shown: [row("n1", "needs-owner", { ask: { id: null, text: "Approve release notes" } })],
    quiet: [
      row("f1", "errored", { name: "Phone app build fails", reasonCode: "BUILD_FAILED", reason: "BUILD_FAILED" }),
      row("f2", "errored", { name: "Fix pass for review gate", reasonCode: "OPEN_FINDINGS", reason: "OPEN_FINDINGS" }),
      row("h1", "idle", { name: "Solid on hold", hold: true, reason: "Wait for 0.5" }),
    ],
    counts: { now: 0, needsYou: 1, coming: 0, done: null },
    waitingTotal: 1,
  });
  const html = render(withFailAndNeeds);
  // Real failures appear above the fold without expanding Quiet, with plain wording and sub-line.
  assert.match(html, /data-testid="fx-quiet-failures"/, "failures box renders above the fold");
  assert.match(text(html), /2 failed · handled by the Lead/);
  assert.doesNotMatch(text(html), /no action needed from you yet/i);
  assert.match(text(html), /Tap one to see why\./);
  assert.doesNotMatch(text(html), /nothing to tap/i);
  assert.match(text(html), /Phone app build fails/);
  assert.match(text(html), /Fix pass for review gate/);
  // Quiet header counts failures above, uses 'on hold' and 'idle, done or failed', never 'waiting' or 'nothing needs you'.
  const whyMatch = html.match(/data-testid="fx-quiet-why"[^>]*>([\s\S]*?)<\/span>/);
  assert.ok(whyMatch, "quiet why rendered");
  const whyText = text(whyMatch[1]);
  assert.match(whyText, /2 failed above/);
  assert.match(whyText, /1 on hold/);
  assert.match(whyText, /idle, done or failed/);
  assert.doesNotMatch(whyText, /nothing to tap/i);
  assert.doesNotMatch(whyText, /\bwaiting\b/i);
  assert.doesNotMatch(whyText, /nothing needs you/i);
  // Quiet count matches what expands inside Quiet (excludes the 2 failed rows already shown above).
  assert.match(text(html), /Quiet \(1\)/);
  // If a failed item needs the owner, never claim "handled by the Lead".
  const failNeeds = tl({
    shown: [],
    quiet: [row("f1", "errored", { name: "Build broke", reasonCode: "BUILD_FAILED", ask: { id: "ask-1", text: "Fix build?" } })],
    counts: { now: 0, needsYou: 0, coming: 0, done: null },
  });
  const failNeedsText = text(render(failNeeds));
  assert.doesNotMatch(failNeedsText, /handled by the Lead/i);
  assert.doesNotMatch(failNeedsText, /no action needed from you yet/i);
  assert.match(failNeedsText, /1 failed · needs your review/);
  // Also when nothing is shown except quiet failures, never claim "nothing needs you".
  const onlyFail = tl({
    shown: [],
    quiet: [row("f1", "errored", { name: "Build broke", reasonCode: "BUILD_FAILED" })],
    counts: { now: 0, needsYou: 0, coming: 0, done: null },
  });
  assert.doesNotMatch(text(render(onlyFail)), /nothing needs you/i);
});
