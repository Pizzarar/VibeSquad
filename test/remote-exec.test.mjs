import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import {
  EXIT_BUSY,
  EXIT_TIMEOUT,
  MAX_WIN_CMD_LEN,
  SCRATCH_PRUNE_INTERVAL_MS,
  SCRATCH_PRUNE_MAX_ENTRIES,
  buildKillPidPsCommand,
  buildPsWrapper,
  buildScratchPrunePsCommand,
  buildScratchPrunePsScript,
  buildShCommand,
  capTail,
  cleanSshEnv,
  encodePowerShell,
  formatMetricLine,
  hasStartMarker,
  isRetryableSshConnectError,
  isScratchPruneDue,
  DEFAULT_HOSTS,
  loadHostMap,
  makeStartMarker,
  maskOutputSecrets,
  maskSecrets,
  maskedCmdHead,
  parseRemoteArgs,
  resolveHost,
  runRemote,
  sanitizeScratchAgent,
  scratchPruneStampPath,
  stripStartMarker,
  stripStderrNoise,
} from "../cli/remote.mjs";

const tmpRoot = mkdtempSync(path.join(tmpdir(), "vs-remote-test-"));
// 0.4.1-beta.1 H1: no built-in host any more; these tests configure their host explicitly.
const HOSTS_CFG = path.join(tmpRoot, "hosts-fixture.json");
writeFileSync(HOSTS_CFG, JSON.stringify({ winbox: { sshHost: "winbox-ssh", max: 1 } }));
const defaultLockDir = path.join(tmpRoot, "locks");
after(() => rmSync(tmpRoot, { recursive: true, force: true }));

function makeWriter() {
  let buf = "";
  return {
    write(chunk) {
      buf += String(chunk);
    },
    get text() {
      return buf;
    },
  };
}

function makeFakeChild({ stdout = "", stderr = "", code = 0, delayMs = 5, hang = false } = {}) {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.killed = false;
  child.kill = (sig) => {
    child.killed = true;
    child.killSignal = sig;
    if (hang) {
      setImmediate(() => child.emit("close", null, sig || "SIGTERM"));
    }
  };
  if (!hang) {
    setTimeout(() => {
      if (stdout) child.stdout.emit("data", Buffer.from(stdout, "utf8"));
      if (stderr) child.stderr.emit("data", Buffer.from(stderr, "utf8"));
      child.emit("close", code, null);
    }, delayMs);
  }
  return child;
}

describe("parseRemoteArgs", () => {
  test("parses basic host and command after --", () => {
    const o = parseRemoteArgs(["winbox", "--", "exit 7"]);
    assert.equal(o.host, "winbox");
    assert.equal(o.mode, "ps");
    assert.equal(o.cmd, "exit 7");
    assert.equal(o.timeoutSec, 600);
    assert.equal(o.waitSec, 0);
    assert.equal(o.scratch, false);
    assert.equal(o.status, false);
  });

  test("preserves flags inside command after --", () => {
    const o = parseRemoteArgs(["winbox", "--sh", "--timeout", "30", "--wait=15", "--scratch", "--", "echo", "--unknown-flag", "hi"]);
    assert.equal(o.mode, "sh");
    assert.equal(o.timeoutSec, 30);
    assert.equal(o.waitSec, 15);
    assert.equal(o.scratch, true);
    assert.equal(o.cmd, "echo --unknown-flag hi");
  });

  test("supports --status without a command", () => {
    const o = parseRemoteArgs(["winbox", "--status", "--json"]);
    assert.equal(o.host, "winbox");
    assert.equal(o.status, true);
    assert.equal(o.json, true);
    assert.equal(o.cmd, "");
  });

  test("supports --gui flag", () => {
    const o = parseRemoteArgs(["winbox", "--gui", "--", "notepad.exe"]);
    assert.equal(o.gui, true);
    assert.equal(o.host, "winbox");
  });

  test("supports --help / -h / empty", () => {
    assert.equal(parseRemoteArgs([]).help, true);
    assert.equal(parseRemoteArgs(["--help"]).help, true);
    assert.equal(parseRemoteArgs(["-h"]).help, true);
    assert.equal(parseRemoteArgs(["winbox", "--help"]).help, true);
  });

  test("rejects --ps + --sh, missing host, missing cmd, bad numbers, unknown flags", () => {
    assert.throws(() => parseRemoteArgs(["winbox", "--ps", "--sh", "--", "echo 1"]), /cannot combine --ps and --sh/);
    assert.throws(() => parseRemoteArgs(["--sh", "--", "echo 1"]), /missing <host>/);
    assert.throws(() => parseRemoteArgs(["winbox"]), /missing <cmd>/);
    assert.throws(() => parseRemoteArgs(["winbox", "--timeout", "0", "--", "echo 1"]), /--timeout/);
    assert.throws(() => parseRemoteArgs(["winbox", "--wait", "-1", "--", "echo 1"]), /--wait/);
    assert.throws(() => parseRemoteArgs(["winbox", "--bogus", "--", "echo 1"]), /unknown option/);
    assert.throws(() => parseRemoteArgs(["winbox", "--status", "--", "echo 1"]), /--status does not take a command/);
  });
});

describe("host map", () => {
  test("H1: no built-in hosts; no config and no VS_REMOTE_HOSTS = empty map, every host is unknown", () => {
    assert.deepEqual(DEFAULT_HOSTS, {});
    const none = path.join(tmpRoot, "missing.json");
    assert.deepEqual(loadHostMap({ env: {}, configPath: none }), Object.create(null));
    assert.deepEqual(loadHostMap({ env: { VIBESQUAD_HOME: path.join(tmpRoot, "empty-home") } }), Object.create(null));
    assert.throws(() => resolveHost("winbox", { env: {}, configPath: none }), /unknown remote host "winbox" \(configured: \(none\)\)/);
  });

  test("a configured host resolves (file), and diskAlarm: true is carried only when set", () => {
    const h = resolveHost("winbox", { env: {}, configPath: HOSTS_CFG });
    assert.equal(h.name, "winbox");
    assert.equal(h.sshHost, "winbox-ssh");
    assert.equal(h.max, 1);
    assert.equal(h.diskAlarm, undefined);
    const cfg = path.join(tmpRoot, "disk-hosts.json");
    writeFileSync(cfg, JSON.stringify({ winbox: { sshHost: "winbox-ssh", diskAlarm: true }, b: { sshHost: "b", diskAlarm: "yes" } }));
    const m = loadHostMap({ env: {}, configPath: cfg });
    assert.equal(m.winbox.diskAlarm, true);
    assert.equal(m.b.diskAlarm, undefined);
  });

  test("supports JSON config file and VS_REMOTE_HOSTS overrides", () => {
    const cfg = path.join(tmpRoot, "remote-hosts.json");
    writeFileSync(cfg, JSON.stringify({ winbox: { sshHost: "winbox-ssh-lan", max: 2 }, box2: "winbox2" }));
    const m = loadHostMap({ env: { VS_REMOTE_HOSTS: "box3=win3:3" }, configPath: cfg });
    assert.equal(m.winbox.sshHost, "winbox-ssh-lan");
    assert.equal(m.winbox.max, 2);
    assert.equal(m.box2.sshHost, "winbox2");
    assert.equal(m.box3.sshHost, "win3");
    assert.equal(m.box3.max, 3);
  });

  test("unknown host error does not leak ssh aliases", () => {
    assert.throws(
      () => resolveHost("nope", { env: {}, configPath: HOSTS_CFG }),
      (err) => err.message.includes("unknown remote host") && err.message.includes("winbox") && !err.message.includes("winbox-ssh"),
    );
  });

  test("rejects sshHost values starting with dash or containing whitespace", () => {
    const badCfg = path.join(tmpRoot, "bad-hosts.json");
    writeFileSync(badCfg, JSON.stringify({ winbox: "-oProxyCommand=evil" }));
    assert.throws(() => loadHostMap({ env: {}, configPath: badCfg }), /invalid sshHost/);
    assert.throws(() => loadHostMap({ env: { VS_REMOTE_HOSTS: "winbox=-oBad=1" }, configPath: HOSTS_CFG }), /invalid sshHost/);
  });

  test("idea-2453: host map uses null prototype so Object.prototype keys never resolve as hosts", () => {
    const none = path.join(tmpRoot, "missing-proto.json");
    const m = loadHostMap({ env: {}, configPath: none });
    assert.equal(Object.getPrototypeOf(m), null);
    for (const k of ["constructor", "toString", "valueOf", "hasOwnProperty", "__proto__"]) {
      assert.equal(m[k], undefined, `loadHostMap()[${k}] must be undefined`);
    }
    for (const k of ["constructor", "toString", "valueOf", "hasOwnProperty"]) {
      assert.throws(() => resolveHost(k, { env: {}, configPath: none }), /unknown remote host/);
    }
    assert.throws(() => resolveHost("__proto__", { env: {}, configPath: none }), /invalid remote host/);
  });
});

describe("PowerShell encoding and wrapper", () => {
  test("encodePowerShell uses UTF-16LE base64", () => {
    const b64 = encodePowerShell('Write-Output "a b\\"c"');
    assert.equal(Buffer.from(b64, "base64").toString("utf16le"), 'Write-Output "a b\\"c"');
  });

  test("buildPsWrapper writes PID file and cleans up in finally", () => {
    const script = buildPsWrapper("exit 7", { pidFileName: "vs-remote-abc.pid" });
    assert.match(script, /vs-remote-abc\.pid/);
    assert.match(script, /Set-Content -LiteralPath \$__vsPidFile -Value \$PID/);
    assert.match(script, /try \{\nexit 7\n\} finally \{/);
    assert.match(script, /Remove-Item -LiteralPath \$__vsPidFile/);
  });

  test("buildKillPidPsCommand retries PID file read (~2s) and encodes taskkill /T /F /PID", () => {
    const cmd = buildKillPidPsCommand("vs-remote-abc.pid");
    assert.match(cmd, /^powershell -NoProfile -NonInteractive -EncodedCommand [A-Za-z0-9+/=]+$/);
    const b64 = cmd.split(" ").pop();
    const decoded = Buffer.from(b64, "base64").toString("utf16le");
    assert.match(decoded, /vs-remote-abc\.pid/);
    assert.match(decoded, /for \(\$i = 0; \$i -lt 20; \$i\+\+\)/);
    assert.match(decoded, /Start-Sleep -Milliseconds 100/);
    assert.match(decoded, /taskkill\.exe \/T \/F \/PID \$p\.Trim\(\)/);
  });
});

describe("stderr noise stripping", () => {
  test("strips CLIXML and OpenSSH post-quantum warnings while keeping real errors", () => {
    const raw = [
      "** WARNING: connection is not using a post-quantum key exchange algorithm.\r\n",
      '** This session may be vulnerable to "store now, decrypt later" attacks.\r\n',
      "** The server may need to be upgraded. See https://openssh.com/pq.html\r\n",
      "#< CLIXML\r\n",
      '<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04"><Obj S="progress" RefId="0"><MS><PR N="Record"><AV>Preparing modules</AV></PR></MS></Obj></Objs>\r\n',
      "real error line\r\n",
    ].join("");
    assert.equal(stripStderrNoise(raw), "real error line\r\n");
  });

  test("returns empty string when only noise is present", () => {
    const raw =
      "** WARNING: connection is not using a post-quantum key exchange algorithm.\n" +
      '#< CLIXML\n<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04"></Objs>';
    assert.equal(stripStderrNoise(raw), "");
  });

  test("preserves decoded Error lines from CLIXML while stripping XML boilerplate", () => {
    const raw =
      '#< CLIXML\r\n<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04">' +
      '<Obj S="progress" RefId="0"><MS><PR N="Record"><AV>Preparing</AV></PR></MS></Obj>' +
      '<S S="Error">boom &amp; fail_x000D__x000A_</S></Objs>';
    assert.equal(stripStderrNoise(raw), "boom & fail\r\n");
  });
});

describe("output cap and secret masking", () => {
  test("maskOutputSecrets keeps benign KEY=VAL lines while redacting tokens and secret env vars", () => {
    const fakeGh = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2";
    const out = maskOutputSecrets(`SLEEP_PID=12345\nAPI_KEY=secret999\ntok=${fakeGh}\nBearer abc123`);
    assert.match(out, /SLEEP_PID=12345/);
    assert.ok(!out.includes("secret999"));
    assert.ok(!out.includes(fakeGh));
    assert.ok(!out.includes("abc123"));
  });
  test("capTail keeps tail and adds truncation notice without splitting UTF-8", () => {
    const big = "é".repeat(200); // 400 bytes
    const res = capTail(big, 50, "stdout");
    assert.equal(res.truncated, true);
    assert.equal(res.totalBytes, 400);
    assert.match(res.text, /^\[vs remote: stdout truncated; showing last \d+ of 400 bytes\]\n/);
    assert.ok(!res.text.includes("\uFFFD"));
  });

  test("maskSecrets redacts tokens, Bearer, env assignments, and flags", () => {
    const fakeGh = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2";
    const fakeSk = "sk-" + "abcdefghij1234567890XYZ";
    const s = `API_KEY=secret123 cmd --token=${fakeGh} Bearer mytok123 ${fakeSk}`;
    const masked = maskSecrets(s);
    assert.ok(!masked.includes("secret123"));
    assert.ok(!masked.includes(fakeGh));
    assert.ok(!masked.includes("mytok123"));
    assert.ok(!masked.includes(fakeSk));
    assert.match(masked, /\[REDACTED\]/);
  });

  test("maskedCmdHead collapses whitespace and truncates at 80 chars", () => {
    const longCmd = "Write-Output   " + "x".repeat(120);
    const head = maskedCmdHead(longCmd, 80);
    assert.ok(head.length <= 80);
    assert.ok(head.endsWith("..."));
  });

  test("formatMetricLine includes host, agent, mode, exit, secs, masked cmd", () => {
    const line = formatMetricLine({
      host: "winbox",
      agentId: "rn-1234",
      mode: "ps",
      exitCode: 7,
      secs: 1.234,
      cmd: "exit 7 --token=supersecret",
    });
    assert.equal(line, 'remote: host=winbox agent=rn-1234 mode=ps exit=7 secs=1.23 cmd="exit 7 --token=[REDACTED]"');
  });

  test("cleanSshEnv strips secrets and agent tokens", () => {
    const env = cleanSshEnv({
      HOME: "/home/user",
      PATH: "/usr/bin",
      VS_AGENT_TOKEN: "secret-agent-tok",
      GH_TOKEN: "ghp_secret",
      ANTHROPIC_API_KEY: "sk-secret",
    });
    assert.equal(env.HOME, "/home/user");
    assert.equal(env.PATH, "/usr/bin");
    assert.equal(env.VS_AGENT_TOKEN, undefined);
    assert.equal(env.GH_TOKEN, undefined);
    assert.equal(env.ANTHROPIC_API_KEY, undefined);
  });
});

describe("runRemote (Block 1)", () => {
  test("H1: with no host config, vs remote refuses every host before any ssh spawn", async () => {
    const emptyHome = mkdtempSync(path.join(tmpdir(), "vs-remote-h1-"));
    try {
      for (const argv of [["winbox", "--ps", "--", "echo 1"], ["winbox", "--sh", "--", "true"], ["winbox", "--status"]]) {
        const stderr = makeWriter();
        let spawned = 0;
        let code;
        try {
          code = await runRemote(parseRemoteArgs(argv), {
            stdout: makeWriter(),
            stderr,
            env: { PATH: process.env.PATH, VIBESQUAD_HOME: emptyHome },
            lockDir: path.join(emptyHome, "locks"),
            spawnFn: () => { spawned++; return makeFakeChild(); },
          });
        } catch (e) {
          stderr.write(String(e?.message ?? e));
        }
        assert.notEqual(code, 0, argv.join(" "));
        assert.equal(spawned, 0, argv.join(" "));
        assert.match(stderr.text, /unknown remote host "winbox"/);
      }
    } finally {
      rmSync(emptyHome, { recursive: true, force: true });
    }
  });

  test("--gui without an agent identity refuses before any ssh or card (B4; full flow in test/remote-gui.test.mjs)", async () => {
    const stderr = makeWriter();
    let spawned = 0;
    const code = await runRemote(parseRemoteArgs(["winbox", "--gui", "--", "notepad.exe"]), {
      stderr,
      env: { PATH: process.env.PATH },
      configPath: HOSTS_CFG,
      spawnFn: () => { spawned++; return makeFakeChild(); },
      guiDeps: { guiApi: { post: async () => { throw new Error("must not post"); } } },
    });
    assert.equal(code, 1);
    assert.equal(spawned, 0);
    assert.match(stderr.text, /needs an agent identity/);
  });

  test("PS mode encodes command, strips CLIXML/PQ warnings, propagates exit code, and logs metric", async () => {
    const calls = [];
    const metrics = [];
    const stdout = makeWriter();
    const stderr = makeWriter();
    const spawnFn = (bin, args, opts) => {
      calls.push({ bin, args, opts });
      return makeFakeChild({
        stdout: 'a b"c\r\n',
        stderr:
          "** WARNING: connection is not using a post-quantum key exchange algorithm.\r\n" +
          '#< CLIXML\r\n<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04"></Objs>',
        code: 7,
      });
    };
    const code = await runRemote(parseRemoteArgs(["winbox", "--", 'Write-Output "a b\\"c"; exit 7']), {
      spawnFn,
      env: { VS_AGENT_ID: "rn-test1", PATH: "/usr/bin", VS_AGENT_TOKEN: "never-pass" },
      stdout,
      stderr,
      configPath: HOSTS_CFG,
      lockDir: defaultLockDir,
      logMetric: (t) => metrics.push(t),
    });
    assert.equal(code, 7);
    assert.equal(stdout.text, 'a b"c\r\n');
    assert.equal(stderr.text, "");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].bin, "ssh");
    assert.deepEqual(calls[0].args.slice(0, 6), ["-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "--", "winbox-ssh"]);
    assert.match(calls[0].args[6], /^powershell -NoProfile -NonInteractive -EncodedCommand /);
    assert.equal(calls[0].opts.env.VS_AGENT_TOKEN, undefined);
    assert.equal(metrics.length, 1);
    assert.match(metrics[0], /^remote: host=winbox agent=rn-test1 mode=ps exit=7 secs=/);
  });

  test("--sh mode wraps command with start marker and passes it to ssh after --", async () => {
    const calls = [];
    const stdout = makeWriter();
    const stderr = makeWriter();
    const spawnFn = (bin, args) => {
      calls.push({ bin, args });
      const m = /^\(echo (__VS_REMOTE_START_[0-9a-f]+__)\)>&2 & (.+)$/.exec(args[6]);
      return makeFakeChild({ stdout: "hi\r\n", stderr: m ? `${m[1]}\r\n` : "", code: 0 });
    };
    const code = await runRemote(parseRemoteArgs(["winbox", "--sh", "--", "echo hi"]), {
      spawnFn,
      env: {},
      stdout,
      stderr,
      configPath: HOSTS_CFG,
      lockDir: defaultLockDir,
    });
    assert.equal(code, 0);
    assert.equal(stdout.text, "hi\r\n");
    assert.equal(stderr.text, "");
    assert.deepEqual(calls[0].args.slice(0, 6), ["-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "--", "winbox-ssh"]);
    assert.match(calls[0].args[6], /^\(echo __VS_REMOTE_START_[0-9a-f]+__\)>&2 & echo hi$/);
  });

  test("rejects oversized PowerShell EncodedCommand (>MAX_WIN_CMD_LEN) with clear error before spawning ssh", async () => {
    const stderr = makeWriter();
    const hugeCmd = "Write-Output '" + "a".repeat(3500) + "'";
    const code = await runRemote(parseRemoteArgs(["winbox", "--", hugeCmd]), {
      spawnFn: () => {
        throw new Error("ssh should not be spawned when command exceeds Windows length limit");
      },
      env: {},
      stdout: makeWriter(),
      stderr,
      configPath: HOSTS_CFG,
      lockDir: defaultLockDir,
    });
    assert.equal(code, 1);
    assert.match(stderr.text, new RegExp(`exceeds Windows ${MAX_WIN_CMD_LEN}-char limit`));
  });

  test("enforces MAX_WIN_CMD_LEN (~8100) on the final wrapped remote string in both --ps and --sh modes", async () => {
    assert.ok(MAX_WIN_CMD_LEN <= 8100 && MAX_WIN_CMD_LEN >= 8000, `expected cap around 8100, got ${MAX_WIN_CMD_LEN}`);

    // --sh: raw cmd fits under 8100 by itself, but exceeds MAX_WIN_CMD_LEN once start-marker wrapper is added
    const rawSh = "echo " + "x".repeat(MAX_WIN_CMD_LEN - 10);
    assert.ok(rawSh.length <= MAX_WIN_CMD_LEN);
    const shErr = makeWriter();
    const shCode = await runRemote(parseRemoteArgs(["winbox", "--sh", "--", rawSh]), {
      spawnFn: () => {
        throw new Error("ssh should not be spawned when wrapped --sh command exceeds cap");
      },
      env: {},
      stdout: makeWriter(),
      stderr: shErr,
      configPath: HOSTS_CFG,
      lockDir: defaultLockDir,
    });
    assert.equal(shCode, 1);
    assert.match(shErr.text, new RegExp(`exceeds Windows ${MAX_WIN_CMD_LEN}-char limit`));

    // --ps: encoded command lands in the old 8101..8191 danger zone (margin for sshd's `cmd.exe /c `)
    const baseLen = `powershell -NoProfile -NonInteractive -EncodedCommand ${encodePowerShell(buildPsWrapper("", { pidFileName: "vs-remote-0123456789abcdef.pid", startMarker: "__VS_REMOTE_START_0123456789abcdef__" }))}`.length;
    const neededChars = Math.ceil(((MAX_WIN_CMD_LEN + 20 - baseLen) * 3) / 8);
    const borderlinePs = "#".repeat(neededChars);
    const encodedLen = `powershell -NoProfile -NonInteractive -EncodedCommand ${encodePowerShell(buildPsWrapper(borderlinePs, { pidFileName: "vs-remote-0123456789abcdef.pid", startMarker: "__VS_REMOTE_START_0123456789abcdef__" }))}`.length;
    assert.ok(encodedLen > MAX_WIN_CMD_LEN && encodedLen <= 8191, `expected borderline len in (${MAX_WIN_CMD_LEN}, 8191], got ${encodedLen}`);
    const psErr = makeWriter();
    const psCode = await runRemote(parseRemoteArgs(["winbox", "--", borderlinePs]), {
      spawnFn: () => {
        throw new Error("ssh should not be spawned for borderline 8101..8191 PS command");
      },
      env: {},
      stdout: makeWriter(),
      stderr: psErr,
      configPath: HOSTS_CFG,
      lockDir: defaultLockDir,
    });
    assert.equal(psCode, 1);
    assert.match(psErr.text, new RegExp(`exceeds Windows ${MAX_WIN_CMD_LEN}-char limit`));
  });

  test("--timeout kills remote PID tree via second ssh call and exits 124", async () => {
    const calls = [];
    const stderr = makeWriter();
    const spawnFn = (bin, args) => {
      calls.push({ bin, args });
      if (calls.length === 1) {
        return makeFakeChild({ hang: true });
      }
      // Second call is the taskkill helper
      return makeFakeChild({ code: 0, delayMs: 5 });
    };
    const code = await runRemote(parseRemoteArgs(["winbox", "--timeout", "0.05", "--", "Start-Sleep 60"]), {
      spawnFn,
      env: {},
      stdout: makeWriter(),
      stderr,
      configPath: HOSTS_CFG,
      lockDir: defaultLockDir,
    });
    assert.equal(code, EXIT_TIMEOUT);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].args[4], "--");
    const killB64 = calls[1].args[6].split(" ").pop();
    const killScript = Buffer.from(killB64, "base64").toString("utf16le");
    assert.match(killScript, /taskkill\.exe \/T \/F \/PID/);
    assert.match(stderr.text, /timed out/);
  });
});

describe("runRemote per-host lock (Block 2)", () => {
  test("--status prints idle when free, and holder info while busy", async () => {
    const lockDir = path.join(tmpRoot, "locks-status");
    const cfg = HOSTS_CFG;

    const idleOut = makeWriter();
    const idleCode = await runRemote(parseRemoteArgs(["winbox", "--status"]), {
      env: {},
      stdout: idleOut,
      stderr: makeWriter(),
      configPath: cfg,
      lockDir,
    });
    assert.equal(idleCode, 0);
    assert.match(idleOut.text, /winbox: idle/);

    let releaseFirst;
    const firstDone = runRemote(parseRemoteArgs(["winbox", "--", "Write-Output slow"]), {
      spawnFn: () => {
        const c = makeFakeChild({ hang: true });
        releaseFirst = () => c.emit("close", 0, null);
        return c;
      },
      env: { VS_AGENT_ID: "rn-holder1" },
      stdout: makeWriter(),
      stderr: makeWriter(),
      configPath: cfg,
      lockDir,
    });

    // Wait a tick for the lock file to be acquired
    await new Promise((r) => setTimeout(r, 20));

    const busyOut = makeWriter();
    const busyCode = await runRemote(parseRemoteArgs(["winbox", "--status"]), {
      env: {},
      stdout: busyOut,
      stderr: makeWriter(),
      configPath: cfg,
      lockDir,
    });
    assert.equal(busyCode, 0);
    assert.match(busyOut.text, /winbox: busy \(1\/1\)/);
    assert.match(busyOut.text, /rn-holder1/);
    assert.match(busyOut.text, /Write-Output slow/);

    // Second caller without --wait fails fast with exit 75
    const fastErr = makeWriter();
    const fastCode = await runRemote(parseRemoteArgs(["winbox", "--", "Write-Output fast"]), {
      spawnFn: () => {
        throw new Error("ssh should not be spawned when busy");
      },
      env: { VS_AGENT_ID: "rn-second" },
      stdout: makeWriter(),
      stderr: fastErr,
      configPath: cfg,
      lockDir,
    });
    assert.equal(fastCode, EXIT_BUSY);
    assert.match(fastErr.text, /busy/);
    assert.match(fastErr.text, /rn-holder1/);

    // Third caller with --wait queues until first releases
    const waitOut = makeWriter();
    const waitErr = makeWriter();
    const waitPromise = runRemote(parseRemoteArgs(["winbox", "--wait", "5", "--", "Write-Output queued"]), {
      spawnFn: () => makeFakeChild({ stdout: "queued-ok\n", code: 0, delayMs: 5 }),
      env: { VS_AGENT_ID: "rn-waiter" },
      stdout: waitOut,
      stderr: waitErr,
      configPath: cfg,
      lockDir,
      pollMs: 15,
    });

    await new Promise((r) => setTimeout(r, 40));
    releaseFirst();

    assert.equal(await firstDone, 0);
    assert.equal(await waitPromise, 0);
    assert.equal(waitOut.text, "queued-ok\n");
    assert.match(waitErr.text, /waiting for winbox/);

    // After both finish, status is idle again
    const afterOut = makeWriter();
    await runRemote(parseRemoteArgs(["winbox", "--status"]), {
      env: {},
      stdout: afterOut,
      stderr: makeWriter(),
      configPath: cfg,
      lockDir,
    });
    assert.match(afterOut.text, /winbox: idle/);
  });

  test("--wait exits 75 when slot does not free in time", async () => {
    const lockDir = path.join(tmpRoot, "locks-wait-timeout");
    const cfg = HOSTS_CFG;
    let releaseFirst;
    const first = runRemote(parseRemoteArgs(["winbox", "--", "Start-Sleep 10"]), {
      spawnFn: () => {
        const c = makeFakeChild({ hang: true });
        releaseFirst = () => c.emit("close", 0, null);
        return c;
      },
      env: { VS_AGENT_ID: "rn-blocker" },
      stdout: makeWriter(),
      stderr: makeWriter(),
      configPath: cfg,
      lockDir,
    });
    await new Promise((r) => setTimeout(r, 20));

    const err = makeWriter();
    const code = await runRemote(parseRemoteArgs(["winbox", "--wait", "0.06", "--", "echo hi"]), {
      spawnFn: () => {
        throw new Error("should not spawn");
      },
      env: {},
      stdout: makeWriter(),
      stderr: err,
      configPath: cfg,
      lockDir,
      pollMs: 15,
    });
    assert.equal(code, EXIT_BUSY);
    assert.match(err.text, /still busy/);

    releaseFirst();
    await first;
  });

  test("respects per-host max in config", async () => {
    const lockDir = path.join(tmpRoot, "locks-max2");
    const cfg = path.join(tmpRoot, "hosts-max2.json");
    writeFileSync(cfg, JSON.stringify({ winbox: { sshHost: "winbox-ssh", max: 2 } }));

    let rel1;
    let rel2;
    const p1 = runRemote(parseRemoteArgs(["winbox", "--", "one"]), {
      spawnFn: () => {
        const c = makeFakeChild({ hang: true });
        rel1 = () => c.emit("close", 0, null);
        return c;
      },
      env: {},
      stdout: makeWriter(),
      stderr: makeWriter(),
      configPath: cfg,
      lockDir,
    });
    await new Promise((r) => setTimeout(r, 15));
    const p2 = runRemote(parseRemoteArgs(["winbox", "--", "two"]), {
      spawnFn: () => {
        const c = makeFakeChild({ hang: true });
        rel2 = () => c.emit("close", 0, null);
        return c;
      },
      env: {},
      stdout: makeWriter(),
      stderr: makeWriter(),
      configPath: cfg,
      lockDir,
    });
    await new Promise((r) => setTimeout(r, 15));

    // Third fails fast
    const c3 = await runRemote(parseRemoteArgs(["winbox", "--", "three"]), {
      spawnFn: () => {
        throw new Error("should not spawn 3rd");
      },
      env: {},
      stdout: makeWriter(),
      stderr: makeWriter(),
      configPath: cfg,
      lockDir,
    });
    assert.equal(c3, EXIT_BUSY);

    rel1();
    rel2();
    assert.equal(await p1, 0);
    assert.equal(await p2, 0);
  });
});

describe("SSH connect retry and --scratch (Block 3)", () => {
  test("isRetryableSshConnectError requires anchored ssh-client-only stderr and empty stdout", () => {
    assert.equal(
      isRetryableSshConnectError({
        exitCode: 255,
        stdout: "",
        stderr: "kex_exchange_identification: read: Connection reset by peer\r\n",
      }),
      true,
    );
    assert.equal(
      isRetryableSshConnectError({
        exitCode: 255,
        stdout: "",
        stderr: "ssh: connect to host winbox-ssh port 22: Connection refused\r\n",
      }),
      true,
    );
    assert.equal(
      isRetryableSshConnectError({
        exitCode: 255,
        stdout: "",
        stderr:
          "** WARNING: connection is not using a post-quantum key exchange algorithm.\r\n" +
          "ssh: connect to host winbox-ssh port 22: Connection timed out\r\n",
      }),
      true,
    );
    // Must NOT retry unanchored connect text from a remote command (e.g. curl/app exiting 255)
    assert.equal(
      isRetryableSshConnectError({
        exitCode: 255,
        stdout: "",
        stderr: "curl: (7) Failed to connect: Connection refused\r\n",
      }),
      false,
    );
    assert.equal(
      isRetryableSshConnectError({
        exitCode: 255,
        stdout: "",
        stderr: "Connection refused\r\n",
      }),
      false,
    );
    // Must NOT retry when stderr mixes non-ssh remote output with an ssh-looking line
    assert.equal(
      isRetryableSshConnectError({
        exitCode: 255,
        stdout: "",
        stderr: "remote app started\r\nssh: connect to host other port 22: Connection refused\r\n",
      }),
      false,
    );
    // Must NOT retry if command produced stdout (already started)
    assert.equal(
      isRetryableSshConnectError({
        exitCode: 255,
        stdout: "started\n",
        stderr: "Connection reset by peer\n",
      }),
      false,
    );
    // Must NOT retry if PowerShell CLIXML appeared (already started)
    assert.equal(
      isRetryableSshConnectError({
        exitCode: 255,
        stdout: "",
        stderr: "#< CLIXML\nConnection reset by peer\n",
      }),
      false,
    );
    // Must NOT retry non-255 exit codes
    assert.equal(
      isRetryableSshConnectError({
        exitCode: 1,
        stdout: "",
        stderr: "ssh: connect to host winbox-ssh port 22: Connection refused\n",
      }),
      false,
    );
    // Must NOT retry auth/hostkey errors
    assert.equal(
      isRetryableSshConnectError({
        exitCode: 255,
        stdout: "",
        stderr: "Permission denied (publickey).\n",
      }),
      false,
    );
    // Must NOT retry on local timeout
    assert.equal(
      isRetryableSshConnectError({
        exitCode: 255,
        stdout: "",
        stderr: "Connection reset by peer\n",
        timedOut: true,
      }),
      false,
    );
  });

  test("runRemote retries ssh connect reset up to 2x and succeeds on 3rd attempt", async () => {
    const lockDir = path.join(tmpRoot, "locks-retry-ok");
    let attempts = 0;
    const stdout = makeWriter();
    const stderr = makeWriter();
    const spawnFn = () => {
      attempts++;
      if (attempts <= 2) {
        return makeFakeChild({
          code: 255,
          stderr: "kex_exchange_identification: Connection reset by peer\r\n",
          delayMs: 2,
        });
      }
      return makeFakeChild({ code: 0, stdout: "recovered\r\n", delayMs: 2 });
    };
    const code = await runRemote(parseRemoteArgs(["winbox", "--", "Write-Output recovered"]), {
      spawnFn,
      env: {},
      stdout,
      stderr,
      configPath: HOSTS_CFG,
      lockDir,
      retryDelaysMs: [5, 5],
    });
    assert.equal(code, 0);
    assert.equal(attempts, 3);
    assert.equal(stdout.text, "recovered\r\n");
    assert.equal(stderr.text, "");
  });

  test("runRemote stops after 2 retries (3 total attempts) and returns 255", async () => {
    const lockDir = path.join(tmpRoot, "locks-retry-fail");
    let attempts = 0;
    const stderr = makeWriter();
    const spawnFn = () => {
      attempts++;
      return makeFakeChild({
        code: 255,
        stderr: "ssh: connect to host winbox-ssh port 22: Connection refused\r\n",
        delayMs: 2,
      });
    };
    const code = await runRemote(parseRemoteArgs(["winbox", "--", "Write-Output hi"]), {
      spawnFn,
      env: {},
      stdout: makeWriter(),
      stderr,
      configPath: HOSTS_CFG,
      lockDir,
      retryDelaysMs: [5, 5],
    });
    assert.equal(code, 255);
    assert.equal(attempts, 3);
    assert.match(stderr.text, /Connection refused/);
  });

  test("runRemote never retries a remote --sh exit 255 with connect text on stderr", async () => {
    const lockDir = path.join(tmpRoot, "locks-no-retry-sh-255");
    let attempts = 0;
    const spawnFn = () => {
      attempts++;
      return makeFakeChild({
        code: 255,
        stdout: "",
        stderr: "curl: Connection refused\r\n",
        delayMs: 2,
      });
    };
    const code = await runRemote(parseRemoteArgs(["winbox", "--sh", "--", "echo Connection refused 1>&2 & exit /b 255"]), {
      spawnFn,
      env: {},
      stdout: makeWriter(),
      stderr: makeWriter(),
      configPath: HOSTS_CFG,
      lockDir,
      retryDelaysMs: [5, 5],
    });
    assert.equal(code, 255);
    assert.equal(attempts, 1);
  });

  test("start marker prevents retrying nested ssh exit 255 in --sh and --ps, and is stripped from stderr", async () => {
    const marker = makeStartMarker();
    assert.match(marker, /^__VS_REMOTE_START_[0-9a-f]{16}__$/);
    const nestedErr = `${marker}\r\nssh: connect to host other port 22: Connection refused\r\n`;
    assert.equal(hasStartMarker(nestedErr, marker), true);
    assert.equal(hasStartMarker("ssh: connect to host winbox-ssh port 22: Connection refused\r\n", marker), false);
    assert.equal(stripStartMarker(nestedErr, marker), "ssh: connect to host other port 22: Connection refused\r\n");

    // Direct classifier: marker absent -> retryable; marker present -> NOT retryable
    assert.equal(
      isRetryableSshConnectError({
        exitCode: 255,
        stdout: "",
        stderr: "ssh: connect to host winbox-ssh port 22: Connection refused\r\n",
        startMarker: marker,
      }),
      true,
    );
    assert.equal(
      isRetryableSshConnectError({
        exitCode: 255,
        stdout: "",
        stderr: nestedErr,
        startMarker: marker,
      }),
      false,
    );

    // End-to-end --sh: nested ssh fails with 255 after wrapper emitted marker -> runs once, marker stripped
    const lockDirSh = path.join(tmpRoot, "locks-nested-sh-255");
    let shAttempts = 0;
    const shStderr = makeWriter();
    const shCode = await runRemote(parseRemoteArgs(["winbox", "--sh", "--", "ssh -o BatchMode=yes 127.0.0.2 echo x"]), {
      spawnFn: (_bin, args) => {
        shAttempts++;
        const m = /^\(echo (__VS_REMOTE_START_[0-9a-f]+__)\)>&2 & /.exec(args[6]);
        assert.ok(m, `expected --sh start marker in remoteCmd, got: ${args[6]}`);
        return makeFakeChild({
          code: 255,
          stdout: "",
          stderr: `${m[1]}\r\nssh: connect to host 127.0.0.2 port 22: Connection refused\r\n`,
          delayMs: 2,
        });
      },
      env: {},
      stdout: makeWriter(),
      stderr: shStderr,
      configPath: HOSTS_CFG,
      lockDir: lockDirSh,
      retryDelaysMs: [5, 5],
    });
    assert.equal(shCode, 255);
    assert.equal(shAttempts, 1);
    assert.equal(shStderr.text, "ssh: connect to host 127.0.0.2 port 22: Connection refused\r\n");

    // End-to-end --sh: outer ssh connect fails (marker never arrived) -> retries 2x and succeeds
    const lockDirShRetry = path.join(tmpRoot, "locks-outer-sh-retry");
    let shRetryAttempts = 0;
    const shRetryOut = makeWriter();
    const shRetryErr = makeWriter();
    const shRetryCode = await runRemote(parseRemoteArgs(["winbox", "--sh", "--", "echo ok"]), {
      spawnFn: (_bin, args) => {
        shRetryAttempts++;
        if (shRetryAttempts === 1) {
          return makeFakeChild({
            code: 255,
            stdout: "",
            stderr: "ssh: connect to host winbox-ssh port 22: Connection refused\r\n",
            delayMs: 2,
          });
        }
        const m = /^\(echo (__VS_REMOTE_START_[0-9a-f]+__)\)>&2 & /.exec(args[6]);
        return makeFakeChild({ code: 0, stdout: "ok\r\n", stderr: `${m[1]}\r\n`, delayMs: 2 });
      },
      env: {},
      stdout: shRetryOut,
      stderr: shRetryErr,
      configPath: HOSTS_CFG,
      lockDir: lockDirShRetry,
      retryDelaysMs: [5, 5],
    });
    assert.equal(shRetryCode, 0);
    assert.equal(shRetryAttempts, 2);
    assert.equal(shRetryOut.text, "ok\r\n");
    assert.equal(shRetryErr.text, "");

    // End-to-end --ps: nested ssh fails with 255 after PS wrapper emitted marker -> runs once, marker stripped
    const lockDirPs = path.join(tmpRoot, "locks-nested-ps-255");
    let psAttempts = 0;
    const psStderr = makeWriter();
    const psCode = await runRemote(parseRemoteArgs(["winbox", "--", "ssh 127.0.0.2 echo x"]), {
      spawnFn: (_bin, args) => {
        psAttempts++;
        const b64 = args[6].split(" ").pop();
        const decoded = Buffer.from(b64, "base64").toString("utf16le");
        const m = /\[Console\]::Error\.WriteLine\('(__VS_REMOTE_START_[0-9a-f]+__)'\)/.exec(decoded);
        assert.ok(m, `expected PS start marker in decoded wrapper`);
        return makeFakeChild({
          code: 255,
          stdout: "",
          stderr: `${m[1]}\r\nssh: connect to host 127.0.0.2 port 22: Connection refused\r\n`,
          delayMs: 2,
        });
      },
      env: {},
      stdout: makeWriter(),
      stderr: psStderr,
      configPath: HOSTS_CFG,
      lockDir: lockDirPs,
      retryDelaysMs: [5, 5],
    });
    assert.equal(psCode, 255);
    assert.equal(psAttempts, 1);
    assert.equal(psStderr.text, "ssh: connect to host 127.0.0.2 port 22: Connection refused\r\n");
  });

  test("runRemote never retries a command that already produced stdout", async () => {
    const lockDir = path.join(tmpRoot, "locks-no-retry");
    let attempts = 0;
    const spawnFn = () => {
      attempts++;
      return makeFakeChild({
        code: 255,
        stdout: "partial output",
        stderr: "Connection reset by peer\r\n",
        delayMs: 2,
      });
    };
    const code = await runRemote(parseRemoteArgs(["winbox", "--", "Write-Output partial"]), {
      spawnFn,
      env: {},
      stdout: makeWriter(),
      stderr: makeWriter(),
      configPath: HOSTS_CFG,
      lockDir,
      retryDelaysMs: [5, 5],
    });
    assert.equal(code, 255);
    assert.equal(attempts, 1);
  });

  test("connect retries share a single --timeout budget", async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
    const lockDir = path.join(tmpRoot, "locks-retry-budget");
    const attemptStarts = [];
    const spawnFn = () => {
      attemptStarts.push(Date.now());
      return makeFakeChild({
        code: 255,
        stderr: "ssh: connect to host winbox-ssh port 22: Connection refused\r\n",
        delayMs: 15,
      });
    };
    const run = runRemote(parseRemoteArgs(["winbox", "--timeout", "0.05", "--", "Write-Output hi"]), {
      spawnFn,
      env: {},
      stdout: makeWriter(),
      stderr: makeWriter(),
      configPath: HOSTS_CFG,
      lockDir,
      retryDelaysMs: [15, 15],
    });

    // First failure at 15 ms, second start at 30 ms, second failure at 45 ms.
    // Only 5 ms of the second backoff fit before the shared deadline.
    for (const elapsed of [15, 15, 15, 5]) {
      t.mock.timers.tick(elapsed);
      await Promise.resolve(); // Let runRemote handle the completed attempt or backoff.
    }
    assert.equal(await run, EXIT_TIMEOUT);
    assert.deepEqual(attemptStarts, [0, 30]);
  });

  test("a retry receives only the remaining --timeout budget", async (t) => {
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 0 });
    let retryChild;
    const attemptStarts = [];
    const run = runRemote(parseRemoteArgs(["winbox", "--sh", "--timeout", "0.05", "--", "echo hi"]), {
      spawnFn: () => {
        attemptStarts.push(Date.now());
        if (attemptStarts.length === 2) {
          retryChild = makeFakeChild({ delayMs: 21 });
          return retryChild;
        }
        return makeFakeChild({
          code: 255,
          stderr: "ssh: connect to host winbox-ssh port 22: Connection refused\r\n",
          delayMs: 15,
        });
      },
      env: {},
      stdout: makeWriter(),
      stderr: makeWriter(),
      configPath: HOSTS_CFG,
      lockDir: path.join(tmpRoot, "locks-retry-attempt-timeout"),
      retryDelaysMs: [15],
    });

    t.mock.timers.tick(15); // First attempt fails.
    await Promise.resolve();
    t.mock.timers.tick(15); // Retry starts with 20 ms left.
    await Promise.resolve();
    t.mock.timers.tick(19);
    const signalBeforeDeadline = retryChild?.killSignal;
    t.mock.timers.tick(1);
    const signalAtDeadline = retryChild?.killSignal;
    t.mock.timers.tick(1); // The fake child closes at 51 ms, even if the timeout regresses.
    const code = await run;

    assert.deepEqual(attemptStarts, [0, 30]);
    assert.equal(signalBeforeDeadline, undefined);
    assert.equal(signalAtDeadline, "SIGTERM");
    assert.equal(code, EXIT_TIMEOUT);
  });

  test("--sh --scratch groups if-not-exist so cd and cmd run whether dir exists or not", () => {
    const sh = buildShCommand("echo run1 & cd", { scratch: true, agentId: "rn-abc123" });
    // Parse top-level cmd.exe chain: must start with parenthesized `(if not exist ... mkdir ...)` followed by `& cd /d ... && <cmd>`
    const m = /^\(if not exist "([^"]+)" mkdir "([^"]+)"\)\s*&\s*cd \/d "([^"]+)"\s*&&\s*(.+)$/.exec(sh);
    assert.ok(m, `expected grouped if-not-exist followed by & cd /d && cmd, got: ${sh}`);
    assert.equal(m[1], m[2]);
    assert.equal(m[2], m[3]);
    assert.equal(m[1], "%USERPROFILE%\\vs-scratch\\rn-abc123");
    assert.equal(m[4], "echo run1 & cd");
    // Simulate cmd.exe evaluation for BOTH dirExists=false and dirExists=true:
    for (const dirExists of [false, true]) {
      const ranMkdir = !dirExists;
      // Because `(if not exist ...)` is parenthesized before `&`, the `& cd /d ... && cmd` always runs:
      const ranCmd = true;
      assert.equal(ranCmd, true);
      assert.equal(ranMkdir, !dirExists);
    }
  });

  test("sanitizeScratchAgent and standalone PS --scratch prune avoids following junctions/reparse points", () => {
    assert.equal(sanitizeScratchAgent("rn-abc123"), "rn-abc123");
    assert.equal(sanitizeScratchAgent("../evil/path"), "evil-path");
    assert.equal(sanitizeScratchAgent(""), "owner");
    assert.equal(sanitizeScratchAgent(".."), "owner");

    // Per-call --scratch wrapper stays compact (only scratch dir setup + cd; prune moved out)
    const ps = buildPsWrapper("Get-Location", { pidFileName: "p.pid", scratch: true, agentId: "rn-abc123", startMarker: "__VS_REMOTE_START_0123456789abcdef__" });
    assert.match(ps, /vs-scratch/);
    assert.match(ps, /rn-abc123/);
    assert.match(ps, /Set-Location -LiteralPath \$__vsScratchDir/);
    assert.doesNotMatch(ps, /\.last-prune/);

    // Standalone prune script keeps the exact reparse-safe, newest-mtime, bounded walk logic
    const pruneScript = buildScratchPrunePsScript({ pidFileName: "prune.pid", agentId: "rn-abc123" });
    assert.match(pruneScript, /vs-scratch/);
    assert.match(pruneScript, /rn-abc123/);
    assert.match(pruneScript, /\.last-prune/);
    assert.match(pruneScript, /AddDays\(-7\)/);
    assert.match(pruneScript, /FileAttributes\]::ReparsePoint/);
    assert.match(pruneScript, /\[System\.IO\.Directory\]::GetFiles\(\$__vsCur\)/);
    assert.match(pruneScript, /\[System\.IO\.File\]::GetLastWriteTimeUtc\(\$__vsF\)\s*-ge\s*\$__vsCutoff/);
    assert.match(pruneScript, /\[System\.IO\.Directory\]::GetLastWriteTimeUtc\(\$__vsSub\)\s*-ge\s*\$__vsCutoff/);
    assert.match(pruneScript, new RegExp(`\\$__vsSeen\\s*-gt\\s*${SCRATCH_PRUNE_MAX_ENTRIES}`));
    assert.match(pruneScript, /\[System\.IO\.Directory\]::Delete\([^,]+,\s*\$false\)/);
    assert.match(pruneScript, /StartsWith\(\$__vsPrefix/);
    assert.match(pruneScript, /cmd\.exe \/c rd \/s \/q/);
    assert.doesNotMatch(pruneScript, /Remove-Item[^\n]*-Recurse/i);

    // Ordering invariant: recent-entry skip must execute BEFORE any nested reparse-point unlink or rd /s /q
    const recentSkipIdx = pruneScript.indexOf("if ($__vsRecent) { continue }");
    const unlinkNestedIdx = pruneScript.indexOf("foreach ($__vsL in $__vsLinks)");
    const rdIdx = pruneScript.indexOf("cmd.exe /c rd /s /q");
    assert.ok(recentSkipIdx > 0 && unlinkNestedIdx > recentSkipIdx && rdIdx > unlinkNestedIdx);

    // Encoded standalone prune command fits comfortably under MAX_WIN_CMD_LEN
    const pruneCmd = buildScratchPrunePsCommand({ pidFileName: "vs-remote-prune-0123456789abcdef.pid", agentId: "rn-abc123" });
    assert.ok(pruneCmd.length <= MAX_WIN_CMD_LEN, `expected prune cmd <= ${MAX_WIN_CMD_LEN}, got ${pruneCmd.length}`);
  });

  test("--scratch PS wrapper has >= 700 user chars of headroom and passes a ~300-char command", async () => {
    const marker = "__VS_REMOTE_START_0123456789abcdef__";
    const cmd700 = "Write-Output '" + "x".repeat(685) + "'";
    assert.ok(cmd700.length >= 700);
    const encoded700 = `powershell -NoProfile -NonInteractive -EncodedCommand ${encodePowerShell(
      buildPsWrapper(cmd700, { pidFileName: "vs-remote-0123456789abcdef.pid", scratch: true, agentId: "rn-abc123", startMarker: marker }),
    )}`;
    assert.ok(
      encoded700.length <= MAX_WIN_CMD_LEN,
      `expected --scratch wrapper with 700-char cmd to fit under ${MAX_WIN_CMD_LEN}, got ${encoded700.length}`,
    );

    // End-to-end runRemote with a ~300-char --scratch PS command
    const lockDir = path.join(tmpRoot, "locks-scratch-300");
    const pruneStateDir = path.join(tmpRoot, "prune-state-300");
    const cmd300 = "Write-Output '" + "a".repeat(285) + "'";
    assert.ok(cmd300.length >= 300);
    const stdout = makeWriter();
    const stderr = makeWriter();
    const code = await runRemote(parseRemoteArgs(["winbox", "--scratch", "--", cmd300]), {
      spawnFn: (_bin, args) => {
        const decoded = Buffer.from(args[6].split(" ").pop(), "base64").toString("utf16le");
        const m = /\[Console\]::Error\.WriteLine\('(__VS_REMOTE_START_[0-9a-f]+__)'\)/.exec(decoded);
        return makeFakeChild({ stdout: m ? "ran-300\r\n" : "", stderr: m ? `${m[1]}\r\n` : "", code: 0, delayMs: 2 });
      },
      env: { VS_AGENT_ID: "rn-headroom" },
      stdout,
      stderr,
      configPath: HOSTS_CFG,
      lockDir,
      pruneStateDir,
    });
    assert.equal(code, 0);
    assert.equal(stdout.text, "ran-300\r\n");
    assert.equal(stderr.text, "");
  });

  test("scratch prune runs separately only when due and is skipped on subsequent calls within the week", async () => {
    const lockDir = path.join(tmpRoot, "locks-prune-due");
    const pruneStateDir = path.join(tmpRoot, "prune-state-due");
    let fakeNow = Date.UTC(2026, 10, 30, 5, 0, 0);
    const invocations = [];
    const spawnFn = (_bin, args) => {
      const decoded = Buffer.from(args[6].split(" ").pop(), "base64").toString("utf16le");
      const isPrune = decoded.includes(".last-prune");
      invocations.push(isPrune ? "prune" : "user");
      const m = /\[Console\]::Error\.WriteLine\('(__VS_REMOTE_START_[0-9a-f]+__)'\)/.exec(decoded);
      return makeFakeChild({ stdout: isPrune ? "" : "ok\r\n", stderr: m ? `${m[1]}\r\n` : "", code: 0, delayMs: 2 });
    };

    const stamp = scratchPruneStampPath("winbox", { pruneStateDir });
    assert.equal(isScratchPruneDue(stamp, fakeNow), true);

    // 1st call: prune is due -> prune runs first, then user command
    const c1 = await runRemote(parseRemoteArgs(["winbox", "--scratch", "--", "Write-Output ok"]), {
      spawnFn,
      env: { VS_AGENT_ID: "rn-prune1" },
      stdout: makeWriter(),
      stderr: makeWriter(),
      configPath: HOSTS_CFG,
      lockDir,
      pruneStateDir,
      now: () => fakeNow,
    });
    assert.equal(c1, 0);
    assert.deepEqual(invocations, ["prune", "user"]);
    assert.equal(isScratchPruneDue(stamp, fakeNow), false);

    // 2nd call within the week (1 day later): prune is NOT due -> only user command runs
    fakeNow += 24 * 60 * 60 * 1000;
    const c2 = await runRemote(parseRemoteArgs(["winbox", "--scratch", "--", "Write-Output ok"]), {
      spawnFn,
      env: { VS_AGENT_ID: "rn-prune1" },
      stdout: makeWriter(),
      stderr: makeWriter(),
      configPath: HOSTS_CFG,
      lockDir,
      pruneStateDir,
      now: () => fakeNow,
    });
    assert.equal(c2, 0);
    assert.deepEqual(invocations, ["prune", "user", "user"]);

    // 3rd call after 7 days: prune is due again
    fakeNow += SCRATCH_PRUNE_INTERVAL_MS;
    const c3 = await runRemote(parseRemoteArgs(["winbox", "--scratch", "--", "Write-Output ok"]), {
      spawnFn,
      env: { VS_AGENT_ID: "rn-prune1" },
      stdout: makeWriter(),
      stderr: makeWriter(),
      configPath: HOSTS_CFG,
      lockDir,
      pruneStateDir,
      now: () => fakeNow,
    });
    assert.equal(c3, 0);
    assert.deepEqual(invocations, ["prune", "user", "user", "prune", "user"]);
  });

  test("scratch prune failure or timeout does not affect user command exit code or timeout budget", async () => {
    const lockDir = path.join(tmpRoot, "locks-prune-fail");
    const pruneStateDir = path.join(tmpRoot, "prune-state-fail");
    let callIdx = 0;
    const stdout = makeWriter();
    const stderr = makeWriter();
    const spawnFn = (_bin, args) => {
      callIdx++;
      const decoded = Buffer.from(args[6].split(" ").pop(), "base64").toString("utf16le");
      if (decoded.includes(".last-prune")) {
        // Prune fails with non-zero and noisy stderr
        return makeFakeChild({ code: 1, stdout: "prune-noise\n", stderr: "prune-err\n", delayMs: 2 });
      }
      const m = /\[Console\]::Error\.WriteLine\('(__VS_REMOTE_START_[0-9a-f]+__)'\)/.exec(decoded);
      return makeFakeChild({ code: 7, stdout: "user-out\r\n", stderr: `${m[1]}\r\n`, delayMs: 2 });
    };

    const code = await runRemote(parseRemoteArgs(["winbox", "--scratch", "--", "exit 7"]), {
      spawnFn,
      env: {},
      stdout,
      stderr,
      configPath: HOSTS_CFG,
      lockDir,
      pruneStateDir,
    });
    assert.equal(code, 7);
    assert.equal(callIdx, 2);
    assert.equal(stdout.text, "user-out\r\n");
    assert.equal(stderr.text, "");

    // Prune timeout (exceeding pruneTimeoutMs) must not eat the user's --timeout budget
    const lockDir2 = path.join(tmpRoot, "locks-prune-timeout");
    const pruneStateDir2 = path.join(tmpRoot, "prune-state-timeout");
    const stdout2 = makeWriter();
    const code2 = await runRemote(parseRemoteArgs(["winbox", "--scratch", "--timeout", "0.08", "--", "Write-Output survived"]), {
      spawnFn: (_bin, args) => {
        const decoded = Buffer.from(args[6].split(" ").pop(), "base64").toString("utf16le");
        if (decoded.includes(".last-prune")) return makeFakeChild({ hang: true });
        if (decoded.includes("taskkill.exe")) return makeFakeChild({ code: 0, delayMs: 2 });
        const m = /\[Console\]::Error\.WriteLine\('(__VS_REMOTE_START_[0-9a-f]+__)'\)/.exec(decoded);
        return makeFakeChild({ code: 0, stdout: "survived\r\n", stderr: `${m[1]}\r\n`, delayMs: 25 });
      },
      env: {},
      stdout: stdout2,
      stderr: makeWriter(),
      configPath: HOSTS_CFG,
      lockDir: lockDir2,
      pruneStateDir: pruneStateDir2,
      pruneTimeoutMs: 30,
    });
    assert.equal(code2, 0);
    assert.equal(stdout2.text, "survived\r\n");
  });
});
