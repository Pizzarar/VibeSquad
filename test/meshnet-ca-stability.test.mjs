// idea-69 (docs/PLAN_MESHNET_CA_STABILITY_69.md, stakes tierA-security): Meshnet-first pairing and a LAN-IP-stable CA.
// (1) On a Meshnet host a LAN-IP change (or the LAN IP going away) never rotates the CA the phone pinned; the CA keeps only
// exact /32 nameConstraints (SECURITY.md, no CIDR ranges) and the leaf SAN carries only IPs that CA permits, proved with a
// real `openssl verify` (RFC 5280 chain + nameConstraints). (2) A LAN-only host still rotates. (3) handlePairStart pairs by
// the Meshnet IP, never the host name, LAN IP as fallback. (4) The phone sheet prefers pairIpUrl / qrSvgIp.
// Attacker / regression cases are marked "negative:".
// Run: node --test test/meshnet-ca-stability.test.mjs
import "./setup/hermetic.mjs"; // hermetic env for a direct `node --test <file>` run (run-tests.mjs preloads this)
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, afterEach, beforeEach, describe, test } from "node:test";

const MESH_IP = "100.64.0.10";
const MESH_IP_B = "100.64.0.11";
const MESH_HOST = "pc.example";
const MESH_HOST_B = "other.example";
const LAN_A = "192.168.1.10";
const LAN_B = "192.168.1.99";
const VS = resolve(import.meta.dirname, "..", "cli", "vs.mjs");
const baseHome = mkdtempSync(join(tmpdir(), "vs-mesh-ca-base-"));
process.env.VIBESQUAD_HOME = baseHome;
process.env.PASEO_HOME = join(baseHome, "paseo");
process.env.PASEO_DAEMON = "127.0.0.1:1";
writeFileSync(join(baseHome, "teams.json"), JSON.stringify({ teams: [] }));
const auth = await import("../server/auth.mjs");
const { phonePairLinkAndQr } = await import("../src/phonePairLogic.ts");
// Never read the developer's real interfaces (a live NordLynx / LAN address would leak into netConfig()).
auth.setNetInterfacesForTest({ lo: [{ address: "127.0.0.1", family: "IPv4", internal: true, netmask: "255.0.0.0", mac: "00:00:00:00:00:00" }] });
after(() => rmSync(baseHome, { recursive: true, force: true }));

let home;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "vs-mesh-ca-"));
  writeFileSync(join(home, "teams.json"), JSON.stringify({ teams: [] }));
  process.env.VIBESQUAD_HOME = home;
});
afterEach(() => {
  process.env.VIBESQUAD_HOME = baseHome;
  rmSync(home, { recursive: true, force: true });
});

const tls = (n) => join(home, "tls", n);
const caBytes = () => readFileSync(tls("ca.crt"));
const caSha256 = () => createHash("sha256").update(new X509Certificate(caBytes()).raw).digest("hex");
const leafSan = () => new X509Certificate(readFileSync(tls("server.crt"))).subjectAltName ?? "";
const meta = () => JSON.parse(readFileSync(tls("meta.json"), "utf8"));
const esc = (s) => s.replace(/\./g, "\\.");

/** The CA's permitted nameConstraints entries, one per line as openssl prints them. */
function permittedSubtrees() {
  const text = auth.openssl(["x509", "-in", tls("ca.crt"), "-noout", "-text"]);
  const block = /X509v3 Name Constraints:[^\n]*\n([\s\S]*?)\n\s*(?:X509v3 |Signature Algorithm)/.exec(text)?.[1] ?? "";
  assert.match(block, /Permitted:/, text);
  assert.doesNotMatch(block, /Excluded:/);
  return block
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && l !== "Permitted:");
}

/** SECURITY.md:13: only localhost, 127.0.0.1/32 and the exact /32 host IPs; never a range. */
function assertExactSlash32(expectIps) {
  const entries = permittedSubtrees();
  const ips = entries.filter((e) => e.startsWith("IP:"));
  for (const e of ips) assert.match(e, /^IP:\d+\.\d+\.\d+\.\d+\/255\.255\.255\.255$/, `not an exact /32: ${e}`);
  for (const range of ["/255.255.255.0", "/255.255.0.0", "/255.0.0.0", "/255.240.0.0", "10.0.0.0", "172.16.0.0", "192.168.0.0"]) {
    assert.ok(!entries.some((e) => e.includes(range)), `negative: CIDR range ${range} in ${JSON.stringify(entries)}`);
  }
  assert.deepEqual(
    [...ips].sort(),
    ["127.0.0.1", ...expectIps].map((ip) => `IP:${ip}/255.255.255.255`).sort(),
  );
  assert.deepEqual(entries.filter((e) => !e.startsWith("IP:")), ["DNS:localhost"]);
}

/** Real RFC 5280 path validation, nameConstraints included (OpenSSL enforces permitted subtrees on SAN IPs). */
function opensslVerify(caFile = tls("ca.crt"), leafFile = tls("server.crt")) {
  // auth.opensslBin: the binary the server itself runs (Git for Windows' openssl.exe on win32, where none is on PATH)
  const r = spawnSync(auth.opensslBin(), ["verify", "-CAfile", caFile, leafFile], { encoding: "utf8", windowsHide: true });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}

describe("Meshnet host: a LAN-IP change never rotates the pinned CA", () => {
  test("lanIp change and lanIp gone: CA bytes + SHA-256 unchanged, exact /32 only, openssl verify passes, leaf SAN gated", () => {
    auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: "", lanIp: LAN_A });
    const ca0 = caBytes();
    const fp0 = caSha256();
    assertExactSlash32([MESH_IP, LAN_A]);
    let v = opensslVerify();
    assert.equal(v.status, 0, v.out);
    assert.match(leafSan(), new RegExp(`IP Address:${esc(MESH_IP)}`));
    assert.match(leafSan(), new RegExp(`IP Address:${esc(LAN_A)}`), "the LAN IP the CA was issued for is in the leaf");
    assert.deepEqual(meta().ca, { host: "", ip: MESH_IP, lanIp: LAN_A, v: 4 });

    // DHCP renewal / Wi-Fi switch: new LAN IP.
    auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: "", lanIp: LAN_B });
    assert.ok(caBytes().equals(ca0), "ca.crt bytes unchanged after a LAN-IP change");
    assert.equal(caSha256(), fp0, "CA SHA-256 fingerprint unchanged (no re-pair)");
    assert.equal(auth.caFingerprint().full.replace(/:/g, "").toLowerCase(), fp0);
    assertExactSlash32([MESH_IP, LAN_A]);
    assert.deepEqual(meta().ca, { host: "", ip: MESH_IP, lanIp: LAN_A, v: 4 }, "meta.ca keeps its original lanIp");
    v = opensslVerify();
    assert.equal(v.status, 0, v.out);
    assert.match(leafSan(), new RegExp(`IP Address:${esc(MESH_IP)}`));
    assert.match(leafSan(), /IP Address:127\.0\.0\.1/);
    assert.doesNotMatch(leafSan(), new RegExp(esc(LAN_B)), "negative: the unpermitted new LAN IP is never in the leaf");
    assert.doesNotMatch(leafSan(), new RegExp(esc(LAN_A)), "the old LAN IP is no longer this host's: not in the leaf");

    // Unplugged: no LAN IP at all.
    auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: "", lanIp: null });
    assert.ok(caBytes().equals(ca0), "ca.crt bytes unchanged with no LAN IP");
    assert.equal(caSha256(), fp0);
    assertExactSlash32([MESH_IP, LAN_A]);
    v = opensslVerify();
    assert.equal(v.status, 0, v.out);
    assert.match(leafSan(), new RegExp(`IP Address:${esc(MESH_IP)}`));
    assert.doesNotMatch(leafSan(), /IP Address:192\.168\./);

    // Back on the original network: same CA, the permitted LAN IP returns to the leaf.
    auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: "", lanIp: LAN_A });
    assert.ok(caBytes().equals(ca0));
    v = opensslVerify();
    assert.equal(v.status, 0, v.out);
    assert.match(leafSan(), new RegExp(`IP Address:${esc(LAN_A)}`));
  });

  test("negative: openssl verify really enforces the /32 constraints (a leaf naming the new LAN IP fails under the kept CA)", () => {
    auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: "", lanIp: LAN_A });
    auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: "", lanIp: LAN_B });
    // Hand-sign a leaf with the kept CA that names the unpermitted LAN IP: what the pre-gate code would have issued.
    const d = mkdtempSync(join(tmpdir(), "vs-mesh-ca-bad-"));
    try {
      writeFileSync(
        join(d, "leaf.cnf"),
        ["[req]", "distinguished_name = dn", "prompt = no", "[dn]", "CN = localhost", "[v3_leaf]", "basicConstraints = critical, CA:FALSE",
          `subjectAltName = DNS:localhost, IP:${MESH_IP}, IP:${LAN_B}, IP:127.0.0.1`, ""].join("\n"),
      );
      auth.openssl(["genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-256", "-out", join(d, "k.pem")]);
      auth.openssl(["req", "-new", "-key", join(d, "k.pem"), "-config", join(d, "leaf.cnf"), "-out", join(d, "r.csr")]);
      auth.openssl(["x509", "-req", "-in", join(d, "r.csr"), "-CA", tls("ca.crt"), "-CAkey", tls("ca.key"), "-set_serial", "7",
        "-days", "1", "-sha256", "-extfile", join(d, "leaf.cnf"), "-extensions", "v3_leaf", "-out", join(d, "bad.crt")]);
      const v = opensslVerify(tls("ca.crt"), join(d, "bad.crt"));
      assert.notEqual(v.status, 0, v.out);
      assert.match(v.out, /permitted subtree violation|name constraint/i, v.out);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

  test("a Meshnet-IP change keeps the CA and warns; a missing ca.key also keeps the CA while the leaf is valid", () => {
    auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: "", lanIp: LAN_A });
    const ca0 = caBytes();
    const fp0 = caSha256();
    const leaf0 = readFileSync(tls("server.crt"));
    const warns = [];
    const origWarn = console.warn;
    console.warn = (...a) => warns.push(a.join(" "));
    try {
      auth.ensureTls({ meshnetIp: MESH_IP_B, meshnetHost: "", lanIp: LAN_A });
      auth.ensureTls({ meshnetIp: MESH_IP_B, meshnetHost: "", lanIp: LAN_A });
    } finally {
      console.warn = origWarn;
    }
    assert.ok(caBytes().equals(ca0), "a new Meshnet IP keeps the CA");
    assert.equal(caSha256(), fp0, "CA SHA-256 unchanged on Meshnet IP change");
    assert.ok(readFileSync(tls("server.crt")).equals(leaf0), "leaf unchanged on Meshnet IP change");
    assert.doesNotMatch(leafSan(), new RegExp(esc(MESH_IP_B)), "negative: leaf never contains unpermitted new Meshnet IP");
    assert.match(leafSan(), new RegExp(`IP Address:${esc(MESH_IP)}`));
    assert.equal(warns.filter((w) => w.includes("vs tls renew")).length, 1, "one clear warning naming vs tls renew");
    assertExactSlash32([MESH_IP, LAN_A]);
    assert.equal(opensslVerify().status, 0);

    rmSync(tls("ca.key"));
    const keyWarns = [];
    console.warn = (...a) => keyWarns.push(a.join(" "));
    try {
      auth.ensureTls({ meshnetIp: MESH_IP_B, meshnetHost: "", lanIp: LAN_B });
    } finally {
      console.warn = origWarn;
    }
    assert.equal(caSha256(), fp0, "a missing ca.key keeps the pinned CA when the leaf is valid");
    assert.ok(readFileSync(tls("server.crt")).equals(leaf0), "leaf unchanged when ca.key is missing");
    assert.equal(keyWarns.filter((w) => /certificate replaced/i.test(w)).length, 0, "no replacement line");
    assert.equal(keyWarns.filter((w) => /ca\.key/i.test(w) && /vs tls renew/i.test(w)).length, 1, "one warning naming vs tls renew");
    assert.equal(opensslVerify().status, 0);
  });
});

describe("idea-3775: keep the pinned main CA when addresses disappear, change, or meta is corrupt", () => {
  const NO_IFACES_PRELOAD =
    "data:text/javascript," +
    encodeURIComponent(
      'import os from "node:os"; import { syncBuiltinESMExports } from "node:module"; os.networkInterfaces = () => ({ lo: [{ address: "127.0.0.1", family: "IPv4", internal: true, netmask: "255.0.0.0", mac: "00:00:00:00:00:00" }] }); syncBuiltinESMExports();',
    );

  function runVs(args, extraEnv = {}) {
    const env = {
      ...process.env,
      VIBESQUAD_HOME: home,
      VS_AGENT_ID: "",
      PASEO_AGENT_ID: "",
      VS_AGENT_TOKEN: "",
      VIBESQUAD_MESHNET_IP: "",
      VIBESQUAD_MESHNET_HOST: "",
      VIBESQUAD_LAN_IP: "",
      ...extraEnv,
    };
    const r = spawnSync(process.execPath, ["--import", NO_IFACES_PRELOAD, VS, ...args], { env, encoding: "utf8", input: "", windowsHide: true, timeout: 30_000 });
    return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  }

  function assertNoKeyMaterial(text) {
    assert.doesNotMatch(text, /PRIVATE KEY|BEGIN EC|-----BEGIN/, "negative: never print key material");
    if (existsSync(tls("ca.key"))) {
      const keyBody = readFileSync(tls("ca.key"), "utf8").split("\n").find((l) => l && !l.startsWith("---"));
      if (keyBody) assert.ok(!text.includes(keyBody), "negative: ca.key contents never appear in output");
    }
  }

  function writeCustomCa({ nameConstraints = null, host = MESH_HOST, ip = MESH_IP, metaJson = undefined }) {
    const d = join(home, "tls");
    rmSync(d, { recursive: true, force: true });
    const cnf = [
      "[req]",
      "distinguished_name = dn",
      "prompt = no",
      "[dn]",
      "CN = VibeSquad Local CA",
      "[v3_ca]",
      "basicConstraints = critical, CA:TRUE, pathlen:0",
      "keyUsage = critical, keyCertSign, cRLSign",
      "subjectKeyIdentifier = hash",
      ...(nameConstraints ? [`nameConstraints = critical, ${nameConstraints}`] : []),
      "",
    ].join("\n");
    auth.ensureTls({ meshnetIp: ip, meshnetHost: host, lanIp: LAN_A });
    writeFileSync(join(d, "ca.cnf"), cnf);
    auth.openssl(["genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-256", "-out", join(d, "ca.key")]);
    auth.openssl(["req", "-x509", "-new", "-key", join(d, "ca.key"), "-sha256", "-days", "365", "-config", join(d, "ca.cnf"), "-extensions", "v3_ca", "-out", join(d, "ca.crt")]);
    if (metaJson === null) rmSync(join(d, "meta.json"), { force: true });
    else if (metaJson !== undefined) writeFileSync(join(d, "meta.json"), metaJson);
  }

  test("case 1: Meshnet down then up, host unset, and both unset keep CA SHA-256, leaf SANs, and meta", () => {
    auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A });
    const ca0 = caBytes();
    const fp0 = caSha256();
    const leaf0 = readFileSync(tls("server.crt"));
    const meta0 = meta();

    // Meshnet IP down
    auth.ensureTls({ meshnetIp: "", meshnetHost: MESH_HOST, lanIp: LAN_A });
    assert.ok(caBytes().equals(ca0), "CA bytes unchanged when Meshnet IP is missing");
    assert.equal(caSha256(), fp0);
    assert.ok(readFileSync(tls("server.crt")).equals(leaf0), "leaf unchanged when Meshnet IP is missing");
    assert.deepEqual(meta().ca, meta0.ca, "missing IP is not written into meta");
    assert.match(leafSan(), new RegExp(`IP Address:${esc(MESH_IP)}`));
    assert.match(leafSan(), new RegExp(`DNS:${esc(MESH_HOST)}`));
    assert.equal(opensslVerify().status, 0);

    // Host unset
    auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: "", lanIp: LAN_A });
    assert.ok(caBytes().equals(ca0), "CA bytes unchanged when Meshnet host is unset");
    assert.deepEqual(meta().ca, meta0.ca, "missing host is not written into meta");
    assert.match(leafSan(), new RegExp(`DNS:${esc(MESH_HOST)}`));

    // Both unset (and LAN missing too)
    auth.ensureTls({ meshnetIp: null, meshnetHost: "", lanIp: null });
    assert.ok(caBytes().equals(ca0), "CA bytes unchanged when both Meshnet IP and host are unset");
    assert.deepEqual(meta().ca, meta0.ca);
    assert.match(leafSan(), new RegExp(`IP Address:${esc(MESH_IP)}`));
    assert.match(leafSan(), new RegExp(`DNS:${esc(MESH_HOST)}`));

    // Missing leaf while Meshnet is down re-issues leaf covering stored Meshnet host and IP
    rmSync(tls("server.crt"));
    auth.ensureTls({ meshnetIp: "", meshnetHost: "", lanIp: LAN_A });
    assert.ok(caBytes().equals(ca0), "CA still unchanged when re-issuing leaf offline");
    assert.match(leafSan(), new RegExp(`IP Address:${esc(MESH_IP)}`));
    assert.match(leafSan(), new RegExp(`DNS:${esc(MESH_HOST)}`));
    assert.match(leafSan(), new RegExp(`IP Address:${esc(LAN_A)}`));
    assert.equal(opensslVerify().status, 0);

    // Meshnet back up
    auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A });
    assert.ok(caBytes().equals(ca0));
    assert.equal(caSha256(), fp0);
    assert.deepEqual(meta().ca, meta0.ca);
  });

  test("case 2: changed Meshnet host keeps CA and leaf and warns once naming vs tls renew", () => {
    auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A });
    const ca0 = caBytes();
    const leaf0 = readFileSync(tls("server.crt"));
    const warns = [];
    const origWarn = console.warn;
    console.warn = (...a) => warns.push(a.join(" "));
    try {
      auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST_B, lanIp: LAN_A });
      auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST_B, lanIp: LAN_A });
    } finally {
      console.warn = origWarn;
    }
    assert.ok(caBytes().equals(ca0));
    assert.ok(readFileSync(tls("server.crt")).equals(leaf0));
    assert.doesNotMatch(leafSan(), new RegExp(esc(MESH_HOST_B)), "negative: leaf never contains unpermitted new host");
    assert.match(leafSan(), new RegExp(`DNS:${esc(MESH_HOST)}`));
    assert.equal(warns.filter((w) => w.includes("vs tls renew")).length, 1, "one clear warning naming vs tls renew");
    assert.equal(opensslVerify().status, 0);
  });

  test("case 3: LAN-only CA keeps the CA when live LAN IP is missing", () => {
    const warns = [];
    const origWarn = console.warn;
    console.warn = (...a) => warns.push(a.join(" "));
    try {
      auth.ensureTls({ meshnetIp: "", meshnetHost: "", lanIp: LAN_A });
      assert.equal(warns.filter((w) => /certificate replaced/i.test(w)).length, 0, "no replacement warning on first-ever CA");
      const ca0 = caBytes();
      const fp0 = caSha256();
      const meta0 = meta();
      auth.ensureTls({ meshnetIp: "", meshnetHost: "", lanIp: null });
      assert.ok(caBytes().equals(ca0), "LAN-only CA unchanged when LAN IP is missing");
      assert.equal(caSha256(), fp0);
      assert.deepEqual(meta().ca, meta0.ca);
      assert.equal(opensslVerify().status, 0);
      assert.equal(warns.filter((w) => /certificate replaced/i.test(w)).length, 0, "no replacement warning when CA is kept");
    } finally {
      console.warn = origWarn;
    }
  });

  test("case 4: LAN-only CA rotates when a Meshnet address appears for the first time", () => {
    const warns = [];
    const origWarn = console.warn;
    console.warn = (...a) => warns.push(a.join(" "));
    try {
      auth.ensureTls({ meshnetIp: "", meshnetHost: "", lanIp: LAN_A });
      assert.equal(warns.filter((w) => /certificate replaced/i.test(w)).length, 0, "no replacement warning on first-ever CA");
      const fp0 = caSha256();
      auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A });
      assert.notEqual(caSha256(), fp0, "first-time Meshnet rotates LAN-only CA");
      assert.deepEqual(meta().ca, { host: MESH_HOST, ip: MESH_IP, lanIp: LAN_A, v: 4 });
      assert.match(leafSan(), new RegExp(`IP Address:${esc(MESH_IP)}`));
      assert.match(leafSan(), new RegExp(`DNS:${esc(MESH_HOST)}`));
      assert.equal(opensslVerify().status, 0);
      const replaced = warns.filter((w) => /Phone security certificate replaced/i.test(w));
      assert.equal(replaced.length, 1, "one plain line logged on first-time Meshnet CA replacement");
      assert.doesNotMatch(replaced[0], /TLS CA/i);
      assert.match(replaced[0], /Meshnet address.*first time/i);
      assert.match(replaced[0], /pair again \(vs pair\)/i);
      assertNoKeyMaterial(replaced[0]);
    } finally {
      console.warn = origWarn;
    }
  });

  test("case 5: old CA version and wide 10.0.0.0 constraints still rotate", () => {
    auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: "", lanIp: LAN_A });
    const fp0 = caSha256();
    writeFileSync(tls("meta.json"), JSON.stringify({ ...meta(), ca: { ...meta().ca, v: 3 } }));
    auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: "", lanIp: LAN_A });
    assert.notEqual(caSha256(), fp0, "old CA version rotates");
    assert.equal(meta().ca.v, 4);

    writeCustomCa({ nameConstraints: "permitted;DNS:localhost, permitted;IP:127.0.0.1/255.255.255.255, permitted;IP:10.0.0.0/255.0.0.0, permitted;IP:100.64.0.10/255.255.255.255", ip: MESH_IP, host: "" });
    const fpWide = caSha256();
    auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: "", lanIp: LAN_A });
    assert.notEqual(caSha256(), fpWide, "wide 10.0.0.0 constraint rotates");
    assertExactSlash32([MESH_IP, LAN_A]);
    assert.equal(opensslVerify().status, 0);
  });

  test("case 5: corrupt or missing meta.json rebuilds from nameConstraints without rotating the CA", () => {
    auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A });
    const ca0 = caBytes();
    const fp0 = caSha256();
    const origWarn = console.warn;
    console.warn = () => {};
    try {
      writeFileSync(tls("meta.json"), "{corrupt json");
      auth.ensureTls({ meshnetIp: "", meshnetHost: "", lanIp: "" });
      assert.ok(caBytes().equals(ca0), "corrupt meta keeps CA");
      assert.equal(caSha256(), fp0);
      assert.deepEqual(meta().ca, { host: MESH_HOST, ip: MESH_IP, lanIp: LAN_A, v: 4 });
      assert.match(leafSan(), new RegExp(`IP Address:${esc(MESH_IP)}`));
      assert.match(leafSan(), new RegExp(`DNS:${esc(MESH_HOST)}`));
      assert.equal(opensslVerify().status, 0);

      rmSync(tls("meta.json"));
      auth.ensureTls({ meshnetIp: "", meshnetHost: "", lanIp: "" });
      assert.ok(caBytes().equals(ca0), "missing meta keeps CA");
      assert.deepEqual(meta().ca, { host: MESH_HOST, ip: MESH_IP, lanIp: LAN_A, v: 4 });
      assert.equal(opensslVerify().status, 0);
    } finally {
      console.warn = origWarn;
    }
  });

  test("case 5: corrupt meta.json with unrebuildable CA keeps files and fails with a clear error", () => {
    writeCustomCa({ nameConstraints: null, metaJson: "{not json" });
    const ca0 = caBytes();
    const key0 = readFileSync(tls("ca.key"));
    const origWarn = console.warn;
    console.warn = () => {};
    try {
      assert.throws(
        () => auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A }),
        /vs tls renew|name constraints|rebuild/i,
      );
    } finally {
      console.warn = origWarn;
    }
    assert.ok(caBytes().equals(ca0), "unrebuildable CA cert is preserved");
    assert.ok(readFileSync(tls("ca.key")).equals(key0), "unrebuildable CA key is preserved");
  });

  test("case 7: build-desktop --pin-local-ca call shape (ensureTls() with no args and unset Meshnet env) keeps CA", () => {
    auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A });
    const ca0 = caBytes();
    const fp0 = caSha256();
    const meta0 = meta();
    const saved = {
      ip: process.env.VIBESQUAD_MESHNET_IP,
      host: process.env.VIBESQUAD_MESHNET_HOST,
      lan: process.env.VIBESQUAD_LAN_IP,
    };
    delete process.env.VIBESQUAD_MESHNET_IP;
    delete process.env.VIBESQUAD_MESHNET_HOST;
    delete process.env.VIBESQUAD_LAN_IP;
    try {
      // Exact call shape of server/build-desktop.mjs:34
      auth.ensureTls();
    } finally {
      if (saved.ip === undefined) delete process.env.VIBESQUAD_MESHNET_IP; else process.env.VIBESQUAD_MESHNET_IP = saved.ip;
      if (saved.host === undefined) delete process.env.VIBESQUAD_MESHNET_HOST; else process.env.VIBESQUAD_MESHNET_HOST = saved.host;
      if (saved.lan === undefined) delete process.env.VIBESQUAD_LAN_IP; else process.env.VIBESQUAD_LAN_IP = saved.lan;
    }
    assert.ok(caBytes().equals(ca0), "build-desktop call shape never rotates CA");
    assert.equal(caSha256(), fp0);
    assert.deepEqual(meta().ca, meta0.ca);
    assert.equal(opensslVerify().status, 0);
  });

  test("case 6: vs tls show [--json], vs tls renew, no-address refusal, confirmation, and agent refusal", () => {
    // Missing CA: show reports missing and does not create one
    let r = runVs(["tls", "show", "--json"]);
    assert.equal(r.status, 0, r.stderr);
    const empty = JSON.parse(r.stdout);
    assert.equal(empty.exists, false);
    assert.equal(existsSync(tls("ca.crt")), false, "show never creates a CA");

    // Seed a Meshnet CA
    auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A });
    const ca0 = caBytes();
    const fp0 = caSha256();

    // Agent refused
    for (const args of [["tls", "show"], ["tls", "renew", "--yes"]]) {
      const ar = runVs(args, { VS_AGENT_ID: "agent-test-1", VS_AGENT_TOKEN: "tok-test-1" });
      assert.equal(ar.status, 1);
      assert.match(ar.stderr, /owner verb|never runs from an agent/i);
    }
    assert.ok(caBytes().equals(ca0), "agent refusal leaves CA untouched");

    // Owner show (text + json)
    r = runVs(["tls", "show"], { VIBESQUAD_MESHNET_IP: MESH_IP_B, VIBESQUAD_MESHNET_HOST: MESH_HOST, VIBESQUAD_LAN_IP: LAN_A });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /CA fingerprint:/i);
    assert.match(r.stdout, new RegExp(esc(MESH_IP)));
    assert.match(r.stdout, new RegExp(esc(MESH_IP_B)));
    assertNoKeyMaterial(r.stdout + r.stderr);

    r = runVs(["tls", "show", "--json"], { VIBESQUAD_MESHNET_IP: MESH_IP_B, VIBESQUAD_MESHNET_HOST: MESH_HOST, VIBESQUAD_LAN_IP: LAN_A });
    assert.equal(r.status, 0, r.stderr);
    const info = JSON.parse(r.stdout);
    assert.equal(info.exists, true);
    assert.equal(info.usable, true);
    assert.equal(info.fingerprint.full.replace(/:/g, "").toLowerCase(), fp0);
    assert.ok(info.drift.includes("meshnet-ip-changed"), JSON.stringify(info.drift));
    assertNoKeyMaterial(r.stdout);

    // Non-interactive renew without --yes refuses
    r = runVs(["tls", "renew"], { VIBESQUAD_MESHNET_IP: MESH_IP_B, VIBESQUAD_MESHNET_HOST: MESH_HOST, VIBESQUAD_LAN_IP: LAN_A });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /--yes/);
    assert.ok(caBytes().equals(ca0));

    // Renew with no address detected refuses
    r = runVs(["tls", "renew", "--yes"]);
    assert.equal(r.status, 1);
    assert.match(r.stderr, /no.*address|no.*IP/i);
    assert.ok(caBytes().equals(ca0));

    // Renew success
    r = runVs(["tls", "renew", "--yes"], { VIBESQUAD_MESHNET_IP: MESH_IP_B, VIBESQUAD_MESHNET_HOST: MESH_HOST, VIBESQUAD_LAN_IP: LAN_A });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /pair again/i);
    assert.match(r.stdout, /restart/i);
    assertNoKeyMaterial(r.stdout + r.stderr);
    assert.notEqual(caSha256(), fp0, "renew replaces the CA");
    assert.deepEqual(meta().ca, { host: MESH_HOST, ip: MESH_IP_B, lanIp: LAN_A, v: 4 });
    assert.match(leafSan(), new RegExp(`IP Address:${esc(MESH_IP_B)}`));
    assert.equal(opensslVerify().status, 0);

    // Subsequent show reports no drift
    r = runVs(["tls", "show", "--json"], { VIBESQUAD_MESHNET_IP: MESH_IP_B, VIBESQUAD_MESHNET_HOST: MESH_HOST, VIBESQUAD_LAN_IP: LAN_A });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout).drift, []);
  });

  test("case 6: renewTls failing halfway leaves the old CA and leaf completely intact", () => {
    auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A });
    const ca0 = caBytes();
    const key0 = readFileSync(tls("ca.key"));
    const leaf0 = readFileSync(tls("server.crt"));
    const leafKey0 = readFileSync(tls("server.key"));
    const meta0 = readFileSync(tls("meta.json"), "utf8");

    let calls = 0;
    assert.throws(
      () =>
        auth.renewTls(
          { meshnetIp: MESH_IP_B, meshnetHost: MESH_HOST, lanIp: LAN_A },
          {
            opensslFn: (args, cwd) => {
              calls++;
              // Fail while signing the new leaf (after CA key, CA cert, leaf key, and CSR are built in staging)
              if (args[0] === "x509" && args.includes("-req")) throw new Error("simulated openssl failure");
              return auth.openssl(args, cwd);
            },
          },
        ),
      /simulated openssl failure/,
    );
    assert.ok(calls >= 5, "reached leaf signing before failing");
    assert.ok(caBytes().equals(ca0), "old ca.crt untouched");
    assert.ok(readFileSync(tls("ca.key")).equals(key0), "old ca.key untouched");
    assert.ok(readFileSync(tls("server.crt")).equals(leaf0), "old server.crt untouched");
    assert.ok(readFileSync(tls("server.key")).equals(leafKey0), "old server.key untouched");
    assert.equal(readFileSync(tls("meta.json"), "utf8"), meta0, "old meta.json untouched");
    assert.deepEqual(
      readdirSync(join(home, "tls")).filter((n) => n.startsWith(".renew-") || n.startsWith(".backup-")),
      [],
      "no leftover staging or backup dir",
    );
    assert.equal(opensslVerify().status, 0);
  });

  test("case 6: createMeshnetMux still starts cleanly when Meshnet is down and CA was kept", async () => {
    const { createMeshnetMux } = await import("../server/serve.mjs");
    auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A });
    const ca0 = caBytes();
    const tlsObj = auth.ensureTls({ meshnetIp: "", meshnetHost: "", lanIp: LAN_A });
    assert.ok(caBytes().equals(ca0));
    const { mux } = createMeshnetMux({ port: 4180, meshnetHost: "", meshnetIp: null, tls: tlsObj });
    await new Promise((ok) => mux.listen(0, "127.0.0.1", ok));
    try {
      assert.ok(mux.address().port > 0);
    } finally {
      await new Promise((ok) => mux.close(ok));
    }
  });
});

describe("idea-3775 round 2: durability, recovery, concurrency, and plain errors", () => {
  const AUTH_URL = new URL("../server/auth.mjs", import.meta.url).href;

  function snapshotTls() {
    const d = join(home, "tls");
    const out = {};
    for (const name of readdirSync(d).sort()) {
      if (name.endsWith(".lock")) continue;
      out[name] = readFileSync(join(d, name));
    }
    return out;
  }

  function assertSnapshotsEqual(before, after, msg) {
    assert.deepEqual(Object.keys(after), Object.keys(before), msg);
    for (const k of Object.keys(before)) {
      assert.ok(after[k].equals(before[k]), `${msg}: ${k} changed`);
    }
  }

  test("openssl missing while the CA is good keeps every file byte-identical (and fails closed if meta is corrupt)", () => {
    auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A });
    const before = snapshotTls();
    const emptyBin = mkdtempSync(join(home, "empty-bin-"));
    const script = [
      `const auth = await import(${JSON.stringify(AUTH_URL)});`,
      `auth.setNetInterfacesForTest({ lo: [{ address: "127.0.0.1", family: "IPv4", internal: true, netmask: "255.0.0.0", mac: "00:00:00:00:00:00" }] });`,
      `auth.ensureTls({ meshnetIp: ${JSON.stringify(MESH_IP)}, meshnetHost: ${JSON.stringify(MESH_HOST)}, lanIp: ${JSON.stringify(LAN_A)} });`,
      `const info = auth.inspectTls({ meshnetIp: ${JSON.stringify(MESH_IP)}, meshnetHost: ${JSON.stringify(MESH_HOST)}, lanIp: ${JSON.stringify(LAN_A)} });`,
      `if (!info.usable || !info.drift.includes("openssl-unavailable")) throw new Error("unexpected inspect: " + JSON.stringify(info));`,
    ].join("\n");
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      env: { ...process.env, VIBESQUAD_HOME: home, PATH: emptyBin },
      encoding: "utf8",
      windowsHide: true,
      timeout: 15_000,
    });
    assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
    assertSnapshotsEqual(before, snapshotTls(), "files stay byte-identical when openssl is missing");

    // Corrupt meta + openssl missing: keep CA files and fail with a plain error
    writeFileSync(tls("meta.json"), "{corrupt json");
    const ca0 = caBytes();
    const key0 = readFileSync(tls("ca.key"));
    const run2 = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        [
          `const auth = await import(${JSON.stringify(AUTH_URL)});`,
          `auth.ensureTls({ meshnetIp: ${JSON.stringify(MESH_IP)}, meshnetHost: ${JSON.stringify(MESH_HOST)}, lanIp: ${JSON.stringify(LAN_A)} });`,
        ].join("\n"),
      ],
      {
        env: { ...process.env, VIBESQUAD_HOME: home, PATH: emptyBin },
        encoding: "utf8",
        windowsHide: true,
        timeout: 15_000,
      },
    );
    assert.notEqual(run2.status, 0, "must fail when openssl is missing and meta is corrupt");
    assert.match(run2.stderr, /openssl/i);
    assert.match(run2.stderr, /kept/i);
    assert.ok(caBytes().equals(ca0), "ca.crt preserved");
    assert.ok(readFileSync(tls("ca.key")).equals(key0), "ca.key preserved");
  });

  test("unreadable ca.key keeps every file and throws a plain error", { skip: process.platform === "win32" || process.getuid?.() === 0 }, () => {
    auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A });
    const ca0 = caBytes();
    const leaf0 = readFileSync(tls("server.crt"));
    chmodSync(tls("ca.key"), 0o000);
    try {
      assert.throws(
        () => auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A }),
        /could not read.*kept|permissions/i,
      );
      const info = auth.inspectTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A });
      assert.equal(info.usable, false);
      assert.ok(info.drift.includes("ca-unreadable"), JSON.stringify(info.drift));
    } finally {
      chmodSync(tls("ca.key"), 0o600);
    }
    assert.ok(caBytes().equals(ca0), "ca.crt untouched");
    assert.ok(readFileSync(tls("server.crt")).equals(leaf0), "server.crt untouched");
  });

  test("automatic rotation in ensureTls with openssl failing halfway leaves old CA intact and logs no replacement", () => {
    auth.ensureTls({ meshnetIp: "", meshnetHost: "", lanIp: LAN_A });
    const before = snapshotTls();
    const warns = [];
    const origWarn = console.warn;
    console.warn = (...a) => warns.push(a.join(" "));
    try {
      // Case A: LAN-only IP change
      assert.throws(
        () =>
          auth.ensureTls(
            { meshnetIp: "", meshnetHost: "", lanIp: LAN_B },
            {
              opensslFn: (args, cwd) => {
                if (args[0] === "x509" && args.includes("-req")) throw new Error("simulated openssl failure");
                return auth.openssl(args, cwd);
              },
            },
          ),
        /simulated openssl failure/,
      );
      // Case B: first-time Meshnet
      assert.throws(
        () =>
          auth.ensureTls(
            { meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A },
            {
              opensslFn: (args, cwd) => {
                if (args[0] === "x509" && args.includes("-req")) throw new Error("simulated openssl failure");
                return auth.openssl(args, cwd);
              },
            },
          ),
        /simulated openssl failure/,
      );
    } finally {
      console.warn = origWarn;
    }
    assertSnapshotsEqual(before, snapshotTls(), "old CA and leaf untouched after failed automatic rotation");
    assert.equal(warns.filter((w) => /certificate replaced/i.test(w)).length, 0, "no replacement warning when rotation failed");
    assert.deepEqual(
      readdirSync(join(home, "tls")).filter((n) => n.startsWith(".renew-") || n.startsWith(".backup-")),
      [],
      "no leftover staging or backup dir",
    );
    assert.equal(opensslVerify().status, 0);
  });

  test("rename failing mid-swap rolls back cleanly; rollback also failing keeps backup and next ensureTls restores it", () => {
    auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A });
    const fp0 = caSha256();
    const before = snapshotTls();

    // Part 1: fail mid-install, rollback succeeds
    let installCalls = 0;
    assert.throws(
      () =>
        auth.renewTls(
          { meshnetIp: MESH_IP_B, meshnetHost: MESH_HOST, lanIp: LAN_A },
          {
            renameFn: (from, to) => {
              if (from.includes(".renew-")) {
                installCalls++;
                if (installCalls === 3) throw new Error("simulated mid-swap rename failure");
              }
              return renameSync(from, to);
            },
          },
        ),
      /simulated mid-swap rename failure/,
    );
    assertSnapshotsEqual(before, snapshotTls(), "rollback restores every file byte-identically");
    assert.deepEqual(
      readdirSync(join(home, "tls")).filter((n) => n.startsWith(".renew-") || n.startsWith(".backup-")),
      [],
      "backup removed after clean rollback",
    );

    // Part 2: fail mid-install AND fail during rollback -> backup MUST be preserved and recovered next start
    installCalls = 0;
    let rollbackErr;
    try {
      auth.renewTls(
        { meshnetIp: MESH_IP_B, meshnetHost: MESH_HOST, lanIp: LAN_A },
        {
          renameFn: (from, to) => {
            if (from.includes(".renew-")) {
              installCalls++;
              if (installCalls === 3) throw new Error("simulated mid-swap rename failure");
            }
            if (from.endsWith(".restore-tmp")) throw new Error("simulated rollback rename failure");
            return renameSync(from, to);
          },
        },
      );
    } catch (err) {
      rollbackErr = err;
    }
    assert.ok(rollbackErr, "expected error when swap and rollback both fail");
    assert.match(rollbackErr.message, /\.backup-/, "error names the preserved backup folder");
    assert.match(rollbackErr.message, /do not delete/i);
    const backups = readdirSync(join(home, "tls")).filter((n) => n.startsWith(".backup-"));
    assert.equal(backups.length, 1, "backup dir MUST stay on disk when rollback fails");

    const origWarn = console.warn;
    console.warn = () => {};
    try {
      auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A });
    } finally {
      console.warn = origWarn;
    }
    assert.equal(caSha256(), fp0, "next ensureTls restores exact original CA fingerprint");
    assert.deepEqual(
      readdirSync(join(home, "tls")).filter((n) => n.startsWith(".renew-") || n.startsWith(".backup-")),
      [],
      "leftover backup cleaned once live set is complete and usable",
    );
    assert.equal(opensslVerify().status, 0);
  });

  test("simulated kill between backup and install recovers original CA fingerprint on next ensureTls", () => {
    auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A });
    const fp0 = caSha256();
    const d = join(home, "tls");
    const backup = join(d, ".backup-killed");
    const stage = join(d, ".renew-killed");
    rmSync(backup, { recursive: true, force: true });
    rmSync(stage, { recursive: true, force: true });
    const bk = mkdtempSync(join(d, ".backup-"));
    const st = mkdtempSync(join(d, ".renew-"));
    for (const name of ["ca.key", "ca.crt", "server.key", "server.crt", "meta.json", "ca.srl", "ca.cnf", "leaf.cnf"]) {
      if (existsSync(join(d, name))) renameSync(join(d, name), join(bk, name));
    }
    // Leave a dead holder's lock file behind too.
    writeFileSync(join(d, ".tls.lock"), JSON.stringify({ pid: 999999, startedAt: Date.now() - 60_000, token: "dead" }));
    writeFileSync(join(st, "partial"), "x");

    const warns = [];
    const origWarn = console.warn;
    console.warn = (...a) => warns.push(a.join(" "));
    try {
      auth.ensureTls({ meshnetIp: MESH_IP_B, meshnetHost: MESH_HOST, lanIp: LAN_B });
    } finally {
      console.warn = origWarn;
    }
    assert.equal(caSha256(), fp0, "recovered exact original CA instead of generating a new one");
    assert.ok(warns.some((w) => /restored/i.test(w)), "logged recovery note");
    assert.deepEqual(
      readdirSync(d).filter((n) => n.startsWith(".renew-") || n.startsWith(".backup-")),
      [],
      "leftovers cleaned after recovery",
    );
    assert.equal(opensslVerify().status, 0);
  });

  test("incomplete backup is not deleted when live set cannot be completed", () => {
    const d = join(home, "tls");
    mkdirSync(d, { recursive: true });
    const bk = mkdtempSync(join(d, ".backup-"));
    writeFileSync(join(bk, "partial-note"), "keep me");
    const emptyBin = mkdtempSync(join(home, "empty-bin-2-"));
    const run = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        [
          `const auth = await import(${JSON.stringify(AUTH_URL)});`,
          `auth.ensureTls({ meshnetIp: ${JSON.stringify(MESH_IP)}, meshnetHost: "", lanIp: ${JSON.stringify(LAN_A)} });`,
        ].join("\n"),
      ],
      {
        env: { ...process.env, VIBESQUAD_HOME: home, PATH: emptyBin },
        encoding: "utf8",
        windowsHide: true,
        timeout: 15_000,
      },
    );
    assert.notEqual(run.status, 0);
    assert.equal(existsSync(bk), true, "backup must not be deleted while live set is incomplete");
  });

  test("concurrent ensureTls and renewTls serialize via the file lock and leave a valid matching CA+leaf", async () => {
    auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A });
    const runChild = (code) =>
      new Promise((ok) => {
        const child = spawn(process.execPath, ["--input-type=module", "-e", code], {
          env: { ...process.env, VIBESQUAD_HOME: home },
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        });
        let stderr = "";
        child.stderr.on("data", (c) => (stderr += c));
        child.on("close", (status) => ok({ status, stderr }));
      });
    const codeRenew = [
      `const auth = await import(${JSON.stringify(AUTH_URL)});`,
      `auth.renewTls({ meshnetIp: ${JSON.stringify(MESH_IP_B)}, meshnetHost: ${JSON.stringify(MESH_HOST)}, lanIp: ${JSON.stringify(LAN_A)} });`,
    ].join("\n");
    const codeEnsure = [
      `const auth = await import(${JSON.stringify(AUTH_URL)});`,
      `auth.ensureTls({ meshnetIp: ${JSON.stringify(MESH_IP)}, meshnetHost: ${JSON.stringify(MESH_HOST)}, lanIp: ${JSON.stringify(LAN_A)} });`,
    ].join("\n");
    const [r1, r2] = await Promise.all([runChild(codeRenew), runChild(codeEnsure)]);
    assert.equal(r1.status, 0, `renew child failed: ${r1.stderr}`);
    assert.equal(r2.status, 0, `ensure child failed: ${r2.stderr}`);
    assert.deepEqual(
      readdirSync(join(home, "tls")).filter((n) => n.startsWith(".renew-") || n.startsWith(".backup-") || n.endsWith(".lock")),
      [],
      "no leftover staging, backup, or lock files",
    );
    const v = opensslVerify();
    assert.equal(v.status, 0, v.out);
    assert.equal(auth.inspectTls({ meshnetIp: MESH_IP_B, meshnetHost: MESH_HOST, lanIp: LAN_A }).usable, true);

    // Also prove a live lock holder's staging dir is not mistaken for a leftover by another process.
    const d = join(home, "tls");
    const lockFile = join(d, ".tls.lock");
    const liveStage = join(d, ".renew-live");
    mkdirSync(liveStage, { recursive: true });
    writeFileSync(join(liveStage, "marker"), "in-flight");
    writeFileSync(lockFile, JSON.stringify({ pid: process.pid, startedAt: Date.now(), token: "live-holder" }));
    const childPromise = runChild(codeEnsure);
    await new Promise((ok) => setTimeout(ok, 200));
    assert.equal(existsSync(join(liveStage, "marker")), true, "waiting process must not delete live holder's staging dir");
    rmSync(lockFile, { force: true });
    const r3 = await childPromise;
    assert.equal(r3.status, 0, `waiting ensureTls failed: ${r3.stderr}`);
    assert.equal(existsSync(liveStage), false, "leftover cleaned once lock released and live set is complete");
  });

  test("non-CGNAT Meshnet address with corrupt meta keeps the CA instead of misclassifying it as LAN-only", () => {
    const NON_CGNAT_MESH = "10.200.0.5";
    const PUBLIC_TEST_NET = "203.0.113.10"; // RFC 5737 TEST-NET-3

    // Subcase A: single private non-CGNAT Meshnet IP, corrupt meta, then LAN IP appears
    auth.ensureTls({ meshnetIp: NON_CGNAT_MESH, meshnetHost: "", lanIp: "" });
    const caA = caBytes();
    const fpA = caSha256();
    writeFileSync(tls("meta.json"), "{corrupt json");
    const origWarn = console.warn;
    console.warn = () => {};
    try {
      auth.ensureTls({ meshnetIp: "", meshnetHost: "", lanIp: LAN_B });
      // Second call after rebuilt meta.json is saved must also keep the CA
      auth.ensureTls({ meshnetIp: "", meshnetHost: "", lanIp: LAN_B });
    } finally {
      console.warn = origWarn;
    }
    assert.ok(caBytes().equals(caA), "non-CGNAT single-IP CA kept after corrupt meta + LAN change");
    assert.equal(caSha256(), fpA);
    assert.equal(meta().ca.ambiguous, true);
    assert.equal(opensslVerify().status, 0);

    // Subcase B: non-CGNAT Meshnet IP + LAN IP, corrupt meta, then LAN IP changes
    rmSync(join(home, "tls"), { recursive: true, force: true });
    auth.ensureTls({ meshnetIp: NON_CGNAT_MESH, meshnetHost: "", lanIp: LAN_A });
    const caB = caBytes();
    const fpB = caSha256();
    writeFileSync(tls("meta.json"), "{corrupt json");
    console.warn = () => {};
    try {
      auth.ensureTls({ meshnetIp: "", meshnetHost: "", lanIp: LAN_B });
    } finally {
      console.warn = origWarn;
    }
    assert.ok(caBytes().equals(caB), "two non-CGNAT IPs CA kept after corrupt meta + LAN change");
    assert.equal(caSha256(), fpB);
    assert.equal(opensslVerify().status, 0);

    // Subcase C: non-RFC-1918 IP (TEST-NET-3), corrupt meta -> classified as Meshnet IP, kept
    rmSync(join(home, "tls"), { recursive: true, force: true });
    auth.ensureTls({ meshnetIp: PUBLIC_TEST_NET, meshnetHost: "", lanIp: "" });
    const caC = caBytes();
    writeFileSync(tls("meta.json"), "{corrupt json");
    console.warn = () => {};
    try {
      auth.ensureTls({ meshnetIp: "", meshnetHost: "", lanIp: LAN_B });
    } finally {
      console.warn = origWarn;
    }
    assert.ok(caBytes().equals(caC), "TEST-NET-3 CA kept after corrupt meta");
    assert.equal(meta().ca.ip, PUBLIC_TEST_NET);
    assert.equal(opensslVerify().status, 0);
  });
});

describe("idea-3775 round 3: partial backup overlay, keep good live CA, staged leaf, plain logs, leftover cleanup", () => {
  const SWAP_FILES = ["ca.key", "ca.crt", "server.key", "server.crt", "ca.srl", "ca.cnf", "leaf.cnf", "meta.json"];

  function leftoverNames(d = join(home, "tls")) {
    return readdirSync(d).filter((n) => n.startsWith(".renew-") || n.startsWith(".backup-") || n.endsWith(".restore-tmp"));
  }

  for (const moves of [1, 2, 3, 4]) {
    test(`M1: kill after ${moves} backup move(s) preserves original CA across two ensureTls calls`, () => {
      auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A });
      const fp0 = caSha256();
      const d = join(home, "tls");
      const bk = mkdtempSync(join(d, ".backup-"));
      const st = mkdtempSync(join(d, ".renew-"));
      writeFileSync(join(st, "partial"), "x");
      for (const name of SWAP_FILES.slice(0, moves)) {
        renameSync(join(d, name), join(bk, name));
      }

      const warns = [];
      const origWarn = console.warn;
      console.warn = (...a) => warns.push(a.join(" "));
      try {
        auth.ensureTls({ meshnetIp: MESH_IP_B, meshnetHost: MESH_HOST_B, lanIp: LAN_B });
        auth.ensureTls({ meshnetIp: MESH_IP_B, meshnetHost: MESH_HOST_B, lanIp: LAN_B });
      } finally {
        console.warn = origWarn;
      }
      assert.equal(caSha256(), fp0, `original CA lost after ${moves} backup move(s)`);
      assert.ok(warns.some((w) => /restored/i.test(w)), "logged restoration warning");
      assert.deepEqual(leftoverNames(d), [], "leftovers cleaned after two ensureTls calls");
      assert.equal(opensslVerify().status, 0);
    });
  }

  for (const steps of [1, 2, 3, 4, 5, 6, 7, 8]) {
    test(`M1/M2: kill after ${steps} install step(s) keeps either old CA A or new CA B across two ensureTls calls`, () => {
      auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A });
      const fpA = caSha256();
      const d = join(home, "tls");

      // Generate a distinct complete CA B in a temporary stage dir.
      const savedHome = process.env.VIBESQUAD_HOME;
      const otherHome = mkdtempSync(join(tmpdir(), "vs-mesh-ca-b-"));
      let fpB;
      const st = mkdtempSync(join(d, ".renew-"));
      try {
        writeFileSync(join(otherHome, "teams.json"), JSON.stringify({ teams: [] }));
        process.env.VIBESQUAD_HOME = otherHome;
        auth.ensureTls({ meshnetIp: MESH_IP_B, meshnetHost: MESH_HOST_B, lanIp: LAN_B });
        fpB = createHash("sha256")
          .update(new X509Certificate(readFileSync(join(otherHome, "tls", "ca.crt"))).raw)
          .digest("hex");
        for (const name of SWAP_FILES) {
          const src = join(otherHome, "tls", name);
          if (existsSync(src)) renameSync(src, join(st, name));
        }
      } finally {
        process.env.VIBESQUAD_HOME = savedHome;
        rmSync(otherHome, { recursive: true, force: true });
      }
      assert.notEqual(fpB, fpA);

      // Simulate full backup phase completed, then `steps` install moves completed.
      const bk = mkdtempSync(join(d, ".backup-"));
      for (const name of SWAP_FILES) {
        if (existsSync(join(d, name))) renameSync(join(d, name), join(bk, name));
      }
      const installList = SWAP_FILES.filter((n) => existsSync(join(st, n)));
      for (const name of installList.slice(0, steps)) {
        renameSync(join(st, name), join(d, name));
      }

      const origWarn = console.warn;
      console.warn = () => {};
      try {
        auth.ensureTls({ meshnetIp: MESH_IP_B, meshnetHost: MESH_HOST_B, lanIp: LAN_B });
        auth.ensureTls({ meshnetIp: MESH_IP_B, meshnetHost: MESH_HOST_B, lanIp: LAN_B });
      } finally {
        console.warn = origWarn;
      }
      const got = caSha256();
      if (steps < 2) {
        assert.equal(got, fpA, `before new CA pair is installed (step ${steps}), old CA A must survive`);
      } else {
        assert.equal(got, fpB, `once new CA pair is installed (step ${steps}), new CA B must stay`);
      }
      assert.deepEqual(leftoverNames(d), [], "leftovers cleaned after two ensureTls calls");
      assert.equal(opensslVerify().status, 0);
    });
  }

  test("M2: live CA B + complete old backup A + server.crt deleted keeps CA B and rebuilds leaf", () => {
    // First create CA A and snapshot it as a complete backup folder.
    auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A });
    const fpA = caSha256();
    const d = join(home, "tls");
    const bk = mkdtempSync(join(d, ".backup-"));
    for (const name of SWAP_FILES) {
      if (existsSync(join(d, name))) renameSync(join(d, name), join(bk, name));
    }

    // Install newer CA B directly in live dir (without triggering backup cleanup via a separate home).
    const savedHome = process.env.VIBESQUAD_HOME;
    const otherHome = mkdtempSync(join(tmpdir(), "vs-mesh-ca-b2-"));
    let fpB;
    try {
      writeFileSync(join(otherHome, "teams.json"), JSON.stringify({ teams: [] }));
      process.env.VIBESQUAD_HOME = otherHome;
      auth.ensureTls({ meshnetIp: MESH_IP_B, meshnetHost: MESH_HOST_B, lanIp: LAN_B });
      fpB = createHash("sha256")
        .update(new X509Certificate(readFileSync(join(otherHome, "tls", "ca.crt"))).raw)
        .digest("hex");
      for (const name of SWAP_FILES) {
        const src = join(otherHome, "tls", name);
        if (existsSync(src)) renameSync(src, join(d, name));
      }
    } finally {
      process.env.VIBESQUAD_HOME = savedHome;
      rmSync(otherHome, { recursive: true, force: true });
    }
    assert.notEqual(fpB, fpA);

    // Delete only server.crt while CA B is valid and complete backup A sits alongside it.
    rmSync(join(d, "server.crt"));
    const warns = [];
    const origWarn = console.warn;
    console.warn = (...a) => warns.push(a.join(" "));
    try {
      auth.ensureTls({ meshnetIp: MESH_IP_B, meshnetHost: MESH_HOST_B, lanIp: LAN_B });
      auth.ensureTls({ meshnetIp: MESH_IP_B, meshnetHost: MESH_HOST_B, lanIp: LAN_B });
    } finally {
      console.warn = origWarn;
    }
    assert.equal(caSha256(), fpB, "must keep live CA B instead of restoring old backup A");
    assert.ok(!warns.some((w) => /restored/i.test(w)), "must not report restoring backup A over good CA B");
    assert.deepEqual(leftoverNames(d), [], "leftovers cleaned after two ensureTls calls");
    assert.equal(opensslVerify().status, 0);
  });

  test("M1: failed renew during backup move + failed rollback keeps partial backup and next ensureTls restores", () => {
    auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A });
    const fp0 = caSha256();
    const d = join(home, "tls");

    let backupMoves = 0;
    let err;
    try {
      auth.renewTls(
        { meshnetIp: MESH_IP_B, meshnetHost: MESH_HOST, lanIp: LAN_A },
        {
          renameFn: (from, to) => {
            if (to.includes(".backup-")) {
              backupMoves++;
              if (backupMoves === 2) throw new Error("simulated backup move failure");
            }
            if (from.endsWith(".restore-tmp")) throw new Error("simulated rollback failure");
            return renameSync(from, to);
          },
        },
      );
    } catch (e) {
      err = e;
    }
    assert.ok(err, "expected renewTls to throw");
    assert.match(err.message, /\.backup-/);
    assert.equal(readdirSync(d).filter((n) => n.startsWith(".backup-")).length, 1, "partial backup kept");

    const origWarn = console.warn;
    console.warn = () => {};
    try {
      auth.ensureTls({ meshnetIp: MESH_IP_B, meshnetHost: MESH_HOST_B, lanIp: LAN_B });
      auth.ensureTls({ meshnetIp: MESH_IP_B, meshnetHost: MESH_HOST_B, lanIp: LAN_B });
    } finally {
      console.warn = origWarn;
    }
    assert.equal(caSha256(), fp0, "next ensureTls restores original CA from partial backup");
    assert.deepEqual(leftoverNames(d), [], "leftovers cleaned after recovery");
    assert.equal(opensslVerify().status, 0);
  });

  test("M2: staged leaf rebuild failure leaves existing CA and leaf intact", () => {
    auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A });
    const ca0 = caBytes();
    const key0 = readFileSync(tls("ca.key"));
    const leaf0 = readFileSync(tls("server.crt"));
    const leafKey0 = readFileSync(tls("server.key"));
    const d = join(home, "tls");

    // Force a leaf rebuild by deleting meta.leaf from meta.json while keeping server.crt/server.key.
    const m = meta();
    writeFileSync(tls("meta.json"), JSON.stringify({ ca: m.ca, leaf: null }));
    assert.throws(
      () =>
        auth.ensureTls(
          { meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A },
          {
            opensslFn: (args, cwd) => {
              if (args[0] === "x509" && args.includes("-req")) throw new Error("simulated leaf sign failure");
              return auth.openssl(args, cwd);
            },
          },
        ),
      /simulated leaf sign failure/,
    );
    assert.ok(caBytes().equals(ca0), "ca.crt untouched");
    assert.ok(readFileSync(tls("ca.key")).equals(key0), "ca.key untouched");
    assert.ok(readFileSync(tls("server.crt")).equals(leaf0), "old server.crt untouched");
    assert.ok(readFileSync(tls("server.key")).equals(leafKey0), "old server.key untouched");
    assert.deepEqual(leftoverNames(d), [], "staging dir cleaned up on leaf rebuild failure");
    assert.equal(opensslVerify().status, 0);
  });

  test("L1/L2: every replacement of an existing CA logs exactly one plain line; first-ever and kept log none", () => {
    function captureWarns(fn) {
      const warns = [];
      const origWarn = console.warn;
      console.warn = (...a) => warns.push(a.join(" "));
      try {
        fn();
      } finally {
        console.warn = origWarn;
      }
      return warns.filter((w) => /certificate replaced/i.test(w));
    }

    function assertOnePlainLine(lines, label, extraRe) {
      assert.equal(lines.length, 1, `${label}: expected 1 line, got ${JSON.stringify(lines)}`);
      const line = lines[0];
      assert.doesNotMatch(line, /TLS CA/i, `${label}: no TLS CA jargon`);
      assert.match(line, /^\[vibesquad\] Phone security certificate replaced because .+\. Phones paired before must pair again \(vs pair\)\.$/);
      assert.doesNotMatch(line, /\([^)]*\(/, `${label}: no nested parentheses`);
      if (extraRe) assert.match(line, extraRe, `${label}: unexpected wording: ${line}`);
    }

    // First-ever CA -> 0 lines; kept -> 0 lines
    assert.equal(captureWarns(() => auth.ensureTls({ meshnetIp: "", meshnetHost: "", lanIp: LAN_A })).length, 0);
    assert.equal(captureWarns(() => auth.ensureTls({ meshnetIp: "", meshnetHost: "", lanIp: LAN_A })).length, 0);

    // Home-network address changed -> exact L1 wording
    const lanLines = captureWarns(() => auth.ensureTls({ meshnetIp: "", meshnetHost: "", lanIp: LAN_B }));
    assertOnePlainLine(
      lanLines,
      "LAN IP change",
      new RegExp(`because this PC's home-network address changed \\(${esc(LAN_A)} -> ${esc(LAN_B)}\\)\\.`),
    );

    // First-time Meshnet -> 1 line
    const meshLines = captureWarns(() => auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: "", lanIp: LAN_B }));
    assertOnePlainLine(meshLines, "first-time Meshnet", /Meshnet address.*first time/i);

    // Old version -> 1 line
    writeFileSync(tls("meta.json"), JSON.stringify({ ...meta(), ca: { ...meta().ca, v: 3 } }));
    const verLines = captureWarns(() => auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: "", lanIp: LAN_B }));
    assertOnePlainLine(verLines, "old version", /older format \(v3 -> v4\)/i);

    // Wide limits -> 1 line
    const d = join(home, "tls");
    writeFileSync(
      join(d, "ca.cnf"),
      [
        "[req]",
        "distinguished_name = dn",
        "prompt = no",
        "[dn]",
        "CN = VibeSquad Local CA",
        "[v3_ca]",
        "basicConstraints = critical, CA:TRUE, pathlen:0",
        "keyUsage = critical, keyCertSign, cRLSign",
        "subjectKeyIdentifier = hash",
        "nameConstraints = critical, permitted;DNS:localhost, permitted;IP:127.0.0.1/255.255.255.255, permitted;IP:10.0.0.0/255.0.0.0",
        "",
      ].join("\n"),
    );
    auth.openssl(["genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-256", "-out", join(d, "ca.key")]);
    auth.openssl(["req", "-x509", "-new", "-key", join(d, "ca.key"), "-sha256", "-days", "365", "-config", join(d, "ca.cnf"), "-extensions", "v3_ca", "-out", join(d, "ca.crt")]);
    const wideLines = captureWarns(() => auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: "", lanIp: LAN_B }));
    assertOnePlainLine(wideLines, "wide limits", /address limits were too wide/i);

    // Missing ca.key beside valid ca.crt + valid leaf -> kept, 0 replacement lines
    const fpBeforeKeyLoss = caSha256();
    rmSync(tls("ca.key"));
    const missKeyLines = captureWarns(() => auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: "", lanIp: LAN_B }));
    assert.equal(missKeyLines.length, 0, "missing ca.key beside valid ca.crt+leaf must not replace CA");
    assert.equal(caSha256(), fpBeforeKeyLoss);

    // Missing ca.crt beside existing (now also removed) ca.key -> 1 line
    rmSync(tls("ca.crt"));
    const missBothLines = captureWarns(() => auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: "", lanIp: LAN_B }));
    assertOnePlainLine(missBothLines, "missing ca.crt+ca.key", /certificate and key were missing/i);

    // Missing ca.crt beside existing ca.key -> 1 line
    rmSync(tls("ca.crt"));
    const missCrtLines = captureWarns(() => auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: "", lanIp: LAN_B }));
    assertOnePlainLine(missCrtLines, "missing ca.crt", /certificate file was missing/i);

    // Mismatched ca.crt + ca.key beside valid leaf -> kept, 0 replacement lines
    const fpBeforeMismatch = caSha256();
    auth.openssl(["genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-256", "-out", join(d, "ca.key")]);
    const mismatchLines = captureWarns(() => auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: "", lanIp: LAN_B }));
    assert.equal(mismatchLines.length, 0, "mismatched ca.key beside valid ca.crt+leaf must not replace CA");
    assert.equal(caSha256(), fpBeforeMismatch);

    // Unparseable ca.crt -> 1 line
    writeFileSync(tls("ca.crt"), "not a cert");
    const parseLines = captureWarns(() => auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: "", lanIp: LAN_B }));
    assertOnePlainLine(parseLines, "unparseable CA", /could not be read or parsed/i);
  });

  test("L3: stale *.restore-tmp files are removed once the live set is good", () => {
    auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A });
    const d = join(home, "tls");
    const tmp1 = join(d, "ca.key.restore-tmp");
    const tmp2 = join(d, "server.crt.restore-tmp");
    writeFileSync(tmp1, "stale-1");
    writeFileSync(tmp2, "stale-2");
    assert.equal(existsSync(tmp1), true);
    assert.equal(existsSync(tmp2), true);

    // With live set incomplete (server.crt missing), *.restore-tmp is kept until live set is good.
    rmSync(join(d, "server.crt"));
    auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A });
    assert.equal(existsSync(tmp1), true, "kept while live set was incomplete before call 1");

    // Next call sees complete live set and removes stale *.restore-tmp files.
    auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A });
    assert.equal(existsSync(tmp1), false, "ca.key.restore-tmp removed");
    assert.equal(existsSync(tmp2), false, "server.crt.restore-tmp removed");
    assert.deepEqual(leftoverNames(d), []);
  });
});

describe("idea-3775 round 4: unreadable backups, crash-safe replace log, missing CA pair log, signer-ranked backup, leaf signer verify, unreadable meta", () => {
  const SWAP_FILES = ["ca.key", "ca.crt", "server.key", "server.crt", "ca.srl", "ca.cnf", "leaf.cnf", "meta.json"];
  const skipChmod = process.platform === "win32" || process.getuid?.() === 0;

  function saveBackup(d, name, files = SWAP_FILES) {
    const bk = join(d, name);
    mkdirSync(bk, { mode: 0o700 });
    for (const f of files) {
      if (existsSync(join(d, f))) writeFileSync(join(bk, f), readFileSync(join(d, f)), { mode: f.endsWith(".key") ? 0o600 : 0o644 });
    }
    return bk;
  }

  test("M1: unreadable backup dir (mode 000) throws plain error, changes nothing, and is never deleted", { skip: skipChmod }, () => {
    auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A });
    const fp0 = caSha256();
    const d = join(home, "tls");
    const bk = saveBackup(d, ".backup-locked");

    // Case A: live CA missing + backup mode 000 -> throws plain unreadable error, no new CA, backup kept
    rmSync(join(d, "ca.crt"));
    rmSync(join(d, "ca.key"));
    chmodSync(bk, 0o000);
    try {
      assert.throws(
        () => auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A }),
        /Could not read your existing phone security certificate or key \(EACCES\)\. Existing files were kept/,
      );
      assert.equal(existsSync(join(d, "ca.crt")), false, "must not build a new CA when backup is unreadable");
      assert.equal(existsSync(join(d, "ca.key")), false, "must not build a new key when backup is unreadable");
      assert.equal(existsSync(bk), true, "unreadable backup dir must remain");
    } finally {
      chmodSync(bk, 0o700);
    }
    assert.equal(existsSync(join(bk, "ca.crt")), true, "backup contents still intact");

    // Once readable again, ensureTls recovers original CA from backup.
    const origWarn = console.warn;
    console.warn = () => {};
    try {
      auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A });
    } finally {
      console.warn = origWarn;
    }
    assert.equal(caSha256(), fp0, "original CA recovered once backup is readable again");

    // Case B: live CA present + backup mode 000 -> throws plain unreadable error, never deletes backup
    const bk2 = saveBackup(d, ".backup-locked-live");
    chmodSync(bk2, 0o000);
    try {
      assert.throws(
        () => auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A }),
        /Could not read your existing phone security certificate or key \(EACCES\)\. Existing files were kept/,
      );
      assert.equal(existsSync(bk2), true, "unreadable backup dir must not be deleted even when live CA is ok");
    } finally {
      chmodSync(bk2, 0o700);
    }

    // Case C: ca.crt missing + ca.key mode 000 -> throws plain unreadable error instead of rotating
    rmSync(join(d, "ca.crt"));
    chmodSync(join(d, "ca.key"), 0o000);
    try {
      assert.throws(
        () => auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A }),
        /Could not read your existing phone security certificate or key \(EACCES\)\. Existing files were kept/,
      );
      assert.equal(existsSync(join(d, "ca.crt")), false, "must not generate a replacement CA");
    } finally {
      chmodSync(join(d, "ca.key"), 0o600);
    }
  });

  test("L1: kill after ca.crt install (before log line) still logs replacement exactly once on recovery", () => {
    const AUTH_URL = new URL("../server/auth.mjs", import.meta.url).href;
    for (const killOn of ["ca.crt", "meta.json"]) {
      const h = mkdtempSync(join(tmpdir(), "vs-mesh-l1-kill-"));
      try {
        writeFileSync(join(h, "teams.json"), JSON.stringify({ teams: [] }));
        const prevHome = process.env.VIBESQUAD_HOME;
        process.env.VIBESQUAD_HOME = h;
        let fpOld;
        try {
          auth.ensureTls({ meshnetIp: "", meshnetHost: "", lanIp: LAN_A });
          fpOld = createHash("sha256").update(new X509Certificate(readFileSync(join(h, "tls", "ca.crt"))).raw).digest("hex");
        } finally {
          process.env.VIBESQUAD_HOME = prevHome;
        }

        // Child 1: rotate LAN_A -> LAN_B and SIGKILL right after installing `killOn`.
        const killCode = [
          `import { renameSync } from "node:fs";`,
          `import { basename } from "node:path";`,
          `const auth = await import(${JSON.stringify(AUTH_URL)});`,
          `auth.setNetInterfacesForTest({ lo: [{ address: "127.0.0.1", family: "IPv4", internal: true, netmask: "255.0.0.0", mac: "00:00:00:00:00:00" }] });`,
          `auth.ensureTls({ meshnetIp: "", meshnetHost: "", lanIp: ${JSON.stringify(LAN_B)} }, {`,
          `  renameFn: (from, to) => {`,
          `    renameSync(from, to);`,
          `    if (from.includes(".renew-") && basename(to) === ${JSON.stringify(killOn)}) process.kill(process.pid, "SIGKILL");`,
          `  },`,
          `});`,
        ].join("\n");
        const r1 = spawnSync(process.execPath, ["--input-type=module", "-e", killCode], {
          env: { ...process.env, VIBESQUAD_HOME: h },
          encoding: "utf8",
          windowsHide: true,
        });
        assert.equal(r1.signal, "SIGKILL", `killOn=${killOn}: expected SIGKILL, got ${r1.status} ${r1.stderr}`);
        assert.equal((r1.stderr.match(/certificate replaced/gi) || []).length, 0, `killOn=${killOn}: killed before log`);

        // Child 2 & 3: recover and settle.
        const runEnsure = () =>
          spawnSync(
            process.execPath,
            [
              "--input-type=module",
              "-e",
              `const auth = await import(${JSON.stringify(AUTH_URL)}); auth.setNetInterfacesForTest({ lo: [{ address: "127.0.0.1", family: "IPv4", internal: true, netmask: "255.0.0.0", mac: "00:00:00:00:00:00" }] }); auth.ensureTls({ meshnetIp: "", meshnetHost: "", lanIp: ${JSON.stringify(LAN_B)} });`,
            ],
            { env: { ...process.env, VIBESQUAD_HOME: h }, encoding: "utf8", windowsHide: true },
          );
        const r2 = runEnsure();
        const r3 = runEnsure();
        assert.equal(r2.status, 0, `killOn=${killOn} r2: ${r2.stderr}`);
        assert.equal(r3.status, 0, `killOn=${killOn} r3: ${r3.stderr}`);
        const fpNew = createHash("sha256").update(new X509Certificate(readFileSync(join(h, "tls", "ca.crt"))).raw).digest("hex");
        assert.notEqual(fpNew, fpOld, `killOn=${killOn}: replacement CA kept`);
        const allLogs = `${r1.stderr}\n${r2.stderr}\n${r3.stderr}`;
        const matches = allLogs.match(/\[vibesquad\] Phone security certificate replaced because this PC's home-network address changed/g) || [];
        assert.equal(matches.length, 1, `killOn=${killOn}: expected exactly 1 replace log, got ${matches.length}:\n${allLogs}`);
        const savedMeta = JSON.parse(readFileSync(join(h, "tls", "meta.json"), "utf8"));
        assert.equal(savedMeta.pendingReplaceLog, undefined, `killOn=${killOn}: pendingReplaceLog cleared`);
        assert.equal(savedMeta.pendingReplaceCaSha256, undefined, `killOn=${killOn}: pendingReplaceCaSha256 cleared`);
      } finally {
        rmSync(h, { recursive: true, force: true });
      }
    }
  });

  test("L2: missing ca.crt and ca.key logs replacement when meta.json or server.crt exists, not on first install", () => {
    const capture = (fn) => {
      const lines = [];
      const orig = console.warn;
      console.warn = (...a) => lines.push(a.join(" "));
      try {
        fn();
      } finally {
        console.warn = orig;
      }
      return lines.filter((l) => /certificate replaced/i.test(l));
    };

    // Real first install logs nothing
    assert.equal(capture(() => auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A })).length, 0);

    // Both ca.crt and ca.key missing while meta.json and server.crt exist
    rmSync(tls("ca.crt"));
    rmSync(tls("ca.key"));
    let lines = capture(() => auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A }));
    assert.equal(lines.length, 1, JSON.stringify(lines));
    assert.equal(
      lines[0],
      "[vibesquad] Phone security certificate replaced because its certificate and key were missing. Phones paired before must pair again (vs pair).",
    );

    // Both ca.crt and ca.key missing while only meta.json exists
    rmSync(tls("ca.crt"));
    rmSync(tls("ca.key"));
    rmSync(tls("server.crt"));
    lines = capture(() => auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A }));
    assert.equal(lines.length, 1, JSON.stringify(lines));
    assert.match(lines[0], /certificate and key were missing/);

    // Both ca.crt and ca.key missing while only server.crt exists
    rmSync(tls("ca.crt"));
    rmSync(tls("ca.key"));
    rmSync(tls("meta.json"));
    lines = capture(() => auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A }));
    assert.equal(lines.length, 1, JSON.stringify(lines));
    assert.match(lines[0], /certificate and key were missing/);
  });

  test("L3: recovery prefers backup whose CA signed live server.crt over newer folder mtime", () => {
    auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A });
    const fpA = caSha256();
    const d = join(home, "tls");
    const filesA = Object.fromEntries(SWAP_FILES.filter((n) => existsSync(join(d, n))).map((n) => [n, readFileSync(join(d, n))]));

    auth.renewTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A });
    const fpB = caSha256();
    assert.notEqual(fpB, fpA);
    const filesB = Object.fromEntries(SWAP_FILES.filter((n) => existsSync(join(d, n))).map((n) => [n, readFileSync(join(d, n))]));

    // Make backup A appear NEWER than backup B, while live server.crt is signed by CA B.
    const bkA = join(d, ".backup-older-ca-newer-mtime");
    const bkB = join(d, ".backup-signer-ca-older-mtime");
    mkdirSync(bkA, { mode: 0o700 });
    mkdirSync(bkB, { mode: 0o700 });
    for (const [n, b] of Object.entries(filesA)) writeFileSync(join(bkA, n), b, { mode: n.endsWith(".key") ? 0o600 : 0o644 });
    for (const [n, b] of Object.entries(filesB)) if (n === "ca.key" || n === "ca.crt") writeFileSync(join(bkB, n), b, { mode: n.endsWith(".key") ? 0o600 : 0o644 });
    const older = new Date(Date.now() - 86_400_000);
    utimesSync(bkB, older, older);

    rmSync(join(d, "ca.key"));
    rmSync(join(d, "ca.crt"));
    const origWarn = console.warn;
    console.warn = () => {};
    try {
      auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A });
    } finally {
      console.warn = origWarn;
    }
    assert.equal(caSha256(), fpB, "must prefer backup B whose CA signed live server.crt even when mtime is older");
    assert.equal(opensslVerify().status, 0);

    // Fallback: when live server.crt is also missing, newest folder mtime wins.
    rmSync(join(d, "ca.key"));
    rmSync(join(d, "ca.crt"));
    rmSync(join(d, "server.crt"));
    const bkA2 = join(d, ".backup-a-newest");
    const bkB2 = join(d, ".backup-b-older");
    mkdirSync(bkA2, { mode: 0o700 });
    mkdirSync(bkB2, { mode: 0o700 });
    for (const [n, b] of Object.entries(filesA)) writeFileSync(join(bkA2, n), b, { mode: n.endsWith(".key") ? 0o600 : 0o644 });
    for (const [n, b] of Object.entries(filesB)) writeFileSync(join(bkB2, n), b, { mode: n.endsWith(".key") ? 0o600 : 0o644 });
    utimesSync(bkB2, older, older);
    console.warn = () => {};
    try {
      auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A });
    } finally {
      console.warn = origWarn;
    }
    assert.equal(caSha256(), fpA, "without live server.crt, falls back to newest folder mtime");
    assert.equal(opensslVerify().status, 0);
  });

  test("L2: meta.json rewrite after logCaReplaced and flushPendingReplaceLog uses temp file + rename and cleans leftovers", () => {
    auth.ensureTls({ meshnetIp: "", meshnetHost: "", lanIp: LAN_A });
    const renames = [];
    const origWarn = console.warn;
    console.warn = () => {};
    try {
      // Post-logCaReplaced rewrite during LAN rotation uses meta.json.restore-tmp -> meta.json
      auth.ensureTls(
        { meshnetIp: "", meshnetHost: "", lanIp: LAN_B },
        {
          renameFn: (from, to) => {
            renames.push({ from, to });
            return renameSync(from, to);
          },
        },
      );
    } finally {
      console.warn = origWarn;
    }
    const metaRewrite = renames.find((r) => r.from.endsWith("meta.json.restore-tmp") && r.to.endsWith("meta.json"));
    assert.ok(metaRewrite, `expected atomic meta.json rename after logCaReplaced, got ${JSON.stringify(renames.slice(-4))}`);
    assert.equal(existsSync(tls("meta.json.restore-tmp")), false, "no temp file left after rename");
    assert.equal(meta().pendingReplaceLog, undefined);

    // Fail during flushPendingReplaceLog rename: temp file cleaned up, meta.json stays intact valid JSON.
    const metaWithPending = {
      ...meta(),
      pendingReplaceLog: "simulated interrupted replace",
      pendingReplaceCaSha256: caSha256(),
    };
    writeFileSync(tls("meta.json"), JSON.stringify(metaWithPending));
    const flushRenames = [];
    assert.throws(
      () =>
        auth.ensureTls(
          { meshnetIp: "", meshnetHost: "", lanIp: LAN_B },
          {
            renameFn: (from, to) => {
              flushRenames.push({ from, to });
              if (from.endsWith("meta.json.restore-tmp")) throw new Error("simulated meta rename failure");
              return renameSync(from, to);
            },
          },
        ),
      /simulated meta rename failure/,
    );
    assert.ok(
      flushRenames.some((r) => r.from.endsWith("meta.json.restore-tmp") && r.to.endsWith("meta.json")),
      "expected flushPendingReplaceLog to rename meta.json.restore-tmp -> meta.json",
    );
    assert.equal(existsSync(tls("meta.json.restore-tmp")), false, "failed flush cleans up temp file");
    assert.equal(meta().pendingReplaceLog, "simulated interrupted replace", "existing meta.json kept intact on rename failure");

    // Leftover meta.json.restore-tmp is cleaned up on the next start and pending log flushes atomically.
    writeFileSync(tls("meta.json.restore-tmp"), '{"partial":');
    const warns = [];
    console.warn = (...a) => warns.push(a.join(" "));
    try {
      auth.ensureTls({ meshnetIp: "", meshnetHost: "", lanIp: LAN_B });
    } finally {
      console.warn = origWarn;
    }
    assert.equal(existsSync(tls("meta.json.restore-tmp")), false, "leftover meta.json.restore-tmp removed at next start");
    assert.equal(meta().pendingReplaceLog, undefined, "pending replace log cleared on recovery");
    assert.equal(warns.filter((w) => /simulated interrupted replace/.test(w)).length, 1);
  });

  test("L1: unreadable ca.crt makes /ca.crt return 503 without path and getAuthStatus return null caFingerprint", { skip: skipChmod }, () => {
    auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A });
    const warns = [];
    const origWarn = console.warn;
    chmodSync(tls("ca.crt"), 0o000);
    try {
      console.warn = (...a) => warns.push(a.join(" "));
      const res = fakeRes();
      auth.handleCaCrt({ method: "GET" }, res);
      assert.equal(res.statusCode, 503);
      assert.equal(res.json().error, "Phone security certificate is temporarily unreadable on this PC.");
      assert.equal(res.body.includes(home), false, "response must not include filesystem path");
      assert.equal(res.body.includes("ca.crt"), false, "response must not include filename");
      assert.equal(warns.length, 1, "server log records the plain error");
      assert.match(warns[0], /Could not read your existing phone security certificate or key \(EACCES\)/);

      warns.length = 0;
      const headRes = fakeRes();
      auth.handleCaCrt({ method: "HEAD" }, headRes);
      assert.equal(headRes.statusCode, 503);
      assert.equal(headRes.body.includes(home), false);

      warns.length = 0;
      const status = auth.getAuthStatus();
      assert.equal(status.ok, true);
      assert.deepEqual(status.caFingerprint, { full: null, short: null });
      assert.equal(warns.length, 1, "server log records the plain error for getAuthStatus");
      assert.match(warns[0], /Could not read your existing phone security certificate or key \(EACCES\)/);
    } finally {
      console.warn = origWarn;
      chmodSync(tls("ca.crt"), 0o644);
    }
  });

  test("M1: damaged or empty server.crt (and zeroed CA+leaf) still restores backup on first start", () => {
    const hashRaw = (p) => createHash("sha256").update(new X509Certificate(readFileSync(p)).raw).digest("hex");
    for (const variant of ["garbage-leaf", "empty-leaf", "zeroed-ca-and-leaf"]) {
      const subHome = mkdtempSync(join(home, `m1-${variant}-`));
      const savedHome = process.env.VIBESQUAD_HOME;
      process.env.VIBESQUAD_HOME = subHome;
      const t = (...p) => join(subHome, "tls", ...p);
      try {
        auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A });
        const fpA = hashRaw(t("ca.crt"));
        const bk = t(".backup-m1");
        mkdirSync(bk, { mode: 0o700 });
        for (const n of SWAP_FILES) {
          if (existsSync(t(n))) copyFileSync(t(n), join(bk, n));
        }

        if (variant === "zeroed-ca-and-leaf") {
          writeFileSync(t("ca.crt"), "");
          writeFileSync(t("ca.key"), "");
          writeFileSync(t("server.crt"), "");
        } else {
          rmSync(t("ca.key"));
          rmSync(t("ca.crt"));
          writeFileSync(t("server.crt"), variant === "garbage-leaf" ? "garbage" : "");
        }

        const origWarn = console.warn;
        console.warn = () => {};
        try {
          auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A });
        } finally {
          console.warn = origWarn;
        }
        assert.equal(hashRaw(t("ca.crt")), fpA, `${variant}: original CA restored on first start`);
        assert.equal(existsSync(bk), false, `${variant}: backup cleaned after restore`);

        // Second start is clean and keeps the restored CA.
        auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A });
        assert.equal(hashRaw(t("ca.crt")), fpA, `${variant}: second start keeps original CA`);
        const verify = spawnSync("openssl", ["verify", "-CAfile", t("ca.crt"), t("server.crt")], {
          encoding: "utf8",
          windowsHide: true,
        });
        assert.equal(verify.status, 0, `${variant}: verify failed: ${verify.stderr || verify.stdout}`);
      } finally {
        process.env.VIBESQUAD_HOME = savedHome;
        rmSync(subHome, { recursive: true, force: true });
      }
    }
  });

  test("L4: leaf signed by another CA rebuilds only the server certificate, never the CA", () => {
    auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A });
    const leafAKey = readFileSync(tls("server.key"));
    const leafACrt = readFileSync(tls("server.crt"));

    auth.renewTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A });
    const caB = caBytes();
    const fpB = caSha256();
    const metaB = meta();

    // Plant foreign-issuer leaf A alongside CA B with matching meta.leaf.
    writeFileSync(tls("server.key"), leafAKey, { mode: 0o600 });
    writeFileSync(tls("server.crt"), leafACrt);
    writeFileSync(tls("meta.json"), JSON.stringify(metaB));
    assert.notEqual(opensslVerify().status, 0, "sanity: foreign leaf does not verify against CA B");

    const warns = [];
    const origWarn = console.warn;
    console.warn = (...a) => warns.push(a.join(" "));
    try {
      auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A });
    } finally {
      console.warn = origWarn;
    }
    assert.ok(caBytes().equals(caB), "CA B bytes must be untouched");
    assert.equal(caSha256(), fpB, "CA B fingerprint must be untouched");
    assert.equal(warns.filter((w) => /certificate replaced/i.test(w)).length, 0, "no CA replacement logged");
    assert.equal(opensslVerify().status, 0, "rebuilt leaf verifies against live CA B");

    // Also verify when meshnetChanged is true: foreign leaf is still rebuilt without touching the CA.
    writeFileSync(tls("server.key"), leafAKey, { mode: 0o600 });
    writeFileSync(tls("server.crt"), leafACrt);
    console.warn = () => {};
    try {
      auth.ensureTls({ meshnetIp: MESH_IP_B, meshnetHost: MESH_HOST, lanIp: LAN_A });
    } finally {
      console.warn = origWarn;
    }
    assert.ok(caBytes().equals(caB), "CA B bytes untouched even when meshnetChanged");
    assert.equal(opensslVerify().status, 0, "rebuilt leaf verifies against live CA B even when meshnetChanged");
  });

  test("L5: unreadable meta.json throws plain unreadable error with no JSON parse warning", { skip: skipChmod }, () => {
    auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A });
    const ca0 = caBytes();
    const key0 = readFileSync(tls("ca.key"));
    const warns = [];
    const origWarn = console.warn;
    chmodSync(tls("meta.json"), 0o000);
    try {
      console.warn = (...a) => warns.push(a.join(" "));
      let err;
      try {
        auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A });
      } catch (e) {
        err = e;
      }
      assert.ok(err, "expected ensureTls to throw on unreadable meta.json");
      assert.match(err.message, /Could not read your existing phone security certificate or key \(EACCES\)\. Existing files were kept/);
      assert.doesNotMatch(err.message, /permission denied, open/i, "no raw EACCES message");
      assert.equal(warns.filter((w) => /JSON parse error/i.test(w)).length, 0, "no misleading JSON parse error warning");

      const info = auth.inspectTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A });
      assert.equal(info.metaStatus, "unreadable");
      assert.ok(info.drift.includes("meta-unreadable"), JSON.stringify(info.drift));
      assert.ok(caBytes().equals(ca0), "ca.crt preserved");
      assert.ok(readFileSync(tls("ca.key")).equals(key0), "ca.key preserved");

      // Also verify L5 when CA is missing and meta.json is mode 000: throws plain error and builds nothing.
      rmSync(tls("ca.crt"));
      rmSync(tls("ca.key"));
      let err2;
      try {
        auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A });
      } catch (e) {
        err2 = e;
      }
      assert.ok(err2, "expected ensureTls to throw on missing CA + unreadable meta.json");
      assert.match(err2.message, /Could not read your existing phone security certificate or key \(EACCES\)\. Existing files were kept/);
      assert.equal(existsSync(tls("ca.crt")), false, "must not build new CA when meta.json is unreadable");
    } finally {
      console.warn = origWarn;
      chmodSync(tls("meta.json"), 0o600);
    }
  });
});

describe("idea-3775 round 7: keep the pinned CA when ca.key is missing or damaged", () => {
  const AUTH_URL = new URL("../server/auth.mjs", import.meta.url).href;
  const SWAP_FILES = ["ca.key", "ca.crt", "server.key", "server.crt", "ca.srl", "ca.cnf", "leaf.cnf", "meta.json"];
  const NO_IFACES_PRELOAD =
    "data:text/javascript," +
    encodeURIComponent(
      'import os from "node:os"; import { syncBuiltinESMExports } from "node:module"; os.networkInterfaces = () => ({ lo: [{ address: "127.0.0.1", family: "IPv4", internal: true, netmask: "255.0.0.0", mac: "00:00:00:00:00:00" }] }); syncBuiltinESMExports();',
    );
  const DAMAGED_KEY_FORMS = ["empty", "garbage", "truncated", "missing", "mismatch"];

  function snapshotTlsDir(d = join(home, "tls")) {
    const out = {};
    for (const name of readdirSync(d).sort()) {
      if (name.endsWith(".lock")) continue;
      out[name] = readFileSync(join(d, name));
    }
    return out;
  }

  function assertSnapshotUnchanged(before, after, label) {
    assert.deepEqual(Object.keys(after), Object.keys(before), `${label}: file list changed`);
    for (const name of Object.keys(before)) {
      assert.ok(after[name].equals(before[name]), `${label}: ${name} changed`);
    }
  }

  function damageCaKey(kind) {
    const p = tls("ca.key");
    if (kind === "empty") writeFileSync(p, "", { mode: 0o600 });
    else if (kind === "garbage") writeFileSync(p, "not a private key\n", { mode: 0o600 });
    else if (kind === "truncated") truncateSync(p, Math.floor(statSync(p).size / 2));
    else if (kind === "missing") rmSync(p);
    else if (kind === "mismatch") {
      const tmp = mkdtempSync(join(home, "other-key-"));
      try {
        auth.openssl(["genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-256", "-out", join(tmp, "k.pem")]);
        writeFileSync(p, readFileSync(join(tmp, "k.pem")), { mode: 0o600 });
      } finally {
        rmSync(tmp, { recursive: true, force: true });
      }
    }
  }

  function runEnsureChild(cfg, calls = 1, targetHome = home) {
    const script = [
      `const auth = await import(${JSON.stringify(AUTH_URL)});`,
      `auth.setNetInterfacesForTest({ lo: [{ address: "127.0.0.1", family: "IPv4", internal: true, netmask: "255.0.0.0", mac: "00:00:00:00:00:00" }] });`,
      `const cfg = ${JSON.stringify(cfg)};`,
      `for (let i = 0; i < ${calls}; i++) auth.ensureTls(cfg);`,
    ].join("\n");
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      env: { ...process.env, VIBESQUAD_HOME: targetHome },
      encoding: "utf8",
      windowsHide: true,
      timeout: 30_000,
    });
    return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  }

  function runVsTls(args, extraEnv = {}) {
    const env = {
      ...process.env,
      VIBESQUAD_HOME: home,
      VS_AGENT_ID: "",
      PASEO_AGENT_ID: "",
      VS_AGENT_TOKEN: "",
      VIBESQUAD_MESHNET_IP: "",
      VIBESQUAD_MESHNET_HOST: "",
      VIBESQUAD_LAN_IP: "",
      ...extraEnv,
    };
    const r = spawnSync(process.execPath, ["--import", NO_IFACES_PRELOAD, VS, ...args], {
      env,
      encoding: "utf8",
      input: "",
      windowsHide: true,
      timeout: 30_000,
    });
    return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  }

  for (const kind of DAMAGED_KEY_FORMS) {
    test(`damaged ca.key (${kind}) with valid leaf keeps all files across two starts, warns once per start, no replacement line`, () => {
      auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A });
      damageCaKey(kind);
      const before = snapshotTlsDir();
      const cfg = { meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A };

      // Start 1: two calls in the same process -> exactly 1 warning, no replacement line
      const r1 = runEnsureChild(cfg, 2);
      assert.equal(r1.status, 0, `${kind} start 1 failed: ${r1.stderr}`);
      assertSnapshotUnchanged(before, snapshotTlsDir(), `${kind} after start 1`);
      const warns1 = r1.stderr.split("\n").filter((l) => /ca\.key/i.test(l) && /vs tls renew/i.test(l));
      assert.equal(warns1.length, 1, `${kind} start 1: expected 1 warning per process start, got ${JSON.stringify(r1.stderr)}`);
      assert.match(warns1[0], /paired phones keep working/i);
      assert.match(warns1[0], /cannot be renewed or changed/i);
      assert.match(warns1[0], /pair again/i);
      assert.equal(/certificate replaced/i.test(r1.stderr), false, `${kind} start 1: no replacement line`);

      // Start 2: fresh process -> 1 warning again, files still byte-identical
      const r2 = runEnsureChild(cfg, 1);
      assert.equal(r2.status, 0, `${kind} start 2 failed: ${r2.stderr}`);
      assertSnapshotUnchanged(before, snapshotTlsDir(), `${kind} after start 2`);
      const warns2 = r2.stderr.split("\n").filter((l) => /ca\.key/i.test(l) && /vs tls renew/i.test(l));
      assert.equal(warns2.length, 1, `${kind} start 2: expected 1 warning, got ${JSON.stringify(r2.stderr)}`);
      assert.equal(/certificate replaced/i.test(r2.stderr), false, `${kind} start 2: no replacement line`);
    });
  }

  test("damaged ca.key never replaces CA on changed Meshnet, changed LAN, first Meshnet, or no address (or wide/old CA)", () => {
    const scenarios = [
      { label: "changed Meshnet", setup: { meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A }, next: { meshnetIp: MESH_IP_B, meshnetHost: MESH_HOST_B, lanIp: LAN_A } },
      { label: "changed LAN", setup: { meshnetIp: "", meshnetHost: "", lanIp: LAN_A }, next: { meshnetIp: "", meshnetHost: "", lanIp: LAN_B } },
      { label: "first Meshnet", setup: { meshnetIp: "", meshnetHost: "", lanIp: LAN_A }, next: { meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A } },
      { label: "no address", setup: { meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A }, next: { meshnetIp: "", meshnetHost: "", lanIp: "" } },
    ];
    for (const sc of scenarios) {
      rmSync(join(home, "tls"), { recursive: true, force: true });
      auth.ensureTls(sc.setup);
      damageCaKey("garbage");
      const before = snapshotTlsDir();
      const r = runEnsureChild(sc.next, 2);
      assert.equal(r.status, 0, `${sc.label}: ${r.stderr}`);
      assertSnapshotUnchanged(before, snapshotTlsDir(), sc.label);
      assert.equal(/certificate replaced/i.test(r.stderr), false, `${sc.label}: no replacement line`);
    }

    // Old CA version + damaged key -> still kept
    rmSync(join(home, "tls"), { recursive: true, force: true });
    auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: "", lanIp: LAN_A });
    writeFileSync(tls("meta.json"), JSON.stringify({ ...meta(), ca: { ...meta().ca, v: 3 } }));
    damageCaKey("empty");
    const beforeOld = snapshotTlsDir();
    const rOld = runEnsureChild({ meshnetIp: MESH_IP, meshnetHost: "", lanIp: LAN_A }, 1);
    assert.equal(rOld.status, 0, `old version: ${rOld.stderr}`);
    assertSnapshotUnchanged(beforeOld, snapshotTlsDir(), "old version");
    assert.equal(/certificate replaced/i.test(rOld.stderr), false);

    // Wide constraints + damaged key -> still kept
    rmSync(join(home, "tls"), { recursive: true, force: true });
    auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: "", lanIp: LAN_A });
    const d = join(home, "tls");
    writeFileSync(
      join(d, "ca.cnf"),
      [
        "[req]",
        "distinguished_name = dn",
        "prompt = no",
        "[dn]",
        "CN = VibeSquad Local CA",
        "[v3_ca]",
        "basicConstraints = critical, CA:TRUE, pathlen:0",
        "keyUsage = critical, keyCertSign, cRLSign",
        "subjectKeyIdentifier = hash",
        "nameConstraints = critical, permitted;DNS:localhost, permitted;IP:127.0.0.1/255.255.255.255, permitted;IP:10.0.0.0/255.0.0.0",
        "",
      ].join("\n"),
    );
    auth.openssl(["genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-256", "-out", join(d, "ca.key")]);
    auth.openssl(["req", "-x509", "-new", "-key", join(d, "ca.key"), "-sha256", "-days", "365", "-config", join(d, "ca.cnf"), "-extensions", "v3_ca", "-out", join(d, "ca.crt")]);
    // Sign a valid leaf.cnf with the wide CA so leaf verifies under the wide CA.
    auth.openssl(["req", "-new", "-key", join(d, "server.key"), "-config", join(d, "leaf.cnf"), "-out", join(d, "leaf-tmp.csr")]);
    auth.openssl(["x509", "-req", "-in", join(d, "leaf-tmp.csr"), "-CA", join(d, "ca.crt"), "-CAkey", join(d, "ca.key"), "-set_serial", "9", "-days", "10", "-sha256", "-extfile", join(d, "leaf.cnf"), "-extensions", "v3_leaf", "-out", join(d, "server.crt")]);
    rmSync(join(d, "leaf-tmp.csr"), { force: true });
    damageCaKey("missing");
    const beforeWide = snapshotTlsDir();
    const rWide = runEnsureChild({ meshnetIp: MESH_IP, meshnetHost: "", lanIp: LAN_A }, 1);
    assert.equal(rWide.status, 0, `wide constraints: ${rWide.stderr}`);
    assertSnapshotUnchanged(beforeWide, snapshotTlsDir(), "wide constraints");
    assert.equal(/certificate replaced/i.test(rWide.stderr), false);
  });

  test("damaged ca.key plus unusable leaf (damaged, missing, mismatched key, foreign CA, expired) throws plain error and leaves every file unchanged", () => {
    const leafForms = ["damaged", "missing", "mismatch", "foreign", "expired", "expired-ca"];
    for (const leafForm of leafForms) {
      rmSync(join(home, "tls"), { recursive: true, force: true });
      auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A });
      const d = join(home, "tls");
      if (leafForm === "damaged") {
        writeFileSync(tls("server.crt"), "not a leaf cert");
      } else if (leafForm === "missing") {
        rmSync(tls("server.crt"));
      } else if (leafForm === "mismatch") {
        const tmp = mkdtempSync(join(home, "leaf-key-"));
        try {
          auth.openssl(["genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-256", "-out", join(tmp, "k.pem")]);
          writeFileSync(tls("server.key"), readFileSync(join(tmp, "k.pem")), { mode: 0o600 });
        } finally {
          rmSync(tmp, { recursive: true, force: true });
        }
      } else if (leafForm === "foreign") {
        const other = mkdtempSync(join(home, "other-ca-"));
        try {
          writeFileSync(join(other, "teams.json"), JSON.stringify({ teams: [] }));
          const prev = process.env.VIBESQUAD_HOME;
          process.env.VIBESQUAD_HOME = other;
          try {
            auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A });
          } finally {
            process.env.VIBESQUAD_HOME = prev;
          }
          copyFileSync(join(other, "tls", "server.crt"), tls("server.crt"));
          copyFileSync(join(other, "tls", "server.key"), tls("server.key"));
        } finally {
          rmSync(other, { recursive: true, force: true });
        }
      } else if (leafForm === "expired") {
        auth.openssl(["req", "-new", "-key", join(d, "server.key"), "-config", join(d, "leaf.cnf"), "-out", join(d, "exp.csr")]);
        auth.openssl([
          "x509", "-req", "-in", join(d, "exp.csr"), "-CA", join(d, "ca.crt"), "-CAkey", join(d, "ca.key"),
          "-set_serial", "99", "-not_before", "20200101000000Z", "-not_after", "20200102000000Z",
          "-sha256", "-extfile", join(d, "leaf.cnf"), "-extensions", "v3_leaf", "-out", join(d, "server.crt"),
        ]);
        rmSync(join(d, "exp.csr"), { force: true });
      } else if (leafForm === "expired-ca") {
        auth.openssl([
          "req", "-x509", "-new", "-key", join(d, "ca.key"), "-sha256",
          "-not_before", "20200101000000Z", "-not_after", "20200102000000Z",
          "-config", join(d, "ca.cnf"), "-extensions", "v3_ca", "-out", join(d, "ca.crt"),
        ]);
        auth.openssl(["req", "-new", "-key", join(d, "server.key"), "-config", join(d, "leaf.cnf"), "-out", join(d, "re.csr")]);
        auth.openssl([
          "x509", "-req", "-in", join(d, "re.csr"), "-CA", join(d, "ca.crt"), "-CAkey", join(d, "ca.key"),
          "-set_serial", "98", "-days", "30", "-sha256", "-extfile", join(d, "leaf.cnf"), "-extensions", "v3_leaf", "-out", join(d, "server.crt"),
        ]);
        rmSync(join(d, "re.csr"), { force: true });
      }

      damageCaKey(leafForm === "expired" ? "missing" : "garbage");
      const before = snapshotTlsDir();
      let err;
      try {
        auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A });
      } catch (e) {
        err = e;
      }
      assert.ok(err, `${leafForm}: expected ensureTls to throw`);
      assert.match(err.message, /ca\.key/i, `${leafForm}: mentions ca.key`);
      assert.match(err.message, /kept/i, `${leafForm}: says files were kept`);
      assert.match(err.message, /restore.*backup/i, `${leafForm}: offers backup restore`);
      assert.match(err.message, /vs tls renew/i, `${leafForm}: offers vs tls renew`);
      assert.match(err.message, /pair again/i, `${leafForm}: warns phones must pair again`);
      assertSnapshotUnchanged(before, snapshotTlsDir(), leafForm);
    }
  });

  test("damaged ca.key plus a good backup restores the original CA", () => {
    for (const kind of DAMAGED_KEY_FORMS) {
      rmSync(join(home, "tls"), { recursive: true, force: true });
      auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A });
      const fp0 = caSha256();
      const d = join(home, "tls");
      const bk = join(d, ".backup-good");
      mkdirSync(bk, { mode: 0o700 });
      for (const n of SWAP_FILES) {
        if (existsSync(join(d, n))) copyFileSync(join(d, n), join(bk, n));
      }
      damageCaKey(kind);
      const warns = [];
      const origWarn = console.warn;
      console.warn = (...a) => warns.push(a.join(" "));
      try {
        auth.ensureTls({ meshnetIp: MESH_IP_B, meshnetHost: MESH_HOST_B, lanIp: LAN_B });
      } finally {
        console.warn = origWarn;
      }
      assert.equal(caSha256(), fp0, `${kind}: restored original CA`);
      assert.equal(existsSync(bk), false, `${kind}: backup cleaned after full restore`);
      assert.ok(warns.some((w) => /Restored your previous/i.test(w)), `${kind}: logged restore`);
      assert.equal(opensslVerify().status, 0, `${kind}: verify passes`);
    }
  });

  test("first setup and replacement killed at every rename recover with no refusal and exact replacement log count", () => {
    const scenarios = [
      { name: "first-setup", setup: null, target: { meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A }, expectReplace: 0 },
      { name: "replace-lan", setup: { meshnetIp: "", meshnetHost: "", lanIp: LAN_A }, target: { meshnetIp: "", meshnetHost: "", lanIp: LAN_B }, expectReplace: 1 },
      { name: "replace-first-mesh", setup: { meshnetIp: "", meshnetHost: "", lanIp: LAN_A }, target: { meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A }, expectReplace: 1 },
    ];
    const killScript = [
      `import { renameSync } from "node:fs";`,
      `const [cfgJson, killAtStr] = process.argv.slice(1);`,
      `const killAt = Number(killAtStr);`,
      `const auth = await import(${JSON.stringify(AUTH_URL)});`,
      `auth.setNetInterfacesForTest({ lo: [{ address: "127.0.0.1", family: "IPv4", internal: true, netmask: "255.0.0.0", mac: "00:00:00:00:00:00" }] });`,
      `let n = 0;`,
      `const renameFn = (a, b) => {`,
      `  renameSync(a, b);`,
      `  n++;`,
      `  if (killAt > 0 && n === killAt) process.kill(process.pid, "SIGKILL");`,
      `};`,
      `auth.ensureTls(JSON.parse(cfgJson), { renameFn });`,
      `process.stdout.write(String(n));`,
    ].join("\n");

    for (const sc of scenarios) {
      // Calibrate rename count
      const calHome = mkdtempSync(join(home, `cal-${sc.name}-`));
      writeFileSync(join(calHome, "teams.json"), JSON.stringify({ teams: [] }));
      if (sc.setup) assert.equal(runEnsureChild(sc.setup, 1, calHome).status, 0);
      const cal = spawnSync(process.execPath, ["--input-type=module", "-e", killScript, JSON.stringify(sc.target), "0"], {
        env: { ...process.env, VIBESQUAD_HOME: calHome },
        encoding: "utf8",
      });
      assert.equal(cal.status, 0, `${sc.name} calibrate: ${cal.stderr}`);
      const totalRenames = Number(cal.stdout.trim());
      assert.ok(totalRenames >= 4, `${sc.name}: expected >= 4 renames, got ${totalRenames}`);
      rmSync(calHome, { recursive: true, force: true });

      for (let i = 1; i <= totalRenames; i++) {
        const h = mkdtempSync(join(home, `kill-${sc.name}-${i}-`));
        writeFileSync(join(h, "teams.json"), JSON.stringify({ teams: [] }));
        if (sc.setup) assert.equal(runEnsureChild(sc.setup, 1, h).status, 0);
        const fpOld = existsSync(join(h, "tls", "ca.crt"))
          ? createHash("sha256").update(new X509Certificate(readFileSync(join(h, "tls", "ca.crt"))).raw).digest("hex")
          : null;
        const r1 = spawnSync(process.execPath, ["--input-type=module", "-e", killScript, JSON.stringify(sc.target), String(i)], {
          env: { ...process.env, VIBESQUAD_HOME: h },
          encoding: "utf8",
        });
        assert.equal(r1.signal, "SIGKILL", `${sc.name} kill@${i}: expected SIGKILL`);
        const r2 = runEnsureChild(sc.target, 1, h);
        const r3 = runEnsureChild(sc.target, 1, h);
        assert.equal(r2.status, 0, `${sc.name} kill@${i} r2 failed: ${r2.stderr}`);
        assert.equal(r3.status, 0, `${sc.name} kill@${i} r3 failed: ${r3.stderr}`);
        const fpNew = createHash("sha256").update(new X509Certificate(readFileSync(join(h, "tls", "ca.crt"))).raw).digest("hex");
        const v = opensslVerify(join(h, "tls", "ca.crt"), join(h, "tls", "server.crt"));
        assert.equal(v.status, 0, `${sc.name} kill@${i}: verify failed: ${v.out}`);
        const leftovers = readdirSync(join(h, "tls")).filter((n) => n.startsWith(".renew-") || n.startsWith(".backup-") || n.endsWith(".restore-tmp"));
        assert.deepEqual(leftovers, [], `${sc.name} kill@${i}: leftovers ${leftovers}`);
        const logs = `${r1.stderr}\n${r2.stderr}\n${r3.stderr}`;
        const repCount = (logs.match(/certificate replaced/gi) || []).length;
        if (sc.expectReplace === 0) {
          assert.equal(repCount, 0, `${sc.name} kill@${i}: unexpected replace log: ${logs}`);
        } else if (fpNew !== fpOld) {
          assert.equal(repCount, 1, `${sc.name} kill@${i}: expected 1 replace log, got ${repCount}: ${logs}`);
        } else {
          assert.equal(repCount, 0, `${sc.name} kill@${i}: old CA kept, expected 0 replace logs, got ${repCount}`);
        }
        rmSync(h, { recursive: true, force: true });
      }
    }

    // Explicit trap: ca.crt moved into place before ca.key on first setup (no backup) -> stage finishes swap, no refusal.
    const trapHome = mkdtempSync(join(home, "trap-crt-first-"));
    writeFileSync(join(trapHome, "teams.json"), JSON.stringify({ teams: [] }));
    const srcHome = mkdtempSync(join(home, "trap-src-"));
    writeFileSync(join(srcHome, "teams.json"), JSON.stringify({ teams: [] }));
    assert.equal(runEnsureChild({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A }, 1, srcHome).status, 0);
    const trapFp = createHash("sha256").update(new X509Certificate(readFileSync(join(srcHome, "tls", "ca.crt"))).raw).digest("hex");
    mkdirSync(join(trapHome, "tls", ".renew-interrupted"), { recursive: true, mode: 0o700 });
    for (const n of SWAP_FILES) {
      if (!existsSync(join(srcHome, "tls", n))) continue;
      if (n === "ca.crt") copyFileSync(join(srcHome, "tls", n), join(trapHome, "tls", n));
      else copyFileSync(join(srcHome, "tls", n), join(trapHome, "tls", ".renew-interrupted", n));
    }
    const tr = runEnsureChild({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A }, 1, trapHome);
    assert.equal(tr.status, 0, `trap ca.crt-first failed: ${tr.stderr}`);
    assert.equal(
      createHash("sha256").update(new X509Certificate(readFileSync(join(trapHome, "tls", "ca.crt"))).raw).digest("hex"),
      trapFp,
      "trap ca.crt-first kept the staged CA",
    );
    assert.equal(opensslVerify(join(trapHome, "tls", "ca.crt"), join(trapHome, "tls", "server.crt")).status, 0);
    assert.deepEqual(
      readdirSync(join(trapHome, "tls")).filter((n) => n.startsWith(".renew-") || n.startsWith(".backup-") || n.endsWith(".restore-tmp")),
      [],
      "trap staging dir cleaned once live set complete",
    );
    assert.equal(/certificate replaced/i.test(tr.stderr), false);
    rmSync(trapHome, { recursive: true, force: true });
    rmSync(srcHome, { recursive: true, force: true });
  });

  test("vs tls show and vs tls renew work in every damaged ca.key state (including damaged leaf)", () => {
    for (const kind of DAMAGED_KEY_FORMS) {
      rmSync(join(home, "tls"), { recursive: true, force: true });
      auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A });
      const fp0 = caSha256();
      damageCaKey(kind);
      if (kind === "empty") writeFileSync(tls("server.crt"), "corrupt leaf");

      const show = runVsTls(["tls", "show", "--json"], {
        VIBESQUAD_MESHNET_IP: MESH_IP,
        VIBESQUAD_MESHNET_HOST: MESH_HOST,
        VIBESQUAD_LAN_IP: LAN_A,
      });
      assert.equal(show.status, 0, `${kind} show failed: ${show.stderr}`);
      const info = JSON.parse(show.stdout);
      assert.equal(info.exists, true, `${kind} show exists`);
      assert.equal(info.usable, false, `${kind} show usable=false`);
      assert.ok(info.drift.includes("ca-unusable"), `${kind} show drift: ${JSON.stringify(info.drift)}`);

      const renew = runVsTls(["tls", "renew", "--yes"], {
        VIBESQUAD_MESHNET_IP: MESH_IP,
        VIBESQUAD_MESHNET_HOST: MESH_HOST,
        VIBESQUAD_LAN_IP: LAN_A,
      });
      assert.equal(renew.status, 0, `${kind} renew failed: ${renew.stderr}`);
      assert.notEqual(caSha256(), fp0, `${kind} renew replaced CA`);
      assert.equal(opensslVerify().status, 0, `${kind} verify passes after renew`);
    }
  });

  function snapshotTlsTree(d = join(home, "tls")) {
    const out = {};
    const walk = (dir, rel = "") => {
      for (const e of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
        if (!rel && e.name.endsWith(".lock")) continue;
        const p = join(dir, e.name);
        const key = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) {
          out[`${key}/`] = null;
          walk(p, key);
        } else {
          out[key] = readFileSync(p);
        }
      }
    };
    walk(d);
    return out;
  }

  function assertTreeUnchanged(before, after, label) {
    assert.deepEqual(Object.keys(after), Object.keys(before), `${label}: entries changed`);
    for (const key of Object.keys(before)) {
      if (before[key] === null) assert.equal(after[key], null, `${label}: ${key} changed`);
      else assert.ok(after[key].equals(before[key]), `${label}: ${key} changed`);
    }
  }

  function writeForeignStage(stageName = ".renew-foreign", cfg = { meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A }, files = SWAP_FILES) {
    const other = mkdtempSync(join(home, "foreign-stage-src-"));
    try {
      writeFileSync(join(other, "teams.json"), JSON.stringify({ teams: [] }));
      assert.equal(runEnsureChild(cfg, 1, other).status, 0);
      const stageDir = join(home, "tls", stageName);
      mkdirSync(stageDir, { recursive: true, mode: 0o700 });
      for (const n of files) {
        if (existsSync(join(other, "tls", n))) copyFileSync(join(other, "tls", n), join(stageDir, n));
      }
      return createHash("sha256").update(new X509Certificate(readFileSync(join(other, "tls", "ca.crt"))).raw).digest("hex");
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  }

  for (const kind of ["missing", "empty", "garbage", "mismatch"]) {
    test(`damaged ca.key (${kind}) with valid leaf and complete foreign .renew-* stage keeps live CA and leaves stage`, () => {
      const cfg = { meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A };
      auth.ensureTls(cfg);
      const fp0 = caSha256();
      const fpForeign = writeForeignStage(".renew-foreign", cfg);
      assert.notEqual(fpForeign, fp0);
      damageCaKey(kind);
      const before = snapshotTlsTree();

      const r = runEnsureChild(cfg, 2);
      assert.equal(r.status, 0, `${kind} failed: ${r.stderr}`);
      assert.equal(caSha256(), fp0, `${kind}: live CA must not be replaced by foreign stage`);
      assertTreeUnchanged(before, snapshotTlsTree(), `${kind}`);
      const keyWarns = r.stderr.split("\n").filter((l) => /ca\.key/i.test(l) && /vs tls renew/i.test(l));
      assert.equal(keyWarns.length, 1, `${kind}: expected 1 damaged-key warning, got ${JSON.stringify(r.stderr)}`);
      assert.equal(/Finished setting up/i.test(r.stderr), false, `${kind}: must not log Finished setting up`);
      assert.equal(/certificate replaced/i.test(r.stderr), false, `${kind}: must not log replacement`);
      assert.equal(existsSync(join(home, "tls", ".renew-foreign")), true, `${kind}: foreign stage left on disk`);
    });
  }

  for (const kind of ["missing", "empty", "garbage", "mismatch"]) {
    test(`damaged ca.key (${kind}) with unusable leaf and complete foreign .renew-* stage refuses and leaves all files unchanged`, () => {
      const cfg = { meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A };
      auth.ensureTls(cfg);
      writeForeignStage(".renew-foreign", cfg);
      writeFileSync(tls("server.crt"), "not a leaf cert");
      damageCaKey(kind);
      const before = snapshotTlsTree();

      const r = runEnsureChild(cfg, 1);
      assert.notEqual(r.status, 0, `${kind}: expected plain refusal`);
      assert.match(r.stderr, /ca\.key/i, `${kind}: mentions ca.key`);
      assert.match(r.stderr, /kept/i, `${kind}: says files were kept`);
      assert.match(r.stderr, /restore.*backup/i, `${kind}: offers backup restore`);
      assert.match(r.stderr, /vs tls renew/i, `${kind}: offers vs tls renew`);
      assert.match(r.stderr, /pair again/i, `${kind}: warns phones must pair again`);
      assert.equal(/Finished setting up/i.test(r.stderr), false, `${kind}: must not log Finished setting up`);
      assertTreeUnchanged(before, snapshotTlsTree(), `${kind}`);
      assert.equal(existsSync(join(home, "tls", ".renew-foreign")), true, `${kind}: foreign stage left on disk`);
    });
  }

  test("same CA in .renew-* stage with ca.crt already moved and ca.key missing still completes", () => {
    const cfg = { meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A };
    const srcHome = mkdtempSync(join(home, "same-ca-src-"));
    try {
      writeFileSync(join(srcHome, "teams.json"), JSON.stringify({ teams: [] }));
      assert.equal(runEnsureChild(cfg, 1, srcHome).status, 0);
      const expectedFp = createHash("sha256").update(new X509Certificate(readFileSync(join(srcHome, "tls", "ca.crt"))).raw).digest("hex");
      const stageDir = join(home, "tls", ".renew-same");
      mkdirSync(stageDir, { recursive: true, mode: 0o700 });
      for (const n of SWAP_FILES) {
        if (!existsSync(join(srcHome, "tls", n))) continue;
        if (n === "ca.crt") copyFileSync(join(srcHome, "tls", n), join(home, "tls", n));
        else copyFileSync(join(srcHome, "tls", n), join(stageDir, n));
      }
      assert.equal(existsSync(tls("ca.key")), false);

      const r = runEnsureChild(cfg, 1);
      assert.equal(r.status, 0, `same-CA stage failed: ${r.stderr}`);
      assert.equal(caSha256(), expectedFp, "completed same CA");
      assert.equal(opensslVerify().status, 0, "openssl verify passes");
      assert.equal(/Finished setting up/i.test(r.stderr), true, `expected Finished setting up log, got ${JSON.stringify(r.stderr)}`);
      assert.equal(/certificate replaced/i.test(r.stderr), false, "no replacement line");
      assert.deepEqual(
        readdirSync(join(home, "tls")).filter((n) => n.startsWith(".renew-") || n.startsWith(".backup-") || n.endsWith(".restore-tmp")),
        [],
        "staging dir cleaned once complete",
      );
    } finally {
      rmSync(srcHome, { recursive: true, force: true });
    }
  });

  test("renewTls started from damaged ca.key killed before and after every rename never refuses and never mixes CAs", () => {
    const cfg = { meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A };
    const renewKillScript = [
      `import { renameSync } from "node:fs";`,
      `const [cfgJson, phase, killAtStr] = process.argv.slice(1);`,
      `const killAt = Number(killAtStr);`,
      `const auth = await import(${JSON.stringify(AUTH_URL)});`,
      `auth.setNetInterfacesForTest({ lo: [{ address: "127.0.0.1", family: "IPv4", internal: true, netmask: "255.0.0.0", mac: "00:00:00:00:00:00" }] });`,
      `let n = 0;`,
      `const renameFn = (a, b) => {`,
      `  const idx = n + 1;`,
      `  if (phase === "before" && idx === killAt) process.kill(process.pid, "SIGKILL");`,
      `  renameSync(a, b);`,
      `  n = idx;`,
      `  if (phase === "after" && n === killAt) process.kill(process.pid, "SIGKILL");`,
      `};`,
      `auth.renewTls(JSON.parse(cfgJson), { renameFn });`,
      `process.stdout.write(String(n));`,
    ].join("\n");

    const verifyScript = [
      `const auth = await import(${JSON.stringify(AUTH_URL)});`,
      `auth.setNetInterfacesForTest({ lo: [{ address: "127.0.0.1", family: "IPv4", internal: true, netmask: "255.0.0.0", mac: "00:00:00:00:00:00" }] });`,
      `const cfg = ${JSON.stringify(cfg)};`,
      `auth.ensureTls(cfg);`,
    ].join("\n");

    for (const kind of ["missing", "empty", "garbage", "mismatch"]) {
      const calHome = mkdtempSync(join(home, `cal-renew-dmg-${kind}-`));
      writeFileSync(join(calHome, "teams.json"), JSON.stringify({ teams: [] }));
      assert.equal(runEnsureChild(cfg, 1, calHome).status, 0);
      const calDmg = () => {
        const p = join(calHome, "tls", "ca.key");
        if (kind === "empty") writeFileSync(p, "", { mode: 0o600 });
        else if (kind === "garbage") writeFileSync(p, "not a private key\n", { mode: 0o600 });
        else if (kind === "missing") rmSync(p);
        else {
          auth.openssl(["genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-256", "-out", p]);
        }
      };
      calDmg();
      const cal = spawnSync(process.execPath, ["--input-type=module", "-e", renewKillScript, JSON.stringify(cfg), "none", "0"], {
        env: { ...process.env, VIBESQUAD_HOME: calHome },
        encoding: "utf8",
      });
      assert.equal(cal.status, 0, `${kind} calibrate: ${cal.stderr}`);
      const totalRenames = Number(cal.stdout.trim());
      assert.ok(totalRenames >= 8, `${kind}: expected >= 8 renames, got ${totalRenames}`);
      rmSync(calHome, { recursive: true, force: true });

      for (let i = 1; i <= totalRenames; i++) {
        for (const phase of ["before", "after"]) {
          const h = mkdtempSync(join(home, `renew-dmg-${kind}-${phase}-${i}-`));
          writeFileSync(join(h, "teams.json"), JSON.stringify({ teams: [] }));
          assert.equal(runEnsureChild(cfg, 1, h).status, 0);
          const oldCa = readFileSync(join(h, "tls", "ca.crt"));
          const oldLeaf = readFileSync(join(h, "tls", "server.crt"));
          const oldLeafKey = readFileSync(join(h, "tls", "server.key"));
          const oldFp = createHash("sha256").update(new X509Certificate(oldCa).raw).digest("hex");
          const kp = join(h, "tls", "ca.key");
          if (kind === "empty") writeFileSync(kp, "", { mode: 0o600 });
          else if (kind === "garbage") writeFileSync(kp, "not a private key\n", { mode: 0o600 });
          else if (kind === "missing") rmSync(kp);
          else auth.openssl(["genpkey", "-algorithm", "EC", "-pkeyopt", "ec_paramgen_curve:P-256", "-out", kp]);

          const r1 = spawnSync(process.execPath, ["--input-type=module", "-e", renewKillScript, JSON.stringify(cfg), phase, String(i)], {
            env: { ...process.env, VIBESQUAD_HOME: h },
            encoding: "utf8",
          });
          assert.equal(r1.signal, "SIGKILL", `${kind} ${phase}@${i}: expected SIGKILL`);

          const r2 = spawnSync(process.execPath, ["--input-type=module", "-e", verifyScript], {
            env: { ...process.env, VIBESQUAD_HOME: h },
            encoding: "utf8",
          });
          assert.equal(r2.status, 0, `${kind} ${phase}@${i} r2 refused/failed: ${r2.stderr}`);

          const newFp = createHash("sha256").update(new X509Certificate(readFileSync(join(h, "tls", "ca.crt"))).raw).digest("hex");
          assert.equal(opensslVerify(join(h, "tls", "ca.crt"), join(h, "tls", "server.crt")).status, 0, `${kind} ${phase}@${i}: verify failed`);
          if (newFp === oldFp) {
            // Kept the old CA completely intact (never mixed with the staged new CA/leaf).
            assert.ok(readFileSync(join(h, "tls", "ca.crt")).equals(oldCa), `${kind} ${phase}@${i}: old ca.crt mutated`);
            assert.ok(readFileSync(join(h, "tls", "server.crt")).equals(oldLeaf), `${kind} ${phase}@${i}: old server.crt mixed`);
            assert.ok(readFileSync(join(h, "tls", "server.key")).equals(oldLeafKey), `${kind} ${phase}@${i}: old server.key mixed`);
          } else {
            // Replaced with the complete new CA+key+leaf set (no leftover backup/stage after follow-up start).
            const r3 = spawnSync(process.execPath, ["--input-type=module", "-e", verifyScript], {
              env: { ...process.env, VIBESQUAD_HOME: h },
              encoding: "utf8",
            });
            assert.equal(r3.status, 0, `${kind} ${phase}@${i} r3 failed: ${r3.stderr}`);
            assert.deepEqual(
              readdirSync(join(h, "tls")).filter((n) => n.startsWith(".renew-") || n.startsWith(".backup-") || n.endsWith(".restore-tmp")),
              [],
              `${kind} ${phase}@${i}: unexpected leftovers on new CA`,
            );
          }
          rmSync(h, { recursive: true, force: true });
        }
      }
    }
  });

  for (const kind of ["missing", "empty", "garbage", "mismatch"]) {
    test(`damaged ca.key (${kind}) with valid leaf and full foreign .backup-* keeps live files and leaves backup`, () => {
      const cfg = { meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A };
      auth.ensureTls(cfg);
      const fp0 = caSha256();
      const fpForeign = writeForeignStage(".backup-foreign", cfg);
      assert.notEqual(fpForeign, fp0);
      damageCaKey(kind);
      const before = snapshotTlsTree();

      const r = runEnsureChild(cfg, 2);
      assert.equal(r.status, 0, `${kind} failed: ${r.stderr}`);
      assert.equal(caSha256(), fp0, `${kind}: live CA must not be replaced by foreign backup`);
      assertTreeUnchanged(before, snapshotTlsTree(), `${kind}`);
      const keyWarns = r.stderr.split("\n").filter((l) => /ca\.key/i.test(l) && /vs tls renew/i.test(l));
      assert.equal(keyWarns.length, 1, `${kind}: expected 1 damaged-key warning, got ${JSON.stringify(r.stderr)}`);
      assert.equal(/Restored/i.test(r.stderr), false, `${kind}: must not log Restored`);
      assert.equal(/certificate replaced/i.test(r.stderr), false, `${kind}: must not log replacement`);
      assert.equal(existsSync(join(home, "tls", ".backup-foreign")), true, `${kind}: foreign backup left on disk`);
    });
  }

  for (const kind of ["missing", "empty", "garbage", "mismatch"]) {
    test(`damaged ca.key (${kind}) with valid leaf and CA-only foreign .backup-* keeps live files and leaves backup`, () => {
      const cfg = { meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A };
      auth.ensureTls(cfg);
      const fp0 = caSha256();
      const fpForeign = writeForeignStage(".backup-foreign-ca", cfg, ["ca.key", "ca.crt"]);
      assert.notEqual(fpForeign, fp0);
      damageCaKey(kind);
      const before = snapshotTlsTree();

      const r = runEnsureChild(cfg, 2);
      assert.equal(r.status, 0, `${kind} failed: ${r.stderr}`);
      assert.equal(caSha256(), fp0, `${kind}: live CA must not be replaced by CA-only foreign backup`);
      assertTreeUnchanged(before, snapshotTlsTree(), `${kind}`);
      const keyWarns = r.stderr.split("\n").filter((l) => /ca\.key/i.test(l) && /vs tls renew/i.test(l));
      assert.equal(keyWarns.length, 1, `${kind}: expected 1 damaged-key warning, got ${JSON.stringify(r.stderr)}`);
      assert.equal(/Restored/i.test(r.stderr), false, `${kind}: must not log Restored`);
      assert.equal(/certificate replaced/i.test(r.stderr), false, `${kind}: must not log replacement`);
      assert.equal(existsSync(join(home, "tls", ".backup-foreign-ca")), true, `${kind}: foreign backup left on disk`);
    });
  }

  for (const kind of ["missing", "empty", "garbage", "mismatch"]) {
    test(`damaged ca.key (${kind}) with unusable leaf and full or CA-only foreign .backup-* refuses and leaves all files unchanged`, () => {
      for (const [label, files] of [["full", SWAP_FILES], ["ca-only", ["ca.key", "ca.crt"]]]) {
        rmSync(join(home, "tls"), { recursive: true, force: true });
        const cfg = { meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A };
        auth.ensureTls(cfg);
        const bkName = `.backup-foreign-${label}`;
        writeForeignStage(bkName, cfg, files);
        writeFileSync(tls("server.crt"), "not a leaf cert");
        damageCaKey(kind);
        const before = snapshotTlsTree();

        const r = runEnsureChild(cfg, 1);
        assert.notEqual(r.status, 0, `${kind}/${label}: expected plain refusal`);
        assert.match(r.stderr, /ca\.key/i, `${kind}/${label}: mentions ca.key`);
        assert.match(r.stderr, /kept/i, `${kind}/${label}: says files were kept`);
        assert.match(r.stderr, /restore.*backup/i, `${kind}/${label}: offers backup restore`);
        assert.match(r.stderr, /vs tls renew/i, `${kind}/${label}: offers vs tls renew`);
        assert.match(r.stderr, /pair again/i, `${kind}/${label}: warns phones must pair again`);
        assert.equal(/Restored/i.test(r.stderr), false, `${kind}/${label}: must not log Restored`);
        assertTreeUnchanged(before, snapshotTlsTree(), `${kind}/${label}`);
        assert.equal(existsSync(join(home, "tls", bkName)), true, `${kind}/${label}: foreign backup left on disk`);
      }
    });
  }

  test("damaged ca.key with foreign .backup-* and same-CA .renew-* stage repairs the key and keeps the live CA", () => {
    const cfg = { meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A };
    auth.ensureTls(cfg);
    const fp0 = caSha256();
    const fpForeign = writeForeignStage(".backup-foreign", cfg);
    assert.notEqual(fpForeign, fp0);
    const stageDir = join(home, "tls", ".renew-same-key");
    mkdirSync(stageDir, { mode: 0o700 });
    for (const n of ["ca.key", "ca.crt", "server.key", "server.crt"]) {
      copyFileSync(tls(n), join(stageDir, n));
    }
    damageCaKey("garbage");

    const r = runEnsureChild(cfg, 1);
    assert.equal(r.status, 0, `expected stage repair to succeed: ${r.stderr}`);
    assert.equal(caSha256(), fp0, "must keep live CA");
    assert.equal(opensslVerify().status, 0, "openssl verify passes");
    assert.equal(/Finished setting up/i.test(r.stderr), true, `expected Finished setting up log, got ${JSON.stringify(r.stderr)}`);
    assert.equal(/Restored/i.test(r.stderr), false, "must not restore foreign backup");
    assert.deepEqual(
      readdirSync(join(home, "tls")).filter((n) => n.startsWith(".renew-") || n.startsWith(".backup-") || n.endsWith(".restore-tmp")),
      [],
      "leftovers cleaned once live set is complete",
    );
  });

  test("damaged ca.key with newer foreign .backup-* and older same-CA .backup-* uses the same-CA backup", () => {
    const cfg = { meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A };
    auth.ensureTls(cfg);
    const fp0 = caSha256();
    const sameBk = join(home, "tls", ".backup-same-older");
    mkdirSync(sameBk, { mode: 0o700 });
    copyFileSync(tls("ca.key"), join(sameBk, "ca.key"));
    const older = new Date(Date.now() - 86_400_000);
    utimesSync(sameBk, older, older);

    const foreignBk = join(home, "tls", ".backup-foreign-newer");
    const fpForeign = writeForeignStage(".backup-foreign-newer", cfg);
    assert.notEqual(fpForeign, fp0);
    const newer = new Date(Date.now() + 60_000);
    utimesSync(foreignBk, newer, newer);

    damageCaKey("garbage");
    const r = runEnsureChild(cfg, 1);
    assert.equal(r.status, 0, `expected same-CA backup restore to succeed: ${r.stderr}`);
    assert.equal(caSha256(), fp0, "must restore same-CA backup, not newer foreign backup");
    assert.equal(opensslVerify().status, 0, "openssl verify passes");
    assert.equal(/Restored your previous/i.test(r.stderr), true, `expected Restored log, got ${JSON.stringify(r.stderr)}`);
    assert.deepEqual(
      readdirSync(join(home, "tls")).filter((n) => n.startsWith(".renew-") || n.startsWith(".backup-") || n.endsWith(".restore-tmp")),
      [],
      "leftovers cleaned once live set is complete",
    );
  });

  test("missing or garbage live ca.crt with a good .backup-* still restores the backup", () => {
    for (const mode of ["missing", "garbage"]) {
      rmSync(join(home, "tls"), { recursive: true, force: true });
      const cfg = { meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A };
      auth.ensureTls(cfg);
      const fp0 = caSha256();
      const bk = join(home, "tls", ".backup-good");
      mkdirSync(bk, { mode: 0o700 });
      for (const n of SWAP_FILES) {
        if (existsSync(tls(n))) copyFileSync(tls(n), join(bk, n));
      }
      if (mode === "missing") rmSync(tls("ca.crt"));
      else writeFileSync(tls("ca.crt"), "not a ca cert\n");

      const r = runEnsureChild(cfg, 1);
      assert.equal(r.status, 0, `${mode}: restore failed: ${r.stderr}`);
      assert.equal(caSha256(), fp0, `${mode}: backup CA restored`);
      assert.equal(opensslVerify().status, 0, `${mode}: openssl verify passes`);
      assert.equal(/Restored your previous/i.test(r.stderr), true, `${mode}: expected Restored log`);
      assert.deepEqual(
        readdirSync(join(home, "tls")).filter((n) => n.startsWith(".renew-") || n.startsWith(".backup-") || n.endsWith(".restore-tmp")),
        [],
        `${mode}: backup cleaned after restore`,
      );
    }
  });
});

describe("LAN-only host (no Meshnet IP): a LAN-IP change still rotates", () => {
  test("CA rotates to the new /32 LAN IP, logs one plain line, and openssl verify passes", () => {
    const warns = [];
    const origWarn = console.warn;
    console.warn = (...a) => warns.push(a.join(" "));
    try {
      auth.ensureTls({ meshnetIp: "", meshnetHost: "", lanIp: LAN_A });
      assert.equal(warns.filter((w) => /certificate replaced/i.test(w)).length, 0, "no replacement warning on first-ever CA");
      const fp0 = caSha256();
      assertExactSlash32([LAN_A]);
      assert.equal(opensslVerify().status, 0);
      auth.ensureTls({ meshnetIp: "", meshnetHost: "", lanIp: LAN_A });
      assert.equal(warns.filter((w) => /certificate replaced/i.test(w)).length, 0, "no replacement warning when CA is kept");
      auth.ensureTls({ meshnetIp: "", meshnetHost: "", lanIp: LAN_B });
      assert.notEqual(caSha256(), fp0, "LAN-only host rotates on LAN-IP change");
      assertExactSlash32([LAN_B]);
      assert.equal(meta().ca.lanIp, LAN_B);
      const v = opensslVerify();
      assert.equal(v.status, 0, v.out);
      assert.match(leafSan(), new RegExp(`IP Address:${esc(LAN_B)}`));
      assert.doesNotMatch(leafSan(), new RegExp(esc(LAN_A)));
      const replaced = warns.filter((w) => /Phone security certificate replaced/i.test(w));
      assert.equal(replaced.length, 1, "one plain line logged on LAN-only IP change");
      assert.equal(
        replaced[0],
        `[vibesquad] Phone security certificate replaced because this PC's home-network address changed (${LAN_A} -> ${LAN_B}). Phones paired before must pair again (vs pair).`,
      );
      assert.doesNotMatch(replaced[0], /TLS CA/i);
      assert.doesNotMatch(replaced[0], /PRIVATE KEY|BEGIN EC|-----BEGIN/);
    } finally {
      console.warn = origWarn;
    }
  });
});

// ---- handlePairStart: Meshnet IP first, never the host name ----

function fakeRes() {
  return {
    statusCode: 200,
    headers: {},
    body: "",
    setHeader(k, v) {
      this.headers[k.toLowerCase()] = v;
    },
    getHeader(k) {
      return this.headers[k.toLowerCase()];
    },
    end(b) {
      this.body += b ?? "";
    },
    json() {
      return JSON.parse(this.body);
    },
  };
}
const localReq = () => ({
  url: "/__vibesquad/pair/start",
  method: "POST",
  headers: { host: "127.0.0.1:4180", "x-vibesquad-token": auth.getLocalToken() },
  socket: { remoteAddress: "127.0.0.1", localAddress: "127.0.0.1", localPort: 4180 },
  on() {},
});
async function pairStart(env) {
  const saved = {};
  for (const [k, v] of Object.entries(env)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    auth.ensureTls(auth.netConfig()); // this home's CA (getTls() may hold an earlier home's)
    const res = fakeRes();
    await auth.handlePairStart(localReq(), res);
    assert.equal(res.statusCode, 200, res.body);
    return res.json();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

describe("handlePairStart pairs by the Meshnet IP", () => {
  test("pairUrl uses the Meshnet IP even with a Meshnet host name and a LAN IP set; pairIpUrl / qrSvgIp stay populated", async () => {
    const p = await pairStart({ VIBESQUAD_MESHNET_IP: MESH_IP, VIBESQUAD_MESHNET_HOST: "pc.example", VIBESQUAD_LAN_IP: LAN_A });
    assert.match(p.pairUrl, new RegExp(`^https://${esc(MESH_IP)}:4180/pair\\?code=\\d{6}`));
    assert.doesNotMatch(p.pairUrl, /pc\.example/, "negative: never pair by host name");
    assert.doesNotMatch(p.pairUrl, new RegExp(esc(LAN_A)));
    assert.equal(p.pairIpUrl, p.pairUrl);
    assert.match(p.lanPairUrl, new RegExp(`^https://${esc(LAN_A)}:4180/pair\\?code=${p.code}`), "Home LAN link still offered");
    assert.match(p.qrSvg, /<svg/);
    assert.match(p.qrSvgIp, /<svg/);
    assert.equal(p.meshnetIp, MESH_IP);
  });

  test("falls back to the LAN IP when there is no Meshnet IP", async () => {
    const p = await pairStart({ VIBESQUAD_MESHNET_IP: undefined, VIBESQUAD_MESHNET_HOST: "pc.example", VIBESQUAD_LAN_IP: LAN_A });
    assert.match(p.pairUrl, new RegExp(`^https://${esc(LAN_A)}:4180/pair\\?code=\\d{6}`));
    assert.doesNotMatch(p.pairUrl, /pc\.example/);
    assert.equal(p.pairIpUrl, p.pairUrl);
  });
});

// ---- PhonePairSheet: pairIpUrl / qrSvgIp first ----

describe("PhonePairSheet prefers the Meshnet IP link and QR", () => {
  const full = {
    pairUrl: "https://pc.example:4180/pair?code=1",
    pairIpUrl: `https://${MESH_IP}:4180/pair?code=1`,
    lanPairUrl: `https://${LAN_A}:4180/pair?code=1`,
    qrSvg: "<svg id='host'/>",
    qrSvgIp: "<svg id='ip'/>",
    lanQrSvg: "<svg id='lan'/>",
  };
  test("pairIpUrl / qrSvgIp beat lanPairUrl / lanQrSvg and pairUrl / qrSvg", () => {
    assert.deepEqual(phonePairLinkAndQr(full), { link: full.pairIpUrl, qr: full.qrSvgIp });
  });
  test("an older server without pairIpUrl falls back to pairUrl, then the LAN pair", () => {
    assert.deepEqual(phonePairLinkAndQr({ ...full, pairIpUrl: null, qrSvgIp: null }), { link: full.pairUrl, qr: full.qrSvg });
    assert.deepEqual(phonePairLinkAndQr({ lanPairUrl: full.lanPairUrl, lanQrSvg: full.lanQrSvg }), { link: full.lanPairUrl, qr: full.lanQrSvg });
    assert.deepEqual(phonePairLinkAndQr(null), { link: "", qr: "" });
  });
  test("the sheet reads its link and QR through phonePairLinkAndQr and types pairIpUrl / qrSvgIp", () => {
    const sheet = readFileSync(resolve(import.meta.dirname, "..", "src", "PhonePairSheet.tsx"), "utf8");
    assert.match(sheet, /const \{ link, qr \} = phonePairLinkAndQr\(pair\)/);
    assert.match(sheet, /pairIpUrl\?: string \| null;/);
    assert.match(sheet, /qrSvgIp\?: string \| null;/);
    assert.doesNotMatch(sheet, /pair\?\.lanPairUrl \|\| pair\?\.pairUrl/, "negative: the old LAN-first pick is gone");
  });
});

describe("idea-3780: fsync staged TLS files and directory before renames", () => {
  test("buildAndSwapTls and writeLeafFilesStaged fsync every staged file before rename and fsync tls dir", async () => {
    const { fsyncSync, renameSync } = await import("node:fs");
    const subHome = mkdtempSync(join(tmpdir(), "vs-fsync-"));
    const prev = process.env.VIBESQUAD_HOME;
    process.env.VIBESQUAD_HOME = subHome;
    try {
      const events = [];
      const fsyncFn = (fd, targetPath) => {
        events.push({ op: "fsync", path: targetPath });
        fsyncSync(fd);
      };
      const renameFn = (src, dst) => {
        events.push({ op: "rename", src, dst });
        renameSync(src, dst);
      };
      auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A }, { fsyncFn, renameFn });
      const dir = join(subHome, "tls");
      for (const name of ["ca.crt", "ca.key", "server.crt", "server.key", "meta.json"]) {
        const renIdx = events.findIndex((e) => e.op === "rename" && e.dst === join(dir, name));
        assert.ok(renIdx >= 0, `expected rename for ${name}`);
        const src = events[renIdx].src;
        const syncIdx = events.findIndex((e) => e.op === "fsync" && e.path === src);
        assert.ok(syncIdx >= 0 && syncIdx < renIdx, `expected fsync of staged ${name} before rename`);
      }
      if (process.platform !== "win32") {
        const lastRenIdx = events.map((e, i) => (e.op === "rename" ? i : -1)).filter((i) => i >= 0).pop();
        const dirSyncIdx = events.findIndex((e, i) => i > lastRenIdx && e.op === "fsync" && e.path === dir);
        assert.ok(dirSyncIdx > lastRenIdx, "expected fsync of tls dir after renames");
      }

      // Now trigger staged leaf rebuild (writeLeafFilesStaged) by removing server.crt.
      events.length = 0;
      rmSync(join(dir, "server.crt"));
      auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A }, { fsyncFn, renameFn });
      for (const name of ["server.key", "server.crt"]) {
        const renIdx = events.findIndex((e) => e.op === "rename" && e.dst === join(dir, name));
        assert.ok(renIdx >= 0, `expected leaf rename for ${name}`);
        const src = events[renIdx].src;
        const syncIdx = events.findIndex((e) => e.op === "fsync" && e.path === src);
        assert.ok(syncIdx >= 0 && syncIdx < renIdx, `expected fsync of staged leaf ${name} before rename`);
      }
    } finally {
      if (prev === undefined) delete process.env.VIBESQUAD_HOME;
      else process.env.VIBESQUAD_HOME = prev;
      rmSync(subHome, { recursive: true, force: true });
    }
  });
});

describe("idea-3782: expired leaf reissue and unreadable .renew-* skip", () => {
  test("L1: expired or nearly-expired leaf beside healthy CA is reissued while keeping the CA", async () => {
    const { X509Certificate } = await import("node:crypto");
    const subHome = mkdtempSync(join(tmpdir(), "vs-leaf-exp-"));
    const prev = process.env.VIBESQUAD_HOME;
    process.env.VIBESQUAD_HOME = subHome;
    try {
      const cfg = { meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A };
      const first = auth.ensureTls(cfg);
      const caBefore = Buffer.from(first.ca);
      const leafBefore = new X509Certificate(first.cert);
      const validToMs = Date.parse(leafBefore.validTo);

      // Well before expiry: leaf is kept untouched.
      const stillFresh = auth.ensureTls(cfg, { nowMs: validToMs - 60 * 24 * 60 * 60 * 1000 });
      assert.ok(stillFresh.cert.equals(first.cert), "fresh leaf should not be reissued");
      assert.ok(stillFresh.ca.equals(caBefore), "CA must stay untouched");

      // Within 30-day renewal window (nearly expired): leaf is reissued, CA is kept.
      const nearExp = auth.ensureTls(cfg, { nowMs: validToMs - 10 * 24 * 60 * 60 * 1000 });
      assert.ok(nearExp.ca.equals(caBefore), "CA must be kept on nearly-expired leaf reissue");
      assert.equal(nearExp.cert.equals(first.cert), false, "nearly-expired leaf must be reissued");
      assert.equal(new X509Certificate(nearExp.cert).verify(new X509Certificate(caBefore).publicKey), true);

      // Past expiry: leaf is reissued, CA is kept.
      const pastExp = auth.ensureTls(cfg, { nowMs: validToMs + 60_000 });
      assert.ok(pastExp.ca.equals(caBefore), "CA must be kept on expired leaf reissue");
      assert.equal(pastExp.cert.equals(nearExp.cert), false, "expired leaf must be reissued");
      assert.equal(new X509Certificate(pastExp.cert).verify(new X509Certificate(caBefore).publicKey), true);
    } finally {
      if (prev === undefined) delete process.env.VIBESQUAD_HOME;
      else process.env.VIBESQUAD_HOME = prev;
      rmSync(subHome, { recursive: true, force: true });
    }
  });

  test("L2: unreadable leftover .renew-* folder does not block startup or renewTls when live set is complete", async () => {
    if (process.platform === "win32" || process.getuid?.() === 0) return;
    const { chmodSync } = await import("node:fs");
    const subHome = mkdtempSync(join(tmpdir(), "vs-odd-renew-"));
    const prev = process.env.VIBESQUAD_HOME;
    process.env.VIBESQUAD_HOME = subHome;
    const oddStage = join(subHome, "tls", ".renew-unreadable");
    try {
      const cfg = { meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_A };
      const first = auth.ensureTls(cfg);
      mkdirSync(oddStage, { mode: 0o700 });
      writeFileSync(join(oddStage, "ca.crt"), "junk");
      chmodSync(oddStage, 0o000);

      // Startup succeeds and keeps live CA despite unreadable .renew-* folder.
      const second = auth.ensureTls(cfg);
      assert.ok(second.ca.equals(first.ca), "live CA kept despite unreadable .renew-*");

      // Explicit renewTls also succeeds.
      const info = auth.renewTls(cfg);
      assert.equal(info.exists, true);
    } finally {
      try { chmodSync(oddStage, 0o700); } catch {}
      if (prev === undefined) delete process.env.VIBESQUAD_HOME;
      else process.env.VIBESQUAD_HOME = prev;
      rmSync(subHome, { recursive: true, force: true });
    }
  });
});
