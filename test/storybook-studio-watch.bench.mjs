// Real 16,000-directory Studio watch benchmark. Runs alone (not part of `npm test`, whose files run concurrently and
// make wall-clock numbers meaningless):  node --test test/storybook-studio-watch.bench.mjs
// Measures cold (first watch baseline + load) and warm edit-to-refresh; every edit must be delivered within 3 s.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";

const DIRS = 16000;
const root = fs.mkdtempSync(path.join(os.tmpdir(), "studio-bench-"));
const repo = path.join(root, "repo");
execFileSync("git", ["init", "-q", repo]);
const studio = path.join(repo, "studio");
fs.cpSync(new URL("./fixtures/story/studio/", import.meta.url), studio, { recursive: true });
fs.mkdirSync(path.join(studio, "assets"));
for (let i = 0; i < DIRS; i++) fs.mkdirSync(path.join(studio, "assets", "d" + i));
after(() => fs.rmSync(root, { recursive: true, force: true }));

const { studioRequest, clearStudioCache } = await import("../server/storybook/studio-api.mjs");
const request = (action, since) => studioRequest({
  key: "bench", action, query: new URLSearchParams(since ? { since } : {}), resolve: async () => ({ repoPath: repo }),
  read: async () => ({}), signal: new AbortController().signal,
});

test("16,000-directory Studio: cold load and warm edits refresh within 3 seconds", async () => {
  const cold = performance.now();
  let { seq, truncated } = await request("index");
  const coldMs = performance.now() - cold;
  assert.equal(truncated, false);
  const quest = path.join(studio, "narrative/quests/collect_shells.yaml");
  const source = fs.readFileSync(quest, "utf8");
  const times = [];
  for (const [edit, title] of [[source.replace("Sea Glass", "SEA GLASS"), "Collect SEA GLASS"], [source, "Collect Sea Glass"], [source.replace("Sea Glass", "SEA GLASS"), "Collect SEA GLASS"]]) {
    const waiting = request("index", seq);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const start = performance.now();
    fs.writeFileSync(quest, edit);
    const update = await waiting;
    times.push(Math.round(performance.now() - start));
    assert.equal(update.changed, true);
    assert.equal(update.truncated, false);
    assert.equal(update.index.symbols["quest.collect_shells"].data.title, title);
    seq = update.seq;
  }
  // Cold edit: first edit right after the watch started is covered above; also a creation after clearing the cache.
  clearStudioCache();
  const waiting = request("index", seq);
  const coldEdit = performance.now();
  fs.writeFileSync(path.join(studio, "assets", "d7", "added.txt"), "x");
  const update = await waiting;
  times.push(Math.round(performance.now() - coldEdit));
  assert.ok(update.index.files.includes("studio/assets/d7/added.txt"));
  console.log(JSON.stringify({ dirs: DIRS, coldLoadMs: Math.round(coldMs), editToRefreshMs: times }));
  for (const ms of times) assert.ok(ms < 3000, "edit-to-refresh " + ms + " ms; all " + times);
});
