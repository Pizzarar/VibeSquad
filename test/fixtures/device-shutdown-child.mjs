// Child process for test/device-routes.test.mjs "H1 r2: SIGTERM ..." and "RP5 ...": a device-routes server on the fake host
// with installDeviceShutdown wired like serve.mjs. The fake host's own `events` (spawned, forward, forward-removed,
// server-stopped, stop-failed, lease-closed, lease-stuck, shutdown, adb-killed) and the closeAll() result go to stdout as
// JSON lines; installDeviceShutdown logs (SHUTDOWN_UNCONFIRMED) go to stderr.
// argv[2]: JSON {delays?, failStop?}: `failStop: n` makes the next n server stops fail, so the lease ends `stuck`.
import { createServer } from "node:http";
import { createDeviceRoutes, installDeviceShutdown } from "../../server/device-routes.mjs";
import { createFakeDeviceHost } from "../../server/device-fake.mjs";
import { DeviceStream } from "../../server/device-stream.mjs";

const { delays = {}, failStop = 0 } = JSON.parse(process.argv[2] ?? "{}");
const out = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
const host = createFakeDeviceHost({ fps: 20, delays, devices: [{ id: "dev_fakeemulator01", serial: "dev_fakeemulator01", state: "device", kind: "emulator" }] });
host.fail.stop = failStop;
for (const ev of ["spawned", "forward", "forward-removed", "remove-failed", "server-stopped", "stop-failed", "lease-closed", "lease-stuck", "shutdown", "adb-killed"]) {
  host.events.on(ev, (d) => out({ ev, ...d }));
}
const routes = createDeviceRoutes({ getHost: () => host, streamFactory: (h, id) => new DeviceStream(h, id, { skipPush: true, retryMs: 5 }), pingMs: 0 });
installDeviceShutdown(async () => {
  out({ ev: "closeAll-start", sessions: routes.sessions.size });
  const r = await routes.closeAll();
  out({ ev: "closeAll-done", results: r.map((x) => ({ id: x.id, ok: x.ok, code: x.error?.code ?? null })), servers: host.servers.size, forwards: host.forwards.size, sessions: routes.sessions.size, lease: host.leaseState("dev_fakeemulator01") });
  return r;
}, { timeoutMs: 5000 });
const server = createServer((req, res) => { const r = routes.handleHttp(req, res); if (!r) { res.statusCode = 404; res.end(); } });
server.on("upgrade", routes.upgradeListener);
server.listen(0, "127.0.0.1", () => out({ ev: "listening", port: server.address().port }));
