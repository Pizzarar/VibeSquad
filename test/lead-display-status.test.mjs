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
