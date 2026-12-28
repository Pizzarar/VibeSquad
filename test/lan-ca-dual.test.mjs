// idea-3772 B1+B2: dual CA (ca-lan) on the Home LAN listener when a Meshnet host's LAN IP is not covered by the
// primary CA. Uses real openssl certs in temp dirs only and asserts live ~/.vibesquad/tls is never touched.
// RFC 5737 / RFC 6598 / RFC 2606 documentation addresses only.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { connect as tlsConnect } from "node:tls";
import { pathToFileURL } from "node:url";
import { after, afterEach, beforeEach, describe, test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { transformSync } from "rolldown/utils";

const MESH_IP = "100.64.0.10";
const MESH_HOST = "forge.example.test";
const LAN_A = "192.0.2.10";
const LAN_B = "192.0.2.55";
const LAN_C = "198.51.100.42";
const REAL_TLS_DIR = resolve(homedir(), ".vibesquad", "tls");

const baseHome = mkdtempSync(join(tmpdir(), "vs-lan-ca-dual-base-"));
process.env.VIBESQUAD_HOME = baseHome;
process.env.PASEO_HOME = join(baseHome, "paseo");
process.env.PASEO_DAEMON = "127.0.0.1:1";
writeFileSync(join(baseHome, "teams.json"), JSON.stringify({ teams: [] }));

const auth = await import("../server/auth.mjs");
const api = await import("../server/vibesquad-api.mjs");
const cli = await import("../cli/vs.mjs");
const { createMeshnetMux } = await import("../server/serve.mjs");
const { createSyntheticRequest } = await import("../server/relay-tunnel.mjs");
const { mapRemoteError } = await import("../src/remoteSession.ts");

// Transpile PairDeviceModal.tsx standalone (same seam as test/lan-pair-honest.test.mjs).
const modDir = mkdtempSync(join(tmpdir(), "vs-lan-ca-dual-modal-"));
const reactUrl = import.meta.resolve("react");
writeFileSync(
  join(modDir, "TeamActions.mjs"),
  `import React from ${JSON.stringify(reactUrl)};\nexport function Modal({ title, children, footer }) { return React.createElement("div", { "data-title": title }, children, footer); }\n`,
);
writeFileSync(
  join(modDir, "ui.mjs"),
  `import React from ${JSON.stringify(reactUrl)};\nexport function Ago({ iso }) { return React.createElement("span", null, iso); }\n`,
);
const modalSrc = readFileSync(resolve(import.meta.dirname, "..", "src", "PairDeviceModal.tsx"), "utf8");
const phonePairLogicUrl = pathToFileURL(resolve(import.meta.dirname, "..", "src", "phonePairLogic.ts")).href;
const transpiled = transformSync("PairDeviceModal.tsx", modalSrc, { lang: "tsx", jsx: { runtime: "classic" } })
  .code.replace(/^/, `import React from ${JSON.stringify(reactUrl)};\n`)
  .replace('"react"', JSON.stringify(reactUrl))
  .replace('"./TeamActions"', '"./TeamActions.mjs"')
  .replace('"./ui"', '"./ui.mjs"')
  .replace('"./phonePairLogic"', JSON.stringify(phonePairLogicUrl));
const modFile = join(modDir, "PairDeviceModal.mjs");
writeFileSync(modFile, transpiled);
const { PairDeviceModal } = await import(pathToFileURL(modFile).href);

const renderModal = (initialPair, initialRole = "owner", initialNetworkMode) =>
  renderToStaticMarkup(React.createElement(PairDeviceModal, { onClose: () => {}, initialPair, initialRole, initialNetworkMode }));

function assertIsolatedTlsDir() {
  const dir = resolve(auth.tlsDir());
  assert.notEqual(dir, REAL_TLS_DIR, "tests must never use live ~/.vibesquad/tls");
  assert.equal(dir.startsWith(REAL_TLS_DIR + "/"), false, "tests must never live inside ~/.vibesquad/tls");
  assert.equal(dir.startsWith(resolve(tmpdir())), true, "tlsDir must be inside temp dir");
}

function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function mockRes() {
  const headers = {};
  let body = Buffer.alloc(0);
  return {
    statusCode: 0,
    headers,
    setHeader(k, v) {
      headers[String(k).toLowerCase()] = v;
    },
    getHeader(k) {
      return headers[String(k).toLowerCase()];
    },
    end(chunk) {
      if (chunk !== undefined) {
        const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
        body = Buffer.concat([body, b]);
      }
      this.body = body;
      this.text = body.toString("utf8");
    },
  };
}

function setNetEnv({ meshnetIp = "", lanIp = "", meshnetHost = MESH_HOST } = {}) {
  const ifaces = {
    lo: [{ address: "127.0.0.1", family: "IPv4", internal: true, netmask: "255.0.0.0", mac: "00:00:00:00:00:00" }],
  };
  if (lanIp) {
    ifaces.eth0 = [{ address: lanIp, family: "IPv4", internal: false, netmask: "255.255.255.0", mac: "00:11:22:33:44:55" }];
  }
  if (meshnetIp) {
    ifaces.tailscale0 = [{ address: meshnetIp, family: "IPv4", internal: false, netmask: "255.192.0.0", mac: "00:00:00:00:00:00" }];
  }
  auth.setNetInterfacesForTest(ifaces);
  process.env.VIBESQUAD_MESHNET_HOST = meshnetHost;
  if (meshnetIp) process.env.VIBESQUAD_MESHNET_IP = meshnetIp;
  else delete process.env.VIBESQUAD_MESHNET_IP;
  if (lanIp) process.env.VIBESQUAD_LAN_IP = lanIp;
  else delete process.env.VIBESQUAD_LAN_IP;
}

function rawHttpGet(port, path, hostHeader = `127.0.0.1:${port}`) {
  return new Promise((ok, fail) => {
    const req = httpRequest({ host: "127.0.0.1", port, path, method: "GET", headers: { host: hostHeader } }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => ok({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on("error", fail);
    req.end();
  });
}

function rawHttpsGet(port, path, ca, hostHeader = `127.0.0.1:${port}`) {
  return new Promise((ok, fail) => {
    const req = httpsRequest(
      { host: "127.0.0.1", port, path, method: "GET", ca, servername: "localhost", headers: { host: hostHeader } },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => ok({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      },
    );
    req.on("error", fail);
    req.end();
  });
}

function runAsync(cmd, args, timeoutMs = 15000) {
  return new Promise((ok) => {
    const p = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], timeout: timeoutMs, windowsHide: true });
    let out = "";
    p.stdout.on("data", (c) => (out += c));
    p.stderr.on("data", (c) => (out += c));
    p.on("close", (code) => ok({ code, out }));
    p.on("error", (e) => ok({ code: -1, out: `${out}\n${e.message}` }));
  });
}

async function callPairStart() {
  const req = {
    method: "POST",
    url: "/__vibesquad/pair/start",
    headers: { "x-vibesquad-token": auth.getLocalToken(), "content-type": "application/json", host: "127.0.0.1:4180" },
    socket: { remoteAddress: "127.0.0.1", localAddress: "127.0.0.1", localPort: 4180 },
    on() {},
  };
  const res = mockRes();
  await auth.handlePairStart(req, res, async () => ({ role: "owner" }));
  return { status: res.statusCode, body: JSON.parse(res.text) };
}

function callDevices() {
  const req = {
    method: "GET",
    url: "/__vibesquad/devices",
    headers: { "x-vibesquad-token": auth.getLocalToken(), host: "127.0.0.1:4180" },
    socket: { remoteAddress: "127.0.0.1", localAddress: "127.0.0.1", localPort: 4180 },
    on() {},
  };
  const res = mockRes();
  auth.handleDevices(req, res);
  return { status: res.statusCode, body: JSON.parse(res.text) };
}

let home;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "vs-lan-ca-dual-"));
  process.env.VIBESQUAD_HOME = home;
  process.env.PASEO_HOME = join(home, "paseo");
  writeFileSync(join(home, "teams.json"), JSON.stringify({ teams: [] }));
  auth.resetTlsCacheForTest();
  auth.resetLocalTokenForTest();
  auth.resetDevicesForTest();
  auth.resetPairRateLimitForTest();
  assertIsolatedTlsDir();
});

afterEach(() => {
  auth.resetTlsCacheForTest();
  rmSync(home, { recursive: true, force: true });
});

after(() => {
  rmSync(baseHome, { recursive: true, force: true });
  rmSync(modDir, { recursive: true, force: true });
});

describe("dual CA (ca-lan) generation, constraints, modes & isolation", () => {
  test("creates ca-lan ONLY for uncovered LAN IP on Meshnet-backed host; unique CNs, critical /32 + DNS:localhost, mode 0600, openssl verify", () => {
    setNetEnv({ meshnetIp: MESH_IP, lanIp: LAN_A });
    const primary = auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A });
    const dir = auth.tlsDir();

    // New primary CA gets a unique 8-hex CN suffix.
    const primaryText = auth.openssl(["x509", "-in", join(dir, "ca.crt"), "-noout", "-subject", "-text"]);
    assert.match(primaryText, /CN\s*=\s*VibeSquad Local CA \([0-9a-f]{8}\)/);

    // Covered LAN IP A stays on primary CA; no ca-lan files created.
    const covered = auth.getLanTls({ lanIp: LAN_A, primaryTls: primary });
    assert.equal(covered.mode, "primary");
    assert.equal(existsSync(join(dir, "ca-lan.crt")), false);
    assert.equal(existsSync(join(dir, "meta-lan.json")), false);

    // Snapshot primary files before moving to uncovered LAN IP B.
    const primaryBefore = {
      caCrt: sha256(readFileSync(join(dir, "ca.crt"))),
      caKey: sha256(readFileSync(join(dir, "ca.key"))),
      srvCrt: sha256(readFileSync(join(dir, "server.crt"))),
      srvKey: sha256(readFileSync(join(dir, "server.key"))),
      meta: readFileSync(join(dir, "meta.json"), "utf8"),
    };

    const lanTls = auth.getLanTls({ lanIp: LAN_B, primaryTls: primary, invalidate: true });
    assert.equal(lanTls.mode, "lan");
    assert.equal(lanTls.lanIp, LAN_B);
    assert.ok(lanTls.caFingerprint.full);
    assert.notEqual(lanTls.caFingerprint.full, auth.caFingerprint().full);

    // Primary files are completely untouched and meta.json has no ca-lan fields.
    assert.equal(sha256(readFileSync(join(dir, "ca.crt"))), primaryBefore.caCrt);
    assert.equal(sha256(readFileSync(join(dir, "ca.key"))), primaryBefore.caKey);
    assert.equal(sha256(readFileSync(join(dir, "server.crt"))), primaryBefore.srvCrt);
    assert.equal(sha256(readFileSync(join(dir, "server.key"))), primaryBefore.srvKey);
    assert.equal(readFileSync(join(dir, "meta.json"), "utf8"), primaryBefore.meta);
    assert.doesNotMatch(primaryBefore.meta, /lan-ca|ca-lan|meta-lan/i);
    assert.equal(existsSync(join(dir, "meta-lan.json")), true);

    // Inspect ca-lan constraints and CN.
    const lanCaText = auth.openssl(["x509", "-in", join(dir, "ca-lan.crt"), "-noout", "-subject", "-text"]);
    assert.match(lanCaText, /CN\s*=\s*VibeSquad LAN CA \([0-9a-f]{8}\)/);
    assert.match(lanCaText, /X509v3 Name Constraints:\s*critical/);
    assert.match(lanCaText, /DNS:localhost/);
    assert.match(lanCaText, /IP:127\.0\.0\.1\/255\.255\.255\.255/);
    assert.match(lanCaText, new RegExp(`IP:${LAN_B.replace(/\./g, "\\.")}\\/255\\.255\\.255\\.255`));
    assert.doesNotMatch(lanCaText, /192\.0\.2\.10/);
    assert.doesNotMatch(lanCaText, /100\.64\.0\.10/);

    // Both CAs verify their respective leaves with real openssl verify.
    const vPrimary = auth.openssl(["verify", "-CAfile", join(dir, "ca.crt"), join(dir, "server.crt")]);
    assert.match(vPrimary, /OK/);
    const vLan = auth.openssl(["verify", "-CAfile", join(dir, "ca-lan.crt"), join(dir, "server-lan.crt")]);
    assert.match(vLan, /OK/);

    // Key files mode 0600 on non-Windows.
    if (process.platform !== "win32") {
      assert.equal(statSync(join(dir, "ca-lan.key")).mode & 0o777, 0o600);
      assert.equal(statSync(join(dir, "server-lan.key")).mode & 0o777, 0o600);
      assert.equal(statSync(join(dir, "ca.key")).mode & 0o777, 0o600);
      assert.equal(statSync(join(dir, "server.key")).mode & 0o777, 0o600);
    }

    // DNS constraint negative test: a SAN=DNS:example.com leaf signed by ca-lan.key MUST FAIL openssl verify.
    const rogueDir = mkdtempSync(join(tmpdir(), "vs-lan-ca-rogue-"));
    try {
      const cnf = join(rogueDir, "rogue.cnf");
      writeFileSync(
        cnf,
        [
          "[req]",
          "distinguished_name = dn",
          "prompt = no",
          "[dn]",
          "CN = example.com",
          "[v3_leaf]",
          "basicConstraints = critical, CA:FALSE",
          "keyUsage = critical, digitalSignature",
          "extendedKeyUsage = serverAuth",
          "subjectAltName = DNS:example.com",
          "",
        ].join("\n"),
      );
      auth.openssl(["genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-256", "-out", join(rogueDir, "rogue.key")]);
      auth.openssl(["req", "-new", "-key", join(rogueDir, "rogue.key"), "-config", cnf, "-out", join(rogueDir, "rogue.csr")]);
      auth.openssl([
        "x509",
        "-req",
        "-in",
        join(rogueDir, "rogue.csr"),
        "-CA",
        join(dir, "ca-lan.crt"),
        "-CAkey",
        join(dir, "ca-lan.key"),
        "-CAserial",
        join(rogueDir, "rogue.srl"),
        "-CAcreateserial",
        "-days",
        "10",
        "-sha256",
        "-extfile",
        cnf,
        "-extensions",
        "v3_leaf",
        "-out",
        join(rogueDir, "rogue.crt"),
      ]);
      assert.throws(() => auth.openssl(["verify", "-CAfile", join(dir, "ca-lan.crt"), join(rogueDir, "rogue.crt")]), /permitted subtree violation|failed|error/i);
    } finally {
      rmSync(rogueDir, { recursive: true, force: true });
    }
  });

  test("LAN-only host never creates ca-lan", () => {
    setNetEnv({ meshnetIp: "", lanIp: LAN_A, meshnetHost: "" });
    const primary = auth.ensureTls({ meshnetIp: "", meshnetHost: "", lanIp: LAN_A });
    const res = auth.getLanTls({ lanIp: LAN_B, primaryTls: primary, invalidate: true });
    assert.equal(res.mode, "primary");
    assert.equal(existsSync(join(auth.tlsDir(), "ca-lan.crt")), false);
  });

  test("persistence & transitions: A -> B(1) -> C(2) -> B(3); B -> A keeps files; A -> B reuses kept files", () => {
    const dir = auth.tlsDir();
    const primary = auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A });
    const primaryCaBefore = sha256(readFileSync(join(dir, "ca.crt")));

    // A (primary-covered) -> primary.
    assert.equal(auth.getLanTls({ lanIp: LAN_A, primaryTls: primary, invalidate: true }).mode, "primary");

    // B -> ca-lan1; two restarts keep identical fingerprint.
    const b1 = auth.getLanTls({ lanIp: LAN_B, primaryTls: primary, invalidate: true });
    assert.equal(b1.mode, "lan");
    const b1Again = auth.getLanTls({ lanIp: LAN_B, primaryTls: primary, invalidate: true });
    assert.equal(b1Again.caFingerprint.full, b1.caFingerprint.full);

    // B -> A stops serving ca-lan, keeps files on disk.
    const backToA = auth.getLanTls({ lanIp: LAN_A, primaryTls: primary, invalidate: true });
    assert.equal(backToA.mode, "primary");
    assert.equal(existsSync(join(dir, "ca-lan.crt")), true);
    assert.equal(existsSync(join(dir, "ca-lan.key")), true);
    assert.equal(existsSync(join(dir, "meta-lan.json")), true);

    // A -> B (no intervening C) reuses kept ca-lan1.
    const b1Reused = auth.getLanTls({ lanIp: LAN_B, primaryTls: primary, invalidate: true });
    assert.equal(b1Reused.mode, "lan");
    assert.equal(b1Reused.caFingerprint.full, b1.caFingerprint.full);

    // B -> C rotates to ca-lan2; old backup dir cleaned up; primary untouched.
    const c2 = auth.getLanTls({ lanIp: LAN_C, primaryTls: primary, invalidate: true });
    assert.equal(c2.mode, "lan");
    assert.notEqual(c2.caFingerprint.full, b1.caFingerprint.full);
    assert.equal(sha256(readFileSync(join(dir, "ca.crt"))), primaryCaBefore);
    const leftovers = readdirSync(dir).filter((n) => n.startsWith(".lan-backup-") || n.startsWith(".lan-renew-"));
    assert.deepEqual(leftovers, [], "no leftover staging or backup dirs after clean rotation");

    // C -> B mints ca-lan3 (distinct from both ca-lan1 and ca-lan2).
    const b3 = auth.getLanTls({ lanIp: LAN_B, primaryTls: primary, invalidate: true });
    assert.equal(b3.mode, "lan");
    assert.notEqual(b3.caFingerprint.full, b1.caFingerprint.full);
    assert.notEqual(b3.caFingerprint.full, c2.caFingerprint.full);

    // Rewriting meta.json via ensureTls (simulating build-desktop.mjs:34) does not disturb meta-lan.json or ca-lan.
    const metaLanBefore = readFileSync(join(dir, "meta-lan.json"), "utf8");
    auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_B });
    assert.equal(readFileSync(join(dir, "meta-lan.json"), "utf8"), metaLanBefore);
    assert.equal(auth.getLanTls({ lanIp: LAN_B, primaryTls: primary, invalidate: true }).caFingerprint.full, b3.caFingerprint.full);
  });

  test("bound listeners serve their own in-memory CA bytes even with spoofed Host headers and disk changes", async () => {
    setNetEnv({ meshnetIp: MESH_IP, lanIp: LAN_B });
    const primary = auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A });
    const lanTls = auth.getLanTls({ lanIp: LAN_B, primaryTls: primary, invalidate: true });

    const meshMux = createMeshnetMux({ port: 4180, meshnetHost: MESH_HOST, meshnetIp: MESH_IP, tls: primary }).mux;
    const lanMux = createMeshnetMux({ port: 4180, meshnetHost: MESH_HOST, meshnetIp: MESH_IP, tls: lanTls }).mux;
    await new Promise((ok) => meshMux.listen(0, "127.0.0.1", ok));
    await new Promise((ok) => lanMux.listen(0, "127.0.0.1", ok));
    const meshPort = meshMux.address().port;
    const lanPort = lanMux.address().port;

    try {
      // Both listeners present leaf-only chains (1 cert).
      for (const [p, expectedCn] of [
        [meshPort, MESH_HOST],
        [lanPort, "localhost"],
      ]) {
        const { out } = await runAsync(auth.opensslBin(), ["s_client", "-connect", `127.0.0.1:${p}`, "-servername", "localhost", "-showcerts"]);
        assert.equal((out.match(/-----BEGIN CERTIFICATE-----/g) ?? []).length, 1, out);
        assert.match(out, new RegExp(`0 s:CN\\s*=\\s*${expectedCn.replace(/\./g, "\\.")}`), out);
      }

      // TLS verification succeeds against each listener's own CA and fails against the other CA.
      const meshAuthOk = await new Promise((ok, fail) => {
        const s = tlsConnect({ host: "127.0.0.1", port: meshPort, servername: "localhost", ca: primary.ca }, () => {
          ok(s.authorized);
          s.destroy();
        });
        s.on("error", fail);
      });
      const lanAuthOk = await new Promise((ok, fail) => {
        const s = tlsConnect({ host: "127.0.0.1", port: lanPort, servername: "localhost", ca: lanTls.ca }, () => {
          ok(s.authorized);
          s.destroy();
        });
        s.on("error", fail);
      });
      assert.equal(meshAuthOk, true);
      assert.equal(lanAuthOk, true);

      // Overwrite on-disk ca.crt / ca-lan.crt to prove /ca.crt serves in-memory bytes, not disk.
      writeFileSync(join(auth.tlsDir(), "ca.crt"), "CORRUPTED-ON-DISK");
      writeFileSync(join(auth.tlsDir(), "ca-lan.crt"), "CORRUPTED-LAN-ON-DISK");

      // Spoofed Host headers never cross listeners on HTTP or HTTPS.
      const meshHttp = await rawHttpGet(meshPort, "/ca.crt", `${LAN_B}:4180`);
      const meshHttps = await rawHttpsGet(meshPort, "/ca.crt", primary.ca, `${LAN_B}:4180`);
      const lanHttp = await rawHttpGet(lanPort, "/ca.crt", `${MESH_HOST}:4180`);
      const lanHttps = await rawHttpsGet(lanPort, "/ca.crt", lanTls.ca, `${MESH_HOST}:4180`);

      assert.equal(meshHttp.status, 200);
      assert.equal(meshHttps.status, 200);
      assert.equal(Buffer.compare(meshHttp.body, primary.ca), 0);
      assert.equal(Buffer.compare(meshHttps.body, primary.ca), 0);

      assert.equal(lanHttp.status, 200);
      assert.equal(lanHttps.status, 200);
      assert.equal(Buffer.compare(lanHttp.body, lanTls.ca), 0);
      assert.equal(Buffer.compare(lanHttps.body, lanTls.ca), 0);
    } finally {
      await new Promise((ok) => meshMux.close(ok));
      await new Promise((ok) => lanMux.close(ok));
    }
  });

  test("bound dual listener reports lanCaFingerprint without breaking checkServedCa, relay keeps primary only, moved lanIp omits LAN offer", async () => {
    setNetEnv({ meshnetIp: MESH_IP, lanIp: LAN_B });
    const primary = auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A });
    const lanTls = auth.getLanTls({ lanIp: LAN_B, primaryTls: primary, invalidate: true });
    const primaryFp = auth.caFingerprint();

    const gen = auth.setLanListeningState({ enabled: true, starting: false });
    const meshOwner = { id: "mesh" };
    const lanOwner = { id: "lan" };
    assert.equal(auth.recordLanIpListening(MESH_IP, meshOwner, gen, primary.ca, { mode: "primary", certPem: primary.cert }), true);
    assert.equal(
      auth.recordLanIpListening(LAN_B, lanOwner, gen, lanTls.ca, {
        mode: "lan",
        certPem: lanTls.cert,
        caFingerprint: lanTls.caFingerprint,
      }),
      true,
    );

    // checkServedCa() must remain "match" (ca-lan listener must not clobber servedTlsCa).
    assert.equal(auth.checkServedCa().status, "match");

    // getAuthStatus reports both primary caFingerprint and lanCaFingerprint.
    const st = auth.getAuthStatus(home);
    assert.equal(st.lanCertCovered, true);
    assert.deepEqual(st.caFingerprint, primaryFp);
    assert.deepEqual(st.lanCaFingerprint, lanTls.caFingerprint);
    assert.equal(st.lanCaMode, "lan");

    // Over the relay, /api/auth/status MUST return ONLY primary caFingerprint (never lanCaFingerprint/lanCaMode).
    mkdirSync(join(home), { recursive: true });
    const relayReq = createSyntheticRequest({ method: "GET", path: "/api/auth/status", deviceId: "dev-relay" });
    const relayRes = mockRes();
    api.handleAuthStatus(relayReq, relayRes, home);
    const relayBody = JSON.parse(relayRes.text);
    assert.deepEqual(relayBody.caFingerprint, primaryFp);
    assert.equal("lanCaFingerprint" in relayBody, false);
    assert.equal("lanCaMode" in relayBody, false);

    // pair/start puts primary fp on pairUrl (Meshnet) and lanCaFingerprint on lanPairUrl (Home LAN).
    const { status: ps, body: p } = await callPairStart();
    assert.equal(ps, 200);
    assert.equal(p.lanCertCovered, true);
    assert.deepEqual(p.caFingerprint, primaryFp);
    assert.deepEqual(p.lanCaFingerprint, lanTls.caFingerprint);
    assert.equal(p.lanCaMode, "lan");
    assert.match(p.pairUrl, new RegExp(`fp=${primaryFp.full.replace(/:/g, "").toLowerCase()}`));
    assert.match(p.lanPairUrl, new RegExp(`fp=${lanTls.caFingerprint.full.replace(/:/g, "").toLowerCase()}`));

    // handleDevices returns lanCaFingerprint too.
    const { status: ds, body: dev } = callDevices();
    assert.equal(ds, 200);
    assert.deepEqual(dev.caFingerprint, primaryFp);
    assert.deepEqual(dev.lanCaFingerprint, lanTls.caFingerprint);

    // vs pair output prints LAN CA fingerprint when LAN uses ca-lan.
    const cliOut = cli.formatPairOutput(p);
    assert.match(cliOut, new RegExp(`LAN CA fingerprint:\\s+${lanTls.caFingerprint.full}`));

    // PairDeviceModal Security Code shows lanCaFingerprint on Home LAN and primary caFingerprint on Meshnet.
    const lanHtml = renderModal(p, "owner", "lan");
    assert.match(lanHtml, new RegExp(lanTls.caFingerprint.short));
    const meshHtml = renderModal(p, "owner", "meshnet");
    assert.match(meshHtml, new RegExp(primaryFp.short));

    // When lanIp moves to C without a bound listener on C, pairing omits lanPairUrl honestly.
    setNetEnv({ meshnetIp: MESH_IP, lanIp: LAN_C });
    const { status: ps2, body: p2 } = await callPairStart();
    assert.equal(ps2, 200);
    assert.equal(p2.lanCertCovered, false);
    assert.equal(p2.lanPairUrl, null);
    assert.equal("lanCaFingerprint" in p2, false);
    assert.doesNotMatch(cli.formatPairOutput(p2), /LAN CA fingerprint:/);

    // Failed bind (dropped / never recorded) is excluded from listening and pairing.
    assert.equal(auth.dropLanIpListening(LAN_B, lanOwner, gen), true);
    setNetEnv({ meshnetIp: MESH_IP, lanIp: LAN_B });
    const { body: p3 } = await callPairStart();
    assert.equal(p3.lanCertCovered, false);
    assert.equal(p3.lanPairUrl, null);
  });

  test("old-pin reconnect renders a plain 'pair again' message", () => {
    const err = mapRemoteError(new Error("Trust anchor for certification path not found."));
    assert.match(err.message, /pair again/i);
  });

  test("ca-lan cache invalidates on disk change, re-issues leaf without rotating ca-lan, and keeps APK path matching", () => {
    const dir = auth.tlsDir();
    const primary = auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A });
    const b1 = auth.getLanTls({ lanIp: LAN_B, primaryTls: primary, invalidate: true });

    // Remove server-lan.crt only: ca-lan fingerprint must stay identical while leaf is re-issued.
    rmSync(join(dir, "server-lan.crt"));
    writeFileSync(join(dir, "meta-lan.json"), JSON.stringify({ ca: { lanIp: LAN_B, v: 1 }, leaf: { lanIp: LAN_B } }));
    const b1Reissued = auth.getLanTls({ lanIp: LAN_B, primaryTls: primary });
    assert.equal(b1Reissued.mode, "lan");
    assert.equal(b1Reissued.caFingerprint.full, b1.caFingerprint.full);
    assert.equal(existsSync(join(dir, "server-lan.crt")), true);
    assert.match(auth.openssl(["verify", "-CAfile", join(dir, "ca-lan.crt"), join(dir, "server-lan.crt")]), /OK/);

    // Case-insensitive APK route invariant preserved.
    assert.equal(api.isAndroidApkPath("/VibeSquad.apk"), true);
    assert.equal(api.isAndroidApkPath("/vibesquad.apk"), true);
    assert.equal(api.isAndroidApkPath("/__vibesquad/android/VibeSquad.apk"), true);
  });
});
