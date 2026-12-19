// B4 done-check (sb-v3-b4-watch): real 16,000-directory Studio watch benchmark.
//   npm run test:studio-watch      (= node --test test/storybook-studio-watch.bench.mjs)
// Deliberately outside the default suite globs (scripts/suite-globs.mjs matches *.test.*): `npm test` runs files
// concurrently, which makes wall-clock numbers meaningless. Run it alone, foreground, before merging any change to
// server/storybook/studio-api.mjs, server/storybook/adapters/studio.mjs or server/git-watch.mjs, and paste its JSON line.
// Asserts cold load (first index: baseline watch scan plus full load) and every edit-to-refresh under 3 s: warm edits,
// an edit right after the caches are dropped, and a file creation and deletion inside one of the 16,000 directories.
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
const { _gitWatchWaiterCount } = await import("../server/git-watch.mjs");
// Write only once the long poll is parked on the watch entry, so a pass proves the cursor bump woke it (not file presence).
const attached = async () => {
  const until = performance.now() + 10_000;
  while (_gitWatchWaiterCount() !== 1) {
    assert.ok(performance.now() < until, "long poll never attached");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
};
const request = (action, since) => studioRequest({
  key: "bench", action, query: new URLSearchParams(since ? { since } : {}), resolve: async () => ({ repoPath: repo }),
  read: async () => ({}), signal: new AbortController().signal,
});

test("16,000-directory Studio: cold load and warm edits refresh within 3 seconds", async () => {
  const cold = performance.now();
  let { seq, truncated } = await request("index");
  const coldMs = Math.round(performance.now() - cold);
  assert.equal(truncated, false);
  assert.ok(coldMs < 3000, "cold load " + coldMs + " ms");
  const quest = path.join(studio, "narrative/quests/collect_shells.yaml");
  const source = fs.readFileSync(quest, "utf8");
  const times = [];
  for (const [edit, title] of [[source.replace("Sea Glass", "SEA GLASS"), "Collect SEA GLASS"], [source, "Collect Sea Glass"], [source.replace("Sea Glass", "SEA GLASS"), "Collect SEA GLASS"]]) {
    const waiting = request("index", seq);
    await attached();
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
  await attached();
  const coldEdit = performance.now();
  fs.writeFileSync(path.join(studio, "assets", "d7", "added.txt"), "x");
  const update = await waiting;
  times.push(Math.round(performance.now() - coldEdit));
  assert.equal(update.changed, true);
  assert.ok(update.index.files.includes("studio/assets/d7/added.txt"));
  seq = update.seq;
  const removing = request("index", seq);
  await attached();
  const removed = performance.now();
  fs.rmSync(path.join(studio, "assets", "d7", "added.txt"));
  const gone = await removing;
  times.push(Math.round(performance.now() - removed));
  assert.equal(gone.changed, true);
  assert.ok(!gone.index.files.includes("studio/assets/d7/added.txt"));
  console.log(JSON.stringify({ dirs: DIRS, coldLoadMs: coldMs, editToRefreshMs: times }));
  for (const ms of times) assert.ok(ms < 3000, "edit-to-refresh " + ms + " ms; all " + times);
});
