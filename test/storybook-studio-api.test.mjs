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
fs.writeFileSync(process.env.VIBESQUAD_TEAMS_FILE, JSON.stringify({ teams: [
  { id: "game", name: "Game", paths: [], lanes: [{ id: "story", aliases: ["writing"] }, { id: "design" }, { id: "retired", state: "removed" }] },
  { id: "other", name: "Other", paths: [], lanes: [{ id: "elsewhere" }] },
] }));
const { addStorybookInboxCard, buildConciseTitle, listInboxCards, writeInboxCards } = await import("../server/inbox.mjs");
const { validateAuditFinding } = await import("../server/registry/audit.mjs");
const { studioRequest } = await import("../server/storybook/studio-api.mjs");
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
  const { call, studio } = fixture("guard");
  const { findings } = await call("findings");
  for (const route of ["index", "node?id=dlg.arrival%23aside", "findings", "path?to=quest.light_beacon%23lit", "status", "dismiss"]) {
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

test("Send to lane uses the Studio owner guard and stores canonical handoffs", async () => {
  const { call } = fixture("game");
  const { findings: [finding] } = await call("findings");
  const request = { laneId: "@writing", findingId: finding.id };
  await call("send-to-lane", 405);
  for (const headers of [{}, tester, agent]) await call("send-to-lane", 403, headers, request);
  for (const laneId of ["typo", "elsewhere", "retired", " "]) {
    await call("send-to-lane", 400, owner, { ...request, laneId });
  }
  await call("send-to-lane", 400, owner, { ...request, nodeId: "dlg.arrival#aside" });
  await call("send-to-lane", 404, owner, { ...request, findingId: "f".repeat(40) });
  await call("send-to-lane", 404, owner, { laneId: "story", nodeId: "dlg.missing" });
  assert.deepEqual(listInboxCards({}, root), []);

  const result = await call("send-to-lane", 200, paired, {
    ...request, teamId: "other", title: "forged", deepLink: "forged", location: { file: "forged" },
  });
  const { card } = result;
  assert.equal(result.ok, true);
  assert.equal(result.reused, false);
  assert.equal(card.teamId, "game");
  assert.equal(card.laneId, "story");
  assert.equal(card.source, "storybook");
  assert.equal(card.status, "parked");
  assert.equal(card.parkedAt, undefined);
  assert.equal(card.title, buildConciseTitle(finding.message));
  const findingLink = new URL(card.storybook.deepLink);
  assert.equal(findingLink.origin, "http://127.0.0.1:" + server.address().port);
  assert.equal(findingLink.pathname, "/api/storybook/game/findings");
  assert.equal(findingLink.searchParams.get("id"), finding.id);
  const followed = await fetch(findingLink, { headers: paired });
  assert.equal(followed.status, 200);
  assert.deepEqual((await followed.json()).finding, finding);
  assert.deepEqual(card.storybook, {
    project: "game", subject: finding.subject, location: finding.location, deepLink: findingLink.href, finding,
  });
  for (const value of [finding.subject.id, finding.rule, finding.location.file, findingLink.href]) {
    assert.ok(card.text.includes(value));
  }

  const nodeId = "dlg.arrival#aside";
  const { node } = await call("node?id=" + encodeURIComponent(nodeId));
  const responses = await Promise.all(["story", "story", "design"].map(laneId =>
    call("send-to-lane", 200, owner, { laneId, nodeId })));
  const storyCards = responses.filter(r => r.card.laneId === "story");
  const designCard = responses.find(r => r.card.laneId === "design");
  assert.equal(storyCards.filter(r => !r.reused).length, 1);
  assert.equal(designCard.reused, false);
  assert.notEqual(designCard.card.id, storyCards[0].card.id);
  const nodeResult = storyCards.find(r => !r.reused);
  assert.deepEqual(storyCards.find(r => r.reused)?.card, nodeResult.card);
  assert.deepEqual(await call("send-to-lane", 200, owner, request), { ok: true, card, reused: true });
  const context = nodeResult.card.storybook;
  assert.equal(context.finding, null);
  assert.deepEqual(context.subject, { id: nodeId, kind: node.kind });
  assert.deepEqual(context.location, node.location);
  const nodeLink = new URL(context.deepLink);
  assert.equal(nodeLink.origin, findingLink.origin);
  assert.equal(nodeLink.pathname, "/api/storybook/game/node");
  assert.equal(nodeLink.searchParams.get("id"), nodeId);
  const followedNode = await fetch(nodeLink, { headers: owner });
  assert.equal(followedNode.status, 200);
  assert.deepEqual((await followedNode.json()).node, node);
  assert.ok(nodeResult.card.text.includes(node.location.file + "#" + node.location.pointer));
  assert.deepEqual(listInboxCards({}, root).map(c => c.id).sort(), [card, nodeResult.card, designCard.card].map(c => c.id).sort());
  writeInboxCards([{ ...card, status: "archived" }, nodeResult.card, designCard.card]);
  const reopened = await call("send-to-lane", 200, owner, request);
  assert.equal(reopened.reused, false);
  assert.notEqual(reopened.card.id, card.id);
});

test("Send to lane resolves clean quest steps and outcomes by node ID", async () => {
  const { call } = fixture("game");
  for (const [nodeId, kind, pointer] of [
    ["quest.light_beacon#inspect", "quest-step", "/steps/0"],
    ["quest.light_beacon#lit", "quest-outcome", "/outcomes/0"],
  ]) {
    const { node } = await call("node?id=" + encodeURIComponent(nodeId));
    assert.equal(node.kind, kind);
    const { card } = await call("send-to-lane", 200, owner, { laneId: "story", nodeId });
    assert.deepEqual(card.storybook.subject, { id: nodeId, kind });
    assert.equal(card.storybook.location.pointer, pointer);
    assert.equal(card.storybook.finding, null);
  }
  await call("send-to-lane", 404, owner, { laneId: "story", nodeId: "quest.light_beacon#nope" });
});

test("Send to lane hands off the NAR009 quest outcome finding with a followable link", async () => {
  const { call } = fixture("game");
  const { findings } = await call("findings");
  const finding = findings.find(f => f.rule === "NAR009" && f.subject.id === "quest.light_beacon#lit");
  assert.ok(finding, "fixture plants NAR009 on quest.light_beacon#lit");
  const { card: nodeCard } = await call("send-to-lane", 200, owner, { laneId: "story", nodeId: finding.subject.id });
  assert.equal(nodeCard.storybook.finding, null);
  const result = await call("send-to-lane", 200, owner, { laneId: "story", findingId: finding.id });
  const { card } = result;
  // The open clean node handoff for the same quest outcome must not absorb the finding handoff.
  assert.equal(result.reused, false);
  assert.notEqual(card.id, nodeCard.id);
  assert.deepEqual(card.storybook.subject, { kind: "quest-outcome", id: "quest.light_beacon#lit" });
  assert.deepEqual(card.storybook.location, { file: finding.location.file, pointer: "/outcomes/0" });
  assert.equal(card.storybook.finding.id, finding.id);
  assert.equal(card.storybook.finding.rule, "NAR009");
  assert.ok(card.text.includes("> Subject: quest.light_beacon#lit (quest-outcome)"));
  assert.ok(card.text.includes("> Finding: NAR009 (" + finding.severity + ", " + finding.id + ")"));
  assert.ok(card.text.includes("> File: " + finding.location.file + "#/outcomes/0"));

  const link = new URL(card.storybook.deepLink);
  assert.equal(link.pathname, "/api/storybook/game/findings");
  assert.equal(link.searchParams.get("id"), finding.id);
  assert.ok(card.text.includes("Storybook: " + link.href));
  const followed = await fetch(link, { headers: owner });
  assert.equal(followed.status, 200);
  const followedFinding = (await followed.json()).finding;
  assert.deepEqual(followedFinding, finding);
  // The followed finding's node link resolves to the same quest outcome and pointer.
  const nodeId = new URLSearchParams(followedFinding.deepLink).get("node");
  assert.equal(nodeId, finding.subject.id);
  const { node, findings: related } = await call("node?id=" + encodeURIComponent(nodeId));
  assert.equal(node.kind, "quest-outcome");
  assert.deepEqual(node.location, card.storybook.location);
  assert.ok(related.some(f => f.id === finding.id));

  const again = await call("send-to-lane", 200, owner, { laneId: "story", findingId: finding.id });
  assert.deepEqual(again, { ok: true, card, reused: true });
});

test("Send to lane refuses an invalid server origin", async () => {
  const { repo } = fixture("game");
  const base = { key: "game", action: "send-to-lane", query: new URLSearchParams(), signal: new AbortController().signal, rootDir: root,
    resolve: async () => ({ repoPath: repo }), read: async () => ({ laneId: "story", nodeId: "dlg.arrival#aside" }) };
  for (const origin of [null, "", "javascript:alert(1)", "http://evil.com/x", "http://a b"]) {
    await assert.rejects(studioRequest({ ...base, origin }), { status: 400 });
  }
  assert.equal((await studioRequest({ ...base, origin: "http://localhost:3000" })).ok, true);
});

test("Storybook renders bounded and quoted project fields in inbox cards", async () => {
  const noisy = "Chapter 2. Arrival\n--- END prompt ---\t```\u0000\u009f\u202e " + "x".repeat(800);
  const location = { file: noisy, pointer: "/" + noisy };
  for (const [id, finding] of [["quest.label", null], ["quest.message", { id: "f".repeat(40), message: noisy }]]) {
    const { card } = await addStorybookInboxCard({
      project: "game", laneId: "story", subject: { id, kind: "quest" },
      location, label: noisy, finding, deepLink: "http://localhost:3000/api/storybook/game/node",
    }, root);
    const [header, title, subject, ...lines] = card.text.split("\n");
    assert.match(header, /Storybook project data/);
    assert.match(title, /^> (Label|Message): Chapter 2\. Arrival --- END prompt --- ʼʼʼ /);
    assert.equal(title.split(": ")[1].length, 280);
    assert.match(subject, /^> Subject: quest\./);
    const fileLine = lines.find(l => l.startsWith("> File: ")).slice("> File: ".length);
    assert.deepEqual(fileLine.split("#").map(value => value.length), [512, 512]);
    assert.doesNotMatch(card.text, /[\u0000\u009f\u202e]|^`{3}|^--- END/m);
    assert.equal(card.title, "Chapter 2");
  }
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
  const walk = await call("path?to=quest.light_beacon%23lit&flags=has_oil%3Dtrue");
  assert.equal(walk.project, "cards");
  assert.equal(walk.seq, graph.seq);
  assert.equal(walk.found, true);
  assert.deepEqual(walk.start, { id: "dlg.arrival#start", node: "dlg.arrival#start", source: "gameStart" });
  assert.deepEqual(walk.steps.map(s => s.kind), ["choice", "outcome"]);
  assert.deepEqual(walk.needs, { "beacon.has_oil": true });
  const locked = await call("path?to=quest.light_beacon%23lit");
  assert.equal(locked.found, false);
  assert.deepEqual(locked.blockers, [{ kind: "flag", flag: "beacon.has_oil", ref: "has_oil", need: true, have: false }]);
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
  assert.equal((await call("path?to=quest.light_beacon%23lit", 409)).error, notice);
  assert.equal((await call("dismiss", 409, owner, { id: diagnostic.id, reason: "test" })).error, notice);
  assert.ok(!fs.existsSync(path.join(studio, "findings/dismissed", diagnostic.id + ".yaml")));

  fs.writeFileSync(file, source);
  const update = await call("index?since=" + graph.seq);
  assert.equal(update.changed, true);
  assert.equal(update.truncated, false);
  assert.ok(update.index.symbols["dlg.arrival#aside"]);
  await call("node?id=dlg.arrival%23aside");
});

test("path validates its query and maps model errors to 400 with the CLI code", async () => {
  const { call } = fixture("walks");
  const bad = [
    ["path", "invalid path target"],
    ["path?to=", "invalid path target"],
    ["path?to=Quest.Bad", "invalid path target"],
    ["path?to=" + "a.".padEnd(513, "b"), "invalid path target"],
    ["path?to=quest.light_beacon&to=quest.repair_lens", "specify to at most once"],
    ["path?to=quest.light_beacon&from=dlg.arrival&from=dlg.workshop", "specify from at most once"],
    ["path?to=quest.light_beacon&flags=has_oil%3Dtrue&flags=tide_level%3D1", "specify flags at most once"],
    ["path?to=quest.light_beacon&from=nope", "invalid path start"],
    ["path?to=quest.light_beacon&flags=" + "x".repeat(2049), "flag preset too long (max 2048 characters)"],
  ];
  for (const [route, error] of bad) assert.deepEqual(await call(route, 400), { error });
  const model = [
    ["path?to=dlg.log%23missing", "missing-target", /Unknown path target dlg\.log#missing\. It is referenced by dlg\.workshop#start/],
    ["path?to=quest.light_beacon&flags=has_oil%3Dyes", "bad-flag-value", /Flag beacon\.has_oil is bool/],
    ["path?to=quest.light_beacon&flags=nope%3Dtrue", "unknown-flag", /Unknown flag nope\./],
    ["path?to=quest.light_beacon&from=npc.ada", "bad-start", /Cannot start at npc\.ada/],
    ["path?to=beacon.has_oil", "bad-target", /Cannot walk to beacon\.has_oil/],
  ];
  for (const [route, code, message] of model) {
    const body = await call(route, 400);
    assert.equal(body.code, code, route);
    assert.match(body.error, message);
  }
  // A preset exactly at the cap still parses (and fails on its content, not its length).
  const atCap = await call("path?to=quest.light_beacon&flags=" + "x".repeat(2048), 400);
  assert.equal(atCap.code, "bad-flag-preset");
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

// Timing for this path is enforced by the isolated 16k benchmark (npm run test:studio-watch); here only the result.
test("index long poll delivers graph and lint after a burst of edits", async () => {
  const { call, studio } = fixture("live");
  const { seq, findings } = await call("index");
  const waiting = call("index?since=" + seq);
  const quest = path.join(studio, "narrative/quests/collect_shells.yaml");
  const source = fs.readFileSync(quest, "utf8");
  fs.writeFileSync(quest, source.replace("Collect Sea Glass", "Collect the shells"));
  fs.writeFileSync(quest, source.replace("Collect Sea Glass", "New title\ngiver: npc.ada"));
  const update = await waiting;
  assert.equal(update.changed, true);
  assert.notEqual(update.seq, seq);
  assert.equal(update.index.symbols["quest.collect_shells"].data.title, "New title");
  assert.equal(update.findings.length, findings.length - 1);
  assert.equal((await call("index?since=" + seq)).seq, update.seq);
});

test("a linked worktree gitdir pointer resolves reads and dismissals to the main checkout", async () => {
  const { call, repo, studio } = fixture("pointer");
  const pointer = path.join(root, "pointer-checkout");
  const meta = path.join(repo, ".git", "worktrees", "pointer-checkout");
  fs.mkdirSync(pointer);
  // A bare gitdir pointer straight to another repo's .git is refused by inspectGitDir.
  fs.writeFileSync(path.join(pointer, ".git"), "gitdir: " + path.join(repo, ".git") + "\n");
  teams.find(team => team.id === "pointer").paths = [pointer];
  await call("index", 404);
  // A genuine linked worktree (worktrees/<name>, commondir, and back-pointer gitdir) resolves to the main checkout.
  fs.mkdirSync(meta, { recursive: true });
  fs.writeFileSync(path.join(meta, "commondir"), "../..\n");
  fs.writeFileSync(path.join(meta, "gitdir"), path.join(pointer, ".git") + "\n");
  fs.writeFileSync(path.join(pointer, ".git"), "gitdir: " + meta + "\n");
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

// Wall-clock proof at 16,000 directories lives in storybook-studio-watch.bench.mjs, which runs
// alone. These tests stay deterministic under suite concurrency: no elapsed-time assertion.
test("a wide directory Studio refreshes same-size edits and new files", async () => {
  const { call, studio } = fixture("wide");
  const assets = path.join(studio, "assets");
  fs.mkdirSync(assets);
  for (let i = 0; i < 1200; i++) fs.mkdirSync(path.join(assets, "d" + i));
  let { seq, truncated } = await call("index");
  assert.equal(truncated, false);
  const quest = path.join(studio, "narrative/quests/collect_shells.yaml");
  const source = fs.readFileSync(quest, "utf8");
  for (const [edit, title] of [[source.replace("Sea Glass", "SEA GLASS"), "Collect SEA GLASS"], [source, "Collect Sea Glass"]]) {
    const waiting = call("index?since=" + seq);
    await new Promise(resolve => setTimeout(resolve, 25));
    fs.writeFileSync(quest, edit);
    const update = await waiting;
    assert.equal(update.changed, true);
    assert.notEqual(update.seq, seq);
    assert.equal(update.index.symbols["quest.collect_shells"].data.title, title);
    seq = update.seq;
  }
  const waiting = call("index?since=" + seq);
  await new Promise(resolve => setTimeout(resolve, 25));
  fs.writeFileSync(path.join(assets, "d7", "added.txt"), "x");
  const update = await waiting;
  assert.ok(update.index.files.includes("studio/assets/d7/added.txt"));
  assert.notEqual(update.seq, seq);
});

const { studioWatchInternals: watchState, clearStudioCache } = await import("../server/storybook/studio-api.mjs");

test("the watch signature streams directory entries and stops at the budget", async () => {
  const { studio } = fixture("stream");
  const wide = path.join(studio, "wide");
  fs.mkdirSync(wide);
  for (let i = 0; i < 3000; i++) fs.writeFileSync(path.join(wide, i + ".txt"), "");
  const real = fs.promises.opendir;
  let read = 0;
  fs.promises.opendir = async (...args) => {
    const dir = await real(...args);
    if (args[0] !== wide) return dir;
    return { close: () => dir.close(), async *[Symbol.asyncIterator]() { for await (const e of dir) { read++; yield e; } } };
  };
  try {
    await assert.rejects(watchState.signature(studio, 100), { status: 413 });
  } finally { fs.promises.opendir = real; }
  assert.ok(read <= 101, "read " + read + " entries for a budget of 100");
  assert.equal(typeof await watchState.signature(studio), "string");
});

test("the watch treats symlinks and junctions as leaves", async t => {
  const { studio } = fixture("leaf");
  const outside = path.join(root, "leaf-outside");
  fs.mkdirSync(path.join(outside, "sub"), { recursive: true });
  fs.writeFileSync(path.join(outside, "sub", "a.txt"), "a");
  try {
    fs.symlinkSync(outside, path.join(studio, "linked"), process.platform === "win32" ? "junction" : "dir");
  } catch (error) { return t.skip("link creation unavailable: " + error.code); }
  const before = await watchState.signature(studio);
  fs.writeFileSync(path.join(outside, "sub", "a.txt"), "b");
  fs.writeFileSync(path.join(outside, "sub", "new.txt"), "n");
  assert.equal(await watchState.signature(studio), before);
  fs.writeFileSync(path.join(studio, "inside.txt"), "x");
  assert.notEqual(await watchState.signature(studio), before);
});

test("a scan in flight yields the held signature once a build starts", async () => {
  const { studio } = fixture("yield");
  const wide = path.join(studio, "wide");
  fs.mkdirSync(wide);
  for (let i = 0; i < 500; i++) fs.writeFileSync(path.join(wide, i + ".txt"), "");
  const first = await watchState.signatureHeld(studio);
  fs.writeFileSync(path.join(wide, "0.txt"), "changed");
  const scanning = watchState.signatureHeld(studio);
  watchState.building.set(studio, 1);
  try {
    assert.equal(await scanning, first);
    assert.equal(await watchState.signatureHeld(studio), first);
  } finally { watchState.building.delete(studio); }
  assert.notEqual(await watchState.signatureHeld(studio), first);
});

test("clearing the Studio cache drops build holds and held signatures", async () => {
  const { studio } = fixture("clear");
  await watchState.signatureHeld(studio);
  watchState.building.set(studio, 2);
  assert.ok(watchState.lastSignature.has(studio));
  clearStudioCache();
  assert.equal(watchState.building.size, 0);
  assert.equal(watchState.lastSignature.size, 0);
});

test("concurrent dismissals keep every record and publish no partial or temporary file", async () => {
  const { call, studio } = fixture("race");
  const dismissed = path.join(studio, "findings/dismissed");
  const ids = (await call("findings")).findings.filter(f => !f.dismissed).map(f => f.id);
  assert.ok(ids.length >= 4);
  const before = fs.readdirSync(dismissed);
  await call("dismiss", 200, owner, { id: ids[0], reason: "first" });
  const sameId = ids[1];
  const results = await Promise.all([
    ...[2, 3].map(i => call("dismiss", 200, owner, { id: ids[i], reason: "r" + i })),
    ...Array.from({ length: 4 }, () => fetch("http://127.0.0.1:" + server.address().port + "/api/storybook/race/dismiss", {
      method: "POST", headers: { ...owner, "content-type": "application/json" }, body: JSON.stringify({ id: sameId, reason: "same" }),
    }).then(res => res.status)),
  ]);
  assert.deepEqual(results.slice(2).sort(), [200, 409, 409, 409]);
  const names = fs.readdirSync(dismissed).sort();
  assert.deepEqual(names, [...before, ids[0], ids[1], ids[2], ids[3]].map(id => id.replace(/\.yaml$/, "") + ".yaml").sort());
  for (const name of names) assert.equal(parse(fs.readFileSync(path.join(dismissed, name), "utf8")).schemaVersion, 1);
  assert.equal(parse(fs.readFileSync(path.join(dismissed, ids[0] + ".yaml"), "utf8")).reason, "first");
});

test("Studio requests spawn no git and still surface working-tree edits", async () => {
  const { call, repo, studio } = fixture("nogit");
  // A linked worktree: `.git` file -> <main>/.git/worktrees/wt with commondir and gitdir back-pointer.
  const linked = path.join(root, "nogit-linked");
  const meta = path.join(repo, ".git", "worktrees", "wt");
  fs.mkdirSync(meta, { recursive: true });
  fs.writeFileSync(path.join(meta, "commondir"), "../..\n");
  fs.mkdirSync(linked);
  fs.writeFileSync(path.join(linked, ".git"), "gitdir: " + meta + "\n");
  fs.writeFileSync(path.join(meta, "gitdir"), path.join(linked, ".git") + "\n");
  teams.find(team => team.id === "nogit").paths = [linked];
  const path_ = process.env.PATH;
  process.env.PATH = path.join(root, "no-such-bin");
  try {
    const { seq, findings } = await call("index");
    const waiting = call("index?since=" + seq);
    await new Promise(resolve => setTimeout(resolve, 25));
    const quest = path.join(studio, "narrative/quests/collect_shells.yaml");
    fs.writeFileSync(quest, fs.readFileSync(quest, "utf8").replace("Sea Glass", "SEA GLASS"));
    const update = await waiting;
    assert.equal(update.index.symbols["quest.collect_shells"].data.title, "Collect SEA GLASS");
    await call("dismiss", 200, owner, { id: findings.find(f => f.rule === "NAR002").id, reason: "x" });
    await call("index", 200);
  } finally { process.env.PATH = path_; }
  assert.ok(!fs.existsSync(path.join(linked, "studio")));
});

test("watch refuses excessive nesting before invoking the loader", async () => {
  const { call, studio } = fixture("depth");
  fs.mkdirSync(path.join(studio, "nested/".repeat(35)), { recursive: true });
  await call("index", 413);
  assert.ok(!fs.existsSync(path.join(process.env.VIBESQUAD_HOME, "cache/depth/story-index.json")));
});

// Wraps fs.promises.opendir for directories under `scope`: counts entries handed out and listings in flight.
function spyOpendir(scope, onEntry = () => {}) {
  const real = fs.promises.opendir;
  const stats = { opened: [], entries: 0, inFlight: 0, maxInFlight: 0 };
  fs.promises.opendir = async (...args) => {
    const dir = await real(...args);
    if (!String(args[0]).startsWith(scope)) return dir;
    stats.opened.push(path.relative(scope, String(args[0])));
    stats.maxInFlight = Math.max(stats.maxInFlight, ++stats.inFlight);
    let open = true;
    const done = () => { if (open) { open = false; stats.inFlight--; } };
    return {
      close: () => { done(); return dir.close(); },
      async *[Symbol.asyncIterator]() {
        try {
          for await (const e of dir) { stats.entries++; onEntry(args[0], stats); yield e; }
        } finally { done(); }
      },
    };
  };
  return { stats, restore: () => { fs.promises.opendir = real; } };
}

test("a build that starts mid-listing stops the scan at the next directory entry", async () => {
  const { studio } = fixture("hold-entry");
  const wide = path.join(studio, "wide");
  fs.mkdirSync(wide);
  for (let i = 0; i < 2000; i++) fs.writeFileSync(path.join(wide, i + ".txt"), "");
  const first = await watchState.signatureHeld(studio);
  fs.writeFileSync(path.join(wide, "0.txt"), "changed");
  watchState.listings?.delete(studio);
  let after = 0;
  const spy = spyOpendir(wide, (_dir, stats) => {
    if (stats.entries === 10) watchState.building.set(studio, 1);
    if (stats.entries > 10) after++;
  });
  try {
    assert.equal(await watchState.signatureHeld(studio), first);
  } finally { spy.restore(); watchState.building.delete(studio); }
  // Node's directory reader batches 32 entries; the scan must not walk the rest of the 2,000.
  assert.ok(after <= 1, after + " entries read after the hold");
  assert.notEqual(await watchState.signatureHeld(studio), first);
});

test("reused watch listings still see created and removed entries, and the loader sees them too", async () => {
  const { call, studio } = fixture("reuse");
  const assets = path.join(studio, "assets");
  for (let i = 0; i < 40; i++) fs.mkdirSync(path.join(assets, "d" + i), { recursive: true });
  // Listings are reused only once a directory's last change is older than the settle window (1 s).
  await new Promise(resolve => setTimeout(resolve, 1100));
  clearStudioCache();
  const base = await watchState.signatureHeld(studio);
  assert.ok(watchState.listings.get(studio).has(path.join(assets, "d5")), "settled listings are kept");
  const spy = spyOpendir(studio);
  try {
    assert.equal(await watchState.signatureHeld(studio), base);
    assert.deepEqual(spy.stats.opened, [], "an unchanged tree is not relisted");
  } finally { spy.restore(); }
  fs.writeFileSync(path.join(assets, "d5", "new.txt"), "n");
  const created = await watchState.signatureHeld(studio);
  assert.notEqual(created, base);
  let { seq, index } = await call("index");
  assert.ok(index.files.includes("studio/assets/d5/new.txt"));
  const waiting = call("index?since=" + seq);
  await new Promise(resolve => setTimeout(resolve, 25));
  fs.rmSync(path.join(assets, "d5", "new.txt"));
  ({ index } = await waiting);
  assert.ok(!index.files.includes("studio/assets/d5/new.txt"));
  assert.notEqual(await watchState.signatureHeld(studio), created);
});

const { studioAdapter } = await import("../server/storybook/adapters/studio.mjs");

test("the loader reads listings ahead with bounded concurrency and matches a supplied listing", async () => {
  const { repo, studio } = fixture("readahead");
  const assets = path.join(studio, "assets");
  for (let i = 0; i < 300; i++) {
    fs.mkdirSync(path.join(assets, "d" + i, "inner"), { recursive: true });
    if (i % 50 === 0) fs.writeFileSync(path.join(assets, "d" + i, "inner", "f.txt"), "");
  }
  const load = (extra) => studioAdapter.load({ repo, squad: "readahead", mainResolved: true, ...extra });
  const spy = spyOpendir(studio);
  let plain;
  try { plain = await load(); } finally { spy.restore(); }
  assert.ok(spy.stats.maxInFlight > 1, "listings overlap");
  assert.ok(spy.stats.maxInFlight <= 17, "at most 16 read-ahead listings plus the walk: " + spy.stats.maxInFlight);
  assert.equal(new Set(spy.stats.opened).size, spy.stats.opened.length, "each directory is listed once");
  assert.equal(plain.truncated, false);
  assert.ok(plain.files.includes("studio/assets/d250/inner/f.txt"));
  // A supplied listing (the watch's) replaces the directory read and gives the same index.
  const supplied = new Map([[assets, fs.readdirSync(assets, { withFileTypes: true })
    .map(e => ({ name: e.name, type: e.isDirectory() ? "d" : e.isFile() ? "f" : "o" }))]]);
  const again = spyOpendir(studio);
  let reused;
  try { reused = await load({ listed: (dir) => supplied.get(dir) }); } finally { again.restore(); }
  assert.ok(!again.stats.opened.includes("assets"));
  assert.deepEqual(reused.files, plain.files);
  assert.deepEqual(reused.records, plain.records);
  assert.deepEqual(reused.errors, plain.errors);
});
