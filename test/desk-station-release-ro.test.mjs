import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { transformSync } from "rolldown/utils";

import { computeReadiness, feedComplete } from "../src/stations/releaseLogic.ts";

// ReleaseView.tsx is JSX; transform it (classic runtime, css + type imports dropped) like the other station render tests.
const dir = mkdtempSync(join(tmpdir(), "vs-release-ro-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
const reactUrl = import.meta.resolve("react");
const viewSrc = readFileSync(new URL("../src/stations/ReleaseView.tsx", import.meta.url), "utf8");
const viewCode = transformSync("ReleaseView.tsx", viewSrc, { lang: "tsx", jsx: { runtime: "classic" } }).code.replace(/^import .*\.css";?$/m, "").replace(/^import type .*$/gm, "");
writeFileSync(join(dir, "ReleaseView.mjs"), `import React from ${JSON.stringify(reactUrl)};\n` + viewCode);
// fetchLog is the only request the station makes; load the real function body from TeamFeed.tsx and run it against a mocked fetch.
const feedSrc = readFileSync(new URL("../src/TeamFeed.tsx", import.meta.url), "utf8");
const fetchLogSrc = feedSrc.slice(feedSrc.indexOf("export async function fetchLog"), feedSrc.indexOf("\n}\n", feedSrc.indexOf("export async function fetchLog")) + 3);
writeFileSync(join(dir, "fetchLog.mjs"), "const DEMO = false; const demoLog = () => [];\n" + transformSync("fetchLog.ts", fetchLogSrc.replace("team: string", "team").replace("Promise<FeedEntry[]>", "Promise<any[]>").replace("entries: unknown", "entries"), { lang: "ts" }).code);
const { fetchLog } = await import(pathToFileURL(join(dir, "fetchLog.mjs")).href);
const { ReleaseReadinessView } = await import(pathToFileURL(join(dir, "ReleaseView.mjs")).href);

const TIP = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
const freeze = { commit: TIP, at: "2026-12-21T00:00:00Z", release: "stable 1.4.0", items: ["Fix A", "Add B"] };
const verdictEntry = (line, reviewer = "Sol") => ({ ts: "2026-12-21T01:00:00Z", agent: reviewer, lane: "desk", type: "done", text: line, verdict: { reviewer, line } });
const render = (r, extra = {}) => renderToStaticMarkup(createElement(ReleaseReadinessView, { name: "VibeSquad", r, ...extra }));
const status = (r, key) => r.stages.find((s) => s.key === key).status;

test("no target: not ready, review waits", () => {
  const r = computeReadiness({ commit: "HEAD" }, []);
  assert.equal(r.ready, false);
  assert.equal(status(r, "target"), "wait");
  assert.equal(status(r, "review"), "wait");
  assert.match(render(r), /Not ready/);
});


test("attested PASS on the target + no blockers = ready; version/channel/items shown", () => {
  const r = computeReadiness(freeze, [verdictEntry(`PASS 0/0/0 ${TIP.slice(0, 8)} reviewer=Sol`)]);
  assert.equal(r.ready, true);
  assert.equal(r.version, "1.4.0");
  assert.equal(r.channel, "stable");
  const html = render(r);
  assert.match(html, /Ready for the Release Desk/);
  assert.match(html, /v1\.4\.0/);
  assert.match(html, /Fix A/);
  assert.match(html, /PASS 0\/0\/0 by Sol/);
});

test("FAIL verdict marks review bad; unattested text verdict never counts", () => {
  const fail = computeReadiness(freeze, [verdictEntry(`FAIL 4/4/0 ${TIP.slice(0, 8)}`)]);
  assert.equal(status(fail, "review"), "bad");
  assert.equal(fail.ready, false);
  const forged = computeReadiness(freeze, [{ ts: "t", agent: "x", lane: "", type: "done", text: `PASS 0/0/0 ${TIP.slice(0, 8)} reviewer=Sol` }]);
  assert.equal(status(forged, "review"), "wait");
  const other = computeReadiness(freeze, [verdictEntry("PASS 0/0/0 deadbeef reviewer=Sol")]);
  assert.equal(status(other, "review"), "wait");
});

test("open release blockers block readiness; resolved ones don't; beta channel read from freeze", () => {
  const pass = verdictEntry(`PASS 0/0/0 ${TIP.slice(0, 8)}`);
  const blocked = computeReadiness({ ...freeze, release: "beta 1.5.0-beta.1" }, [pass, { ts: "t", agent: "a", lane: "", type: "blocker", text: "release audit open" }]);
  assert.equal(blocked.channel, "beta");
  assert.equal(blocked.ready, false);
  assert.equal(status(blocked, "blockers"), "bad");
  assert.match(render(blocked), /release audit open/);
  const cleared = computeReadiness(freeze, [pass, { ts: "t", agent: "a", lane: "", type: "blocker", text: "release audit open", resolved: true }]);
  assert.equal(cleared.ready, true);
});

test("last release + desk handoff surface from the feed; error and loading render", () => {
  const r = computeReadiness(freeze, [
    { ts: "2026-12-01T00:00:00Z", agent: "Desk", lane: "", type: "done", text: "release 1.3.0 stable published" },
    { ts: "2026-12-20T00:00:00Z", agent: "Lead", lane: "", type: "handoff", text: `release project stable ${TIP.slice(0, 8)} -> Release Desk` },
  ]);
  assert.match(render(r), /release 1\.3\.0 stable published/);
  assert.equal(status(r, "desk"), "ok");
  assert.match(render(r, { error: "boom", loading: true }), /Could not load the team feed: boom[\s\S]*Loading/);
});

test("read-only: the station UI issues only GET requests and has no write path or request button", async () => {
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), method: (init?.method ?? "GET").toUpperCase() });
    return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    await fetchLog("vibesquad");
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.ok(calls.length >= 1);
  assert.deepEqual(calls.filter((c) => c.method !== "GET"), []);
  assert.match(readFileSync(new URL("../src/stations/release.tsx", import.meta.url), "utf8"), /import \{ fetchLog \} from "\.\.\/TeamFeed"/);
  for (const f of ["release.tsx", "ReleaseView.tsx", "releaseLogic.ts"]) {
    const src = readFileSync(new URL(`../src/stations/${f}`, import.meta.url), "utf8");
    assert.doesNotMatch(src, /postLog|postReleaseRequest|method:\s*["'](POST|PUT|DELETE|PATCH)|localStorage|sessionStorage|\bfetch\(/, f);
  }
  const html = render(computeReadiness(freeze, []));
  assert.doesNotMatch(html, /<button/);
  assert.match(html, /requested through the Release Desk/);
});

const BASE = "1111111aaaaaaa";
test("H2: verdict matches the TIP of base..tip, never the base; newer FAIL for the tip wins", () => {
  const range = computeReadiness({ ...freeze, commit: BASE }, [verdictEntry(`PASS 0/0/0 ${BASE}..${TIP.slice(0, 8)}`)]);
  assert.equal(status(range, "review"), "wait", "range PASS must not mark the base reviewed");
  const tip = computeReadiness(freeze, [verdictEntry(`PASS 0/0/0 ${BASE}..${TIP.slice(0, 8)}`)]);
  assert.equal(status(tip, "review"), "ok");
  const older = { ...verdictEntry(`PASS 0/0/0 ${BASE}..${TIP.slice(0, 8)}`), ts: "2026-12-21T01:00:00Z" };
  const newer = { ...verdictEntry(`FAIL 3/3/0 ${TIP.slice(0, 8)}`), ts: "2026-12-21T02:00:00Z" };
  for (const order of [[older, newer], [newer, older]]) {
    const r = computeReadiness(freeze, order);
    assert.equal(status(r, "review"), "bad");
    assert.equal(r.ready, false);
  }
});

test("H3: a truncated 100-line window never shows green 'None open' blockers or Ready", () => {
  const pass = verdictEntry(`PASS 0/0/0 ${TIP.slice(0, 8)}`);
  const filler = Array.from({ length: 99 }, (_, i) => ({ ts: `2026-12-21T02:${String(i).padStart(2, "0")}:00Z`, agent: "a", lane: "", type: "note", text: "x" }));
  const full = [pass, ...filler];
  assert.equal(feedComplete(full), false);
  const r = computeReadiness(freeze, full);
  assert.equal(status(r, "blockers"), "unknown");
  assert.equal(r.ready, false);
  assert.equal(r.state, "unknown");
  const html = render(r);
  assert.match(html, /unknown \(log window limited\)/);
  assert.doesNotMatch(html, /None open/);
  assert.doesNotMatch(html, /Ready for the Release Desk/);
  assert.equal(computeReadiness(freeze, [pass]).ready, true);
});

test("M1: freeze with only commit+PASS is unspecified, not stable/Ready; null feed rows are skipped", () => {
  const r = computeReadiness({ commit: TIP }, [null, undefined, 3, verdictEntry(`PASS 0/0/0 ${TIP.slice(0, 8)}`)]);
  assert.equal(r.channel, null);
  assert.equal(r.version, null);
  assert.equal(r.ready, false);
  const html = render(r);
  assert.match(html, /channel unspecified/);
  assert.match(html, /version unspecified/);
  assert.doesNotMatch(html, />stable</);
  assert.doesNotMatch(html, /Ready for the Release Desk/);
});

test("M2: handoff and last release match target commit + channel, not substrings", () => {
  const r = computeReadiness(freeze, [
    { ts: "2026-12-10T00:00:00Z", agent: "L", lane: "", type: "handoff", text: `release project beta ${TIP.slice(0, 8)} -> Release Desk` },
    { ts: "2026-12-11T00:00:00Z", agent: "L", lane: "", type: "handoff", text: "release project stable 9999999 -> Release Desk" },
    { ts: "2026-12-12T00:00:00Z", agent: "D", lane: "", type: "done", text: "release station shipped as a feature" },
    { ts: "2026-12-01T00:00:00Z", agent: "D", lane: "", type: "done", text: "release 1.3.0 stable published" },
  ]);
  assert.equal(status(r, "desk"), "wait");
  assert.equal(r.lastRelease?.text, "release 1.3.0 stable published");
  const ok = computeReadiness(freeze, [{ ts: "t", agent: "L", lane: "", type: "handoff", text: `release project stable ${TIP.slice(0, 8)} -> Release Desk` }]);
  assert.equal(status(ok, "desk"), "ok");
  assert.equal(computeReadiness(freeze, [{ ts: "t", agent: "D", lane: "", type: "done", text: "release station shipped as a feature" }]).lastRelease, null);
});

test("UX: loading and error render neutral status, never green 'None open'", () => {
  const r = computeReadiness(freeze, []);
  const loading = render(r, { loading: true });
  assert.match(loading, /Checking…/);
  assert.doesNotMatch(loading, /None open|None\.|Ready for the Release Desk|sr-chip-landed/);
  const err = render(r, { error: "boom" });
  assert.match(err, /Couldn&#x27;t read, status unknown/);
  assert.doesNotMatch(err, /None open|None\.|Ready for the Release Desk|sr-chip-landed/);
});
