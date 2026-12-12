import "./setup/hermetic.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { performance } from "node:perf_hooks";
import { PassThrough } from "node:stream";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { maskCommandSecrets } from "../runner/mask-cmd.mjs";
import { Runner, criticalToolCommand } from "../runner/runner.mjs";
import { createServer as createRunnerServer } from "../runner/server.mjs";
import { createClaudeAdapter } from "../runner/adapters/claude.mjs";
import { createAcpAdapter } from "../runner/adapters/acp.mjs";
import { reapCmdText } from "../runner/reap.mjs";
import { planDetached } from "../runner/detached.mjs";
import { blockingLines, drainGuardMessage, heldCmdRedacted } from "../server/restart-coord.mjs";
import { heldByLead } from "../server/restart-request.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "vs-maskheld-"));
const until = async (fn, ms = 3000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error("timeout waiting for condition");
};

test("idea-1431: maskCommandSecrets masks headers, unambiguous flags, env vars, URLs, and token prefixes", () => {
  // Authorization headers
  assert.equal(
    maskCommandSecrets('git -c http.extraHeader="Authorization: Bearer ghp_abc123456" push origin main'),
    'git -c http.extraHeader="Authorization: Bearer ***" push origin main',
  );
  assert.equal(
    maskCommandSecrets('curl -H "Authorization: token tok_999" https://api.github.com/user'), // gitleaks:allow fake token: masking test input
    'curl -H "Authorization: token ***" https://api.github.com/user',
  );
  assert.equal(
    maskCommandSecrets("curl -H 'authorization: Basic dXNlcjpwYXNz' https://example.com"),
    "curl -H 'authorization: Basic ***' https://example.com",
  );

  // Unambiguous secret flags
  assert.equal(maskCommandSecrets("mysql -u root --password=hunter2 db"), "mysql -u root --password=*** db");
  assert.equal(maskCommandSecrets("mysql -u root --password hunter2 db"), "mysql -u root --password *** db");
  assert.equal(maskCommandSecrets('mysql --password="my secret" db'), "mysql --password=*** db");
  assert.equal(maskCommandSecrets("cli --token=tok123 --api-key k999 --secret=s1"), "cli --token=*** --api-key *** --secret=***");

  // URL userinfo & env vars
  assert.equal(
    maskCommandSecrets("git push https://x-access-token:ghp_SECRET123@github.com/org/repo.git main"),
    "git push https://***@github.com/org/repo.git main",
  );
  assert.equal(
    maskCommandSecrets('GH_TOKEN=ghp_AAA111 API_KEY=k999 MY_SECRET="s 1" DB_PASSWORD=hunter2 gh pr view'),
    "GH_TOKEN=*** API_KEY=*** MY_SECRET=*** DB_PASSWORD=*** gh pr view",
  );

  // Bare token prefixes backstop
  assert.equal(maskCommandSecrets("echo ghp_1234567890abcdef"), "echo ***");
  assert.equal(maskCommandSecrets("echo gho_abcdef1234567890"), "echo ***");
  assert.equal(maskCommandSecrets("echo github_pat_11AAABBBCCC"), "echo ***");
  assert.equal(maskCommandSecrets("echo sk-proj-abcdef1234567890"), "echo ***");
  assert.equal(maskCommandSecrets("echo xoxb-123-456-abcdef"), "echo ***");
  assert.equal(maskCommandSecrets("echo xoxp-123-456-abcdef"), "echo ***");
});

test("idea-1431: maskCommandSecrets leaves non-secret commands byte-identical (no over-masking)", () => {
  const safe = [
    "git push origin main",
    "cat ~/.ssh/known_hosts",
    "security unlock-keychain --keychain login",
    "security unlock-keychain --keychain=login",
    "docker login --password-stdin",
    "tool --password-file /etc/creds --password --verbose",
    "mkdir -p /tmp/build && ssh -p 2222 user@host",
    "cat runner/mask-cmd.mjs",
    "echo disk-1234567890 task-1234567890 my-sk-1234567890",
    "ls /path/to/my_key=1",
    "curl -H 'Accept: application/json' https://api.example.com",
  ];
  for (const cmd of safe) {
    assert.equal(maskCommandSecrets(cmd), cmd, `should be byte-identical: ${cmd}`);
  }
});

test("idea-1431: /health heldWork and runner park-held/detached logs mask inline secrets", async (t) => {
  const dir = tmp();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let nextPid = 50000;
  const workByPid = new Map();
  const emits = new Map();
  const pidOf = new Map();
  const adapter = {
    canPark: true,
    start({ id, emit }) {
      const pid = ++nextPid;
      emits.set(id, emit);
      pidOf.set(id, pid);
      return { pid, send() { emit("status", { status: "running" }); }, cancel() {}, kill() {} };
    },
  };
  const detachedCmd = 'git -c http.extraHeader="Authorization: Bearer ghp_DETACHED999" push origin main';
  const detachedProbe = {
    scan: async () => [{ root: 61001, pids: [61001], agentId: "rn-det", cmd: detachedCmd, createdMs: Date.now() }],
    kill: async (items) => ({ killed: items, skipped: [] }),
  };
  const runner = new Runner({
    dir,
    adapters: { claude: adapter },
    parkGraceMs: 0,
    parkHoldPollMs: 40,
    bgProbe: async (pid) => workByPid.get(pid) ?? [],
    pidAlive: (pid) => [...workByPid.values()].flat().some((w) => w.pid === pid),
    detachedProbe,
  });
  const srv = createRunnerServer(runner, { token: "t0k", hash: "h" });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;
  t.after(async () => {
    await new Promise((r) => srv.close(r));
    runner.shutdown();
  });

  const id = runner.create({ provider: "claude", cwd: dir, title: "worker", prompt: "go" });
  emits.get(id)("session", { sessionId: `s-${id}` });
  const secretCmd = 'GH_TOKEN=ghp_HELDSECRET123 curl -H "Authorization: Bearer sk-live-9876543210" https://api.example.com'; // gitleaks:allow fake tokens: masking test input
  workByPid.set(pidOf.get(id), [{ pid: 55101, name: "bash", cmd: secretCmd, createdMs: Date.now() - 5000 }]);
  emits.get(id)("turn_done", {});
  emits.get(id)("status", { status: "idle" });

  await until(() => runner.timeline(id).some((e) => e.type === "park-held"));

  // /health heldWork must be masked
  const hb = await fetch(`http://127.0.0.1:${port}/health`, { headers: { authorization: "Bearer t0k" } }).then((r) => r.json());
  assert.equal(hb.held, 1);
  const heldCmd = hb.heldWork[id][0].cmd;
  assert.ok(!heldCmd.includes("ghp_HELDSECRET123"), `raw token leaked in /health heldWork: ${heldCmd}`);
  assert.ok(!heldCmd.includes("sk-live-9876543210"), `raw bearer leaked in /health heldWork: ${heldCmd}`);
  assert.match(heldCmd, /GH_TOKEN=\*\*\*/);
  assert.match(heldCmd, /Authorization: Bearer \*\*\*/);

  // park-held log entry must also be masked
  const parkHeld = runner.timeline(id).find((e) => e.type === "park-held");
  assert.ok(!JSON.stringify(parkHeld).includes("ghp_HELDSECRET123"));
  assert.ok(!JSON.stringify(parkHeld).includes("sk-live-9876543210"));

  // Detached scan + refused notice must mask cmd
  runner.tokensById.set(id, "tok-det");
  runner._tokenAt.set(id, Date.now() - 10_000);
  const scanRes = await runner.scanDetached({ why: "drain" });
  assert.equal(scanRes.found.length, 1);
  assert.ok(!scanRes.found[0].cmd.includes("ghp_DETACHED999"));
  assert.match(scanRes.found[0].cmd, /Authorization: Bearer \*\*\*/);
});

test("idea-1431: restart-coord (heldCmdRedacted, blockingLines, stillHeldLine) and restart-request (heldByLead) mask secrets as server-side belt", () => {
  const rawCmd = 'git -c http.extraHeader="Authorization: Bearer ghp_SERVERBELT123" push https://user:secretpass@github.com/org/repo.git';

  // heldCmdRedacted
  const redacted = heldCmdRedacted(rawCmd);
  assert.ok(!redacted.includes("ghp_SERVERBELT123"));
  assert.ok(!redacted.includes("secretpass"));
  assert.match(redacted, /Authorization: Bearer \*\*\*/);
  assert.match(redacted, /https:\/\/\*\*\*@github\.com/);

  // blockingLines
  const lines = blockingLines(["rn-w1"], {
    owners: { "rn-w1": { agentId: "rn-w1", title: "worker", team: "t1", lane: "l1", role: "worker", state: "live" } },
    heldWork: { "rn-w1": [{ pid: 9001, name: "bash", cmd: rawCmd, createdMs: Date.now() - 60_000 }] },
  });
  assert.equal(lines.length, 1);
  assert.ok(!lines[0].includes("ghp_SERVERBELT123"));
  assert.ok(!lines[0].includes("secretpass"));

  // drainGuardMessage -> stillHeldLine
  const guardMsg = drainGuardMessage({
    deferral: { finishedAt: new Date().toISOString(), file: "restart-1.json" },
    pending: [{
      team: "t1",
      lane: "l1",
      leadId: "rn-lead",
      leadTitle: "Lead",
      heldAgents: ["rn-w1"],
      stillHeld: ["rn-w1"],
      drainedButHeld: true,
      heldWork: { "rn-w1": [{ pid: 9001, name: "bash", cmd: rawCmd }] },
    }],
  });
  assert.ok(!guardMsg.includes("ghp_SERVERBELT123"), `stillHeldLine leaked bearer token: ${guardMsg}`);
  assert.ok(!guardMsg.includes("secretpass"), `stillHeldLine leaked URL password: ${guardMsg}`);
  assert.match(guardMsg, /pid 9001:/);

  // heldByLead in restart-request.mjs
  const grouped = heldByLead(
    { ids: ["rn-w1"], work: { "rn-w1": [{ pid: 9001, name: "bash", cmd: rawCmd }] } },
    [
      { id: "rn-lead", title: "Lead", status: "idle", labels: { team: "t1", lane: "l1", role: "lead" } },
      { id: "rn-w1", title: "Worker", status: "idle", labels: { team: "t1", lane: "l1", role: "worker", "vs.parent": "rn-lead" } },
    ],
    [{ id: "t1", name: "T1", lanes: [{ id: "l1", name: "L1" }] }],
  );
  const leadCmd = grouped.byLead["rn-lead"][0].work[0].cmd;
  assert.ok(!leadCmd.includes("ghp_SERVERBELT123"));
  assert.ok(!leadCmd.includes("secretpass"));
});

test("idea-1431: claude adapter masks Bash tool_use input.command while leaving non-Bash tool input unchanged", async (t) => {
  const root = tmp();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let child;
  const spawnImpl = () => {
    child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => child.emit("exit", null, "SIGTERM");
    return child;
  };
  const events = [];
  const adapter = createClaudeAdapter({ spawnImpl, command: process.execPath, mcp: false, promptsDir: path.join(root, "prompts") });
  adapter.start({
    id: "rn-claude-mask",
    cwd: root,
    env: {},
    emit: (type, data) => events.push({ type, ...data }),
    onExit() {},
  });

  const bashCall = {
    type: "assistant",
    message: {
      content: [
        {
          type: "tool_use",
          id: "tu-bash",
          name: "Bash",
          input: {
            command: 'curl -H "Authorization: Bearer ghp_CLAUDELEAK99" https://api.github.com --token=tok_abc', // gitleaks:allow fake tokens: masking test input
            description: "Fetch repo metadata",
          },
        },
        {
          type: "tool_use",
          id: "tu-edit",
          name: "Edit",
          input: {
            file_path: "/tmp/example.mjs",
            old_string: "const x = 'GH_TOKEN=ghp_LITERAL_IN_CODE';",
            new_string: "const x = 'GH_TOKEN=ghp_UPDATED_IN_CODE';",
          },
        },
      ],
    },
  };
  child.stdout.write(JSON.stringify(bashCall) + "\n");
  await new Promise((r) => setTimeout(r, 30));

  const bashEvt = events.find((e) => e.type === "tool" && e.id === "tu-bash");
  assert.ok(bashEvt, "Bash tool event emitted");
  assert.equal(
    bashEvt.input.command,
    'curl -H "Authorization: Bearer ***" https://api.github.com --token=***',
  );
  assert.equal(bashEvt.input.description, "Fetch repo metadata");

  const editEvt = events.find((e) => e.type === "tool" && e.id === "tu-edit");
  assert.ok(editEvt, "Edit tool event emitted");
  assert.deepEqual(editEvt.input, bashCall.message.content[1].input, "non-Bash tool input must remain unchanged");
});

test("idea-1431 M2: maskCommandSecrets is linear on 200k inputs (URL and all other regexes < 200 ms)", () => {
  const cases = [
    {
      label: "URL userinfo after 200k alnum run",
      input: `${"a".repeat(200_000)} https://user:fake_secret_pw@example.com/org/repo.git`,
      expectMasked: "https://***@example.com/org/repo.git",
      forbid: "fake_secret_pw",
    },
    {
      label: "Authorization header after 200k spaces",
      input: `Authorization${" ".repeat(200_000)}Authorization: Bearer fake_bearer_tok`,
      expectMasked: "Authorization: Bearer ***",
      forbid: "fake_bearer_tok",
    },
    {
      label: "Env var after 200k uppercase run",
      input: `${"A".repeat(200_000)} MY_API_TOKEN=fake_env_val`,
      expectMasked: "MY_API_TOKEN=***",
      forbid: "fake_env_val",
    },
    {
      label: "Secret flags (= and space) after 200k dashes/spaces",
      input: `${"-- ".repeat(67_000)} --token=fake_eq_val --password fake_sp_val`,
      expectMasked: "--token=*** --password ***",
      forbid: "fake_eq_val",
    },
    {
      label: "Token prefix backstop on 200k input",
      input: `${"x".repeat(200_000)} sk-fake_linear_12345678`,
      expectMasked: " ***",
      forbid: "sk-fake_linear_12345678",
    },
  ];
  for (const c of cases) {
    const t0 = performance.now();
    const out = maskCommandSecrets(c.input);
    const ms = performance.now() - t0;
    assert.ok(ms < 200, `${c.label} took ${ms.toFixed(1)} ms (expected < 200 ms)`);
    assert.ok(!out.includes(c.forbid), `${c.label} leaked ${c.forbid}`);
    assert.ok(out.endsWith(c.expectMasked), `${c.label} did not mask tail`);
  }
});

test("idea-1431 M1: ACP adapter masks execute tool_call title and permission toolName while preserving criticalToolCommand", async (t) => {
  const root = tmp();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let child;
  const spawnImpl = () => {
    child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => child.emit("exit", null, "SIGTERM");
    return child;
  };
  const events = [];
  const adapter = createAcpAdapter({ spawnImpl, provider: "opencode", command: process.execPath, args: [], mcp: false });
  adapter.start({
    cwd: root,
    env: {},
    emit: (type, data) => events.push({ type, ...data }),
    onExit() {},
  });

  const execCall = {
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "acp-exec-1",
        kind: "execute",
        title: "GH_TOKEN=ghp_FAKEACP123 git push https://user:fake_acp_pw@github.com/org/repo.git main",
      },
    },
  };
  const readCall = {
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "acp-read-1",
        kind: "read",
        title: "Read GH_TOKEN=ghp_LITERAL_FILE_NAME",
      },
    },
  };
  const permReq = {
    jsonrpc: "2.0",
    id: 42,
    method: "session/request_permission",
    params: {
      toolCall: {
        toolCallId: "acp-perm-1",
        kind: "execute",
        title: 'curl -H "Authorization: Bearer fake_perm_tok" https://api.example.com', // gitleaks:allow fake token: masking test input
      },
      options: [{ kind: "allow_once", optionId: "allow" }],
    },
  };
  child.stdout.write(JSON.stringify(execCall) + "\n");
  child.stdout.write(JSON.stringify(readCall) + "\n");
  child.stdout.write(JSON.stringify(permReq) + "\n");
  await new Promise((r) => setTimeout(r, 30));

  const execEvt = events.find((e) => e.type === "tool" && e.id === "acp-exec-1");
  assert.ok(execEvt, "execute tool event emitted");
  assert.equal(execEvt.name, "GH_TOKEN=*** git push https://***@github.com/org/repo.git main");
  assert.ok(!execEvt.name.includes("ghp_FAKEACP123"));
  assert.ok(!execEvt.name.includes("fake_acp_pw"));
  assert.equal(
    criticalToolCommand(execEvt),
    "GH_TOKEN=*** git push https://***@github.com/org/repo.git main",
    "criticalToolCommand must still match git push after masking",
  );

  const readEvt = events.find((e) => e.type === "tool" && e.id === "acp-read-1");
  assert.ok(readEvt, "non-execute tool event emitted");
  assert.equal(readEvt.name, "Read GH_TOKEN=ghp_LITERAL_FILE_NAME");

  const permEvt = events.find((e) => e.type === "permission" && e.phase === "request" && e.id === "acp-perm-1");
  assert.ok(permEvt, "permission request event emitted");
  assert.equal(permEvt.toolName, 'curl -H "Authorization: Bearer ***" https://api.example.com');
  assert.ok(!permEvt.toolName.includes("fake_perm_tok"));
});

test("idea-1431 L1: claude adapter masks PowerShell tool_use input.command (case-insensitive)", async (t) => {
  const root = tmp();
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let child;
  const spawnImpl = () => {
    child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.kill = () => child.emit("exit", null, "SIGTERM");
    return child;
  };
  const events = [];
  const adapter = createClaudeAdapter({ spawnImpl, command: process.execPath, mcp: false, promptsDir: path.join(root, "prompts") });
  adapter.start({
    id: "rn-claude-ps",
    cwd: root,
    env: {},
    emit: (type, data) => events.push({ type, ...data }),
    onExit() {},
  });

  const psCall = {
    type: "assistant",
    message: {
      content: [
        {
          type: "tool_use",
          id: "tu-ps",
          name: "PowerShell",
          input: {
            command: "Invoke-RestMethod -Uri https://api.example.com --token fake_ps_secret",
          },
        },
      ],
    },
  };
  child.stdout.write(JSON.stringify(psCall) + "\n");
  await new Promise((r) => setTimeout(r, 30));

  const psEvt = events.find((e) => e.type === "tool" && e.id === "tu-ps");
  assert.ok(psEvt, "PowerShell tool event emitted");
  assert.equal(psEvt.input.command, "Invoke-RestMethod -Uri https://api.example.com --token ***");
  assert.ok(!psEvt.input.command.includes("fake_ps_secret"));
});

test("idea-1431 L2: reapCmdText and planDetached mask secrets BEFORE 160-char truncation", () => {
  // Place `--token FAKE_STRADDLE_SECRET` so `--token` is before the -160 cut and `FAKE_STRADDLE_SECRET` is inside the tail.
  const secret = "FAKE_STRADDLE_SECRET";
  const tailPad = " " + "z".repeat(138);
  const fullCmd = `tool --flag-before --token ${secret}${tailPad}`;
  // Verify the cut actually straddles `--token`: last 160 chars start inside `--token`, keeping `FAKE_STRADDLE_SECRET` whole.
  const rawTail = fullCmd.slice(-160);
  assert.ok(rawTail.includes(secret) && !rawTail.includes("--token"), "test setup: cut must straddle --token");

  const reaped = reapCmdText(fullCmd);
  assert.ok(!reaped.includes(secret), `reapCmdText leaked straddling secret: ${reaped}`);

  const planned = planDetached({
    procs: [{ pid: 9001, ppid: 1, pgid: 9001, createdMs: 1000, name: "tool", cmd: fullCmd }],
    markers: new Map([[9001, { agentId: "rn-a1", tokenSha: "sha-1" }]]),
    agents: new Map([["sha-1", "rn-a1"]]),
  });
  assert.equal(planned.length, 1);
  assert.ok(!planned[0].cmd.includes(secret), `planDetached leaked straddling secret: ${planned[0].cmd}`);
});
