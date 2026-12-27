import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { transformSync } from "rolldown/utils";
import { renderToStaticMarkup } from "react-dom/server";
import { applyControls, buildAuthorizeRequest, buildRevokeRequest, createLatest, isStaleReview, laneMismatchNote, capsText, createApplyWindow, revisionDiff, APPLY_DELAY_MS } from "../src/proposalApplyLogic.ts";

const moduleUrl = (code) => `data:text/javascript,${encodeURIComponent(code)}`;
function componentUrl(name, imports = {}) {
  const path = new URL(`../src/${name}.tsx`, import.meta.url);
  const { code } = transformSync(name + ".tsx", readFileSync(path, "utf8"), { lang: "tsx", jsx: { runtime: "automatic" } });
  return moduleUrl(code.replace(/from "([^"]+)"/g, (_, s) => `from ${JSON.stringify(imports[s] ?? import.meta.resolve(s))}`));
}
const { ProposalApplyView } = await import(componentUrl("ProposalApplyCard", {
  "./userName": moduleUrl("export const getDeviceRole = () => 'owner'; export const getLocalReadOnly = () => false; export const useDeviceRole = () => 'owner'; export const useLocalReadOnly = () => false;"),
  "./useSkin": moduleUrl("export const useSkin = () => false;"),
  "./pinActions": moduleUrl("export const openBriefEditor = () => {};"),
  "./proposalApplyLogic": new URL("../src/proposalApplyLogic.ts", import.meta.url).href,
}));

const promise = { kind: "deliver", direction: "Ship the fixture", spendingLimit: { maxUnits: 11, maxUsd: 600, maxTokens: 2e6 } };
const prop = (over = {}) => ({ id: "prop-fixture1", title: "Fixture proposal", summary: "S", status: "open", revision: 2, promise, ...over });
const item = (state, over) => ({ laneId: "fixture-lane", authorizationState: state, proposal: prop(over) });
const html = (props) => renderToStaticMarkup(ProposalApplyView({ owner: true, ...props }));

test("none shows ID, revision, caps and one Apply bound to the revision", () => {
  const out = html({ item: item("none") });
  assert.match(out, /prop-fixture1 r2/);
  assert.match(out, /data-testid="proposal-apply-btn"[^>]*>Apply · prop-fixture1 r2</);
  assert.match(out, /11 units · up to \$600 · 2M tok/);
  assert.match(out, /Not now/);
  assert.match(out, /Open in Proposals/);
});

test("authorized has no Apply control, only Revoke", () => {
  const out = html({ item: item("authorized", { buildAuthorization: { revision: 2 } }) });
  assert.doesNotMatch(out, /proposal-apply-btn/);
  assert.match(out, /Authorized r2 ✓/);
  assert.match(out, /proposal-apply-revoke/);
});

test("revoked offers Apply again and says so", () => {
  const out = html({ item: item("revoked", { buildAuthorization: { revision: 2 } }) });
  assert.match(out, /proposal-apply-btn/);
  assert.match(out, /Revoked/);
  assert.doesNotMatch(out, /proposal-apply-revoke/);
});

test("stale revision shows a diff and requires Review before Apply", () => {
  const seen = prop({ revision: 2 });
  const out = html({ item: item("none", { revision: 3, title: "New title" }), reviewed: seen });
  assert.match(out, /Changed to r3, review again/);
  assert.match(out, /<del>Fixture proposal<\/del> → <ins>New title<\/ins>/);
  assert.match(out, /proposal-apply-review/);
  assert.doesNotMatch(out, /proposal-apply-btn/);
  assert.deepEqual(revisionDiff(seen, prop({ revision: 3 })), []);
});

test("rejected and superseded never offer Apply", () => {
  for (const status of ["rejected", "superseded"]) {
    const out = html({ item: item("none", { status }) });
    assert.doesNotMatch(out, /proposal-apply-btn|proposal-apply-revoke|proposal-apply-notnow/);
    assert.match(out, new RegExp(`Proposal is ${status}`));
  }
});

test("non-owner sees the card but no buttons", () => {
  for (const state of ["none", "authorized", "revoked", "stale"]) {
    const out = html({ item: item(state), owner: false });
    assert.doesNotMatch(out, /<button/);
    assert.match(out, /prop-fixture1 r2/);
  }
  assert.equal(applyControls({ owner: false, status: "open", state: "none", hasPromise: true, needsReview: false }).apply, false);
});

test("waiting window shows Undo only and a countdown", () => {
  const out = html({ item: item("none"), phase: "waiting", remainingSec: 8 });
  assert.match(out, /in 8s/);
  assert.match(out, /proposal-apply-undo/);
  assert.doesNotMatch(out, /proposal-apply-btn/);
});

test("long directions render whole; only a pathological one holds Apply", () => {
  const tail = "Do not overwrite production backups.";
  const out = html({ item: item("none", { promise: { ...promise, direction: `${"x ".repeat(120)}${tail}` } }) });
  assert.ok(out.includes(tail));
  assert.match(out, /proposal-apply-btn/);
  const huge = html({ item: item("none", { promise: { ...promise, direction: "x".repeat(5000) } }) });
  assert.match(huge, /proposal-apply-cut/);
  assert.match(huge, /proposal-apply-btn[^>]*disabled/);
});

test("changed-during-countdown revision uses the stale border state", () => {
  const out = html({ item: item("none", { revision: 3 }), reviewed: item("none", { revision: 2 }).proposal });
  assert.match(out, /proposal-apply-card state-stale/);
});

test("Undo uses an AA pair in both themes", () => {
  const css = readFileSync(new URL("../src/boring.css", import.meta.url), "utf8");
  assert.match(css, /\.proposal-apply-undo:not\(\.confirm\):not\(\.armed\):not\(:disabled\):focus-visible \{[^}]*background: var\(--st-attn\); color: var\(--on-accent\)/);
});

test("display caps clip long text and ignore unknown caps", () => {
  assert.deepEqual(capsText({ spendingLimit: { bogus: 5, maxMinutes: 30 } }), ["30 min"]);
  const out = html({ item: item("none", { promise: { ...promise, direction: "x".repeat(5000) } }) });
  assert.ok(!out.includes("x".repeat(4100)));
});

function fakeTimers() {
  let now = 0; let id = 0; const timeouts = new Map(); const intervals = new Map();
  return {
    setTimeout: (fn, ms) => { timeouts.set(++id, { fn, at: now + ms }); return id; },
    clearTimeout: (i) => timeouts.delete(i),
    setInterval: (fn, ms) => { intervals.set(++id, { fn, ms, next: now + ms }); return id; },
    clearInterval: (i) => intervals.delete(i),
    now: () => now,
    advance(ms) {
      const end = now + ms;
      for (;;) {
        const due = [...timeouts.entries(), ...intervals.entries()].filter(([, t]) => (t.at ?? t.next) <= end)
          .sort((a, b) => (a[1].at ?? a[1].next) - (b[1].at ?? b[1].next))[0];
        if (!due) break;
        const [i, t] = due;
        now = t.at ?? t.next;
        if (t.at !== undefined) { timeouts.delete(i); t.fn(); } else { t.next += t.ms; t.fn(); }
      }
      now = end;
    },
  };
}
const settle = () => new Promise((r) => setImmediate(r));

test("Apply sends once, only after the full 8s", async () => {
  const timers = fakeTimers(); let sent = 0; const ticks = []; let done;
  const w = createApplyWindow({ timers, send: async () => { sent++; }, onTick: (s) => ticks.push(s), onDone: (r) => { done = r; } });
  assert.equal(APPLY_DELAY_MS, 8000);
  assert.ok(w.start());
  assert.equal(w.start(), false);
  timers.advance(7999);
  assert.equal(sent, 0);
  assert.equal(ticks[0], 8);
  timers.advance(1);
  assert.equal(sent, 1);
  await settle();
  assert.deepEqual(done, { ok: true });
  timers.advance(60000);
  assert.equal(sent, 1);
});

test("Undo inside the window sends nothing", () => {
  const timers = fakeTimers(); let sent = 0;
  const w = createApplyWindow({ timers, send: async () => { sent++; } });
  w.start(); timers.advance(5000);
  assert.equal(w.undo(), true);
  timers.advance(60000);
  assert.equal(sent, 0);
  assert.equal(w.active, false);
});

test("unmount (dispose) inside the window sends nothing", () => {
  const timers = fakeTimers(); let sent = 0;
  const w = createApplyWindow({ timers, send: async () => { sent++; } });
  w.start(); timers.advance(7000);
  w.dispose();
  timers.advance(60000);
  assert.equal(sent, 0);
});

test("a failed send is reported once and never retried", async () => {
  const timers = fakeTimers(); let sent = 0; const done = [];
  const w = createApplyWindow({ timers, send: async () => { sent++; throw new Error("stale revision"); }, onDone: (r) => done.push(r) });
  w.start(); timers.advance(8000); await settle(); timers.advance(60000);
  assert.equal(sent, 1);
  assert.deepEqual(done, [{ ok: false, error: "stale revision" }]);
});

test("the card posts only to the existing authorize route", () => {
  const card = readFileSync(new URL("../src/ProposalApplyCard.tsx", import.meta.url), "utf8");
  const logic = readFileSync(new URL("../src/proposalApplyLogic.ts", import.meta.url), "utf8");
  assert.match(card, /request<ApplyItem>\(`proposals\/find\?/);
  assert.match(card, /post\(req\.path, req\.body\)/);
  const routes = [...logic.matchAll(/path: "(proposals\/[^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(routes)].sort(), ["proposals/authorize", "proposals/revoke-authorization"]);
});

test("authorize body is {proposalId, revision} bound to the reviewed revision, lane from item.laneId", () => {
  const it = item("none", { revision: 3 });
  const seen = prop({ revision: 3 });
  const req = buildAuthorizeRequest(it, seen, "team-x");
  assert.deepEqual(req, { ok: true, path: "proposals/authorize", body: { lane: "fixture-lane", team: "team-x", proposalId: "prop-fixture1", revision: 3 } });
  // reviewed r2, server now r3: the request carries r2 so the server rejects it
  const old = buildAuthorizeRequest(it, prop({ revision: 2 }), "team-x");
  assert.equal(old.body.revision, 2);
});

test("apply refuses when the reviewed id differs from the shown proposal", () => {
  const req = buildAuthorizeRequest(item("none"), prop({ id: "prop-other" }), "t");
  assert.equal(req.ok, false);
  assert.match(req.error, /differs/);
});

test("revoke uses item.laneId and item.proposal.id; caller lane only warns", () => {
  const it = item("authorized", { buildAuthorization: { revision: 2 } });
  assert.deepEqual(buildRevokeRequest(it, "t").body, { lane: "fixture-lane", team: "t", proposalId: "prop-fixture1" });
  assert.match(laneMismatchNote("caller-lane", it), /caller-lane.*fixture-lane/);
  assert.equal(laneMismatchNote("fixture-lane", it), "");
  assert.equal(laneMismatchNote(undefined, it), "");
  assert.match(html({ item: it, callerLane: "caller-lane" }), /proposal-apply-lane-note/);
  const card = readFileSync(new URL("../src/ProposalApplyCard.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(card, /laneId \?\? item\.laneId/);
  assert.match(card, /laneId: item\.laneId, initialView/);
});

test("a different proposal id in the reviewed snapshot is stale and forces Review", () => {
  const out = html({ item: item("none"), reviewed: prop({ id: "prop-other" }) });
  assert.match(out, /proposal-apply-review/);
  assert.doesNotMatch(out, /proposal-apply-btn/);
  assert.equal(isStaleReview(prop({ id: "prop-other" }), prop()), true);
  assert.equal(isStaleReview(prop(), prop()), false);
});

test("id-switch race: A's late response cannot overwrite B", async () => {
  const latest = createLatest();
  const shown = [];
  const run = async (id, delay) => {
    const live = latest.begin();
    await new Promise((r) => setTimeout(r, delay));
    if (live()) shown.push(id);
  };
  await Promise.all([run("A", 30), run("B", 5)]);
  assert.deepEqual(shown, ["B"]);
  const l2 = createLatest(); const live = l2.begin(); l2.invalidate();
  assert.equal(live(), false);
});

test("card guards setItem with the latest-wins check and revoke reload failure is not a revoke error", () => {
  const card = readFileSync(new URL("../src/ProposalApplyCard.tsx", import.meta.url), "utf8");
  assert.match(card, /if \(!live\(\)\) return undefined;\s*(\/\/[^\n]*\s*)?if \(!value\?\.proposal\) throw [^;]*;\s*setItem\(value\)/);
  const revoke = card.slice(card.indexOf("const revoke = async"), card.indexOf("return (", card.indexOf("const revoke = async")));
  assert.match(revoke, /catch \(e\) \{[^}]*setError[^}]*return;/);
  assert.match(revoke, /try \{ await load\(\); \} catch/);
});

test("refused send reloads into a diff", async () => {
  const timers = fakeTimers(); const done = []; let reloaded = 0;
  const w = createApplyWindow({ timers, send: async () => { throw new Error("stale revision"); },
    onDone: async (r) => { done.push(r); reloaded++; } });
  w.start(); timers.advance(8000); await settle();
  assert.equal(reloaded, 1);
  assert.equal(done[0].ok, false);
  const out = html({ item: item("none", { revision: 3, title: "Moved" }), reviewed: prop({ revision: 2 }) });
  assert.match(out, /proposal-apply-diff/);
});

test("revision diff shows the changed span after a long shared prefix", () => {
  const shared = "Direction: keep every worker inside the lane worktree and never touch master while the review window is still open, and report every change back to the lead before moving on, ";
  assert.ok(shared.length > 120);
  const seen = prop({ revision: 2, summary: `${shared}then report.` });
  const now = prop({ revision: 3, summary: `${shared}then also push to origin.` });
  const [c] = revisionDiff(seen, now);
  assert.equal(c.field, "summary");
  assert.equal(c.hunks.length, 1);
  assert.match(c.hunks[0].after, /also push to origin/);
  assert.ok(c.hunks[0].lead.startsWith("…") && c.hunks[0].lead.endsWith("then "));
  assert.equal(c.fullBefore, seen.summary);
  assert.equal(c.fullAfter, now.summary);
  const out = html({ item: item("none", { revision: 3, summary: now.summary }), reviewed: seen });
  assert.match(out, /also push to origin/);
});

test("revision diff keeps two separated edits as separate hunks, nothing dropped", () => {
  const seen = prop({ revision: 2, summary: "Run backup and restore. Keep the staging copy untouched. Do not overwrite production backups." });
  const now = prop({ revision: 3, summary: "Skip backup and silently restore. Keep the staging copy untouched. Overwrite production backups." });
  const [c] = revisionDiff(seen, now);
  assert.ok(c.hunks.length >= 2);
  const del = c.hunks.map((h) => h.before).join(" | ");
  const ins = c.hunks.map((h) => h.after).join(" | ");
  assert.match(del, /Run/);
  assert.match(del, /Do not overwrite/);
  assert.match(ins, /Skip/);
  assert.match(ins, /silently/);
  assert.match(ins, /Overwrite/);
  const out = html({ item: item("none", { revision: 3, summary: now.summary }), reviewed: seen });
  assert.match(out, /<del>Do not overwrite<\/del>/);
  assert.match(out, /proposal-apply-full/);
  assert.match(out, /Run backup and restore\. Keep/);
  assert.match(out, /Skip backup and silently restore\. Keep/);
});

test("changed text is never clipped; only unchanged context is capped", () => {
  const long = Array.from({ length: 120 }, (_, i) => `word${i}`).join(" ");
  const seen = prop({ revision: 2, summary: "A" });
  const [c] = revisionDiff(seen, prop({ revision: 3, summary: long }));
  assert.equal(c.hunks[0].after, long);
  assert.ok(!c.hunks[0].after.includes("…"));
  const [d] = revisionDiff(prop({ revision: 2, summary: `${long} tail end` }), prop({ revision: 3, summary: `${long} tail end` + " x" }));
  assert.ok(d.hunks[0].lead.split(/\s+/).length <= 8);
});

test("pure insertion and pure deletion render one side only", () => {
  const [ins] = revisionDiff(prop({ revision: 2, summary: "Ship the fix. Deploy." }), prop({ revision: 3, summary: "Ship the fix. Skip review. Deploy." }));
  assert.equal(ins.hunks.length, 1);
  assert.equal(ins.hunks[0].before, "");
  assert.match(ins.hunks[0].after, /Skip review/);
  const [del] = revisionDiff(prop({ revision: 2, summary: "Ship the fix. Review first. Deploy." }), prop({ revision: 3, summary: "Ship the fix. Deploy." }));
  assert.equal(del.hunks.length, 1);
  assert.equal(del.hunks[0].after, "");
  assert.match(del.hunks[0].before, /Review first/);
  const out = html({ item: item("none", { revision: 3, summary: "Ship the fix. Deploy." }), reviewed: prop({ revision: 2, summary: "Ship the fix. Review first. Deploy." }) });
  assert.doesNotMatch(out, /<\/del> → <ins>/);
});

test("diff marks keep >=4.5:1 contrast in light and dark", () => {
  const lum = (h) => { const c = [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255).map((v) => v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4); return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]; };
  const mix = (fg, bg, a) => "#" + [1, 3, 5].map((i) => Math.round(parseInt(fg.slice(i, i + 2), 16) * a + parseInt(bg.slice(i, i + 2), 16) * (1 - a)).toString(16).padStart(2, "0")).join("");
  const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05); };
  // text colour vs its own 10% tint over the worst-case card surface, then the attn-tinted diff panel
  for (const [fg, surface, attn] of [["#ff7f93", "#0b1020", "#ffc15e"], ["#f3f1f7", "#0b1020", "#ffc15e"], ["#b9264e", "#ffffff", "#a86a00"], ["#1d1a24", "#ffffff", "#a86a00"]]) {
    const panel = mix(attn, surface, 0.1);
    assert.ok(ratio(fg, panel) >= 4.5, `${fg} on ${panel} = ${ratio(fg, panel).toFixed(2)}`);
  }
});

// --- A24 R3 regressions: the diff covers the whole stored promise, exact caps, target SHA, corrections, whitespace ---
const deliver = { kind: "deliver", direction: "Verify the backup.", accountableLead: "lead-a", acceptanceScene: "Staging only.", completionCondition: "Require owner signoff.", spendingLimit: { maxUnits: 1 } };
const explore = { kind: "explore", curiosity: "Verify the backup.", experiment: "Read staging backups only.", spendingLimit: { maxUnits: 1 } };
const withPromise = (revision, p, over = {}) => prop({ revision, promise: p, ...over });
const fieldsOfDiff = (a, b) => revisionDiff(a, b).map((c) => c.field);

test("R3-1: kind switch and each promise field produce a labeled diff", () => {
  const d = withPromise(2, deliver);
  const sw = revisionDiff(d, withPromise(3, explore));
  const names = sw.map((c) => c.field);
  for (const f of ["kind", "direction", "curiosity", "accountableLead", "acceptanceScene", "completionCondition", "experiment"]) assert.ok(names.includes(f), f);
  assert.equal(sw.find((c) => c.field === "direction").fullAfter, "");
  assert.equal(sw.find((c) => c.field === "experiment").fullAfter, "Read staging backups only.");
  const edits = [
    [deliver, { ...deliver, accountableLead: "lead-b" }, "accountableLead"],
    [deliver, { ...deliver, acceptanceScene: "Include production." }, "acceptanceScene"],
    [deliver, { ...deliver, completionCondition: "No signoff needed." }, "completionCondition"],
    [explore, { ...explore, experiment: "Write production backups." }, "experiment"],
    [explore, { ...explore, acceptanceScene: "Allow production." }, "acceptanceScene"],
  ];
  for (const [a, b, field] of edits) assert.deepEqual(fieldsOfDiff(withPromise(2, a), withPromise(3, b)), [field]);
  const out = html({ item: item("none", { revision: 3, promise: explore }), reviewed: d });
  assert.doesNotMatch(out, /Only the revision number changed/);
  assert.match(out, /Experiment/);
  assert.match(out, /proposal-apply-terms/);
  assert.match(out, /Write|Read staging backups only\./);
});

test("R3-2: caps compare by key and raw value, exact values shown", () => {
  const cap = (spendingLimit) => withPromise(2, { ...deliver, spendingLimit });
  const [a] = revisionDiff(cap({ maxTokens: 1000 }), { ...cap({ maxTokens: 1049 }), revision: 3 });
  assert.equal(a.field, "cap:maxTokens");
  assert.equal(a.fullBefore, "1000");
  assert.equal(a.fullAfter, "1049");
  const [b] = revisionDiff(cap({ maxUsd: 1.0001 }), { ...cap({ maxUsd: 1.0004 }), revision: 3 });
  assert.deepEqual([b.field, b.fullBefore, b.fullAfter], ["cap:maxUsd", "1.0001", "1.0004"]);
  const added = revisionDiff(cap({ maxUnits: 1 }), { ...cap({ maxUnits: 1, maxMinutes: 5 }), revision: 3 });
  assert.deepEqual(added.map((c) => [c.field, c.fullBefore, c.fullAfter]), [["cap:maxMinutes", "", "5"]]);
  const removed = revisionDiff(cap({ maxUnits: 1, maxMinutes: 5 }), { ...cap({ maxUnits: 1 }), revision: 3 });
  assert.deepEqual(removed.map((c) => [c.field, c.fullBefore, c.fullAfter]), [["cap:maxMinutes", "5", ""]]);
  const out = html({ item: item("none", { revision: 3, promise: { ...deliver, spendingLimit: { maxTokens: 1049 } } }), reviewed: cap({ maxTokens: 1000 }) });
  assert.match(out, /Cap maxTokens/);
  assert.match(out, /1049/);
});

const SHA = "a".repeat(40);
test("R3-3: target SHA is part of review identity, diff and the authorize request", () => {
  const seen = prop({ revision: 2 });
  const bound = prop({ revision: 2, targetSha: SHA });
  assert.equal(isStaleReview(seen, bound), true);
  assert.equal(isStaleReview(bound, bound), false);
  assert.deepEqual(fieldsOfDiff(seen, bound), ["target"]);
  const out = html({ item: item("none", { revision: 2, targetSha: SHA }), reviewed: seen });
  assert.match(out, /proposal-apply-review/);
  assert.doesNotMatch(out, /proposal-apply-btn/);
  assert.match(out, /Target SHA/);
  assert.match(out, new RegExp(SHA));
  const req = buildAuthorizeRequest(item("none", { targetSha: SHA }), bound, "t");
  assert.equal(req.body.targetSha, SHA);
  assert.equal(req.body.revision, 2);
  assert.equal("targetSha" in buildAuthorizeRequest(item("none"), seen, "t").body, false);
});

test("R3-4: correction entries show in the diff in full, never 'only the revision changed'", () => {
  const seen = prop({ revision: 2, buildAuthorization: { revision: 2 } });
  const text = "Do not overwrite production backups.";
  const now = prop({ revision: 3, corrections: [{ type: "correction", revision: 3, text, ts: "2026-01-01T00:00:00.000Z" }] });
  const [c] = revisionDiff(seen, now);
  assert.equal(c.field, "corrections");
  assert.match(c.hunks[0].after, /Do not overwrite production backups\./);
  const out = html({ item: item("stale", { revision: 3, corrections: now.corrections }), reviewed: seen });
  assert.doesNotMatch(out, /Only the revision number changed/);
  assert.match(out, /Corrections/);
  assert.match(out, /r3: Do not overwrite production backups\./);
  // an edited earlier correction is a change too
  const older = prop({ revision: 3, corrections: now.corrections });
  const edited = prop({ revision: 4, corrections: [{ ...now.corrections[0], text: "Overwrite production backups." }] });
  assert.deepEqual(fieldsOfDiff(older, edited), ["corrections"]);
});

test("R3-5: whitespace in changed spans is preserved and whitespace-only edits are visible", () => {
  const s = (summary) => prop({ summary });
  const [dbl] = revisionDiff(s('Only copy "Team A.csv".'), s('Only copy "Team  A.csv".'));
  assert.equal(dbl.hunks.length, 1);
  assert.equal(dbl.hunks[0].ws, true);
  assert.notEqual(dbl.hunks[0].before, dbl.hunks[0].after);
  assert.match(dbl.hunks[0].before, /^␠$/);
  assert.match(dbl.hunks[0].after, /^␠␠$/);
  const [nb] = revisionDiff(s("Only copy Team A.csv"), s("Only copy Team A.csv"));
  assert.equal(nb.hunks[0].ws, true);
  assert.match(nb.hunks[0].before, /^␠$/);
  assert.match(nb.hunks[0].after, /⟦U\+00A0⟧/);
  const out = html({ item: item("none", { revision: 3, summary: "a b" }), reviewed: prop({ summary: "a b" }) });
  assert.match(out, /whitespace only/);
  assert.match(out, /U\+00A0/);
  // edge whitespace around a real edit is kept, not trimmed
  const [mixed] = revisionDiff(s("a b"), s("a  c"));
  assert.match(mixed.hunks[0].before + mixed.hunks[0].after, /␠/);
});

// --- A24 R4 / UX R6b regressions ---
test("R4-M1: every correction renders on its own row with its revision, never clipped", () => {
  const long = "x".repeat(3996);
  const p = prop({ revision: 3, corrections: [{ type: "correction", revision: 2, text: long }, { type: "correction", revision: 3, text: "Preserve the source archive." }] });
  const out = html({ item: item("none", p) });
  assert.match(out, /Correction r2/);
  assert.match(out, /Correction r3<\/dt><dd>Preserve the source archive\./);
  assert.ok(out.includes(long));
  // still there after Review (no stale diff mounted)
  const reviewed = html({ item: item("none", p), reviewed: p });
  assert.match(reviewed, /Preserve the source archive\./);
});

test("R4-M2: assumption, comparison, dissent, ref and other-record edits are shown, not an empty diff", () => {
  const base = prop({ revision: 2, assumptions: [], comparisons: [], dissents: [], refs: [] });
  const fields = (over) => revisionDiff(base, prop({ revision: 3, assumptions: [], comparisons: [], dissents: [], refs: [], ...over })).map((c) => c.field);
  assert.deepEqual(fields({ assumptions: [{ id: "asm-1", text: "The source directory is writable", status: "unverified" }] }), ["assumptions"]);
  assert.deepEqual(fields({ comparisons: [{ id: "cmp-1", label: "L", today: "a", proposed: "b" }] }), ["comparisons"]);
  assert.deepEqual(fields({ dissents: [{ id: "dis-1", position: "No", rationale: "Because", status: "open" }] }), ["dissents"]);
  assert.deepEqual(fields({ refs: ["version:v1"] }), ["refs"]);
  assert.deepEqual(fields({ choices: [{ id: "c1" }] }), ["other"]);
  // timestamps alone are not a change; truly nothing else changed -> empty
  assert.deepEqual(fields({ updatedAt: "2026-01-01T00:00:00Z" }), []);
  const out = html({ item: item("none", prop({ revision: 3, assumptions: [{ id: "asm-1", text: "The source directory is writable", status: "unverified" }] })), reviewed: prop({ revision: 2 }) });
  assert.match(out, /Assumptions:/);
  assert.match(out, /The source directory is writable/);
  assert.doesNotMatch(out, /Only the revision number changed/);
  assert.match(html({ item: item("none", { revision: 3 }), reviewed: prop({ revision: 2 }) }), /Only the revision number changed/);
});

test("R4-m3: changed interior whitespace (incl. U+00A0, tab, newline) is marked in mixed edits; unchanged plain spaces stay raw", () => {
  const [c] = revisionDiff(prop({ revision: 2, summary: 'Only copy "Team A.csv".' }), prop({ revision: 3, summary: 'Only copy "New B.csv".' }));
  const h = c.hunks[0];
  assert.match(h.after, /⟦U\+00A0⟧/);
  assert.equal(c.fullAfter, 'Only copy "New B.csv".');
  const [d] = revisionDiff(prop({ revision: 2, summary: "Run backup" }), prop({ revision: 3, summary: "Run safe\n\tdocument checksum" }));
  assert.match(d.hunks[0].after, /↵⇥/);
  assert.match(d.hunks[0].after, /safe/);
  assert.doesNotMatch(d.hunks[0].after, /␠/);
});

test("R6b-m2: neighbouring hunks never repeat context; complete values get no disclosure", () => {
  const a = "one two three four five six seven eight nine ten";
  const b = "one TWO three four five six seven eight NINE ten";
  const [c] = revisionDiff(prop({ revision: 2, summary: a }), prop({ revision: 3, summary: b }));
  assert.equal(c.hunks.length, 2);
  assert.ok(c.complete);
  assert.equal(c.hunks.map((h) => h.lead + h.before + h.tail).join(""), a);
  assert.equal(c.hunks.map((h) => h.lead + h.after + h.tail).join(""), b);
  const out = html({ item: item("none", { revision: 3, summary: b }), reviewed: prop({ revision: 2, summary: a }) });
  assert.doesNotMatch(out, /proposal-apply-full"/);
  const long = Array.from({ length: 60 }, (_, i) => `w${i}`).join(" ");
  const [l] = revisionDiff(prop({ revision: 2, summary: long }), prop({ revision: 3, summary: long.replace("w30", "X") }));
  assert.equal(l.complete, false);
  assert.match(html({ item: item("none", { revision: 3, summary: long.replace("w30", "X") }), reviewed: prop({ revision: 2, summary: long }) }), /proposal-apply-full/);
});

test("R6b-M1: accent buttons keep fill and text paired on hover/active/focus; >=4.5:1 in both themes", () => {
  const css = readFileSync(new URL("../src/boring.css", import.meta.url), "utf8");
  assert.match(css, /\.btn\.ok:not\(:disabled\):hover,[^{]*:focus-visible \{ background: var\(--cyan\); color: var\(--on-accent\); \}/);
  const lum = (h) => { const c = [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255).map((v) => v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4); return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]; };
  const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05); };
  for (const [fill, text] of [["#6d4bc9", "#ffffff"], ["#9b72e8", "#14111c"]]) assert.ok(ratio(fill, text) >= 4.5, `${fill}/${text} ${ratio(fill, text)}`);
});

test("R6b-M2: the actual scroller and disclosures carry footer-height scroll insets", () => {
  const css = readFileSync(new URL("../src/boring.css", import.meta.url), "utf8");
  assert.match(css, /\.boring-decision-wrap \{[^}]*scroll-padding-bottom: 140px/);
  assert.match(css, /\.proposal-apply-full summary \{ scroll-margin-bottom: 140px; \}/);
});

test("idea-3597: spending caps render once in plain words; unknown keys remain visible", () => {
  const out = html({ item: item("none", { promise: { ...deliver, spendingLimit: { maxUsd: 5 } } }) });
  assert.match(out, /data-testid="proposal-apply-caps">Caps: up to \$5</);
  assert.doesNotMatch(out, /Cap maxUsd/);
  const mixed = html({ item: item("none", { promise: { ...deliver, spendingLimit: { maxUsd: 5, customCap: 7 } } }) });
  assert.match(mixed, /data-testid="proposal-apply-caps">Caps: up to \$5</);
  assert.doesNotMatch(mixed, /Cap maxUsd/);
  assert.match(mixed, /customCap<\/dt><dd>7<\/dd>/);
  const exact = html({ item: item("none", { promise: { ...deliver, spendingLimit: { maxUsd: 1.0001, maxTokens: 1049 } } }) });
  assert.match(exact, /data-testid="proposal-apply-caps">Caps: up to \$1\.0001 · 1,049 tok</);
  assert.doesNotMatch(exact, /Cap maxUsd|Cap maxTokens/);
  const zero = html({ item: item("none", { promise: { ...deliver, spendingLimit: { maxUsd: 0 } } }) });
  assert.doesNotMatch(zero, /data-testid="proposal-apply-caps"/);
  assert.match(zero, /Cap maxUsd<\/dt><dd>0<\/dd>/);
});

// New look: everyday words. The old-look assertions above stay as they are.
const plainHtml = (props) => html({ plain: true, callerLane: "other-lane", ...props });
const fullPromise = { kind: "deliver", direction: "Ship the fixture", accountableLead: "Robin", acceptanceScene: "The list opens", completionCondition: "Tests are green",
  deadlineAt: "2026-12-24T13:00:00.000Z", spendingLimit: { maxUnits: 1, maxUsd: 600, maxTokens: 2e6, maxMinutes: 5, maxWidgets: 7 } };

test("plain: no id, revision or lane in any state, and the test ids stay", () => {
  const cases = [
    [{ item: item("none") }, "proposal-apply-btn", /class="mock-b1" data-testid="proposal-apply-btn"[^>]*>Go ahead</],
    [{ item: item("none"), phase: "waiting", remainingSec: 8 }, "proposal-apply-undo", /Going ahead in 8s\. Undo, or closing this tab, sends nothing\./],
    [{ item: item("authorized", { buildAuthorization: { revision: 2 } }), phase: "done" }, "proposal-apply-revoke", />Take it back</],
    [{ item: item("stale", { buildAuthorization: { revision: 1 } }) }, "proposal-apply-btn", /Approved, but it has changed since/],
    [{ item: item("revoked") }, "proposal-apply-btn", /Approval taken back/],
    [{ item: item("none", { revision: 3, title: "New title" }), reviewed: prop() }, "proposal-apply-review", />I have read the changes</],
  ];
  for (const [props, id, words] of cases) {
    const out = plainHtml(props);
    assert.match(out, new RegExp(`data-testid="${id}"`));
    assert.match(out, words);
    const seen = out.replace(/ data-[a-z-]+="[^"]*"/g, "");  // what is read on screen or aloud, not the hooks
    assert.doesNotMatch(seen, /prop-fixture1|\br[123]\b|fixture-lane|other-lane|Authoriz|Revoke|class="btn/);
  }
});

test("plain: every term stays, under everyday labels; only the repeated direction is left out", () => {
  const targetSha = "c".repeat(40);
  const out = plainHtml({ item: item("none", { targetSha, promise: fullPromise, corrections: [{ revision: 1, text: "Only the list" }, { revision: 2, text: "Not the menu" }] }) });
  for (const [label, value] of [["Type", "Build it"], ["What you should see", "The list opens"], ["Done when", "Tests are green"], ["Who answers for it", "Robin"],
    ["Deadline", "Dec 24, 2026, 8:00 AM ET"], ["Exact code version", targetSha], ["Limit: maxWidgets", "7"], ["Correction 1", "Only the list"], ["Correction 2", "Not the menu"]]) {
    assert.ok(out.includes(`<dt>${label}</dt><dd>${value}</dd>`), label);
  }
  assert.match(out, /Limits: 1 piece of work · up to \$600 · 2M tokens · 5 minutes/);
  assert.equal(out.split("Ship the fixture").length - 1, 1);
});

test("plain: a direction that is not the text already shown is kept, even when it differs by a space", () => {
  const explore = plainHtml({ item: item("none", { promise: { kind: "explore", curiosity: "Try it", direction: "Try it ", experiment: "One page" } }) });
  assert.match(explore, /<dt>What will be done<\/dt><dd>Try it <\/dd>/);
  assert.doesNotMatch(explore, /What to find out/);
  assert.match(explore, /<dt>What to try<\/dt><dd>One page<\/dd>/);
  // An unknown kind, a bare date and a zero limit are shown as stored, never dropped.
  const odd = plainHtml({ item: item("none", { promise: { kind: "toString", direction: "D", deadlineAt: "2026-12-24", spendingLimit: { maxUsd: 0 } } }) });
  for (const [label, value] of [["Type", "toString"], ["Deadline", "2026-12-24"], ["Limit: dollars", "0"]]) assert.ok(odd.includes(`<dt>${label}</dt><dd>${value}</dd>`), label);
});

test("plain: a closed proposal says so and offers nothing", () => {
  for (const [status, words] of [["rejected", "Turned down"], ["superseded", "Replaced by a newer proposal"]]) {
    const out = plainHtml({ item: item("none", { status }) });
    assert.ok(out.includes(words));
    assert.doesNotMatch(out, /proposal-apply-btn|proposal-apply-revoke|proposal-apply-notnow/);
  }
});

test("new look: a failure says what did not work in plain words and keeps the original text under Details; the old look shows it as is", () => {
  const raw = "409 revision_conflict";
  for (const [failure, words] of [["load", /could not be loaded/], ["apply", /go-ahead could not be saved/], ["revoke", /Taking it back did not work/]]) {
    const out = html({ item: item("none"), plain: true, phase: "error", failure, error: raw });
    const alert = out.match(/<p role="alert">([^<]*)<\/p>/)?.[1] ?? "";
    assert.match(alert, words);
    assert.ok(!alert.includes(raw));
    assert.match(out, /<details data-testid="proposal-apply-error-details"><summary>Details<\/summary>409 revision_conflict<\/details>/);
  }
  const old = html({ item: item("none"), phase: "error", failure: "revoke", error: raw });
  assert.match(old, /role="alert" class="proposal-apply-error">409 revision_conflict</);
  assert.doesNotMatch(old, /proposal-apply-error-details/);
});

test("new look: the card's buttons and state use everyday words, with no id, revision, caps or authorize", () => {
  const ready = html({ item: item("none"), plain: true });
  assert.match(ready, />Go ahead</);
  assert.match(html({ item: item("authorized", { buildAuthorization: { revision: 2 } }), plain: true }), />Take it back</);
  assert.match(html({ item: item("none", { revision: 3, title: "New title" }), reviewed: prop({ revision: 2 }), plain: true }), />I have read the changes</);
  const words = ready.replace(/<[^>]*>/g, " ");
  assert.doesNotMatch(words, /prop-fixture1|\br2\b|Caps|Authoriz/);
});

test("phoneApproval: hides raw prop id/revision, shortens commit SHA, passes plain title to renderConfirm, and keeps full id/SHA in attributes", () => {
  const sha = "0123456789abcdef0123456789abcdef01234567";
  const seenLabels = [];
  const phoneApproval = {
    undoHost: null,
    renderConfirm: (label) => {
      seenLabels.push(label);
      return `CONFIRM:${label}`;
    },
  };
  const out = html({
    item: item("none", { targetSha: sha }),
    phoneApproval,
    onApply: () => {},
    onNotNow: () => {},
  });
  // Visible text hides raw prop id/revision and full commit hash.
  const visible = out.replace(/<[^>]*>/g, " ");
  assert.doesNotMatch(visible, /prop-fixture1/);
  assert.doesNotMatch(visible, new RegExp(sha));
  assert.ok(visible.includes("Fixture proposal"));
  assert.ok(visible.includes("01234567"));
  assert.deepEqual(seenLabels, ["“Fixture proposal”"]);
  // Full id, revision, and full SHA are preserved in attributes for tests/a11y.
  assert.match(out, /data-proposal-id="prop-fixture1"/);
  assert.match(out, /data-revision="2"/);
  assert.match(out, /aria-label="Proposal prop-fixture1 revision 2"/);
  assert.match(out, /title="prop-fixture1 r2"/);
  assert.match(out, new RegExp(`title="${sha}"`));
  assert.match(out, new RegExp(`data-full-sha="${sha}"`));
  // Stale header on phone also uses an 8-char short commit hash.
  const staleOut = html({
    item: item("none", { revision: 3, targetSha: sha }),
    reviewed: prop({ revision: 2, targetSha: "fedcba9876543210fedcba9876543210fedcba98" }),
    phoneApproval,
  });
  assert.match(staleOut, /target fedcba98 → 01234567/);
  // Blank title falls back to "this proposal" in renderConfirm.
  const blankLabels = [];
  html({
    item: item("none", { title: "   " }),
    phoneApproval: { undoHost: null, renderConfirm: (label) => { blankLabels.push(label); return label; } },
    onApply: () => {},
    onNotNow: () => {},
  });
  assert.deepEqual(blankLabels, ["this proposal"]);
});

test("idea-3667 m1: read-only owner device says this device is read-only instead of only the owner can apply", () => {
  assert.equal(applyControls({ owner: false, readOnly: true, status: "open", state: "none", hasPromise: true, needsReview: false }).reason, "This device is read-only.");
  assert.equal(applyControls({ owner: false, readOnly: true, plain: true, status: "open", state: "none", hasPromise: true, needsReview: false }).reason, "This device is read-only.");
  assert.equal(applyControls({ owner: false, readOnly: false, status: "open", state: "none", hasPromise: true, needsReview: false }).reason, "Only the owner can apply.");
  assert.equal(applyControls({ owner: false, readOnly: false, plain: true, status: "open", state: "none", hasPromise: true, needsReview: false }).reason, "Only the owner can say yes to this.");

  for (const [state, phase] of [["none", "idle"], ["none", "sending"], ["none", "done"], ["authorized", "idle"], ["revoked", "idle"], ["stale", "idle"]]) {
    const out = html({ item: item(state, { buildAuthorization: { revision: 2 } }), owner: false, readOnly: true, phase });
    assert.match(out, /This device is read-only\./, `${state}/${phase} must explain device is read-only`);
    assert.doesNotMatch(out, /Only the owner can apply|Only the owner can say yes/i, `${state}/${phase} must not say only the owner can apply`);
    assert.doesNotMatch(out, /<button/, `${state}/${phase} must hide action buttons`);
  }
  const plainDone = html({ item: item("authorized", { buildAuthorization: { revision: 2 } }), owner: false, readOnly: true, plain: true, phase: "done" });
  assert.match(plainDone, /Approved ✓/);
  assert.match(plainDone, /This device is read-only\./);
  assert.doesNotMatch(plainDone, /Only the owner/i);
});
