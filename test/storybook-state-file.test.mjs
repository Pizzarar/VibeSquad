import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { readSeen, seenPath, writeSeen } from "../server/storybook/changes.mjs";
import { fetchRepo, fetchStampPath, readFetchStamp } from "../server/storybook/git-read.mjs";
import { dismissedPath, readDismissed, readSuggestions, suggestionsPath, writeDismissed, writeSuggestions } from "../server/storybook/suggestions.mjs";

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "storybook-state-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

const seen = { version: 1, rows: {} };
const suggestions = {
  version: 1, project: "efi", efiSha: "abcdef1", judge: "test",
  createdAt: "2026-01-01T00:00:00.000Z", rubric: [], suggestions: [],
};
const isWindows = process.platform === "win32";

test("state readers and writers support a symlinked home ancestor", (t) => {
  const root = fixture(t);
  const actual = path.join(root, "actual");
  const alias = path.join(root, "alias");
  fs.mkdirSync(actual);
  fs.symlinkSync(actual, alias, "junction");
  const home = path.join(alias, "home");
  const realHome = path.join(actual, "home");

  writeSeen("efi", seen, { home });
  writeSuggestions("efi", suggestions, { home });
  writeDismissed("efi", ["finding"], { home });
  assert.deepEqual(readSeen("efi", { home: realHome }), seen);
  assert.deepEqual(readSuggestions("efi", { home }), suggestions);
  assert.deepEqual(readDismissed("efi", { home }), ["finding"]);
  if (!isWindows) {
    for (const file of [seenPath, suggestionsPath, dismissedPath]) {
      assert.equal(fs.statSync(file("efi", { home })).mode & 0o777, 0o600);
    }
    for (const dir of ["storybook", "storybook/efi"]) {
      assert.equal(fs.statSync(path.join(home, dir)).mode & 0o777, 0o700);
    }
  }
});

test("managed directory symlinks are rejected by readers and writers", async (t) => {
  const home = fixture(t);
  const target = path.join(home, "other");
  writeSeen("efi", seen, { home });
  writeSuggestions("efi", suggestions, { home });
  writeDismissed("efi", ["finding"], { home });
  const stamp = fetchStampPath(home, { home });
  fs.mkdirSync(path.dirname(stamp));
  fs.writeFileSync(stamp, JSON.stringify({ at: 1000, ok: true }));
  const state = path.join(home, "storybook");
  fs.renameSync(state, target);
  fs.symlinkSync(target, state, "junction");

  assert.equal(readSeen("efi", { home }), null);
  assert.equal(readSuggestions("efi", { home }), null);
  assert.deepEqual(readDismissed("efi", { home }), []);
  assert.equal(readFetchStamp(home, { home }), null);
  assert.throws(() => writeSeen("efi", seen, { home }), /symlink/i);
  assert.throws(() => writeSuggestions("efi", suggestions, { home }), /symlink/i);
  assert.throws(() => writeDismissed("efi", [], { home }), /symlink/i);
  await assert.rejects(fetchRepo(home, { home, now: 1001 }), /symlink/i);
});

test("state paths cannot escape the managed directory", (t) => {
  const home = fixture(t);
  assert.throws(() => writeDismissed("..", ["finding"], { home }), /escapes/);
  assert.deepEqual(fs.readdirSync(home), []);
});

test("read and write refuse a symlink at the state file", { skip: isWindows }, (t) => {
  const home = fixture(t);
  const destination = writeSeen("efi", seen, { home });
  const target = path.join(home, "other.json");
  fs.renameSync(destination, target);
  fs.symlinkSync(target, destination);
  const before = fs.readFileSync(target);
  assert.equal(readSeen("efi", { home }), null);
  assert.throws(() => writeSeen("efi", seen, { home }), /symlink/i);
  assert.deepEqual(fs.readFileSync(target), before);
});

for (const operation of ["writeFileSync", "renameSync"]) {
  test(`atomic state write cleans up after ${operation} fails`, (t) => {
    const home = fixture(t);
    const destination = writeSeen("efi", seen, { home });
    const dir = path.dirname(destination);
    const before = fs.readFileSync(destination);
    const failure = Object.assign(new Error("injected I/O failure"), { code: "EIO" });
    const original = fs[operation];
    const mocked = t.mock.method(fs, operation, (...args) => {
      if (operation === "writeFileSync") original(args[0], "partial write");
      throw failure;
    });
    try {
      assert.throws(() => writeSeen("efi", { ...seen, rows: { updated: true } }, { home }), (err) => err === failure);
    } finally {
      mocked.mock.restore();
    }
    assert.deepEqual(fs.readFileSync(destination), before);
    assert.deepEqual(fs.readdirSync(dir), [path.basename(destination)]);
    const updated = { ...seen, rows: { updated: true } };
    writeSeen("efi", updated, { home });
    assert.deepEqual(readSeen("efi", { home }), updated);
  });
}

test("atomic write refuses a parent replaced while the temporary file is written", (t) => {
  const home = fixture(t);
  writeDismissed("efi", ["original"], { home });
  const destination = dismissedPath("efi", { home });
  const dir = path.dirname(destination);
  const moved = dir + "-moved";
  const original = fs.writeFileSync;
  const mocked = t.mock.method(fs, "writeFileSync", (...args) => {
    original(...args);
    fs.renameSync(dir, moved);
    fs.mkdirSync(dir);
    fs.copyFileSync(path.join(moved, path.basename(destination)), destination);
  });
  try {
    assert.throws(() => writeDismissed("efi", ["new"], { home }), /parent.*changed/i);
  } finally {
    mocked.mock.restore();
  }
  assert.deepEqual(readDismissed("efi", { home }), ["original"]);
  assert.deepEqual(fs.readdirSync(dir), [path.basename(destination)]);
});

test("read refuses a parent replaced while the state file is opened", (t) => {
  const home = fixture(t);
  const destination = writeSeen("efi", seen, { home });
  const dir = path.dirname(destination);
  const moved = dir + "-moved";
  const original = fs.openSync;
  const mocked = t.mock.method(fs, "openSync", (...args) => {
    const fd = original(...args);
    fs.renameSync(dir, moved);
    fs.mkdirSync(dir);
    fs.copyFileSync(path.join(moved, path.basename(destination)), destination);
    return fd;
  });
  try {
    assert.equal(readSeen("efi", { home }), null);
  } finally {
    mocked.mock.restore();
  }
  assert.deepEqual(readSeen("efi", { home }), seen);
});
