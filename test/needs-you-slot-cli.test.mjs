import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createServer } from "node:http";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { NEEDS_YOU_GATE_WARNING } from "../server/needs-you-fields.mjs";

const cli = fileURLToPath(new URL("../cli/vs.mjs", import.meta.url));
const exec = promisify(execFile);
const prior = "ny-11111111111111111111";
const older = "nl-22222222222222222222";
const decisionId = "ny-33333333333333333333";
const requests = [];
const server = createServer(async (req, res) => {
  let text = "";
  for await (const chunk of req) text += chunk;
  const entry = JSON.parse(text || "{}");
  requests.push({ method: req.method, url: req.url, agent: req.headers["x-vs-agent-id"], entry });
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({
    ok: true,
    entry,
    decisionId,
    ...(entry.replaces ? { warnings: [`${prior} stayed open: close denied`, `${older} stayed open: answer in flight`] } : {}),
  }));
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
after(() => new Promise((resolve) => server.close(resolve)));

function run(...args) {
  return exec(process.execPath, [cli, ...args], {
    cwd: process.env.VIBESQUAD_HOME,
    env: {
      ...process.env,
      VIBESQUAD_PORT: String(server.address().port),
      VS_AGENT_ID: "test-lead",
      VS_AGENT_TOKEN: "fake-token",
      VS_TEAM: "vibesquad",
      VS_LANE: "art",
      VS_ROLE: "lead",
    },
    timeout: 10_000,
  });
}

test("needs-you posts the slot and replacement as fields in one append and prints every server warning", async () => {
  const { stdout, stderr } = await run(
    "log", "needs-you", "Ship this version?", "--slot=push.v2_beta", "--replaces", prior, "--lean", "Ship",
  );
  assert.deepEqual(requests.splice(0), [{
    method: "POST",
    url: "/__vibesquad/vs-log",
    agent: "test-lead",
    entry: {
      teamId: "vibesquad",
      laneId: "art",
      agent: "test-lead",
      type: "needs-you",
      text: "Ship this version?",
      refs: [],
      summary: "Ship this version?",
      do: "Ship",
      gate: "none",
      slot: "push.v2_beta",
      replaces: prior,
    },
  }]);
  assert.equal(JSON.parse(stdout).decisionId, decisionId);
  assert.match(stderr, new RegExp(`decision id: ${decisionId}`));
  assert.deepEqual(stderr.split("\n").filter((line) => line.startsWith("warning: ")), [
    `warning: ${NEEDS_YOU_GATE_WARNING} (logged anyway)`,
    `warning: ${prior} stayed open: close denied`,
    `warning: ${older} stayed open: answer in flight`,
  ]);
});

test("needs-you accepts either option independently and help describes both", async () => {
  const slot = await run("log", "needs-you", "Same slot?", "--gate", "public-outward", "--slot", "push-ask");
  const replacement = await run("log", "needs-you", "Replace this?", "--replaces", older);
  const [slotted, replaced] = requests.splice(0);
  assert.doesNotMatch(slot.stderr, /warning:/);
  assert.match(replacement.stderr, /warning:.*hard gates only/);
  assert.equal(JSON.parse(replacement.stdout).decisionId, decisionId);
  assert.equal(slotted.entry.gate, "public-outward");
  assert.equal(slotted.entry.slot, "push-ask");
  assert.equal("replaces" in slotted.entry, false);
  assert.equal(replaced.entry.gate, "none");
  assert.equal(replaced.entry.replaces, older);
  assert.equal("slot" in replaced.entry, false);
  const help = (await run("--help")).stdout;
  assert.match(help, /--slot <key>/);
  assert.match(help, /--replaces <id>/);
});

test("invalid needs-you options are rejected before any append", async () => {
  for (const [args, message] of [
    [["needs-you", "ask", "--slot="], /--slot/],
    [["needs-you", "ask", "--slot", "Upper/case"], /--slot/],
    [["needs-you", "ask", "--slot", "a".repeat(65)], /--slot/],
    [["needs-you", "ask", "--slot", "--replaces", prior], /--slot needs a value/],
    [["needs-you", "ask", "--replaces", "last"], /--replaces needs a Decision Desk id/],
    [["needs-you", "ask", "--replaces"], /--replaces needs a value/],
    [["decision", "text", "--slot", "push"], /apply to needs-you entries only/],
  ]) {
    await assert.rejects(run("log", ...args), (err) => {
      assert.equal(err.code, 1);
      assert.match(err.stderr, message);
      return true;
    });
  }
  assert.deepEqual(requests, []);
});
