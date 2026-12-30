// idea-1395 B4: `vs remote <host> --gui` CLI flow (cli/remote-gui.mjs) with a fake ssh/scp and a fake approval client.
import "./setup/hermetic.mjs"; // hermetic env for a direct `node --test <file>` run (run-tests.mjs preloads this)
import assert from "node:assert/strict";
import { spawn as nodeSpawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { EXIT_BUSY, EXIT_TIMEOUT, MAX_WIN_CMD_LEN, REMOTE_USAGE, encodePowerShell, parseRemoteArgs, runRemote } from "../cli/remote.mjs";
import {
  EXIT_GUI_CLEANUP,
  EXIT_GUI_NO_SESSION,
  EXIT_GUI_NOT_APPROVED,
  GUI_START_DATE_PS,
  GUI_WRAPPER_PATH,
  buildGuiSpec,
  encodedPs,
  formatGuiMetricLine,
  guiScripts,
  parseGuiResult,
  parseQueryUser,
  quoteWinArg,
} from "../cli/remote-gui.mjs";
import { commandRemote } from "../cli/vs.mjs";

const tmpRoot = mkdtempSync(path.join(tmpdir(), "vs-remote-gui-test-"));
after(() => rmSync(tmpRoot, { recursive: true, force: true }));
let seq = 0;

const writer = () => {
  let buf = "";
  return { write: (c) => { buf += String(c); }, get text() { return buf; } };
};

function fakeChild({ stdout = "", stderr = "", code = 0 }) {
  const c = new EventEmitter();
  c.stdout = new EventEmitter();
  c.stderr = new EventEmitter();
  c.kill = () => {};
  setTimeout(() => {
    if (stdout) c.stdout.emit("data", Buffer.from(stdout));
    if (stderr) c.stderr.emit("data", Buffer.from(stderr));
    c.emit("close", code, null);
  }, 2);
  return c;
}

const decodeStep = (args) => {
  const cmd = String(args[args.length - 1]);
  const b64 = cmd.split("-EncodedCommand ")[1] ?? "";
  const script = Buffer.from(b64, "base64").toString("utf16le");
  return { step: /# vsgui:(\w+)/.exec(script)?.[1] ?? "?", script, cmd };
};

const resultLine = (done, out = "", err = "") =>
  `VSGUI_RESULT ${Buffer.from(JSON.stringify({ done: done ? JSON.stringify(done) : null, stdout: out, stderr: err })).toString("base64")}\n`;

const QUERY_ACTIVE = "VSGUI_USER winuser\n USERNAME              SESSIONNAME        ID  STATE   IDLE TIME  LOGON TIME\n winuser                 rdp-tcp#0           1  Active         11  12/1/2026 5:34 PM\n";

/** A scenario harness. `answers` overrides per-step ssh output; `api` overrides approval statuses. */
function harness({ answers = {}, pollStatuses = ["approved"], requestError, consumeError, onStep, wrapperPath } = {}) {
  const steps = [];
  const scps = [];
  const posts = [];
  const events = [];
  const sshEnvs = [];
  let t = 1_000_000;
  const spawnFn = (bin, args, opts) => {
    if (bin === "scp") {
      scps.push(args);
      events.push(`scp:${scps.length}`);
      const a = typeof answers.scp === "function" ? answers.scp(scps.length, args) : answers.scp;
      if (typeof a === "number") return fakeChild({ code: a });
      return fakeChild(a ?? { code: 0 });
    }
    sshEnvs.push(opts.env);
    const { step, script, cmd } = decodeStep(args);
    steps.push({ step, script, cmd });
    events.push(`ssh:${step}`);
    onStep?.(step);
    const a = answers[step];
    const def = {
      query: { stdout: QUERY_ACTIVE },
      setup: { stdout: "VSGUI_DIR_OK\n" },
      unstage: { stdout: "VSGUI_STAGE_GONE\n" },
      launch: { stdout: /\/query \/tn/.test(script) && !/\/run \/tn/.test(script) ? "VSGUI_CREATE 0\nVSGUI_QUERY 0\n\"\\VS-remote-gui-x\",\"N/A\",\"Ready\"\n" : "VSGUI_CREATE 0\nVSGUI_RUN 0\n" },
      wait: { stdout: resultLine({ exitCode: 0, timedOut: false, secs: 1, shot: "shot.png", killed: 0, error: null }, "hello\n") },
      cleanup: { stdout: "VSGUI_TASK_GONE\n" },
    }[step];
    const r = typeof a === "function" ? a(steps.filter((s) => s.step === step).length) : a;
    return fakeChild(r ?? def ?? { code: 1 });
  };
  let polls = 0;
  const guiApi = {
    post: async (action, body) => {
      posts.push({ action, body });
      events.push(`api:${action}`);
      if (action === "request") {
        if (requestError) throw requestError;
        return { ok: true, rid: "gui-0123456789abcdef", id: "ny-abc", expiresAt: "x" };
      }
      if (action === "poll") return { ok: true, status: pollStatuses[Math.min(polls++, pollStatuses.length - 1)] };
      if (action === "consume") {
        if (consumeError) throw consumeError;
        return { ok: true };
      }
      return { ok: true, status: "cancelled" };
    },
  };
  const home = path.join(tmpRoot, `home-${++seq}`);
  // 0.4.1-beta.1 H1: no built-in host; the harness configures it in <VIBESQUAD_HOME>/remote-hosts.json.
  mkdirSync(home, { recursive: true });
  writeFileSync(path.join(home, "remote-hosts.json"), JSON.stringify({ winbox: { sshHost: "winbox-ssh", max: 1 } }));
  const env = { PATH: process.env.PATH, VS_AGENT_ID: "rn-test1", VIBESQUAD_HOME: home, GH_TOKEN: "ghp_shouldnotpass000000000000000000000" };
  const metrics = [];
  const stdout = writer();
  const stderr = writer();
  const exits = [];
  let sigHandler = null;
  const deps = {
    spawnFn,
    env,
    stdout,
    stderr,
    lockDir: path.join(tmpRoot, `locks-${seq}`),
    pollMs: 5,
    now: () => t,
    logMetric: (m) => metrics.push(m),
    guiDeps: {
      guiApi,
      approvePollMs: 5000,
      ...(wrapperPath !== undefined ? { wrapperPath } : {}),
      sleep: async (ms) => { t += ms; },
      registerSignals: (h) => { sigHandler = h; return () => { sigHandler = null; }; },
      exitFn: (c) => exits.push(c),
    },
  };
  return { deps, steps, scps, posts, events, sshEnvs, metrics, stdout, stderr, exits, home, signal: (s) => sigHandler?.(s), names: () => steps.map((s) => s.step) };
}

const gui = (...rest) => parseRemoteArgs(["winbox", "--gui", ...rest]);

describe("remote --gui helpers", () => {
  test("quoteWinArg follows CommandLineToArgvW rules", () => {
    assert.equal(quoteWinArg("plain"), "plain");
    assert.equal(quoteWinArg("two words"), '"two words"');
    assert.equal(quoteWinArg('a"b'), '"a\\"b"');
    assert.equal(quoteWinArg("C:\\dir with space\\"), '"C:\\dir with space\\\\"');
    assert.equal(quoteWinArg(""), '""');
  });

  test("spec carries only program, quoted args and times", () => {
    const s = buildGuiSpec({ argv: ["game.exe", "--level", "one two"], timeoutSec: 30, screenshotSec: 10 });
    assert.deepEqual(Object.keys(s).sort(), ["args", "exe", "screenshotSec", "timeoutSec"]);
    assert.equal(s.args, '--level "one two"');
  });

  function assertSpecUtf8RoundTrip(t, { candidates, skipReason }) {
    const emojiPath = "C:\\tmp\\📷 shots\\a.png";
    const s = buildGuiSpec({ argv: ["notepad.exe", "café.txt", emojiPath], timeoutSec: 30, screenshotSec: 0 });
    const specJson = JSON.stringify(s);
    assert.equal(JSON.parse(specJson).args, 'café.txt "C:\\tmp\\📷 shots\\a.png"');
    const wrapper = readFileSync(GUI_WRAPPER_PATH, "utf8");
    const specReadMatch = /(\$specJson\s*=\s*\[System\.IO\.File\]::ReadAllText\(\(Join-Path \$dir 'spec\.json'\),\s*\[System\.Text\.UTF8Encoding\]::new\(\$false\)\)\.TrimStart\(\[char\]0xFEFF\)\r?\n\s*\$spec\s*=\s*\$specJson\s*\|\s*ConvertFrom-Json)/.exec(wrapper);
    assert.ok(specReadMatch, "wrapper must read spec.json with explicit UTF-8 encoding and strip any BOM");
    assert.doesNotMatch(wrapper, /Get-Content[^\r\n]*spec\.json/);
    assert.match(wrapper, /FilePath\s*=\s*\[string\]\$spec\.exe/);
    assert.match(wrapper, /if\s*\(\[string\]\$spec\.args\)\s*\{\s*\$sp\.ArgumentList\s*=\s*\[string\]\$spec\.args\s*\}/);

    const bin = candidates.filter(Boolean).find((cand) => {
      const r = spawnSync(cand, ["-NoProfile", "-NonInteractive", "-Command", "1"], { encoding: "utf8" });
      return !r.error && r.status === 0;
    });
    if (!bin) {
      t.skip(skipReason);
      return;
    }
    const specDir = mkdtempSync(path.join(tmpRoot, "spec-utf8-"));
    try {
      const readSnippet = specReadMatch[1];
      const noBom = Buffer.from(specJson, "utf8");
      const withBom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), noBom]);
      for (const [label, buf] of [["no-bom", noBom], ["with-bom", withBom]]) {
        writeFileSync(path.join(specDir, "spec.json"), buf);
        const ps = [
          `$dir = '${specDir.replace(/'/g, "''")}'`,
          readSnippet,
          "[Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes([string]$spec.args)))",
        ].join("\n");
        const r = spawnSync(bin, ["-NoProfile", "-NonInteractive", "-EncodedCommand", encodePowerShell(ps)], { encoding: "utf8" });
        assert.equal(r.status, 0, `${label}: ${r.stderr}`);
        const decoded = Buffer.from(r.stdout.trim(), "base64").toString("utf8");
        assert.equal(decoded, s.args, `${label} must preserve café and emoji surrogate pairs`);
      }
    } finally {
      rmSync(specDir, { recursive: true, force: true });
    }
  }

  test("idea-4050: gui-wrapper reads spec.json explicitly as UTF-8 for café and emoji paths (pwsh, with or without BOM)", (t) => {
    assertSpecUtf8RoundTrip(t, {
      candidates: [process.env.PWSH_BIN, path.join(homedir(), ".local", "bin", "pwsh"), "pwsh"],
      skipReason: "pwsh not installed for live spec.json round-trip",
    });
  });

  test("idea-4050 L1: gui-wrapper reads spec.json explicitly as UTF-8 for café and emoji paths (Windows PowerShell 5.1, with or without BOM)", (t) => {
    assertSpecUtf8RoundTrip(t, {
      candidates: [process.env.POWERSHELL_BIN, "powershell"],
      skipReason: "powershell (Windows PowerShell 5.1) not installed for live spec.json round-trip (checked POWERSHELL_BIN and PATH)",
    });
  });

  test("idea-4050: formatGuiMetricLine emits only host, mode and outcome", () => {
    const line = formatGuiMetricLine({ host: "winbox", mode: "gui", exitCode: 0, outcome: "ok", secs: 1.234 });
    assert.equal(line, "remote: host=winbox mode=gui outcome=ok");
    assert.doesNotMatch(line, /exit=|secs=|cmd=|agent=/);
  });

  test("parseQueryUser needs the user's session Active (rdp or console), not Disc", () => {
    assert.equal(parseQueryUser(QUERY_ACTIVE.replace(/^VSGUI_USER.*\n/, ""), "winuser").active, true);
    assert.equal(parseQueryUser(" USERNAME  SESSIONNAME  ID  STATE\n>winuser     console      1  Active  none  x\n", "WinUser").active, true);
    assert.equal(parseQueryUser(" USERNAME  SESSIONNAME  ID  STATE\n winuser                  2  Disc  none  x\n", "winuser").active, false);
    assert.equal(parseQueryUser(" USERNAME  SESSIONNAME  ID  STATE\n other     console      1  Active  none  x\n", "winuser").active, false);
    assert.equal(parseQueryUser("No User exists for *\n", "winuser").active, false);
  });

  test("every remote step fits the 8100 cap", () => {
    const rel = `vs-scratch\\${"a".repeat(64)}\\gui-0123456789abcdef`;
    const h = "a".repeat(64);
    for (const s of [
      guiScripts.query(),
      guiScripts.setup(rel),
      guiScripts.unstage(rel),
      guiScripts.launch(rel, "VS-remote-gui-0123456789abcdef", { wrapperSha256: h, specSha256: h }),
      guiScripts.launch(rel, "t", { dryRun: true, wrapperSha256: h }),
      guiScripts.wait(rel, 3620),
      guiScripts.cleanup(rel, "VS-remote-gui-0123456789abcdef"),
    ]) {
      assert.ok(encodedPs(s).length <= MAX_WIN_CMD_LEN, `${s.split("\n")[0]} is ${encodedPs(s).length}`);
    }
    assert.match(guiScripts.launch(rel, "T"), /\/sc ONCE \/sd ' \+ \$sd \+ ' \/st 00:00 \/it \/rl LIMITED \/f/);
    assert.doesNotMatch(guiScripts.launch(rel, "T"), /01\/01\/2000/);
    assert.match(guiScripts.cleanup(rel, "T"), /\/delete \/tn T \/f/);
  });

  test("parseGuiResult decodes done.json (with a BOM) and output tails", () => {
    const r = parseGuiResult(`noise\n${resultLine({ exitCode: 3 }, "o", "e").replace(/\n$/, "")}\r\n`);
    assert.equal(r.done.exitCode, 3);
    assert.equal(r.stdout, "o");
    assert.equal(parseGuiResult(resultLine(null)).done, null);
    assert.equal(parseGuiResult("garbage"), null);
  });

  test("parse: --gui keeps argv; --approve-wait/--screenshot need --gui; no --sh/--scratch", () => {
    const o = gui("--timeout", "30", "--screenshot", "10", "--approve-wait", "2m", "--", "notepad.exe", "a b");
    assert.deepEqual(o.argv, ["notepad.exe", "a b"]);
    assert.equal(o.approveWaitSec, 120);
    assert.equal(o.screenshotSec, 10);
    assert.equal(gui("--gui-dry-run", "--", "x.exe").guiDryRun, true);
    assert.throws(() => parseRemoteArgs(["winbox", "--screenshot", "5", "--", "x"]), /need --gui/);
    assert.throws(() => gui("--sh", "--", "x"), /do not apply/);
    assert.throws(() => gui("--approve-wait", "soon", "--", "x"), /duration/);
    assert.throws(() => gui("--"), /missing <program>/);
  });
});

describe("remote --gui flow", () => {
  test("owner says no: exit 77, nothing launched, no task created, staged folder removed", async () => {
    const h = harness({ pollStatuses: ["pending", "denied"] });
    const code = await runRemote(gui("--", "notepad.exe"), h.deps);
    assert.equal(code, EXIT_GUI_NOT_APPROVED);
    assert.deepEqual(h.names(), ["query", "setup", "unstage"]);
    assert.equal(h.scps.length, 1);
    assert.ok(!h.scps[0].some((a) => /spec\.json/.test(a)), "pre-card stage must never copy spec.json");
    assert.ok(!h.posts.some((p) => p.action === "consume"));
    assert.match(h.stderr.text, /not approved \(denied\)/);
  });

  test("no answer within --approve-wait: exit 77, card cancelled, staged folder removed", async () => {
    const h = harness({ pollStatuses: ["pending"] });
    const code = await runRemote(gui("--approve-wait", "30s", "--", "notepad.exe"), h.deps);
    assert.equal(code, EXIT_GUI_NOT_APPROVED);
    assert.deepEqual(h.posts.map((p) => p.action).filter((a) => a !== "poll"), ["request", "cancel"]);
    assert.ok(h.posts.filter((p) => p.action === "poll").length <= 6);
    assert.match(h.stderr.text, /no answer within 30s/);
    assert.deepEqual(h.names(), ["query", "setup", "unstage"]);
  });

  test("idea-4050: success, preflight-fail, session-unavailable and server-refusal paths emit metrics with only host, mode and outcome", async () => {
    const urlArg = "https://example.com/launch?token=querysecret999&sig=abc";
    const emojiArg = "C:\\tmp\\📷 shots\\a.png";
    const forbidden = /exit=|secs=|viewer|arg|querysecret999|example\.com|café|📷|Program Files|cmd=|agent=/;

    const hOk = harness();
    assert.equal(await runRemote(gui("--", "C:\\Program Files\\Viewer\\viewer.exe", urlArg, "café.txt", emojiArg), hOk.deps), 0);
    assert.equal(hOk.metrics.length, 1);
    assert.equal(hOk.metrics[0], "remote: host=winbox mode=gui outcome=ok");
    assert.doesNotMatch(hOk.metrics[0], forbidden);

    const hPreflight = harness({ wrapperPath: path.join(tmpRoot, "does-not-exist-metric-wrapper.ps1") });
    assert.equal(await runRemote(gui("--", "C:\\Program Files\\Viewer\\viewer.exe", urlArg, "café.txt", emojiArg), hPreflight.deps), 1);
    assert.equal(hPreflight.metrics.length, 1);
    assert.equal(hPreflight.metrics[0], "remote: host=winbox mode=gui outcome=preflight-failed");
    assert.doesNotMatch(hPreflight.metrics[0], forbidden);

    const hSession = harness({ answers: { query: { stdout: "VSGUI_USER winuser\nNo User exists for *\n" } } });
    assert.equal(await runRemote(gui("--", "C:\\Program Files\\Viewer\\viewer.exe", urlArg, "café.txt", emojiArg), hSession.deps), EXIT_GUI_NO_SESSION);
    assert.equal(hSession.metrics.length, 1);
    assert.equal(hSession.metrics[0], "remote: host=winbox mode=gui outcome=session-unavailable");
    assert.doesNotMatch(hSession.metrics[0], forbidden);
    assert.notEqual(hPreflight.metrics[0], hSession.metrics[0]);

    const h400 = harness({ requestError: Object.assign(new Error("400: bad argv"), { status: 400 }) });
    assert.equal(await runRemote(gui("--", "C:\\Tools\\app.exe", urlArg), h400.deps), EXIT_GUI_NOT_APPROVED);
    assert.equal(h400.metrics.length, 1);
    assert.equal(h400.metrics[0], "remote: host=winbox mode=gui outcome=refused");
    assert.doesNotMatch(h400.metrics[0], /exit=|secs=|app\.exe|arg|querysecret999|example\.com|Tools|cmd=|agent=/);

    const hDry = harness();
    assert.equal(await runRemote(gui("--gui-dry-run", "--", "C:\\Tools\\secret-tool.exe", urlArg), hDry.deps), 0);
    assert.equal(hDry.metrics.length, 1);
    assert.equal(hDry.metrics[0], "remote: host=winbox mode=gui-dry outcome=ok");
    assert.doesNotMatch(hDry.metrics[0], /exit=|secs=|secret-tool|arg|querysecret999|example\.com|Tools|cmd=|agent=/);
  });

  test("card cannot be posted (429 / server down): exit 77, nothing run, staged folder removed", async () => {
    const h = harness({ requestError: Object.assign(new Error("429: this agent already has an open gui approval card"), { status: 429 }) });
    assert.equal(await runRemote(gui("--", "notepad.exe"), h.deps), EXIT_GUI_NOT_APPROVED);
    assert.deepEqual(h.names(), ["query", "setup", "unstage"]);
  });

  test("owner not logged in: exit 78 before staging or any card", async () => {
    const h = harness({ answers: { query: { stdout: "VSGUI_USER winuser\nNo User exists for *\n" } } });
    assert.equal(await runRemote(gui("--", "notepad.exe"), h.deps), EXIT_GUI_NO_SESSION);
    assert.equal(h.posts.length, 0);
    assert.equal(h.scps.length, 0);
    assert.match(h.stderr.text, /owner not logged in/);
  });

  test("owner left between approval and run: exit 78 after consume, no task, staged folder removed", async () => {
    const h = harness({ answers: { query: (n) => ({ stdout: n === 1 ? QUERY_ACTIVE : "VSGUI_USER winuser\n winuser   2  Disc  none x\n" }) } });
    assert.equal(await runRemote(gui("--", "notepad.exe"), h.deps), EXIT_GUI_NO_SESSION);
    assert.deepEqual(h.names(), ["query", "setup", "query", "unstage"]);
    assert.deepEqual(h.metrics, ["remote: host=winbox mode=gui outcome=session-unavailable"]);
  });

  test("consume refused (409 binding/expiry): exit 77, nothing launched, staged folder removed", async () => {
    const h = harness({ consumeError: Object.assign(new Error("409: gui approval is expired"), { status: 409 }) });
    assert.equal(await runRemote(gui("--", "notepad.exe"), h.deps), EXIT_GUI_NOT_APPROVED);
    assert.deepEqual(h.names(), ["query", "setup", "unstage"]);
  });

  test("approved: pre-stage wrapper before card, consume, re-upload wrapper+spec, hash-checked launch, screenshot, cleanup", async () => {
    const h = harness();
    const code = await runRemote(gui("--timeout", "30", "--screenshot", "10", "--", "notepad.exe", "--token=supersecretvalue123"), h.deps);
    assert.equal(code, 0, h.stderr.text);
    assert.deepEqual(h.names(), ["query", "setup", "query", "launch", "wait", "cleanup"]);
    assert.deepEqual(h.events, [
      "ssh:query",
      "ssh:setup",
      "scp:1",
      "api:request",
      "api:poll",
      "api:consume",
      "ssh:query",
      "scp:2",
      "ssh:launch",
      "ssh:wait",
      "scp:3",
      "ssh:cleanup",
    ]);
    const req = h.posts.find((p) => p.action === "request").body;
    const con = h.posts.find((p) => p.action === "consume").body;
    assert.deepEqual({ ...con, id: undefined }, { ...req, id: undefined });
    assert.equal(con.id, "gui-0123456789abcdef");
    assert.deepEqual(req.argv, ["notepad.exe", "--token=supersecretvalue123"]);
    // ordering: pre-card scp copies wrapper only; post-consume scp copies wrapper + spec.json; launch verifies both hashes
    assert.ok(!h.scps[0].some((a) => /spec\.json/.test(a)), "pre-card scp must not upload spec.json");
    assert.ok(h.scps[1].some((a) => /spec\.json/.test(a)), "post-consume scp uploads spec.json");
    assert.ok(h.scps[1].some((a) => /gui-wrapper\.ps1/.test(a)), "post-consume scp refreshes gui-wrapper.ps1");
    const launchScript = h.steps.find((s) => s.step === "launch").script;
    assert.match(launchScript, /VS-remote-gui-0123456789abcdef/);
    assert.match(launchScript, /\/run \/tn VS-remote-gui-0123456789abcdef/);
    assert.match(launchScript, /Get-FileHash -Algorithm SHA256.*gui-wrapper\.ps1/);
    assert.match(launchScript, /Get-FileHash -Algorithm SHA256.*spec\.json/);
    assert.equal(h.scps.length, 3);
    const png = path.join(h.home, "scratch", "remote-gui", "rn-test1", "gui-0123456789abcdef", "shot.png");
    assert.equal(h.scps[2][h.scps[2].length - 1], png);
    assert.match(h.stdout.text, new RegExp(`screenshot: ${png.replace(/[.\\]/g, "\\$&")}`));
    assert.match(h.stdout.text, /hello/);
    const spec = JSON.parse(readFileSync(path.join(path.dirname(png), "spec.json"), "utf8"));
    assert.deepEqual(Object.keys(spec).sort(), ["args", "exe", "screenshotSec", "timeoutSec"]);
    for (const e of h.sshEnvs) assert.equal(e.GH_TOKEN, undefined); // no env passthrough
    assert.equal(h.metrics.length, 1);
    assert.equal(h.metrics[0], "remote: host=winbox mode=gui outcome=ok");
    assert.doesNotMatch(h.metrics[0], /exit=|secs=|notepad|supersecretvalue123|cmd=|agent=/);
    assert.ok(!h.posts.some((p) => p.action === "cancel"), "a consumed approval is not cancelled");
  });

  test("idea-3760: missing local wrapper exits 1 before any ssh, scp, or approval card", async () => {
    const h = harness({ wrapperPath: path.join(tmpRoot, "does-not-exist-gui-wrapper.ps1") });
    const code = await runRemote(gui("--", "notepad.exe"), h.deps);
    assert.equal(code, 1);
    assert.equal(h.steps.length, 0);
    assert.equal(h.scps.length, 0);
    assert.equal(h.posts.length, 0);
    assert.match(h.stderr.text, /local wrapper missing or unreadable/);
  });

  test("idea-3760: staging failure exits 1 before any card is posted and removes staged folder on scp failure", async () => {
    const hSetup = harness({ answers: { setup: { stdout: "", code: 255 } } });
    assert.equal(await runRemote(gui("--", "notepad.exe"), hSetup.deps), 1);
    assert.equal(hSetup.posts.length, 0);
    assert.equal(hSetup.scps.length, 0);
    assert.deepEqual(hSetup.names(), ["query", "setup", "unstage"]);

    const hScp = harness({ answers: { scp: 255 } });
    assert.equal(await runRemote(gui("--", "notepad.exe"), hScp.deps), 1);
    assert.equal(hScp.posts.length, 0, "no approval card posted when pre-stage scp fails");
    assert.deepEqual(hScp.names(), ["query", "setup", "unstage"]);
  });

  test("idea-3760: hash mismatch at launch refuses to run, cleans up, and emits integrity-failed", async () => {
    const h = harness({ answers: { launch: { stdout: "VSGUI_HASH_MISMATCH wrapper\n", code: 24 } } });
    assert.equal(await runRemote(gui("--", "notepad.exe"), h.deps), 1);
    assert.match(h.stderr.text, /staged file hash mismatch/);
    assert.deepEqual(h.names().slice(-2), ["cleanup", "unstage"]);
    assert.deepEqual(h.metrics, ["remote: host=winbox mode=gui outcome=integrity-failed"]);
  });

  test("idea-4050 M2: cleanup/unstage failure never overwrites a primary failure outcome (exit code still 79)", async () => {
    const h = harness({
      answers: {
        launch: { stdout: "VSGUI_HASH_MISMATCH wrapper\n", code: 24 },
        unstage: { stdout: "VSGUI_STAGE_LEFT\n", code: 31 },
      },
    });
    assert.equal(await runRemote(gui("--", "notepad.exe"), h.deps), EXIT_GUI_CLEANUP);
    assert.deepEqual(h.metrics, ["remote: host=winbox mode=gui outcome=integrity-failed"]);

    const hRefused = harness({
      pollStatuses: ["pending", "denied"],
      answers: { unstage: { stdout: "VSGUI_STAGE_LEFT\n", code: 31 } },
    });
    assert.equal(await runRemote(gui("--", "notepad.exe"), hRefused.deps), EXIT_GUI_CLEANUP);
    assert.deepEqual(hRefused.metrics, ["remote: host=winbox mode=gui outcome=refused"]);

    const hPreflight = harness({
      answers: {
        scp: 255,
        unstage: { stdout: "VSGUI_STAGE_LEFT\n", code: 31 },
      },
    });
    assert.equal(await runRemote(gui("--", "notepad.exe"), hPreflight.deps), EXIT_GUI_CLEANUP);
    assert.deepEqual(hPreflight.metrics, ["remote: host=winbox mode=gui outcome=preflight-failed"]);

    const hFailed = harness({
      answers: {
        wait: { stdout: resultLine({ exitCode: 2, timedOut: false, secs: 1 }) },
        cleanup: { stdout: "VSGUI_TASK_LEFT\n", code: 30 },
      },
    });
    assert.equal(await runRemote(gui("--", "notepad.exe"), hFailed.deps), EXIT_GUI_CLEANUP);
    assert.deepEqual(hFailed.metrics, ["remote: host=winbox mode=gui outcome=failed"]);

    const hTimeout = harness({
      answers: {
        wait: { stdout: resultLine({ exitCode: null, timedOut: true, killed: 1, secs: 30 }) },
        cleanup: { stdout: "VSGUI_TASK_LEFT\n", code: 30 },
      },
    });
    assert.equal(await runRemote(gui("--timeout", "30", "--", "notepad.exe"), hTimeout.deps), EXIT_GUI_CLEANUP);
    assert.deepEqual(hTimeout.metrics, ["remote: host=winbox mode=gui outcome=timeout"]);

    const hSession = harness({
      answers: {
        query: (n) => (n === 1 ? { stdout: QUERY_ACTIVE } : { stdout: "VSGUI_USER winuser\nNo User exists for *\n" }),
        unstage: { stdout: "VSGUI_STAGE_LEFT\n", code: 31 },
      },
    });
    assert.equal(await runRemote(gui("--", "notepad.exe"), hSession.deps), EXIT_GUI_CLEANUP);
    assert.deepEqual(hSession.metrics, ["remote: host=winbox mode=gui outcome=session-unavailable"]);

    const slotPool = await import("../cli/slot-pool.mjs");
    const { ensureTestLockDir } = await import("../cli/fifo-queue.mjs");
    const hBusy = harness({
      answers: { unstage: { stdout: "VSGUI_STAGE_LEFT\n", code: 31 } },
    });
    const paths = slotPool.poolPaths("remote-winbox", ensureTestLockDir(hBusy.deps.lockDir));
    const held = slotPool.tryAcquirePoolSlot(paths, { max: 1, agentId: "other", cmd: "x" });
    assert.ok(held);
    try {
      assert.equal(await runRemote(gui("--wait", "0.05", "--", "notepad.exe"), hBusy.deps), EXIT_GUI_CLEANUP);
      assert.deepEqual(hBusy.metrics, ["remote: host=winbox mode=gui outcome=busy"]);
    } finally {
      slotPool.releasePoolSlot(held);
    }
  });

  test("idea-3760: dismiss (voided) and post-consume scp failure remove staged folder; spec.json is never written before consume", async () => {
    const hDismiss = harness({ pollStatuses: ["pending", "voided"] });
    assert.equal(await runRemote(gui("--", "notepad.exe", "--secret=nope"), hDismiss.deps), EXIT_GUI_NOT_APPROVED);
    assert.deepEqual(hDismiss.names(), ["query", "setup", "unstage"]);
    const scratchDir = path.join(hDismiss.home, "scratch", "remote-gui", "rn-test1");
    assert.equal(existsSync(scratchDir), false, "spec.json dir must not be created before approval is consumed");

    const hPostScp = harness({ answers: { scp: (n) => (n === 2 ? { code: 1 } : { code: 0 }) } });
    assert.equal(await runRemote(gui("--", "notepad.exe"), hPostScp.deps), 1);
    assert.deepEqual(hPostScp.names(), ["query", "setup", "query", "unstage"]);
    assert.ok(!hPostScp.names().includes("launch"));
  });

  test("timeout kill: exit 124 and the task is still deleted", async () => {
    const h = harness({ answers: { wait: { stdout: resultLine({ exitCode: null, timedOut: true, killed: 1, secs: 30 }) } } });
    assert.equal(await runRemote(gui("--timeout", "30", "--", "notepad.exe"), h.deps), EXIT_TIMEOUT);
    assert.equal(h.names().at(-1), "cleanup");
    assert.equal(h.metrics[0], "remote: host=winbox mode=gui outcome=timeout");
  });

  test("create fails / wait gets nothing / scp fails: cleanup runs whenever a task may exist", async () => {
    const h1 = harness({ answers: { launch: { stdout: "VSGUI_CREATE 1\nERROR: access denied\n", code: 22 } } });
    assert.equal(await runRemote(gui("--", "notepad.exe"), h1.deps), 1);
    assert.deepEqual(h1.names().slice(-2), ["cleanup", "unstage"]);
    assert.equal(h1.metrics[0], "remote: host=winbox mode=gui outcome=failed");
    const h2 = harness({ answers: { wait: { stdout: "", code: 255 } } });
    assert.equal(await runRemote(gui("--", "notepad.exe"), h2.deps), 1);
    assert.equal(h2.names().at(-1), "cleanup");
    const h3 = harness({ answers: { launch: { stdout: "", code: 255 } } }); // ssh died mid-create: unknown, so clean up
    assert.equal(await runRemote(gui("--", "notepad.exe"), h3.deps), 1);
    assert.deepEqual(h3.names().slice(-2), ["cleanup", "unstage"]);
    const h4 = harness({ answers: { scp: 1 } }); // never reached schtasks: nothing to delete
    assert.equal(await runRemote(gui("--", "notepad.exe"), h4.deps), 1);
    assert.ok(!h4.names().includes("launch"));
  });

  test("task delete not confirmed after 3 tries: exit 79 with the manual command", async () => {
    const h = harness({ answers: { cleanup: { stdout: "VSGUI_TASK_LEFT\n", code: 30 } } });
    assert.equal(await runRemote(gui("--", "notepad.exe"), h.deps), EXIT_GUI_CLEANUP);
    assert.equal(h.names().filter((s) => s === "cleanup").length, 3);
    assert.match(h.stderr.text, /schtasks \/delete \/tn VS-remote-gui-0123456789abcdef \/f/);
    assert.equal(h.metrics[0], "remote: host=winbox mode=gui outcome=cleanup-failed");
  });

  test("signal while the window is up: the handler deletes the task once, emits interrupted once, and exits 143", async () => {
    let h;
    h = harness({ onStep: (s) => { if (s === "wait") h.signal("SIGTERM"); } });
    await runRemote(gui("--", "notepad.exe"), h.deps);
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(h.exits, [143]);
    assert.equal(h.names().filter((s) => s === "cleanup").length, 1);
    assert.deepEqual(h.metrics, ["remote: host=winbox mode=gui outcome=interrupted"]);
  });

  test("idea-4062: SIGTERM during the metric write records interruption before exit", async () => {
    const h = harness();
    const started = Promise.withResolvers();
    const pending = Promise.withResolvers();
    const exited = Promise.withResolvers();
    h.deps.logMetric = async (line) => {
      if (line.endsWith("outcome=ok")) {
        started.resolve();
        await pending.promise;
      }
      h.metrics.push(line);
    };
    h.deps.guiDeps.exitFn = (code) => exited.resolve({ code, metrics: [...h.metrics] });

    const run = runRemote(gui("--", "notepad.exe"), h.deps);
    await started.promise;
    h.signal("SIGTERM");
    h.signal("SIGTERM");
    pending.resolve();
    await run;
    assert.deepEqual(await exited.promise, {
      code: 143,
      metrics: [
        "remote: host=winbox mode=gui outcome=ok",
        "remote: host=winbox mode=gui outcome=interrupted",
      ],
    });
  });

  test("idea-4062: slot-release EACCES still records a cleanup failure", async (t) => {
    const h = harness();
    const remove = fs.rmSync;
    const denied = Object.assign(new Error("cannot remove slot"), { code: "EACCES" });
    const mocked = t.mock.method(fs, "rmSync", (file, ...args) => {
      if (path.dirname(file) === h.deps.lockDir && /^vibesquad-slot-.*-\d+\.lock$/.test(path.basename(file))) throw denied;
      return remove(file, ...args);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(runRemote(gui("--", "notepad.exe"), h.deps), (error) => error === denied);
      assert.deepEqual(h.metrics, ["remote: host=winbox mode=gui outcome=cleanup-failed"]);
    } finally {
      mocked.mock.restore();
      syncBuiltinESMExports();
    }
  });

  test("signal while the finally-path cleanup ssh is in flight: exit waits for the same delete and emits interrupted once", async () => {
    const order = [];
    let h;
    let fired = false;
    h = harness({
      onStep: (s) => {
        if (s === "cleanup" && !fired) {
          fired = true;
          h.signal("SIGTERM"); // lands while this cleanup ssh is still pending
        }
      },
    });
    const spawn = h.deps.spawnFn;
    h.deps.spawnFn = (bin, args, opts) => {
      const c = spawn(bin, args, opts);
      if (bin !== "scp" && decodeStep(args).step === "cleanup") c.on("close", () => order.push("deleted"));
      return c;
    };
    h.deps.logMetric = async (m) => {
      await new Promise((r) => setTimeout(r, 10));
      h.metrics.push(m);
      order.push(`metric:${m}`);
    };
    h.deps.guiDeps.exitFn = (c) => { order.push(`exit ${c}`); h.exits.push(c); };
    const code = await runRemote(gui("--", "notepad.exe"), h.deps);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(code, 0);
    assert.equal(order.at(-1), "exit 143");
    assert.deepEqual(new Set(order), new Set(["deleted", "metric:remote: host=winbox mode=gui outcome=interrupted", "exit 143"]));
    assert.deepEqual(h.metrics, ["remote: host=winbox mode=gui outcome=interrupted"]);
    assert.equal(h.names().filter((s) => s === "cleanup").length, 1);
  });

  test("signal while waiting for the owner: card cancelled, staged folder removed, exit 130, emits interrupted once, nothing run", async () => {
    let h;
    let n = 0;
    h = harness({ pollStatuses: ["pending"] });
    const post = h.deps.guiDeps.guiApi.post;
    h.deps.guiDeps.guiApi.post = async (a, b) => {
      if (a === "poll" && ++n === 2) h.signal("SIGINT");
      return post(a, b);
    };
    await runRemote(gui("--", "notepad.exe"), h.deps);
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(h.exits, [130]);
    assert.equal(h.posts.filter((p) => p.action === "cancel").length, 1);
    assert.deepEqual(h.names(), ["query", "setup", "unstage"]);
    assert.deepEqual(h.metrics, ["remote: host=winbox mode=gui outcome=interrupted"]);
  });

  test("idea-4050 M1: SIGTERM during mocked unstage keeps handlers installed until after cleanup and metric emit, emitting interrupted once", async () => {
    const order = [];
    let disposed = false;
    let sigHandler = null;
    let h;
    h = harness({
      pollStatuses: ["pending", "denied"],
      onStep: (s) => {
        if (s === "unstage") {
          order.push("unstage-start");
          assert.equal(disposed, false, "signal handlers must still be installed during unstage");
          sigHandler?.("SIGTERM");
        }
      },
    });
    const spawn = h.deps.spawnFn;
    h.deps.spawnFn = (bin, args, opts) => {
      const c = spawn(bin, args, opts);
      if (bin !== "scp" && decodeStep(args).step === "unstage") {
        c.on("close", () => order.push("unstage-close"));
      }
      return c;
    };
    h.deps.logMetric = async (m) => {
      await new Promise((r) => setTimeout(r, 10));
      h.metrics.push(m);
      order.push(`metric:${m}`);
    };
    h.deps.guiDeps.registerSignals = (fn) => {
      sigHandler = fn;
      return () => {
        disposed = true;
        sigHandler = null;
        order.push("dispose");
      };
    };
    h.deps.guiDeps.exitFn = (c) => {
      order.push(`exit ${c}`);
      h.exits.push(c);
    };
    await runRemote(gui("--", "notepad.exe"), h.deps);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(disposed, true);
    assert.deepEqual(h.exits, [143]);
    assert.deepEqual(h.metrics, ["remote: host=winbox mode=gui outcome=interrupted"]);
    assert.equal(h.names().filter((s) => s === "unstage").length, 1);
    const disposeIdx = order.indexOf("dispose");
    assert.ok(order.indexOf("unstage-close") < disposeIdx, `unstage must finish before dispose: ${order.join(", ")}`);
    assert.ok(order.indexOf("metric:remote: host=winbox mode=gui outcome=interrupted") < disposeIdx, `metric emit must finish before dispose: ${order.join(", ")}`);
  });

  test("8100 cap: an oversized program line is refused before ssh or a card and emits invalid-request without command text", async () => {
    const h = harness();
    const secretPayload = "secretcmdpayload";
    const code = await runRemote(gui("--", "app.exe", secretPayload + "x".repeat(MAX_WIN_CMD_LEN)), h.deps);
    assert.equal(code, 1);
    assert.equal(h.steps.length + h.posts.length, 0);
    assert.match(h.stderr.text, /exceeds the 8100-char limit/);
    assert.deepEqual(h.metrics, ["remote: host=winbox mode=gui outcome=invalid-request"]);
    assert.doesNotMatch(h.metrics[0], /app\.exe|secretcmdpayload|xxxx/);
  });

  test("idea-4050 M2: all early validation exits emit invalid-request once (host=unknown before host validation)", async () => {
    // Missing/blank program -> host=unknown, exit 1
    const hMissing = harness();
    assert.equal(await runRemote({ ...gui("--", "notepad.exe"), argv: [] }, hMissing.deps), 1);
    assert.deepEqual(hMissing.metrics, ["remote: host=unknown mode=gui outcome=invalid-request"]);

    // Blank program in dry-run -> host=unknown, mode=gui-dry, exit 1
    const hBlankDry = harness();
    assert.equal(await runRemote({ ...gui("--gui-dry-run", "--", "notepad.exe"), argv: ["   "] }, hBlankDry.deps), 1);
    assert.deepEqual(hBlankDry.metrics, ["remote: host=unknown mode=gui-dry outcome=invalid-request"]);

    // Invalid/unknown host -> host=unknown, never echoes raw host input
    const badHost = "bad host secret-token-999";
    const hBadHost = harness();
    await assert.rejects(() => runRemote({ ...gui("--", "notepad.exe"), host: badHost }, hBadHost.deps), /invalid remote host/);
    assert.deepEqual(hBadHost.metrics, ["remote: host=unknown mode=gui outcome=invalid-request"]);
    assert.doesNotMatch(hBadHost.metrics[0], /bad|secret-token-999/);

    const hUnknownHost = harness();
    await assert.rejects(() => runRemote({ ...gui("--", "notepad.exe"), host: "nopebox" }, hUnknownHost.deps), /unknown remote host/);
    assert.deepEqual(hUnknownHost.metrics, ["remote: host=unknown mode=gui outcome=invalid-request"]);
    assert.doesNotMatch(hUnknownHost.metrics[0], /nopebox/);

    // screenshot > timeout -> validated host, exit 1
    const hShot = harness();
    assert.equal(await runRemote(gui("--timeout", "5", "--screenshot", "10", "--", "notepad.exe"), hShot.deps), 1);
    assert.deepEqual(hShot.metrics, ["remote: host=winbox mode=gui outcome=invalid-request"]);

    // Missing agent identity -> validated host, exit 1
    const hNoAgent = harness();
    delete hNoAgent.deps.env.VS_AGENT_ID;
    assert.equal(await runRemote(gui("--", "notepad.exe"), hNoAgent.deps), 1);
    assert.deepEqual(hNoAgent.metrics, ["remote: host=winbox mode=gui outcome=invalid-request"]);

    // Missing guiApi -> validated host, exit 1
    const hNoApi = harness();
    hNoApi.deps.guiDeps.guiApi = undefined;
    assert.equal(await runRemote(gui("--", "notepad.exe"), hNoApi.deps), 1);
    assert.deepEqual(hNoApi.metrics, ["remote: host=winbox mode=gui outcome=invalid-request"]);
  });

  test("idea-4050 L1: commandRemote emits invalid-request (host=unknown) when parseRemoteArgs rejects a missing --gui program", async () => {
    for (const [argv, wantMode] of [
      [["winbox", "--gui", "--"], "gui"],
      [["winbox", "--gui"], "gui"],
      [["winbox", "--gui-dry-run", "--"], "gui-dry"],
    ]) {
      const metrics = [];
      await assert.rejects(() => commandRemote(argv, { logMetric: async (m) => metrics.push(m) }), /missing <program>/);
      assert.deepEqual(metrics, [`remote: host=unknown mode=${wantMode} outcome=invalid-request`], argv.join(" "));
    }

    const otherMetrics = [];
    await assert.rejects(() => commandRemote(["winbox", "--bogus"], { logMetric: async (m) => otherMetrics.push(m) }), /unknown option/);
    assert.deepEqual(otherMetrics, []);
  });

  test("idea-4062: malformed GUI timeouts and missing hosts emit invalid-request", async () => {
    for (const [argv, error, mode] of [
      [["winbox", "--gui", "--timeout", "bad", "--", "app.exe"], /--timeout must be/, "gui"],
      [["winbox", "--timeout=bad", "--gui-dry-run", "--", "app.exe"], /--timeout must be/, "gui-dry"],
      [["winbox", "--gui", "--timeout"], /--timeout needs a value/, "gui"],
      [["--gui", "--", "app.exe"], /missing <host>/, "gui"],
      [["--gui-dry-run", "--", "app.exe"], /missing <host>/, "gui-dry"],
      [["--timeout=bad", "winbox", "app.exe", "--gui"], /--timeout must be/, null],
      [["--timeout=bad", "winbox", "--", "app.exe", "--gui"], /--timeout must be/, null],
    ]) {
      const metrics = [];
      await assert.rejects(commandRemote(argv, { logMetric: (line) => metrics.push(line) }), error);
      assert.deepEqual(metrics, mode ? [`remote: host=unknown mode=${mode} outcome=invalid-request`] : [], argv.join(" "));
    }
  });

  test("approval comes before the host lock; a busy host after approval cancels the approval and removes staged folder (exit 75)", async () => {
    const slotPool = await import("../cli/slot-pool.mjs");
    const { ensureTestLockDir } = await import("../cli/fifo-queue.mjs");
    const h = harness();
    const paths = slotPool.poolPaths("remote-winbox", ensureTestLockDir(h.deps.lockDir));
    const held = slotPool.tryAcquirePoolSlot(paths, { max: 1, agentId: "other", cmd: "x" });
    assert.ok(held);
    try {
      const code = await runRemote(gui("--wait", "0.05", "--", "notepad.exe"), h.deps);
      assert.equal(code, EXIT_BUSY);
      assert.equal(h.metrics[0], "remote: host=winbox mode=gui outcome=busy");
      assert.deepEqual(h.posts.map((p) => p.action).filter((a) => a !== "poll"), ["request", "cancel"]);
      assert.deepEqual(h.names(), ["query", "setup", "unstage"]);
    } finally {
      slotPool.releasePoolSlot(held);
    }
  });

  test("--gui-dry-run: no card, create + /query + delete, never /run", async () => {
    const h = harness();
    const code = await runRemote(gui("--gui-dry-run", "--", "notepad.exe"), h.deps);
    assert.equal(code, 0, h.stderr.text);
    assert.equal(h.posts.length, 0);
    assert.deepEqual(h.names(), ["query", "setup", "query", "launch", "cleanup"]);
    assert.doesNotMatch(h.steps.find((s) => s.step === "launch").script, /\/run \/tn/);
    assert.match(h.stdout.text, /dry run: created VS-remote-gui-/);
    assert.equal(h.metrics[0], "remote: host=winbox mode=gui-dry outcome=ok");
    assert.doesNotMatch(h.metrics[0], /exit=|secs=|notepad|cmd=|agent=/);
  });

  test("--gui-dry-run never stages argv: only the wrapper is copied, no spec.json, past start date", async () => {
    const h = harness();
    const code = await runRemote(gui("--gui-dry-run", "--", "notepad.exe", "--token=dryrunsecret42"), h.deps);
    assert.equal(code, 0, h.stderr.text);
    assert.equal(h.scps.length, 1);
    const up = h.scps[0];
    const dd = up.indexOf("--");
    assert.ok(dd > 0, "scp gets -- before the paths");
    assert.equal(up.length - dd - 1, 2, "wrapper + remote dir only");
    assert.ok(!up.some((a) => /spec\.json/.test(a)));
    const dir = path.join(h.home, "scratch", "remote-gui", "rn-test1");
    const files = existsSync(dir) ? readdirSync(dir, { recursive: true }).map(String) : [];
    assert.ok(!files.some((f) => f.endsWith("spec.json")), files.join(","));
    for (const s of h.steps) assert.doesNotMatch(s.script, /dryrunsecret42/);
    const launch = h.steps.find((s) => s.step === "launch").script;
    assert.ok(launch.includes(GUI_START_DATE_PS), launch);
    assert.ok(launch.includes("/sc ONCE /sd ' + $sd + ' /st 00:00"), launch);
    assert.doesNotMatch(launch, /01\/01\/2000/);
  });

  test("a real run passes -- to scp before the paths", async () => {
    const h = harness();
    assert.equal(await runRemote(gui("--screenshot", "1", "--", "notepad.exe"), h.deps), 0, h.stderr.text);
    for (const a of h.scps) {
      const dd = a.indexOf("--");
      assert.ok(dd > 0);
      assert.ok(a.slice(0, dd).every((x) => !/spec\.json|gui-wrapper|shot\.png/.test(x)));
    }
  });

  test("idea-3760: scp failure surfaces trimmed stderr after stripStderrNoise and maskOutputSecrets", async () => {
    const noisy = "  #< CLIXML\n<Objs Version=\"1.1.0.1\"><S S=\"progress\">noise</S></Objs>scp: stat gui-wrapper.ps1: No such file; ghp_0123456789abcdefghijklmnopqrstuvwxyz  \n";
    const hPre = harness({ answers: { scp: { code: 255, stderr: noisy } } });
    assert.equal(await runRemote(gui("--", "notepad.exe"), hPre.deps), 1);
    assert.match(hPre.stderr.text, /scp exit 255\): scp: stat gui-wrapper\.ps1: No such file/);
    assert.doesNotMatch(hPre.stderr.text, /CLIXML|<Objs/);
    assert.doesNotMatch(hPre.stderr.text, /ghp_0123456789abcdefghijklmnopqrstuvwxyz/);

    const hPost = harness({
      answers: {
        scp: (n) => (n === 2 ? { code: 1, stderr: "  Permission denied with Bearer sk-ant-secretvalue1234567890  \n" } : { code: 0 }),
      },
    });
    assert.equal(await runRemote(gui("--", "notepad.exe"), hPost.deps), 1);
    assert.match(hPost.stderr.text, /scp exit 1\): Permission denied/);
    assert.doesNotMatch(hPost.stderr.text, /sk-ant-secretvalue1234567890/);

    const hShot = harness({
      answers: {
        scp: (n) => (n === 3 ? { code: 1, stderr: "  scp: shot.png: No such file or directory  \n" } : { code: 0 }),
      },
    });
    assert.equal(await runRemote(gui("--screenshot", "1", "--", "notepad.exe"), hShot.deps), 0);
    assert.match(hShot.stderr.text, /could not copy the screenshot back \(scp exit 1\): scp: shot\.png: No such file or directory/);
  });

  test("idea-3763 M2: launch hash mismatch removes staged folder (incl. spec.json) and reports if unstage fails", async () => {
    const h = harness({ answers: { launch: { stdout: "VSGUI_HASH_MISMATCH spec\n", code: 24 } } });
    assert.equal(await runRemote(gui("--", "notepad.exe"), h.deps), 1);
    assert.match(h.stderr.text, /staged file hash mismatch/);
    assert.deepEqual(h.names(), ["query", "setup", "query", "launch", "cleanup", "unstage"]);

    const hFail = harness({
      answers: {
        launch: { stdout: "VSGUI_HASH_MISMATCH wrapper\n", code: 24 },
        unstage: { stdout: "VSGUI_STAGE_LEFT\n", code: 31 },
      },
    });
    assert.equal(await runRemote(gui("--", "notepad.exe"), hFail.deps), EXIT_GUI_CLEANUP);
    assert.match(hFail.stderr.text, /could not remove staged folder.*vs-scratch\\rn-test1\\gui-[0-9a-f]{16}/);
  });

  test("idea-3763 M2: failed unstage is never ignored; reports path plainly and exits 79", async () => {
    const h = harness({
      pollStatuses: ["pending", "denied"],
      answers: { unstage: { stdout: "VSGUI_STAGE_LEFT\n", code: 31 } },
    });
    assert.equal(await runRemote(gui("--", "notepad.exe"), h.deps), EXIT_GUI_CLEANUP);
    assert.deepEqual(h.names(), ["query", "setup", "unstage"]);
    assert.match(h.stderr.text, /could not remove staged folder.*vs-scratch\\rn-test1\\gui-[0-9a-f]{16}/);
  });

  test("idea-3763 M2: signal during setup removes staged folder after setup settles (in-process and real child process)", async () => {
    let h;
    h = harness({ onStep: (s) => { if (s === "setup") h.signal("SIGTERM"); } });
    await runRemote(gui("--", "notepad.exe"), h.deps);
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(h.exits, [143]);
    assert.deepEqual(h.names(), ["query", "setup", "unstage"]);
    assert.equal(h.scps.length, 0);
    assert.equal(h.posts.length, 0);

    // Real child process killed with SIGTERM while setup is in flight: staged folder must not remain on disk.
    const childDir = mkdtempSync(path.join(tmpRoot, "sig-setup-"));
    const remoteStageRoot = path.join(childDir, "remote-home");
    const homeDir = path.join(childDir, "vs-home");
    mkdirSync(homeDir, { recursive: true });
    writeFileSync(path.join(homeDir, "remote-hosts.json"), JSON.stringify({ winbox: { sshHost: "winbox-ssh", max: 1 } }));
    const remoteGuiUrl = new URL("../cli/remote-gui.mjs", import.meta.url).href;
    const childScript = `
      import { EventEmitter } from "node:events";
      import { mkdirSync, rmSync, writeFileSync } from "node:fs";
      import path from "node:path";
      import { runRemoteGui } from ${JSON.stringify(remoteGuiUrl)};
      const remoteRoot = ${JSON.stringify(remoteStageRoot)};
      const spawnFn = (_bin, args) => {
        const c = new EventEmitter();
        c.stdout = new EventEmitter();
        c.stderr = new EventEmitter();
        c.kill = () => {};
        const cmd = String(args[args.length - 1]);
        const b64 = cmd.split("-EncodedCommand ")[1] || "";
        const ps = Buffer.from(b64, "base64").toString("utf16le");
        const step = /# vsgui:(\\w+)/.exec(ps)?.[1] || "";
        const relMatch = /Join-Path \\$env:USERPROFILE '([^']+)'/.exec(ps);
        const rel = relMatch ? relMatch[1].replace(/\\\\/g, path.sep) : "";
        if (step === "query") {
          setTimeout(() => {
            c.stdout.emit("data", Buffer.from(${JSON.stringify(QUERY_ACTIVE)}));
            c.emit("close", 0, null);
          }, 5);
        } else if (step === "setup") {
          const dir = path.join(remoteRoot, rel);
          mkdirSync(dir, { recursive: true });
          writeFileSync(path.join(dir, ".vs-gui-stage"), "vsgui");
          process.stdout.write("SETUP_READY:" + dir + "\\n");
          setTimeout(() => {
            c.stdout.emit("data", Buffer.from("VSGUI_DIR_OK\\n"));
            c.emit("close", 0, null);
          }, 80);
        } else if (step === "unstage") {
          const dir = path.join(remoteRoot, rel);
          rmSync(dir, { recursive: true, force: true });
          setTimeout(() => {
            c.stdout.emit("data", Buffer.from("VSGUI_STAGE_GONE\\n"));
            c.emit("close", 0, null);
          }, 5);
        } else {
          setTimeout(() => c.emit("close", 1, null), 5);
        }
        return c;
      };
      await runRemoteGui(
        { host: "winbox", argv: ["notepad.exe"], timeoutSec: 30, guiDryRun: false },
        {
          spawnFn,
          env: { PATH: process.env.PATH, VS_AGENT_ID: "rn-sigtest", VIBESQUAD_HOME: ${JSON.stringify(homeDir)} },
          lockDir: ${JSON.stringify(path.join(childDir, "locks"))},
          guiApi: { post: async () => ({ ok: true, rid: "gui-1", id: "ny-1" }) },
        },
      );
    `;
    const child = nodeSpawn(process.execPath, ["--input-type=module", "-e", childScript], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let createdDir = null;
    const exitCode = await new Promise((resolve, reject) => {
      let out = "";
      const timer = setTimeout(() => {
        try { child.kill("SIGKILL"); } catch {}
        reject(new Error("child timed out"));
      }, 10_000);
      child.stdout.on("data", (chunk) => {
        out += chunk.toString("utf8");
        const m = /^SETUP_READY:(.+)$/m.exec(out);
        if (m && !createdDir) {
          createdDir = m[1].trim();
          child.kill("SIGTERM");
        }
      });
      child.once("close", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
    assert.ok(createdDir, "child must have created the staged dir during setup");
    assert.equal(exitCode, 143);
    assert.equal(existsSync(createdDir), false, "staged dir must be removed after SIGTERM during setup");
  });

  test("idea-3763 L2: signal during launch waits for launch, then cleans up; never unstages if program started or launch timed out", async () => {
    // Case 1: launch settles with VSGUI_RUN 0 while SIGTERM is pending -> cleanup runs AFTER launch, no unstage.
    {
      const order = [];
      let releaseLaunch;
      const h = harness();
      const origSpawn = h.deps.spawnFn;
      h.deps.spawnFn = (bin, args, opts) => {
        if (bin !== "scp" && decodeStep(args).step === "launch") {
          const { step, script, cmd } = decodeStep(args);
          h.steps.push({ step, script, cmd });
          h.events.push("ssh:launch");
          const c = new EventEmitter();
          c.stdout = new EventEmitter();
          c.stderr = new EventEmitter();
          c.kill = () => {};
          setTimeout(() => {
            order.push("signal");
            h.signal("SIGTERM");
            setTimeout(() => {
              order.push("launch-done");
              c.stdout.emit("data", Buffer.from("VSGUI_CREATE 0\nVSGUI_RUN 0\n"));
              c.emit("close", 0, null);
            }, 30);
          }, 5);
          releaseLaunch = c;
          return c;
        }
        const c = origSpawn(bin, args, opts);
        if (bin !== "scp") {
          const s = decodeStep(args).step;
          if (s === "cleanup" || s === "unstage") order.push(`start:${s}`);
        }
        return c;
      };
      h.deps.guiDeps.launchWaitMs = 500;
      await runRemote(gui("--", "notepad.exe"), h.deps);
      await new Promise((r) => setTimeout(r, 60));
      assert.ok(releaseLaunch);
      assert.deepEqual(h.exits, [143]);
      assert.deepEqual(order, ["signal", "launch-done", "start:cleanup"]);
      assert.ok(!h.names().includes("unstage"), "staged folder must never be removed when launch actually started the program");
    }

    // Case 2: launch settles with VSGUI_CREATE 1 while SIGTERM is pending -> cleanup runs AFTER launch, then unstage removes folder.
    {
      const order = [];
      const h = harness();
      const origSpawn = h.deps.spawnFn;
      h.deps.spawnFn = (bin, args, opts) => {
        if (bin !== "scp" && decodeStep(args).step === "launch") {
          const { step, script, cmd } = decodeStep(args);
          h.steps.push({ step, script, cmd });
          h.events.push("ssh:launch");
          const c = new EventEmitter();
          c.stdout = new EventEmitter();
          c.stderr = new EventEmitter();
          c.kill = () => {};
          setTimeout(() => {
            order.push("signal");
            h.signal("SIGTERM");
            setTimeout(() => {
              order.push("launch-fail");
              c.stdout.emit("data", Buffer.from("VSGUI_CREATE 1\n"));
              c.emit("close", 22, null);
            }, 30);
          }, 5);
          return c;
        }
        const c = origSpawn(bin, args, opts);
        if (bin !== "scp") {
          const s = decodeStep(args).step;
          if (s === "cleanup" || s === "unstage") order.push(`start:${s}`);
        }
        return c;
      };
      h.deps.guiDeps.launchWaitMs = 500;
      await runRemote(gui("--", "notepad.exe"), h.deps);
      await new Promise((r) => setTimeout(r, 60));
      assert.deepEqual(h.exits, [143]);
      assert.deepEqual(order, ["signal", "launch-fail", "start:cleanup", "start:unstage"]);
    }

    // Case 3: launch hangs past launchWaitMs while SIGTERM is pending -> bounded wait expires, cleanup runs, unstage skipped.
    {
      const order = [];
      let finishHung;
      const h = harness();
      const origSpawn = h.deps.spawnFn;
      h.deps.spawnFn = (bin, args, opts) => {
        if (bin !== "scp" && decodeStep(args).step === "launch") {
          const { step, script, cmd } = decodeStep(args);
          h.steps.push({ step, script, cmd });
          h.events.push("ssh:launch");
          const c = new EventEmitter();
          c.stdout = new EventEmitter();
          c.stderr = new EventEmitter();
          c.kill = () => {};
          finishHung = () => c.emit("close", 255, null);
          setTimeout(() => {
            order.push("signal");
            h.signal("SIGTERM");
          }, 5);
          return c;
        }
        const c = origSpawn(bin, args, opts);
        if (bin !== "scp") {
          const s = decodeStep(args).step;
          if (s === "cleanup" || s === "unstage") order.push(`start:${s}`);
        }
        return c;
      };
      h.deps.guiDeps.launchWaitMs = 40;
      const runP = runRemote(gui("--", "notepad.exe"), h.deps);
      await new Promise((r) => setTimeout(r, 120));
      assert.deepEqual(h.exits, [143]);
      assert.deepEqual(order, ["signal", "start:cleanup"]);
      assert.ok(!h.names().includes("unstage"), "staged folder must not be removed when launch outcome is unknown");
      finishHung?.();
      await runP;
    }
  });

  test("idea-3763 M1/M2/H1/L1/L4: real pwsh setup sweeps finished & cross-agent old stages, keeps live/unreadable/unmarked/.vs-keep, never follows links, allows 6th launch", (t) => {
    const candidates = [process.env.PWSH_BIN, path.join(homedir(), ".local", "bin", "pwsh"), "pwsh"].filter(Boolean);
    const pwshBin = candidates.find((bin) => {
      const r = spawnSync(bin, ["-NoProfile", "-NonInteractive", "-Command", "1"], { encoding: "utf8" });
      return !r.error && r.status === 0;
    });
    if (!pwshBin) {
      t.skip("pwsh not installed (checked PWSH_BIN, ~/.local/bin/pwsh, and PATH)");
      return;
    }

    const fakeProfile = mkdtempSync(path.join(tmpRoot, "pwsh-profile-"));
    const scratchRoot = path.join(fakeProfile, "vs-scratch");
    const runSetup = (rel, { prefix = "" } = {}) => {
      const script = prefix ? `${prefix}\n${guiScripts.setup(rel)}` : guiScripts.setup(rel);
      return spawnSync(pwshBin, ["-NoProfile", "-NonInteractive", "-EncodedCommand", encodePowerShell(script)], {
        env: { ...process.env, USERPROFILE: fakeProfile },
        encoding: "utf8",
      });
    };
    const backdate = (targetPath, minsAgo) => {
      const dt = new Date(Date.now() - minsAgo * 60_000);
      utimesSync(targetPath, dt, dt);
    };
    const mkStage = (agent, name, { marked = true, ageMin = 90, files = {} } = {}) => {
      const dir = path.join(scratchRoot, agent, name);
      mkdirSync(dir, { recursive: true });
      if (marked) {
        const marker = path.join(dir, ".vs-gui-stage");
        writeFileSync(marker, "vsgui");
        backdate(marker, ageMin);
      }
      for (const [fname, content] of Object.entries(files)) {
        const fp = path.join(dir, fname);
        writeFileSync(fp, content);
        backdate(fp, ageMin);
      }
      backdate(dir, ageMin);
      return dir;
    };

    // Get real StartTime ticks for this live node process from pwsh.
    const ticksRes = spawnSync(
      pwshBin,
      ["-NoProfile", "-NonInteractive", "-Command", `(Get-Process -Id ${process.pid}).StartTime.ToUniversalTime().Ticks`],
      { encoding: "utf8" },
    );
    assert.equal(ticksRes.status, 0, ticksRes.stderr);
    const liveTicks = ticksRes.stdout.trim();
    assert.match(liveTicks, /^\d+$/);

    // 1. Finished folder (done.json present, >5m old, <60m old, no live pid) -> SWEPT without waiting 60m.
    const finishedOld = mkStage("agent-a", "gui-1111111111111111", { ageMin: 10, files: { "done.json": '{"exitCode":0}' } });
    // 2. Freshly finished folder (done.json present, <5m grace) -> KEPT so wait/scp/cleanup can still read it.
    const finishedFresh = mkStage("agent-a", "gui-1111111111111112", { ageMin: 1, files: { "done.json": '{"exitCode":0}' } });
    // 3. Live folder (>60m old, pids.txt matches current live process) -> KEPT.
    const liveOld = mkStage("agent-a", "gui-2222222222222222", {
      ageMin: 90,
      files: { "pids.txt": `${process.pid},${liveTicks}\n` },
    });
    // 4. Unreadable start time (>60m old, pid exists but StartTime throws) -> KEPT (L4).
    const unreadableStart = mkStage("agent-a", "gui-3333333333333333", {
      ageMin: 90,
      files: { "pids.txt": "999991,12345\n" },
    });
    // 5. Unmarked folder (>60m old, no .vs-gui-stage) -> KEPT.
    const unmarked = mkStage("agent-a", "gui-4444444444444444", { marked: false, ageMin: 90, files: { "note.txt": "mine" } });
    // 6. .vs-keep in folder and .vs-keep in parent agent dir -> both KEPT.
    const keepInFolder = mkStage("agent-a", "gui-5555555555555555", { ageMin: 90, files: { ".vs-keep": "" } });
    const keepInParent = mkStage("agent-pinned", "gui-6666666666666666", { ageMin: 90 });
    writeFileSync(path.join(scratchRoot, "agent-pinned", ".vs-keep"), "");
    // 7. Another agent's old marked folder -> SWEPT (M1).
    const otherAgentOld = mkStage("other-agent", "gui-7777777777777777", { ageMin: 90 });
    // 8. Link inside swept folder -> folder swept, external target dir & file UNTOUCHED (L1).
    const outsideDir = path.join(fakeProfile, "outside-target");
    mkdirSync(outsideDir, { recursive: true });
    const outsidePrecious = path.join(outsideDir, "precious.txt");
    writeFileSync(outsidePrecious, "do-not-delete");
    const outsideFile = path.join(fakeProfile, "outside-file.txt");
    writeFileSync(outsideFile, "keep-file");
    const withLinks = mkStage("agent-a", "gui-8888888888888888", { ageMin: 90 });
    symlinkSync(outsideDir, path.join(withLinks, "sublink"), "dir");
    symlinkSync(outsideFile, path.join(withLinks, "filelink"), "file");
    backdate(withLinks, 90);
    // 9. Unreadable folder state (unreadable pids.txt) -> KEPT, and sweep does not fail launch (M1).
    const unreadableDir = mkStage("agent-a", "gui-9999999999999999", { ageMin: 90, files: { "pids.txt": "1,2\n" } });
    const unreadablePids = path.join(unreadableDir, "pids.txt");
    if (process.platform !== "win32" && process.getuid?.() !== 0) {
      chmodSync(unreadablePids, 0o000);
    }

    const getProcessShim = [
      "function Get-Process {",
      "  param([int]$Id, $ErrorAction)",
      "  if ($Id -eq 999991) {",
      "    $o = New-Object psobject",
      "    $o | Add-Member -MemberType ScriptProperty -Name StartTime -Value { throw [UnauthorizedAccessException]::new('Access is denied') }",
      "    return $o",
      "  }",
      "  Microsoft.PowerShell.Management\\Get-Process -Id $Id -ErrorAction $ErrorAction",
      "}",
    ].join("\n");

    try {
      const r1 = runSetup("vs-scratch\\agent-a\\gui-aaaaaaaaaaaaaaaa", { prefix: getProcessShim });
      assert.equal(r1.status, 0, `setup failed: ${r1.stdout}\n${r1.stderr}`);
      assert.match(r1.stdout, /^VSGUI_DIR_OK\s*$/m);
      assert.doesNotMatch(r1.stdout, /VSGUI_STAGE_CAP/);
      assert.equal(existsSync(path.join(scratchRoot, "agent-a", "gui-aaaaaaaaaaaaaaaa", ".vs-gui-stage")), true);

      assert.equal(existsSync(finishedOld), false, "finished folder past grace period must be swept");
      assert.equal(existsSync(finishedFresh), true, "freshly finished folder within grace period must be kept");
      assert.equal(existsSync(liveOld), true, "folder with live matching pid must be kept");
      assert.equal(existsSync(unreadableStart), true, "folder with existing pid whose StartTime cannot be read must be kept");
      assert.equal(existsSync(unmarked), true, "unmarked folder must be kept");
      assert.equal(existsSync(keepInFolder), true, "folder with .vs-keep must be kept");
      assert.equal(existsSync(keepInParent), true, "folder whose parent has .vs-keep must be kept");
      assert.equal(existsSync(otherAgentOld), false, "another agent's old marked folder must be swept");
      assert.equal(existsSync(withLinks), false, "old marked folder with symlinks must be swept");
      assert.equal(existsSync(outsidePrecious), true, "directory link target must be untouched");
      assert.equal(readFileSync(outsidePrecious, "utf8"), "do-not-delete");
      assert.equal(existsSync(outsideFile), true, "file link target must be untouched");
      assert.equal(readFileSync(outsideFile, "utf8"), "keep-file");
      if (process.platform !== "win32" && process.getuid?.() !== 0) {
        assert.equal(existsSync(unreadableDir), true, "folder whose state cannot be read must be kept");
      }

      // 10. 6th launch within an hour goes through (H1: no 5-folder cap).
      for (let i = 1; i <= 5; i++) {
        mkStage("agent-burst", `gui-b00000000000000${i}`, { ageMin: 1 });
      }
      const r6 = runSetup("vs-scratch\\agent-burst\\gui-b000000000000006");
      assert.equal(r6.status, 0, `6th launch failed: ${r6.stdout}\n${r6.stderr}`);
      assert.match(r6.stdout, /^VSGUI_DIR_OK\s*$/m);
      assert.equal(existsSync(path.join(scratchRoot, "agent-burst", "gui-b000000000000006", ".vs-gui-stage")), true);
    } finally {
      if (process.platform !== "win32" && existsSync(unreadablePids)) {
        try { chmodSync(unreadablePids, 0o600); } catch {}
      }
    }
  });

  test("u2-followups M1/L1: real pwsh sweep deletes marker last (preserving marker on locked file) and rechecks parent reparse point before each delete", (t) => {
    const candidates = [process.env.PWSH_BIN, path.join(homedir(), ".local", "bin", "pwsh"), "pwsh"].filter(Boolean);
    const pwshBin = candidates.find((bin) => {
      const r = spawnSync(bin, ["-NoProfile", "-NonInteractive", "-Command", "1"], { encoding: "utf8" });
      return !r.error && r.status === 0;
    });
    if (!pwshBin) {
      t.skip("pwsh not installed (checked PWSH_BIN, ~/.local/bin/pwsh, and PATH)");
      return;
    }

    const fakeProfile = mkdtempSync(path.join(tmpRoot, "pwsh-u2-followups-"));
    const scratchRoot = path.join(fakeProfile, "vs-scratch");
    const runSetup = (rel, { prefix = "" } = {}) => {
      const script = prefix ? `${prefix}\n${guiScripts.setup(rel)}` : guiScripts.setup(rel);
      return spawnSync(pwshBin, ["-NoProfile", "-NonInteractive", "-EncodedCommand", encodePowerShell(script)], {
        env: { ...process.env, USERPROFILE: fakeProfile },
        encoding: "utf8",
      });
    };
    const backdate = (targetPath, minsAgo) => {
      const dt = new Date(Date.now() - minsAgo * 60_000);
      utimesSync(targetPath, dt, dt);
    };
    const mkStage = (agent, name, { ageMin = 90, files = {} } = {}) => {
      const dir = path.join(scratchRoot, agent, name);
      mkdirSync(dir, { recursive: true });
      const marker = path.join(dir, ".vs-gui-stage");
      writeFileSync(marker, "vsgui");
      backdate(marker, ageMin);
      for (const [fname, content] of Object.entries(files)) {
        const fp = path.join(dir, fname);
        mkdirSync(path.dirname(fp), { recursive: true });
        writeFileSync(fp, content);
        backdate(fp, ageMin);
      }
      backdate(dir, ageMin);
      return dir;
    };

    // M1: folder with a locked file (z-locked.txt) must preserve .vs-gui-stage so a later sweep can clean it up,
    // and an unlocked folder must delete .vs-gui-stage LAST.
    const lockedStage = mkStage("agent-m1", "gui-1111111111111111", {
      files: { "a-first.txt": "1", "z-locked.txt": "locked" },
    });
    const normalStage = mkStage("agent-m1", "gui-2222222222222222", {
      files: { "a-one.txt": "1", "sub/nested.txt": "2", "z-two.txt": "3" },
    });
    backdate(path.join(normalStage, "sub"), 90);
    backdate(normalStage, 90);

    const logFile = path.join(fakeProfile, "rm-log.txt");
    const m1Shim = [
      "function Remove-Item {",
      "  param([string]$LiteralPath, [switch]$Force, [Alias('EA')]$ErrorAction = 'Stop')",
      `  Add-Content -LiteralPath '${logFile.replace(/'/g, "''")}' -Value $LiteralPath`,
      "  if ($LiteralPath -like '*z-locked.txt') { throw [IO.IOException]::new('locked') }",
      "  Microsoft.PowerShell.Management\\Remove-Item -LiteralPath $LiteralPath -Force:$Force -ErrorAction $ErrorAction",
      "}",
    ].join("\n");

    const rM1 = runSetup("vs-scratch\\agent-m1\\gui-aaaaaaaaaaaaaaaa", { prefix: m1Shim });
    assert.equal(rM1.status, 0, `M1 setup failed: ${rM1.stdout}\n${rM1.stderr}`);
    assert.match(rM1.stdout, /^VSGUI_DIR_OK\s*$/m);

    // Locked stage: marker MUST still exist so the folder is not orphaned.
    assert.equal(existsSync(lockedStage), true, "folder with locked file should remain");
    assert.equal(existsSync(path.join(lockedStage, "z-locked.txt")), true, "locked file should remain");
    assert.equal(existsSync(path.join(lockedStage, ".vs-gui-stage")), true, "marker must be preserved when a locked file fails to delete");

    // Normal stage: completely swept, and marker was deleted LAST.
    assert.equal(existsSync(normalStage), false, "unlocked old stage must be swept");
    const rmLog = readFileSync(logFile, "utf8").trim().split(/\r?\n/);
    const normalRms = rmLog.filter((p) => p.startsWith(normalStage));
    assert.ok(normalRms.length >= 4, `expected >=4 deletes in normalStage, got: ${normalRms.join(", ")}`);
    assert.equal(path.basename(normalRms.at(-1)), ".vs-gui-stage", `marker must be deleted last, got order: ${normalRms.join(", ")}`);

    // Subsequent sweep once z-locked.txt is unlocked and folder ages past cutoff cleans up lockedStage because marker was preserved.
    backdate(lockedStage, 90);
    const rM1Retry = runSetup("vs-scratch\\agent-m1\\gui-bbbbbbbbbbbbbbbb");
    assert.equal(rM1Retry.status, 0, `M1 retry setup failed: ${rM1Retry.stdout}\n${rM1Retry.stderr}`);
    assert.equal(existsSync(lockedStage), false, "previously locked stage must be swept on next pass once unlocked");

    // L1: parent directory replaced with a symlink mid-sweep (TOCTOU) must abort before deleting target's files.
    const outsideTarget = path.join(fakeProfile, "outside-toctou");
    mkdirSync(outsideTarget, { recursive: true });
    const victimOutside = path.join(outsideTarget, "victim.txt");
    writeFileSync(victimOutside, "precious-outside");

    const toctouStage = mkStage("agent-l1", "gui-3333333333333333", {
      files: { "a-trigger.txt": "go", "sub/victim.txt": "inside" },
    });
    backdate(path.join(toctouStage, "sub"), 90);
    backdate(toctouStage, 90);

    const subPath = path.join(toctouStage, "sub");
    const l1Shim = [
      "function Remove-Item {",
      "  param([string]$LiteralPath, [switch]$Force, [Alias('EA')]$ErrorAction = 'Stop')",
      "  Microsoft.PowerShell.Management\\Remove-Item -LiteralPath $LiteralPath -Force:$Force -ErrorAction $ErrorAction",
      "  if ($LiteralPath -like '*a-trigger.txt') {",
      `    Microsoft.PowerShell.Management\\Remove-Item -LiteralPath '${subPath.replace(/'/g, "''")}' -Recurse -Force`,
      `    New-Item -ItemType SymbolicLink -Path '${subPath.replace(/'/g, "''")}' -Target '${outsideTarget.replace(/'/g, "''")}' | Out-Null`,
      "  }",
      "}",
    ].join("\n");

    const rL1 = runSetup("vs-scratch\\agent-l1\\gui-cccccccccccccccc", { prefix: l1Shim });
    assert.equal(rL1.status, 0, `L1 setup failed: ${rL1.stdout}\n${rL1.stderr}`);
    assert.match(rL1.stdout, /^VSGUI_DIR_OK\s*$/m);
    assert.equal(existsSync(victimOutside), true, "TOCTOU symlink replacement must NOT delete file in external target");
    assert.equal(readFileSync(victimOutside, "utf8"), "precious-outside");
    assert.equal(existsSync(path.join(toctouStage, ".vs-gui-stage")), true, "marker preserved when TOCTOU aborts sweep");
  });

  test("u2-followups L2: launch wait timeout warns with folder path and exact schtasks /delete command", async () => {
    let finishHung;
    const h = harness();
    const origSpawn = h.deps.spawnFn;
    h.deps.spawnFn = (bin, args, opts) => {
      if (bin !== "scp" && decodeStep(args).step === "launch") {
        const { step, script, cmd } = decodeStep(args);
        h.steps.push({ step, script, cmd });
        h.events.push("ssh:launch");
        const c = new EventEmitter();
        c.stdout = new EventEmitter();
        c.stderr = new EventEmitter();
        c.kill = () => {};
        finishHung = () => c.emit("close", 255, null);
        setTimeout(() => h.signal("SIGTERM"), 5);
        return c;
      }
      return origSpawn(bin, args, opts);
    };
    h.deps.guiDeps.launchWaitMs = 40;
    const runP = runRemote(gui("--", "notepad.exe"), h.deps);
    try {
      await new Promise((r) => setTimeout(r, 120));
      assert.deepEqual(h.exits, [143]);
      assert.match(h.stderr.text, /WARNING:.*vs-scratch\\rn-test1\\gui-[0-9a-f]{16}/);
      assert.match(h.stderr.text, /schtasks \/delete \/tn VS-remote-gui-0123456789abcdef \/f/);
      const warnMatches = h.stderr.text.match(/WARNING:.*launch/g) ?? [];
      assert.equal(warnMatches.length, 1, "launch timeout warning should be printed once");
    } finally {
      finishHung?.();
      await runP;
    }
  });

  test("idea-4050 M3: table test asserting every --gui outcome line matches strict metric format", async () => {
    const METRIC_RE = /^remote: host=\S+ mode=(gui|gui-dry) outcome=[a-z-]+$/;
    const slotPool = await import("../cli/slot-pool.mjs");
    const { ensureTestLockDir } = await import("../cli/fifo-queue.mjs");
    const cases = [
      {
        name: "ok (gui)",
        want: "remote: host=winbox mode=gui outcome=ok",
        wantCode: 0,
        run: (h) => runRemote(gui("--", "notepad.exe"), h.deps),
      },
      {
        name: "ok (gui-dry)",
        want: "remote: host=winbox mode=gui-dry outcome=ok",
        wantCode: 0,
        run: (h) => runRemote(gui("--gui-dry-run", "--", "notepad.exe"), h.deps),
      },
      {
        name: "invalid-request (unknown host)",
        want: "remote: host=unknown mode=gui outcome=invalid-request",
        wantCode: "reject",
        run: (h) => runRemote({ ...gui("--", "notepad.exe"), host: "bad host" }, h.deps),
      },
      {
        name: "invalid-request (oversized cmd)",
        want: "remote: host=winbox mode=gui outcome=invalid-request",
        wantCode: 1,
        run: (h) => runRemote(gui("--", "app.exe", "x".repeat(MAX_WIN_CMD_LEN)), h.deps),
      },
      {
        name: "preflight-failed",
        harnessOpts: { wrapperPath: path.join(tmpRoot, "missing-wrapper-table.ps1") },
        want: "remote: host=winbox mode=gui outcome=preflight-failed",
        wantCode: 1,
        run: (h) => runRemote(gui("--", "notepad.exe"), h.deps),
      },
      {
        name: "session-unavailable",
        harnessOpts: { answers: { query: { stdout: "VSGUI_USER winuser\nNo User exists for *\n" } } },
        want: "remote: host=winbox mode=gui outcome=session-unavailable",
        wantCode: EXIT_GUI_NO_SESSION,
        run: (h) => runRemote(gui("--", "notepad.exe"), h.deps),
      },
      {
        name: "refused",
        harnessOpts: { pollStatuses: ["pending", "denied"] },
        want: "remote: host=winbox mode=gui outcome=refused",
        wantCode: EXIT_GUI_NOT_APPROVED,
        run: (h) => runRemote(gui("--", "notepad.exe"), h.deps),
      },
      {
        name: "busy",
        want: "remote: host=winbox mode=gui outcome=busy",
        wantCode: EXIT_BUSY,
        run: async (h) => {
          const paths = slotPool.poolPaths("remote-winbox", ensureTestLockDir(h.deps.lockDir));
          const held = slotPool.tryAcquirePoolSlot(paths, { max: 1, agentId: "other", cmd: "x" });
          assert.ok(held);
          try {
            return await runRemote(gui("--wait", "0.05", "--", "notepad.exe"), h.deps);
          } finally {
            slotPool.releasePoolSlot(held);
          }
        },
      },
      {
        name: "integrity-failed",
        harnessOpts: { answers: { launch: { stdout: "VSGUI_HASH_MISMATCH spec\n", code: 24 } } },
        want: "remote: host=winbox mode=gui outcome=integrity-failed",
        wantCode: 1,
        run: (h) => runRemote(gui("--", "notepad.exe"), h.deps),
      },
      {
        name: "failed",
        harnessOpts: { answers: { wait: { stdout: resultLine({ exitCode: 2, timedOut: false, secs: 1 }) } } },
        want: "remote: host=winbox mode=gui outcome=failed",
        wantCode: 2,
        run: (h) => runRemote(gui("--", "notepad.exe"), h.deps),
      },
      {
        name: "timeout",
        harnessOpts: { answers: { wait: { stdout: resultLine({ exitCode: null, timedOut: true, killed: 1, secs: 30 }) } } },
        want: "remote: host=winbox mode=gui outcome=timeout",
        wantCode: EXIT_TIMEOUT,
        run: (h) => runRemote(gui("--timeout", "30", "--", "notepad.exe"), h.deps),
      },
      {
        name: "cleanup-failed",
        harnessOpts: { answers: { cleanup: { stdout: "VSGUI_TASK_LEFT\n", code: 30 } } },
        want: "remote: host=winbox mode=gui outcome=cleanup-failed",
        wantCode: EXIT_GUI_CLEANUP,
        run: (h) => runRemote(gui("--", "notepad.exe"), h.deps),
      },
      {
        name: "interrupted",
        want: "remote: host=winbox mode=gui outcome=interrupted",
        wantCode: "signal",
        run: async (h) => {
          h.deps.guiDeps.registerSignals = (handler) => {
            setTimeout(() => handler("SIGTERM"), 1);
            return () => {};
          };
          await runRemote(gui("--", "notepad.exe"), h.deps);
          await new Promise((r) => setTimeout(r, 30));
          return h.exits[0];
        },
      },
    ];

    for (const c of cases) {
      const h = harness(c.harnessOpts);
      if (c.wantCode === "reject") {
        await assert.rejects(() => c.run(h));
      } else {
        const code = await c.run(h);
        if (c.wantCode === "signal") assert.equal(code, 143, c.name);
        else assert.equal(code, c.wantCode, c.name);
      }
      assert.equal(h.metrics.length, 1, `${c.name}: expected exactly 1 metric line, got ${JSON.stringify(h.metrics)}`);
      assert.match(h.metrics[0], METRIC_RE, `${c.name}: ${h.metrics[0]}`);
      assert.equal(h.metrics[0], c.want, c.name);
    }
  });

  test("idea-3768: REMOTE_USAGE warns to keep secrets in an env var or file on the target", () => {
    assert.match(REMOTE_USAGE, /--gui secrets:.*env var or file on the target/i);
    assert.match(REMOTE_USAGE, /best effort/i);
  });
});
