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
} from "../server/storybook/author.mjs";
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
  if os.environ.get("FAIL_WRITE") == "1":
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
  try {
    const api = authorFor(fake.clone, { now: NOW, managedPath: wtPathFor(wtRoot), allowedGitRoots: [fake.root] });
    const wt = path.join(wtRoot, "storybook-review-2026-12-26");
    const ok = await api.mutate({ action: "quest-step-add", trader: "popper", id: "popper_3", title: "Synced", story: "Sync check." });
    assert.equal(ok.reviewPack, "ok");
    assert.deepEqual(ok.files, ["data/questlines.json", "docs/review/TEXT_REVIEW.md"]);
    assert.equal(fs.readFileSync(path.join(wt, "docs/review/TEXT_REVIEW.md"), "utf8"), "steps=4\n");

    const headBeforeFail = git(wt, "rev-parse", "HEAD");
    const questBeforeFail = fs.readFileSync(path.join(wt, "data/questlines.json"), "utf8");
    process.env.FAIL_WRITE = "1";
    try {
      await assert.rejects(
        api.mutate({ action: "quest-step-add", trader: "popper", id: "popper_4", title: "Should Rollback", story: "No." }),
        (e) => e.status === 409 && /review_pack --write failed/.test(e.message),
      );
    } finally {
      delete process.env.FAIL_WRITE;
    }
    assert.equal(git(wt, "rev-parse", "HEAD"), headBeforeFail, "no commit after failed --write");
    assert.equal(git(wt, "status", "--porcelain"), "", "worktree rolled back cleanly");
    assert.equal(fs.readFileSync(path.join(wt, "data/questlines.json"), "utf8"), questBeforeFail, "data file restored byte-for-byte");
  } finally {
    delete process.env.FAIL_WRITE;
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
