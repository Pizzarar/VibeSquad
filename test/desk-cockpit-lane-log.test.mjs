import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { createVibesquadMiddleware } from "../server/vibesquad-api.mjs";

test("read-only Desk activity keeps exact lane entries beyond the busy Squad tail", async t => {
  const team = join(process.env.VIBESQUAD_HOME, "teams", "vibesquad");
  mkdirSync(team, { recursive: true });
  const decision = { lane: "desk", type: "decision", text: "Use the full Try panel" };
  const newerDecision = { ...decision, text: "Keep the activity feed scrollable" };
  const metrics = Array.from({ length: 150 }, (_, index) => ({
    lane: "desk", type: "metric", text: `Metric ${index}`,
  }));
  const siblings = Array.from({ length: 250 }, (_, index) => ({
    lane: index % 2 ? "desk-preview" : "bk-d-t2",
    type: "metric",
    text: "Sibling lane activity",
  }));
  writeFileSync(join(team, "log.jsonl"), [
    decision, ...siblings, newerDecision, ...metrics, ...siblings, { text: "Unscoped" }, "{bad json",
  ].map(row => typeof row === "string" ? row : JSON.stringify(row)).join("\n"));

  const api = createVibesquadMiddleware();
  const server = createServer((req, res) => api(req, res, () => res.writeHead(404).end()));
  t.after(() => new Promise(resolve => server.close(resolve)));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}/__vibesquad/log?team=vibesquad`;
  const read = async (suffix = "") => {
    const response = await fetch(url + suffix);
    assert.equal(response.status, 200);
    return response.json();
  };

  assert.deepEqual(await read("&lane=desk"), metrics.slice(-40));
  assert.deepEqual(await read("&lane=desk&excludeMetrics=0"), metrics.slice(-40));
  assert.deepEqual(await read("&lane=desk&excludeMetrics=1"), [decision, newerDecision]);
  assert.deepEqual(await read("&excludeMetrics=1"), [decision, newerDecision, { text: "Unscoped" }]);
  assert.deepEqual(await read("&lane=missing&excludeMetrics=1"), []);
  assert.deepEqual(await read("&lane=missing"), []);
  assert.equal((await read()).length, 99);
  assert.deepEqual(await read("&lane="), await read());
  assert.equal((await read()).some(row => row.lane === "desk"), false);
});
