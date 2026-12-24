import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { transformSync } from "rolldown/utils";
import { renderToStaticMarkup } from "react-dom/server";
import { revisionDiff } from "../src/proposalApplyLogic.ts";

const moduleUrl = (code) => `data:text/javascript,${encodeURIComponent(code)}`;
const src = readFileSync(new URL("../src/ProposalApplyCard.tsx", import.meta.url), "utf8");
const { code } = transformSync("c.tsx", src, { lang: "tsx", jsx: { runtime: "automatic" } });
const { ProposalApplyView } = await import(moduleUrl(code.replace(/from "([^"]+)"/g, (_, s) => `from ${JSON.stringify(({
  "./userName": moduleUrl("export const getDeviceRole = () => 'owner'; export const getLocalReadOnly = () => false; export const useDeviceRole = () => 'owner'; export const useLocalReadOnly = () => false;"),
  "./useSkin": moduleUrl("export const useSkin = () => false;"),
  "./pinActions": moduleUrl("export const openBriefEditor = () => {};"),
  "./proposalApplyLogic": new URL("../src/proposalApplyLogic.ts", import.meta.url).href,
})[s] ?? import.meta.resolve(s))}`)));

const promise = { kind: "deliver", direction: "Rename \"report.csv\" only", spendingLimit: { maxUnits: 1 } };
const prop = (over = {}) => ({ id: "prop-r5", title: "T", summary: "S", status: "open", revision: 2, promise, ...over });
const html = (props) => renderToStaticMarkup(ProposalApplyView({ owner: true, ...props }));

test("M1: comparison edits that serialize alike still produce a diff per field", () => {
  const a = prop({ comparisons: [{ id: "cmp-1", label: "L", proposed: "Keep; today=old", today: "base" }] });
  const b = prop({ revision: 3, comparisons: [{ id: "cmp-1", label: "L", proposed: "Keep", today: "old; today=base" }] });
  const diff = revisionDiff(a, b);
  assert.equal(diff.length, 1);
  assert.equal(diff[0].field, "comparisons");
  const labels = diff[0].hunks.map((h) => h.label).sort();
  assert.deepEqual(labels, ["cmp-1 proposed", "cmp-1 today"]);
  const out = html({ item: { laneId: "l", authorizationState: "none", proposal: b }, reviewed: a });
  assert.doesNotMatch(out, /Only the revision number changed/);
  assert.match(out, /cmp-1 proposed/);
});

test("M1: added and removed records are reported", () => {
  const rec = { id: "cmp-2", label: "L", today: "", proposed: "" };
  assert.equal(revisionDiff(prop(), prop({ revision: 3, comparisons: [rec] })).length, 1);
  assert.equal(revisionDiff(prop({ comparisons: [rec] }), prop({ revision: 3 })).length, 1);
});

test("M2: 50 comparisons x 4000 chars with edits at both ends stays fast and small", () => {
  const mk = (first, last) => Array.from({ length: 50 }, (_, i) => ({
    id: `cmp-${i}`, label: "L",
    today: (i === 0 ? first : i === 49 ? last : "w") + " " + "word ".repeat(790),
    proposed: (i === 0 ? first : i === 49 ? last : "w") + " " + "other ".repeat(660),
  }));
  const before = prop({ comparisons: mk("a", "b") });
  const after = prop({ revision: 3, comparisons: mk("c", "d") });
  const heap = process.memoryUsage().heapUsed;
  const t = performance.now();
  const diff = revisionDiff(before, after);
  const ms = performance.now() - t;
  assert.ok(ms < 1500, `took ${ms}ms`);
  assert.ok(process.memoryUsage().heapUsed - heap < 200e6);
  assert.equal(diff[0].hunks.length, 4);
  // Large single-field replacement falls back to whole old/new text.
  const big = revisionDiff(prop({ summary: Array.from({ length: 3000 }, (_, i) => `a${i}`).join(" ") }),
    prop({ revision: 3, summary: Array.from({ length: 3000 }, (_, i) => `b${i}`).join(" ") }));
  assert.equal(big[0].hunks.length, 1);
  assert.match(big[0].hunks[0].before, /a2999/);
  assert.match(big[0].hunks[0].after, /b2999/);
});

test("m3: zero-width characters are labelled and force the full-text disclosure", () => {
  const a = prop({ promise: { ...promise, direction: 'Rename "report.csv" only' } });
  const b = prop({ revision: 3, promise: { ...promise, direction: 'Rename "report​.csv" only' } });
  const [c] = revisionDiff(a, b);
  assert.equal(c.complete, false);
  assert.match(c.hunks[0].after, /⟦U\+200B⟧/);
  assert.match(c.fullAfter, /⟦U\+200B⟧/);
  const out = html({ item: { laneId: "l", authorizationState: "none", proposal: b }, reviewed: a });
  assert.match(out, /proposal-apply-full/);
  for (const ch of ["‌", "‍", "⁠", "﻿", "‮", "‏"]) {
    const [d] = revisionDiff(a, prop({ revision: 3, promise: { ...promise, direction: `Rename "report${ch}.csv" only` } }));
    assert.equal(d.complete, false);
    assert.doesNotMatch(d.hunks[0].after, new RegExp(ch));
  }
});

test("m4: full title and summary show on the card, long suffix included", () => {
  const title = "x".repeat(170) + " Do not delete the source archive.";
  const summary = "y".repeat(500) + " Do not delete the source archive too.";
  const out = html({ item: { laneId: "l", authorizationState: "none", proposal: prop({ title, summary }) } });
  assert.ok(out.includes(title));
  assert.ok(out.includes(summary));
  const stale = html({ item: { laneId: "l", authorizationState: "none", proposal: prop({ revision: 3, title, summary }) }, reviewed: prop() });
  assert.ok(stale.includes(title) && stale.includes(summary));
});

test("m4 (R6): each full-text disclosure names its field", () => {
  const d = (x) => prop({ promise: { ...promise, direction: x } });
  const a = d("Rename a.csv"), b = { ...d("Rename a\uFE0F.csv"), revision: 3 };
  const out = html({ item: { laneId: "l", authorizationState: "none", proposal: b }, reviewed: a });
  assert.match(out, /Show full [^<]*Direction[^<]*comparison/i);
});

test("R7: literal bracket beside a real zero-width char never collides with a label", () => {
  const d = (x) => prop({ promise: { ...promise, direction: x } });
  const base = d("Rename a.csv");
  const lit = revisionDiff(base, { ...d("Rename \"file⟦U+200B⟧.csv\" only"), revision: 3 })[0];
  const real = revisionDiff(base, { ...d("Rename \"file⟦​.csv\" only"), revision: 3 })[0];
  assert.notEqual(lit.fullAfter, real.fullAfter);
  assert.notEqual(lit.hunks[0].after, real.hunks[0].after);
  assert.match(real.fullAfter, /\\⟦⟦U\+200B⟧/);
  assert.match(lit.fullAfter, /\\⟦U\+200B\\⟧/);
});

test("R7: U+FEFF is labelled in the full comparison, ordinary whitespace is kept", () => {
  const d = (x) => prop({ promise: { ...promise, direction: x } });
  const [c] = revisionDiff(d("file.csv\ta"), { ...d("file﻿.csv\ta"), revision: 3 });
  assert.equal(c.complete, false);
  assert.match(c.fullAfter, /file⟦U\+FEFF⟧\.csv\ta/);
  assert.ok(!c.fullAfter.includes("﻿"));
});
