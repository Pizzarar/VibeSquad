// Unit 4 (sb-author-branch): owner-only JSON authoring mutations on the linked review worktree + storybook/review-* branch.
// Fake repos only; never touches any real game repo or live state.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  assertNoForbiddenKeys,
  assertSafeDataFile,
  authorFor,
  validateAuthorPayload,
  writeJsonAtomic,
} from "../server/storybook/author.mjs";
import { marksFor, writeStagedTx, STAGED_TX_FILE } from "../server/storybook/marks.mjs";
import { handleStorybookAuthorRoute } from "../server/storybook/api.mjs";
import { createVibesquadMiddleware } from "../server/vibesquad-api.mjs";
import { localTokenHeaders } from "../server/local-token.mjs";
import { getLocalToken } from "../server/auth.mjs";
import { makeFakeRepo, git, FILES } from "./storybook-fake-repo.mjs";

const hasPython = spawnSync("python3", ["--version"]).status === 0;
const NOW = () => new Date("2026-12-26T12:00:00Z");
const BRANCH = "storybook/review-2026-12-26";
const wtPathFor = (wtRoot) => (_repo, branch) => path.join(wtRoot, branch.replace(/[^a-z0-9._-]+/gi, "-"));

async function withGitEnv(fn) {
  const keys = ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  Object.assign(process.env, {
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@example.com",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@example.com",
  });
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test("validateAuthorPayload: strict schema, bounds, and prototype-pollution rejection", () => {
  // Valid payloads pass and normalize cleanly.
  assert.deepEqual(
    validateAuthorPayload({
      action: "quest-step-add",
      trader: "popper",
      id: "popper_3",
      title: "  Extra Supplies  ",
      story: "Bring them quick.",
      task: { type: "deliver", item_id: "scrap_metal", qty: 5 },
      rep: 0.1,
    }),
    {
      action: "quest-step-add",
      trader: "popper",
      id: "popper_3",
      title: "Extra Supplies",
      story: "Bring them quick.",
      task: { type: "deliver", item_id: "scrap_metal", qty: 5 },
      rep: 0.1,
    },
  );
  assert.deepEqual(
    validateAuthorPayload({ action: "quest-step-reorder", trader: "popper", id: "popper_2", direction: "up" }),
    { action: "quest-step-reorder", trader: "popper", id: "popper_2", direction: "up" },
  );
  assert.deepEqual(
    validateAuthorPayload({ action: "character-add", kind: "squad", id: "scout", displayName: "Scout" }),
    { action: "character-add", kind: "squad", id: "scout", displayName: "Scout", description: "" },
  );
  assert.deepEqual(
    validateAuthorPayload({ action: "line-add", speaker: "popper", key: "hello", text: "Need ammo?" }),
    { action: "line-add", speaker: "popper", key: "hello", text: "Need ammo?" },
  );
  assert.deepEqual(
    validateAuthorPayload({ action: "line-remove", speaker: "popper", key: "wary" }),
    { action: "line-remove", target: "relation", speaker: "popper", key: "wary" },
  );
  assert.deepEqual(
    validateAuthorPayload({ action: "line-remove", target: "quest-story", trader: "popper", id: "popper_1" }),
    { action: "line-remove", target: "quest-story", trader: "popper", id: "popper_1" },
  );
  const sha = "a".repeat(40);
  assert.deepEqual(validateAuthorPayload({ action: "undo", commit: sha }), { action: "undo", commit: sha });

  // Invalid payloads throw MarkError(400).
  const bad = [
    null,
    [],
    "nope",
    {},
    { action: "delete-everything" },
    { action: "quest-step-add", trader: "../etc", id: "s1", title: "x" },
    { action: "quest-step-add", trader: "popper", id: "BAD ID", title: "x" },
    { action: "quest-step-add", trader: "popper", id: "s1", title: "   " },
    { action: "quest-step-add", trader: "popper", id: "s1", title: "a".repeat(201) },
    { action: "quest-step-add", trader: "popper", id: "s1", title: "ok", extra: 1 },
    { action: "quest-step-add", trader: "popper", id: "s1", title: "ok", task: { type: "hack" } },
    { action: "quest-step-add", trader: "popper", id: "s1", title: "ok", task: { type: "deliver", qty: 0 } },
    { action: "quest-step-add", trader: "popper", id: "s1", title: "ok", task: { type: "deliver", qty: 1.5 } },
    { action: "quest-step-add", trader: "popper", id: "s1", title: "ok", task: { type: "deliver", item_id: "../bad" } },
    { action: "quest-step-add", trader: "popper", id: "s1", title: "ok", rep: -1 },
    { action: "quest-step-add", trader: "popper", id: "s1", title: "ok", rep: 999 },
    { action: "quest-step-add", trader: "popper", id: "s1", title: "ok", index: -1 },
    { action: "quest-step-reorder", trader: "popper", id: "popper_1", direction: "sideways" },
    { action: "character-add", kind: "boss", id: "b1", displayName: "Boss" },
    { action: "character-add", kind: "trader", id: "t1", displayName: "" },
    { action: "character-add", kind: "trader", id: "t1", displayName: "x", description: "d".repeat(1001) },
    { action: "line-add", speaker: "popper", key: "k", text: "" },
    { action: "line-add", speaker: "popper", key: "k", text: "x".repeat(4001) },
    { action: "line-remove", target: "other", speaker: "popper", key: "wary" },
    { action: "line-remove", target: "relation", trader: "popper", id: "popper_1" },
    { action: "line-remove", target: "quest-story", speaker: "popper", key: "wary" },
    { action: "undo" },
    { action: "undo", commit: "not-a-sha" },
    { action: "undo", commit: "a".repeat(39) },
    { action: "undo", commit: "A".repeat(40) },
    { action: "undo", commit: "a".repeat(40), extra: true },
  ];
  for (const b of bad) {
    assert.throws(() => validateAuthorPayload(b), (e) => e.status === 400, `expected 400 for ${JSON.stringify(b)}`);
  }

  // Prototype pollution keys (own __proto__, constructor, prototype).
  const protoObj = JSON.parse('{"action":"line-add","speaker":"popper","key":"k","text":"ok","__proto__":{"polluted":true}}');
  assert.throws(() => validateAuthorPayload(protoObj), (e) => e.status === 400 && /forbidden key/.test(e.message));
  assert.throws(() => assertNoForbiddenKeys({ constructor: { prototype: {} } }), (e) => e.status === 400);
  assert.throws(() => assertNoForbiddenKeys({ a: [{ prototype: 1 }] }), (e) => e.status === 400);
});

test("round-trip: add/reorder/remove quest steps, add characters, add/remove lines on review branch; main checkout untouched", async () => withGitEnv(async () => {
  const fake = makeFakeRepo();
  const wtRoot = path.join(fake.root, "wt");
  const mainHeadBefore = git(fake.clone, "rev-parse", "HEAD");
  const mainQuestBefore = fs.readFileSync(path.join(fake.clone, "data/questlines.json"), "utf8");
  const mainRelBefore = fs.readFileSync(path.join(fake.clone, "data/trader_relations.json"), "utf8");
  const mainTradersBefore = fs.readFileSync(path.join(fake.clone, "data/traders.json"), "utf8");
  const mainSquadBefore = fs.readFileSync(path.join(fake.clone, "data/squad.json"), "utf8");
  try {
    const api = authorFor(fake.clone, { now: NOW, managedPath: wtPathFor(wtRoot), allowedGitRoots: [fake.root] });
    const wt = path.join(wtRoot, "storybook-review-2026-12-26");
    const readWt = (rel) => JSON.parse(fs.readFileSync(path.join(wt, rel), "utf8"));

    // 1. Add quest step
    const rAddStep = await api.mutate({
      action: "quest-step-add",
      trader: "popper",
      id: "popper_3",
      title: "Fresh Lead",
      story: "Check the depot.",
      task: { type: "extract", location: "harbor_district", qty: 1 },
      rep: 0.1,
    });
    assert.equal(rAddStep.branch, BRANCH);
    assert.equal(rAddStep.file, "data/questlines.json");
    assert.match(rAddStep.committed, /^[0-9a-f]{40}$/);
    assert.deepEqual(readWt("data/questlines.json").questlines.popper.steps.map((s) => s.id), ["popper_1", "popper_2", "popper_3"]);

    // Duplicate step id -> 409
    await assert.rejects(
      api.mutate({ action: "quest-step-add", trader: "doc", id: "popper_3", title: "Dup" }),
      (e) => e.status === 409,
    );

    // 2. Reorder quest steps up/down + bounds 400
    await api.mutate({ action: "quest-step-reorder", trader: "popper", id: "popper_3", direction: "up" });
    assert.deepEqual(readWt("data/questlines.json").questlines.popper.steps.map((s) => s.id), ["popper_1", "popper_3", "popper_2"]);
    await api.mutate({ action: "quest-step-reorder", trader: "popper", id: "popper_3", direction: "down" });
    assert.deepEqual(readWt("data/questlines.json").questlines.popper.steps.map((s) => s.id), ["popper_1", "popper_2", "popper_3"]);
    await assert.rejects(
      api.mutate({ action: "quest-step-reorder", trader: "popper", id: "popper_1", direction: "up" }),
      (e) => e.status === 400,
    );
    await assert.rejects(
      api.mutate({ action: "quest-step-reorder", trader: "popper", id: "popper_3", direction: "down" }),
      (e) => e.status === 400,
    );

    // 3. Remove quest step story line, then remove quest step
    await api.mutate({ action: "line-remove", target: "quest-story", trader: "popper", id: "popper_3" });
    assert.equal(readWt("data/questlines.json").questlines.popper.steps[2].story, "");
    await assert.rejects(
      api.mutate({ action: "line-remove", target: "quest-story", trader: "popper", id: "popper_3" }),
      (e) => e.status === 400,
    );
    await api.mutate({ action: "quest-step-remove", trader: "popper", id: "popper_3" });
    assert.deepEqual(readWt("data/questlines.json").questlines.popper.steps.map((s) => s.id), ["popper_1", "popper_2"]);
    await assert.rejects(
      api.mutate({ action: "quest-step-remove", trader: "popper", id: "popper_3" }),
      (e) => e.status === 404,
    );

    // 4. Add trader & squad member
    await api.mutate({ action: "character-add", kind: "trader", id: "scout", displayName: "Scout", description: "Watches the gate." });
    assert.equal(readWt("data/traders.json").traders.scout.display_name, "Scout");
    await assert.rejects(
      api.mutate({ action: "character-add", kind: "trader", id: "scout", displayName: "Dup" }),
      (e) => e.status === 409,
    );
    await api.mutate({ action: "character-add", kind: "squad", id: "rook", displayName: "Rook", description: "Quiet rifle." });
    assert.ok(readWt("data/squad.json").members.some((m) => m.id === "rook" && m.callsign === "Rook"));
    await assert.rejects(
      api.mutate({ action: "character-add", kind: "squad", id: "rook", displayName: "Dup" }),
      (e) => e.status === 409,
    );

    // First quest step for newly added trader auto-initializes questlines[scout].
    await api.mutate({ action: "quest-step-add", trader: "scout", id: "scout_1", title: "First Look", story: "Watch the road." });
    assert.equal(readWt("data/questlines.json").questlines.scout.steps[0].id, "scout_1");

    // 5. Add & remove dialogue line in trader_relations.json (including newly added trader)
    await api.mutate({ action: "line-add", speaker: "scout", key: "greet", text: "Gate is clear." });
    assert.equal(readWt("data/trader_relations.json").traders.scout.lines.greet, "Gate is clear.");
    await assert.rejects(
      api.mutate({ action: "line-add", speaker: "scout", key: "greet", text: "Dup" }),
      (e) => e.status === 409,
    );
    await api.mutate({ action: "line-remove", speaker: "scout", key: "greet" });
    assert.equal(Object.hasOwn(readWt("data/trader_relations.json").traders.scout.lines, "greet"), false);
    await assert.rejects(
      api.mutate({ action: "line-remove", speaker: "scout", key: "greet" }),
      (e) => e.status === 404,
    );

    // Review worktree is clean (everything committed on storybook/review-*).
    assert.equal(git(wt, "status", "--porcelain"), "");
    assert.equal(git(wt, "branch", "--show-current"), BRANCH);

    // Main checkout is COMPLETELY untouched.
    assert.equal(git(fake.clone, "rev-parse", "HEAD"), mainHeadBefore);
    assert.equal(git(fake.clone, "status", "--porcelain"), "");
    assert.equal(fs.readFileSync(path.join(fake.clone, "data/questlines.json"), "utf8"), mainQuestBefore);
    assert.equal(fs.readFileSync(path.join(fake.clone, "data/trader_relations.json"), "utf8"), mainRelBefore);
    assert.equal(fs.readFileSync(path.join(fake.clone, "data/traders.json"), "utf8"), mainTradersBefore);
    assert.equal(fs.readFileSync(path.join(fake.clone, "data/squad.json"), "utf8"), mainSquadBefore);
  } finally {
    fake.cleanup();
  }
}));

test("review_pack.py --write syncs on commit and rolls back cleanly on failure", { skip: !hasPython && "python3 missing" }, async () => withGitEnv(async () => {
  const toolScript = `import os, sys, json
if "--check" in sys.argv:
  sys.exit(0)
if "--write" in sys.argv:
  if os.path.exists(os.path.join("..", "..", "fail-write")):
    sys.stderr.write("synthetic write failure\\n")
    sys.exit(2)
  with open("data/questlines.json", "r", encoding="utf-8") as f:
    ql = json.load(f)
  count = sum(len(v.get("steps", [])) for v in ql.get("questlines", {}).values())
  with open("docs/review/TEXT_REVIEW.md", "w", encoding="utf-8") as f:
    f.write(f"steps={count}\\n")
  sys.exit(0)
sys.exit(0)
`;
  const fake = makeFakeRepo({ ...FILES, "tools/review_pack.py": toolScript, "docs/review/TEXT_REVIEW.md": "steps=3\n" });
  const wtRoot = path.join(fake.root, "wt");
  const failFlag = path.join(fake.root, "fail-write");
  try {
    const api = authorFor(fake.clone, { now: NOW, managedPath: wtPathFor(wtRoot), allowedGitRoots: [fake.root] });
    const wt = path.join(wtRoot, "storybook-review-2026-12-26");
    const ok = await api.mutate({ action: "quest-step-add", trader: "popper", id: "popper_3", title: "Synced", story: "Sync check." });
    assert.equal(ok.reviewPack, "ok");
    assert.deepEqual(ok.files, ["data/questlines.json", "docs/review/TEXT_REVIEW.md"]);
    assert.equal(fs.readFileSync(path.join(wt, "docs/review/TEXT_REVIEW.md"), "utf8"), "steps=4\n");

    const headBeforeFail = git(wt, "rev-parse", "HEAD");
    const questBeforeFail = fs.readFileSync(path.join(wt, "data/questlines.json"), "utf8");
    fs.writeFileSync(failFlag, "1");
    try {
      await assert.rejects(
        api.mutate({ action: "quest-step-add", trader: "popper", id: "popper_4", title: "Should Rollback", story: "No." }),
        (e) => e.status === 409 && /review_pack --write failed/.test(e.message),
      );
    } finally {
      fs.rmSync(failFlag, { force: true });
    }
    assert.equal(git(wt, "rev-parse", "HEAD"), headBeforeFail, "no commit after failed --write");
    assert.equal(git(wt, "status", "--porcelain"), "", "worktree rolled back cleanly");
    assert.equal(fs.readFileSync(path.join(wt, "data/questlines.json"), "utf8"), questBeforeFail, "data file restored byte-for-byte");
  } finally {
    fs.rmSync(failFlag, { force: true });
    fake.cleanup();
  }
}));

test("security: symlink and traversal paths are refused with 403", async () => withGitEnv(async () => {
  const fake = makeFakeRepo();
  const outside = fs.mkdtempSync(path.join(path.dirname(fake.root), "sb-author-out-"));
  const wtRoot = path.join(fake.root, "wt");
  try {
    const outsideJson = path.join(outside, "target.json");
    fs.writeFileSync(outsideJson, JSON.stringify({ meta: {}, questlines: { popper: { steps: [] } } }));

    // Create a clean session first.
    const api = authorFor(fake.clone, { now: NOW, managedPath: wtPathFor(wtRoot), allowedGitRoots: [fake.root] });
    await api.mutate({ action: "line-add", speaker: "popper", key: "init", text: "Hi." });
    const wt = path.join(wtRoot, "storybook-review-2026-12-26");

    // Direct assertSafeDataFile checks.
    assert.throws(() => assertSafeDataFile(wt, "../outside.json"), (e) => e.status === 403);
    assert.throws(() => assertSafeDataFile(wt, "/etc/passwd"), (e) => e.status === 403);
    assert.throws(() => assertSafeDataFile(wt, "data/../data/questlines.json"), (e) => e.status === 403);
    assert.throws(() => assertSafeDataFile(wt, "data\\questlines.json"), (e) => e.status === 403);
    assert.throws(() => assertSafeDataFile(wt, "data/items.json"), (e) => e.status === 403);

    // Replace data/questlines.json with a symlink to outsideJson.
    const qlPath = path.join(wt, "data/questlines.json");
    const qlBackup = fs.readFileSync(qlPath);
    fs.rmSync(qlPath);
    fs.symlinkSync(outsideJson, qlPath);
    try {
      assert.throws(() => assertSafeDataFile(wt, "data/questlines.json"), (e) => e.status === 403);
      await assert.rejects(
        api.mutate({ action: "quest-step-add", trader: "popper", id: "evil_1", title: "Escape" }),
        (e) => e.status === 403 && /symlink/i.test(e.message),
      );
      assert.equal(JSON.parse(fs.readFileSync(outsideJson, "utf8")).questlines.popper.steps.length, 0, "outside file untouched");
    } finally {
      fs.rmSync(qlPath, { force: true });
      fs.writeFileSync(qlPath, qlBackup);
    }

    // Symlinked data/ directory itself.
    const dataDir = path.join(wt, "data");
    const dataMoved = path.join(wt, "data.orig");
    fs.renameSync(dataDir, dataMoved);
    fs.symlinkSync(outside, dataDir);
    try {
      assert.throws(() => assertSafeDataFile(wt, "data/questlines.json"), (e) => e.status === 403);
      await assert.rejects(
        api.mutate({ action: "character-add", kind: "trader", id: "evil", displayName: "Evil" }),
        (e) => e.status === 403,
      );
    } finally {
      fs.rmSync(dataDir, { force: true });
      fs.renameSync(dataMoved, dataDir);
    }
  } finally {
    fs.rmSync(outside, { recursive: true, force: true });
    fake.cleanup();
  }
}));

test("HTTP POST /api/storybook/:project/author: owner-only 403, 405, 404, prototype-pollution 400, and clean owner 200", async () => withGitEnv(async () => {
  const fake = makeFakeRepo();
  const savedHome = process.env.VIBESQUAD_HOME;
  const savedIgnore = process.env.VIBESQUAD_IGNORE_HOME_TEAMS;
  const home = path.join(fake.root, "vs-home");
  const root = path.join(fake.root, "vs-root");
  const wtRoot = path.join(fake.root, "wt");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, "teams.json"), JSON.stringify({ teams: [{ id: "efi", name: "Game", paths: [fake.clone], lanes: [] }] }));
  process.env.VIBESQUAD_HOME = home;
  process.env.VIBESQUAD_IGNORE_HOME_TEAMS = "1";
  getLocalToken();

  const teams = [{ id: "efi", paths: ["fake-proj"] }];
  const resolvePath = (p) => (p === "fake-proj" ? fake.clone : null);
  const mw = createVibesquadMiddleware(root, {
    storybook: {
      teams,
      resolvePath,
      allowedGitRoots: [fake.root],
      authorFor: (repo, opts) => authorFor(repo, { ...opts, now: NOW, managedPath: wtPathFor(wtRoot) }),
    },
  });
  const srv = http.createServer((req, res) => mw(req, res, () => { res.statusCode = 404; res.end("no"); }));
  const port = await new Promise((r) => srv.listen(0, "127.0.0.1", () => r(srv.address().port)));
  const call = (method, url, rawBody, headers = {}) => new Promise((resolve, reject) => {
    const bodyStr = rawBody === undefined ? "" : typeof rawBody === "string" ? rawBody : JSON.stringify(rawBody);
    const rq = http.request({
      host: "127.0.0.1",
      port,
      method,
      path: url,
      headers: {
        ...(bodyStr ? { "content-type": "application/json", "content-length": Buffer.byteLength(bodyStr) } : {}),
        ...headers,
      },
    }, (res) => {
      let b = "";
      res.on("data", (c) => { b += c; });
      res.on("end", () => resolve({ status: res.statusCode, body: b, json: (() => { try { return JSON.parse(b); } catch { return null; } })() }));
    });
    rq.on("error", reject);
    if (bodyStr) rq.write(bodyStr);
    rq.end();
  });

  try {
    // Non-owner (no local owner token) -> 403
    assert.equal((await call("POST", "/api/storybook/efi/author", { action: "line-add", speaker: "popper", key: "a", text: "Hi" })).status, 403);
    // Untrusted host -> 401/403
    assert.ok([401, 403].includes((await call("POST", "/api/storybook/efi/author", { action: "line-add", speaker: "popper", key: "a", text: "Hi" }, { host: "evil.example" })).status));
    // Direct route invocation with non-owner agent caller -> 403
    let directStatus = 0;
    const directRes = { statusCode: 0, setHeader() {}, end() { directStatus = this.statusCode; } };
    const handled = handleStorybookAuthorRoute(
      { method: "POST", url: "/api/storybook/efi/author", on() {} },
      directRes,
      { teams, resolvePath, caller: { kind: "agent", id: "worker-1", role: "worker" } },
    );
    assert.equal(handled, true);
    assert.equal(directStatus, 403);

    // Wrong method -> 405
    assert.equal((await call("GET", "/api/storybook/efi/author", undefined, localTokenHeaders())).status, 405);
    // Unknown project -> 404
    assert.equal((await call("POST", "/api/storybook/nope/author", { action: "line-add", speaker: "popper", key: "a", text: "Hi" }, localTokenHeaders())).status, 404);
    // Raw JSON prototype pollution -> 400
    assert.equal((await call("POST", "/api/storybook/efi/author", '{"action":"line-add","__proto__":{"x":1},"speaker":"popper","key":"a","text":"Hi"}', localTokenHeaders())).status, 400);
    // Invalid payload -> 400
    assert.equal((await call("POST", "/api/storybook/efi/author", { action: "line-add", speaker: "popper", key: "BAD!", text: "Hi" }, localTokenHeaders())).status, 400);

    // Valid owner request -> 200 and no host path leaked
    const ok = await call("POST", "/api/storybook/efi/author", { action: "line-add", speaker: "popper", key: "http_hi", text: "Still breathing?" }, localTokenHeaders());
    assert.equal(ok.status, 200, ok.body);
    assert.equal(ok.json.branch, BRANCH);
    assert.equal(ok.json.file, "data/trader_relations.json");
    assert.ok(!ok.body.includes(fake.root), "no host path in response");
    assert.equal(git(fake.clone, "status", "--porcelain"), "", "main checkout untouched");
  } finally {
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(() => r()));
    if (savedHome === undefined) delete process.env.VIBESQUAD_HOME;
    else process.env.VIBESQUAD_HOME = savedHome;
    if (savedIgnore === undefined) delete process.env.VIBESQUAD_IGNORE_HOME_TEAMS;
    else process.env.VIBESQUAD_IGNORE_HOME_TEAMS = savedIgnore;
    fake.cleanup();
  }
}));

test("S1: pending mark + remove line commits mark first and reports lost mark", { skip: !hasPython && "python3 missing" }, async () => withGitEnv(async () => {
  const toolScript = `import sys, json, csv
def load_rows():
  with open("docs/review/text_review.csv", "r", encoding="utf-8-sig", newline="") as f:
    return list(csv.reader(f))
def save_rows(rows):
  with open("docs/review/text_review.csv", "w", encoding="utf-8-sig", newline="") as f:
    w = csv.writer(f, lineterminator="\\n")
    w.writerows(rows)
if "--check" in sys.argv:
  sys.exit(0)
if "--write" in sys.argv:
  with open("data/questlines.json", "r", encoding="utf-8") as f:
    ql = json.load(f)
  live = {s["id"] for v in ql.get("questlines", {}).values() for s in v.get("steps", [])}
  rows = load_rows()
  hdr = rows[0]
  id_i = hdr.index("id")
  kept = [hdr] + [r for r in rows[1:] if not r[id_i] or r[id_i] in live]
  save_rows(kept)
  with open("docs/review/TEXT_REVIEW.md", "w", encoding="utf-8") as f:
    f.write(f"live={len(live)}\\n")
  sys.exit(0)
sys.exit(0)
`;
  const fake = makeFakeRepo({ ...FILES, "tools/review_pack.py": toolScript, "docs/review/TEXT_REVIEW.md": "live=3\n" });
  const wtRoot = path.join(fake.root, "wt");
  try {
    const opts = { now: NOW, managedPath: wtPathFor(wtRoot), allowedGitRoots: [fake.root], autoCommitMs: 0 };
    const marks = marksFor(fake.clone, opts);
    const author = authorFor(fake.clone, opts);
    const wt = path.join(wtRoot, "storybook-review-2026-12-26");

    // Leave a pending owner mark on popper_2's story line.
    const setRes = await marks.set([{
      target: {
        file: "data/questlines.json",
        data_path: JSON.stringify(["questlines", "popper", "steps", 1, "story"]),
        where_seen: "",
        line: "12",
        seen: "Bring thirty casings,\nand \"he'll\" know you.",
      },
      action: "redo",
      note: "tighten this line",
    }]);
    assert.equal(setRes.pending, 1);

    // Remove popper_2 via author API: pending mark must be committed first in its own commit, AND lostMarks must report it.
    const res = await author.mutate({ action: "quest-step-remove", trader: "popper", id: "popper_2" });
    assert.ok(res.marksCommitted?.committed, "pending mark committed first");
    assert.match(res.marksCommitted.subject, /^storybook review /);
    assert.equal(res.lostCount, 1, "reports the dropped mark");
    assert.equal(res.lostMarks[0].status, "NEEDS-REWRITE");
    assert.equal(res.lostMarks[0].note, "tighten this line");
    assert.notEqual(res.marksCommitted.committed, res.committed, "separate commits for mark vs author");

    const authorBody = git(wt, "show", "-s", "--format=%b", res.committed);
    assert.match(authorBody, /WARNING: 1 mark\(s\) did not survive/);
    assert.equal(git(wt, "status", "--porcelain"), "", "worktree clean after both commits");

    // The marks commit itself still preserves the owner's mark in history.
    const markCsv = git(wt, "show", `${res.marksCommitted.committed}:docs/review/text_review.csv`);
    assert.match(markCsv, /tighten this line/);
  } finally {
    fake.cleanup();
  }
}));

test("S2: writeJsonAtomic writes via temp+rename and cleans up temp file on error", () => {
  const fake = makeFakeRepo();
  try {
    const dir = path.join(fake.root, "atomic");
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, "sample.json");
    writeJsonAtomic(target, { ok: true, count: 1 });
    assert.deepEqual(JSON.parse(fs.readFileSync(target, "utf8")), { ok: true, count: 1 });
    assert.deepEqual(fs.readdirSync(dir), ["sample.json"], "no leftover temp file after success");

    // Failing rename (target is an existing directory) must throw and remove its temp file.
    const badTarget = path.join(dir, "is-a-dir");
    fs.mkdirSync(badTarget);
    assert.throws(() => writeJsonAtomic(badTarget, { fail: true }));
    assert.deepEqual(fs.readdirSync(dir).sort(), ["is-a-dir", "sample.json"], "temp file cleaned up on error");
  } finally {
    fake.cleanup();
  }
});

test("S3: dirty target data file is refused with 409 and untouched", async () => withGitEnv(async () => {
  const fake = makeFakeRepo();
  const wtRoot = path.join(fake.root, "wt");
  try {
    const api = authorFor(fake.clone, { now: NOW, managedPath: wtPathFor(wtRoot), allowedGitRoots: [fake.root] });
    await api.mutate({ action: "line-add", speaker: "popper", key: "seed", text: "Seed." });
    const wt = path.join(wtRoot, "storybook-review-2026-12-26");
    const headBefore = git(wt, "rev-parse", "HEAD");
    const qlPath = path.join(wt, "data/questlines.json");
    const dirtyContent = fs.readFileSync(qlPath, "utf8") + "\n";
    fs.writeFileSync(qlPath, dirtyContent, "utf8");

    await assert.rejects(
      api.mutate({ action: "quest-step-add", trader: "popper", id: "popper_3", title: "Blocked" }),
      (e) => e.status === 409 && /Something else changed this file\. Press Refresh, then try again\./i.test(e.message),
    );
    assert.equal(git(wt, "rev-parse", "HEAD"), headBefore, "no commit created");
    assert.equal(fs.readFileSync(qlPath, "utf8"), dirtyContent, "existing dirty edit preserved");
  } finally {
    fake.cleanup();
  }
}));

test("S4: worktree switched off expected storybook/review-* branch is refused with 409", async () => withGitEnv(async () => {
  const fake = makeFakeRepo();
  const wtRoot = path.join(fake.root, "wt");
  try {
    const api = authorFor(fake.clone, { now: NOW, managedPath: wtPathFor(wtRoot), allowedGitRoots: [fake.root] });
    await api.mutate({ action: "line-add", speaker: "popper", key: "seed", text: "Seed." });
    const wt = path.join(wtRoot, "storybook-review-2026-12-26");

    // Detach HEAD on the review worktree.
    const head = git(wt, "rev-parse", "HEAD");
    git(wt, "checkout", "-q", "--detach", head);
    await assert.rejects(
      api.mutate({ action: "line-add", speaker: "popper", key: "nope", text: "Nope." }),
      (e) => e.status === 409 && /switched away|detached|is not on storybook\/review-/i.test(e.message),
    );
    assert.equal(git(wt, "rev-parse", "HEAD"), head, "nothing committed while detached");
  } finally {
    fake.cleanup();
  }
}));

test("S4b: worktree branch renamed to an ordinary branch is refused with 409 without creating -r02 sibling", async () => withGitEnv(async () => {
  const fake = makeFakeRepo();
  const wtRoot = path.join(fake.root, "wt");
  try {
    const api = authorFor(fake.clone, { now: NOW, managedPath: wtPathFor(wtRoot), allowedGitRoots: [fake.root] });
    await api.mutate({ action: "line-add", speaker: "popper", key: "seed", text: "Seed." });
    const wt = path.join(wtRoot, "storybook-review-2026-12-26");
    const head = git(wt, "rev-parse", "HEAD");

    // Rename the checked-out review branch to an ordinary branch name.
    git(wt, "branch", "-m", "ordinary-branch");
    await assert.rejects(
      api.mutate({ action: "line-add", speaker: "popper", key: "nope", text: "Nope." }),
      (e) => e.status === 409 && /review worktree folder already exists but is not on storybook\/review-2026-12-26/i.test(e.message),
    );
    assert.equal(git(wt, "rev-parse", "HEAD"), head, "nothing committed after renaming review branch");
    assert.equal(git(wt, "branch", "--show-current"), "ordinary-branch", "ordinary branch left intact");
    assert.deepEqual(fs.readdirSync(wtRoot), ["storybook-review-2026-12-26"], "no -r02 sibling folder created");
    assert.equal(git(fake.clone, "for-each-ref", "--format=%(refname:short)", "refs/heads/storybook/review-*"), "", "no review sibling branch created");
  } finally {
    fake.cleanup();
  }
}));

test("S5: undo reverts author HEAD via new commit, rejects stale/non-author commits with 409 and non-owner with 403", async () => withGitEnv(async () => {
  const fake = makeFakeRepo();
  const savedHome = process.env.VIBESQUAD_HOME;
  const savedIgnore = process.env.VIBESQUAD_IGNORE_HOME_TEAMS;
  const home = path.join(fake.root, "vs-home");
  const root = path.join(fake.root, "vs-root");
  const wtRoot = path.join(fake.root, "wt");
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, "teams.json"), JSON.stringify({ teams: [{ id: "efi", name: "Game", paths: [fake.clone], lanes: [] }] }));
  process.env.VIBESQUAD_HOME = home;
  process.env.VIBESQUAD_IGNORE_HOME_TEAMS = "1";
  getLocalToken();

  const teams = [{ id: "efi", paths: ["fake-proj"] }];
  const resolvePath = (p) => (p === "fake-proj" ? fake.clone : null);
  const api = authorFor(fake.clone, { now: NOW, managedPath: wtPathFor(wtRoot), allowedGitRoots: [fake.root] });
  const wt = path.join(wtRoot, "storybook-review-2026-12-26");

  const mw = createVibesquadMiddleware(root, {
    storybook: {
      teams,
      resolvePath,
      allowedGitRoots: [fake.root],
      authorFor: (repo, opts) => authorFor(repo, { ...opts, now: NOW, managedPath: wtPathFor(wtRoot) }),
    },
  });
  const srv = http.createServer((req, res) => mw(req, res, () => { res.statusCode = 404; res.end("no"); }));
  const port = await new Promise((r) => srv.listen(0, "127.0.0.1", () => r(srv.address().port)));
  const call = (body, headers = {}) => new Promise((resolve, reject) => {
    const s = JSON.stringify(body);
    const rq = http.request({
      host: "127.0.0.1", port, method: "POST", path: "/api/storybook/efi/author",
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(s), ...headers },
    }, (res) => {
      let b = "";
      res.on("data", (c) => { b += c; });
      res.on("end", () => resolve({ status: res.statusCode, json: (() => { try { return JSON.parse(b); } catch { return null; } })() }));
    });
    rq.on("error", reject);
    rq.write(s);
    rq.end();
  });

  try {
    // Happy path: add step, then undo via new revert commit (history never reset).
    const added = await api.mutate({ action: "quest-step-add", trader: "popper", id: "popper_3", title: "Temp", story: "Temporary." });
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(wt, "data/questlines.json"), "utf8")).questlines.popper.steps.map((s) => s.id), ["popper_1", "popper_2", "popper_3"]);

    // Non-owner HTTP undo -> 403
    assert.equal((await call({ action: "undo", commit: added.committed })).status, 403);

    // Stale commit hash -> 409
    await assert.rejects(
      api.mutate({ action: "undo", commit: "b".repeat(40) }),
      (e) => e.status === 409 && /Something else changed since/.test(e.message),
    );

    // Valid undo via HTTP owner -> 200, creates a new commit (parent is added.committed).
    const undone = await call({ action: "undo", commit: added.committed }, localTokenHeaders());
    assert.equal(undone.status, 200);
    assert.equal(undone.json.action, "undo");
    assert.equal(undone.json.reverted, added.committed);
    assert.equal(git(wt, "rev-parse", `${undone.json.committed}^`), added.committed, "revert commit preserves history");
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(wt, "data/questlines.json"), "utf8")).questlines.popper.steps.map((s) => s.id), ["popper_1", "popper_2"]);

    // Double-undo of the undo commit (non-author commit) -> 409
    await assert.rejects(
      api.mutate({ action: "undo", commit: undone.json.committed }),
      (e) => e.status === 409 && /Something else changed since/.test(e.message),
    );

    // Stale hash pointing to the earlier author commit after undo -> 409
    await assert.rejects(
      api.mutate({ action: "undo", commit: added.committed }),
      (e) => e.status === 409 && /Something else changed since/.test(e.message),
    );

    // Non-author manual commit on review branch -> 409
    fs.writeFileSync(path.join(wt, "data/trader_relations.json"), fs.readFileSync(path.join(wt, "data/trader_relations.json"), "utf8"), "utf8");
    git(wt, "commit", "--allow-empty", "-q", "-m", "manual edit");
    const manualSha = git(wt, "rev-parse", "HEAD");
    await assert.rejects(
      api.mutate({ action: "undo", commit: manualSha }),
      (e) => e.status === 409 && /Something else changed since/.test(e.message),
    );
    assert.equal(git(wt, "status", "--porcelain"), "");
  } finally {
    srv.closeAllConnections?.();
    await new Promise((r) => srv.close(() => r()));
    if (savedHome === undefined) delete process.env.VIBESQUAD_HOME;
    else process.env.VIBESQUAD_HOME = savedHome;
    if (savedIgnore === undefined) delete process.env.VIBESQUAD_IGNORE_HOME_TEAMS;
    else process.env.VIBESQUAD_IGNORE_HOME_TEAMS = savedIgnore;
    fake.cleanup();
  }
}));

test("item 4: unexpected staged file refused with 409 before edit and undo; commit body matches real added+deleted files", async () => withGitEnv(async () => {
  const toolScript = `
import json, os, sys
if "--write" in sys.argv:
  with open("data/questlines.json", "r", encoding="utf-8") as f:
    ql = json.load(f)
  has_extra = any(s["id"] == "popper_extra" for v in ql.get("questlines", {}).values() for s in v.get("steps", []))
  if has_extra:
    os.makedirs("docs/review", exist_ok=True)
    with open("docs/review/extra.md", "w", encoding="utf-8") as f:
      f.write("extra review file\\n")
    old = "docs/review/old.md"
    if os.path.exists(old):
      os.remove(old)
  sys.exit(0)
sys.exit(0)
`;
  const fake = makeFakeRepo({ ...FILES, "tools/review_pack.py": toolScript, "docs/review/old.md": "old review file\n" });
  const wtRoot = path.join(fake.root, "wt");
  try {
    const api = authorFor(fake.clone, { now: NOW, managedPath: wtPathFor(wtRoot), allowedGitRoots: [fake.root] });
    const seed = await api.mutate({ action: "line-add", speaker: "popper", key: "seed", text: "Seed." });
    const wt = path.join(wtRoot, "storybook-review-2026-12-26");

    // Stage an unrelated file in the index.
    fs.writeFileSync(path.join(wt, "notes.txt"), "unrelated staged note\n", "utf8");
    git(wt, "add", "notes.txt");
    const headBefore = git(wt, "rev-parse", "HEAD");

    // Edit refuses with 409 and preserves staged file.
    await assert.rejects(
      api.mutate({ action: "quest-step-add", trader: "popper", id: "popper_extra", title: "Extra" }),
      (e) => e.status === 409 && /Unexpected staged file/.test(e.message),
    );
    assert.equal(git(wt, "rev-parse", "HEAD"), headBefore);
    assert.equal(git(wt, "diff", "--cached", "--name-only"), "notes.txt");

    // Undo also refuses with 409 and preserves staged file.
    await assert.rejects(
      api.mutate({ action: "undo", commit: seed.committed }),
      (e) => e.status === 409 && /Unexpected staged file/.test(e.message),
    );
    assert.equal(git(wt, "rev-parse", "HEAD"), headBefore);
    assert.equal(git(wt, "diff", "--cached", "--name-only"), "notes.txt");

    // Unstage and remove notes.txt so edit proceeds; verify added + deleted review files are committed cleanly and match body.
    git(wt, "reset", "-q", "HEAD", "--", "notes.txt");
    fs.rmSync(path.join(wt, "notes.txt"));
    const added = await api.mutate({ action: "quest-step-add", trader: "popper", id: "popper_extra", title: "Extra" });
    const realAddedFiles = git(wt, "diff-tree", "--no-commit-id", "--name-only", "-r", added.committed).split("\n").filter(Boolean).sort();
    assert.deepEqual(realAddedFiles, ["data/questlines.json", "docs/review/extra.md", "docs/review/old.md"]);
    assert.deepEqual(added.files, realAddedFiles);
    const addedBody = git(wt, "show", "-s", "--format=%b", added.committed);
    assert.ok(addedBody.includes(`Changed files: ${realAddedFiles.join(", ")}`), `expected matching Changed files body, got:\n${addedBody}`);
    assert.equal(fs.existsSync(path.join(wt, "docs/review/extra.md")), true);
    assert.equal(fs.existsSync(path.join(wt, "docs/review/old.md")), false);

    // Undo must delete the added file, restore the deleted file, and match its Changed files body too.
    const undone = await api.mutate({ action: "undo", commit: added.committed });
    const realUndoFiles = git(wt, "diff-tree", "--no-commit-id", "--name-only", "-r", undone.committed).split("\n").filter(Boolean).sort();
    assert.deepEqual(realUndoFiles, ["data/questlines.json", "docs/review/extra.md", "docs/review/old.md"]);
    assert.deepEqual(undone.files, realUndoFiles);
    const undoBody = git(wt, "show", "-s", "--format=%b", undone.committed);
    assert.ok(undoBody.includes(`Changed files: ${realUndoFiles.join(", ")}`), `expected matching undo Changed files body, got:\n${undoBody}`);
    assert.equal(fs.existsSync(path.join(wt, "docs/review/extra.md")), false);
    assert.equal(fs.readFileSync(path.join(wt, "docs/review/old.md"), "utf8"), "old review file\n");
  } finally {
    fake.cleanup();
  }
}));

test("item 6: literal pathspecs prevent glob matches on checkout / rm / add / commit", async () => withGitEnv(async () => {
  const toolScript = `
import json, os, sys
if "--write" in sys.argv:
  os.makedirs("docs/review", exist_ok=True)
  with open("docs/review/note[1].txt", "w", encoding="utf-8") as f:
    f.write("literal bracket file\\n")
  with open("docs/review/a*b.md", "w", encoding="utf-8") as f:
    f.write("updated star file\\n")
  sys.exit(0)
sys.exit(0)
`;
  const fake = makeFakeRepo({
    ...FILES,
    "tools/review_pack.py": toolScript,
    "docs/review/a*b.md": "original star file\n",
    "docs/review/axb.md": "original sibling file\n",
  });
  const wtRoot = path.join(fake.root, "wt");
  try {
    const api = authorFor(fake.clone, { now: NOW, managedPath: wtPathFor(wtRoot), allowedGitRoots: [fake.root] });
    // First create session worktree with a decoy untracked note1.txt and modified axb.md.
    const opts = { now: NOW, managedPath: wtPathFor(wtRoot), allowedGitRoots: [fake.root], autoCommitMs: 0 };
    const marks = marksFor(fake.clone, opts);
    await marks.set([{
      target: {
        file: "data/questlines.json",
        data_path: JSON.stringify(["questlines", "popper", "steps", 0, "story"]),
        where_seen: "",
        line: "11",
        seen: "Bring two plugs.",
      },
      action: "ok",
    }]);
    await marks.commit();
    const wt = path.join(wtRoot, "storybook-review-2026-12-26");
    fs.writeFileSync(path.join(wt, "docs/review/note1.txt"), "decoy untracked\n", "utf8");
    fs.writeFileSync(path.join(wt, "docs/review/axb.md"), "modified sibling\n", "utf8");

    const res = await api.mutate({ action: "quest-step-add", trader: "popper", id: "popper_lit", title: "Literal" });
    const committedFiles = git(wt, "diff-tree", "--no-commit-id", "--name-only", "-r", res.committed).split("\n").filter(Boolean).sort();
    assert.deepEqual(committedFiles, ["data/questlines.json", "docs/review/a*b.md", "docs/review/note[1].txt"]);
    assert.equal(fs.readFileSync(path.join(wt, "docs/review/note1.txt"), "utf8"), "decoy untracked\n");
    assert.equal(fs.readFileSync(path.join(wt, "docs/review/axb.md"), "utf8"), "modified sibling\n");

    // Undo deletes note[1].txt and restores a*b.md without touching note1.txt or axb.md.
    const undone = await api.mutate({ action: "undo", commit: res.committed });
    const undoFiles = git(wt, "diff-tree", "--no-commit-id", "--name-only", "-r", undone.committed).split("\n").filter(Boolean).sort();
    assert.deepEqual(undoFiles, ["data/questlines.json", "docs/review/a*b.md", "docs/review/note[1].txt"]);
    assert.equal(fs.existsSync(path.join(wt, "docs/review/note[1].txt")), false);
    assert.equal(fs.readFileSync(path.join(wt, "docs/review/note1.txt"), "utf8"), "decoy untracked\n");
    assert.equal(fs.readFileSync(path.join(wt, "docs/review/a*b.md"), "utf8"), "original star file\n");
    assert.equal(fs.readFileSync(path.join(wt, "docs/review/axb.md"), "utf8"), "modified sibling\n");
  } finally {
    fake.cleanup();
  }
}));

test("item 7: failed edit after pending marks committed says marks were saved and keeps them", async () => withGitEnv(async () => {
  const toolScript = `
import json, sys
if "--write" in sys.argv:
  with open("data/questlines.json", "r", encoding="utf-8") as f:
    ql = json.load(f)
  if any(s["id"] == "popper_boom" for v in ql.get("questlines", {}).values() for s in v.get("steps", [])):
    print("simulated review_pack failure", file=sys.stderr)
    sys.exit(2)
  sys.exit(0)
sys.exit(0)
`;
  const fake = makeFakeRepo({ ...FILES, "tools/review_pack.py": toolScript });
  const wtRoot = path.join(fake.root, "wt");
  try {
    const opts = { now: NOW, managedPath: wtPathFor(wtRoot), allowedGitRoots: [fake.root], autoCommitMs: 0 };
    const marks = marksFor(fake.clone, opts);
    const author = authorFor(fake.clone, opts);
    const wt = path.join(wtRoot, "storybook-review-2026-12-26");

    await marks.set([{
      target: {
        file: "data/questlines.json",
        data_path: JSON.stringify(["questlines", "popper", "steps", 1, "story"]),
        where_seen: "",
        line: "12",
        seen: "Bring thirty casings,\nand \"he'll\" know you.",
      },
      action: "redo",
      note: "keep this mark",
    }]);

    await assert.rejects(
      author.mutate({ action: "quest-step-add", trader: "popper", id: "popper_boom", title: "Boom" }),
      (e) => e.status === 409 && /Your pending marks were saved first \([0-9a-f]{8}\)/.test(e.message),
    );
    const stateAfter = await marks.get();
    assert.equal(stateAfter.pending, 0, "pending marks were committed before failure");
    assert.match(git(wt, "show", "HEAD:docs/review/text_review.csv"), /keep this mark/);
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(wt, "data/questlines.json"), "utf8")).questlines.popper.steps.some((s) => s.id === "popper_boom"),
      false,
      "failed edit was rolled back",
    );
  } finally {
    fake.cleanup();
  }
}));

test("S1: similar-content rename (~200 lines) in docs/review commits cleanly on edit and undo and allows a second edit", { skip: !hasPython && "python3 missing" }, async () => withGitEnv(async () => {
  const sharedLines = Array.from({ length: 200 }, (_, i) => `Shared review line number ${i + 1}: harbor watch manifest entry ${i * 3}.`).join("\n") + "\n";
  const toolScript = `import json, os, sys
if "--write" in sys.argv:
  with open("data/questlines.json", "r", encoding="utf-8") as f:
    ql = json.load(f)
  has_rename = any(s["id"] == "popper_rename" for v in ql.get("questlines", {}).values() for s in v.get("steps", []))
  old_path = "docs/review/pack_old.txt"
  new_path = "docs/review/pack_new.txt"
  if has_rename:
    if os.path.exists(old_path):
      with open(old_path, "r", encoding="utf-8") as f:
        body = f.read()
      os.remove(old_path)
      with open(new_path, "w", encoding="utf-8") as f:
        f.write(body + "Renamed header marker.\\n")
  else:
    if os.path.exists(new_path):
      with open(new_path, "r", encoding="utf-8") as f:
        body = f.read()
      os.remove(new_path)
      with open(old_path, "w", encoding="utf-8") as f:
        f.write(body.replace("Renamed header marker.\\n", ""))
  sys.exit(0)
sys.exit(0)
`;
  const fake = makeFakeRepo({ ...FILES, "tools/review_pack.py": toolScript, "docs/review/pack_old.txt": sharedLines });
  const wtRoot = path.join(fake.root, "wt");
  try {
    const api = authorFor(fake.clone, { now: NOW, managedPath: wtPathFor(wtRoot), allowedGitRoots: [fake.root] });
    const wt = path.join(wtRoot, "storybook-review-2026-12-26");

    // Edit 1 triggers a ~200-line similar-content rename (delete pack_old.txt + add pack_new.txt).
    const edit1 = await api.mutate({ action: "quest-step-add", trader: "popper", id: "popper_rename", title: "Rename Test", story: "Testing rename detection." });
    assert.ok(edit1.files.includes("docs/review/pack_old.txt"), `expected deleted old file in edit1.files, got ${JSON.stringify(edit1.files)}`);
    assert.ok(edit1.files.includes("docs/review/pack_new.txt"), `expected added new file in edit1.files, got ${JSON.stringify(edit1.files)}`);
    assert.equal(git(wt, "diff", "--cached", "--name-only", "--no-renames"), "", "index must be clean after edit 1");
    assert.equal(git(wt, "status", "--porcelain"), "", "worktree must be clean after edit 1");
    const edit1Body = git(wt, "show", "-s", "--format=%b", edit1.committed);
    assert.match(edit1Body, /docs\/review\/pack_old\.txt/);
    assert.match(edit1Body, /docs\/review\/pack_new\.txt/);

    // Undo edit 1 must revert BOTH files and leave the index clean.
    const undone = await api.mutate({ action: "undo", commit: edit1.committed });
    assert.ok(undone.files.includes("docs/review/pack_old.txt"), `expected restored old file in undone.files, got ${JSON.stringify(undone.files)}`);
    assert.ok(undone.files.includes("docs/review/pack_new.txt"), `expected removed new file in undone.files, got ${JSON.stringify(undone.files)}`);
    assert.equal(git(wt, "diff", "--cached", "--name-only", "--no-renames"), "", "index must be clean after undo");
    assert.equal(git(wt, "status", "--porcelain"), "", "worktree must be clean after undo");
    assert.equal(fs.existsSync(path.join(wt, "docs/review/pack_old.txt")), true, "pack_old.txt restored");
    assert.equal(fs.existsSync(path.join(wt, "docs/review/pack_new.txt")), false, "pack_new.txt removed");

    // Second edit after rename + undo must succeed (no stuck 409).
    const edit2 = await api.mutate({ action: "quest-step-add", trader: "popper", id: "popper_after_rename", title: "After Rename", story: "Still works." });
    assert.equal(edit2.action, "quest-step-add");
    assert.equal(git(wt, "diff", "--cached", "--name-only", "--no-renames"), "", "index must be clean after edit 2");
    assert.equal(git(wt, "status", "--porcelain"), "", "worktree must be clean after edit 2");
  } finally {
    fake.cleanup();
  }
}));

test("S2: failed review_pack --write restores pre-existing untracked docs/review file byte-for-byte", { skip: !hasPython && "python3 missing" }, async () => withGitEnv(async () => {
  const toolScript = `import sys
if "--write" in sys.argv:
  with open("docs/review/extra_notes.md", "w", encoding="utf-8") as f:
    f.write("CLOBBERED BY FAILED TOOL\\n")
  sys.stderr.write("boom after clobber\\n")
  sys.exit(2)
sys.exit(0)
`;
  const okTool = `import sys\nsys.exit(0)\n`;
  const fake = makeFakeRepo({ ...FILES, "tools/review_pack.py": okTool });
  const wtRoot = path.join(fake.root, "wt");
  try {
    const api = authorFor(fake.clone, { now: NOW, managedPath: wtPathFor(wtRoot), allowedGitRoots: [fake.root] });
    const wt = path.join(wtRoot, "storybook-review-2026-12-26");
    // Seed session first with a passing no-op tool.
    await api.mutate({ action: "line-add", speaker: "popper", key: "seed_s2", text: "Seed." });

    // Install failing tool in the review worktree and commit it, then create an untracked docs/review file.
    fs.writeFileSync(path.join(wt, "tools/review_pack.py"), toolScript);
    git(wt, "add", "tools/review_pack.py");
    git(wt, "commit", "-q", "-m", "failing tool");
    const origBytes = "Owner scratch notes — DO NOT LOSE.\nLine 2: 100% intact.\n";
    const extraPath = path.join(wt, "docs/review/extra_notes.md");
    fs.writeFileSync(extraPath, origBytes);

    await assert.rejects(
      api.mutate({ action: "quest-step-add", trader: "popper", id: "popper_s2", title: "Should Rollback" }),
      (e) => e.status === 409 && /review_pack --write failed/.test(e.message),
    );
    assert.equal(fs.readFileSync(extraPath, "utf8"), origBytes, "untracked docs/review file restored byte-for-byte on rollback");
  } finally {
    fake.cleanup();
  }
}));

test("S3: commit body states truthfully when pre-existing dirty docs/review files are left out", { skip: !hasPython && "python3 missing" }, async () => withGitEnv(async () => {
  const toolScript = `import sys
if "--write" in sys.argv:
  sys.exit(0)
sys.exit(0)
`;
  const fake = makeFakeRepo({ ...FILES, "tools/review_pack.py": toolScript, "docs/review/dirty.md": "clean baseline\n" });
  const wtRoot = path.join(fake.root, "wt");
  try {
    const api = authorFor(fake.clone, { now: NOW, managedPath: wtPathFor(wtRoot), allowedGitRoots: [fake.root] });
    const wt = path.join(wtRoot, "storybook-review-2026-12-26");
    await api.mutate({ action: "line-add", speaker: "popper", key: "seed_s3", text: "Seed." });

    // Dirty an existing docs/review file that review_pack --write leaves untouched.
    fs.writeFileSync(path.join(wt, "docs/review/dirty.md"), "owner uncommitted draft\n");
    fs.writeFileSync(path.join(wt, "docs/review/untracked_note.md"), "untracked note\n");

    const res = await api.mutate({ action: "quest-step-add", trader: "popper", id: "popper_s3", title: "With Dirty Review" });
    assert.equal(res.reviewPack, "ok");
    const body = git(wt, "show", "-s", "--format=%b", res.committed);
    assert.doesNotMatch(body, /keep the review pack in sync/i, "must not claim review pack is in sync when dirty review files were skipped");
    assert.match(body, /left pre-existing dirty review file\(s\) out of this commit/i);
    assert.match(body, /docs\/review\/dirty\.md/);
    assert.match(body, /docs\/review\/untracked_note\.md/);
  } finally {
    fake.cleanup();
  }
}));

test("sb-walk-and-fix: validateAuthorPayload enforces field allowlist, integer bounds, and sha", () => {
  const sha = "b".repeat(40);
  assert.deepEqual(
    validateAuthorPayload({ action: "quest-step-update", trader: "popper", id: "popper_1", field: "task.item_id", value: "bandage", expectedSha: sha }),
    { action: "quest-step-update", trader: "popper", id: "popper_1", field: "task.item_id", value: "bandage", expectedSha: sha },
  );
  assert.deepEqual(
    validateAuthorPayload({ action: "quest-step-update", trader: "popper", id: "popper_1", field: "task.qty", value: 12, expectedSha: sha, expectedValue: 30 }),
    { action: "quest-step-update", trader: "popper", id: "popper_1", field: "task.qty", value: 12, expectedSha: sha, expectedValue: 30 },
  );
  assert.deepEqual(
    validateAuthorPayload({ action: "location-roster-fix", location: "harbor_district", field: "enemy_pool.add", value: "exo_trooper", expectedSha: sha }),
    { action: "location-roster-fix", location: "harbor_district", field: "enemy_pool.add", value: "exo_trooper", expectedSha: sha },
  );

  const bad = [
    { action: "quest-step-update", trader: "popper", id: "popper_1", field: "task.__proto__", value: "x", expectedSha: sha },
    { action: "quest-step-update", trader: "popper", id: "popper_1", field: "story", value: "hi", expectedSha: sha },
    { action: "quest-step-update", trader: "popper", id: "popper_1", field: "task.qty", value: 0, expectedSha: sha },
    { action: "quest-step-update", trader: "popper", id: "popper_1", field: "task.qty", value: -3, expectedSha: sha },
    { action: "quest-step-update", trader: "popper", id: "popper_1", field: "task.qty", value: 1.5, expectedSha: sha },
    { action: "quest-step-update", trader: "popper", id: "popper_1", field: "task.qty", value: "5", expectedSha: sha },
    { action: "quest-step-update", trader: "popper", id: "popper_1", field: "task.qty", value: 1_000_001, expectedSha: sha },
    { action: "quest-step-update", trader: "popper", id: "popper_1", field: "task.level", value: 0, expectedSha: sha },
    { action: "quest-step-update", trader: "popper", id: "popper_1", field: "task.level", value: 10_001, expectedSha: sha },
    { action: "quest-step-update", trader: "popper", id: "popper_1", field: "task.item_id", value: "BAD ID", expectedSha: sha },
    { action: "quest-step-update", trader: "popper", id: "popper_1", field: "task.item_id", value: "bandage" }, // missing expectedSha
    { action: "quest-step-update", trader: "popper", id: "popper_1", field: "task.item_id", value: "bandage", expectedSha: "short" },
    { action: "location-roster-fix", location: "harbor_district", field: "default_raid_seconds", value: "exo_trooper", expectedSha: sha },
    { action: "location-roster-fix", location: "harbor_district", field: "enemy_pool.add", value: "exo_trooper", expectedSha: "bad" },
  ];
  for (const b of bad) {
    assert.throws(() => validateAuthorPayload(b), (err) => err?.status === 400, `expected 400 for ${JSON.stringify(b)}`);
  }
});

test("sb-walk-and-fix: valid fix, real-id check, stale refusal, undo, game checkout untouched", async () => withGitEnv(async () => {
  const customFiles = {
    ...FILES,
    "data/rooms.json": JSON.stringify({ meta: {}, rooms: { workshop: { display_name: "Workshop", max_level: 3, upgrade_tiers: [] } } }, null, 2),
  };
  const fake = makeFakeRepo(customFiles);
  const wtRoot = path.join(fake.root, "wt");
  try {
    const mainHeadBefore = git(fake.clone, "rev-parse", "HEAD");
    const mainQlBefore = fs.readFileSync(path.join(fake.clone, "data/questlines.json"), "utf8");
    const mainLocBefore = fs.readFileSync(path.join(fake.clone, "data/locations.json"), "utf8");
    const api = authorFor(fake.clone, { now: NOW, managedPath: wtPathFor(wtRoot), allowedGitRoots: [fake.root] });
    const wt = path.join(wtRoot, "storybook-review-2026-12-26");

    // 1. Unknown item id rejected (400)
    await assert.rejects(
      () => api.mutate({ action: "quest-step-update", trader: "popper", id: "popper_1", field: "task.item_id", value: "does_not_exist", expectedSha: mainHeadBefore }),
      (err) => err?.status === 400 && /unknown item id/i.test(err.message),
    );

    // 2. Task-type mismatch rejected (400)
    await assert.rejects(
      () => api.mutate({ action: "quest-step-update", trader: "popper", id: "popper_1", field: "task.enemy_id", value: "scav", expectedSha: mainHeadBefore }),
      (err) => err?.status === 400 && /cannot be changed/i.test(err.message),
    );

    // 3. Level above room max_level rejected (400)
    await assert.rejects(
      () => api.mutate({ action: "quest-step-update", trader: "doc", id: "doc_1", field: "task.level", value: 9, expectedSha: mainHeadBefore }),
      (err) => err?.status === 400 && /at most 3/i.test(err.message),
    );

    // 4. Valid quest-step-update (item_id) succeeds on review branch, game untouched
    const r1 = await api.mutate({
      action: "quest-step-update",
      trader: "popper",
      id: "popper_1",
      field: "task.item_id",
      value: "bandage",
      expectedSha: mainHeadBefore,
      expectedValue: "scrap_metal",
    });
    assert.equal(r1.file, "data/questlines.json");
    assert.equal(r1.result.before, "scrap_metal");
    assert.equal(r1.result.after, "bandage");
    const qlAfter1 = JSON.parse(fs.readFileSync(path.join(wt, "data/questlines.json"), "utf8"));
    assert.equal(qlAfter1.questlines.popper.steps[0].task.item_id, "bandage");
    assert.equal(git(fake.clone, "rev-parse", "HEAD"), mainHeadBefore, "game checkout HEAD untouched");
    assert.equal(fs.readFileSync(path.join(fake.clone, "data/questlines.json"), "utf8"), mainQlBefore, "game questlines.json untouched");

    // 5. Stale expectedSha rejected (409) after file changed in r1
    await assert.rejects(
      () => api.mutate({ action: "quest-step-update", trader: "popper", id: "popper_1", field: "task.item_id", value: "cloth", expectedSha: mainHeadBefore }),
      (err) => err?.status === 409 && /changed since you opened it/i.test(err.message),
    );

    // 6. Stale expectedValue rejected (409) even with fresh expectedSha
    await assert.rejects(
      () => api.mutate({ action: "quest-step-update", trader: "popper", id: "popper_1", field: "task.item_id", value: "cloth", expectedSha: r1.committed, expectedValue: "scrap_metal" }),
      (err) => err?.status === 409 && /changed since you opened it/i.test(err.message),
    );

    // 7. Undo reverts quest-step-update cleanly
    const u1 = await api.mutate({ action: "undo", commit: r1.committed });
    assert.equal(u1.action, "undo");
    const qlUndo = JSON.parse(fs.readFileSync(path.join(wt, "data/questlines.json"), "utf8"));
    assert.equal(qlUndo.questlines.popper.steps[0].task.item_id, "scrap_metal");

    // 8. Location roster fix: unknown enemy rejected (400), valid add succeeds, undo restores data/locations.json
    const headBeforeLoc = u1.committed;
    await assert.rejects(
      () => api.mutate({ action: "location-roster-fix", location: "harbor_district", field: "enemy_pool.add", value: "ghost_enemy", expectedSha: headBeforeLoc }),
      (err) => err?.status === 400 && /unknown enemy id/i.test(err.message),
    );
    const r2 = await api.mutate({
      action: "location-roster-fix",
      location: "harbor_district",
      field: "enemy_pool.add",
      value: "exo_trooper",
      expectedSha: headBeforeLoc,
    });
    assert.equal(r2.file, "data/locations.json");
    const locAfter = JSON.parse(fs.readFileSync(path.join(wt, "data/locations.json"), "utf8"));
    assert.ok(locAfter[0].enemy_pool.some((p) => p.id === "exo_trooper"));
    assert.equal(fs.readFileSync(path.join(fake.clone, "data/locations.json"), "utf8"), mainLocBefore, "game locations.json untouched");

    // Boss fix + Undo
    const r3 = await api.mutate({
      action: "location-roster-fix",
      location: "harbor_district",
      field: "boss.enemy_id",
      value: "exo_trooper",
      expectedSha: r2.committed,
      expectedValue: "boss_dockmaster",
    });
    const locBoss = JSON.parse(fs.readFileSync(path.join(wt, "data/locations.json"), "utf8"));
    assert.equal(locBoss[0].boss.enemy_id, "exo_trooper");
    const u3 = await api.mutate({ action: "undo", commit: r3.committed });
    const locBossUndo = JSON.parse(fs.readFileSync(path.join(wt, "data/locations.json"), "utf8"));
    assert.equal(locBossUndo[0].boss.enemy_id, "boss_dockmaster");
    assert.equal(u3.reverted, r3.committed);
  } finally {
    fake.cleanup();
  }
}));

test("sb-walk-and-fix: non-owner caller refused (403) on POST /author break fixes", async () => withGitEnv(async () => {
  const fake = makeFakeRepo(FILES);
  const wtRoot = path.join(fake.root, "wt");
  try {
    const sha = git(fake.clone, "rev-parse", "HEAD");
    const res = {
      statusCode: 0,
      headers: {},
      body: "",
      setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
      end(chunk) { this.body = String(chunk ?? ""); },
    };
    const req = {
      method: "POST",
      url: "/api/storybook/efi/author",
      headers: { "content-type": "application/json" },
      async *[Symbol.asyncIterator]() {
        yield Buffer.from(JSON.stringify({ action: "quest-step-update", trader: "popper", id: "popper_1", field: "task.item_id", value: "bandage", expectedSha: sha }));
      },
    };
    const handled = handleStorybookAuthorRoute(req, res, {
      caller: { kind: "agent", id: "worker-1" },
      authorFor: (r, opts) => authorFor(r, { ...opts, now: NOW, managedPath: wtPathFor(wtRoot), allowedGitRoots: [fake.root] }),
    });
    assert.equal(handled, true);
    assert.equal(res.statusCode, 403);
    assert.deepEqual(JSON.parse(res.body), { error: "owner-only" });
    assert.equal(fs.existsSync(wtRoot), false, "non-owner must never create a review worktree");
  } finally {
    fake.cleanup();
  }
}));

test("sb-author-lows: author recovers from crashed tx between add and commit without disturbing unrelated staged files, and preserves deletes & modes", async () => withGitEnv(async () => {
  const fake = makeFakeRepo({
    ...FILES,
    "docs/review/stale.txt": "stale\n",
    "docs/review/tool.sh": "#!/bin/sh\necho v1\n",
  });
  const wtRoot = path.join(fake.root, "wt");
  try {
    const api = authorFor(fake.clone, { now: NOW, managedPath: wtPathFor(wtRoot), allowedGitRoots: [fake.root] });
    const seed = await api.mutate({ action: "quest-step-add", trader: "popper", id: "popper_seed", title: "Seed" });
    const wt = path.join(wtRoot, "storybook-review-2026-12-26");
    const wtGitDir = fs.realpathSync.native(git(wt, "rev-parse", "--absolute-git-dir"));
    const headBefore = seed.committed;

    // Simulate a crash between `git add` and `git commit` for data/questlines.json + a pre-deleted file + a chmodded file.
    const qlOrig = fs.readFileSync(path.join(wt, "data/questlines.json"), "utf8");
    fs.writeFileSync(path.join(wt, "data/questlines.json"), qlOrig + "\n", "utf8");
    fs.writeFileSync(path.join(wt, "docs/review/stale.txt"), "resurrected\n");
    fs.writeFileSync(path.join(wt, "docs/review/tool.sh"), "clobbered\n");
    fs.chmodSync(path.join(wt, "docs/review/tool.sh"), 0o644);
    git(wt, "add", "data/questlines.json", "docs/review/stale.txt", "docs/review/tool.sh");
    writeStagedTx(wtGitDir, {
      version: 1,
      kind: "author",
      headBefore,
      files: ["data/questlines.json", "docs/review/stale.txt", "docs/review/tool.sh"],
      createdFiles: [],
      cleanAtHead: ["data/questlines.json"],
      preDeleted: ["docs/review/stale.txt"],
      savedFiles: {
        "docs/review/tool.sh": { b64: Buffer.from("#!/bin/sh\necho custom\n").toString("base64"), mode: 0o755 },
      },
    });

    // Next author mutation recovers the crashed tx automatically, preserves delete + mode, and commits cleanly.
    const next = await api.mutate({ action: "quest-step-add", trader: "popper", id: "popper_after_crash", title: "After crash" });
    assert.ok(next.committed);
    assert.equal(fs.existsSync(path.join(wtGitDir, STAGED_TX_FILE)), false, "tx journal cleared");
    assert.equal(fs.lstatSync(path.join(wt, "docs/review/stale.txt"), { throwIfNoEntry: false }), undefined, "pre-deleted file stays deleted");
    assert.equal(fs.readFileSync(path.join(wt, "docs/review/tool.sh"), "utf8"), "#!/bin/sh\necho custom\n");
    assert.equal(fs.lstatSync(path.join(wt, "docs/review/tool.sh")).mode & 0o777, 0o755, "mode preserved across crash recovery");

    // If an unrelated file was ALSO manually staged alongside a crashed tx, recovery unstages only tx files and still returns 409 for notes.txt.
    fs.writeFileSync(path.join(wt, "notes.txt"), "manual\n");
    git(wt, "add", "notes.txt");
    fs.writeFileSync(path.join(wt, "data/questlines.json"), fs.readFileSync(path.join(wt, "data/questlines.json"), "utf8") + "\n");
    git(wt, "add", "data/questlines.json");
    writeStagedTx(wtGitDir, {
      version: 1,
      kind: "author",
      headBefore: next.committed,
      files: ["data/questlines.json"],
      createdFiles: [],
      cleanAtHead: ["data/questlines.json"],
      preDeleted: [],
      savedFiles: {},
    });
    await assert.rejects(
      api.mutate({ action: "quest-step-add", trader: "popper", id: "popper_blocked", title: "Blocked" }),
      (e) => e.status === 409 && /notes\.txt/.test(e.message),
    );
    assert.equal(git(wt, "diff", "--cached", "--name-only"), "notes.txt", "only unrelated manual staged file remains");
    assert.equal(fs.existsSync(path.join(wtGitDir, STAGED_TX_FILE)), false, "tx journal cleared");
  } finally {
    fake.cleanup();
  }
}));

test("sb-author-cast-more: validateAuthorPayload accepts new character/line actions and rejects invalid payloads", () => {
  // Valid shapes
  assert.deepEqual(
    validateAuthorPayload({ action: "character-remove", kind: "trader", id: "scout" }),
    { action: "character-remove", kind: "trader", id: "scout" },
  );
  assert.deepEqual(
    validateAuthorPayload({ action: "character-rename", kind: "squad", id: "rook", newId: "sniper", displayName: "  Sniper  ", description: "Long range." }),
    { action: "character-rename", kind: "squad", id: "rook", newId: "sniper", displayName: "Sniper", description: "Long range." },
  );
  assert.deepEqual(
    validateAuthorPayload({ action: "character-rename", kind: "trader", id: "scout", displayName: "Gatekeeper" }),
    { action: "character-rename", kind: "trader", id: "scout", displayName: "Gatekeeper" },
  );
  assert.deepEqual(
    validateAuthorPayload({ action: "character-move", kind: "trader", id: "popper", direction: "down" }),
    { action: "character-move", kind: "trader", id: "popper", direction: "down" },
  );
  assert.deepEqual(
    validateAuthorPayload({ action: "line-rename", speaker: "popper", key: "wary", newKey: "guarded" }),
    { action: "line-rename", speaker: "popper", key: "wary", newKey: "guarded" },
  );
  assert.deepEqual(
    validateAuthorPayload({ action: "line-move", speaker: "popper", key: "wary", direction: "down" }),
    { action: "line-move", speaker: "popper", key: "wary", direction: "down" },
  );
  assert.deepEqual(
    validateAuthorPayload({ action: "line-move", speaker: "popper", key: "wary", toSpeaker: "doc", toKey: "wary_from_popper" }),
    { action: "line-move", speaker: "popper", key: "wary", toSpeaker: "doc", toKey: "wary_from_popper" },
  );

  // Invalid shapes -> 400
  const bad = [
    { action: "character-remove", kind: "boss", id: "x" },
    { action: "character-remove", kind: "trader", id: "../bad" },
    { action: "character-remove", kind: "trader", id: "scout", extra: 1 },
    { action: "character-rename", kind: "trader", id: "scout" },
    { action: "character-rename", kind: "trader", id: "scout", newId: "BAD ID" },
    { action: "character-rename", kind: "trader", id: "scout", displayName: "   " },
    { action: "character-rename", kind: "trader", id: "scout", description: "x".repeat(1001) },
    { action: "character-rename", kind: "npc", id: "scout", displayName: "X" },
    { action: "character-move", kind: "trader", id: "popper", direction: "left" },
    { action: "character-move", kind: "enemy", id: "scav", direction: "up" },
    { action: "line-rename", speaker: "popper", key: "wary", newKey: "BAD" },
    { action: "line-rename", speaker: "popper", key: "wary" },
    { action: "line-rename", speaker: "popper", key: "wary", newKey: "ok", extra: true },
    { action: "line-move", speaker: "popper", key: "wary" },
    { action: "line-move", speaker: "popper", key: "wary", direction: "sideways" },
    { action: "line-move", speaker: "popper", key: "wary", direction: "up", toSpeaker: "doc" },
    { action: "line-move", speaker: "popper", key: "wary", direction: "up", toKey: "alt" },
    { action: "line-move", speaker: "popper", key: "wary", toKey: "alt" },
    { action: "line-move", speaker: "popper", key: "wary", toSpeaker: "../bad" },
  ];
  for (const b of bad) {
    assert.throws(() => validateAuthorPayload(b), (e) => e.status === 400, `expected 400 for ${JSON.stringify(b)}`);
  }
  const proto = JSON.parse('{"action":"line-rename","speaker":"popper","key":"wary","newKey":"ok","__proto__":{"x":1}}');
  assert.throws(() => validateAuthorPayload(proto), (e) => e.status === 400 && /forbidden key/.test(e.message));
});

test("sb-author-cast-more: character remove, rename (name/desc/id), and move for traders and squad with ref checks and undo", async () => withGitEnv(async () => {
  const files = {
    ...FILES,
    "scripts/mention.gd": 'const REF = "scout"\nconst SQ_REF = "rook"\n',
  };
  const fake = makeFakeRepo(files);
  const wtRoot = path.join(fake.root, "wt");
  const mainTradersBefore = fs.readFileSync(path.join(fake.clone, "data/traders.json"), "utf8");
  const mainSquadBefore = fs.readFileSync(path.join(fake.clone, "data/squad.json"), "utf8");
  try {
    const api = authorFor(fake.clone, { now: NOW, managedPath: wtPathFor(wtRoot), allowedGitRoots: [fake.root] });
    const wt = path.join(wtRoot, "storybook-review-2026-12-26");
    const readWt = (rel) => JSON.parse(fs.readFileSync(path.join(wt, rel), "utf8"));
    const readRaw = (rel) => fs.readFileSync(path.join(wt, rel), "utf8");

    // 1. Add unreferenced trader & squad member
    await api.mutate({ action: "character-add", kind: "trader", id: "scout", displayName: "Scout", description: "Gate watch." });
    await api.mutate({ action: "character-add", kind: "squad", id: "rook", displayName: "Rook", description: "Quiet rifle." });

    // 2. Move trader up/down + out-of-bounds 400 + undo
    assert.deepEqual(Object.keys(readWt("data/traders.json").traders), ["popper", "doc", "scout"]);
    const movedTr = await api.mutate({ action: "character-move", kind: "trader", id: "scout", direction: "up" });
    assert.deepEqual(Object.keys(readWt("data/traders.json").traders), ["popper", "scout", "doc"]);
    assert.equal(movedTr.result.from, 3);
    assert.equal(movedTr.result.to, 2);
    await assert.rejects(
      api.mutate({ action: "character-move", kind: "trader", id: "popper", direction: "up" }),
      (e) => e.status === 400,
    );
    await assert.rejects(
      api.mutate({ action: "character-move", kind: "trader", id: "doc", direction: "down" }),
      (e) => e.status === 400,
    );
    await assert.rejects(
      api.mutate({ action: "character-move", kind: "trader", id: "ghost", direction: "up" }),
      (e) => e.status === 404,
    );
    await api.mutate({ action: "undo", commit: movedTr.committed });
    assert.deepEqual(Object.keys(readWt("data/traders.json").traders), ["popper", "doc", "scout"]);

    // 3. Move squad member up/down + out-of-bounds 400 + undo
    assert.deepEqual(readWt("data/squad.json").members.map((m) => m.id), ["doc", "rook"]);
    const movedSq = await api.mutate({ action: "character-move", kind: "squad", id: "rook", direction: "up" });
    assert.deepEqual(readWt("data/squad.json").members.map((m) => m.id), ["rook", "doc"]);
    assert.equal(movedSq.result.from, 2);
    assert.equal(movedSq.result.to, 1);
    await assert.rejects(
      api.mutate({ action: "character-move", kind: "squad", id: "rook", direction: "up" }),
      (e) => e.status === 400,
    );
    await api.mutate({ action: "undo", commit: movedSq.committed });
    assert.deepEqual(readWt("data/squad.json").members.map((m) => m.id), ["doc", "rook"]);

    // 4. Rename trader display name on referenced trader succeeds; changing ID on referenced trader fails 409!
    const renPopper = await api.mutate({ action: "character-rename", kind: "trader", id: "popper", displayName: "Old Popper" });
    assert.equal(readWt("data/traders.json").traders.popper.display_name, "Old Popper");
    assert.equal(renPopper.result.displayName, "Old Popper");
    await assert.rejects(
      api.mutate({ action: "character-rename", kind: "trader", id: "popper", displayName: "Old Popper" }),
      (e) => e.status === 409 && /already saved/i.test(e.message),
    );
    await assert.rejects(
      api.mutate({ action: "character-rename", kind: "trader", id: "popper", newId: "popper_new" }),
      (e) => e.status === 409 && /quest step|dialogue line|rival|contract/i.test(e.message),
    );
    // Undo restores Popper
    await api.mutate({ action: "undo", commit: renPopper.committed });
    assert.equal(readWt("data/traders.json").traders.popper.display_name, "Popper");

    // 5. Rename unreferenced trader ID + display name + description + duplicate 409 + codeRefWarning + undo
    await assert.rejects(
      api.mutate({ action: "character-rename", kind: "trader", id: "scout", newId: "doc" }),
      (e) => e.status === 409 && /already exists/i.test(e.message),
    );
    const scoutBeforeRename = readRaw("data/traders.json");
    const renScout = await api.mutate({
      action: "character-rename",
      kind: "trader",
      id: "scout",
      newId: "lookout",
      displayName: "Lookout",
      description: "Watches the harbor gate.",
    });
    assert.equal(Object.hasOwn(readWt("data/traders.json").traders, "scout"), false);
    assert.equal(readWt("data/traders.json").traders.lookout.display_name, "Lookout");
    assert.equal(readWt("data/traders.json").traders.lookout.description, "Watches the harbor gate.");
    assert.match(renScout.result.codeRefWarning, /mention\.gd/);
    await api.mutate({ action: "undo", commit: renScout.committed });
    assert.equal(readRaw("data/traders.json"), scoutBeforeRename);

    // 6. Squad rename preserves distinct full name (STORY-TODO: Reyes) when callsign changes
    const renSaint = await api.mutate({ action: "character-rename", kind: "squad", id: "doc", displayName: "Saint II" });
    const docMember = readWt("data/squad.json").members.find((m) => m.id === "doc");
    assert.equal(docMember.callsign, "Saint II");
    assert.equal(docMember.name, "STORY-TODO: Reyes");
    await api.mutate({ action: "undo", commit: renSaint.committed });

    // Squad rename ID + display name updates both callsign & matching name
    const renRook = await api.mutate({ action: "character-rename", kind: "squad", id: "rook", newId: "bishop", displayName: "Bishop" });
    const bishopMember = readWt("data/squad.json").members.find((m) => m.id === "bishop");
    assert.equal(bishopMember.callsign, "Bishop");
    assert.equal(bishopMember.name, "Bishop");
    assert.match(renRook.result.codeRefWarning, /mention\.gd/);
    await api.mutate({ action: "undo", commit: renRook.committed });

    // 7. Remove referenced trader -> 409; remove unreferenced trader -> ok + codeRefWarning + undo
    await assert.rejects(
      api.mutate({ action: "character-remove", kind: "trader", id: "popper" }),
      (e) => e.status === 409 && /still point to them/i.test(e.message),
    );
    const scoutBeforeRemove = readRaw("data/traders.json");
    const remScout = await api.mutate({ action: "character-remove", kind: "trader", id: "scout" });
    assert.equal(Object.hasOwn(readWt("data/traders.json").traders, "scout"), false);
    assert.match(remScout.result.codeRefWarning, /mention\.gd/);
    await assert.rejects(
      api.mutate({ action: "character-remove", kind: "trader", id: "scout" }),
      (e) => e.status === 404,
    );
    await api.mutate({ action: "undo", commit: remScout.committed });
    assert.equal(readRaw("data/traders.json"), scoutBeforeRemove);

    // 8. Remove squad member with structured ref -> 409; unreferenced -> ok + undo
    const qlPath = path.join(wt, "data/questlines.json");
    const qlOrig = JSON.parse(fs.readFileSync(qlPath, "utf8"));
    qlOrig.questlines.doc.steps[0].squad_id = "rook";
    fs.writeFileSync(qlPath, JSON.stringify(qlOrig, null, 2) + "\n");
    git(wt, "add", "data/questlines.json");
    git(wt, "commit", "-q", "-m", "add squad ref");
    await assert.rejects(
      api.mutate({ action: "character-remove", kind: "squad", id: "rook" }),
      (e) => e.status === 409 && /doc_1/.test(e.message),
    );
    await assert.rejects(
      api.mutate({ action: "character-rename", kind: "squad", id: "rook", newId: "bishop" }),
      (e) => e.status === 409 && /doc_1/.test(e.message),
    );
    // Drop the ref and confirm remove + undo works cleanly
    delete qlOrig.questlines.doc.steps[0].squad_id;
    fs.writeFileSync(qlPath, JSON.stringify(qlOrig, null, 2) + "\n");
    git(wt, "add", "data/questlines.json");
    git(wt, "commit", "-q", "-m", "drop squad ref");
    const rookBeforeRemove = readRaw("data/squad.json");
    const remRook = await api.mutate({ action: "character-remove", kind: "squad", id: "rook" });
    assert.equal(readWt("data/squad.json").members.some((m) => m.id === "rook"), false);
    assert.match(remRook.result.codeRefWarning, /mention\.gd/);
    await api.mutate({ action: "undo", commit: remRook.committed });
    assert.equal(readRaw("data/squad.json"), rookBeforeRemove);

    // Main checkout untouched
    assert.equal(fs.readFileSync(path.join(fake.clone, "data/traders.json"), "utf8"), mainTradersBefore);
    assert.equal(fs.readFileSync(path.join(fake.clone, "data/squad.json"), "utf8"), mainSquadBefore);
  } finally {
    fake.cleanup();
  }
}));

test("sb-author-cast-more: line rename and line move (reorder + transfer between speakers) with ref checks and undo", async () => withGitEnv(async () => {
  const files = {
    ...FILES,
    "scripts/dlg.gd": 'const L = "popper.wary"\n',
  };
  const fake = makeFakeRepo(files);
  const wtRoot = path.join(fake.root, "wt");
  const mainRelBefore = fs.readFileSync(path.join(fake.clone, "data/trader_relations.json"), "utf8");
  try {
    const api = authorFor(fake.clone, { now: NOW, managedPath: wtPathFor(wtRoot), allowedGitRoots: [fake.root] });
    const wt = path.join(wtRoot, "storybook-review-2026-12-26");
    const readWt = (rel) => JSON.parse(fs.readFileSync(path.join(wt, rel), "utf8"));
    const readRaw = (rel) => fs.readFileSync(path.join(wt, rel), "utf8");

    // 1. Reorder line up/down + bounds 400 + missing 404 + undo
    assert.deepEqual(Object.keys(JSON.parse(mainRelBefore).traders.popper.lines), ["wary", "word"]);
    const movedDown = await api.mutate({ action: "line-move", speaker: "popper", key: "wary", direction: "down" });
    assert.deepEqual(Object.keys(readWt("data/trader_relations.json").traders.popper.lines), ["word", "wary"]);
    assert.equal(movedDown.result.from, 1);
    assert.equal(movedDown.result.to, 2);
    await assert.rejects(
      api.mutate({ action: "line-move", speaker: "popper", key: "wary", direction: "down" }),
      (e) => e.status === 400,
    );
    await assert.rejects(
      api.mutate({ action: "line-move", speaker: "popper", key: "word", direction: "up" }),
      (e) => e.status === 400,
    );
    await assert.rejects(
      api.mutate({ action: "line-move", speaker: "popper", key: "nope", direction: "up" }),
      (e) => e.status === 404,
    );
    await api.mutate({ action: "undo", commit: movedDown.committed });
    assert.deepEqual(Object.keys(readWt("data/trader_relations.json").traders.popper.lines), ["wary", "word"]);

    // 2. Rename line key + duplicate 409 + no-op 409 + codeRefWarning + undo
    await assert.rejects(
      api.mutate({ action: "line-rename", speaker: "popper", key: "wary", newKey: "word" }),
      (e) => e.status === 409 && /already exists/i.test(e.message),
    );
    await assert.rejects(
      api.mutate({ action: "line-rename", speaker: "popper", key: "wary", newKey: "wary" }),
      (e) => e.status === 409 && /already saved/i.test(e.message),
    );
    await assert.rejects(
      api.mutate({ action: "line-rename", speaker: "ghost", key: "wary", newKey: "new_wary" }),
      (e) => e.status === 404,
    );
    const beforeRename = readRaw("data/trader_relations.json");
    const renamed = await api.mutate({ action: "line-rename", speaker: "popper", key: "wary", newKey: "guarded" });
    assert.deepEqual(Object.keys(readWt("data/trader_relations.json").traders.popper.lines), ["guarded", "word"]);
    assert.equal(readWt("data/trader_relations.json").traders.popper.lines.guarded, "Popper doesn't look up from his press.");
    assert.match(renamed.result.codeRefWarning, /dlg\.gd/);
    await api.mutate({ action: "undo", commit: renamed.committed });
    assert.equal(readRaw("data/trader_relations.json"), beforeRename);

    // 3. Move line to another speaker (including initializing a known trader with no relations entry) + duplicate 409 + undo
    await assert.rejects(
      api.mutate({ action: "line-move", speaker: "popper", key: "wary", toSpeaker: "doc" }),
      (e) => e.status === 409 && /already exists/i.test(e.message),
    );
    await assert.rejects(
      api.mutate({ action: "line-move", speaker: "popper", key: "wary", toSpeaker: "popper", toKey: "alt" }),
      (e) => e.status === 400,
    );
    await assert.rejects(
      api.mutate({ action: "line-move", speaker: "popper", key: "wary", toSpeaker: "popper" }),
      (e) => e.status === 409,
    );
    await assert.rejects(
      api.mutate({ action: "line-move", speaker: "popper", key: "wary", toSpeaker: "nobody" }),
      (e) => e.status === 404,
    );
    await api.mutate({ action: "character-add", kind: "trader", id: "scout", displayName: "Scout" });
    const beforeMove = readRaw("data/trader_relations.json");
    const transferred = await api.mutate({ action: "line-move", speaker: "popper", key: "wary", toSpeaker: "scout", toKey: "gate_wary" });
    const relAfter = readWt("data/trader_relations.json").traders;
    assert.equal(Object.hasOwn(relAfter.popper.lines, "wary"), false);
    assert.equal(relAfter.scout.lines.gate_wary, "Popper doesn't look up from his press.");
    assert.match(transferred.result.codeRefWarning, /dlg\.gd/);
    await api.mutate({ action: "undo", commit: transferred.committed });
    assert.equal(readRaw("data/trader_relations.json"), beforeMove);

    // 4. Structured reference blocks line-rename and line-move to another speaker
    const qlPath = path.join(wt, "data/questlines.json");
    const qlDoc = JSON.parse(fs.readFileSync(qlPath, "utf8"));
    qlDoc.questlines.popper.steps[0].requires_line = "popper.wary";
    fs.writeFileSync(qlPath, JSON.stringify(qlDoc, null, 2) + "\n");
    git(wt, "add", "data/questlines.json");
    git(wt, "commit", "-q", "-m", "add line ref");
    await assert.rejects(
      api.mutate({ action: "line-rename", speaker: "popper", key: "wary", newKey: "guarded" }),
      (e) => e.status === 409 && /still point to it/i.test(e.message),
    );
    await assert.rejects(
      api.mutate({ action: "line-move", speaker: "popper", key: "wary", toSpeaker: "scout" }),
      (e) => e.status === 409 && /still point to it/i.test(e.message),
    );

    // Main checkout untouched
    assert.equal(fs.readFileSync(path.join(fake.clone, "data/trader_relations.json"), "utf8"), mainRelBefore);
  } finally {
    fake.cleanup();
  }
}));

test("sb-author-cast-more: findTraderReferences blocks remove and ID rename on empty/rivals-only relations, empty questline, and quest_req stock rows", async () => withGitEnv(async () => {
  const fake = makeFakeRepo(FILES);
  const wtRoot = path.join(fake.root, "wt");
  try {
    const api = authorFor(fake.clone, { now: NOW, managedPath: wtPathFor(wtRoot), allowedGitRoots: [fake.root] });
    const wt = path.join(wtRoot, "storybook-review-2026-12-26");
    await api.mutate({ action: "character-add", kind: "trader", id: "scout", displayName: "Scout" });

    const commitFile = (rel, obj, msg) => {
      fs.writeFileSync(path.join(wt, rel), JSON.stringify(obj, null, 2) + "\n");
      git(wt, "add", rel);
      git(wt, "commit", "-q", "-m", msg);
    };
    const readWt = (rel) => JSON.parse(fs.readFileSync(path.join(wt, rel), "utf8"));
    const assertBlocked = async (label, pattern) => {
      await assert.rejects(
        api.mutate({ action: "character-remove", kind: "trader", id: "scout" }),
        (e) => e.status === 409 && pattern.test(e.message),
        `${label}: remove should be blocked`,
      );
      await assert.rejects(
        api.mutate({ action: "character-rename", kind: "trader", id: "scout", newId: "lookout" }),
        (e) => e.status === 409 && pattern.test(e.message),
        `${label}: ID rename should be blocked`,
      );
    };

    // 1. Rivals-only relation entry
    const relBase = readWt("data/trader_relations.json");
    commitFile("data/trader_relations.json", { ...relBase, traders: { ...relBase.traders, scout: { rivals: ["doc"], lines: {} } } }, "rivals-only rel");
    await assertBlocked("rivals-only relation", /relation entry with 1 rival/i);

    // 2. Empty relation entry { rivals: [], lines: {} }
    commitFile("data/trader_relations.json", { ...relBase, traders: { ...relBase.traders, scout: { rivals: [], lines: {} } } }, "empty rel");
    await assertBlocked("empty relation", /relation entry "scout"/i);
    commitFile("data/trader_relations.json", relBase, "restore rel");

    // 3. Empty questline key { steps: [] }
    const qlBase = readWt("data/questlines.json");
    commitFile("data/questlines.json", { ...qlBase, questlines: { ...qlBase.questlines, scout: { steps: [] } } }, "empty questline");
    await assertBlocked("empty questline", /questline entry "scout"/i);
    commitFile("data/questlines.json", qlBase, "restore questline");

    // 4. quest_req in static_stock
    const trBase = readWt("data/traders.json");
    commitFile(
      "data/traders.json",
      {
        ...trBase,
        traders: {
          ...trBase.traders,
          popper: {
            ...trBase.traders.popper,
            static_stock: [...trBase.traders.popper.static_stock, { item_id: "compass", cost: 40, quest_req: "scout" }],
          },
        },
      },
      "static_stock quest_req",
    );
    await assertBlocked("static_stock quest_req", /stock row "compass" on "popper" \(quest_req\)/i);

    // 5. quest_req in rotating_pool
    commitFile(
      "data/traders.json",
      {
        ...trBase,
        traders: {
          ...trBase.traders,
          popper: {
            ...trBase.traders.popper,
            rotating_pool: [{ item_id: "flare", cost: 25, quest_req: "scout" }],
          },
        },
      },
      "rotating_pool quest_req",
    );
    await assertBlocked("rotating_pool quest_req", /stock row "flare" on "popper" \(quest_req\)/i);

    // Restoring traders.json unblocks removal.
    commitFile("data/traders.json", trBase, "restore traders");
    await api.mutate({ action: "character-remove", kind: "trader", id: "scout" });
  } finally {
    fake.cleanup();
  }
}));

test("sb-author-cast-more: line-move fails closed (409) when destination lines is a non-object, initializes missing lines", async () => withGitEnv(async () => {
  const fake = makeFakeRepo(FILES);
  const wtRoot = path.join(fake.root, "wt");
  try {
    const api = authorFor(fake.clone, { now: NOW, managedPath: wtPathFor(wtRoot), allowedGitRoots: [fake.root] });
    const wt = path.join(wtRoot, "storybook-review-2026-12-26");
    await api.mutate({ action: "character-add", kind: "trader", id: "scout", displayName: "Scout" });

    const relPath = path.join(wt, "data/trader_relations.json");
    const relBase = JSON.parse(fs.readFileSync(relPath, "utf8"));
    for (const badLines of [null, [], "invalid"]) {
      const next = { ...relBase, traders: { ...relBase.traders, scout: { rivals: [], lines: badLines } } };
      const raw = JSON.stringify(next, null, 2) + "\n";
      fs.writeFileSync(relPath, raw);
      git(wt, "add", "data/trader_relations.json");
      git(wt, "commit", "-q", "-m", `bad lines ${JSON.stringify(badLines)}`);
      await assert.rejects(
        api.mutate({ action: "line-move", speaker: "popper", key: "wary", toSpeaker: "scout" }),
        (e) => e.status === 409 && /lines for "scout" are invalid/i.test(e.message),
      );
      assert.equal(fs.readFileSync(relPath, "utf8"), raw, "file must remain unchanged on 409");
    }

    // Omitted lines property is still valid and initialized to {}.
    const noLines = { ...relBase, traders: { ...relBase.traders, scout: { rivals: [] } } };
    fs.writeFileSync(relPath, JSON.stringify(noLines, null, 2) + "\n");
    git(wt, "add", "data/trader_relations.json");
    git(wt, "commit", "-q", "-m", "omitted lines");
    await api.mutate({ action: "line-move", speaker: "popper", key: "wary", toSpeaker: "scout" });
    const after = JSON.parse(fs.readFileSync(relPath, "utf8")).traders;
    assert.equal(Object.hasOwn(after.popper.lines, "wary"), false);
    assert.equal(after.scout.lines.wary, "Popper doesn't look up from his press.");
  } finally {
    fake.cleanup();
  }
}));
