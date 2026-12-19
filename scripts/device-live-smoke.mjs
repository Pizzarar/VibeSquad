// Live smoke for DeviceHost + the SDK setup over ssh (@and phone pane, P1b). NOT a unit test: it touches a real machine.
//   VS_DEVICE_HOST=ssh:mediapp node scripts/device-live-smoke.mjs [--no-boot]
// Env: VS_DEVICE_SDK_ROOT (default: the probe's Android Studio SDK), VS_SMOKE_AVD (default Pixel_10a), VS_SMOKE_GPU (default swiftshader_indirect),
//      VS_SMOKE_BOOT_TIMEOUT_MS (default 420000). Prints raw evidence; exit 1 if a hard check fails. Never opens an adb port beyond loopback.
import { spawn } from "node:child_process";
import { createDeviceHost, buildRemoteCommand, buildListenerCommand } from "../server/device-host.mjs";
import { createSetupContext, probe } from "../server/device-sdk-setup.mjs";

const hostSpec = process.env.VS_DEVICE_HOST || "";
if (!hostSpec.startsWith("ssh:")) { console.error("set VS_DEVICE_HOST=ssh:<alias>"); process.exit(2); }
const alias = hostSpec.slice(4);
const PORT = Number(process.env.VS_ADB_SERVER_PORT || 5137);
const t0 = Date.now();
const log = (...a) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1).padStart(6)}s]`, ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, pass, detail) => { results.push({ name, pass }); log(`${pass ? "PASS" : "FAIL"} ${name}${detail ? ` -- ${detail}` : ""}`); };

function sshRaw(remoteCmd, { timeoutMs = 60_000 } = {}) {
  const child = spawn("ssh", ["-o", "BatchMode=yes", "-o", "ClearAllForwardings=yes", "--", alias, remoteCmd], { stdio: ["ignore", "pipe", "pipe"] });
  const r = { child, out: "", err: "" };
  child.stdout.on("data", (d) => { r.out += d; }); child.stderr.on("data", (d) => { r.err += d; });
  r.done = new Promise((res) => { const t = setTimeout(() => child.kill("SIGKILL"), timeoutMs); child.on("close", (code, sig) => { clearTimeout(t); res({ code, sig, out: r.out, err: r.err }); }); });
  return r;
}
const clean = (s) => String(s).split(/\r?\n/).filter((l) => !/post-quantum|store now|server may need|openssh.com\/pq|^#< CLIXML|^<Objs|^\s*$/.test(l)).join("\n");
const adbRaw = (adb, args, o) => sshRaw(buildRemoteCommand(adb, ["-P", String(PORT), ...args], { adbServerPort: PORT }), o);
const psRaw = (script) => { const ctx = createSetupContext({ host: hostSpec, env: process.env }); return ctx.ps(script, { timeoutMs: 60_000 }); };
const listeners = async (port) => { const r = await sshRaw(buildListenerCommand(port)).done; return { code: r.code, addrs: clean(r.out).split("\n").filter(Boolean) }; };
const adbProcs = async () => { const r = await psRaw(`Get-CimInstance Win32_Process -Filter "Name='adb.exe'" | ForEach-Object { "$($_.ProcessId) $($_.CommandLine)" }`); if (r.code !== 0) throw new Error(`adb process query failed (code ${r.code})`); return clean(r.stdout); }; // empty stdout from a FAILED query is not "no process"

log(`host=${hostSpec} adbPort=${PORT}`);
const setupCtx = createSetupContext({ host: hostSpec, env: process.env });
const pr = await probe(setupCtx);
log("probe:", JSON.stringify(pr));
check("probe: sdk present", pr.sdkPresent);
check("probe: scrcpy at pin", pr.scrcpy.matchesPin, `version=${pr.scrcpy.version}`);
const sdkRoot = process.env.VS_DEVICE_SDK_ROOT || pr.sdkRoot;
const adb = `${sdkRoot}\\platform-tools\\adb.exe`;
const host = createDeviceHost({ host: hostSpec, sdkRoot });

let emu = null;
try {
// 1. adb devices through DeviceHost (this starts OUR adb server on PORT and verifies loopback).
const before = await host.listDevices();
log("host.listDevices():", JSON.stringify(before));
check("adb devices through DeviceHost", Array.isArray(before));

// Known gap: start-server on VS_ADB_SERVER_PORT is loopback-only.
const srv = await listeners(PORT);
log(`remote listeners on :${PORT}:`, JSON.stringify(srv));
check(`adb start-server on ${PORT} binds loopback only`, srv.code === 0 && srv.addrs.length > 0 && srv.addrs.every((a) => /^127\./.test(a) || a === "::1"), srv.addrs.join(","));
log("remote adb.exe processes:\n" + (await adbProcs()));

if (!process.argv.includes("--no-boot") && pr.accel.usable) {
  const avd = process.env.VS_SMOKE_AVD || "Pixel_10a";
  const tb = Date.now();
  try {
    emu = await host.bootEmulator(avd, { timeoutMs: Number(process.env.VS_SMOKE_BOOT_TIMEOUT_MS || 420_000), gpu: process.env.VS_SMOKE_GPU || "swiftshader_indirect" });
    const secs = ((Date.now() - tb) / 1000).toFixed(1);
    const bc = await host.shell(emu.id, ["getprop", "sys.boot_completed"]);
    log(`BOOT ${avd}: sys.boot_completed=${bc.stdout.trim()} boot_seconds=${secs}`);
    check(`boot ${avd} headless (-no-window -no-audio) to sys.boot_completed=1 (query exit 0)`, bc.code === 0 && bc.stdout.trim() === "1", `${secs}s code=${bc.code}`);
  } catch (e) { check(`boot ${avd}`, false, `${e.code}: ${e.message}`); }
} else {
  log(pr.accel.usable ? "boot skipped (--no-boot)" : `boot smoke pending WHPX (accel-check: ${JSON.stringify(pr.accel)})`);
}

// Known gap: forward bind on loopback, through DeviceHost (needs a device).
if (emu) {
  try {
    const f = await host.forward(emu.id, "localabstract:vs_smoke_probe");
    const l = await listeners(f.localPort);
    log(`DeviceHost.forward -> localPort ${f.localPort}; remote listeners:`, JSON.stringify(l));
    check("forward listener is loopback only (query succeeded)", l.code === 0 && l.addrs.length > 0 && l.addrs.every((a) => /^127\./.test(a) || a === "::1"), l.addrs.join(","));
    await host.removeForward(emu.id, f.localPort);
    { const after = await listeners(f.localPort); check("forward removed (query succeeded)", after.code === 0 && after.addrs.length === 0); }
  } catch (e) { check("host.forward", false, `${e.code}: ${e.message}`); }

  // Known gap: does sshd tear down the remote adb client when the ssh connection is killed?
  // (a) a long-lived remote adb client (shell sleep 90), killed at the ssh layer.
  const serial = await (async () => { const r = await sshRaw(buildRemoteCommand(adb, ["-P", String(PORT), "devices"], { adbServerPort: PORT })).done; return /^(emulator-\d+)\s+device/m.exec(r.out)?.[1]; })();
  if (!serial) check("find emulator serial for the ssh-kill test", false);
  else {
    const long = adbRaw(adb, ["-s", serial, "shell", "sleep", "90"]);
    await sleep(3000);
    const during = await adbProcs();
    log("adb.exe processes while the ssh client is alive:\n" + during);
    long.child.kill("SIGKILL"); log("SIGKILLed the local ssh client of the long-lived remote adb shell");
    const afterSamples = [];
    let waited = 0;
    for (const at of [2000, 8000, 15000]) { await sleep(at - waited); waited = at; afterSamples.push([at, await adbProcs()]); }
    for (const [ms, p] of afterSamples) log(`adb.exe processes ~${ms / 1000}s after the kill:\n${p}`);
    const lingering = afterSamples.at(-1)[1].split("\n").filter((l) => /\s-s\s+emulator-\d+\s+shell\s+sleep/.test(l) && !/fork-server/.test(l));
    log(`FINDING: remote adb client after the local ssh client was SIGKILLed: ${lingering.length ? `LINGERS (${lingering.length}); sshd does NOT tear it down on an abrupt drop` : "torn down"}`); // informational, not a pass/fail gate (see DEVICE_HOST.md)
    // (b) kill the ssh client mid-`forward`: afterwards no unknown forward listener may remain.
    const port = 41000 + Math.floor(Math.random() * 1000);
    const fw = adbRaw(adb, ["-s", serial, "forward", "--no-rebind", `tcp:${port}`, "localabstract:vs_smoke_kill"]);
    await sleep(50); fw.child.kill("SIGKILL");
    await sleep(4000);
    const afterFwd = await listeners(port);
    log(`listener on :${port} 4s after killing the ssh client mid-forward:`, JSON.stringify(afterFwd));
    log("(a forward the adb SERVER holds is expected to survive a killed client if it completed; it must be loopback-only and removable)");
    check("mid-forward ssh kill leaves no non-loopback listener (query succeeded)", afterFwd.code === 0 && afterFwd.addrs.every((a) => /^127\./.test(a) || a === "::1"), afterFwd.addrs.join(",") || "no listener");
    if (afterFwd.addrs.length) { const rm = await adbRaw(adb, ["-s", serial, "forward", "--remove", `tcp:${port}`]).done; log("cleanup forward --remove:", rm.code); { const lp = await listeners(port); check("leftover forward removed by cleanup (query succeeded)", lp.code === 0 && lp.addrs.length === 0); } }
  }
}
} catch (e) { check("smoke body", false, `${e.code ?? ""} ${e.message}`); }
finally {
  // Teardown always runs; each step checks its own result, and a failed query (nonzero exit / no output) is NOT cleanup success.
  if (emu) {
    try { await host.stopEmulator(emu.id); check("stopEmulator", true); } catch (e) { check("stopEmulator", false, `${e.code}: ${e.message}`); }
    await sleep(3000);
    const q = await psRaw(`Get-CimInstance Win32_Process | Where-Object { $_.Name -like 'qemu-system*' -or $_.Name -like 'emulator*' } | ForEach-Object { "$($_.ProcessId) $($_.Name)" }`).catch((e) => ({ code: -1, stdout: "", stderr: String(e.message) }));
    const emuProcs = clean(q.stdout);
    log("remote emulator/qemu processes after stop:\n" + (emuProcs || "(none)"));
    check("emulator stopped (query succeeded, no qemu/emulator process left)", q.code === 0 && emuProcs === "", q.code === 0 ? "" : `process query failed (code ${q.code}): ${String(q.stderr).slice(0, 120)}`);
  }
  // Stop OUR adb server (port 5137 only) through the host's own lifecycle (host.shutdown(): kill-server + stable-empty proof), then re-prove the port is empty independently.
  try { const sd = await host.shutdown(); check("host.shutdown() confirmed the adb server stopped", sd?.stopped === true); }
  catch (e) { check("host.shutdown() confirmed the adb server stopped", false, `${e.code}: ${e.message}`); }
  const end = await listeners(PORT);
  log(`after host.shutdown(), listeners on :${PORT}:`, JSON.stringify(end));
  check(`no listener left on ${PORT} (query succeeded)`, end.code === 0 && end.addrs.length === 0, end.code === 0 ? "" : `listener query failed (code ${end.code})`);
  const rem = await adbProcs().catch(() => null);
  check("no adb.exe process left (query succeeded)", rem !== null && rem === "", rem === null ? "process query failed" : rem);
}
const fails = results.filter((r) => !r.pass);
log(`SUMMARY ${results.length - fails.length}/${results.length} passed${fails.length ? `; FAILED: ${fails.map((f) => f.name).join("; ")}` : ""}`);
process.exit(fails.length ? 1 : 0);
