import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import test from "node:test";
import { callTool } from "../server/mcp/tools.mjs";

test("vs who lead and MCP status agree on a running successor and a lost lead", async (t) => {
  writeFileSync(join(process.env.VIBESQUAD_HOME, "teams.json"), JSON.stringify({
    teams: [{ id: "vibesquad", name: "VibeSquad", lanes: [{ id: "vibesquad", name: "VibeSquad" }] }],
  }));
  const lead = {
    id: "rn-successor",
    title: "★ Vs2",
    labels: { team: "vibesquad", lane: "vibesquad", role: "lead", ord: "2" },
    status: "running",
    updatedAt: new Date().toISOString(),
    lost: true,
    resumable: true,
  };
  const formerLead = {
    ...lead,
    id: "rn-former",
    title: "(old) ★ Vs1",
    labels: { ...lead.labels, role: "former-lead", ord: "1" },
  };
  // Inject the contradictory snapshot at the CLI roster boundary. The runner's normal
  // projection derives both fields from the same raw status.
  const backendUrl = new URL("../server/backend/index.mjs", import.meta.url).href;
  const cliUrl = new URL("../cli/vs.mjs", import.meta.url).href;
  const fixture = new URL("data:text/javascript," + encodeURIComponent(`
    export * from ${JSON.stringify(backendUrl)};
    export let listRunnerAgentsLive;
    export function setRoster(fn) { listRunnerAgentsLive = fn; }
  `));
  const { setRoster } = await import(fixture.href);
  setRoster(async () => [formerLead, lead]);
  const hook = registerHooks({
    resolve(specifier, context, next) {
      const result = next(specifier, context);
      return result.url === backendUrl && context.parentURL === cliUrl
        ? { url: fixture.href, shortCircuit: true }
        : result;
    },
  });
  let main;
  try {
    ({ main } = await import(cliUrl));
  } finally {
    hook.deregister();
  }

  const ctx = { withBackend: (_target, run) => run({ fetchAgent: async () => ({ agent: lead }) }) };
  for (const [raw, expected] of [["running", "running"], ["closed", "lost"]]) {
    await t.test(expected, async (t) => {
      lead.status = raw;
      const stdout = t.mock.method(process.stdout, "write", () => true);
      const code = await main(["who", "lead", "--team", "vibesquad", "--lane", "vibesquad", "--json"]);
      const output = stdout.mock.calls.map(({ arguments: [chunk] }) => chunk).join("");
      stdout.mock.restore();
      assert.equal(code, 0, output);
      const cli = JSON.parse(output);
      const mcp = await callTool(ctx, "status", { id: lead.id });
      assert.deepEqual(
        [cli.entries.map(({ id, status }) => ({ id, status })), mcp.status],
        [[{ id: lead.id, status: expected }], expected],
      );
    });
  }

  const cases = [
    ["missing status with a stale lost flag", { lost: true }, "unknown", true],
    ["explicit unknown status with a stale exited flag", { status: "unknown", exited: true }, "unknown", true],
    ["idle with stale terminal flags", { status: "idle", lost: true, exited: true }, "idle", true],
    ["closed with exit detail", { status: "closed", exited: true, resumable: false }, "exited", false],
    ["closed without terminal detail", { status: "closed", resumable: false }, "closed", false],
    ["archived with stale running status", { status: "running", archivedAt: lead.updatedAt, lost: true }, "archived", false],
  ];

  for (const [name, fields, expected, visible] of cases) {
    await t.test(name, async (t) => {
      // A retired predecessor can still be running. It must not fill a vacant lead seat.
      const predecessor = { ...formerLead, status: "running", lost: false };
      const { id, title, labels, updatedAt } = lead;
      const agent = { id, title, labels, updatedAt, ...fields };
      setRoster(async () => [predecessor, agent]);

      const stdout = t.mock.method(process.stdout, "write", () => true);
      const runCli = async (...args) => {
        stdout.mock.resetCalls();
        const code = await main([...args, "--team", "vibesquad", "--lane", "vibesquad", "--json"]);
        const output = stdout.mock.calls.map(({ arguments: [chunk] }) => chunk).join("");
        return { code, result: JSON.parse(output) };
      };
      const who = await runCli("who", "lead");
      const whoami = await runCli("whoami");
      stdout.mock.restore();

      const expectedLead = { id, status: expected };
      assert.equal(who.code, visible ? 0 : 1);
      assert.equal(who.result.status, visible ? "ok" : "none");
      assert.deepEqual(who.result.entries.map(({ id, status }) => ({ id, status })), visible ? [expectedLead] : []);
      assert.equal(whoami.code, 0);
      const current = whoami.result.currentLead;
      assert.deepEqual(current && { id: current.id, status: current.status }, visible ? expectedLead : null);

      const statusCtx = { withBackend: (_target, run) => run({ fetchAgent: async () => ({ agent }) }) };
      assert.equal((await callTool(statusCtx, "status", { id })).status, expected);
    });
  }
});

test("MCP list and list_agents agree with status for a replaced lead", async (t) => {
  const labels = { team: "vibesquad", lane: "vibesquad", role: "former-lead" };
  const formerLead = { id: "rn-former", title: "(old) ★ Vs1", labels, status: "closed", lost: true };
  const successor = {
    id: "rn-successor",
    title: "★ Vs2",
    labels: { ...labels, role: "lead" },
    status: "running",
    lost: true,
  };
  const agents = [formerLead, successor];
  const backend = {
    fetchAgents: async () => agents.map((agent) => ({ agent })),
    fetchAgent: async (id) => ({ agent: agents.find((agent) => agent.id === id) }),
  };
  const ctx = {
    identity: { team: labels.team, lane: labels.lane },
    withBackend: (_target, run) => run(backend),
  };

  for (const tool of ["list", "list_agents"]) {
    await t.test(tool, async () => {
      const result = await callTool(ctx, tool);
      const listed = Array.isArray(result) ? result : result.agents;
      const statuses = await Promise.all(agents.map(({ id }) => callTool(ctx, "status", { id })));
      assert.deepEqual(statuses.map(({ status }) => status), ["lost", "running"]);
      assert.deepEqual(
        listed.map(({ id, status }) => ({ id, status })),
        statuses.map(({ id, status }) => ({ id, status })),
      );
    });
  }
});
