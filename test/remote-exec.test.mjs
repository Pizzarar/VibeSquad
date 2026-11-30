import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import {
  EXIT_BUSY,
  EXIT_GUI_HELD,
  EXIT_TIMEOUT,
  buildKillPidPsCommand,
  buildPsWrapper,
  buildShCommand,
  capTail,
  cleanSshEnv,
  encodePowerShell,
  formatMetricLine,
  isRetryableSshConnectError,
  loadHostMap,
  maskOutputSecrets,
  maskSecrets,
  maskedCmdHead,
  parseRemoteArgs,
  resolveHost,
  runRemote,
  sanitizeScratchAgent,
  stripStderrNoise,
} from "../cli/remote.mjs";

const tmpRoot = mkdtempSync(path.join(tmpdir(), "vs-remote-test-"));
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
    const o = parseRemoteArgs(["mediapp", "--", "exit 7"]);
    assert.equal(o.host, "mediapp");
    assert.equal(o.mode, "ps");
    assert.equal(o.cmd, "exit 7");
    assert.equal(o.timeoutSec, 600);
    assert.equal(o.waitSec, 0);
    assert.equal(o.scratch, false);
    assert.equal(o.status, false);
  });

  test("preserves flags inside command after --", () => {
    const o = parseRemoteArgs(["mediapp", "--sh", "--timeout", "30", "--wait=15", "--scratch", "--", "echo", "--unknown-flag", "hi"]);
    assert.equal(o.mode, "sh");
    assert.equal(o.timeoutSec, 30);
    assert.equal(o.waitSec, 15);
    assert.equal(o.scratch, true);
    assert.equal(o.cmd, "echo --unknown-flag hi");
  });

  test("supports --status without a command", () => {
    const o = parseRemoteArgs(["mediapp", "--status", "--json"]);
    assert.equal(o.host, "mediapp");
    assert.equal(o.status, true);
    assert.equal(o.json, true);
    assert.equal(o.cmd, "");
  });

  test("supports --gui flag", () => {
    const o = parseRemoteArgs(["mediapp", "--gui", "--", "notepad.exe"]);
    assert.equal(o.gui, true);
    assert.equal(o.host, "mediapp");
  });

  test("supports --help / -h / empty", () => {
    assert.equal(parseRemoteArgs([]).help, true);
    assert.equal(parseRemoteArgs(["--help"]).help, true);
    assert.equal(parseRemoteArgs(["-h"]).help, true);
    assert.equal(parseRemoteArgs(["mediapp", "--help"]).help, true);
  });

  test("rejects --ps + --sh, missing host, missing cmd, bad numbers, unknown flags", () => {
    assert.throws(() => parseRemoteArgs(["mediapp", "--ps", "--sh", "--", "echo 1"]), /cannot combine --ps and --sh/);
    assert.throws(() => parseRemoteArgs(["--sh", "--", "echo 1"]), /missing <host>/);
    assert.throws(() => parseRemoteArgs(["mediapp"]), /missing <cmd>/);
    assert.throws(() => parseRemoteArgs(["mediapp", "--timeout", "0", "--", "echo 1"]), /--timeout/);
    assert.throws(() => parseRemoteArgs(["mediapp", "--wait", "-1", "--", "echo 1"]), /--wait/);
    assert.throws(() => parseRemoteArgs(["mediapp", "--bogus", "--", "echo 1"]), /unknown option/);
    assert.throws(() => parseRemoteArgs(["mediapp", "--status", "--", "echo 1"]), /--status does not take a command/);
  });
});

describe("host map", () => {
  test("defaults mediapp -> devpc with max 1", () => {
    const h = resolveHost("mediapp", { env: {}, configPath: path.join(tmpRoot, "missing.json") });
    assert.equal(h.name, "mediapp");
    assert.equal(h.sshHost, "devpc");
    assert.equal(h.max, 1);
  });

  test("supports JSON config file and VS_REMOTE_HOSTS overrides", () => {
    const cfg = path.join(tmpRoot, "remote-hosts.json");
    writeFileSync(cfg, JSON.stringify({ mediapp: { sshHost: "devpc-lan", max: 2 }, box2: "winbox2" }));
    const m = loadHostMap({ env: { VS_REMOTE_HOSTS: "box3=win3:3" }, configPath: cfg });
    assert.equal(m.mediapp.sshHost, "devpc-lan");
    assert.equal(m.mediapp.max, 2);
    assert.equal(m.box2.sshHost, "winbox2");
    assert.equal(m.box3.sshHost, "win3");
    assert.equal(m.box3.max, 3);
  });

  test("unknown host error does not leak ssh aliases", () => {
    assert.throws(
      () => resolveHost("nope", { env: {}, configPath: path.join(tmpRoot, "missing.json") }),
      (err) => err.message.includes("unknown remote host") && err.message.includes("mediapp") && !err.message.includes("devpc"),
    );
  });

  test("rejects sshHost values starting with dash or containing whitespace", () => {
    const badCfg = path.join(tmpRoot, "bad-hosts.json");
    writeFileSync(badCfg, JSON.stringify({ mediapp: "-oProxyCommand=evil" }));
    assert.throws(() => loadHostMap({ env: {}, configPath: badCfg }), /invalid sshHost/);
    assert.throws(() => loadHostMap({ env: { VS_REMOTE_HOSTS: "mediapp=-oBad=1" }, configPath: path.join(tmpRoot, "missing.json") }), /invalid sshHost/);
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
      host: "mediapp",
      agentId: "rn-1234",
      mode: "ps",
      exitCode: 7,
      secs: 1.234,
      cmd: "exit 7 --token=supersecret",
    });
    assert.equal(line, 'remote: host=mediapp agent=rn-1234 mode=ps exit=7 secs=1.23 cmd="exit 7 --token=[REDACTED]"');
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
  test("--gui prints held message and exits 64", async () => {
    const stderr = makeWriter();
    const code = await runRemote(parseRemoteArgs(["mediapp", "--gui", "--", "notepad.exe"]), { stderr });
    assert.equal(code, EXIT_GUI_HELD);
    assert.match(stderr.text, /not available yet \(idea-1395 block 4\)/);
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
    const code = await runRemote(parseRemoteArgs(["mediapp", "--", 'Write-Output "a b\\"c"; exit 7']), {
      spawnFn,
      env: { VS_AGENT_ID: "rn-test1", PATH: "/usr/bin", VS_AGENT_TOKEN: "never-pass" },
      stdout,
      stderr,
      configPath: path.join(tmpRoot, "missing.json"),
      lockDir: defaultLockDir,
      logMetric: (t) => metrics.push(t),
    });
    assert.equal(code, 7);
    assert.equal(stdout.text, 'a b"c\r\n');
    assert.equal(stderr.text, "");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].bin, "ssh");
    assert.deepEqual(calls[0].args.slice(0, 6), ["-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "--", "devpc"]);
    assert.match(calls[0].args[6], /^powershell -NoProfile -NonInteractive -EncodedCommand /);
    assert.equal(calls[0].opts.env.VS_AGENT_TOKEN, undefined);
    assert.equal(metrics.length, 1);
    assert.match(metrics[0], /^remote: host=mediapp agent=rn-test1 mode=ps exit=7 secs=/);
  });

  test("--sh mode passes command raw to ssh after --", async () => {
    const calls = [];
    const stdout = makeWriter();
    const spawnFn = (bin, args) => {
      calls.push({ bin, args });
      return makeFakeChild({ stdout: "hi\r\n", code: 0 });
    };
    const code = await runRemote(parseRemoteArgs(["mediapp", "--sh", "--", "echo hi"]), {
      spawnFn,
      env: {},
      stdout,
      stderr: makeWriter(),
      configPath: path.join(tmpRoot, "missing.json"),
      lockDir: defaultLockDir,
    });
    assert.equal(code, 0);
    assert.equal(stdout.text, "hi\r\n");
    assert.deepEqual(calls[0].args.slice(0, 6), ["-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "--", "devpc"]);
    assert.equal(calls[0].args[6], "echo hi");
  });

  test("rejects oversized PowerShell EncodedCommand (>8191 chars) with clear error before spawning ssh", async () => {
    const stderr = makeWriter();
    const hugeCmd = "Write-Output '" + "a".repeat(3500) + "'";
    const code = await runRemote(parseRemoteArgs(["mediapp", "--", hugeCmd]), {
      spawnFn: () => {
        throw new Error("ssh should not be spawned when command exceeds Windows length limit");
      },
      env: {},
      stdout: makeWriter(),
      stderr,
      configPath: path.join(tmpRoot, "missing.json"),
      lockDir: defaultLockDir,
    });
    assert.equal(code, 1);
    assert.match(stderr.text, /exceeds Windows 8191-char limit/);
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
    const code = await runRemote(parseRemoteArgs(["mediapp", "--timeout", "0.05", "--", "Start-Sleep 60"]), {
      spawnFn,
      env: {},
      stdout: makeWriter(),
      stderr,
      configPath: path.join(tmpRoot, "missing.json"),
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
    const cfg = path.join(tmpRoot, "missing.json");

    const idleOut = makeWriter();
    const idleCode = await runRemote(parseRemoteArgs(["mediapp", "--status"]), {
      env: {},
      stdout: idleOut,
      stderr: makeWriter(),
      configPath: cfg,
      lockDir,
    });
    assert.equal(idleCode, 0);
    assert.match(idleOut.text, /mediapp: idle/);

    let releaseFirst;
    const firstDone = runRemote(parseRemoteArgs(["mediapp", "--", "Write-Output slow"]), {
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
    const busyCode = await runRemote(parseRemoteArgs(["mediapp", "--status"]), {
      env: {},
      stdout: busyOut,
      stderr: makeWriter(),
      configPath: cfg,
      lockDir,
    });
    assert.equal(busyCode, 0);
    assert.match(busyOut.text, /mediapp: busy \(1\/1\)/);
    assert.match(busyOut.text, /rn-holder1/);
    assert.match(busyOut.text, /Write-Output slow/);

    // Second caller without --wait fails fast with exit 75
    const fastErr = makeWriter();
    const fastCode = await runRemote(parseRemoteArgs(["mediapp", "--", "Write-Output fast"]), {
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
    const waitPromise = runRemote(parseRemoteArgs(["mediapp", "--wait", "5", "--", "Write-Output queued"]), {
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
    assert.match(waitErr.text, /waiting for mediapp/);

    // After both finish, status is idle again
    const afterOut = makeWriter();
    await runRemote(parseRemoteArgs(["mediapp", "--status"]), {
      env: {},
      stdout: afterOut,
      stderr: makeWriter(),
      configPath: cfg,
      lockDir,
    });
    assert.match(afterOut.text, /mediapp: idle/);
  });

  test("--wait exits 75 when slot does not free in time", async () => {
    const lockDir = path.join(tmpRoot, "locks-wait-timeout");
    const cfg = path.join(tmpRoot, "missing.json");
    let releaseFirst;
    const first = runRemote(parseRemoteArgs(["mediapp", "--", "Start-Sleep 10"]), {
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
    const code = await runRemote(parseRemoteArgs(["mediapp", "--wait", "0.06", "--", "echo hi"]), {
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
    writeFileSync(cfg, JSON.stringify({ mediapp: { sshHost: "devpc", max: 2 } }));

    let rel1;
    let rel2;
    const p1 = runRemote(parseRemoteArgs(["mediapp", "--", "one"]), {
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
    const p2 = runRemote(parseRemoteArgs(["mediapp", "--", "two"]), {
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
    const c3 = await runRemote(parseRemoteArgs(["mediapp", "--", "three"]), {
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
        stderr: "ssh: connect to host devpc port 22: Connection refused\r\n",
      }),
      true,
    );
    assert.equal(
      isRetryableSshConnectError({
        exitCode: 255,
        stdout: "",
        stderr:
          "** WARNING: connection is not using a post-quantum key exchange algorithm.\r\n" +
          "ssh: connect to host devpc port 22: Connection timed out\r\n",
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
        stderr: "ssh: connect to host devpc port 22: Connection refused\n",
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
    const code = await runRemote(parseRemoteArgs(["mediapp", "--", "Write-Output recovered"]), {
      spawnFn,
      env: {},
      stdout,
      stderr,
      configPath: path.join(tmpRoot, "missing.json"),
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
        stderr: "ssh: connect to host devpc port 22: Connection refused\r\n",
        delayMs: 2,
      });
    };
    const code = await runRemote(parseRemoteArgs(["mediapp", "--", "Write-Output hi"]), {
      spawnFn,
      env: {},
      stdout: makeWriter(),
      stderr,
      configPath: path.join(tmpRoot, "missing.json"),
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
    const code = await runRemote(parseRemoteArgs(["mediapp", "--sh", "--", "echo Connection refused 1>&2 & exit /b 255"]), {
      spawnFn,
      env: {},
      stdout: makeWriter(),
      stderr: makeWriter(),
      configPath: path.join(tmpRoot, "missing.json"),
      lockDir,
      retryDelaysMs: [5, 5],
    });
    assert.equal(code, 255);
    assert.equal(attempts, 1);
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
    const code = await runRemote(parseRemoteArgs(["mediapp", "--", "Write-Output partial"]), {
      spawnFn,
      env: {},
      stdout: makeWriter(),
      stderr: makeWriter(),
      configPath: path.join(tmpRoot, "missing.json"),
      lockDir,
      retryDelaysMs: [5, 5],
    });
    assert.equal(code, 255);
    assert.equal(attempts, 1);
  });

  test("connect retries share a single --timeout budget", async () => {
    const lockDir = path.join(tmpRoot, "locks-retry-budget");
    let attempts = 0;
    const spawnFn = () => {
      attempts++;
      return makeFakeChild({
        code: 255,
        stderr: "ssh: connect to host devpc port 22: Connection refused\r\n",
        delayMs: 35,
      });
    };
    const code = await runRemote(parseRemoteArgs(["mediapp", "--timeout", "0.05", "--", "Write-Output hi"]), {
      spawnFn,
      env: {},
      stdout: makeWriter(),
      stderr: makeWriter(),
      configPath: path.join(tmpRoot, "missing.json"),
      lockDir,
      retryDelaysMs: [30, 30],
    });
    assert.equal(code, EXIT_TIMEOUT);
    assert.ok(attempts <= 2, `expected shared budget to stop before 3rd attempt, got ${attempts}`);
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

  test("sanitizeScratchAgent and PS --scratch prune avoids following junctions/reparse points", () => {
    assert.equal(sanitizeScratchAgent("rn-abc123"), "rn-abc123");
    assert.equal(sanitizeScratchAgent("../evil/path"), "evil-path");
    assert.equal(sanitizeScratchAgent(""), "owner");
    assert.equal(sanitizeScratchAgent(".."), "owner");

    const ps = buildPsWrapper("Get-Location", { pidFileName: "p.pid", scratch: true, agentId: "rn-abc123" });
    assert.match(ps, /vs-scratch/);
    assert.match(ps, /rn-abc123/);
    assert.match(ps, /\.last-prune/);
    assert.match(ps, /AddDays\(-7\)/);
    assert.match(ps, /Set-Location -LiteralPath \$__vsScratchDir/);
    // Junction safety: must check ReparsePoint, delete links via [System.IO.Directory]::Delete($..., $false),
    // assert StartsWith($__vsPrefix), delete remaining dirs via cmd.exe /c rd /s /q, and NEVER use Remove-Item -Recurse.
    assert.match(ps, /FileAttributes\]::ReparsePoint/);
    assert.match(ps, /\[System\.IO\.Directory\]::Delete\([^,]+,\s*\$false\)/);
    assert.match(ps, /StartsWith\(\$__vsPrefix/);
    assert.match(ps, /cmd\.exe \/c rd \/s \/q/);
    assert.doesNotMatch(ps, /Remove-Item[^\n]*-Recurse/i);
  });
});
