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
  "./userName": moduleUrl("export const useDeviceRole = () => 'owner';"),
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
  assert.match(card, /if \(!live\(\)\) return undefined;\s*setItem\(value\)/);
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
  assert.match(c.after, /also push to origin/);
  assert.ok(!c.after.startsWith("Direction"));
  assert.ok(c.lead.startsWith("…") && c.lead.endsWith("moving on, then "));
  assert.notEqual(c.before, c.after);
  const out = html({ item: item("none", { revision: 3, summary: now.summary }), reviewed: seen });
  assert.match(out, /also push to origin/);
});
