import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { parse } from "yaml";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "studio-api-"));
process.env.VIBESQUAD_HOME = path.join(root, "home");
process.env.VIBESQUAD_TEAMS_FILE = path.join(root, "teams.json");
const teams = [];
fs.writeFileSync(process.env.VIBESQUAD_TEAMS_FILE, JSON.stringify({ teams: [{ id: "game", name: "Game", paths: [], lanes: [] }] }));
const { validateAuditFinding } = await import("../server/registry/audit.mjs");
const { createVibesquadMiddleware } = await import("../server/vibesquad-api.mjs");
const { createPairCode, redeemPairCode, getLocalToken } = await import("../server/auth.mjs");
const owner = { "x-vibesquad-token": getLocalToken() };
async function pair(role) {
  const rawCode = createPairCode(undefined, null, { role, allowedTeams: role === "owner" ? null : ["game"] });
  const device = await redeemPairCode({ rawCode });
  assert.equal(device.state, "paired");
  return { authorization: "Bearer " + device.token };
}
const paired = await pair("owner");
const tester = await pair("bug-tester");
const agent = { "x-vs-agent-id": "lead", "x-vs-agent-token": "good" };
const mw = createVibesquadMiddleware(root, {
  storybook: { teams, resolvePath: p => p },
  verifyAgent: async ({ id }) => ({ id, role: "lead", team: "game", lane: "story" }),
});
const server = http.createServer((req, res) => mw(req, res, () => res.writeHead(404).end()));
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
after(async () => {
  await new Promise(resolve => server.close(resolve));
  fs.rmSync(root, { recursive: true, force: true });
});

function fixture(project) {
  const repo = path.join(root, project);
  execFileSync("git", ["init", "-q", repo]);
  const studio = path.join(repo, "studio");
  fs.cpSync(new URL("./fixtures/story/studio/", import.meta.url), studio, { recursive: true });
  teams.push({ id: project, paths: [repo] });
  const call = async (route, status = 200, headers = owner, body) => {
    const res = await fetch("http://127.0.0.1:" + server.address().port + "/api/storybook/" + project + "/" + route, {
      headers: { ...headers, "content-type": "application/json" }, method: body === undefined ? "GET" : "POST",
      body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(4000),
    });
    const text = await res.text();
    assert.equal(res.status, status, route + " " + text.slice(0, 180));
    assert.ok(!text.includes(root));
    return text && JSON.parse(text);
  };
  return { call, studio, repo };
}

test("Studio routes require owner proof, including on loopback", async () => {
  const { call, studio } = fixture("game");
  const { findings } = await call("findings");
  for (const route of ["index", "node?id=dlg.arrival%23aside", "findings", "path", "status", "dismiss"]) {
    const body = route === "dismiss" ? { id: findings[0].id, reason: "test" } : undefined;
    for (const headers of [{}, tester, agent]) await call(route, 403, headers, body);
    await call(route, 200, owner, body);
    if (body) body.id = findings[1].id;
    await call(route, 200, paired, body);
  }
  assert.equal(fs.readdirSync(path.join(studio, "findings/dismissed")).length, 3);
  await call("dismiss", 405);
  await call("index", 405, owner, {});
});

test("Init is owner-only, shares the CLI starter, and keeps existing files", async () => {
  const { call, studio } = fixture("initgame");
  fs.rmSync(studio, { recursive: true });
  assert.deepEqual(await call("status"), { present: false });
  assert.equal((await call("index")).initialized, false);
  for (const headers of [{}, tester, agent]) await call("init", 403, headers, {});
  assert.equal(fs.existsSync(studio), false);
  await call("init", 405);
  const result = await call("init", 200, paired, {});
  assert.equal(result.starter, "generic");
  assert.ok(result.files.includes("studio/.gdignore"));
  assert.ok(result.files.some(file => file.startsWith("studio/schemas/entity-types/")));
  const config = path.join(studio, "studio.yaml");
  const original = fs.readFileSync(config, "utf8");
  assert.equal(parse(original).schemaVersion, 1);
  assert.deepEqual(await call("status"), { present: true });
  assert.equal((await call("index")).initialized, true);
  await call("init", 409, owner, {});
  assert.equal(fs.readFileSync(config, "utf8"), original);
});

test("Init names starter collisions instead of calling them already initialized", async () => {
  const { call, studio } = fixture("initclash");
  fs.rmSync(studio, { recursive: true });
  fs.mkdirSync(path.join(studio, ".gdignore"), { recursive: true });
  const clash = await call("init", 409, owner, {});
  assert.doesNotMatch(clash.error, /already initialized/);
  assert.match(clash.error, /starter path inside studio\/ is taken/);
  assert.equal(fs.existsSync(path.join(studio, "studio.yaml")), false);
  fs.rmSync(path.join(studio, ".gdignore"), { recursive: true });
  fs.writeFileSync(path.join(studio, "schemas"), "");
  const file = await call("init", 409, owner, {});
  assert.equal(file.error, "Could not create Studio: studio/schemas is a file, not a folder. Move it aside, then retry.");
  fs.rmSync(path.join(studio, "schemas"));
  await call("init", 200, owner, {});
  assert.equal((await call("init", 409, owner, {})).error, "Studio is already initialized.");
});

test("a directory named studio.yaml is not initialized and Init names it", async () => {
  const { call, studio } = fixture("initdir");
  fs.rmSync(studio, { recursive: true });
  fs.mkdirSync(path.join(studio, "studio.yaml"), { recursive: true });
  assert.equal((await call("index")).initialized, false);
  const blocked = await call("init", 409, owner, {});
  assert.equal(blocked.error, "Could not create Studio: studio/studio.yaml is not a regular file. Move it aside, then retry.");
  fs.rmSync(path.join(studio, "studio.yaml"), { recursive: true });
  await call("init", 200, owner, {});
  assert.equal((await call("index")).initialized, true);
});

test("Init keeps unexpected failures generic and permission failures specific", async () => {
  const { initError } = await import("../server/storybook/studio-api.mjs");
  const fresh = () => ({ present: true, initialized: false });
  const logged = [];
  const original = console.error;
  console.error = (...args) => logged.push(args);
  try {
    const odd = initError(Object.assign(new Error("EIO: i/o error, open '/host/secret/studio.yaml'"), { code: "EIO" }), fresh);
    assert.equal(odd.status, 500);
    assert.equal(odd.expose, true);
    assert.equal(odd.message, "Could not create studio/ in this Squad's main checkout. Retry; if it keeps failing, check the VibeSquad server log.");
    assert.equal(logged.length, 1);
  } finally {
    console.error = original;
  }
  const denied = initError(Object.assign(new Error("EACCES: permission denied, mkdir '/host/x'"), { code: "EACCES" }), fresh);
  assert.equal(denied.status, 500);
  assert.match(denied.message, /: permission denied\. Check that the folder is writable, then retry\.$/);
  assert.doesNotMatch(denied.message, /host/);
  // A concurrent Init that created studio.yaml first wins: report it as initialized whatever the error was.
  const raced = initError(Object.assign(new Error("EEXIST"), { code: "EEXIST" }), () => ({ present: true, initialized: true }));
  assert.deepEqual([raced.status, raced.message], [409, "Studio is already initialized."]);
  // An unsafe studio/ entry while re-checking falls through to the error's own mapping.
  const unsafe = initError(new Error("Expected a directory at studio."), () => { throw Object.assign(new Error("unsafe studio directory"), { status: 409 }); });
  assert.deepEqual([unsafe.status, unsafe.message], [409, "Could not create Studio: studio is a file, not a folder. Move it aside, then retry."]);
  const api = Object.assign(new Error("unsafe studio directory"), { status: 409 });
  assert.equal(initError(api, fresh), api);
});

test("node, findings, path and index share a cursor and cache", async () => {
  const { call } = fixture("cards");
  const [graph, card, lint] = await Promise.all([call("index"), call("node?id=dlg.arrival%23aside"), call("findings")]);
  assert.equal(graph.index.schemaVersion, 2);
  assert.equal(graph.truncated, false);
  assert.equal(lint.truncated, false);
  assert.equal(graph.seq, card.seq);
  assert.equal(graph.seq, lint.seq);
  assert.deepEqual(graph.index.symbols["dlg.arrival#aside"], card.node);
  assert.deepEqual(graph.findings, lint.findings);
  assert.equal(card.findings[0].rule, "NAR002");
  const step = await call("node?id=quest.collect_shells%23search");
  assert.equal(step.node.data.text, "Search the beach.");
  assert.equal(step.node.location.pointer, "/steps/0");
  assert.deepEqual(await call("path"), { project: "cards", supported: false, steps: [] });
  const cache = path.join(process.env.VIBESQUAD_HOME, "cache/cards/story-index.json");
  for (const finding of lint.findings) {
    assert.equal(finding.domain, "narrative");
    assert.deepEqual(validateAuditFinding(finding), { ok: true, errors: [] });
  }
  const disk = JSON.parse(fs.readFileSync(cache, "utf8"));
  assert.equal(disk.schemaVersion, 2);
  const declaration = disk.declarations[disk.symbols[card.node.id]];
  assert.deepEqual(declaration.location, card.node.location);
  assert.deepEqual(disk.records[declaration.record].data.nodes.aside, card.node.data);
  const before = fs.statSync(cache).ino;
  await call("index");
  assert.equal(fs.statSync(cache).ino, before);
});

test("a truncated story reports partial results, blocks graph actions and recovers on edit", async () => {
  const { call, studio } = fixture("partial");
  const file = path.join(studio, "narrative/quests/collect_shells.yaml");
  const source = fs.readFileSync(file);
  fs.writeFileSync(file, "#".repeat(256 * 1024 + 1));
  const graph = await call("index");
  assert.equal(graph.truncated, true);
  assert.equal(graph.index.truncated, true);
  assert.ok(graph.index.records.length > 0);
  assert.deepEqual(graph.index.symbols, {});
  const notice = graph.index.errors[0].message;
  assert.match(notice, /Studio index truncated: YAML file exceeds/);
  const lint = await call("findings");
  assert.equal(lint.truncated, true);
  assert.deepEqual(lint.findings, graph.findings);
  const diagnostic = lint.findings.find(f => f.rule === "NAR010" && f.message.includes(notice));
  assert.ok(diagnostic);
  assert.equal((await call("node?id=dlg.arrival%23aside", 409)).error, notice);
  assert.equal((await call("dismiss", 409, owner, { id: diagnostic.id, reason: "test" })).error, notice);
  assert.ok(!fs.existsSync(path.join(studio, "findings/dismissed", diagnostic.id + ".yaml")));

  fs.writeFileSync(file, source);
  const update = await call("index?since=" + graph.seq);
  assert.equal(update.changed, true);
  assert.equal(update.truncated, false);
  assert.ok(update.index.symbols["dlg.arrival#aside"]);
  await call("node?id=dlg.arrival%23aside");
});

test("a dismissal limit reports a diagnostic without blocking the story graph", async () => {
  const { call, studio } = fixture("history");
  fs.writeFileSync(path.join(studio, "findings/dismissed", "a".repeat(40) + ".yaml"), "#".repeat(256 * 1024 + 1));
  const lint = await call("findings");
  assert.equal(lint.truncated, false);
  assert.ok(lint.findings.some(f => f.message.includes("Studio dismissals incomplete")));
  await call("node?id=dlg.arrival%23aside");
});

test("quest step and outcome deep links resolve their JSON pointers and only their own edges", async () => {
  const { call, studio } = fixture("gates");
  const file = path.join(studio, "narrative/quests/light_beacon.yaml");
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("    dialogue: dlg.workshop",
    "    dialogue: dlg.workshop\n    completeWhen: { flags: { has_oil: true } }"));
  const { findings } = await call("findings");
  for (const [kind, pointer, slug] of [["quest-step", "/steps/0", "inspect"], ["quest-outcome", "/outcomes/0", "lit"]]) {
    const finding = findings.find(f => f.subject.kind === kind);
    const id = new URLSearchParams(finding.deepLink).get("node");
    const card = await call("node?id=" + encodeURIComponent(id));
    assert.deepEqual(card.findings, [finding]);
    assert.equal(card.node.kind, kind);
    assert.equal(card.node.location.pointer, pointer);
    assert.equal(card.node.data.id, slug);
    assert.equal(card.node.parent, "quest.light_beacon");
    assert.ok(card.outbound.length > 0);
    assert.ok(card.outbound.every(edge => edge.location.pointer.startsWith(pointer + "/")));
  }
  await call("node?id=quest.light_beacon%23missing", 404);
});

test("traversal, bad keys, invalid dismissal inputs and unknown subjects", async () => {
  const { call } = fixture("hostile");
  for (const id of ["", "../game", "..%2Fgame", "x%5Cy", "__proto__", "quest.foo%00", "a.b&id=c.d", "a".repeat(513)]) {
    await call("node?id=" + id, 400);
  }
  await call("node", 400);
  await call("node?id=npc.unknown", 404);
  await call("index?since=bad", 400);
  for (const project of ["unknown", "..%2Fgame", "game%5C..", "__proto__", "constructor", "a".repeat(65)]) {
    await call("../" + project + "/index", 404);
  }
  const id = (await call("findings")).findings[0].id;
  for (const bad of [null, [id], "../" + id, id + ".yaml", id + "\n", id.slice(1), "A".repeat(40)]) {
    await call("dismiss", 400, owner, { id: bad, reason: "x" });
  }
  for (const reason of [undefined, 1, {}, "   ", "a".repeat(2001)]) await call("dismiss", 400, owner, { id, reason });
  await call("dismiss", 413, owner, { id, reason: "a".repeat(8200) });
  await call("dismiss", 404, owner, { id: "f".repeat(40), reason: "x" });
});

test("dismiss writes a versioned record once, ignores forged attribution and refreshes lint", async () => {
  const { call, studio } = fixture("reasons");
  const { id } = (await call("findings")).findings[0];
  const body = { id, by: "spoof", reason: "  intentional\nby: someone else  " };
  const { dismissed } = await call("dismiss", 200, paired, body);
  assert.equal(dismissed.by, "owner");
  assert.equal(dismissed.reason, body.reason.trim());
  const file = path.join(studio, "findings/dismissed", id + ".yaml");
  assert.deepEqual(parse(fs.readFileSync(file, "utf8")), { schemaVersion: 1, ...dismissed });
  assert.deepEqual((await call("findings")).findings.find(f => f.id === id).dismissed, dismissed);
  await call("dismiss", 409, owner, { id, reason: "replacement" });
  assert.equal(parse(fs.readFileSync(file, "utf8")).reason, body.reason.trim());
});

for (const [i, name] of ["", "findings", "findings/dismissed", "file"].entries()) {
  test("dismiss refuses a link at " + (name || "studio"), async t => {
    const { call, studio } = fixture("link" + i);
    const { id } = (await call("findings")).findings[0];
    const target = name === "file" ? path.join(studio, "findings/dismissed", id + ".yaml") : path.join(studio, name);
    const outside = path.join(root, "outside" + i);
    if (name !== "file") fs.renameSync(target, outside);
    // Directory junctions work without Windows symlink privileges.
    const type = name === "file" ? "file" : process.platform === "win32" ? "junction" : "dir";
    try {
      fs.symlinkSync(outside, target, type);
    } catch (error) {
      if (process.platform === "win32" && type === "file" && error.code === "EPERM") {
        return t.skip("Windows file symlink creation requires Developer Mode or privilege");
      }
      throw error;
    }
    await call("dismiss", 409, owner, { id, reason: "x" });
    assert.equal(fs.existsSync(outside), name !== "file");
    if (name !== "file") assert.ok(!fs.readdirSync(outside, { recursive: true }).some(f => f.includes(id)));
  });
}

test("index long poll delivers graph and lint within 3 seconds after a burst of edits", async () => {
  const { call, studio } = fixture("live");
  const { seq, findings } = await call("index");
  const waiting = call("index?since=" + seq);
  const quest = path.join(studio, "narrative/quests/collect_shells.yaml");
  const source = fs.readFileSync(quest, "utf8");
  const start = performance.now();
  fs.writeFileSync(quest, source.replace("Collect Sea Glass", "Collect the shells"));
  fs.writeFileSync(quest, source.replace("Collect Sea Glass", "New title\ngiver: npc.ada"));
  const update = await waiting;
  assert.ok(performance.now() - start < 3000);
  assert.equal(update.changed, true);
  assert.notEqual(update.seq, seq);
  assert.equal(update.index.symbols["quest.collect_shells"].data.title, "New title");
  assert.equal(update.findings.length, findings.length - 1);
  assert.equal((await call("index?since=" + seq)).seq, update.seq);
});

test("a gitdir pointer resolves reads and dismissals to the main checkout", async () => {
  const { call, repo, studio } = fixture("pointer");
  const pointer = path.join(root, "pointer-checkout");
  fs.mkdirSync(pointer);
  fs.writeFileSync(path.join(pointer, ".git"), "gitdir: " + path.join(repo, ".git") + "\n");
  teams.find(team => team.id === "pointer").paths = [pointer];
  const { findings } = await call("index");
  const { id } = findings.find(f => f.rule === "NAR002");
  await call("dismiss", 200, owner, { id, reason: "intended" });
  assert.ok(fs.existsSync(path.join(studio, "findings/dismissed", id + ".yaml")));
  assert.ok(!fs.existsSync(path.join(pointer, "studio")));
});

test("two viewers share the next cursor for a same-size edit", async () => {
  const { call, studio } = fixture("viewers");
  const { seq } = await call("index");
  const waiting = Promise.all([call("index?since=" + seq), call("index?since=" + seq)]);
  const quest = path.join(studio, "narrative/quests/collect_shells.yaml");
  fs.writeFileSync(quest, fs.readFileSync(quest, "utf8").replace("Sea Glass", "SEA GLASS"));
  const [a, b] = await waiting;
  assert.equal(a.seq, b.seq);
  assert.notEqual(a.seq, seq);
  assert.equal(a.index.symbols["quest.collect_shells"].data.title, "Collect SEA GLASS");
});

test("the watch lets the loader report an unreadable subtree", {
  skip: process.platform === "win32" || process.getuid?.() === 0,
}, async () => {
  const { call, studio } = fixture("permissions");
  const quests = path.join(studio, "narrative/quests");
  try {
    fs.chmodSync(quests, 0);
    const { truncated, index } = await call("index");
    assert.equal(truncated, true);
    assert.ok(index.errors.some(e => e.location.file === "studio/narrative/quests" && e.message.includes("EACCES")));
    assert.ok(index.records.some(record => record.id === "dlg.arrival"));
  } finally {
    fs.chmodSync(quests, 0o700);
  }
});

test("the watch accepts Studio inventories beyond 8192 entries", async () => {
  const { call, studio } = fixture("inventory");
  const assets = path.join(studio, "assets");
  fs.mkdirSync(assets);
  for (let i = 0; i < 8192; i++) fs.writeFileSync(path.join(assets, i + ".txt"), "");
  const { index } = await call("index");
  assert.equal(index.truncated, false);
  assert.ok(index.files.includes("studio/assets/8191.txt"));
});

test("watch refuses excessive nesting before invoking the loader", async () => {
  const { call, studio } = fixture("depth");
  fs.mkdirSync(path.join(studio, "nested/".repeat(35)), { recursive: true });
  await call("index", 413);
  assert.ok(!fs.existsSync(path.join(process.env.VIBESQUAD_HOME, "cache/depth/story-index.json")));
});
