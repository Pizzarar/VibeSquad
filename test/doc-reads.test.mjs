import "./setup/hermetic.mjs";
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DOC_READ_KEYS, MAX_DOC_SNAPSHOT_BYTES, computeLineDiff, computeProposalsDiff,
  diffSinceRead, markDocRead, readDocWatermark,
} from "../server/doc-reads.mjs";
import { appendLesson, vibesquadHome } from "../server/lessons.mjs";

const temp = () => mkdtempSync(join(tmpdir(), "doc-reads-"));
const hash = text => createHash("sha256").update(text).digest("hex");

test("watermarks persist per team, lane and document without clobbering siblings", () => {
  const opts = { baseDir: join(temp(), "reads") };
  assert.deepEqual(DOC_READ_KEYS, ["brief", "spec", "proposals"]);
  assert.ok(Object.isFrozen(DOC_READ_KEYS));
  assert.equal(readDocWatermark("a", "ui", "spec", opts), null);
  assert.equal(existsSync(opts.baseDir), false);
  const brief = markDocRead("a", "ui", "brief", "today", opts);
  const spec = markDocRead("a", "ui", "spec", "tomorrow", opts);
  assert.equal(spec.contentHash, hash("tomorrow"));
  assert.equal(new Date(spec.readAt).toISOString(), spec.readAt);
  assert.deepEqual(JSON.parse(readFileSync(join(opts.baseDir, "a", "ui.json"), "utf8")), {
    schemaVersion: 1, teamId: "a", laneId: "ui", docs: { brief, spec },
  });
  assert.deepEqual(readDocWatermark("a", "ui", "brief", opts), brief);
  assert.equal(readDocWatermark("b", "ui", "brief", opts), null);
  assert.equal(readDocWatermark("a", "design", "brief", opts), null);
});

test("path segments, key, symlinks and non-regular targets are checked for reads and writes", t => {
  function rejected(baseDir, team, lane, doc, status) {
    assert.throws(() => readDocWatermark(team, lane, doc, { baseDir }), { status });
    assert.throws(() => markDocRead(team, lane, doc, "bad", { baseDir }), { status });
  }
  for (const bad of ["../x", "..", "a/b", "a\\b", "", "x".repeat(65), null]) {
    rejected(temp(), bad, "ui", "spec", 400);
    rejected(temp(), "a", bad, "spec", 400);
  }
  rejected(temp(), "a", "ui", "__proto__", 400);
  for (const symlink of [false, true]) {
    for (const level of [0, 1, 2]) {
      const base = join(temp(), "reads");
      const team = join(base, "a");
      const path = [base, team, join(team, "ui.json")][level];
      if (level) mkdirSync(level === 1 ? base : team, { recursive: true });
      if (symlink) {
        const outside = temp();
        const target = level === 2 ? join(outside, "target") : outside;
        if (level === 2) writeFileSync(target, "{}");
        try {
          symlinkSync(target, path, level === 2 ? "file" : "dir");
        } catch (error) {
          if (error.code === "EPERM") return t.skip("symlinks unavailable");
          throw error;
        }
      } else if (level === 2) mkdirSync(path);
      else writeFileSync(path, "");
      rejected(base, "a", "ui", "spec", 409);
    }
  }
});

test("line diff has one-based line numbers, stable ties and bounded large replacements", () => {
  assert.deepEqual(computeLineDiff("a\nb\nc", "a\nd\ne\nc"), {
    changed: true, addedLines: 2, removedLines: 1, hunks: [
      { type: "context", line: "a", oldLine: 1, newLine: 1 },
      { type: "remove", line: "b", oldLine: 2 },
      { type: "add", line: "d", newLine: 2 },
      { type: "add", line: "e", newLine: 3 },
      { type: "context", line: "c", oldLine: 3, newLine: 4 },
    ],
  });
  assert.equal(computeLineDiff("a\nx\nb", "z\nx\ne").hunks[2].type, "context");
  const big = computeLineDiff("a\n".repeat(20000), "b\n".repeat(20000));
  assert.equal(big.addedLines, 20000);
  assert.equal(big.removedLines, 20000);
});

test("structured diff reports membership, field, revision-only and authorization-only changes", () => {
  const p = { id: "one", title: "One", status: "draft", revision: 1 };
  const removed = { ...p, id: "old" }, added = { ...p, id: "new" };
  const next = { ...p, title: "New", summary: "why", revision: 2, status: "open", comparisons: [1],
    assumptions: [2], dissents: [3], refs: ["decision:a"], buildAuthorization: { revision: 2 } };
  const compare = patch => computeProposalsDiff({ proposals: [p] }, { proposals: [{ ...p, ...patch }] });
  assert.equal(compare({}).changed, false);
  assert.equal(compare({ revision: 2 }).changed, true);
  assert.deepEqual(compare({ buildAuthorization: { revision: 1 } }).updated[0].changes, ["buildAuthorization"]);
  assert.deepEqual(computeProposalsDiff({ proposals: [p, removed] }, { proposals: [added, next] }), {
    changed: true, added: [added], removed: [removed], updated: [{
      id: "one", title: "New", beforeRevision: 1, afterRevision: 2,
      changes: ["title", "summary", "status", "comparisons", "assumptions", "dissents", "refs", "buildAuthorization"],
    }],
  });
});

test("oversized proposals keep revisions and detect field edits past the cap", () => {
  const proposals = Array.from({ length: 100 }, (_, i) => ({
    id: "item" + i, title: "Title" + "\x01".repeat(195), summary: "a".repeat(3000), status: "draft", revision: 1,
  }));
  const doc = { proposals };
  const entry = markDocRead("a", "ui", "proposals", doc, { baseDir: temp() });
  assert.equal(entry.truncated, true);
  assert.ok(Buffer.byteLength(entry.snapshot) <= MAX_DOC_SNAPSHOT_BYTES);
  assert.equal(entry.revisionSummary.item99, 1);
  assert.equal(diffSinceRead("proposals", doc, entry).changed, false);
  proposals[99].buildAuthorization = { revision: 1 };
  const diff = diffSinceRead("proposals", doc, entry).diff;
  assert.deepEqual(diff.updated[0].changes, ["buildAuthorization"]);
});

const root = temp();
process.env.VIBESQUAD_IGNORE_HOME_TEAMS = "1";
process.env.VIBESQUAD_TEAMS_FILE = join(root, "teams.json");
writeFileSync(process.env.VIBESQUAD_TEAMS_FILE, JSON.stringify({ teams: [
  { id: "alpha", name: "Alpha", paths: [], lanes: [{ id: "alpha", hub: true }, { id: "ui", aliases: ["design"] }] },
] }));
const { createPairCode, getLocalToken, redeemPairCode } = await import("../server/auth.mjs");
const { createVibesquadMiddleware, isGatedRead, agentWriteAllowed, testerRouteAllowed } = await import("../server/vibesquad-api.mjs");
const api = createVibesquadMiddleware(root, {
  verifyAgent: async ({ id, token }) => token === "good" ? { id, team: "alpha", lane: "ui", role: id } : null,
});
const server = http.createServer((req, res) => api(req, res, () => res.writeHead(404).end()));
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
after(() => new Promise(resolve => server.close(resolve)));
const owner = { "x-vibesquad-token": getLocalToken() };
const agent = id => ({ "x-vs-agent-id": id, "x-vs-agent-token": "good" });
const paired = await redeemPairCode({ rawCode: createPairCode(undefined, null, { role: "bug-tester", allowedTeams: ["alpha"] }) });
assert.equal(paired.state, "paired");
const tester = { authorization: "Bearer " + paired.token };
async function request(path, status = 200, headers = owner, body) {
  const response = await fetch("http://127.0.0.1:" + server.address().port + "/__vibesquad/" + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const json = await response.json();
  assert.equal(response.status, status, JSON.stringify(json).slice(0, 250));
  if (status === 200) assert.equal(json.ok, true);
  return json;
}
const read = doc => request("doc-diff?lane=design&doc=" + doc);
const mark = doc => request("doc-diff/mark-read", 200, owner, { team: "alpha", lane: "ui", doc, content: "spoof" });
const laneDir = join(root, "docs", "lanes", "ui");
mkdirSync(laneDir, { recursive: true });
mkdirSync(join(root, "docs", "brainstorm"), { recursive: true });
const spec = join(laneDir, "SPEC.md");
const proposal = title => request("proposals", 200, owner, {
  team: "alpha", lane: "ui", action: "upsert-proposal", patch: { id: "one", title },
});

test("only owners may read or advance a document watermark", async () => {
  for (const path of ["/__vibesquad/doc-diff", "/__vibesquad/doc-diff/mark-read"]) {
    assert.equal(isGatedRead(path), true);
    assert.equal(agentWriteAllowed(path), false);
    assert.equal(testerRouteAllowed("GET", path), false);
    assert.equal(testerRouteAllowed("POST", path), false);
  }
  for (const headers of [{}, agent("brainstorm"), agent("lead"), agent("worker"), { ...owner, ...agent("worker") }, { ...agent("lead"), "x-vs-agent-token": "bad" }, tester]) {
    await request("doc-diff?lane=ui&doc=brief", 403, headers);
    await request("doc-diff/mark-read", 403, headers, { lane: "ui", doc: "brief" });
  }
  assert.equal(existsSync(join(vibesquadHome(), "doc-reads")), false);
});

test("invalid document, lane and team are rejected for both methods", async () => {
  for (const input of [{ doc: "other", lane: "ui" }, { doc: "spec", lane: "../x" }, { doc: "brief", lane: "ui", team: "other" }]) {
    await request("doc-diff?" + new URLSearchParams(input), 400);
    await request("doc-diff/mark-read", 400, owner, input);
  }
});

test("an unregistered lane uses the same document source as /proposals", async () => {
  const lane = "draft-lane";
  const query = "doc-diff?lane=" + lane + "&team=alpha&doc=proposals";
  const first = await request(query);
  assert.equal(first.firstRead, true);
  assert.equal(first.teamId, "alpha");
  await request("doc-diff/mark-read", 200, owner, { team: "alpha", lane, doc: "proposals" });
  await request("proposals", 200, owner, {
    team: "alpha", lane, action: "upsert-proposal", patch: { id: "draft", title: "Draft" },
  });
  assert.equal((await request(query)).diff.added[0].id, "draft");
});

for (const doc of DOC_READ_KEYS) {
  test(doc + " first read, authoritative mark, unchanged and edited diff", async () => {
    const file = doc === "brief" ? join(root, "docs", "brainstorm", "ui.md") : spec;
    const write = value => doc === "proposals" ? proposal(value) : writeFileSync(file, "start\n" + value);
    await write("old");
    const first = await read(doc);
    assert.equal(first.laneId, "ui");
    assert.equal(first.teamId, "alpha");
    assert.equal(first.firstRead, true);
    assert.equal(first.readAt, null);
    assert.equal((await read(doc)).firstRead, true);
    if (doc === "proposals") assert.equal(first.diff.added[0].id, "one");
    const files = readdirSync(root, { recursive: true });
    const saved = await mark(doc);
    assert.deepEqual(readdirSync(root, { recursive: true }), files);
    assert.equal(saved.contentHash, first.currentHash);
    assert.equal(saved.truncated, false);
    assert.ok(existsSync(join(vibesquadHome(), "doc-reads", "alpha", "ui.json")));
    const same = await read(doc);
    assert.equal(same.firstRead, false);
    assert.equal(same.readAt, saved.readAt);
    assert.equal(same.changed, false);
    await write("new");
    const edited = await read(doc);
    assert.equal(edited.changed, true);
    assert.notEqual(edited.currentHash, saved.contentHash);
    const lines = doc === "proposals" ? edited.diff.lineDiff : edited.diff;
    assert.ok(lines.hunks.some(h => h.type === "remove" && h.line.includes("old")));
    assert.ok(lines.hunks.some(h => h.type === "add" && h.line.includes("new")));
    if (doc === "proposals") assert.deepEqual(edited.diff.updated, [
      { id: "one", title: "new", beforeRevision: 1, afterRevision: 2, changes: ["title"] },
    ]);
    else assert.deepEqual(edited.diff, computeLineDiff("start\nold", "start\nnew"));
  });
}

test("large spec uses UTF-8 byte cap and full SHA-256 even for tail-only edits", async () => {
  assert.equal(MAX_DOC_SNAPSHOT_BYTES, 65536);
  const prefix = "a".repeat(65535);
  const text = prefix + "🍎";
  writeFileSync(spec, text);
  const saved = await mark("spec");
  assert.equal(saved.truncated, true);
  assert.equal(saved.contentHash, hash(text));
  assert.equal(readDocWatermark("alpha", "ui", "spec").snapshot, prefix);
  assert.equal((await read("spec")).changed, false);
  writeFileSync(spec, prefix + "🍐");
  const edited = await read("spec");
  assert.equal(edited.truncated, true);
  assert.equal(edited.changed, true);
  assert.equal(edited.diff.changed, true);
});

test("unreadable proposals cannot overwrite a good watermark", async () => {
  const before = readDocWatermark("alpha", "ui", "proposals");
  writeFileSync(join(laneDir, "PROPOSALS.json"), "{");
  await request("doc-diff?lane=ui&doc=proposals", 409);
  await request("doc-diff/mark-read", 409, owner, { lane: "ui", doc: "proposals" });
  assert.deepEqual(readDocWatermark("alpha", "ui", "proposals"), before);
});

test("lessons filters the shared store and allows only owners and verified agents", async () => {
  const add = (category, title) => appendLesson({ category, title, cause: "feedback", rule: "simplify" });
  const a = add("presentation", "Cards");
  const b = add("presentation", "Tables");
  add("process", "Tables");
  const path = "lessons?category=presentation";
  assert.equal(isGatedRead("/__vibesquad/lessons"), true);
  assert.deepEqual((await request(path)).lessons, [b, a]);
  assert.deepEqual((await request(path + "&query=cards", 200, agent("worker"))).lessons, [a]);
  assert.deepEqual((await request(path + "&limit=1", 200, agent("lead"))).lessons, [b]);
  for (const headers of [{}, tester, { ...tester, ...agent("worker") }]) await request(path, 403, headers);
  await request("lessons", 403, agent("lead"), {});
});
