import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const root = mkdtempSync(join(tmpdir(), "vs-proposal-cli-"));
mkdirSync(join(root, ".git"));
process.env.VIBESQUAD_IGNORE_HOME_TEAMS = "1";
process.env.VIBESQUAD_TEAMS_FILE = join(root, "teams.json");
writeFileSync(process.env.VIBESQUAD_TEAMS_FILE, JSON.stringify({ teams: [
  { id: "alpha", name: "Alpha", paths: [], lanes: [{ id: "alpha", hub: true }, { id: "ui", aliases: ["design"] }, { id: "art" }] },
] }));

const { getLocalToken } = await import("../server/auth.mjs");
const { createVibesquadMiddleware } = await import("../server/vibesquad-api.mjs");
const { laneArtifactDir } = await import("../server/lane-spec.mjs");
getLocalToken();
const agents = {
  buddy: { team: "alpha", lane: "ui", role: "brainstorm" },
  hub: { team: "alpha", lane: "alpha", role: "lead", overlord: true },
};
const api = createVibesquadMiddleware(root, {
  verifyAgent: async ({ id, token }) => token === "good" && agents[id]
    ? { id, ...agents[id] } : null,
});
const server = http.createServer((req, res) => api(req, res, () => res.writeHead(404).end()));
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
after(() => new Promise((resolve) => server.close(resolve)));

const cli = fileURLToPath(new URL("../cli/vs.mjs", import.meta.url));
const exec = promisify(execFile);
const scope = ["--lane", "design", "--team", "alpha"];
const buddy = { VS_AGENT_ID: "buddy", VS_AGENT_TOKEN: "good" };

function run(args, caller = {}) {
  return exec(process.execPath, [cli, "proposal", ...args], {
    cwd: root,
    env: { ...process.env, VIBESQUAD_PORT: String(server.address().port), ...caller },
    timeout: 10_000,
  });
}

async function json(args, caller) {
  const { stdout } = await run([...args, "--json"], caller);
  const result = JSON.parse(stdout);
  assert.equal(result.ok, true);
  return result;
}

async function fails(args, error, caller) {
  await assert.rejects(run(args, caller), (result) => {
    assert.equal(result.code, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, error);
    return true;
  });
}

test("proposal CLI creates, edits, lists and shows records through the authenticated API", async () => {
  const empty = await run(["list"], buddy);
  assert.equal(empty.stdout, "(no proposals)\n");
  const refs = ["decision:d1", "plan:docs/My Plan.md"];
  const { proposal } = await json([
    "set", "--title", "Simplify setup", "--summary", "One screen", "--status", "open",
    "--ref", refs[0], `--ref=${refs[1]}`, ...scope,
  ], buddy);
  assert.deepEqual(proposal.refs, refs);
  assert.equal(proposal.summary, "One screen");
  assert.equal(proposal.status, "open");
  assert.deepEqual(proposal.author, { id: "buddy", kind: "agent", role: "brainstorm" });
  const id = proposal.id;
  const { proposal: edited } = await json(["set", id, "--summary=", ...scope], buddy);
  assert.equal(edited.summary, "");
  assert.deepEqual(edited.refs, refs);
  assert.equal(edited.revision, 2);

  const { comparison } = await json([
    "compare", id, "--id", "steps", "--label", "Setup", "--today", "Two screens",
    "--proposed", "One screen", "--impact", "Fewer clicks",
  ], buddy);
  assert.deepEqual(comparison, { id: "steps", label: "Setup", today: "Two screens", proposed: "One screen", impact: "Fewer clicks" });
  const { assumption } = await json([
    "assume", id, "--id", "time", "--text", "Setup is faster", "--status", "verified", "--evidence", "Timed trial",
  ], buddy);
  assert.equal(assumption.id, "time");
  assert.equal(assumption.text, "Setup is faster");
  assert.equal(assumption.status, "verified");
  assert.equal(assumption.evidence, "Timed trial");
  const { dissent } = await json([
    "dissent", id, "--id", "layout", "--position", "Keep two screens", "--rationale", "Familiar layout",
    "--status", "addressed", "--resolution", "Keep help visible",
  ], buddy);
  assert.equal(dissent.id, "layout");
  assert.equal(dissent.position, "Keep two screens");
  assert.equal(dissent.rationale, "Familiar layout");
  assert.equal(dissent.status, "addressed");
  assert.equal(dissent.resolution, "Keep help visible");

  await fails(["set", id, "--status", "accepted", ...scope], /403: Only the owner/, buddy);
  const saved = await run(["set", id, "--status", "accepted", ...scope]);
  assert.match(saved.stdout, /Saved proposal .+\n.+\[accepted, revision 6\] Simplify setup/);
  const list = await run(["list", ...scope]);
  assert.match(list.stdout, /\[accepted, revision 6\] Simplify setup/);
  const shown = await run(["show", id, ...scope], buddy);
  assert.match(shown.stdout, /Today: Two screens\n +Proposed: One screen/);
  assert.match(shown.stdout, /Assumption time \[verified\] Setup is faster/);
  assert.match(shown.stdout, /Dissent layout \[addressed\] Keep two screens/);
  const doc = await json(["list", ...scope]);
  const result = await json(["show", id, ...scope]);
  assert.equal(result.laneId, "ui");
  assert.deepEqual(doc.proposals, [result.proposal]);
});

test("proposal CLI reports bad usage and API errors on stderr", async () => {
  await fails(["bogus"], /usage: vs proposal/);
  await fails(["show"], /needs a proposal id/);
  await fails(["list", "extra"], /unexpected arguments/);
  await fails(["set", "--summary", "--json"], /--summary needs a value/);
  await fails(["show", "absent", "--title", "Unused"], /--title is not supported/);
  await fails(["set", "--title", "Bad status", "--status", "invalid", ...scope], /400: Invalid proposal status/);
  await fails(["show", "absent", ...scope], /404: Unknown proposal id/);
  const dir = laneArtifactDir("alpha", "art", root);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "PROPOSALS.json"), "{");
  await fails(["list", "--lane", "art", "--team", "alpha", "--json"], /409: Cannot read PROPOSALS.json/);
});

test("proposal list on the hub stays lane-scoped", async () => {
  const hub = ["--lane", "alpha", "--team", "alpha"];
  await json(["set", "hub-draft", "--title", "Hub draft", ...hub]);
  await json(["set", "feature-draft", "--title", "Feature draft", ...scope]);
  const result = await json(["list", ...hub]);
  assert.equal(result.scope, undefined);
  assert.equal(result.laneId, "alpha");
  assert.deepEqual(result.proposals.map(p => p.id), ["hub-draft"]);
});

test("proposal CLI lets the Squad Overlord read and write another registered lane via --lane", async () => {
  const overlord = { VS_AGENT_ID: "hub", VS_AGENT_TOKEN: "good" };
  const { proposal } = await json(["set", "overlord-cli", "--title", "From hub", "--lane", "design"], overlord);
  assert.equal(proposal.id, "overlord-cli");
  assert.deepEqual(proposal.author, { id: "hub", kind: "agent", role: "lead" });
  const listed = await json(["list", "--lane", "ui"], overlord);
  assert.equal(listed.laneId, "ui");
  assert.ok(listed.proposals.some(p => p.id === "overlord-cli"));
  await fails(["set", "overlord-cli", "--status", "accepted", "--lane", "ui"], /403: Only the owner/, overlord);
  await fails(["set", "bad-lane", "--title", "Nope", "--lane", "nonexistent"], /403:/, overlord);
});
