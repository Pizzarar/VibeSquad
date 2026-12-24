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

import { recentReleaseLines, releaseMeta, MAX_RELEASE_LINES } from "../src/stations/releaseLogic.ts";

// ReleaseView.tsx is JSX; transform it (classic runtime, css + type imports dropped) like the other station render tests.
const dir = mkdtempSync(join(tmpdir(), "vs-release-ro-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
const reactUrl = import.meta.resolve("react");
const viewSrc = readFileSync(new URL("../src/stations/ReleaseView.tsx", import.meta.url), "utf8");
const viewCode = transformSync("ReleaseView.tsx", viewSrc, { lang: "tsx", jsx: { runtime: "classic" } }).code.replace(/^import .*\.css";?$/m, "").replace(/^import type .*$/gm, "")
  // The shared station frame only wraps the final-mock view; the read-only view under test never calls it.
  .replace(/^import \{[^}]*\} from "\.\.\/ShellV2StationFrame";?$/m, "const StationSubbar = () => null, useStationFrameTitle = () => {}, useStationMockFrame = () => false;")
  .replace('"../ownerOnly.ts"', JSON.stringify(new URL("../src/ownerOnly.ts", import.meta.url).href));
writeFileSync(join(dir, "ReleaseView.mjs"), `import React from ${JSON.stringify(reactUrl)};\n` + viewCode.replace(/from "react"/g, `from ${JSON.stringify(reactUrl)}`));
// fetchLog is the only request the station makes; load the real function body from TeamFeed.tsx and run it against a mocked fetch.
const feedSrc = readFileSync(new URL("../src/TeamFeed.tsx", import.meta.url), "utf8");
const fetchLogSrc = feedSrc.slice(feedSrc.indexOf("export async function fetchLog"), feedSrc.indexOf("\n}\n", feedSrc.indexOf("export async function fetchLog")) + 3);
writeFileSync(join(dir, "fetchLog.mjs"), "const DEMO = false; const demoLog = () => [];\n" + transformSync("fetchLog.ts", fetchLogSrc.replace("team: string", "team").replace("Promise<FeedEntry[]>", "Promise<any[]>").replace("entries: unknown", "entries"), { lang: "ts" }).code);
const { fetchLog } = await import(pathToFileURL(join(dir, "fetchLog.mjs")).href);
const { ReleaseInfoView } = await import(pathToFileURL(join(dir, "ReleaseView.mjs")).href);

const freeze = { commit: "a1b2c3d4e5f6", at: "2026-12-21T00:00:00Z", release: "stable 1.4.0", items: ["Fix A", "Add B"] };
const line = (ts, text, extra = {}) => ({ ts, agent: "x", lane: "desk", type: "done", text, ...extra });
const render = (meta, lines = [], extra = {}) => renderToStaticMarkup(createElement(ReleaseInfoView, { name: "VibeSquad", meta, lines, ...extra }));
const READINESS = /Ready|Not ready|Handed off|Last release/;

test("metadata is shown verbatim; missing is 'unspecified'", () => {
  assert.equal(releaseMeta(freeze).release, "stable 1.4.0");
  assert.match(render(releaseMeta(freeze)), /stable 1\.4\.0/);
  assert.match(render(releaseMeta(freeze)), /Fix A/);
  assert.equal(releaseMeta({ commit: "HEAD" }).release, null);
  assert.match(render(releaseMeta(undefined)), /release unspecified/);
  assert.match(render(releaseMeta({ release: "1.4.0" })), />1\.4\.0</);
});

test("recent lines: keyword filter, newest first, capped, malformed rows skipped, verbatim", () => {
  const many = Array.from({ length: 15 }, (_, i) => line(`2026-12-21T00:${String(i).padStart(2, "0")}:00Z`, `release step ${i}`));
  const out = recentReleaseLines([null, 3, { type: "x" }, { text: 5 }, line("t", "unrelated"), ...many]);
  assert.equal(out.length, MAX_RELEASE_LINES);
  assert.equal(out[0].text, "release step 14");
  assert.ok(out.every((e, i) => i === 0 || out[i - 1].ts >= e.ts));
  assert.deepEqual(recentReleaseLines(undefined), []);
  assert.deepEqual(recentReleaseLines({}), []);
});

test("no readiness words render for any fixture (newer FAIL, malformed line, 'stable 1.4.0' vs '1.4.0')", () => {
  const fixtures = [
    [line("2026-12-21T01:00:00Z", "release PASS 0/0/0 a1b2c3d4"), line("2026-12-21T02:00:00Z", "release FAIL 3/3/0 a1b2c3d4")],
    [line("t", "release ???? PASS-ish garbage \u0000"), null, { text: "release" }],
    [line("2026-12-01T00:00:00Z", "release 1.4.0 stable published"), line("2026-12-02T00:00:00Z", "release -> Release Desk stable a1b2c3d4")],
    [],
  ];
  for (const meta of [freeze, { release: "1.4.0" }, { release: "stable 1.4.0", commit: "HEAD" }, undefined]) {
    for (const f of fixtures) {
      for (const extra of [{}, { loading: true }, { error: "boom" }]) {
        const html = render(releaseMeta(meta), recentReleaseLines(f), extra);
        assert.doesNotMatch(html.replace(/release 1\.4\.0 stable published/, ""), READINESS);
        assert.doesNotMatch(html, /sr-chip|<button|<form/);
      }
    }
  }
  assert.match(render(releaseMeta(freeze), recentReleaseLines(fixtures[0])), /release FAIL 3\/3\/0[\s\S]*release PASS 0\/0\/0/);
});

test("labels, note, and neutral loading/error states", () => {
  const html = render(releaseMeta(freeze), []);
  assert.match(html, /Recent log lines — the log window is limited and may be incomplete/);
  assert.match(html, /requested and verified by the Release Desk/);
  assert.match(html, /No release-related lines/);
  assert.match(render(releaseMeta(freeze), [], { loading: true }), /Checking…/);
  assert.match(render(releaseMeta(freeze), [], { error: "boom" }), /Could not load the team feed: boom[\s\S]*Couldn&#x27;t read the log/);
});

// Hold releases saves the project's release scope on purpose: one read of the newest commit, one save through the freeze action.
const HOLD_READ = "fetchHubCwd({ squad: team, lane }, (url) => fetch(url, { signal: ctrl.signal }))";
const HOLD_SAVE = "const [, freezeAction] = directionPaletteActions(team.id, team.direction, ownerCanEdit, (next) => saveTeamDirection(team.id, next));";
const HOLD_RUN = "await freezeAction.run(payload ? { ...payload, at: new Date().toISOString() } : undefined);";
/** The source without the first copy of each hold line; a missing line means the hold changed and this check needs a fresh look. */
const withoutHold = (src) => [HOLD_READ, HOLD_SAVE, HOLD_RUN].reduce((out, piece) => {
  assert.ok(out.includes(piece), `Hold releases no longer contains: ${piece}`);
  return out.replace(piece, "");
}, src);
const writePaths = (src) => src.match(/\bfetch\(|\bmethod\s*[:,}]|localStorage|sessionStorage|[aA]ction\.run\(|\bdirectionPaletteActions\(|\b(?:save|post|patch|put|delete|remove|create)[A-Z]\w*\(|\bvsGit(?!ReleaseTip\b)\w+\(/g) ?? [];

test("read-only: only GET requests, no write path or request button except the Hold releases save", async () => {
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
  const read = (f) => readFileSync(new URL(`../src/stations/${f}`, import.meta.url), "utf8");
  for (const f of ["ReleaseView.tsx", "releaseLogic.ts"]) assert.deepEqual(writePaths(read(f)), [], f);
  const station = read("release.tsx");
  assert.deepEqual(writePaths(withoutHold(station)), [], "release.tsx");

  // Hold releases is the only exception: any other write, or a second use of the hold's own helpers, is still caught.
  for (const extra of [
    'fetch("/x", { method: "POST" });', "fetch(url, { signal: ctrl.signal, method });", 'request("/x", { method: "PUT" });',
    "saveTeamDirection(team.id, {});", "saveTeams((t) => t);", "patchTeamsFolder(op);", "postLog(team.id);", "vsGitPush(cwd);", "polishAction.run();",
    'localStorage.setItem("a", "b");', HOLD_SAVE, HOLD_READ,
  ]) assert.notDeepEqual(writePaths(withoutHold(`${station}\n${extra}`)), [], extra);
  assert.doesNotMatch(render(releaseMeta(freeze)), /<button/);
});
