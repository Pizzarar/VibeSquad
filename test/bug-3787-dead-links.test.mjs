// Regression tests for idea-3787 (Meshnet IP coverage), idea-3784 (actually listening addresses),
// handleDesktopUpdateJson gating, and idea-3786 (pairing UI wording).
// Uses real openssl certificates generated in a temp VIBESQUAD_HOME (never touches ~/.vibesquad/tls).
// Uses RFC 5737 / RFC 6598 documentation addresses only.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { after, afterEach, beforeEach, describe, test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { transformSync } from "rolldown/utils";

const MESH_OLD = "100.64.0.10";
const MESH_NEW = "100.64.0.20";
const MESH_HOST = "fixture-pc.example";
const LAN_IP = "192.0.2.10";
const LAN_NEW = "192.0.2.20";

const baseHome = mkdtempSync(join(tmpdir(), "vs-bug-3787-base-"));
process.env.VIBESQUAD_HOME = baseHome;
process.env.PASEO_HOME = join(baseHome, "paseo");
process.env.PASEO_DAEMON = "127.0.0.1:1";
writeFileSync(join(baseHome, "teams.json"), JSON.stringify({ teams: [] }));
const auth = await import("../server/auth.mjs");
const api = await import("../server/vibesquad-api.mjs");
const { formatLanCertNotice, lanCertHeading } = await import("../src/phonePairLogic.ts");

auth.setNetInterfacesForTest({
  lo: [{ address: "127.0.0.1", family: "IPv4", internal: true, netmask: "255.0.0.0", mac: "00:00:00:00:00:00" }],
});

// Transpile PairDeviceModal.tsx standalone (same seam as test/lan-pair-honest.test.mjs).
const modDir = mkdtempSync(join(tmpdir(), "vs-bug-3787-modal-"));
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

after(() => {
  auth.resetTlsCacheForTest();
  rmSync(modDir, { recursive: true, force: true });
  rmSync(baseHome, { recursive: true, force: true });
});

let home;
const savedEnv = {};
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "vs-bug-3787-"));
  writeFileSync(join(home, "teams.json"), JSON.stringify({ teams: [] }));
  for (const k of ["VIBESQUAD_HOME", "VIBESQUAD_MESHNET_IP", "VIBESQUAD_MESHNET_HOST", "VIBESQUAD_LAN_IP", "VIBESQUAD_PORT"]) {
    savedEnv[k] = process.env[k];
  }
  process.env.VIBESQUAD_HOME = home;
  process.env.VIBESQUAD_PORT = "4180";
  auth.resetTlsCacheForTest();
});
afterEach(() => {
  auth.setRelayStatusProvider(null);
  auth.burnAllPairCodes();
  auth.resetTlsCacheForTest();
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(home, { recursive: true, force: true });
});

const setNetEnv = ({ meshnetIp, meshnetHost = MESH_HOST, lanIp }) => {
  if (!meshnetIp) delete process.env.VIBESQUAD_MESHNET_IP;
  else process.env.VIBESQUAD_MESHNET_IP = meshnetIp;
  if (!meshnetHost) delete process.env.VIBESQUAD_MESHNET_HOST;
  else process.env.VIBESQUAD_MESHNET_HOST = meshnetHost;
  if (!lanIp) delete process.env.VIBESQUAD_LAN_IP;
  else process.env.VIBESQUAD_LAN_IP = lanIp;
};

function fakeRes() {
  return {
    statusCode: 200,
    headers: {},
    body: "",
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    getHeader(k) { return this.headers[k.toLowerCase()]; },
    end(b) { this.body += b ?? ""; },
    json() { return JSON.parse(this.body); },
  };
}

const localReq = (url = "/__vibesquad/pair/start", method = "POST") => ({
  url,
  method,
  headers: { host: "127.0.0.1:4180", "x-vibesquad-token": auth.getLocalToken() },
  socket: { remoteAddress: "127.0.0.1", localAddress: "127.0.0.1", localPort: 4180 },
});

const callPairStart = async (body = null) => {
  const res = fakeRes();
  await auth.handlePairStart(localReq(), res, body ? async () => body : undefined);
  return { status: res.statusCode, body: res.json() };
};

const callDevices = () => {
  const res = fakeRes();
  auth.handleDevices(localReq("/__vibesquad/devices", "GET"), res);
  return { status: res.statusCode, body: res.json() };
};

const setupMeshnetChanged = ({ lanIp = "" } = {}) => {
  // Initial CA + leaf covers MESH_OLD (and LAN_IP).
  auth.ensureTls({ meshnetIp: MESH_OLD, meshnetHost: MESH_HOST, lanIp: LAN_IP });
  // Simulate Meshnet IP change: ensureTls deliberately keeps the main CA and old leaf.
  auth.ensureTls({ meshnetIp: MESH_NEW, meshnetHost: MESH_HOST, lanIp: LAN_IP });
  setNetEnv({ meshnetIp: MESH_NEW, meshnetHost: MESH_HOST, lanIp });
  auth.resetTlsCacheForTest();
};

const setupFirstMeshnet = ({ liveLanIp = LAN_IP, storedLanIp = LAN_IP } = {}) => {
  // Initial boot: LAN-only CA (meta.ca.ip and meta.ca.host empty).
  setNetEnv({ meshnetIp: "", meshnetHost: "", lanIp: storedLanIp });
  auth.getTls();
  // Meshnet is turned on AFTER startup; running server still has tlsCache from boot.
  setNetEnv({ meshnetIp: MESH_NEW, meshnetHost: MESH_HOST, lanIp: liveLanIp });
};

const setupRelay = () => {
  auth.setRelayStatusProvider(() => ({
    endpoint: "wss://relay.example/ws",
    hostId: "c29tZS1yZWxheS1ob3N0LWlkLTEyMzQ1Ng",
    pub: Buffer.alloc(32, 0x43).toString("base64"),
    running: true,
    connected: true,
  }));
};

describe("idea-3787: Meshnet IP coverage against served leaf", () => {
  test("when Meshnet IP changed and no LAN IP: pair/start returns 503 with no code minted and true owner guidance", async () => {
    setupMeshnetChanged({ lanIp: "" });

    const r = await callPairStart();
    assert.equal(r.status, 503, `expected 503 when Meshnet IP uncovered and no LAN, got ${r.status}`);
    assert.equal(r.body.code, undefined, "must not mint a pair code on 503");
    assert.equal(r.body.lanCertAction, "meshnet-ip-changed");
    assert.match(r.body.lanCertNextStep ?? "", /Meshnet address changed/i);
    assert.match(r.body.lanCertNextStep ?? "", /won't work/i);
    assert.match(r.body.lanCertNextStep ?? "", /vs tls renew/i);
    assert.match(r.body.lanCertNextStep ?? "", /restart VibeSquad/i);
    assert.match(r.body.lanCertNextStep ?? "", /pair .*again/i);
    assert.doesNotMatch(r.body.lanCertNextStep ?? "", /`/, "no raw backticks in guidance");
    assert.doesNotMatch(r.body.lanCertNextStep ?? "", /100\.64\.0\.(10|20)/, "no raw Meshnet IP leaked");
    assert.ok(!String(r.body.lanCertNextStep ?? "").includes(home), "no filesystem path leaked");
    assert.equal(r.body.meshnetIp, undefined);
    assert.equal(r.body.caHttpUrl, undefined);
    assert.equal(r.body.desktopSetupHttpUrl, undefined);
    assert.equal(r.body.androidApkHttpUrl, undefined);
  });

  test("when Meshnet IP changed and LAN IP IS covered: offers home Wi-Fi only, no Meshnet links/QR/CA/installer/APK", async () => {
    setupMeshnetChanged({ lanIp: LAN_IP });

    const r = await callPairStart();
    assert.equal(r.status, 200);
    // Meshnet must be completely suppressed.
    assert.equal(r.body.meshnetIp, null);
    assert.equal(r.body.meshnetHost, "");
    assert.equal(r.body.caHttpUrl, null);
    assert.equal(r.body.desktopSetupHttpUrl, null);
    assert.equal(r.body.androidApkHttpUrl, null);
    // Home Wi-Fi must still be offered.
    assert.equal(r.body.lanCertCovered, true);
    assert.match(r.body.lanPairUrl ?? "", new RegExp(`^https://${LAN_IP.replace(/\./g, "\\.")}:4180/pair\\?code=`));
    assert.match(r.body.pairUrl ?? "", new RegExp(`^https://${LAN_IP.replace(/\./g, "\\.")}:4180/pair\\?code=`));
    assert.match(r.body.pairIpUrl ?? "", new RegExp(`^https://${LAN_IP.replace(/\./g, "\\.")}:4180/pair\\?code=`));
    assert.equal(r.body.lanCaUrl, `http://${LAN_IP}:4180/ca.crt`);
    assert.equal(r.body.lanDesktopInstallerUrl, `https://${LAN_IP}:4180/VibeSquad-setup.exe`);
    assert.equal(r.body.lanAndroidApkUrl, `http://${LAN_IP}:4180/VibeSquad.apk`);
    assert.ok(r.body.lanQrSvg);
    assert.equal(r.body.lanCertAction, "meshnet-ip-changed");
    assert.match(r.body.lanCertNextStep ?? "", /Meshnet address changed/i);
    assert.match(r.body.lanCertNextStep ?? "", /vs tls renew/i);

    // /devices matches the same rule.
    const dev = callDevices();
    assert.equal(dev.status, 200);
    assert.equal(dev.body.meshnetIp, null);
    assert.equal(dev.body.meshnetHost, "");
    assert.equal(dev.body.caHttpUrl, null);
    assert.equal(dev.body.desktopSetupHttpUrl, null);
    assert.equal(dev.body.androidApkHttpUrl, null);
    assert.equal(dev.body.lanHttpsUrl, `https://${LAN_IP}:4180`);
    assert.equal(dev.body.lanCertAction, "meshnet-ip-changed");

    // /api/auth/status hides Meshnet URLs and leaks NO owner-only advice or old IP.
    const st = auth.getAuthStatus();
    assert.equal(st.meshnetHttpsUrl, null);
    assert.equal(st.caHttpUrl, `http://${LAN_IP}:4180/ca.crt`);
    assert.equal(st.desktopSetupHttpUrl, `https://${LAN_IP}:4180/VibeSquad-setup.exe`);
    assert.equal("lanCertAction" in st, false);
    assert.equal("lanCertNextStep" in st, false);
  });

  test("when Meshnet IP changed and relay IS running: offers relay with no Meshnet links and true guidance", async () => {
    setupMeshnetChanged({ lanIp: "" });
    auth.setRelayStatusProvider(() => ({
      endpoint: "wss://relay.example/ws",
      hostId: "c29tZS1yZWxheS1ob3N0LWlkLTEyMzQ1Ng",
      pub: Buffer.alloc(32, 0x43).toString("base64"),
      running: true,
      connected: true,
    }));

    const r = await callPairStart();
    assert.equal(r.status, 200);
    assert.ok(r.body.relay?.link, "relay link must still be offered");
    assert.equal(r.body.meshnetIp, null);
    assert.equal(r.body.meshnetHost, "");
    assert.equal(r.body.pairUrl, null);
    assert.equal(r.body.pairIpUrl, null);
    assert.equal(r.body.qrSvg, null);
    assert.equal(r.body.qrSvgIp, null);
    assert.equal(r.body.caHttpUrl, null);
    assert.equal(r.body.desktopSetupHttpUrl, null);
    assert.equal(r.body.androidApkHttpUrl, null);
    assert.equal(r.body.lanCertAction, "meshnet-ip-changed");
    assert.match(r.body.lanCertNextStep ?? "", /relay link below/i);
  });

  test("non-owner scopes do not receive owner-only meshnet-ip-changed advice", async () => {
    setupMeshnetChanged({ lanIp: LAN_IP });
    for (const scope of [{ role: "bug-tester", allowedTeams: ["efi"] }, { role: "owner-playtest" }]) {
      const r = await callPairStart(scope);
      assert.equal(r.status, 200);
      assert.equal(r.body.meshnetIp, null);
      assert.equal("lanCertAction" in r.body, false);
      assert.equal("lanCertNextStep" in r.body, false);
    }
  });

  test("PairDeviceModal shows meshnet-ip-changed notice when Meshnet IP changed even while Home Wi-Fi works", async () => {
    setupMeshnetChanged({ lanIp: LAN_IP });
    const r = await callPairStart();
    assert.equal(r.status, 200);
    const html = renderModal(r.body, "owner", "lan");
    assert.match(html, /data-testid="pair-lan-unavailable"/);
    assert.match(html, /pair-lan-unavailable is-info/);
    assert.match(html, /Meshnet address changed · Home Wi-Fi works/);
    assert.match(html, /data-testid="pair-lan-command-lead"><b>Pairing works now\.<\/b>/);
    assert.match(html, /To fix Meshnet later:/);
    assert.match(html, /Run this command in a terminal on this PC, then restart VibeSquad:/);
    assert.match(html, /data-testid="pair-lan-command">vs tls renew<\/code>/);
    assert.match(html, /data-testid="pair-lan-command-copy"/);
    assert.match(html, /Phones already paired will need to pair again after the restart\./);
    assert.doesNotMatch(html, /100\.64\.0\.(10|20)/);
    assert.doesNotMatch(html, /`vs tls renew`/);
    assert.equal(formatLanCertNotice({ lanCertAction: "meshnet-ip-changed", hasMeshnet: false, hasRelay: false, surface: "phone" }).includes("this PC"), false);
  });

  test("first Meshnet with Home Wi-Fi working: returns meshnet-new, neutral notice, heading 'MESHNET NOT READY YET', no 'changed' or 'vs tls renew'", async () => {
    setupFirstMeshnet({ liveLanIp: LAN_IP, storedLanIp: LAN_IP });

    const r = await callPairStart();
    assert.equal(r.status, 200);
    assert.equal(r.body.meshnetIp, null);
    assert.equal(r.body.meshnetHost, "");
    assert.equal(r.body.caHttpUrl, null);
    assert.ok(r.body.lanPairUrl);
    assert.equal(r.body.lanCertAction, "meshnet-new");
    const step = r.body.lanCertNextStep ?? "";
    assert.match(step, /Meshnet pairing starts after VibeSquad is restarted on this PC/i);
    assert.match(step, /Phones already paired will need to pair again after the restart\./);
    assert.match(step, /Use Home Wi-Fi for now/i);
    assert.doesNotMatch(step, /changed/i);
    assert.doesNotMatch(step, /vs tls renew/i);
    assert.doesNotMatch(step, /`/);
    assert.doesNotMatch(step, /100\.64\.0\.(10|20)/);

    const dev = callDevices();
    assert.equal(dev.status, 200);
    assert.equal(dev.body.lanCertAction, "meshnet-new");

    const html = renderModal(r.body, "owner", "lan");
    assert.equal((html.match(/data-testid="pair-lan-unavailable"/g) ?? []).length, 1);
    assert.match(html, /pair-lan-unavailable is-info/);
    assert.match(html, /Meshnet needs a restart · Home Wi-Fi works/);
    assert.match(html, /Phones already paired will need to pair again after the restart\./);
    assert.doesNotMatch(html, /vs tls renew/i);
    assert.doesNotMatch(html, /changed/i);
    assert.doesNotMatch(html, /`/);

    // Unauthenticated status leaks no owner-only advice.
    const st = auth.getAuthStatus();
    assert.equal(st.meshnetHttpsUrl, null);
    assert.equal("lanCertAction" in st, false);
    assert.equal("lanCertNextStep" in st, false);
  });

  test("first Meshnet with relay only: returns meshnet-new, neutral notice pointing at relay, heading 'MESHNET NOT READY YET'", async () => {
    setupFirstMeshnet({ liveLanIp: "", storedLanIp: LAN_IP });
    setupRelay();

    const r = await callPairStart();
    assert.equal(r.status, 200);
    assert.ok(r.body.relay?.link);
    assert.equal(r.body.meshnetIp, null);
    assert.equal(r.body.lanCertAction, "meshnet-new");
    const step = r.body.lanCertNextStep ?? "";
    assert.match(step, /Meshnet pairing starts after VibeSquad is restarted on this PC/i);
    assert.match(step, /relay link below for now/i);
    assert.doesNotMatch(step, /changed/i);
    assert.doesNotMatch(step, /vs tls renew/i);

    const html = renderModal(r.body, "owner", "meshnet");
    assert.equal((html.match(/data-testid="pair-lan-unavailable"/g) ?? []).length, 1);
    assert.match(html, /pair-lan-unavailable is-info/);
    assert.match(html, /Meshnet needs a restart · Relay works/);
  });

  test("first Meshnet with nothing working: returns 503 with meshnet-new, no code minted, heading 'PHONE PAIRING UNAVAILABLE'", async () => {
    setupFirstMeshnet({ liveLanIp: "", storedLanIp: LAN_IP });

    const r = await callPairStart();
    assert.equal(r.status, 503);
    assert.equal(r.body.code, undefined, "must not mint a pair code on 503");
    assert.equal(r.body.lanCertAction, "meshnet-new");
    const step = r.body.lanCertNextStep ?? "";
    assert.match(step, /Meshnet pairing starts after VibeSquad is restarted on this PC/i);
    assert.match(step, /Phones already paired will need to pair again after the restart\./);
    assert.doesNotMatch(step, /changed/i);
    assert.doesNotMatch(step, /vs tls renew/i);
    assert.doesNotMatch(step, /`/);

    const html = renderModal({
      ...r.body,
      code: "",
      pairUrl: null,
      pairIpUrl: null,
      meshnetHost: "",
      meshnetIp: "",
      caHttpUrl: null,
      caFingerprint: { full: null, short: null },
      expiresAt: Date.now() + 300_000,
      qrSvg: null,
      qrSvgIp: null,
    });
    assert.equal((html.match(/data-testid="pair-lan-unavailable"/g) ?? []).length, 1);
    assert.doesNotMatch(html, /pair-lan-unavailable is-info/);
    assert.match(html, /PHONE PAIRING UNAVAILABLE/);
  });

  test("first Meshnet when stored LAN IP also changed still returns meshnet-new (not meshnet-ip-changed)", async () => {
    setupFirstMeshnet({ liveLanIp: LAN_NEW, storedLanIp: LAN_IP });
    const r = await callPairStart();
    assert.equal(r.status, 503);
    assert.equal(r.body.code, undefined);
    assert.equal(r.body.lanCertAction, "meshnet-new");
    assert.doesNotMatch(r.body.lanCertNextStep ?? "", /changed/i);
    assert.doesNotMatch(r.body.lanCertNextStep ?? "", /vs tls renew/i);
  });

  test("ensureTls replaces a LAN-only CA with a Meshnet CA on the next start", () => {
    setupFirstMeshnet({ liveLanIp: LAN_IP, storedLanIp: LAN_IP });
    const beforeFp = auth.caFingerprint().full;
    const beforeMeta = JSON.parse(readFileSync(join(home, "tls", "meta.json"), "utf8"));
    assert.equal(beforeMeta.ca.ip, "");
    assert.equal(beforeMeta.ca.host, "");
    assert.equal(auth.meshnetCertCoverage(MESH_NEW).covered, false);

    // Next start runs ensureTls with the same TLS directory and live Meshnet address.
    const rotated = auth.ensureTls({ meshnetIp: MESH_NEW, meshnetHost: MESH_HOST, lanIp: LAN_IP });
    const afterFp = auth.caFingerprint().full;
    const afterMeta = JSON.parse(readFileSync(join(home, "tls", "meta.json"), "utf8"));
    assert.notEqual(afterFp, beforeFp, "LAN-only CA must be replaced with a new Meshnet CA");
    assert.equal(afterMeta.ca.ip, MESH_NEW);
    assert.equal(afterMeta.ca.host, MESH_HOST);
    assert.equal(afterMeta.ca.lanIp, LAN_IP);
    assert.equal(auth.meshnetCertCoverage(MESH_NEW, { certPem: rotated.cert }).covered, true);
    assert.equal(auth.lanCertCoverage(LAN_IP, MESH_NEW, { certPem: rotated.cert }).covered, true);

    // Following start keeps the new Meshnet CA.
    auth.ensureTls({ meshnetIp: MESH_NEW, meshnetHost: MESH_HOST, lanIp: LAN_IP });
    assert.equal(auth.caFingerprint().full, afterFp);
  });

  test("unknown mode (missing, unreadable, or ambiguous meta.json): returns meshnet-uncovered, never claims 'changed'", async () => {
    for (const corrupt of ["missing", "invalid-json", "ambiguous"]) {
      auth.resetTlsCacheForTest();
      const subHome = mkdtempSync(join(tmpdir(), "vs-bug-3787-unk-"));
      process.env.VIBESQUAD_HOME = subHome;
      try {
        setNetEnv({ meshnetIp: MESH_OLD, meshnetHost: MESH_HOST, lanIp: LAN_IP });
        auth.getTls();
        setNetEnv({ meshnetIp: MESH_NEW, meshnetHost: MESH_HOST, lanIp: LAN_IP });
        const metaFile = join(subHome, "tls", "meta.json");
        if (corrupt === "missing") rmSync(metaFile, { force: true });
        else if (corrupt === "invalid-json") writeFileSync(metaFile, "{not valid json", "utf8");
        else {
          const meta = JSON.parse(readFileSync(metaFile, "utf8"));
          meta.ca.ambiguous = true;
          writeFileSync(metaFile, JSON.stringify(meta), "utf8");
        }

        const r = await callPairStart();
        assert.equal(r.status, 200, corrupt);
        assert.equal(r.body.meshnetIp, null, corrupt);
        assert.equal(r.body.lanCertAction, "meshnet-uncovered", corrupt);
        const step = r.body.lanCertNextStep ?? "";
        assert.doesNotMatch(step, /changed/i, corrupt);
        assert.match(step, /doesn't cover its Meshnet address/i, corrupt);
        assert.match(step, /Run this command in a terminal on this PC, then restart VibeSquad: vs tls renew\./, corrupt);
        assert.match(step, /Restart VibeSquad/i, corrupt);
        assert.match(step, /vs tls renew/i, corrupt);
        assert.match(step, /Phones already paired will need to pair again after the restart\./, corrupt);
        assert.doesNotMatch(step, /`/, corrupt);

        const html = renderModal(r.body, "owner", "lan");
        assert.equal((html.match(/data-testid="pair-lan-unavailable"/g) ?? []).length, 1, corrupt);
        assert.match(html, /pair-lan-unavailable is-info/, corrupt);
        assert.match(html, /Meshnet needs renewal · Home Wi-Fi works/, corrupt);
        assert.doesNotMatch(html, /if this message stays/i, corrupt);
        assert.match(html, /data-testid="pair-lan-command">vs tls renew<\/code>/, corrupt);
        assert.match(html, /data-testid="pair-lan-command-copy"/, corrupt);

        // No LAN -> 503 with no code minted.
        setNetEnv({ meshnetIp: MESH_NEW, meshnetHost: MESH_HOST, lanIp: "" });
        const r503 = await callPairStart();
        assert.equal(r503.status, 503, corrupt);
        assert.equal(r503.body.code, undefined, corrupt);
        assert.equal(r503.body.lanCertAction, "meshnet-uncovered", corrupt);
        assert.doesNotMatch(r503.body.lanCertNextStep ?? "", /changed/i, corrupt);
      } finally {
        process.env.VIBESQUAD_HOME = home;
        rmSync(subHome, { recursive: true, force: true });
      }
    }
  });

  test("meshnetCertCoverage reason is neutral and does not claim Meshnet address changed", () => {
    setupFirstMeshnet({ liveLanIp: LAN_IP, storedLanIp: LAN_IP });
    const cov = auth.meshnetCertCoverage(MESH_NEW);
    assert.equal(cov.covered, false);
    assert.match(cov.reason ?? "", /doesn't cover this PC's Meshnet address/i);
    assert.doesNotMatch(cov.reason ?? "", /changed/i);
  });

  test("formatLanCertNotice covers both surfaces for meshnet-new and meshnet-uncovered", () => {
    for (const hasLan of [false, true]) {
      for (const hasRelay of [false, true]) {
        for (const surface of ["modal", "phone"]) {
          const retryLabel = hasRelay ? "New code" : "Pair another device";
          const mNew = formatLanCertNotice({ lanCertAction: "meshnet-new", hasMeshnet: false, hasLan, hasRelay, surface, retryLabel });
          assert.doesNotMatch(mNew, /changed/i);
          assert.doesNotMatch(mNew, /vs tls renew/i);
          assert.doesNotMatch(mNew, /`/);
          assert.equal((mNew.match(/Phones already paired will need to pair again after the restart\./g) ?? []).length, 1);
          assert.match(mNew, /restart/i);
          if (hasLan && hasRelay) assert.match(mNew, /Use Home Wi-Fi or the relay link below for now\./);
          else if (hasLan) assert.match(mNew, /Use Home Wi-Fi for now\./);
          else if (hasRelay) assert.match(mNew, /Use the relay link below for now\./);
          if (surface === "phone") {
            assert.match(mNew, /on your PC/i);
            assert.doesNotMatch(mNew, /\bthis PC\b/i);
          }

          const mUnk = formatLanCertNotice({ lanCertAction: "meshnet-uncovered", hasMeshnet: false, hasLan, hasRelay, surface, retryLabel });
          assert.doesNotMatch(mUnk, /changed/i);
          assert.doesNotMatch(mUnk, /`/);
          assert.doesNotMatch(mUnk, /if this message stays/i);
          assert.match(mUnk, /doesn't cover its Meshnet address/i);
          assert.match(mUnk, /in a terminal on (?:this|your) PC/i);
          assert.match(mUnk, /restart VibeSquad/i);
          assert.match(mUnk, /vs tls renew/i);
          assert.equal((mUnk.match(/Phones already paired will need to pair again after the restart\./g) ?? []).length, 1);
          if (hasLan && hasRelay) assert.match(mUnk, /Use Home Wi-Fi or the relay link below for now\./);
          else if (hasLan) assert.match(mUnk, /Use Home Wi-Fi for now\./);
          else if (hasRelay) assert.match(mUnk, /Use the relay link below for now\./);
          if (surface === "phone") {
            assert.doesNotMatch(mUnk, /\bthis PC\b/i);
          }
        }
      }
    }
  });

  test("ca-key-problem, restart-listener and lan-off stay ahead of meshnet-new and meshnet-uncovered", async () => {
    // 1. lan-off ahead of meshnet-new.
    setupFirstMeshnet({ liveLanIp: LAN_IP, storedLanIp: LAN_IP });
    auth.setLanListeningState({ enabled: false });
    const lanOffRes = await callPairStart();
    assert.equal(lanOffRes.status, 503);
    assert.equal(lanOffRes.body.lanCertAction, "lan-off");
    assert.equal(lanOffRes.body.code, undefined);

    // 2. ca-key-problem ahead of meshnet-new.
    auth.setLanListeningState(null);
    rmSync(join(home, "tls", "ca.key"), { force: true });
    const badKeyRes = await callPairStart();
    assert.equal(badKeyRes.status, 200);
    assert.equal(badKeyRes.body.lanCertAction, "ca-key-problem");

    // 3. restart-listener (listener down, valid files on disk) ahead of meshnet-uncovered.
    auth.resetTlsCacheForTest();
    const subHome = mkdtempSync(join(tmpdir(), "vs-bug-3787-prec-"));
    process.env.VIBESQUAD_HOME = subHome;
    try {
      auth.ensureTls({ meshnetIp: MESH_OLD, meshnetHost: MESH_HOST, lanIp: LAN_IP });
      setNetEnv({ meshnetIp: MESH_NEW, meshnetHost: MESH_HOST, lanIp: "" });
      rmSync(join(subHome, "tls", "meta.json"), { force: true });
      auth.resetTlsCacheForTest();
      auth.setLanTlsRefused(new Error("listener failed"));
      const refusedRes = await callPairStart();
      assert.equal(refusedRes.status, 503);
      assert.equal(refusedRes.body.lanCertAction, "restart-listener");
      assert.equal(refusedRes.body.code, undefined);
    } finally {
      process.env.VIBESQUAD_HOME = home;
      rmSync(subHome, { recursive: true, force: true });
    }
  });
});

describe("idea-3784: actually listening direct addresses", () => {
  test("listening unknown (serve.mjs never reported) keeps today's behaviour", async () => {
    auth.ensureTls({ meshnetIp: MESH_OLD, meshnetHost: MESH_HOST, lanIp: LAN_IP });
    setNetEnv({ meshnetIp: MESH_OLD, meshnetHost: MESH_HOST, lanIp: LAN_IP });
    auth.resetTlsCacheForTest();

    const ps = await callPairStart();
    assert.equal(ps.status, 200);
    assert.equal(ps.body.meshnetIp, MESH_OLD);
    assert.equal(ps.body.lanCertCovered, true);
    assert.ok(ps.body.lanPairUrl);
    const st = auth.getAuthStatus();
    assert.equal(st.lanHttpsUrl, `https://${LAN_IP}:4180`);
    assert.equal(st.meshnetHttpsUrl, `https://${MESH_HOST}:4180`);
  });

  test("bind error: covered IP without mux.listen callback is not offered; next step says restart VibeSquad", async () => {
    auth.ensureTls({ meshnetIp: MESH_OLD, meshnetHost: MESH_HOST, lanIp: LAN_IP });
    setNetEnv({ meshnetIp: MESH_OLD, meshnetHost: MESH_HOST, lanIp: LAN_IP });
    auth.resetTlsCacheForTest();

    const gen = auth.setLanListeningState({ enabled: true });
    // Simulate mux bind error before listen callback fires.
    auth.dropLanIpListening(LAN_IP, { id: "mux-lan" }, gen);
    auth.dropLanIpListening(MESH_OLD, { id: "mux-mesh" }, gen);

    const ps = await callPairStart();
    assert.equal(ps.status, 503);
    assert.equal(ps.body.code, undefined, "no pair code minted on 503");
    assert.equal(ps.body.lanCertAction, "restart-listener");
    assert.match(ps.body.lanCertNextStep ?? "", /restart VibeSquad/i);
    assert.doesNotMatch(ps.body.lanCertNextStep ?? "", /pair .*again/i);

    const dev = callDevices();
    assert.equal(dev.status, 200);
    assert.equal(dev.body.lanHttpsUrl, null);
    assert.equal(dev.body.meshnetIp, null);
    assert.equal(dev.body.caHttpUrl, null);
    assert.equal(dev.body.desktopSetupHttpUrl, null);
    assert.equal(dev.body.androidApkHttpUrl, null);
    assert.equal(dev.body.lanCertAction, "restart-listener");

    const st = auth.getAuthStatus();
    assert.equal(st.lanHttpsUrl, null);
    assert.equal(st.meshnetHttpsUrl, null);
    assert.equal(st.caHttpUrl, null);
    assert.equal(st.desktopSetupHttpUrl, null);
    assert.equal("lanCertAction" in st, false);
    assert.equal("lanCertNextStep" in st, false);
  });

  test("Meshnet turned on after start: offers listening Home Wi-Fi only and tells owner to restart VibeSquad", async () => {
    const tls = auth.ensureTls({ meshnetIp: MESH_OLD, meshnetHost: MESH_HOST, lanIp: LAN_IP });
    setNetEnv({ meshnetIp: MESH_OLD, meshnetHost: MESH_HOST, lanIp: LAN_IP });
    auth.resetTlsCacheForTest();

    const gen = auth.setLanListeningState({ enabled: true });
    // Only Home Wi-Fi was listening at startup; Meshnet came up afterwards.
    auth.recordLanIpListening(LAN_IP, { id: "mux-lan" }, gen, tls.ca);

    const ps = await callPairStart();
    assert.equal(ps.status, 200);
    assert.equal(ps.body.meshnetIp, null);
    assert.equal(ps.body.meshnetHost, "");
    assert.equal(ps.body.caHttpUrl, null);
    assert.equal(ps.body.desktopSetupHttpUrl, null);
    assert.equal(ps.body.androidApkHttpUrl, null);
    assert.ok(ps.body.lanPairUrl);
    assert.match(ps.body.pairUrl ?? "", new RegExp(`^https://${LAN_IP.replace(/\./g, "\\.")}:4180/pair\\?code=`));
    assert.equal(ps.body.lanCertAction, "restart-listener");
    assert.match(ps.body.lanCertNextStep ?? "", /restart VibeSquad/i);
    assert.match(ps.body.lanCertNextStep ?? "", /Home Wi-Fi/i);

    const st = auth.getAuthStatus();
    assert.equal(st.meshnetHttpsUrl, null);
    assert.equal(st.lanHttpsUrl, `https://${LAN_IP}:4180`);
  });

  test("Wi-Fi up after start: empty listener set offers no dead LAN link and says restart VibeSquad", async () => {
    auth.ensureTls({ meshnetIp: "", meshnetHost: "", lanIp: LAN_IP });
    setNetEnv({ meshnetIp: "", meshnetHost: "", lanIp: LAN_IP });
    auth.resetTlsCacheForTest();

    auth.setLanListeningState({ enabled: true }); // started before Wi-Fi was up

    const ps = await callPairStart();
    assert.equal(ps.status, 503);
    assert.equal(ps.body.code, undefined);
    assert.equal(ps.body.lanCertAction, "restart-listener");
    assert.match(ps.body.lanCertNextStep ?? "", /restart VibeSquad/i);

    const st = auth.getAuthStatus();
    assert.equal(st.lanHttpsUrl, null);
    assert.equal(st.lanCaUrl, null);
    assert.equal(st.lanDesktopInstallerUrl, null);
  });

  test("LAN off in Settings: offers no direct links and tells owner to turn on the real Settings label", async () => {
    auth.ensureTls({ meshnetIp: MESH_OLD, meshnetHost: MESH_HOST, lanIp: LAN_IP });
    setNetEnv({ meshnetIp: MESH_OLD, meshnetHost: MESH_HOST, lanIp: LAN_IP });
    auth.resetTlsCacheForTest();

    auth.setLanListeningState({ enabled: false });

    const ps = await callPairStart();
    assert.equal(ps.status, 503);
    assert.equal(ps.body.code, undefined);
    assert.equal(ps.body.lanCertAction, "lan-off");
    assert.match(ps.body.lanCertNextStep ?? "", /Settings/i);
    assert.match(ps.body.lanCertNextStep ?? "", /Allow other devices \(Home LAN \/ Meshnet\)/);
    assert.doesNotMatch(ps.body.lanCertNextStep ?? "", /restart/i);

    const dev = callDevices();
    assert.equal(dev.body.lanHttpsUrl, null);
    assert.equal(dev.body.meshnetIp, null);
    assert.equal(dev.body.lanCertAction, "lan-off");

    const st = auth.getAuthStatus();
    assert.equal(st.lanHttpsUrl, null);
    assert.equal(st.meshnetHttpsUrl, null);
    assert.equal("lanCertAction" in st, false);
    assert.equal("lanCertNextStep" in st, false);

    // Non-owner scopes do not receive lanCertAction or lanCertNextStep.
    for (const scope of [{ role: "bug-tester", allowedTeams: ["efi"] }, { role: "owner-playtest" }]) {
      const r = await callPairStart(scope);
      assert.equal(r.status, 503);
      assert.equal("lanCertAction" in r.body, false);
      assert.equal("lanCertNextStep" in r.body, false);
    }
  });

  test("late event from an old mux cannot add or remove an address owned by a new mux", () => {
    const oldMux = { id: "old-mux" };
    const newMux = { id: "new-mux" };

    const gen1 = auth.setLanListeningState({ enabled: true });
    assert.equal(auth.recordLanIpListening(LAN_IP, oldMux, gen1), true);
    assert.equal(auth.isIpListening(LAN_IP), true);

    // Replace listeners: new generation owns LAN_IP with newMux.
    const gen2 = auth.setLanListeningState({ enabled: true });
    assert.equal(auth.isIpListening(LAN_IP), false, "replacing listeners drops old entries until new mux listens");
    assert.equal(auth.recordLanIpListening(LAN_IP, newMux, gen2), true);
    assert.equal(auth.isIpListening(LAN_IP), true);

    // Late close/error/listen from oldMux must have zero effect.
    assert.equal(auth.dropLanIpListening(LAN_IP, oldMux, gen1), false);
    assert.equal(auth.dropLanIpListening(LAN_IP, oldMux), false);
    assert.equal(auth.recordLanIpListening(MESH_OLD, oldMux, gen1), false);
    assert.equal(auth.isIpListening(LAN_IP), true, "new mux ownership must survive old mux close");
    assert.equal(auth.isIpListening(MESH_OLD), false, "old mux late listen must not add address");

    // Current owner dropping removes the address.
    assert.equal(auth.dropLanIpListening(LAN_IP, newMux, gen2), true);
    assert.equal(auth.isIpListening(LAN_IP), false);
  });

  test("turn-on-meshnet advice says a restart is also needed", () => {
    const modalNoRelay = formatLanCertNotice({ lanCertAction: "turn-on-meshnet", hasMeshnet: false, hasRelay: false, surface: "modal" });
    const modalRelay = formatLanCertNotice({ lanCertAction: "turn-on-meshnet", hasMeshnet: false, hasRelay: true, surface: "modal" });
    const phoneNoRelay = formatLanCertNotice({ lanCertAction: "turn-on-meshnet", hasMeshnet: false, hasRelay: false, surface: "phone", retryLabel: "New code" });
    for (const msg of [modalNoRelay, modalRelay, phoneNoRelay]) {
      assert.match(msg, /NordVPN Meshnet/i);
      assert.match(msg, /restart VibeSquad/i);
    }
  });

  test("server buildLanCertNextStep matches window formatLanCertNotice across all lanCertAction states", () => {
    const actions = [
      "starting",
      "lan-off",
      "turn-on-meshnet",
      "meshnet-ip-changed",
      "meshnet-new",
      "meshnet-uncovered",
      "lan-uncovered",
      "restart",
      "restart-listener",
      "ca-key-problem",
      "unverified",
    ];
    assert.equal(auth.buildLanCertNextStep({ action: null }), null);
    for (const action of actions) {
      for (const hasMeshnet of [false, true]) {
        for (const hasLan of [false, true]) {
          for (const hasRelay of [false, true]) {
            for (const tlsRefused of [false, true]) {
              for (const caMismatch of action === "restart-listener" ? [false, true] : [false]) {
                const label = `action=${action} hasMeshnet=${hasMeshnet} hasLan=${hasLan} hasRelay=${hasRelay} tlsRefused=${tlsRefused} caMismatch=${caMismatch}`;
                const serverText = auth.buildLanCertNextStep({ action, hasMeshnet, hasLan, hasRelay, tlsRefused, caMismatch });
                const windowText = formatLanCertNotice({
                  lanCertAction: action,
                  hasMeshnet,
                  hasLan,
                  hasRelay,
                  directRefused: tlsRefused,
                  caMismatch,
                  surface: "modal",
                });
                assert.equal(serverText, windowText, label);
              }
            }
          }
        }
      }
    }
  });

  test("semantic checks: notice never calls a working path unavailable, never points to a down path, and always names needed restart/commands", () => {
    const actions = [
      "starting",
      "lan-off",
      "turn-on-meshnet",
      "meshnet-ip-changed",
      "meshnet-new",
      "meshnet-uncovered",
      "lan-uncovered",
      "restart",
      "restart-listener",
      "ca-key-problem",
      "unverified",
    ];
    // Combinations the server can never produce are skipped here (parity test above still covers every tuple):
    // - lan-off: direct pairing is disabled so neither LAN nor Meshnet works.
    // - starting: listeners have not finished binding yet so neither LAN nor Meshnet works.
    // - tlsRefused=true on ca-key-problem / unverified: TLS setup failed so no direct listener works.
    // - turn-on-meshnet / meshnet-ip-changed / meshnet-new / meshnet-uncovered: Meshnet is off or uncovered.
    // - turn-on-meshnet / unverified / lan-uncovered: Home Wi-Fi is not covered/usable.
    // - caMismatch=true on restart-listener: server suppresses all direct links when CA changed on disk.
    const isReachable = (action, hasMeshnet, hasLan, tlsRefused, caMismatch) => {
      if (action === "lan-off" && (hasMeshnet || hasLan)) return false;
      if (action === "starting" && (hasMeshnet || hasLan)) return false;
      if ((action === "ca-key-problem" || action === "unverified") && tlsRefused && (hasMeshnet || hasLan)) return false;
      if (["turn-on-meshnet", "meshnet-ip-changed", "meshnet-new", "meshnet-uncovered"].includes(action) && hasMeshnet) return false;
      if (["turn-on-meshnet", "unverified", "lan-uncovered"].includes(action) && hasLan) return false;
      if (caMismatch && (hasMeshnet || hasLan || tlsRefused)) return false;
      return true;
    };

    for (const action of actions) {
      for (const hasMeshnet of [false, true]) {
        for (const hasLan of [false, true]) {
          for (const hasRelay of [false, true]) {
            for (const tlsRefused of [false, true]) {
              for (const caMismatch of action === "restart-listener" ? [false, true] : [false]) {
                if (!isReachable(action, hasMeshnet, hasLan, tlsRefused, caMismatch)) continue;
                const label = `action=${action} hasMeshnet=${hasMeshnet} hasLan=${hasLan} hasRelay=${hasRelay} tlsRefused=${tlsRefused} caMismatch=${caMismatch}`;
                const msg = formatLanCertNotice({
                  lanCertAction: action,
                  hasMeshnet,
                  hasLan,
                  hasRelay,
                  directRefused: tlsRefused,
                  caMismatch,
                  surface: "modal",
                });
                assert.doesNotMatch(msg, /`/, `${label}: no raw backticks`);
                const heading = lanCertHeading({ lanCertAction: action, lanCertBlocked: true, hasMeshnet, hasLan, hasRelay, directRefused: tlsRefused });
                if (hasLan || hasMeshnet) {
                  assert.doesNotMatch(heading, /PHONE PAIRING UNAVAILABLE/i, `${label}: heading must not say unavailable when direct path works: ${heading}`);
                }

                if (hasLan) {
                  assert.doesNotMatch(msg, /home wi-?fi pairing (?:isn't|is) (?:un)?available|can't pair over home wi-?fi|can't pair directly/i, `${label}: must not say working LAN is down: ${msg}`);
                }
                if (hasMeshnet) {
                  assert.doesNotMatch(msg, /meshnet (?:pairing )?(?:isn't|is) unavailable|meshnet link won't work|can't pair directly|nordvpn meshnet is off/i, `${label}: must not say working Meshnet is down: ${msg}`);
                }
                if (!hasMeshnet) {
                  assert.doesNotMatch(msg, /use nordvpn meshnet|nordvpn meshnet works now|phone pairing over nordvpn meshnet works now/i, `${label}: must not point to down Meshnet: ${msg}`);
                }
                if (!hasLan) {
                  assert.doesNotMatch(msg, /use home wi-?fi|home wi-?fi works now|home wi-?fi and/i, `${label}: must not point to down Home Wi-Fi: ${msg}`);
                }
                if (!hasRelay) {
                  assert.doesNotMatch(msg, /relay link below/i, `${label}: must not point to absent relay: ${msg}`);
                } else {
                  assert.match(msg, /relay/i, `${label}: must mention working relay: ${msg}`);
                }
                if (["restart", "restart-listener", "meshnet-new", "meshnet-ip-changed", "meshnet-uncovered", "lan-uncovered", "turn-on-meshnet", "ca-key-problem"].includes(action)) {
                  assert.match(msg, /restart/i, `${label}: must mention needed restart: ${msg}`);
                }
                if (["meshnet-ip-changed", "meshnet-uncovered", "lan-uncovered", "ca-key-problem"].includes(action)) {
                  assert.match(msg, /vs tls renew/, `${label}: must show vs tls renew: ${msg}`);
                }
                if (hasMeshnet && !hasLan && action === "lan-uncovered") {
                  assert.ok(msg.startsWith("Pairing works now."), `${label}: must start with 'Pairing works now.': ${msg}`);
                  assert.match(msg, /To fix Home Wi-Fi later:/, `${label}: must put command under 'To fix Home Wi-Fi later:': ${msg}`);
                }
                if (action === "unverified" && tlsRefused) {
                  assert.match(msg, /vs tls show/, `${label}: must show vs tls show: ${msg}`);
                  assert.match(msg, /vs tls renew/, `${label}: must show vs tls renew: ${msg}`);
                  assert.doesNotMatch(msg, /reopen this window|turn NordVPN Meshnet on/i, `${label}: must not suggest reopen/Meshnet on refused TLS: ${msg}`);
                }
                if (action === "restart-listener" && caMismatch) {
                  assert.match(msg, /Phones already paired will need to pair again after the restart\./, `${label}: CA mismatch must warn re-pairing: ${msg}`);
                }
                if (hasLan && !hasMeshnet && ["meshnet-ip-changed", "meshnet-uncovered", "meshnet-new", "restart-listener", "ca-key-problem"].includes(action)) {
                  assert.ok(msg.startsWith("Pairing works now."), `${label}: must start with 'Pairing works now.': ${msg}`);
                  if (["meshnet-ip-changed", "meshnet-uncovered", "ca-key-problem"].includes(action)) {
                    assert.match(msg, /To fix Meshnet later:/, `${label}: must put command under 'To fix Meshnet later:': ${msg}`);
                  }
                }
              }
            }
          }
        }
      }
    }
  });

  test("Item 1: restart-listener with Meshnet working and ca-key-problem with working paths name what works", () => {
    const rlMesh = formatLanCertNotice({ lanCertAction: "restart-listener", hasMeshnet: true, hasLan: false, hasRelay: false, surface: "modal" });
    assert.equal(rlMesh, "Home Wi-Fi pairing needs a VibeSquad restart on this PC. Phone pairing over NordVPN Meshnet works now; no need to wait.");

    const caMesh = formatLanCertNotice({ lanCertAction: "ca-key-problem", hasMeshnet: true, hasLan: false, hasRelay: false, surface: "modal" });
    assert.match(caMesh, /vs tls renew/);
    assert.match(caMesh, /NordVPN Meshnet works now\./);
    assert.match(caMesh, /Phones already paired will need to pair again after the restart\./);
    assert.match(caMesh, /Only if you kept a backup of this PC's phone security key file \(ca\.key\), restore that instead\./);

    const caLan = formatLanCertNotice({ lanCertAction: "ca-key-problem", hasMeshnet: false, hasLan: true, hasRelay: false, surface: "modal" });
    assert.ok(caLan.startsWith("Pairing works now."));
    assert.match(caLan, /Home Wi-Fi works now\./);
    assert.match(caLan, /To fix Meshnet later:/);
    assert.match(caLan, /vs tls renew/);
    assert.doesNotMatch(caLan, /can't pair over home wi-?fi/i);
  });

  test("Item 2: TLS refused with unknown cause returns unverified with directRefused and vs tls show/renew commands", async () => {
    setNetEnv({ meshnetIp: "", meshnetHost: "", lanIp: LAN_IP });
    auth.resetTlsCacheForTest();
    auth.setLanTlsRefused(new Error("boom unknown tls failure"));

    const ps = await callPairStart();
    assert.equal(ps.status, 503);
    assert.equal(ps.body.lanCertAction, "unverified");
    assert.equal(ps.body.lanCertDirectRefused, true);
    assert.equal(
      ps.body.lanCertNextStep,
      "Direct pairing couldn't start on this PC. Run vs tls show in a terminal to see why; vs tls renew replaces the certificate (phones pair again).",
    );
    assert.doesNotMatch(ps.body.lanCertNextStep, /reopen|NordVPN Meshnet/i);

    const html = renderModal({
      code: "",
      pairUrl: null,
      pairIpUrl: null,
      meshnetHost: "",
      meshnetIp: "",
      lanIp: LAN_IP,
      lanCertCovered: false,
      lanCertAction: "unverified",
      lanCertDirectRefused: true,
      lanCertNextStep: ps.body.lanCertNextStep,
      caHttpUrl: null,
      caFingerprint: { full: "aa".repeat(32), short: "aaaa:aaaa" },
      expiresAt: Date.now() + 300_000,
      qrSvg: null,
      qrSvgIp: null,
    });
    assert.match(html, /data-testid="pair-lan-command">vs tls show<\/code>/);
    assert.match(html, /data-testid="pair-lan-command-secondary">vs tls renew<\/code>/);
    assert.doesNotMatch(html, /`/);
  });

  test("Item 3: no direct network and no cert action hides the 3 steps and shows reason once; relay-only puts relay card first", () => {
    const htmlNone = renderModal({
      code: "",
      pairUrl: null,
      pairIpUrl: null,
      meshnetHost: "",
      meshnetIp: "",
      lanIp: "",
      lanCertCovered: null,
      lanCertAction: null,
      caHttpUrl: null,
      caFingerprint: { full: "aa".repeat(32), short: "aaaa:aaaa" },
      expiresAt: Date.now() + 300_000,
      qrSvg: null,
      qrSvgIp: null,
    });
    assert.doesNotMatch(htmlNone, /data-testid="pair-phone-steps"/);
    assert.doesNotMatch(htmlNone, /data-testid="pair-error"/);
    assert.equal((htmlNone.match(/data-testid="pair-lan-unavailable"/g) ?? []).length, 1);
    const summaryText = htmlNone.match(/data-testid="pair-summary-text"[^>]*>([\s\S]*?)<\/span>\s*<button/)?.[1] ?? "";
    assert.doesNotMatch(summaryText, /No network available|Phone pairing unavailable/i);

    const htmlRelayOnly = renderModal({
      code: "123456",
      pairUrl: null,
      pairIpUrl: null,
      meshnetHost: "",
      meshnetIp: "",
      lanIp: "",
      lanCertCovered: null,
      lanCertAction: null,
      caHttpUrl: null,
      caFingerprint: { full: "aa".repeat(32), short: "aaaa:aaaa" },
      expiresAt: Date.now() + 300_000,
      qrSvg: null,
      qrSvgIp: null,
      relay: {
        endpoint: "wss://relay.example",
        hostId: "host-1",
        connected: true,
        link: "https://relay.example/#code=123456",
        qrSvg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>',
      },
    });
    assert.doesNotMatch(htmlRelayOnly, /data-testid="pair-phone-steps"/);
    const relayIdx = htmlRelayOnly.indexOf('data-testid="relay-pair-card"');
    const summaryIdx = htmlRelayOnly.indexOf('data-testid="pair-summary-bar"');
    assert.ok(relayIdx > -1 && summaryIdx > -1 && relayIdx < summaryIdx, "relay card must render before summary bar");
  });

  test("Item 4: damaged ca.key with valid covering cert and stopped listener advises restart-listener first", async () => {
    auth.ensureTls({ meshnetIp: MESH_OLD, meshnetHost: MESH_HOST, lanIp: LAN_IP });
    setNetEnv({ meshnetIp: MESH_OLD, meshnetHost: MESH_HOST, lanIp: LAN_IP });
    rmSync(join(home, "tls", "ca.key"), { force: true });
    auth.resetTlsCacheForTest();
    auth.setLanListeningState({ enabled: true }); // no mux listening yet

    const ps = await callPairStart();
    assert.equal(ps.status, 503);
    assert.equal(ps.body.code, undefined);
    assert.equal(ps.body.lanCertAction, "restart-listener");
    assert.match(ps.body.lanCertNextStep ?? "", /restart VibeSquad/i);
  });

  test("Item 5: starting state fails closed and says VibeSquad is still starting", async () => {
    auth.ensureTls({ meshnetIp: MESH_OLD, meshnetHost: MESH_HOST, lanIp: LAN_IP });
    setNetEnv({ meshnetIp: MESH_OLD, meshnetHost: MESH_HOST, lanIp: LAN_IP });
    auth.resetTlsCacheForTest();
    const gen = auth.setLanListeningState({ enabled: true, starting: true });

    const ps = await callPairStart();
    assert.equal(ps.status, 503);
    assert.equal(ps.body.code, undefined, "must fail closed with no code");
    assert.equal(ps.body.lanCertAction, "starting");
    assert.equal(ps.body.lanCertNextStep, "VibeSquad is still starting. Try again in a moment.");
    assert.doesNotMatch(ps.body.lanCertNextStep, /restart VibeSquad/i);

    const dev = callDevices();
    assert.equal(dev.body.lanHttpsUrl, null);
    assert.equal(dev.body.meshnetIp, null);
    assert.equal(dev.body.lanCertAction, "starting");

    // Once startup completes without listeners, fall back to restart-listener.
    auth.setLanStarting(false, gen);
    const psAfter = await callPairStart();
    assert.equal(psAfter.status, 503);
    assert.equal(psAfter.body.lanCertAction, "restart-listener");
  });

  test("Item 8: CSS heading, Change aria-label, and shared Modal aria-modal/focus", () => {
    const css = readFileSync(resolve(import.meta.dirname, "..", "src", "teamSettings.css"), "utf8");
    assert.match(css, /\.pair-lan-unavailable\s+\.field-label\s*\{[^}]*font-size:\s*13px[^}]*\}/);
    assert.match(css, /\.pair-lan-unavailable\s+\.field-label\s*\{[^}]*font-weight:\s*(?:700|bold)[^}]*\}/);
    assert.match(modalSrc, /aria-label=\{optionsOpen \? "Done changing network or role" : "Change network or role"\}/);
    const taSrc = readFileSync(resolve(import.meta.dirname, "..", "src", "TeamActions.tsx"), "utf8");
    assert.match(taSrc, /aria-modal="true"/);
    assert.match(taSrc, /\.focus\(\{\s*preventScroll:\s*true\s*\}\)/);
  });
});

describe("handleDesktopUpdateJson gating (idea-3787 + idea-3784)", () => {
  const callUpdate = (host, remoteAddress = "192.0.2.55") => {
    const req = {
      url: "/__vibesquad/desktop/update.json",
      method: "GET",
      headers: { host: `${host}:4180` },
      socket: { remoteAddress, localAddress: host, localPort: 4180 },
    };
    const res = fakeRes();
    api.handleDesktopUpdateJson(req, res, resolve(import.meta.dirname, ".."));
    return { status: res.statusCode, body: res.json() };
  };

  test("refuses https installer URL when TLS is refused", () => {
    auth.ensureTls({ meshnetIp: MESH_OLD, meshnetHost: MESH_HOST, lanIp: LAN_IP });
    setNetEnv({ meshnetIp: MESH_OLD, meshnetHost: MESH_HOST, lanIp: LAN_IP });
    auth.resetTlsCacheForTest();
    auth.setLanTlsRefused(new Error("tls refused"));

    const r = callUpdate(MESH_OLD);
    assert.equal(r.status, 200);
    assert.equal(r.body.available, false);
    assert.equal(r.body.url, null);
    assert.deepEqual(r.body.platforms, {});
  });

  test("refuses https installer URL on uncovered Meshnet IP and falls back to covered listening LAN IP", () => {
    setupMeshnetChanged({ lanIp: LAN_IP });
    const ca = auth.caCrtPem();
    const gen = auth.setLanListeningState({ enabled: true });
    auth.recordLanIpListening(LAN_IP, { id: "mux-lan" }, gen, ca);
    auth.recordLanIpListening(MESH_NEW, { id: "mux-mesh" }, gen, ca);

    const r = callUpdate(MESH_NEW);
    assert.equal(r.status, 200);
    assert.equal(r.body.url, `https://${LAN_IP}:4180/__vibesquad/desktop/VibeSquad-setup.exe`);
    assert.doesNotMatch(r.body.url ?? "", /100\.64\.0\.20/);

    // Without LAN IP, returns unavailable (no dead https URL).
    setNetEnv({ meshnetIp: MESH_NEW, meshnetHost: MESH_HOST, lanIp: "" });
    const r2 = callUpdate(MESH_NEW);
    assert.equal(r2.body.available, false);
    assert.equal(r2.body.url, null);
    assert.deepEqual(r2.body.platforms, {});
  });

  test("refuses https installer URL when address is covered but not listening, or when LAN is off", () => {
    auth.ensureTls({ meshnetIp: MESH_OLD, meshnetHost: MESH_HOST, lanIp: LAN_IP });
    setNetEnv({ meshnetIp: MESH_OLD, meshnetHost: MESH_HOST, lanIp: LAN_IP });
    auth.resetTlsCacheForTest();

    // Covered but not listening.
    auth.setLanListeningState({ enabled: true });
    const notListening = callUpdate(MESH_OLD);
    assert.equal(notListening.body.available, false);
    assert.equal(notListening.body.url, null);
    assert.deepEqual(notListening.body.platforms, {});

    // LAN off in Settings.
    auth.setLanListeningState({ enabled: false });
    const lanOff = callUpdate(LAN_IP);
    assert.equal(lanOff.body.available, false);
    assert.equal(lanOff.body.url, null);
    assert.deepEqual(lanOff.body.platforms, {});
  });
});

describe("idea-3786: pairing UI wording and real-start env isolation", () => {
  test("damaged-key notice shows in PC window even when there is no LAN IP, with heading and no backticks", () => {
    const html = renderModal({
      code: "123456",
      pairUrl: null,
      pairIpUrl: null,
      meshnetHost: "",
      meshnetIp: "",
      lanIp: "",
      lanCertCovered: false,
      lanCertAction: "ca-key-problem",
      lanCertNextStep: formatLanCertNotice({
        lanCertAction: "ca-key-problem",
        hasMeshnet: false,
        hasRelay: false,
        directRefused: true,
        surface: "modal",
      }),
      lanCertDirectRefused: true,
      caHttpUrl: null,
      caFingerprint: { full: "aa".repeat(32), short: "aaaa:aaaa" },
      expiresAt: Date.now() + 300_000,
      qrSvg: null,
      qrSvgIp: null,
    });
    const banners = html.match(/data-testid="pair-lan-unavailable"/g) ?? [];
    assert.equal(banners.length, 1, "one notice per screen");
    assert.match(html, /Phone security key damaged/);
    assert.match(html, /data-testid="pair-lan-unavailable-retry"[^>]*>I(?:&#x27;|')ve restarted, check again</, "restart state retry button relabeled");
    assert.doesNotMatch(html, /check Wi-Fi or Meshnet/i, "summary strip must not repeat Wi-Fi/Meshnet advice while banner shows");
    assert.match(html, /data-testid="pair-lan-command-lead"><b>Run this command in a terminal on this PC, then restart VibeSquad:<\/b>/);
    assert.match(html, /data-testid="pair-lan-command">vs tls renew<\/code>/);
    assert.match(html, /data-testid="pair-lan-command-copy"/);
    const rawBlock = html.match(/id="pair-lan-unavailable-text"[^>]*>([\s\S]*?)<\/div><\/div><\/div>/)?.[1] ?? html;
    const text = rawBlock.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").replace(/&#x27;/g, "'").trim();
    assert.doesNotMatch(text, /`/, "no raw backticks on screen");
    assert.match(text, /Run this command in a terminal on this PC, then restart VibeSquad: vs tls renew/);
    assert.match(text, /Phones already paired will need to pair again after the restart\./);
    assert.match(text, /Only if you kept a backup of this PC's phone security key file \(ca\.key\), restore that instead\.$/);
  });

  test("window notice UX fixes: command layout, retry labels, desktop badge, single re-pairing sentence, partial headings", () => {
    const emptyPairBase = {
      code: "",
      pairUrl: null,
      pairIpUrl: null,
      meshnetHost: "",
      meshnetIp: "",
      lanIp: "",
      lanCertCovered: false,
      caHttpUrl: null,
      caFingerprint: { full: "aa".repeat(32), short: "aaaa:aaaa" },
      expiresAt: Date.now() + 300_000,
      qrSvg: null,
      qrSvgIp: null,
    };

    // 1. Command states lead with bold next step, code line, Copy button, and "in a terminal on this PC".
    for (const action of ["meshnet-ip-changed", "meshnet-uncovered", "ca-key-problem"]) {
      const html = renderModal({ ...emptyPairBase, lanCertAction: action });
      assert.match(html, /data-testid="pair-lan-command-lead"><b>Run this command in a terminal on this PC, then restart VibeSquad:<\/b>/, action);
      assert.match(html, /data-testid="pair-lan-command">vs tls renew<\/code>/, action);
      assert.match(html, /data-testid="pair-lan-command-copy"/, action);
      assert.doesNotMatch(html, /if this message stays/i, `${action} must not say restart alone is enough`);
    }

    // 2. Retry button label matches restart states vs lan-off vs plain no-network.
    for (const action of ["restart-listener", "meshnet-new", "meshnet-ip-changed", "meshnet-uncovered", "restart", "turn-on-meshnet", "ca-key-problem"]) {
      const payload =
        action === "restart" || action === "turn-on-meshnet"
          ? { ...emptyPairBase, lanIp: LAN_IP, lanCertCovered: false, lanCertAction: action }
          : { ...emptyPairBase, lanCertAction: action };
      const html = renderModal(payload);
      assert.match(html, /data-testid="pair-lan-unavailable-retry"[^>]*>I(?:&#x27;|')ve restarted, check again</, action);
    }
    const lanOffHtml = renderModal({ ...emptyPairBase, lanCertAction: "lan-off" });
    assert.match(lanOffHtml, /data-testid="pair-lan-unavailable-retry"[^>]*>Check again</);
    const plainNoNetHtml = renderModal({ ...emptyPairBase, lanCertCovered: null, lanCertAction: null });
    assert.match(plainNoNetHtml, /data-testid="pair-lan-unavailable-retry"[^>]*>Retry</);

    // 3. Windows Desktop App row shows "Unavailable right now" even when rawLanIp is empty.
    for (const action of ["meshnet-ip-changed", "meshnet-uncovered", "meshnet-new", "lan-off", "restart-listener", "ca-key-problem", null]) {
      const html = renderModal({ ...emptyPairBase, lanCertAction: action, lanCertCovered: action ? false : null });
      assert.match(html, /data-testid="desktop-pair-badge">Unavailable right now</, `badge for ${action}`);
      assert.doesNotMatch(html, /Found automatically on your network/, `no false badge for ${action}`);
      assert.doesNotMatch(html, /Server address in app: <code>:4180<\/code>/, `no empty port URL for ${action}`);
    }

    // 4. Exact re-pairing sentence once only where CA really changes; never on restart-listener, turn-on-meshnet, lan-off, unverified.
    for (const action of ["meshnet-new", "meshnet-ip-changed", "meshnet-uncovered", "ca-key-problem", "restart"]) {
      const msg = formatLanCertNotice({ lanCertAction: action, hasMeshnet: false, hasRelay: false, surface: "modal" });
      assert.equal((msg.match(/Phones already paired will need to pair again after the restart\./g) ?? []).length, 1, action);
    }
    for (const action of ["restart-listener", "turn-on-meshnet", "lan-off", "unverified"]) {
      const msg = formatLanCertNotice({ lanCertAction: action, hasMeshnet: false, hasRelay: false, surface: "modal" });
      assert.doesNotMatch(msg, /pair again/i, `${action} must not claim re-pairing`);
    }

    // 5. Headings when Home Wi-Fi works must not read as total failure.
    const lanOk = { ...emptyPairBase, code: "123456", lanIp: LAN_IP, lanCertCovered: true, lanPairUrl: `https://${LAN_IP}:4180/pair?code=123456` };
    assert.match(renderModal({ ...lanOk, lanCertAction: "meshnet-new" }), /data-testid="pair-lan-unavailable-heading">Meshnet needs a restart · Home Wi-Fi works</);
    assert.match(renderModal({ ...lanOk, lanCertAction: "meshnet-ip-changed" }), /data-testid="pair-lan-unavailable-heading">Meshnet address changed · Home Wi-Fi works</);
    assert.match(renderModal({ ...lanOk, lanCertAction: "meshnet-uncovered" }), /data-testid="pair-lan-unavailable-heading">Meshnet needs renewal · Home Wi-Fi works</);
    assert.match(renderModal({ ...lanOk, lanCertAction: "restart-listener" }), /data-testid="pair-lan-unavailable-heading">Meshnet needs a restart · Home Wi-Fi works</);
  });

  test("formatLanCertNotice ca-key-problem puts main step first and backup exception last in brackets with no backticks", () => {
    for (const surface of ["modal", "phone"]) {
      for (const hasRelay of [false, true]) {
        const msg = formatLanCertNotice({
          lanCertAction: "ca-key-problem",
          hasMeshnet: false,
          hasRelay,
          directRefused: true,
          surface,
        });
        assert.doesNotMatch(msg, /`/, `no backticks for ${surface}/${hasRelay}`);
        const renewIdx = msg.indexOf("vs tls renew");
        const backupIdx = msg.indexOf("Only if you kept a backup of ");
        assert.ok(renewIdx > 0 && backupIdx > renewIdx, `main step before backup note for ${surface}/${hasRelay}: ${msg}`);
        assert.ok(msg.trimEnd().endsWith("restore that instead."), `backup note last for ${surface}/${hasRelay}: ${msg}`);
      }
    }
  });

  test("PhonePairSheet renders heading 'Phone security key damaged' for ca-key-problem", () => {
    const sheetSrc = readFileSync(resolve(import.meta.dirname, "..", "src", "PhonePairSheet.tsx"), "utf8");
    assert.match(sheetSrc, /Phone security key damaged/);
  });

  test("tls-refusal-real-start strips VS_AGENT_*, VS_RUNNER_* and PASEO_* from child env", () => {
    const testSrc = readFileSync(resolve(import.meta.dirname, "tls-refusal-real-start.test.mjs"), "utf8");
    assert.match(testSrc, /VS_AGENT_/);
    assert.match(testSrc, /VS_RUNNER_/);
    assert.match(testSrc, /PASEO_/);
  });
});

describe("idea-3787: served vs disk CA mismatch checks", () => {
  const callCaCrt = (method = "GET") => {
    const res = fakeRes();
    auth.handleCaCrt({ method }, res);
    return { status: res.statusCode, headers: res.headers, body: res.body };
  };

  const callUpdate = (host, remoteAddress = "192.0.2.55") => {
    const req = {
      url: "/__vibesquad/desktop/update.json",
      method: "GET",
      headers: { host: `${host}:4180` },
      socket: { remoteAddress, localAddress: host, localPort: 4180 },
    };
    const res = fakeRes();
    api.handleDesktopUpdateJson(req, res, resolve(import.meta.dirname, ".."));
    return { status: res.statusCode, body: res.json() };
  };

  const assertNoDirectLinks = (body, { hasApk = true } = {}) => {
    assert.equal(body.lanCertCovered, false);
    assert.equal(body.lanHttpsUrl, null);
    assert.equal(body.lanCaUrl, null);
    assert.equal(body.lanDesktopInstallerUrl, null);
    if (hasApk) assert.equal(body.lanAndroidApkUrl, null);
    assert.equal(body.caHttpUrl, null);
    assert.equal(body.desktopSetupHttpUrl, null);
    if (hasApk) assert.equal(body.androidApkHttpUrl, null);
  };

  const setupHealthyListening = () => {
    setNetEnv({ meshnetIp: MESH_OLD, meshnetHost: MESH_HOST, lanIp: LAN_IP });
    const tls = auth.getTls();
    const gen = auth.setLanListeningState({ enabled: true });
    auth.recordLanIpListening(LAN_IP, { id: "mux-lan" }, gen, tls.ca);
    auth.recordLanIpListening(MESH_OLD, { id: "mux-mesh" }, gen, tls.ca);
    return { tls, gen };
  };

  test("CA replaced on disk while old CA is served: blocks direct links, /ca.crt, fp, update.json, keeps relay", async () => {
    const { tls: oldTls } = setupHealthyListening();
    // Simulate `vs tls renew` writing a new CA on disk while listeners keep serving oldTls.
    auth.renewTls({ meshnetIp: MESH_OLD, meshnetHost: MESH_HOST, lanIp: LAN_IP });
    const newCa = auth.caCrtPem();
    assert.notEqual(newCa.toString("utf8"), oldTls.ca.toString("utf8"), "fixture must generate a distinct CA");

    const state = auth.checkServedCa();
    assert.equal(state.status, "mismatch");
    assert.equal(auth.isServedCaCurrent(), false);
    assert.equal(auth.pairFpQuery(), "");
    assert.deepEqual(auth.caFingerprint(), { full: null, short: null });

    const caGet = callCaCrt("GET");
    assert.equal(caGet.status, 503);
    assert.equal(JSON.parse(caGet.body).error, "Phone security certificate is temporarily unreadable on this PC.");
    assert.doesNotMatch(caGet.body, /changed/i);
    assert.equal(callCaCrt("HEAD").status, 503);

    const st = auth.getAuthStatus();
    assertNoDirectLinks(st, { hasApk: false });
    assert.equal(st.meshnetHttpsUrl, null);
    assert.deepEqual(st.caFingerprint, { full: null, short: null });
    assert.match(st.lanCertReason ?? "", /changed/i);
    assert.match(st.lanCertReason ?? "", /pair again/i);

    const dev = callDevices();
    assert.equal(dev.status, 200);
    assertNoDirectLinks(dev.body);
    assert.equal(dev.body.meshnetIp, null);
    assert.equal(dev.body.meshnetHost, "");
    assert.deepEqual(dev.body.caFingerprint, { full: null, short: null });
    assert.equal(dev.body.lanCertAction, "restart-listener");
    assert.equal(dev.body.lanCertCaMismatch, true);
    assert.match(dev.body.lanCertNextStep ?? "", /restart VibeSquad/i);
    assert.match(dev.body.lanCertNextStep ?? "", /Phones already paired will need to pair again after the restart\./);

    // Without relay: 503, no code minted, restart-listener next step with re-pair note.
    const ps = await callPairStart();
    assert.equal(ps.status, 503);
    assert.equal(ps.body.code, undefined);
    assert.equal(ps.body.lanCertAction, "restart-listener");
    assert.equal(ps.body.lanCertCaMismatch, true);
    assert.match(ps.body.lanCertNextStep ?? "", /restart VibeSquad/i);
    assert.match(ps.body.lanCertNextStep ?? "", /Phones already paired will need to pair again after the restart\./);

    // With relay: relay link is still offered, direct links/QRs/fp are suppressed.
    setupRelay();
    const psRelay = await callPairStart();
    assert.equal(psRelay.status, 200);
    assert.ok(psRelay.body.relay?.link);
    assert.ok(psRelay.body.relay?.qrSvg);
    assertNoDirectLinks(psRelay.body);
    assert.equal(psRelay.body.pairUrl, null);
    assert.equal(psRelay.body.pairIpUrl, null);
    assert.equal(psRelay.body.lanPairUrl, null);
    assert.equal(psRelay.body.qrSvg, null);
    assert.equal(psRelay.body.qrSvgIp, null);
    assert.equal(psRelay.body.lanQrSvg, null);
    assert.equal(psRelay.body.meshnetIp, null);
    assert.equal(psRelay.body.meshnetHost, "");
    assert.deepEqual(psRelay.body.caFingerprint, { full: null, short: null });
    assert.equal(psRelay.body.lanCertAction, "restart-listener");
    assert.equal(psRelay.body.lanCertCaMismatch, true);
    assert.match(psRelay.body.lanCertNextStep ?? "", /restart VibeSquad/i);
    assert.match(psRelay.body.lanCertNextStep ?? "", /Phones already paired will need to pair again after the restart\./);
    assert.match(psRelay.body.lanCertNextStep ?? "", /relay/i);

    const upd = callUpdate(MESH_OLD);
    assert.equal(upd.status, 200);
    assert.equal(upd.body.available, false);
    assert.equal(upd.body.url, null);
    assert.deepEqual(upd.body.platforms, {});
  });

  test("ensureTls swap updates tlsCache but servedTlsCa still detects mismatch", async () => {
    // Boot LAN-only so a subsequent ensureTls with Meshnet replaces the CA on disk and updates tlsCache.
    setNetEnv({ meshnetIp: "", meshnetHost: "", lanIp: LAN_IP });
    const oldTls = auth.getTls();
    const gen = auth.setLanListeningState({ enabled: true });
    auth.recordLanIpListening(LAN_IP, { id: "mux-lan" }, gen, oldTls.ca);

    setNetEnv({ meshnetIp: MESH_OLD, meshnetHost: MESH_HOST, lanIp: LAN_IP });
    const newTls = auth.ensureTls({ meshnetIp: MESH_OLD, meshnetHost: MESH_HOST, lanIp: LAN_IP });
    assert.notEqual(newTls.ca.toString("utf8"), oldTls.ca.toString("utf8"));
    // Even though getTls() now returns the new CA from updated tlsCache, listeners still serve oldTls.ca.
    assert.equal(auth.getTls().ca.toString("utf8"), newTls.ca.toString("utf8"));
    assert.equal(auth.checkServedCa().status, "mismatch");
    assert.equal(auth.isServedCaCurrent(), false);
    assert.equal(callCaCrt("GET").status, 503);
    assert.equal(auth.pairFpQuery(), "");
    const upd = callUpdate(LAN_IP);
    assert.equal(upd.body.url, null);
    assert.deepEqual(upd.body.platforms, {});
  });

  test("disk CA missing while old CA is served: fails closed with mismatch, 503, empty fp, no direct links", async () => {
    setupHealthyListening();
    rmSync(join(home, "tls", "ca.crt"));

    assert.equal(auth.checkServedCa().status, "mismatch");
    assert.equal(auth.isServedCaCurrent(), false);
    assert.equal(callCaCrt("GET").status, 503);
    assert.equal(auth.pairFpQuery(), "");
    assert.deepEqual(auth.caFingerprint(), { full: null, short: null });

    const ps = await callPairStart();
    assert.equal(ps.status, 503);
    assert.equal(ps.body.code, undefined);
    assert.equal(ps.body.lanCertAction, "restart-listener");

    const upd = callUpdate(LAN_IP);
    assert.equal(upd.body.available, false);
    assert.equal(upd.body.url, null);
    assert.deepEqual(upd.body.platforms, {});
  });

  test("disk CA damaged while old CA is served: returns mismatch with re-pair warning", async () => {
    setupHealthyListening();
    writeFileSync(join(home, "tls", "ca.crt"), "corrupt-not-a-cert\n");

    const state = auth.checkServedCa();
    assert.equal(state.status, "mismatch");
    assert.match(state.reason ?? "", /pair again/i);
    assert.equal(auth.isServedCaCurrent(), false);
    assert.equal(callCaCrt("GET").status, 503);
    assert.equal(auth.pairFpQuery(), "");

    const dev = callDevices();
    assert.equal(dev.status, 200);
    assert.equal(dev.body.lanCertAction, "restart-listener");
    assert.equal(dev.body.lanCertCaMismatch, true);
    assert.match(dev.body.lanCertNextStep ?? "", /pair again/i);

    const ps = await callPairStart();
    assert.equal(ps.status, 503);
    assert.equal(ps.body.lanCertAction, "restart-listener");
    assert.equal(ps.body.lanCertCaMismatch, true);
    assert.match(ps.body.lanCertNextStep ?? "", /pair again/i);
  });

  test("disk CA unreadable while old CA is served: fails closed without advising restart", async () => {
    if (process.platform === "win32" || process.getuid?.() === 0) return;
    setupHealthyListening();
    const caPath = join(home, "tls", "ca.crt");
    const { chmodSync } = await import("node:fs");
    chmodSync(caPath, 0o000);
    try {
      const state = auth.checkServedCa();
      assert.equal(state.status, "unknown");
      assert.equal(state.diskUnreadable, true);
      assert.equal(auth.isServedCaCurrent(), false);
      assert.equal(callCaCrt("GET").status, 503);

      const dev = callDevices();
      assert.equal(dev.status, 200);
      assert.equal(dev.body.lanCertAction, "unverified");
      assert.equal(dev.body.lanCertCaMismatch, undefined);
      assert.doesNotMatch(dev.body.lanCertNextStep ?? "", /restart VibeSquad/i);

      const ps = await callPairStart();
      assert.equal(ps.status, 503);
      assert.equal(ps.body.lanCertAction, "unverified");
      assert.equal(ps.body.lanCertCaMismatch, undefined);
      assert.doesNotMatch(ps.body.lanCertNextStep ?? "", /restart VibeSquad/i);
    } finally {
      chmodSync(caPath, 0o600);
    }
  });

  test("served CA missing or corrupt: fails closed with unknown, 503, empty fp, no direct links", async () => {
    for (const [label, caPem, resetCache] of [
      ["explicit null", null, false],
      ["omitted with empty tlsCache", undefined, true],
      ["corrupt bytes", Buffer.from("not a valid x509 cert"), false],
    ]) {
      setNetEnv({ meshnetIp: MESH_OLD, meshnetHost: MESH_HOST, lanIp: LAN_IP });
      auth.ensureTls({ meshnetIp: MESH_OLD, meshnetHost: MESH_HOST, lanIp: LAN_IP });
      if (resetCache) auth.resetTlsCacheForTest();
      const gen = auth.setLanListeningState({ enabled: true });
      auth.recordLanIpListening(LAN_IP, { id: "mux-lan" }, gen, caPem);

      const state = auth.checkServedCa();
      assert.equal(state.status, "unknown", label);
      assert.equal(auth.isServedCaCurrent(), false, label);
      assert.equal(auth.pairFpQuery(), "", label);
      assert.deepEqual(auth.caFingerprint(), { full: null, short: null }, label);

      const caRes = callCaCrt("GET");
      assert.equal(caRes.status, 503, label);
      assert.equal(JSON.parse(caRes.body).error, "Phone security certificate is temporarily unreadable on this PC.", label);
      assert.equal(caRes.body.includes(home), false, `${label}: no path leak`);

      const ps = await callPairStart();
      assert.equal(ps.status, 503, label);
      assert.equal(ps.body.code, undefined, label);
      assert.equal(ps.body.lanCertAction, "restart-listener", label);

      const upd = callUpdate(LAN_IP);
      assert.equal(upd.body.available, false, label);
      assert.equal(upd.body.url, null, label);
      assert.deepEqual(upd.body.platforms, {}, label);
    }
  });

  test("no direct listener active yet or LAN off (tlsCache unloaded): status is unloaded, not unknown", async () => {
    setNetEnv({ meshnetIp: MESH_OLD, meshnetHost: MESH_HOST, lanIp: LAN_IP });
    const tls = auth.ensureTls({ meshnetIp: MESH_OLD, meshnetHost: MESH_HOST, lanIp: LAN_IP });
    auth.resetTlsCacheForTest();

    for (const enabled of [true, false]) {
      auth.resetTlsCacheForTest();
      auth.setLanListeningState({ enabled });
      assert.equal(auth.checkServedCa().status, "unloaded");
      assert.equal(auth.isServedCaCurrent(), true);
      const caRes = callCaCrt("GET");
      assert.equal(caRes.status, 200);
      assert.equal(caRes.body, tls.ca.toString("utf8"));
      assert.match(auth.pairFpQuery(), /^&fp=[0-9a-f]{64}$/);

      const ps = await callPairStart();
      assert.equal(ps.status, 503);
      assert.equal(ps.body.code, undefined);
      assert.equal(ps.body.lanCertAction, enabled ? "restart-listener" : "lan-off");
    }
  });

  test("normal healthy server with matching served CA keeps direct links, /ca.crt, fp, and update.json", async () => {
    const { tls } = setupHealthyListening();

    const state = auth.checkServedCa();
    assert.equal(state.status, "match");
    assert.equal(auth.isServedCaCurrent(), true);
    assert.match(auth.pairFpQuery(), /^&fp=[0-9a-f]{64}$/);

    const caRes = callCaCrt("GET");
    assert.equal(caRes.status, 200);
    assert.equal(caRes.body, tls.ca.toString("utf8"));

    const st = auth.getAuthStatus();
    assert.equal(st.lanCertCovered, true);
    assert.equal(st.lanHttpsUrl, `https://${LAN_IP}:4180`);
    assert.equal(st.meshnetHttpsUrl, `https://${MESH_HOST}:4180`);
    assert.match(st.caFingerprint.full ?? "", /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);

    const dev = callDevices();
    assert.equal(dev.status, 200);
    assert.equal(dev.body.lanCertCovered, true);
    assert.equal(dev.body.lanHttpsUrl, `https://${LAN_IP}:4180`);
    assert.equal(dev.body.meshnetIp, MESH_OLD);
    assert.equal("lanCertAction" in dev.body, false);

    const ps = await callPairStart();
    assert.equal(ps.status, 200);
    assert.ok(ps.body.code);
    assert.ok(ps.body.pairUrl?.includes(auth.pairFpQuery()));
    assert.ok(ps.body.lanPairUrl?.includes(auth.pairFpQuery()));
    assert.equal(ps.body.meshnetIp, MESH_OLD);
    assert.equal("lanCertAction" in ps.body, false);

    const upd = callUpdate(MESH_OLD);
    assert.equal(upd.status, 200);
    assert.equal(upd.body.url, `https://${MESH_OLD}:4180/__vibesquad/desktop/VibeSquad-setup.exe`);
  });
});

describe("idea-3792: pairing UX leftovers (restart button, folded relay, phone button, Modal Tab trap)", () => {
  test("(a) restart notices offer a Restart VibeSquad button behind confirm for owners only", () => {
    const htmlRestart = renderModal({
      code: "123456",
      pairUrl: null,
      lanPairUrl: null,
      meshnetIp: null,
      lanIp: LAN_IP,
      lanCertCovered: false,
      lanCertAction: "restart-listener",
      lanCertNextStep: "Restart VibeSquad on this PC to start direct pairing again.",
      expiresAt: Date.now() + 300_000,
    });
    assert.match(htmlRestart, /data-testid="pair-restart-btn"/);
    assert.match(htmlRestart, />Restart VibeSquad</);
    assert.doesNotMatch(htmlRestart, /data-testid="pair-restart-confirm"/, "confirm is hidden until clicked");

    // Non-restart action (lan-off) does not show Restart VibeSquad button.
    const htmlLanOff = renderModal({
      code: "123456",
      pairUrl: null,
      lanPairUrl: null,
      meshnetIp: null,
      lanIp: LAN_IP,
      lanCertCovered: false,
      lanCertAction: "lan-off",
      lanCertNextStep: "Direct pairing is off.",
      expiresAt: Date.now() + 300_000,
    });
    assert.doesNotMatch(htmlLanOff, /data-testid="pair-restart-btn"/);

    // Source calls POST /__vibesquad/restart-host behind confirmRestart.
    const modalSource = readFileSync(resolve(import.meta.dirname, "..", "src", "PairDeviceModal.tsx"), "utf8");
    assert.match(modalSource, /fetch\("\/__vibesquad\/restart-host"/);
    assert.match(modalSource, /data-testid="pair-restart-confirm-btn"/);
  });

  test("(b) folds relay card under 'Not on home Wi-Fi? Use relay' when direct pairing is ready, stays open when relay-only", () => {
    const relay = {
      link: "vibesquad://pair-relay#v=1&r=wss%3A%2F%2Frelay.example%2Fws&c=123456",
      endpoint: "wss://relay.example/ws",
      connected: true,
      qrSvg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>',
    };
    const bothReady = renderModal({
      code: "123456",
      pairUrl: `https://${LAN_IP}:4180/pair?code=123456`,
      lanPairUrl: `https://${LAN_IP}:4180/pair?code=123456`,
      lanIp: LAN_IP,
      lanCertCovered: true,
      qrSvg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>',
      lanQrSvg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>',
      relay,
      expiresAt: Date.now() + 300_000,
    });
    assert.match(bothReady, /<details[^>]*data-testid="relay-pair-details"/);
    assert.doesNotMatch(bothReady, /<details[^>]*data-testid="relay-pair-details"[^>]*\bopen(?:=|\s|>)/);
    assert.match(bothReady, /Not on home Wi-Fi\? Use relay/);

    const relayOnlyHtml = renderModal({
      code: "123456",
      pairUrl: null,
      lanPairUrl: null,
      meshnetIp: null,
      lanIp: LAN_IP,
      lanCertCovered: false,
      lanCertAction: "restart-listener",
      relay,
      expiresAt: Date.now() + 300_000,
    });
    assert.match(relayOnlyHtml, /data-testid="relay-pair-card"/);
    assert.doesNotMatch(relayOnlyHtml, /data-testid="relay-pair-details"/);
  });

  test("(c) PhonePairSheet mint button uses primary button styling (btn ok) and bold CSS", () => {
    const sheetSrc = readFileSync(resolve(import.meta.dirname, "..", "src", "PhonePairSheet.tsx"), "utf8");
    const cssSrc = readFileSync(resolve(import.meta.dirname, "..", "src", "styles.css"), "utf8");
    assert.match(sheetSrc, /className="btn ok phone-pair-mint"/);
    assert.match(cssSrc, /\.phone-pair-mint\s*\{[^}]*font-weight:\s*700/);
  });

  test("(d) shared Modal traps Tab and Shift+Tab within dialog focusables", () => {
    const modalHostSrc = readFileSync(resolve(import.meta.dirname, "..", "src", "TeamActions.tsx"), "utf8");
    const cssSrc = readFileSync(resolve(import.meta.dirname, "..", "src", "styles.css"), "utf8");
    assert.match(modalHostSrc, /if \(e\.key === "Tab"\)/);
    assert.match(modalHostSrc, /e\.shiftKey/);
    assert.match(modalHostSrc, /last\.focus\(\)/);
    assert.match(modalHostSrc, /first\.focus\(\)/);
    assert.match(cssSrc, /\.modal:focus\s*\{\s*outline:\s*none;/, "removes unwanted cosmetic focus ring on modal dialog container");
  });
});

describe("idea-3798: pairing UX minors and And8 PairDeviceModal edits", () => {
  test("1. lanCertHeading starting includes Home Wi-Fi / Meshnet / Pairing works variants", () => {
    assert.equal(lanCertHeading({ lanCertAction: "starting", hasLan: true, hasMeshnet: true }), "Starting up · Pairing works");
    assert.equal(lanCertHeading({ lanCertAction: "starting", hasLan: true, hasMeshnet: false }), "Starting up · Home Wi-Fi works");
    assert.equal(lanCertHeading({ lanCertAction: "starting", hasLan: false, hasMeshnet: true }), "Starting up · Meshnet works");
    assert.equal(lanCertHeading({ lanCertAction: "starting", hasLan: false, hasMeshnet: false, hasRelay: true }), "Starting up · Relay works");
    assert.equal(lanCertHeading({ lanCertAction: "starting", hasLan: false, hasMeshnet: false, hasRelay: false }), "STARTING UP");
  });

  test("2. Wi-Fi uncovered with Meshnet working returns lan-uncovered with 'To fix Home Wi-Fi later:' and vs tls renew", async () => {
    setNetEnv({ meshnetIp: MESH_OLD, meshnetHost: MESH_HOST, lanIp: LAN_IP });
    auth.ensureTls({ meshnetIp: MESH_OLD, meshnetHost: MESH_HOST, lanIp: LAN_IP });
    setNetEnv({ meshnetIp: MESH_OLD, meshnetHost: MESH_HOST, lanIp: "192.0.2.88" });

    const ps = await callPairStart();
    assert.equal(ps.status, 200);
    assert.equal(ps.body.lanCertCovered, false);
    assert.equal(ps.body.lanCertAction, "lan-uncovered");
    assert.match(ps.body.lanCertNextStep, /Pairing works now\./);
    assert.match(ps.body.lanCertNextStep, /To fix Home Wi-Fi later:/);
    assert.match(ps.body.lanCertNextStep, /vs tls renew/);

    const dev = callDevices();
    assert.equal(dev.body.lanCertAction, "lan-uncovered");

    const html = renderModal(ps.body);
    assert.match(html, /Home Wi-Fi needs renewal · Meshnet works/);
    assert.match(html, /To fix Home Wi-Fi later:/);
    assert.match(html, /data-testid="pair-lan-command"[^>]*>vs tls renew</);
    assert.match(html, /data-testid="pair-lan-command-copy"/);
  });

  test("3. relay-only renders a one-line heading above the relay card", () => {
    const relay = {
      link: "vibesquad://pair-relay#v=1&r=wss%3A%2F%2Frelay.example%2Fws&c=123456",
      endpoint: "wss://relay.example/ws",
      connected: true,
      qrSvg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><rect width="10" height="10"/></svg>',
    };
    const html = renderModal({
      code: "123456",
      pairUrl: null,
      lanPairUrl: null,
      meshnetIp: null,
      lanIp: LAN_IP,
      lanCertCovered: false,
      lanCertAction: "restart-listener",
      relay,
      expiresAt: Date.now() + 300_000,
    });
    const headingIdx = html.indexOf('data-testid="pair-relay-only-heading"');
    const cardIdx = html.indexOf('data-testid="relay-pair-card"');
    assert.ok(headingIdx > 0 && cardIdx > headingIdx, "one-line heading sits above the relay card");
    assert.match(html, /data-testid="pair-relay-only-heading"[^>]*><b>Direct pairing needs a restart · Relay works<\/b>/);
  });

  test("4. drops 'then reopen this window' where the check-again button shows (CA mismatch, restart, turn-on-meshnet)", () => {
    for (const input of [
      { lanCertAction: "restart-listener", hasMeshnet: false, hasLan: false, hasRelay: false, caMismatch: true, surface: "modal" },
      { lanCertAction: "restart", hasMeshnet: false, hasLan: false, hasRelay: false, surface: "modal" },
      { lanCertAction: "turn-on-meshnet", hasMeshnet: false, hasLan: false, hasRelay: false, surface: "modal" },
    ]) {
      const msg = formatLanCertNotice(input);
      assert.doesNotMatch(msg, /then reopen this window/i, `${input.lanCertAction}: must not give a second next step`);
    }
  });

  test("6. PhonePairSheet reuses lanCertNoticeParts with Copy buttons and collapsible commandLabel", () => {
    const sheetSrc = readFileSync(resolve(import.meta.dirname, "..", "src", "PhonePairSheet.tsx"), "utf8");
    assert.match(sheetSrc, /lanCertNoticeParts/);
    assert.match(sheetSrc, /data-testid="phone-pair-lan-fix"/);
    assert.match(sheetSrc, /data-testid="phone-pair-lan-command"/);
    assert.match(sheetSrc, /data-testid="phone-pair-lan-command-copy"/);
  });

  test("7. dead lanCertHeading branches removed", () => {
    const logicSrc = readFileSync(resolve(import.meta.dirname, "..", "src", "phonePairLogic.ts"), "utf8");
    assert.doesNotMatch(logicSrc, /Meshnet is off · Home Wi-Fi works/);
    assert.doesNotMatch(logicSrc, /MESHNET UNAVAILABLE/);
  });

  test("And8 edits: hasUnsafeEncodedSegment fail-closed comment and 44px Retry button tap target", () => {
    const modalSrc = readFileSync(resolve(import.meta.dirname, "..", "src", "PairDeviceModal.tsx"), "utf8");
    const tsCss = readFileSync(resolve(import.meta.dirname, "..", "src", "teamSettings.css"), "utf8");
    assert.match(modalSrc, /fail closed.*v1%2e0/s);
    assert.match(modalSrc, /className="btn ok small pair-lan-unavailable-retry"/);
    assert.match(tsCss, /\.btn\.pair-lan-unavailable-retry\s*\{[^}]*min-width:\s*44px;[^}]*min-height:\s*44px;/s);
  });
});
