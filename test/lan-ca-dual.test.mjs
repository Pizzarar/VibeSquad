// idea-3772 B1+B2: dual CA (ca-lan) on the Home LAN listener when a Meshnet host's LAN IP is not covered by the
// primary CA. Uses real openssl certs in temp dirs only and asserts live ~/.vibesquad/tls is never touched.
// RFC 5737 / RFC 6598 / RFC 2606 documentation addresses only.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { Readable } from "node:stream";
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
const serveMod = await import("../server/serve.mjs");
const { createMeshnetMux } = serveMod;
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
    const primarySnapshot = {
      caCrt: sha256(readFileSync(join(dir, "ca.crt"))),
      caKey: sha256(readFileSync(join(dir, "ca.key"))),
      srvCrt: sha256(readFileSync(join(dir, "server.crt"))),
      srvKey: sha256(readFileSync(join(dir, "server.key"))),
      meta: readFileSync(join(dir, "meta.json")),
    };
    const assertPrimaryUnchanged = (step) => {
      assert.equal(sha256(readFileSync(join(dir, "ca.crt"))), primarySnapshot.caCrt, `${step}: ca.crt changed`);
      assert.equal(sha256(readFileSync(join(dir, "ca.key"))), primarySnapshot.caKey, `${step}: ca.key changed`);
      assert.equal(sha256(readFileSync(join(dir, "server.crt"))), primarySnapshot.srvCrt, `${step}: server.crt changed`);
      assert.equal(sha256(readFileSync(join(dir, "server.key"))), primarySnapshot.srvKey, `${step}: server.key changed`);
      assert.equal(Buffer.compare(readFileSync(join(dir, "meta.json")), primarySnapshot.meta), 0, `${step}: meta.json changed`);
    };

    // A (primary-covered) -> primary.
    assert.equal(auth.getLanTls({ lanIp: LAN_A, primaryTls: primary, invalidate: true }).mode, "primary");
    assertPrimaryUnchanged("A");

    // B -> ca-lan1; two restarts keep identical fingerprint.
    const b1 = auth.getLanTls({ lanIp: LAN_B, primaryTls: primary, invalidate: true });
    assert.equal(b1.mode, "lan");
    const b1Again = auth.getLanTls({ lanIp: LAN_B, primaryTls: primary, invalidate: true });
    assert.equal(b1Again.caFingerprint.full, b1.caFingerprint.full);
    assertPrimaryUnchanged("A->B(1)");

    // B -> A stops serving ca-lan, keeps files on disk.
    const backToA = auth.getLanTls({ lanIp: LAN_A, primaryTls: primary, invalidate: true });
    assert.equal(backToA.mode, "primary");
    assert.equal(existsSync(join(dir, "ca-lan.crt")), true);
    assert.equal(existsSync(join(dir, "ca-lan.key")), true);
    assert.equal(existsSync(join(dir, "meta-lan.json")), true);
    assertPrimaryUnchanged("B->A");

    // A -> B (no intervening C) reuses kept ca-lan1.
    const b1Reused = auth.getLanTls({ lanIp: LAN_B, primaryTls: primary, invalidate: true });
    assert.equal(b1Reused.mode, "lan");
    assert.equal(b1Reused.caFingerprint.full, b1.caFingerprint.full);
    assertPrimaryUnchanged("A->B(reuse)");

    // B -> C rotates to ca-lan2; old backup dir cleaned up; primary untouched.
    const c2 = auth.getLanTls({ lanIp: LAN_C, primaryTls: primary, invalidate: true });
    assert.equal(c2.mode, "lan");
    assert.notEqual(c2.caFingerprint.full, b1.caFingerprint.full);
    assertPrimaryUnchanged("B->C(2)");
    const leftovers = readdirSync(dir).filter((n) => n.startsWith(".lan-backup-") || n.startsWith(".lan-renew-"));
    assert.deepEqual(leftovers, [], "no leftover staging or backup dirs after clean rotation");

    // C -> B mints ca-lan3 (distinct from both ca-lan1 and ca-lan2).
    const b3 = auth.getLanTls({ lanIp: LAN_B, primaryTls: primary, invalidate: true });
    assert.equal(b3.mode, "lan");
    assert.notEqual(b3.caFingerprint.full, b1.caFingerprint.full);
    assert.notEqual(b3.caFingerprint.full, c2.caFingerprint.full);
    assertPrimaryUnchanged("C->B(3)");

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

  test("idea-4091 L1: ca-lan writes use .lan-tmp suffix and are never swept by primary recoverTlsLeftovers", () => {
    const dir = auth.tlsDir();
    const primary = auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A });
    auth.getLanTls({ lanIp: LAN_B, primaryTls: primary, invalidate: true });

    // Record temp filenames used when ca-lan writes meta-lan.json atomically.
    const seenTmpSrcs = [];
    rmSync(join(dir, "server-lan.crt"));
    auth.getLanTls({
      lanIp: LAN_B,
      primaryTls: primary,
      invalidate: true,
      renameFn(src, dst) {
        if (src.endsWith(".restore-tmp") || src.endsWith(".lan-tmp")) seenTmpSrcs.push(src);
        return renameSync(src, dst);
      },
    });
    assert.ok(seenTmpSrcs.length > 0, "expected atomic meta-lan.json write via temp file");
    assert.ok(seenTmpSrcs.every((p) => p.endsWith(".lan-tmp")), `expected .lan-tmp only, got ${seenTmpSrcs.join(", ")}`);

    // A live .lan-tmp file must NOT be swept by primary ensureTls/recoverTlsLeftovers.
    const lanTmpPath = join(dir, "meta-lan.json.lan-tmp");
    const primaryTmpPath = join(dir, "meta.json.restore-tmp");
    writeFileSync(lanTmpPath, "{}");
    writeFileSync(primaryTmpPath, "{}");
    auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A });
    assert.equal(existsSync(primaryTmpPath), false, "primary recoverTlsLeftovers sweeps .restore-tmp");
    assert.equal(existsSync(lanTmpPath), true, "primary recoverTlsLeftovers must NOT sweep .lan-tmp");

    // ca-lan recovery sweeps .lan-tmp once live ca-lan set is complete.
    auth.getLanTls({ lanIp: LAN_B, primaryTls: primary, invalidate: true });
    assert.equal(existsSync(lanTmpPath), false, "ca-lan recovery sweeps .lan-tmp");
  });

  test("idea-4091 L2: corrupt or missing meta-lan.json rebuilds meta without replacing a valid ca-lan", () => {
    const dir = auth.tlsDir();
    const primary = auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A });
    const b1 = auth.getLanTls({ lanIp: LAN_B, primaryTls: primary, invalidate: true });
    const leafBefore = sha256(readFileSync(join(dir, "server-lan.crt")));

    // Corrupt meta-lan.json -> keeps valid ca-lan & leaf, rebuilds meta-lan.json.
    writeFileSync(join(dir, "meta-lan.json"), "{corrupt-json");
    const afterCorrupt = auth.getLanTls({ lanIp: LAN_B, primaryTls: primary, invalidate: true });
    assert.equal(afterCorrupt.mode, "lan");
    assert.equal(afterCorrupt.caFingerprint.full, b1.caFingerprint.full, "valid ca-lan must not be replaced");
    assert.equal(sha256(readFileSync(join(dir, "server-lan.crt"))), leafBefore, "valid leaf must not be replaced");
    assert.deepEqual(JSON.parse(readFileSync(join(dir, "meta-lan.json"), "utf8")), {
      ca: { lanIp: LAN_B, v: 1 },
      leaf: { lanIp: LAN_B },
    });

    // Missing meta-lan.json -> keeps valid ca-lan, rebuilds meta-lan.json.
    rmSync(join(dir, "meta-lan.json"));
    const afterMissing = auth.getLanTls({ lanIp: LAN_B, primaryTls: primary, invalidate: true });
    assert.equal(afterMissing.caFingerprint.full, b1.caFingerprint.full);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, "meta-lan.json"), "utf8")), {
      ca: { lanIp: LAN_B, v: 1 },
      leaf: { lanIp: LAN_B },
    });
  });

  test("idea-4094 L4: lanCaConstraintsOk rejects on-disk ca-lan.crt missing critical basicConstraints or keyUsage", () => {
    const dir = auth.tlsDir();
    const primary = auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A });
    auth.getLanTls({ lanIp: LAN_B, primaryTls: primary, invalidate: true });

    const writeDefectiveCa = (extLines) => {
      const cnf = join(dir, "ca-lan-bad.cnf");
      writeFileSync(
        cnf,
        [
          "[req]",
          "distinguished_name = dn",
          "prompt = no",
          "[dn]",
          "CN = VibeSquad LAN CA (deadbeef)",
          "[v3_bad]",
          ...extLines,
          `nameConstraints = critical, permitted;DNS:localhost, permitted;IP:127.0.0.1/255.255.255.255, permitted;IP:${LAN_B}/255.255.255.255`,
          "",
        ].join("\n"),
      );
      auth.openssl(["genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-256", "-out", join(dir, "ca-lan.key")]);
      auth.openssl([
        "req",
        "-x509",
        "-new",
        "-key",
        join(dir, "ca-lan.key"),
        "-sha256",
        "-days",
        "365",
        "-config",
        cnf,
        "-extensions",
        "v3_bad",
        "-out",
        join(dir, "ca-lan.crt"),
      ]);
      rmSync(cnf, { force: true });
      writeFileSync(join(dir, "meta-lan.json"), JSON.stringify({ ca: { lanIp: LAN_B, v: 1 }, leaf: { lanIp: LAN_B } }));
      return sha256(readFileSync(join(dir, "ca-lan.crt")));
    };

    // Case A: CA:FALSE in basicConstraints (even with valid keyUsage & nameConstraints).
    const badBcHash = writeDefectiveCa([
      "basicConstraints = critical, CA:FALSE",
      "keyUsage = critical, keyCertSign, cRLSign",
    ]);
    const fixedA = auth.getLanTls({ lanIp: LAN_B, primaryTls: primary, invalidate: true });
    assert.notEqual(sha256(readFileSync(join(dir, "ca-lan.crt"))), badBcHash, "must reject CA:FALSE on disk");
    assert.equal(fixedA.mode, "lan");

    // Case B: missing keyCertSign in keyUsage (digitalSignature only).
    const badKuHash = writeDefectiveCa([
      "basicConstraints = critical, CA:TRUE, pathlen:0",
      "keyUsage = critical, digitalSignature",
    ]);
    const fixedB = auth.getLanTls({ lanIp: LAN_B, primaryTls: primary, invalidate: true });
    assert.notEqual(sha256(readFileSync(join(dir, "ca-lan.crt"))), badKuHash, "must reject keyUsage without keyCertSign");
    assert.equal(fixedB.mode, "lan");

    // Case C: non-critical basicConstraints or missing pathlen:0.
    const badNonCritHash = writeDefectiveCa([
      "basicConstraints = CA:TRUE",
      "keyUsage = critical, keyCertSign, cRLSign",
    ]);
    const fixedC = auth.getLanTls({ lanIp: LAN_B, primaryTls: primary, invalidate: true });
    assert.notEqual(sha256(readFileSync(join(dir, "ca-lan.crt"))), badNonCritHash, "must reject non-critical basicConstraints without pathlen:0");
    assert.equal(fixedC.mode, "lan");
  });

  test("idea-4091 L4: recovers ca-lan from .lan-backup-* / .lan-renew-* after crash mid-swap and sweeps leftovers", () => {
    const dir = auth.tlsDir();
    const primary = auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A });
    const b1 = auth.getLanTls({ lanIp: LAN_B, primaryTls: primary, invalidate: true });

    // Simulate crash mid-swap: live ca-lan.key & ca-lan.crt moved into .lan-backup-*, plus stale .lan-renew-* and .lan-tmp.
    const backupDir = join(dir, ".lan-backup-crash1");
    const stageDir = join(dir, ".lan-renew-crash1");
    mkdirSync(backupDir);
    mkdirSync(stageDir);
    renameSync(join(dir, "ca-lan.crt"), join(backupDir, "ca-lan.crt"));
    renameSync(join(dir, "ca-lan.key"), join(backupDir, "ca-lan.key"));
    writeFileSync(join(stageDir, "partial.tmp"), "incomplete");
    writeFileSync(join(dir, "ca-lan.crt.lan-tmp"), "stale");

    const recovered = auth.getLanTls({ lanIp: LAN_B, primaryTls: primary, invalidate: true });
    assert.equal(recovered.mode, "lan");
    assert.equal(recovered.caFingerprint.full, b1.caFingerprint.full, "must recover previous ca-lan from .lan-backup-*");
    assert.equal(existsSync(backupDir), false, ".lan-backup-* must be swept after recovery");
    assert.equal(existsSync(stageDir), false, ".lan-renew-* must be swept after recovery");
    assert.equal(existsSync(join(dir, "ca-lan.crt.lan-tmp")), false, "*.lan-tmp must be swept after recovery");

    // Simulate crash during first setup (no live files, no backup, complete .lan-renew-* stage).
    const stageDir2 = join(dir, ".lan-renew-crash2");
    mkdirSync(stageDir2);
    for (const name of ["ca-lan.key", "ca-lan.crt", "server-lan.key", "server-lan.crt", "meta-lan.json"]) {
      renameSync(join(dir, name), join(stageDir2, name));
    }
    const recoveredFromStage = auth.getLanTls({ lanIp: LAN_B, primaryTls: primary, invalidate: true });
    assert.equal(recoveredFromStage.caFingerprint.full, b1.caFingerprint.full, "must recover complete ca-lan from .lan-renew-*");
    assert.equal(existsSync(stageDir2), false, ".lan-renew-* must be swept after stage recovery");
  });

  test("idea-4094 L5: handleDevices and handlePairStart omit lanCaFingerprint and lanCaMode over relay", async () => {
    setNetEnv({ meshnetIp: MESH_IP, lanIp: LAN_B });
    const primary = auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A });
    const lanTls = auth.getLanTls({ lanIp: LAN_B, primaryTls: primary, invalidate: true });
    const primaryFp = auth.caFingerprint();

    const gen = auth.setLanListeningState({ enabled: true, starting: false });
    assert.equal(auth.recordLanIpListening(MESH_IP, { id: "mesh" }, gen, primary.ca, { mode: "primary", certPem: primary.cert }), true);
    assert.equal(
      auth.recordLanIpListening(LAN_B, { id: "lan" }, gen, lanTls.ca, {
        mode: "lan",
        certPem: lanTls.cert,
        caFingerprint: lanTls.caFingerprint,
      }),
      true,
    );

    // Seed a paired owner device so ownerProof(req) succeeds for relayed requests.
    writeFileSync(
      join(home, "devices.json"),
      JSON.stringify({ devices: [{ id: "dev-relay-owner", name: "Owner Phone", role: "owner", tokenHash: "0".repeat(64), pairedAt: new Date().toISOString() }] }),
    );
    auth.resetDevicesForTest();

    // Relayed handleDevices must omit lanCaFingerprint and lanCaMode, keeping primary caFingerprint.
    const relayDevReq = createSyntheticRequest({ method: "GET", path: "/__vibesquad/devices", deviceId: "dev-relay-owner" });
    const relayDevRes = mockRes();
    auth.handleDevices(relayDevReq, relayDevRes);
    assert.equal(relayDevRes.statusCode, 200);
    const relayDevBody = JSON.parse(relayDevRes.text);
    assert.deepEqual(relayDevBody.caFingerprint, primaryFp);
    assert.equal("lanCaFingerprint" in relayDevBody, false, "handleDevices over relay must omit lanCaFingerprint");
    assert.equal("lanCaMode" in relayDevBody, false, "handleDevices over relay must omit lanCaMode");

    // Relayed handlePairStart must omit lanCaFingerprint and lanCaMode, AND omit the LAN CA fingerprint from
    // relayed pairing URLs and QRs (both lanPairUrl/lanQrSvg and fallback pairUrl/pairIpUrl/qrSvg/qrSvgIp).
    const lanFpHex = lanTls.caFingerprint.full.replace(/:/g, "").toLowerCase();
    const relayPairReq = createSyntheticRequest({ method: "POST", path: "/__vibesquad/pair/start", deviceId: "dev-relay-owner" });
    const relayPairRes = mockRes();
    await auth.handlePairStart(relayPairReq, relayPairRes, async () => ({ role: "owner" }));
    assert.equal(relayPairRes.statusCode, 200);
    const relayPairBody = JSON.parse(relayPairRes.text);
    assert.deepEqual(relayPairBody.caFingerprint, primaryFp);
    assert.equal("lanCaFingerprint" in relayPairBody, false, "handlePairStart over relay must omit lanCaFingerprint");
    assert.equal("lanCaMode" in relayPairBody, false, "handlePairStart over relay must omit lanCaMode");
    assert.ok(relayPairBody.lanPairUrl, "relayed handlePairStart still returns lanPairUrl");
    assert.equal(relayPairBody.lanPairUrl.includes(lanFpHex), false, "relayed lanPairUrl must omit LAN CA fingerprint");
    assert.equal(relayPairBody.lanPairUrl.includes("fp="), false, "relayed lanPairUrl must not carry fp query param");
    assert.equal(String(relayPairBody.lanQrSvg ?? "").includes(lanFpHex), false, "relayed lanQrSvg must omit LAN CA fingerprint");

    // Also verify when Meshnet is not listening so pairUrl/pairIpUrl fall back to LAN: still no LAN CA fp over relay.
    const genLanOnly = auth.setLanListeningState({ enabled: true, starting: false });
    assert.equal(
      auth.recordLanIpListening(LAN_B, { id: "lan-only" }, genLanOnly, lanTls.ca, {
        mode: "lan",
        certPem: lanTls.cert,
        caFingerprint: lanTls.caFingerprint,
      }),
      true,
    );
    const relayLanOnlyReq = createSyntheticRequest({ method: "POST", path: "/__vibesquad/pair/start", deviceId: "dev-relay-owner" });
    const relayLanOnlyRes = mockRes();
    await auth.handlePairStart(relayLanOnlyReq, relayLanOnlyRes, async () => ({ role: "owner" }));
    assert.equal(relayLanOnlyRes.statusCode, 200);
    const relayLanOnlyBody = JSON.parse(relayLanOnlyRes.text);
    assert.equal(relayLanOnlyBody.pairUrl.includes(lanFpHex), false, "relayed pairUrl must omit LAN CA fingerprint");
    assert.equal(relayLanOnlyBody.pairIpUrl.includes(lanFpHex), false, "relayed pairIpUrl must omit LAN CA fingerprint");
    assert.equal(relayLanOnlyBody.lanPairUrl.includes(lanFpHex), false, "relayed lanPairUrl must omit LAN CA fingerprint");
    assert.equal(String(relayLanOnlyBody.qrSvg ?? "").includes(lanFpHex), false, "relayed qrSvg must omit LAN CA fingerprint");
    assert.equal(String(relayLanOnlyBody.lanQrSvg ?? "").includes(lanFpHex), false, "relayed lanQrSvg must omit LAN CA fingerprint");

    // Direct (non-relay) handlePairStart still includes the LAN CA fingerprint in lanPairUrl and top-level fields.
    const directPairReq = {
      method: "POST",
      url: "/__vibesquad/pair/start",
      headers: { "x-vibesquad-token": auth.getLocalToken(), host: "127.0.0.1:4180" },
      socket: { remoteAddress: "127.0.0.1", localAddress: "127.0.0.1", localPort: 4180 },
    };
    const directPairRes = mockRes();
    await auth.handlePairStart(directPairReq, directPairRes, async () => ({ role: "owner" }));
    assert.equal(directPairRes.statusCode, 200);
    const directPairBody = JSON.parse(directPairRes.text);
    assert.deepEqual(directPairBody.lanCaFingerprint, lanTls.caFingerprint);
    assert.equal(directPairBody.lanCaMode, "lan");
    assert.ok(directPairBody.lanPairUrl.includes(`&fp=${lanFpHex}`), "direct lanPairUrl must include LAN CA fingerprint");
  });

  test("M1 security: planted symlinks at *.lan-tmp paths cannot redirect metadata or recovery writes onto primary TLS files", () => {
    if (process.platform === "win32") return;
    const dir = auth.tlsDir();
    const primary = auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A });
    const b1 = auth.getLanTls({ lanIp: LAN_B, primaryTls: primary, invalidate: true });

    const primaryMetaBefore = readFileSync(join(dir, "meta.json"));
    const primaryCaKeyBefore = readFileSync(join(dir, "ca.key"));

    // 1. Plant a symlink at meta-lan.json.lan-tmp pointing to primary meta.json, then trigger meta-lan.json rewrite.
    const metaTmp = join(dir, "meta-lan.json.lan-tmp");
    rmSync(metaTmp, { force: true });
    symlinkSync(join(dir, "meta.json"), metaTmp);
    rmSync(join(dir, "meta-lan.json"), { force: true });

    const afterMetaRewrite = auth.getLanTls({ lanIp: LAN_B, primaryTls: primary, invalidate: true });
    assert.equal(afterMetaRewrite.caFingerprint.full, b1.caFingerprint.full);
    assert.equal(Buffer.compare(readFileSync(join(dir, "meta.json")), primaryMetaBefore), 0, "primary meta.json must not be overwritten via meta-lan.json.lan-tmp symlink");
    assert.equal(lstatSync(metaTmp, { throwIfNoEntry: false }), undefined, "meta-lan.json.lan-tmp symlink must be gone");

    // 2. Plant a symlink at ca-lan.crt.lan-tmp pointing to primary ca.key, then trigger backup recovery.
    const backupDir = join(dir, ".lan-backup-symlink-test");
    mkdirSync(backupDir);
    renameSync(join(dir, "ca-lan.crt"), join(backupDir, "ca-lan.crt"));
    renameSync(join(dir, "ca-lan.key"), join(backupDir, "ca-lan.key"));
    const certTmp = join(dir, "ca-lan.crt.lan-tmp");
    rmSync(certTmp, { force: true });
    symlinkSync(join(dir, "ca.key"), certTmp);

    const afterRecovery = auth.getLanTls({ lanIp: LAN_B, primaryTls: primary, invalidate: true });
    assert.equal(afterRecovery.caFingerprint.full, b1.caFingerprint.full);
    assert.equal(Buffer.compare(readFileSync(join(dir, "ca.key")), primaryCaKeyBefore), 0, "primary ca.key must not be overwritten via ca-lan.crt.lan-tmp symlink");
    assert.equal(lstatSync(certTmp, { throwIfNoEntry: false }), undefined, "ca-lan.crt.lan-tmp symlink must be gone");
  });

  test("M2 race-state: recovers staged leaf from .lan-renew-* even when live ca-lan is healthy and openssl signing fails", () => {
    const dir = auth.tlsDir();
    const primary = auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A });
    const b1 = auth.getLanTls({ lanIp: LAN_B, primaryTls: primary, invalidate: true });

    // Case 1: Interrupt writeLanLeafFilesStaged mid-swap (after server-lan.key is renamed, before server-lan.crt).
    // Remove live server-lan.crt so ensureLanTls triggers writeLanLeafFilesStaged, then fail rename on server-lan.crt.
    rmSync(join(dir, "server-lan.crt"));
    assert.throws(
      () =>
        auth.getLanTls({
          lanIp: LAN_B,
          primaryTls: primary,
          invalidate: true,
          renameFn: (src, dst) => {
            if (dst.endsWith("server-lan.crt")) throw new Error("simulated crash before server-lan.crt swap");
            return renameSync(src, dst);
          },
        }),
      /simulated crash before server-lan\.crt swap/,
    );
    const leftoverStages = readdirSync(dir).filter((n) => n.startsWith(".lan-renew-"));
    assert.equal(leftoverStages.length, 1, "interrupted leaf swap must leave .lan-renew-* stage intact for recovery");

    // Now live ca-lan is healthy, live server-lan.crt is missing, and openssl signing fails.
    // Recovery MUST complete the staged leaf swap without needing openssl signing.
    const noSigningOpenssl = (args, opts) => {
      if (args[0] === "genpkey" || args[0] === "req" || (args[0] === "x509" && args.includes("-req"))) {
        throw new Error("openssl signing unavailable");
      }
      return auth.openssl(args, opts);
    };
    const recovered = auth.getLanTls({
      lanIp: LAN_B,
      primaryTls: primary,
      invalidate: true,
      opensslFn: noSigningOpenssl,
    });
    assert.equal(recovered.mode, "lan");
    assert.equal(recovered.caFingerprint.full, b1.caFingerprint.full, "healthy ca-lan must be kept");
    assert.equal(readdirSync(dir).filter((n) => n.startsWith(".lan-renew-")).length, 0, ".lan-renew-* must be swept after staged leaf recovery");
    assert.equal(new X509Certificate(recovered.cert).checkIP(LAN_B), LAN_B);
  });

  test("idea-4091 L3/L4 + idea-4094 L2: applyLanListeners paths, immediate exposedIps on toggle, and ca-lan build failure fallback", async () => {
    assert.equal(typeof serveMod.createLanListenerController, "function", "createLanListenerController must be exported");
    setNetEnv({ meshnetIp: MESH_IP, lanIp: LAN_B });
    const primary = auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A });

    // Fake mux helper that binds synchronously/asynchronously via queueMicrotask to test all listener paths hermetically.
    const makeFakeMux = ({ failIp = null } = {}) => {
      const created = [];
      const createMux = ({ tls }) => {
        const listeners = new Map();
        const mux = {
          tls,
          closed: false,
          on(ev, fn) {
            if (!listeners.has(ev)) listeners.set(ev, []);
            listeners.get(ev).push(fn);
          },
          emit(ev, ...args) {
            for (const fn of listeners.get(ev) ?? []) fn(...args);
          },
          listen(_port, ip, cb) {
            mux.boundIp = ip;
            queueMicrotask(() => {
              if (mux.closed) return;
              if (ip === failIp) {
                mux.emit("error", Object.assign(new Error(`listen EADDRINUSE ${ip}`), { code: "EADDRINUSE" }));
              } else {
                cb?.();
              }
            });
          },
          close() {
            if (mux.closed) return;
            mux.closed = true;
            mux.emit("close");
          },
        };
        created.push(mux);
        return { mux };
      };
      return { created, createMux };
    };

    // 1. Dual-CA happy path + immediate exposedIps on POST /__vibesquad/settings toggle.
    const fake1 = makeFakeMux();
    const ctrl1 = serveMod.createLanListenerController({
      port: 4180,
      createMuxFn: fake1.createMux,
      getTlsFn: () => primary,
      getLanTlsFn: (opts) => auth.getLanTls(opts),
    });
    const res1 = await ctrl1.applyLanListeners(true);
    assert.equal(res1.lanEnabled, true);
    assert.deepEqual([...res1.exposedIps].sort(), [LAN_B, MESH_IP].sort(), "applyLanListeners must resolve with bound exposedIps immediately");
    assert.equal(auth.isLanStarting(), false);
    assert.equal(auth.getBoundListenerInfo(LAN_B)?.mode, "lan");
    assert.equal(auth.getBoundListenerInfo(MESH_IP)?.mode, "primary");

    // Verify POST /__vibesquad/settings toggle response returns populated exposedIps immediately (not []).
    const mw = api.createVibesquadMiddleware(home);
    const settingsReq = Object.assign(Readable.from([Buffer.from(JSON.stringify({ lanEnabled: true }))]), {
      method: "POST",
      url: "/__vibesquad/settings",
      headers: { "x-vibesquad-token": auth.getLocalToken(), "content-type": "application/json", host: "127.0.0.1:4180" },
      socket: { remoteAddress: "127.0.0.1", localAddress: "127.0.0.1", localPort: 4180 },
    });
    const settingsRes = mockRes();
    await new Promise((ok) => {
      const origEnd = settingsRes.end.bind(settingsRes);
      settingsRes.end = (chunk) => {
        origEnd(chunk);
        ok();
      };
      mw(settingsReq, settingsRes, ok);
    });
    assert.equal(settingsRes.statusCode, 200);
    const settingsBody = JSON.parse(settingsRes.text);
    assert.equal(settingsBody.activeLanEnabled, true);
    assert.deepEqual([...settingsBody.exposedIps].sort(), [LAN_B, MESH_IP].sort(), "settings toggle response must include exposedIps immediately");

    // 2. wantLan = false closes muxes and clears exposedIps.
    const resOff = await ctrl1.applyLanListeners(false);
    assert.equal(resOff.lanEnabled, false);
    assert.deepEqual(resOff.exposedIps, []);
    assert.equal(auth.isLanDisabled(), true);

    // 3. idea-4094 L2: getLanTls failure falls back cleanly to primary listener (plain /ca.crt and APK remain available on LAN).
    const apkRoot = join(home, "apk-root");
    const fakeApkBytes = Buffer.from("PK\x03\x04fake-vibesquad-apk-payload-for-fallback-test");
    mkdirSync(join(apkRoot, "dist-desktop"), { recursive: true });
    writeFileSync(join(apkRoot, "dist-desktop", "VibeSquad.apk"), fakeApkBytes);
    let realLanMux = null;
    const ctrlFallback = serveMod.createLanListenerController({
      port: 0,
      createMuxFn: ({ tls, meshnetHost }) => {
        const built = createMeshnetMux({ port: 0, meshnetHost, tls, rootDir: apkRoot });
        const origListen = built.mux.listen.bind(built.mux);
        built.mux.listen = (_p, _ip, cb) => origListen(0, "127.0.0.1", cb);
        return built;
      },
      getTlsFn: () => primary,
      getLanTlsFn: () => {
        throw new Error("simulated openssl failure for ca-lan");
      },
      netConfigFn: () => ({ port: 4180, meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_B }),
    });
    try {
      const resFb = await ctrlFallback.applyLanListeners(true);
      assert.ok(resFb.exposedIps.includes(LAN_B), "LAN IP must still be bound on ca-lan fallback");
      assert.equal(auth.getBoundListenerInfo(LAN_B)?.mode, "primary", "fallback LAN listener must use primary mode");
      assert.equal(auth.isLanStarting(), false);
      const fbStatus = auth.getAuthStatus(home);
      assert.equal(fbStatus.lanCertCovered, false, "fallback primary cert does not cover LAN_B");
      assert.equal("lanCaFingerprint" in fbStatus, false, "fallback must not advertise lanCaFingerprint");

      // Prove plain HTTP /ca.crt and /VibeSquad.apk are actually served by the fallback LAN mux.
      realLanMux = auth.getBoundListenerInfo(LAN_B)?.owner;
      assert.ok(realLanMux, "fallback LAN mux owner should be recorded");
      const fbPort = realLanMux.address().port;
      const caResp = await rawHttpGet(fbPort, "/ca.crt", `${LAN_B}:4180`);
      assert.equal(caResp.status, 200);
      assert.equal(Buffer.compare(caResp.body, primary.ca), 0, "plain /ca.crt must still serve primary CA on fallback");
      const apkResp = await rawHttpGet(fbPort, "/VibeSquad.apk", `${LAN_B}:4180`);
      assert.equal(apkResp.status, 200, "plain /VibeSquad.apk must serve 200 when APK is available on fallback");
      assert.equal(Buffer.compare(apkResp.body, fakeApkBytes), 0, "plain /VibeSquad.apk must serve the exact APK bytes on fallback");
    } finally {
      await ctrlFallback.applyLanListeners(false);
    }

    // 4. Failed bind on one IP excludes only the failed IP.
    const fakeErr = makeFakeMux({ failIp: LAN_B });
    const ctrlErr = serveMod.createLanListenerController({
      port: 4180,
      createMuxFn: fakeErr.createMux,
      getTlsFn: () => primary,
      getLanTlsFn: (opts) => auth.getLanTls(opts),
    });
    const resErr = await ctrlErr.applyLanListeners(true);
    assert.deepEqual(resErr.exposedIps, [MESH_IP], "failed bind IP must be excluded from exposedIps");
    assert.equal(auth.isLanStarting(), false);
    await ctrlErr.applyLanListeners(false);

    // 5. Primary getTls() failure sets TLS refusal and resolves cleanly with [].
    const ctrlRefused = serveMod.createLanListenerController({
      port: 4180,
      createMuxFn: makeFakeMux().createMux,
      getTlsFn: () => {
        throw new Error("primary ca.key damaged");
      },
    });
    const resRefused = await ctrlRefused.applyLanListeners(true);
    assert.deepEqual(resRefused.exposedIps, []);
    assert.equal(auth.isTlsRefused(), true);
    assert.equal(auth.isLanStarting(), false);
  });
});
