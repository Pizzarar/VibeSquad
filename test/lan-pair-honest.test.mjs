// idea-3771: honest Home LAN pairing when the served leaf certificate doesn't cover the current LAN IP.
// Uses real openssl certificates generated in a temp VIBESQUAD_HOME (never reads ~/.vibesquad/tls).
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

const MESH_IP = "100.64.0.10";
const MESH_HOST = "fixture-pc.example";
const LAN_OLD = "192.0.2.10";
const LAN_NEW = "192.0.2.20";
const esc = (s) => s.replace(/\./g, "\\.");

const baseHome = mkdtempSync(join(tmpdir(), "vs-lan-honest-base-"));
process.env.VIBESQUAD_HOME = baseHome;
process.env.PASEO_HOME = join(baseHome, "paseo");
process.env.PASEO_DAEMON = "127.0.0.1:1";
writeFileSync(join(baseHome, "teams.json"), JSON.stringify({ teams: [] }));
const auth = await import("../server/auth.mjs");
const api = await import("../server/vibesquad-api.mjs");
const cli = await import("../cli/vs.mjs");
const { clearAllConfigWarnings, getConfigWarnings } = await import("../server/user-settings.mjs");
const { formatLanCertNotice, phonePairLinkAndQr } = await import("../src/phonePairLogic.ts");

auth.setNetInterfacesForTest({
  lo: [{ address: "127.0.0.1", family: "IPv4", internal: true, netmask: "255.0.0.0", mac: "00:00:00:00:00:00" }],
});

// Transpile PairDeviceModal.tsx standalone (same seam as test/pair-modal-apk.test.mjs).
const modDir = mkdtempSync(join(tmpdir(), "vs-lan-honest-modal-"));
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
const {
  PairDeviceModal,
  defaultPairNetworkMode,
  formatLanCertNotice: modalFormatLanCertNotice,
  mergeDevicesLanCert,
  resolvePairModalUrls,
} = await import(pathToFileURL(modFile).href);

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
  home = mkdtempSync(join(tmpdir(), "vs-lan-honest-"));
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
  if (meshnetIp === undefined || meshnetIp === null || meshnetIp === "") delete process.env.VIBESQUAD_MESHNET_IP;
  else process.env.VIBESQUAD_MESHNET_IP = meshnetIp;
  if (meshnetHost === undefined || meshnetHost === null || meshnetHost === "") delete process.env.VIBESQUAD_MESHNET_HOST;
  else process.env.VIBESQUAD_MESHNET_HOST = meshnetHost;
  if (lanIp === undefined || lanIp === null || lanIp === "") delete process.env.VIBESQUAD_LAN_IP;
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
  on() {},
});

async function callPairStart(readBody) {
  const res = fakeRes();
  await auth.handlePairStart(localReq(), res, readBody);
  return { status: res.statusCode, body: res.json() };
}

function callDevices() {
  const res = fakeRes();
  auth.handleDevices(localReq("/__vibesquad/devices", "GET"), res);
  return { status: res.statusCode, body: res.json() };
}

describe("lanCertCoverage: derived from served certificate SANs, fails closed", () => {
  test("ignores a lying meta.json and rejects prefix matches, missing cert, and corrupt cert", () => {
    const tls = auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_OLD });
    assert.deepEqual(auth.lanCertCoverage(LAN_OLD, MESH_IP, { certPem: tls.cert }), { covered: true, reason: null, oldIp: null });
    assert.equal(auth.lanCertCoverage("192.0.2.1", MESH_IP, { certPem: tls.cert }).covered, false, "no prefix match");

    // Rewrite meta.json to falsely claim LAN_NEW is in both CA and leaf.
    writeFileSync(join(home, "tls", "meta.json"), JSON.stringify({
      ca: { host: MESH_HOST, ip: MESH_IP, lanIp: LAN_NEW, v: 4 },
      leaf: { host: MESH_HOST, ip: MESH_IP, lanIp: LAN_NEW },
    }));
    const lied = auth.lanCertCoverage(LAN_NEW, MESH_IP, { certPem: tls.cert });
    assert.equal(lied.covered, false, "meta.json alone must never mark an uncovered IP as covered");
    assert.equal(lied.oldIp, LAN_OLD, "old LAN IP hint comes from the leaf SAN when meta.json disagrees");
    assert.match(lied.reason, /changed from 192\.0\.2\.10 to 192\.0\.2\.20/);
    assert.match(lied.reason, /certificate/);
    assert.match(lied.reason, /Meshnet/);

    // Missing and corrupt certificates fail closed.
    assert.equal(auth.lanCertCoverage(LAN_NEW, MESH_IP, { certPem: null }).covered, false);
    assert.equal(auth.lanCertCoverage(LAN_NEW, MESH_IP, { certPem: Buffer.from("not a cert") }).covered, false);
    assert.equal(auth.lanCertCoverage(LAN_NEW, null, { certPem: Buffer.from("not a cert") }).covered, false);
  });

  test("omits 'from <old>' when previous LAN IP is unknown", () => {
    auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_OLD });
    const tls = auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_NEW });
    writeFileSync(join(home, "tls", "meta.json"), "{}");
    const cov = auth.lanCertCoverage(LAN_NEW, MESH_IP, { certPem: tls.cert });
    assert.equal(cov.covered, false);
    assert.equal(cov.oldIp, null);
    assert.doesNotMatch(cov.reason, /changed from/);
    assert.match(cov.reason, /doesn't cover this PC's home network address \(192\.0\.2\.20\)/);
  });
});

describe("four openssl fixture scenarios: payload + rendered pairing window", () => {
  test("1. CA issued for LAN_OLD, server now on LAN_NEW with Meshnet: no LAN links, honest unavailable UI", async () => {
    auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_OLD });
    auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_NEW });
    setNetEnv({ meshnetIp: MESH_IP, lanIp: LAN_NEW });

    const { status, body: p } = await callPairStart();
    assert.equal(status, 200);
    assert.equal(p.lanIp, LAN_NEW);
    assert.equal(p.lanCertCovered, false);
    assert.equal(p.lanCertOldIp, LAN_OLD);
    assert.match(p.lanCertReason, /changed from 192\.0\.2\.10 to 192\.0\.2\.20/);
    assert.match(p.lanCertReason, /certificate phones trust doesn't cover/i);
    assert.match(p.lanCertReason, /use Meshnet/i);
    for (const k of ["lanPairUrl", "lanQrSvg", "lanHttpsUrl", "lanCaUrl", "lanDesktopInstallerUrl", "lanAndroidApkUrl"]) {
      assert.equal(p[k], null, `${k} must be null when LAN IP is not covered`);
    }
    assert.match(p.pairUrl, new RegExp(`^https://${esc(MESH_IP)}:4180/pair\\?code=`));
    assert.match(p.pairIpUrl, new RegExp(`^https://${esc(MESH_IP)}:4180/pair\\?code=`));
    assert.equal(p.caHttpUrl, `http://${MESH_IP}:4180/ca.crt`);
    assert.equal(p.desktopSetupHttpUrl, `https://${MESH_IP}:4180/VibeSquad-setup.exe`);
    assert.equal(p.androidApkHttpUrl, `https://${MESH_IP}:4180/VibeSquad.apk`);

    const authStatus = auth.getAuthStatus();
    assert.equal(authStatus.lanCertCovered, false);
    assert.equal("lanCertOldIp" in authStatus, false, "unauthenticated getAuthStatus must not expose lanCertOldIp");
    assert.equal("lanCertAction" in authStatus, false, "unauthenticated getAuthStatus must not expose lanCertAction");
    assert.equal("lanCertNextStep" in authStatus, false, "unauthenticated getAuthStatus must not expose lanCertNextStep");
    assert.doesNotMatch(authStatus.lanCertReason ?? "", /192\.0\.2\.10|changed from/, "unauthenticated getAuthStatus must not expose old IP in lanCertReason");
    assert.equal(authStatus.lanHttpsUrl, null);
    assert.equal(authStatus.lanCaUrl, null);
    assert.equal(authStatus.lanDesktopInstallerUrl, null);

    const { status: devStatus, body: dev } = callDevices();
    assert.equal(devStatus, 200);
    assert.equal(dev.lanCertCovered, false);
    assert.equal(dev.lanCertOldIp, LAN_OLD);
    assert.equal(dev.lanHttpsUrl, null);
    assert.equal(dev.lanCaUrl, null);
    assert.equal(dev.lanDesktopInstallerUrl, null);
    assert.equal(dev.lanAndroidApkUrl, null);

    const cliText = cli.formatPairOutput(p);
    assert.doesNotMatch(cliText, /LAN link:/);
    assert.match(cliText, /Home LAN:\s+unavailable/);

    // Rendered window defaults to Meshnet, refuses initialNetworkMode="lan", hides LAN hrefs, shows plain notice.
    assert.equal(defaultPairNetworkMode(MESH_IP, LAN_NEW, false), "meshnet");
    assert.equal(defaultPairNetworkMode("", LAN_NEW, false), "meshnet");
    const html = renderModal({ ...p, androidApkAvailable: true }, "owner", "lan");
    assert.match(html, /data-testid="pair-lan-unavailable"/);
    assert.match(html, /pair-lan-unavailable is-info/, "Meshnet working uses neutral info style");
    assert.match(html, /HOME WI-FI UNAVAILABLE/);
    assert.doesNotMatch(html, /HOME LAN UNAVAILABLE/, "use Home Wi-Fi consistently");
    assert.doesNotMatch(html.match(/id="pair-lan-unavailable-text"[^>]*>([^<]+)</)[1], /192\.0\.2\.(10|20)/, "no raw IP in banner");
    assert.match(html, /NordVPN Meshnet/);
    assert.doesNotMatch(html, /Restart VibeSquad/i, "never suggest restart when Meshnet exists");
    assert.doesNotMatch(html, /certificate phones trust/i, "plain wording in modal banner");
    assert.doesNotMatch(html, /href="https?:\/\/192\.0\.2\.20/);
    assert.match(html, new RegExp(`href="https://${esc(MESH_IP)}:4180/VibeSquad\\.apk"`));
    assert.match(html, new RegExp(`href="https://${esc(MESH_IP)}:4180/VibeSquad-setup\\.exe"`));
    assert.match(html, /Meshnet only right now/);
    assert.doesNotMatch(html, /auto-discovers Home (?:LAN|Wi-Fi) first/);
    assert.doesNotMatch(html, /security certificate built in \(Home (?:LAN|Wi-Fi) \+ Meshnet\)/);
    assert.match(html, /data-testid="pair-server-lan-unavailable"/);

    // resolvePairModalUrls never returns any uncovered LAN URL even if passed stale fields.
    const resolved = resolvePairModalUrls({
      pair: {
        ...p,
        lanPairUrl: `https://${LAN_NEW}:4180/pair?code=123456`,
        lanQrSvg: "<svg id='bad-lan'></svg>",
        lanCaUrl: `http://${LAN_NEW}:4180/ca.crt`,
        lanDesktopInstallerUrl: `https://${LAN_NEW}:4180/VibeSquad-setup.exe`,
        lanAndroidApkUrl: `https://${LAN_NEW}:4180/VibeSquad.apk`,
        pairIpUrl: `https://${LAN_NEW}:4180/pair?code=123456`,
        qrSvgIp: "<svg id='bad-ip'></svg>",
      },
      meta: null,
      networkMode: "lan",
      useIpMode: true,
    });
    assert.equal(resolved.isLan, false);
    assert.equal(resolved.lanIp, "");
    assert.equal(resolved.lanCertBlocked, true);
    assert.equal(resolved.activePairUrl, p.pairUrl);
    assert.doesNotMatch(resolved.activeQrSvg, /bad-lan|bad-ip/);
    assert.equal(resolved.caUrl, `http://${MESH_IP}:4180/ca.crt`);
    assert.equal(resolved.setupUrl, `https://${MESH_IP}:4180/VibeSquad-setup.exe`);
    assert.equal(resolved.apkUrl, `https://${MESH_IP}:4180/VibeSquad.apk`);

    // phonePairLinkAndQr never falls back to LAN when lanCertCovered === false.
    assert.deepEqual(
      phonePairLinkAndQr({
        lanIp: LAN_NEW,
        lanCertCovered: false,
        lanPairUrl: `https://${LAN_NEW}:4180/pair?code=1`,
        lanQrSvg: "<svg id='lan'/>",
        pairUrl: `https://${LAN_NEW}:4180/pair?code=1`,
        qrSvg: "<svg id='host'/>",
        pairIpUrl: `https://${LAN_NEW}:4180/pair?code=1`,
        qrSvgIp: "<svg id='ip'/>",
      }),
      { link: "", qr: "" },
    );
    assert.deepEqual(
      phonePairLinkAndQr({
        lanIp: LAN_NEW,
        lanCertCovered: false,
        lanPairUrl: `https://${LAN_NEW}:4180/pair?code=1`,
        lanQrSvg: "<svg id='lan'/>",
        pairIpUrl: `https://${MESH_IP}:4180/pair?code=1`,
        qrSvgIp: "<svg id='mesh'/>",
      }),
      { link: `https://${MESH_IP}:4180/pair?code=1`, qr: "<svg id='mesh'/>" },
    );
  });

  test("2. CA and leaf match current LAN IP with Meshnet: LAN links and UI unchanged", async () => {
    auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_OLD });
    setNetEnv({ meshnetIp: MESH_IP, lanIp: LAN_OLD });

    const { status, body: p } = await callPairStart();
    assert.equal(status, 200);
    assert.equal(p.lanCertCovered, true);
    assert.equal(p.lanCertReason, null);
    assert.equal(p.lanCertOldIp, null);
    assert.match(p.lanPairUrl, new RegExp(`^https://${esc(LAN_OLD)}:4180/pair\\?code=${p.code}`));
    assert.match(p.lanQrSvg, /<svg/);
    assert.equal(p.lanHttpsUrl, `https://${LAN_OLD}:4180`);
    assert.equal(p.lanCaUrl, `http://${LAN_OLD}:4180/ca.crt`);
    assert.equal(p.lanDesktopInstallerUrl, `https://${LAN_OLD}:4180/VibeSquad-setup.exe`);
    assert.equal(p.lanAndroidApkUrl, `https://${LAN_OLD}:4180/VibeSquad.apk`);

    const html = renderModal({ ...p, androidApkAvailable: true }, "owner", "lan");
    assert.doesNotMatch(html, /data-testid="pair-lan-unavailable"/);
    assert.match(html, /data-testid="pair-summary-text"[^>]*>.*?<b>Home Wi-Fi<\/b>/);
    assert.match(html, new RegExp(`href="https://${esc(LAN_OLD)}:4180/VibeSquad\\.apk"`));
    assert.match(html, /Found automatically on your network/);
    assert.match(html, /auto-discovers Home Wi-Fi first/);
  });

  test("3. LAN-only host (no Meshnet), LAN IP covered: offers Home LAN normally", async () => {
    auth.ensureTls({ meshnetIp: "", meshnetHost: "", lanIp: LAN_OLD });
    setNetEnv({ meshnetIp: "", meshnetHost: "", lanIp: LAN_OLD });

    const { status, body: p } = await callPairStart();
    assert.equal(status, 200);
    assert.equal(p.lanCertCovered, true);
    assert.equal(p.lanIp, LAN_OLD);
    assert.match(p.pairUrl, new RegExp(`^https://${esc(LAN_OLD)}:4180/pair\\?code=${p.code}`));
    assert.match(p.lanPairUrl, new RegExp(`^https://${esc(LAN_OLD)}:4180/pair\\?code=${p.code}`));
    assert.match(p.lanQrSvg, /<svg/);

    const html = renderModal({ ...p, androidApkAvailable: true });
    assert.doesNotMatch(html, /data-testid="pair-lan-unavailable"/);
    assert.match(html, /data-testid="pair-summary-text"[^>]*>.*?<b>Home Wi-Fi<\/b>/);
    assert.match(html, new RegExp(`href="https://${esc(LAN_OLD)}:4180/VibeSquad\\.apk"`));
  });

  test("4. No Meshnet AND served leaf doesn't cover LAN IP: 503 from pair/start, no dead QR or LAN links", async () => {
    // Issue CA for LAN_OLD with Meshnet, re-issue leaf on LAN_NEW (keeps CA, omits LAN_NEW), then drop Meshnet IP
    // while the server keeps serving that cached leaf (exact real-world case when Meshnet drops after boot).
    auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_OLD });
    auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_NEW });
    setNetEnv({ meshnetIp: "", meshnetHost: "", lanIp: LAN_NEW });

    // Seed a prior live code to confirm 503 never leaves a live pairing code behind.
    // Note: this fixture's stored tls/meta.json has ca.ip = MESH_IP (Meshnet CA, Meshnet currently down),
    // so it must NEVER advise a restart (which would rotate the main CA and break paired phones).
    auth.createPairCode();
    assert.equal(auth.liveCodeCountForTest(), 1);
    const { status, body: p } = await callPairStart();
    assert.equal(status, 503);
    assert.equal(auth.liveCodeCountForTest(), 0, "503 must leave no live pairing code behind");
    assert.equal(p.lanCertCovered, false);
    assert.equal(p.lanCertOldIp, LAN_OLD);
    assert.equal(p.lanIp, LAN_NEW);
    assert.equal(p.lanCertAction, "turn-on-meshnet");
    assert.equal(p.lanCertNextStep, "Home Wi-Fi pairing is unavailable while NordVPN Meshnet is off. Turn NordVPN Meshnet back on, then reopen this window.");
    assert.doesNotMatch(p.lanCertNextStep, /back on on/i);
    assert.doesNotMatch(p.lanCertNextStep, /restart/i, "never advise restart when stored CA has Meshnet ca.ip");
    assert.match(p.error, /Phone pairing isn't available right now/i);
    assert.match(p.error, /changed from 192\.0\.2\.10 to 192\.0\.2\.20/);
    assert.equal("code" in p, false);
    assert.equal("pairUrl" in p, false);
    assert.equal("qrSvg" in p, false);
    assert.equal("lanPairUrl" in p, false);

    // Unauthenticated getAuthStatus must NOT expose lanCertNextStep, lanCertAction, lanCertOldIp, or old IP inside lanCertReason.
    const authStatus = auth.getAuthStatus();
    assert.equal(authStatus.lanCertCovered, false);
    assert.equal(authStatus.caHttpUrl, null);
    assert.equal(authStatus.desktopSetupHttpUrl, null);
    assert.equal(authStatus.lanHttpsUrl, null);
    assert.equal("lanCertNextStep" in authStatus, false, "unauthenticated auth/status must not expose next-step field");
    assert.equal("lanCertAction" in authStatus, false, "unauthenticated auth/status must not expose lanCertAction");
    assert.equal("lanCertOldIp" in authStatus, false, "unauthenticated auth/status must not expose lanCertOldIp");
    assert.doesNotMatch(authStatus.lanCertReason ?? "", /192\.0\.2\.10|changed from/, "unauthenticated auth/status must not expose old IP in reason");

    const { body: dev } = callDevices();
    assert.equal(dev.lanCertCovered, false);
    assert.equal(dev.caHttpUrl, null);
    assert.equal(dev.lanHttpsUrl, null);
    assert.equal(dev.lanAndroidApkUrl, null);
    assert.equal(dev.lanCertAction, "turn-on-meshnet");
    assert.equal(dev.lanCertNextStep, "Home Wi-Fi pairing is unavailable while NordVPN Meshnet is off. Turn NordVPN Meshnet back on, then reopen this window.");

    // Non-owner scopes (bug-tester / owner-playtest) must NOT receive lanCertNextStep or lanCertAction from pair/start.
    for (const nonOwnerScope of [{ role: "owner-playtest", allowedTeams: null }, { role: "bug-tester", allowedTeams: ["alpha"] }]) {
      const nonOwner = await callPairStart(async () => nonOwnerScope);
      assert.equal(nonOwner.status, 503);
      assert.equal("lanCertNextStep" in nonOwner.body, false, `${nonOwnerScope.role} must not expose lanCertNextStep`);
      assert.equal("lanCertAction" in nonOwner.body, false, `${nonOwnerScope.role} must not expose lanCertAction`);
    }

    const html = renderModal({
      code: "123456",
      pairUrl: "",
      pairIpUrl: "",
      meshnetHost: "",
      meshnetIp: "",
      lanIp: LAN_NEW,
      lanCertCovered: false,
      lanCertOldIp: LAN_OLD,
      lanCertReason: p.lanCertReason,
      lanCertAction: p.lanCertAction,
      lanCertNextStep: p.lanCertNextStep,
      lanPairUrl: null,
      lanQrSvg: null,
      lanHttpsUrl: null,
      lanCaUrl: null,
      lanDesktopInstallerUrl: null,
      lanAndroidApkUrl: null,
      caHttpUrl: "",
      androidApkAvailable: true,
      caFingerprint: { full: "aa".repeat(32), short: "aaaa:aaaa" },
      expiresAt: Date.now() + 300_000,
      qrSvg: "<svg id='must-not-render'></svg>",
      qrSvgIp: "<svg id='must-not-render'></svg>",
    });
    assert.match(html, /data-testid="pair-lan-unavailable"/);
    assert.doesNotMatch(html, /pair-lan-unavailable is-info/, "nothing-usable banner keeps error style");
    assert.match(html, /PHONE PAIRING UNAVAILABLE/);
    const bannerText = html.match(/id="pair-lan-unavailable-text"[^>]*>([^<]+)</)[1];
    assert.doesNotMatch(bannerText, /192\.0\.2\.(10|20)/, "no raw IP in banner");
    assert.doesNotMatch(bannerText, /back on on/i);
    assert.match(bannerText, /Turn NordVPN Meshnet back on, then reopen this window/);
    assert.doesNotMatch(html, /restart/i, "stored Meshnet CA must never advise restart");
    assert.doesNotMatch(html, /certificate phones trust/i);
    assert.doesNotMatch(html, /data-testid="pair-phone-card"/, "steps 1-3 replaced by single message");
    assert.doesNotMatch(html, /data-testid="pair-browser-details"/, "Use a browser instead replaced");
    assert.doesNotMatch(html, /data-testid="pair-error"/, "no repeated footer error");
    assert.doesNotMatch(html, /Home LAN certificate doesn/, "no repeated summary suffix");
    assert.doesNotMatch(html, /must-not-render/, "must never render a dead QR");
    assert.doesNotMatch(html, /href="https?:\/\/192\.0\.2\.20/);
    assert.doesNotMatch(html, /data-testid="download-android-apk"/);
    assert.doesNotMatch(html, /data-testid="download-desktop-app"/);
    assert.doesNotMatch(html, /data-testid="ca-http-link"/);
    assert.match(html, /data-testid="desktop-installer-unavailable"/);

    // Missing lanCertNextStep/lanCertAction (e.g. old server / non-owner) fails safe: neutral message, never advises restart.
    const unknownStep = renderModal({
      code: "123456",
      pairUrl: null,
      pairIpUrl: null,
      meshnetHost: "",
      meshnetIp: "",
      lanIp: LAN_NEW,
      lanCertCovered: false,
      lanCertOldIp: null,
      lanCertReason: null,
      lanCertAction: null,
      lanCertNextStep: null,
      caHttpUrl: null,
      caFingerprint: { full: "aa".repeat(32), short: "aaaa:aaaa" },
      expiresAt: Date.now() + 300_000,
      qrSvg: null,
      qrSvgIp: null,
    });
    assert.doesNotMatch(unknownStep, /address changed/i);
    assert.doesNotMatch(unknownStep, /restart/i);
    assert.match(unknownStep, /Home Wi-Fi pairing isn(?:'|&#x27;)t available right now/);
  });

  test("4b. Stored CA mode decides action/next-step (L1 exact IPv4 / empty string rules): Meshnet down vs invalid/missing vs LAN-only empty ca.ip", async () => {
    const PUB_B64 = Buffer.alloc(32, 0x43).toString("base64");
    const HOST_ID = "c29tZS1yZWxheS1ob3N0LWlkLTEyMzQ1Ng";
    const metaPath = join(home, "tls", "meta.json");

    // Case A: Stored Meshnet CA (valid IPv4), Meshnet down now -> turn Meshnet back on, NEVER restart.
    auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_OLD });
    auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_NEW });
    setNetEnv({ meshnetIp: "", meshnetHost: "", lanIp: LAN_NEW });
    const meshDown = await callPairStart();
    assert.equal(meshDown.status, 503);
    assert.equal(meshDown.body.lanCertAction, "turn-on-meshnet");
    assert.equal(meshDown.body.lanCertNextStep, "Home Wi-Fi pairing is unavailable while NordVPN Meshnet is off. Turn NordVPN Meshnet back on, then reopen this window.");
    assert.doesNotMatch(meshDown.body.lanCertNextStep, /restart/i);

    // Case B: Metadata missing -> unverified, NEVER restart.
    rmSync(metaPath, { force: true });
    const metaMissing = await callPairStart();
    assert.equal(metaMissing.status, 503);
    assert.equal(metaMissing.body.lanCertAction, "unverified");
    assert.doesNotMatch(metaMissing.body.lanCertNextStep, /restart/i);
    assert.match(metaMissing.body.lanCertNextStep, /couldn't be verified/);
    assert.match(metaMissing.body.lanCertNextStep, /Close and reopen this window/);

    // Case B2: Metadata corrupt (and verify strictly read-only: bytes untouched on disk).
    const corruptRaw = "{not valid json";
    writeFileSync(metaPath, corruptRaw);
    const metaCorrupt = await callPairStart();
    assert.equal(metaCorrupt.status, 503);
    assert.equal(metaCorrupt.body.lanCertAction, "unverified");
    assert.doesNotMatch(metaCorrupt.body.lanCertNextStep, /restart/i);
    assert.equal(readFileSync(metaPath, "utf8"), corruptRaw, "meta.json must not be modified");

    // Case B3: L1 — non-empty whitespace, invalid IPv4, padded IPv4, missing ca.ip, non-string ca.ip -> ALL "unverified", NEVER restart!
    for (const badCa of [
      { lanIp: LAN_OLD },
      { ip: null, lanIp: LAN_OLD },
      { ip: 12345, lanIp: LAN_OLD },
      { ip: "   ", lanIp: LAN_OLD },
      { ip: "999.999.999.999", lanIp: LAN_OLD },
      { ip: "not-an-ip", lanIp: LAN_OLD },
      { ip: ` ${MESH_IP} `, lanIp: LAN_OLD },
    ]) {
      writeFileSync(metaPath, JSON.stringify({ ca: badCa }));
      const r = await callPairStart();
      assert.equal(r.status, 503);
      assert.equal(r.body.lanCertAction, "unverified", `ca=${JSON.stringify(badCa)} must be unverified`);
      assert.doesNotMatch(r.body.lanCertNextStep, /restart/i, `ca=${JSON.stringify(badCa)} must never advise restart`);
    }

    // Case C: Stored LAN-only CA (explicit ca.ip === "") -> ONLY case that advises restart + re-pair.
    auth.resetTlsCacheForTest();
    auth.ensureTls({ meshnetIp: "", meshnetHost: "", lanIp: LAN_OLD });
    setNetEnv({ meshnetIp: "", meshnetHost: "", lanIp: LAN_NEW });
    const lanOnly = await callPairStart();
    assert.equal(lanOnly.status, 503);
    assert.equal(lanOnly.body.lanCertAction, "restart");
    assert.equal(
      lanOnly.body.lanCertNextStep,
      "Restart VibeSquad on this PC, then reopen this window. Phones you paired over home Wi-Fi will need to pair again.",
    );

    const lanOnlyHtml = renderModal({
      code: "123456",
      pairUrl: null,
      pairIpUrl: null,
      meshnetHost: "",
      meshnetIp: "",
      lanIp: LAN_NEW,
      lanCertCovered: false,
      lanCertOldIp: LAN_OLD,
      lanCertAction: lanOnly.body.lanCertAction,
      lanCertNextStep: lanOnly.body.lanCertNextStep,
      caHttpUrl: null,
      caFingerprint: { full: "aa".repeat(32), short: "aaaa:aaaa" },
      expiresAt: Date.now() + 300_000,
      qrSvg: null,
      qrSvgIp: null,
    });
    const lanOnlyBanner = lanOnlyHtml.match(/id="pair-lan-unavailable-text"[^>]*>([^<]+)</)[1];
    assert.doesNotMatch(lanOnlyBanner, /192\.0\.2\.(10|20)/, "no raw IP in banner");
    assert.match(lanOnlyBanner, /Restart VibeSquad on this PC, then reopen this window/);
    assert.match(lanOnlyBanner, /Phones you paired over home Wi-Fi will need to pair again/);

    // Case C with relay running -> short relay line mentioning restart.
    auth.setRelayStatusProvider(() => ({
      endpoint: "wss://relay.example/ws",
      hostId: HOST_ID,
      pub: PUB_B64,
      running: true,
      connected: true,
    }));
    const lanOnlyRelay = await callPairStart();
    assert.equal(lanOnlyRelay.status, 200);
    assert.equal(lanOnlyRelay.body.lanCertAction, "restart");
    assert.match(lanOnlyRelay.body.lanCertNextStep, /restart/i);
    assert.match(lanOnlyRelay.body.lanCertNextStep, /relay link below/i);
  });

  test("5. No Meshnet, uncovered LAN, relay running: 200 with relay offer, null direct links, no 'null' host", async () => {
    const PUB_B64 = Buffer.alloc(32, 0x42).toString("base64");
    const HOST_ID = "c29tZS1yZWxheS1ob3N0LWlkLTEyMzQ1Ng";
    auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_OLD });
    auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_NEW });
    setNetEnv({ meshnetIp: "", meshnetHost: "", lanIp: LAN_NEW });
    auth.setRelayStatusProvider(() => ({
      endpoint: "wss://relay.example/ws",
      hostId: HOST_ID,
      pub: PUB_B64,
      running: true,
      connected: true,
    }));

    const { status, body: p } = await callPairStart();
    assert.equal(status, 200);
    assert.equal(p.lanCertCovered, false);
    assert.match(p.lanCertNextStep, /Turn NordVPN Meshnet back on/i);
    assert.doesNotMatch(p.lanCertNextStep, /restart/i, "stored Meshnet CA + relay must never advise restart");
    assert.ok(p.relay?.link?.startsWith("vibesquad://pair#"), "relay link present");
    assert.ok(p.relay?.browserLink?.startsWith("https://relay.example/pair#"), "relay browserLink present");
    assert.match(p.relay?.qrSvg ?? "", /<svg/);
    for (const k of [
      "pairUrl",
      "pairIpUrl",
      "qrSvg",
      "qrSvgIp",
      "lanPairUrl",
      "lanQrSvg",
      "lanHttpsUrl",
      "lanCaUrl",
      "lanDesktopInstallerUrl",
      "lanAndroidApkUrl",
      "caHttpUrl",
      "desktopSetupHttpUrl",
      "androidApkHttpUrl",
    ]) {
      assert.equal(p[k], null, `${k} must be null in relay-only uncovered-LAN mode`);
    }
    assert.doesNotMatch(JSON.stringify(p), /https?:\/\/null[:/]|":\/\/null/i, "no link may contain null as host");

    const html = renderModal(p);
    assert.match(html, /data-testid="pair-lan-unavailable"/);
    assert.match(html, /pair-lan-unavailable is-info/, "relay-only uses neutral info banner");
    assert.match(html, /Relay only/);
    assert.match(html, /Turn NordVPN Meshnet back on/i);
    assert.doesNotMatch(html, /back on on/i);
    assert.doesNotMatch(html, /restart/i);
    assert.match(html, /data-testid="relay-pair-card"/);
    assert.match(html, /works anywhere/i);
    assert.doesNotMatch(html, /away from home Wi-Fi/i);
    assert.match(html, /data-testid="relay-pair-link"/);
    assert.doesNotMatch(html, /data-testid="pair-phone-card"/);
    assert.doesNotMatch(html, /data-testid="pair-browser-details"/);
    assert.doesNotMatch(html, /certificate phones trust/i);
  });
});

describe("round-4 checks: L2 read-only hint, L3 shared formatter, L4 stale clearing, Review M1, UX m5", () => {
  test("L2: readOldLanIpHint does not rewrite BOM or record config warnings", () => {
    const tls = auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_OLD });
    const metaPath = join(home, "tls", "meta.json");
    const bomValid = `\uFEFF${JSON.stringify({ ca: { host: MESH_HOST, ip: MESH_IP, lanIp: LAN_OLD, v: 4 } })}`;
    writeFileSync(metaPath, bomValid, "utf8");
    clearAllConfigWarnings();
    const res1 = auth.lanCertCoverage(LAN_NEW, MESH_IP, { certPem: tls.cert });
    assert.equal(res1.oldIp, LAN_OLD);
    assert.equal(readFileSync(metaPath, "utf8"), bomValid, "BOM must not be rewritten by readOldLanIpHint");
    assert.deepEqual(getConfigWarnings(), [], "no config warning recorded for BOM");

    const bomCorrupt = "\uFEFF{corrupt json";
    writeFileSync(metaPath, bomCorrupt, "utf8");
    clearAllConfigWarnings();
    const res2 = auth.lanCertCoverage(LAN_NEW, MESH_IP, { certPem: tls.cert });
    assert.equal(res2.oldIp, LAN_OLD, "falls back to leaf SAN");
    assert.equal(readFileSync(metaPath, "utf8"), bomCorrupt, "corrupt BOM file must not be modified");
    assert.deepEqual(getConfigWarnings(), [], "no config warning recorded for corrupt meta.json");
  });

  test("L3 + UX M1/m1/m2/m3: single shared formatLanCertNotice over all combinations", () => {
    assert.equal(modalFormatLanCertNotice, formatLanCertNotice, "PairDeviceModal and PhonePairSheet share one formatter");
    const actions = ["turn-on-meshnet", "restart", "unverified", null];
    const bools = [false, true];
    const surfaces = ["modal", "phone"];
    for (const lanCertAction of actions) {
      for (const hasMeshnet of bools) {
        for (const hasRelay of bools) {
          for (const surface of surfaces) {
            const retryLabel = hasRelay ? "New code" : "Pair another device";
            const msg = formatLanCertNotice({
              lanIp: LAN_NEW,
              lanCertOldIp: LAN_OLD,
              lanCertAction,
              lanCertNextStep: null,
              hasMeshnet,
              hasRelay,
              surface,
              retryLabel,
            });
            assert.doesNotMatch(msg, /192\.0\.2\.(10|20)/, `no raw IP for ${lanCertAction}/${hasMeshnet}/${hasRelay}/${surface}`);
            assert.doesNotMatch(msg, /back on on/i, "no double 'on'");
            assert.doesNotMatch(msg, /Home LAN/i, "say Home Wi-Fi everywhere");
            if (lanCertAction === "restart" && !hasMeshnet) {
              assert.match(msg, /restart/i, "restart action mentions restart");
            } else {
              assert.doesNotMatch(msg, /restart/i, `never advise restart for ${lanCertAction}/${hasMeshnet}/${hasRelay}/${surface}`);
            }
            if (surface === "phone") {
              assert.doesNotMatch(msg, /\bthis PC\b/i, "phone wording must not say 'this PC'");
              assert.doesNotMatch(msg, /open this window|reopen this window/i, "phone wording must not reference a window");
              if (!hasMeshnet && !hasRelay) {
                assert.ok(msg.includes(`tap ${retryLabel} here`) || msg.includes(`Tap ${retryLabel} here`), `phone uses real retryLabel '${retryLabel}': ${msg}`);
              }
            }
          }
        }
      }
    }
  });

  test("UX m5: modal shows 'Checking…' before first pair/start answer when initialPair is null", () => {
    const html = renderModal(null);
    assert.match(html, /data-testid="pair-summary-text"[^>]*>.*?<b>Checking…<\/b>/);
    assert.match(html, /data-testid="pair-checking"/);
    assert.doesNotMatch(html, /NordVPN Meshnet/, "must not flash Meshnet before first answer");
    assert.doesNotMatch(html, /check Wi-Fi or Meshnet/, "must not warn before first answer");
  });

  test("mergeDevicesLanCert (Review M1 + L4): defers false while mintInFlight, applies once idle, clears stale fields", () => {
    // While mint is in flight and pair/start has not settled, /devices false stays deferred (hidden).
    assert.deepEqual(
      mergeDevicesLanCert({
        pairSettled: false,
        mintInFlight: true,
        pairLanCert: null,
        prevMeta: null,
        devices: { lanIp: LAN_NEW, lanCertCovered: false, lanCertReason: "uncovered", lanCertOldIp: LAN_OLD, lanCertAction: "turn-on-meshnet", lanCertNextStep: "step" },
      }),
      { lanIp: LAN_NEW, lanCertCovered: null, lanCertReason: null, lanCertOldIp: null, lanCertAction: null, lanCertNextStep: null },
    );
    // Once mint is no longer in flight (role switch / error / early 503) and pairSettled is still false, apply /devices false!
    assert.deepEqual(
      mergeDevicesLanCert({
        pairSettled: false,
        mintInFlight: false,
        pairLanCert: null,
        prevMeta: null,
        devices: { lanIp: LAN_NEW, lanCertCovered: false, lanCertReason: "uncovered", lanCertOldIp: LAN_OLD, lanCertAction: "turn-on-meshnet", lanCertNextStep: "step" },
      }),
      { lanIp: LAN_NEW, lanCertCovered: false, lanCertReason: "uncovered", lanCertOldIp: LAN_OLD, lanCertAction: "turn-on-meshnet", lanCertNextStep: "step" },
    );
    // L4: once pair/start settles without lanCertNextStep/lanCertAction, clear previous meta values.
    assert.deepEqual(
      mergeDevicesLanCert({
        pairSettled: true,
        mintInFlight: false,
        pairLanCert: { lanIp: LAN_OLD, lanCertCovered: true, lanCertReason: null, lanCertOldIp: null },
        prevMeta: { lanIp: LAN_OLD, lanCertCovered: false, lanCertReason: "old", lanCertOldIp: LAN_OLD, lanCertAction: "restart", lanCertNextStep: "old restart" },
        devices: { lanIp: LAN_OLD, lanCertCovered: false, lanCertReason: "stale", lanCertOldIp: null, lanCertAction: "restart", lanCertNextStep: "stale" },
      }),
      { lanIp: LAN_OLD, lanCertCovered: true, lanCertReason: null, lanCertOldIp: null, lanCertAction: null, lanCertNextStep: null },
    );
    // Once pair/start settled with covered:false (503), a late /devices true does not clear it.
    assert.deepEqual(
      mergeDevicesLanCert({
        pairSettled: true,
        mintInFlight: false,
        pairLanCert: { lanIp: LAN_NEW, lanCertCovered: false, lanCertReason: "uncovered", lanCertOldIp: LAN_OLD, lanCertAction: "turn-on-meshnet", lanCertNextStep: "turn on" },
        prevMeta: null,
        devices: { lanIp: LAN_NEW, lanCertCovered: true, lanCertReason: null, lanCertOldIp: null },
      }),
      { lanIp: LAN_NEW, lanCertCovered: false, lanCertReason: "uncovered", lanCertOldIp: LAN_OLD, lanCertAction: "turn-on-meshnet", lanCertNextStep: "turn on" },
    );
  });

  test("L4: PairDeviceModal uses ?? null (never ?? prev) for lanCertNextStep/lanCertAction on both pair/start branches", () => {
    assert.doesNotMatch(modalSrc, /data\.lanCertNextStep\s*\?\?\s*prev/);
    assert.doesNotMatch(modalSrc, /data\.lanCertAction\s*\?\?\s*prev/);
    assert.match(modalSrc, /lanCertNextStep:\s*data\.lanCertNextStep\s*\?\?\s*null/);
    assert.match(modalSrc, /lanCertAction:\s*data\.lanCertAction\s*\?\?\s*null/);
  });
});

describe("update.json, late /devices ordering, unavailable buttons, and phone sheet notice", () => {
  test("update.json: remote request with uncovered LAN and no Meshnet returns available:false (no 127.0.0.1); loopback keeps local behavior", () => {
    auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_OLD });
    auth.ensureTls({ meshnetIp: MESH_IP, meshnetHost: MESH_HOST, lanIp: LAN_NEW });
    setNetEnv({ meshnetIp: "", meshnetHost: "", lanIp: LAN_NEW });

    const remoteReq = {
      url: "/__vibesquad/desktop/update.json",
      method: "GET",
      headers: { host: `${LAN_NEW}:4180` },
      socket: { remoteAddress: "192.0.2.55", localAddress: LAN_NEW, localPort: 4180 },
    };
    const remoteRes = fakeRes();
    api.handleDesktopUpdateJson(remoteReq, remoteRes, resolve(import.meta.dirname, ".."));
    assert.equal(remoteRes.statusCode, 200);
    const remoteBody = remoteRes.json();
    assert.equal(remoteBody.available, false);
    assert.equal(remoteBody.url, null);
    assert.deepEqual(remoteBody.platforms, {});
    assert.doesNotMatch(remoteRes.body, /127\.0\.0\.1/);

    const localRes = fakeRes();
    api.handleDesktopUpdateJson(localReq("/__vibesquad/desktop/update.json", "GET"), localRes, resolve(import.meta.dirname, ".."));
    assert.equal(localRes.statusCode, 200);
    const localBody = localRes.json();
    assert.equal(localBody.url, "http://127.0.0.1:4180/__vibesquad/desktop/VibeSquad-setup.exe");
    assert.equal(localBody.platforms["windows-x86_64"].url, localBody.url);
  });

  test("mergeDevicesLanCert: late /devices false never flashes while pending or overrides settled pair/start", () => {
    // While pair/start is pending and mint is in flight, a /devices false does not trigger unavailable banner.
    assert.deepEqual(
      mergeDevicesLanCert({
        pairSettled: false,
        mintInFlight: true,
        pairLanCert: null,
        prevMeta: null,
        devices: { lanIp: LAN_NEW, lanCertCovered: false, lanCertReason: "stale", lanCertOldIp: LAN_OLD },
      }),
      { lanIp: LAN_NEW, lanCertCovered: null, lanCertReason: null, lanCertOldIp: null, lanCertAction: null, lanCertNextStep: null },
    );
    // Once pair/start settled with covered:true, a late /devices false must NOT override it.
    assert.deepEqual(
      mergeDevicesLanCert({
        pairSettled: true,
        pairLanCert: { lanIp: LAN_OLD, lanCertCovered: true, lanCertReason: null, lanCertOldIp: null },
        prevMeta: { lanIp: LAN_OLD, lanCertCovered: true, lanCertReason: null, lanCertOldIp: null },
        devices: { lanIp: LAN_OLD, lanCertCovered: false, lanCertReason: "stale", lanCertOldIp: null },
      }),
      { lanIp: LAN_OLD, lanCertCovered: true, lanCertReason: null, lanCertOldIp: null, lanCertAction: null, lanCertNextStep: null },
    );
    // Once pair/start settled with covered:false (503), a late /devices does not clear it.
    assert.deepEqual(
      mergeDevicesLanCert({
        pairSettled: true,
        pairLanCert: { lanIp: LAN_NEW, lanCertCovered: false, lanCertReason: "uncovered", lanCertOldIp: LAN_OLD },
        prevMeta: null,
        devices: { lanIp: LAN_NEW, lanCertCovered: true, lanCertReason: null, lanCertOldIp: null },
      }),
      { lanIp: LAN_NEW, lanCertCovered: false, lanCertReason: "uncovered", lanCertOldIp: LAN_OLD, lanCertAction: null, lanCertNextStep: null },
    );
  });

  test("options panel marks both Home LAN and Meshnet unavailable with aria-describedby and hides Host/IP toggle when no Meshnet", () => {
    // initialRole="bug-tester" auto-expands the options panel for SSR inspection.
    const html = renderModal(
      {
        code: "123456",
        pairUrl: null,
        pairIpUrl: null,
        meshnetHost: "",
        meshnetIp: "",
        lanIp: LAN_NEW,
        lanCertCovered: false,
        lanCertOldIp: LAN_OLD,
        caHttpUrl: null,
        caFingerprint: { full: "aa".repeat(32), short: "aaaa:aaaa" },
        expiresAt: Date.now() + 300_000,
        qrSvg: null,
        qrSvgIp: null,
      },
      "bug-tester",
    );
    assert.match(html, /id="pair-lan-unavailable-text"/);
    const lanBtn = html.match(/<button[^>]*data-testid="mode-home-lan"[^>]*>/)[0];
    const meshBtn = html.match(/<button[^>]*data-testid="mode-meshnet"[^>]*>/)[0];
    assert.match(lanBtn, /class="is-unavailable"/);
    assert.match(lanBtn, /disabled=""/);
    assert.match(lanBtn, /aria-describedby="pair-lan-unavailable-text"/);
    assert.match(meshBtn, /class="is-unavailable"/);
    assert.match(meshBtn, /disabled=""/);
    assert.match(meshBtn, /aria-describedby="pair-lan-unavailable-text"/);
    assert.doesNotMatch(html, /data-testid="pair-meshnet-addr-mode"/, "Host/IP toggle hidden when no Meshnet");
    assert.doesNotMatch(html, /certificate phones trust/i);
  });

  test("phone sheet puts the plain-language notice right after the mint button and above Paired Devices", () => {
    const sheetSrc = readFileSync(resolve(import.meta.dirname, "..", "src", "PhonePairSheet.tsx"), "utf8");
    const mintIdx = sheetSrc.indexOf('data-testid="phone-pair-mint"');
    const noticeIdx = sheetSrc.indexOf('data-testid="phone-pair-lan-unavailable"');
    const codeIdx = sheetSrc.indexOf('data-testid="phone-pair-code-card"');
    const devicesIdx = sheetSrc.indexOf('data-testid="phone-pair-devices"');
    assert.ok(mintIdx > 0 && noticeIdx > mintIdx && noticeIdx < codeIdx && noticeIdx < devicesIdx);
    assert.equal(sheetSrc.indexOf('data-testid="phone-pair-lan-unavailable"', noticeIdx + 1), -1, "single notice location");

    assert.match(formatLanCertNotice({ lanIp: LAN_NEW, lanCertOldIp: LAN_OLD, hasMeshnet: true }), /Use NordVPN Meshnet/);
    assert.doesNotMatch(formatLanCertNotice({ lanIp: LAN_NEW, lanCertOldIp: LAN_OLD, hasMeshnet: true }), /Restart/i);
    assert.match(
      formatLanCertNotice({
        lanCertAction: "turn-on-meshnet",
        hasMeshnet: false,
        surface: "phone",
        retryLabel: "Pair another device",
      }),
      /On your PC: turn NordVPN Meshnet back on, then tap Pair another device here/,
    );
    assert.doesNotMatch(
      formatLanCertNotice({
        lanCertAction: "turn-on-meshnet",
        hasMeshnet: false,
        surface: "phone",
        retryLabel: "Pair another device",
      }),
      /Restart/i,
    );
    assert.match(
      formatLanCertNotice({
        lanCertAction: "restart",
        hasMeshnet: false,
        surface: "phone",
        retryLabel: "Pair another device",
      }),
      /On your PC: restart VibeSquad, then tap Pair another device here/,
    );
    assert.match(
      formatLanCertNotice({
        lanCertAction: "restart",
        hasMeshnet: false,
        hasRelay: true,
        surface: "phone",
        retryLabel: "New code",
      }),
      /On your PC: restart VibeSquad, then tap New code here/,
    );
    assert.doesNotMatch(
      formatLanCertNotice({ lanIp: LAN_NEW, lanCertOldIp: null, hasMeshnet: false, hasRelay: true }),
      /restart/i,
      "missing lanCertNextStep must never advise restart",
    );
    assert.doesNotMatch(
      formatLanCertNotice({ lanIp: LAN_NEW, lanCertOldIp: null, hasMeshnet: false, hasRelay: false }),
      /restart/i,
      "missing lanCertNextStep must never advise restart",
    );
  });
});
