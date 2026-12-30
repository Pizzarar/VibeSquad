import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import { ownerHeaders } from "./helpers/local-owner.mjs";

const rootDir = resolve(import.meta.dirname, "..");
const home = mkdtempSync(join(tmpdir(), "vs-public-"));
process.env.VIBESQUAD_HOME = home;
process.env.PASEO_DAEMON = "127.0.0.1:1"; // never reach a real daemon from tests
process.env.PASEO_HOME = join(home, "paseo");

const auth = await import("../server/auth.mjs");
const api = await import("../server/vibesquad-api.mjs");
const { qrSvg } = await import("../server/qr.mjs");
const { savePushSubscription } = await import("../server/push.mjs");

after(() => rmSync(home, { recursive: true, force: true }));

function fakeRes() {
  const res = {
    statusCode: 200,
    headers: {},
    body: "",
    setHeader(k, v) {
      this.headers[k.toLowerCase()] = v;
    },
    writeHead(code) {
      this.statusCode = code;
    },
    end(b) {
      this.body += b ?? "";
    },
  };
  return res;
}

function fakeReq({ url = "/", method = "GET", headers = {}, local = false, remote = "203.0.113.9" } = {}) {
  return {
    url,
    method,
    headers: { host: local ? "127.0.0.1:4180" : "example.test", ...headers },
    socket: { localAddress: local ? "127.0.0.1" : "10.9.8.7", remoteAddress: local ? "127.0.0.1" : remote },
    on() {},
  };
}

describe("repo hygiene", () => {
  // Real user-profile paths (Windows/macOS/Linux, including WSL /mnt/c/Users/ and Silverblue
  // /var/home/). JSON-escaped and mixed-slashed forms are caught; a placeholder is skipped only
  // when it ends the username (so "alice.smith" is a real path), and CI/shared OS names (runner,
  // shared, public, ...) plus exact 1-letter placeholders (u, x) and the literal prose token
  // "env/home/fs" (scripts/ui-overlap/env.mjs:59) are allowed. Only the codex guest's exact relative catalog path
  // "../home/.codex/vs-guest-models.json" (a sibling temp dir of the guest cwd, idea-2923) is exempt, and only as a complete
  // path token: it must start the token (line start, whitespace, quote or "=") and end it (a quote, optionally JSON-escaped
  // as \", whitespace or line end). Any other path under ../home/.codex/, any suffix (including a backslash or mixed
  // separator), or any other dot-dir is still flagged.
  const hardcodedHomePath = /(?:[A-Za-z]:(?:\\{1,2}|\/)Users(?:\\{1,2}|\/)|\/Users\/|(?!(?<=env)\/home\/fs(?![A-Za-z0-9._-]))(?!(?<=(?:^|[\s"'=`])\.\.)\/home\/\.codex\/vs-guest-models\.json(?=\\?["'`]|\s|$))\/home\/)(?!(?:you|user|alice|example|runner|runneradmin|shared|public|u|x)(?![A-Za-z0-9._-])|<)[A-Za-z0-9._-]+/i;

  const parts = [["fu", "gma"], ["au", "bross"], ["gma", "il"], ["escape-from", "-idle"], ["rosser", "logic"], ["192[.]168[.]", "50[.]"], ["100[.]", "83[.]"], ["[.]", "nord"]];
  const personal = new RegExp(parts.map((p) => p.join("")).join("|"), "i");
  const name = new RegExp("\\b" + ["Au", "b"].join("") + "\\b", "i");
  const legacyLabel = new RegExp("needs-" + ["au", "b"].join(""), "i");

  // Lane docs legitimately mention the owner by first name, so skip the bare
  // first-name check there; unit test fixtures under test/ legitimately use
  // synthetic user paths (me, someone, Ann, ...), so skip hardcodedHomePath
  // there. Everywhere else — including docs/ux-review-*/, scripts/, runner/,
  // src/, server/, cli/ — flag hardcoded user-profile paths too.
  function hasPersonalIdentifier(file, text) {
    const isLaneDoc = file.startsWith("docs/lanes/");
    const isTestFixture = file.startsWith("test/");
    return (
      personal.test(text) ||
      legacyLabel.test(text) ||
      (!isLaneDoc && name.test(text)) ||
      (!isTestFixture && hardcodedHomePath.test(text))
    );
  }

  function personalIdentifierFiles(repoDir, gitArgs) {
    const files = execFileSync("git", ["ls-files", "-z", ...gitArgs], { cwd: repoDir, encoding: "utf8" })
      .split("\0")
      .filter((f) => Boolean(f) && !/^(docs\/(brainstorm\/|PLAN_|audits\/|HANDOFF_|BRAINSTORM_HANDOFF_|art\/|research\/|journey\/|guide\/|FEATURE_COMPLETE\.md|UPSTREAM_ISSUES\.md|LESSONS\.md)|guide\/)/.test(f));
    const skip = /\.(png|ico|exe|woff2?|icns|jpg|webp)$/i;
    const hits = [];
    for (const f of files) {
      if (skip.test(f) || !existsSync(join(repoDir, f))) continue;
      let text;
      try {
        text = readFileSync(join(repoDir, f), "utf8");
      } catch {
        continue;
      }
      if (hasPersonalIdentifier(f, text)) hits.push(f);
    }
    return hits;
  }

  function assertNoPersonalIdentifiers(repoDir, warn) {
    const untrackedHits = personalIdentifierFiles(repoDir, ["--others", "--exclude-standard"]);
    if (untrackedHits.length > 0) {
      warn(`Personal identifiers in untracked files: ${JSON.stringify(untrackedHits)}`);
    }
    assert.deepEqual(personalIdentifierFiles(repoDir, ["--cached"]), []);
  }

  test("no personal identifiers in tracked files", (t) => {
    assertNoPersonalIdentifiers(rootDir, (message) => t.diagnostic(message));
  });

  test("untracked identifiers warn and tracked identifiers fail", () => {
    const repoDir = mkdtempSync(join(home, "privacy-scan-"));
    const git = (...args) => execFileSync("git", args, { cwd: repoDir, stdio: "pipe" });
    git("init", "--quiet");
    const file = "review-artifact-é.txt";
    const contents = "/home/" + "fixture-user-for-privacy-scan/review\n";
    writeFileSync(join(repoDir, file), contents);

    const warnings = [];
    const warn = (message) => warnings.push(message);
    assert.doesNotThrow(() => assertNoPersonalIdentifiers(repoDir, warn));
    assert.deepEqual(warnings, [`Personal identifiers in untracked files: ${JSON.stringify([file])}`]);
    assert.equal(readFileSync(join(repoDir, file), "utf8"), contents);

    git("add", "--", file);
    warnings.length = 0;
    assert.throws(() => assertNoPersonalIdentifiers(repoDir, warn), {
      code: "ERR_ASSERTION",
      actual: [file],
    });
    assert.deepEqual(warnings, []);
  });

  test("zero hardcoded personal paths in tracked src/, server/, and cli/", async () => {
    const files = execFileSync("git", ["ls-files", "src/", "server/", "cli/"], { cwd: rootDir, encoding: "utf8" })
      .split("\n")
      .filter(Boolean);
    const skip = /\.(png|ico|exe|woff2?|icns|jpg|webp)$/i;
    const hits = [];
    for (const f of files) {
      if (skip.test(f) || !existsSync(join(rootDir, f))) continue;
      let text;
      try {
        text = readFileSync(join(rootDir, f), "utf8");
      } catch {
        continue;
      }
      if (hardcodedHomePath.test(text)) hits.push(f);
    }
    assert.deepEqual(hits, []);
  });

  test("hardcodedHomePath flags real paths and skips placeholders", () => {
    const BS = "\\";
    const realUser = ["js", "mi", "th"].join(""); // real-looking username built from split parts
    // Positive: real-looking paths are flagged.
    assert.match(`C:${BS}Users${BS}${realUser}${BS}AppData`, hardcodedHomePath);
    assert.match(`C:${BS}${BS}Users${BS}${BS}${realUser}${BS}${BS}AppData`, hardcodedHomePath); // JSON-escaped
    assert.match(`C:/Users/${realUser}/AppData`, hardcodedHomePath); // forward/mixed slashes
    assert.match(`C:${BS}Users${BS}alice.smith${BS}x`, hardcodedHomePath); // dotted full name, not the "alice" placeholder
    assert.match(`/Users/${realUser}/x`, hardcodedHomePath);
    assert.match(`/home/${realUser}/x`, hardcodedHomePath);
    assert.match(`/mnt/c/Users/${realUser}/x`, hardcodedHomePath); // WSL profile
    assert.match(`/var/home/${realUser}/x`, hardcodedHomePath); // Silverblue profile
    assert.match(`file:///home/${realUser}/x`, hardcodedHomePath);
    assert.match(`="/home/${realUser}/"`, hardcodedHomePath);
    assert.match(`/home/xander/x`, hardcodedHomePath);
    // Negative: placeholders and CI/shared OS usernames are allowed.
    assert.doesNotMatch(`env/home/fs`, hardcodedHomePath);
    assert.doesNotMatch(`model_catalog_json="../home/.codex/vs-guest-models.json"`, hardcodedHomePath); // the guest's relative catalog path
    // Only that exact relative path is exempt: an absolute or other dot-dir under /home/ is still flagged.
    for (const p of [`/home/.codex/auth.json`, `../home/.codex/auth.json`, `../home/.codex/y`, `../home/.codex/vs-guest-models.json.bak`, `../home/.codex/vs-guest-models.json/x`, `../home/.codex/vs-guest-models.jsonx`, `x/home/.codex/y`, `../home/.ssh/id_rsa`, `../home/.codexx/y`, `../home/.codex`, `./home/.codex/y`]) assert.match(p, hardcodedHomePath, p);
    // The exemption is a complete path token: quoted, JSON-escaped or space-delimited forms pass; a backslash or mixed-separator
    // suffix, a mixed separator inside, or a longer path ending in it is flagged (idea-2923 round 3 L1).
    for (const ok of [`"../home/.codex/vs-guest-models.json"`, `'../home/.codex/vs-guest-models.json'`, `model_catalog_json=${BS}"../home/.codex/vs-guest-models.json${BS}"`, `-c ../home/.codex/vs-guest-models.json`, `../home/.codex/vs-guest-models.json`]) assert.doesNotMatch(ok, hardcodedHomePath, ok);
    for (const p of [`../home/.codex/vs-guest-models.json${BS}x`, `../home/.codex/vs-guest-models.json${BS}${BS}x`, `../home/.codex/vs-guest-models.json${BS}`, `"../home/.codex/vs-guest-models.json${BS}evil"`, `../home/.codex/vs-guest-models.json/${BS}x`, `../home/.codex/vs-guest-models.json${BS}/x`, `../home/.codex${BS}vs-guest-models.json`, `../home/.codex/vs-guest-models.json:x`, `x/../home/.codex/vs-guest-models.json`, `x${BS}../home/.codex/vs-guest-models.json`, `/x/../home/.codex/vs-guest-models.json"`]) assert.match(p, hardcodedHomePath, p);
    assert.match(`/home/${realUser}/.codex/auth.json`, hardcodedHomePath); // a real user before the dot-dir still counts
    assert.match(`/home/${realUser}.x/`, hardcodedHomePath);
    assert.doesNotMatch(`/home/x/proj`, hardcodedHomePath);
    assert.doesNotMatch(`C:${BS}Users${BS}<user>${BS}x`, hardcodedHomePath);
    assert.doesNotMatch(`C:${BS}Users${BS}you${BS}x`, hardcodedHomePath);
    assert.doesNotMatch(`C:${BS}Users${BS}USER${BS}x`, hardcodedHomePath);
    assert.doesNotMatch(`C:${BS}Users${BS}alice${BS}x`, hardcodedHomePath);
    assert.doesNotMatch(`C:${BS}Users${BS}example${BS}x`, hardcodedHomePath);
    assert.doesNotMatch(`C:${BS}Users${BS}runner${BS}x`, hardcodedHomePath);
    assert.doesNotMatch(`C:${BS}Users${BS}runneradmin${BS}x`, hardcodedHomePath);
    assert.doesNotMatch(`C:${BS}Users${BS}shared${BS}x`, hardcodedHomePath);
    assert.doesNotMatch(`C:${BS}Users${BS}public${BS}x`, hardcodedHomePath);
  });

  test("no-personal-identifiers scan flags synthetic /home/<user>/ paths in non-lane files", () => {
    const synthUser = ["ma", "ple", "fox"].join("");
    const synthSnippet = `const require = createRequire("/home/${synthUser}/.npm/_npx/abc/node_modules/");`;
    assert.equal(hasPersonalIdentifier("docs/ux-review-r99/drive/lib.mjs", synthSnippet), true);
    assert.equal(hasPersonalIdentifier("docs/lanes/demo/SPEC.md", synthSnippet), true);
    assert.equal(hasPersonalIdentifier("server/example.mjs", `/mnt/c/Users/${synthUser}/proj`), true);
    assert.equal(hasPersonalIdentifier("server/example.mjs", `/var/home/${synthUser}/proj`), true);
    assert.equal(hasPersonalIdentifier("scripts/ui-overlap/env.mjs", "env/home/fs"), false);
    assert.equal(hasPersonalIdentifier("docs/ux-review-r99/drive/lib.mjs", 'const require = createRequire(join(homedir(), ".npm"));'), false);
  });
});

describe("third-party licenses", () => {
  const text = readFileSync(join(rootDir, "public", "THIRD-PARTY-LICENSES.txt"), "utf8").replace(/\r\n/g, "\n");
  test("credits Paseo under Apache-2.0 without listing a Paseo package", async () => {
    assert.match(text, /Paseo[^\n]*Apache-2\.0/);
    assert.ok(text.includes("Copyright (c) 2025-present Mohamed Boudra"));
    assert.doesNotMatch(text, /@getpaseo\/(client|protocol)@/);
  });
  test("embeds the full Apache License 2.0 text", async () => {
    assert.ok(text.includes("Apache License\n                           Version 2.0, January 2004"));
    assert.ok(text.includes("END OF TERMS AND CONDITIONS"));
    assert.ok(text.includes("MIT License"));
  });
});

describe("pairing in an isolated home", () => {
  test("QR svg renders", async () => {
    const svg = await qrSvg("https://example.test/pair?code=123456");
    assert.match(svg, /<svg/);
  });

  test("code is created, redeemed once, and yields a SameSite=Strict cookie that authenticates", async () => {
    auth.resetPairRateLimitForTest();
    const code = auth.createPairCode();
    const res = fakeRes();
    await auth.handlePairRedeem(fakeReq({ url: `/pair?code=${code}` }), res);
    assert.equal(res.statusCode, 302);
    const cookie = res.headers["set-cookie"];
    assert.match(cookie, /SameSite=Strict/);
    const token = cookie.split(";")[0];
    assert.ok(auth.authenticate(fakeReq({ headers: { cookie: token } })));
    assert.equal(auth.authenticate(fakeReq({ headers: { cookie: "vs_device=wrong" } })), null);
    const again = fakeRes();
    await auth.handlePairRedeem(fakeReq({ url: `/pair?code=${code}` }), again);
    assert.equal(again.statusCode, 401);
  });

  test("/pair is rate limited to 5 attempts per minute per IP", async () => {
    auth.resetPairRateLimitForTest();
    const codes = [];
    for (let i = 0; i < 6; i++) {
      const res = fakeRes();
      await auth.handlePairRedeem(fakeReq({ url: "/pair?code=000000", remote: "198.51.100.7" }), res);
      codes.push(res.statusCode);
    }
    assert.deepEqual(codes.slice(0, 5), [401, 401, 401, 401, 401]);
    assert.equal(codes[5], 429);
  });

  test("failed attempts from other IPs don't wipe active codes", async () => {
    auth.resetPairRateLimitForTest();
    const code = auth.createPairCode();
    for (let i = 0; i < 5; i++) await auth.handlePairRedeem(fakeReq({ url: "/pair?code=999999", remote: `198.51.100.${i + 10}` }), fakeRes());
    const res = fakeRes();
    await auth.handlePairRedeem(fakeReq({ url: `/pair?code=${code}`, remote: "198.51.100.99" }), res);
    assert.equal(res.statusCode, 302);
  });
});

describe("request guard", () => {
  const mw = api.createVibesquadMiddleware(rootDir);

  test("non-loopback callers without a token get 401 on API routes", async () => {
    for (const url of ["/__vibesquad/inbox", "/__vibesquad/log?team=x", "/__vibesquad/handoff", "/api/teams", "/__vibesquad/vs-log?team=x"]) {
      const res = fakeRes();
      mw(fakeReq({ url, method: url.endsWith("handoff") ? "POST" : "GET" }), res, () => assert.fail("fell through"));
      assert.equal(res.statusCode, 401, url);
    }
  });

  test("unauthenticated health is minimal", async () => {
    const res = fakeRes();
    mw(fakeReq({ url: "/__vibesquad/health" }), res, () => {});
    const body = JSON.parse(res.body);
    assert.deepEqual(Object.keys(body).sort(), ["distReady", "ok"]);
  });

  describe("loopback server", () => {
    let server;
    let port;
    before(async () => {
      server = createServer(mw);
      await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
      port = server.address().port;
    });
    after(() => server.close());

    const call = (path, { method = "GET", headers = {}, body, timeoutMs } = {}) =>
      new Promise((ok, fail) => {
        const req = request({ host: "127.0.0.1", port, path, method, headers }, (res) => {
          let data = "";
          res.on("data", (c) => (data += c));
          res.on("end", () => ok({ status: res.statusCode, body: data }));
        });
        req.on("error", fail);
        if (timeoutMs) req.setTimeout(timeoutMs, () => req.destroy(new Error("timeout")));
        req.end(body);
      });

    test("plain loopback clients (CLI, tests) work without Origin", async () => {
      const r = await call("/__vibesquad/vs-log?team=demo");
      assert.equal(r.status, 200);
    });

    test("cross-origin browser requests are rejected", async () => {
      assert.equal((await call("/__vibesquad/vs-log?team=demo", { headers: { origin: "http://evil.example" } })).status, 403);
      assert.equal((await call("/__vibesquad/vs-log?team=demo", { headers: { "sec-fetch-site": "cross-site" } })).status, 403);
      const post = await call("/__vibesquad/inbox", {
        method: "POST",
        headers: ownerHeaders({ "content-type": "text/plain", "user-agent": "Mozilla/5.0" }),
        body: "{}",
      });
      assert.equal(post.status, 403);
    });

    test("same-origin browser requests are allowed", async () => {
      const r = await call("/__vibesquad/vs-log?team=demo", { headers: { origin: `http://127.0.0.1:${port}`, "sec-fetch-site": "same-origin" } });
      assert.equal(r.status, 200);
    });

    test("foreign Host header is rejected", async () => {
      assert.equal((await call("/__vibesquad/vs-log?team=demo", { headers: { host: "evil.example" } })).status, 403);
    });

    test("vs-log rejects path traversal in team", async () => {
      const r = await call(`/__vibesquad/vs-log?team=${encodeURIComponent("../../etc")}`);
      assert.equal(r.status, 400);
    });

    test("oversized bodies are refused with 413", async () => {
      const r = await call("/__vibesquad/inbox", { method: "POST", headers: ownerHeaders({ "content-type": "application/json", "content-length": String(2 * 1024 * 1024) }) });
      assert.equal(r.status, 413);
    });

    test("handoff ignores injected baseHome / oldLead", async () => {
      const evil = mkdtempSync(join(tmpdir(), "vs-evil-"));
      try {
        // The daemon is unreachable in tests, so the handler may hang or reset; only the side effects matter.
        await call("/__vibesquad/lead-handoff", {
          method: "POST",
          headers: ownerHeaders({ "content-type": "application/json" }),
          body: JSON.stringify({ baseHome: evil, profilesPath: join(evil, "p.json"), oldLead: { id: "x", cwd: evil, labels: {} }, agentId: "x" }),
          timeoutMs: 1500,
        }).catch(() => {});
        assert.deepEqual(readdirSync(evil), []);
      } finally {
        rmSync(evil, { recursive: true, force: true });
      }
    });

    test("local-image answers 404 for everything it refuses", async () => {
      const missing = await call(`/__vibesquad/local-image?path=${encodeURIComponent(join(home, "nope.png"))}`, { headers: ownerHeaders() });
      const existsButDenied = await call(`/__vibesquad/local-image?path=${encodeURIComponent(join(rootDir, "package.json"))}`, { headers: ownerHeaders() });
      assert.equal(missing.status, 404);
      assert.equal(existsButDenied.status, 404);
      assert.equal(missing.body, existsButDenied.body);
    });
  });

  test("sanitizeBody-equivalent: internal keys never reach the handoff helpers", async () => {
    assert.ok(api.sanitizeBody);
    const clean = api.sanitizeBody({ baseHome: "x", oldLead: {}, oldAgent: {}, agentClient: {}, execSpawn: 1, teamsFilePath: "y", profilesPath: "z", team: "t" });
    assert.deepEqual(clean, { team: "t" });
  });
});

describe("local origin helper", () => {
  test("tauri origins count as loopback", async () => {
    for (const o of ["tauri://localhost", "http://tauri.localhost", "https://tauri.localhost", "http://[::1]:4180"]) assert.ok(auth.isLoopbackOrigin(o), o);
    assert.equal(auth.isLoopbackOrigin("http://evil.example"), false);
    assert.equal(auth.isLoopbackOrigin("http://127.0.0.1.evil.example"), false);
  });
});

describe("push subscription SSRF", () => {
  const keys = { p256dh: "BPubKey", auth: "authSecret" };
  test("rejects non-https and private endpoints", async () => {
    for (const endpoint of [
      "http://push.example.com/abc",
      "https://127.0.0.1/abc",
      "https://localhost/abc",
      "https://10.0.0.5/abc",
      "https://172.20.1.1/abc",
      "https://169.254.169.254/latest",
      "https://100.100.1.1/abc",
      "https://[::1]/abc",
      "https://intranet/abc",
    ]) {
      assert.throws(() => savePushSubscription({ endpoint, keys }), /public https|valid URL/, endpoint);
    }
  });
  test("accepts a public https endpoint", async () => {
    const r = savePushSubscription({ endpoint: "https://fcm.googleapis.com/fcm/send/abc", keys });
    assert.equal(r.ok, true);
  });
});

describe("WebSocket CSWSH upgrade guard", () => {
  let srv;
  let wsPort;
  before(async () => {
    const mod = await import("../server/serve.mjs");
    srv = mod.server;
    await new Promise((ok) => srv.listen(0, "127.0.0.1", ok));
    wsPort = srv.address().port;
  });
  after(() => srv?.close());

  const tryUpgrade = (headers = {}) =>
    new Promise((resolveResp, rejectResp) => {
      const req = request({
        host: "127.0.0.1",
        port: wsPort,
        path: "/ws",
        method: "GET",
        headers: {
          Connection: "Upgrade",
          Upgrade: "websocket",
          "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==", // gitleaks:allow
          "Sec-WebSocket-Version": "13",
          ...headers,
        },
      });
      req.on("response", (res) => {
        res.resume();
        resolveResp(res.statusCode);
      });
      req.on("upgrade", (_res, socket) => {
        socket.destroy();
        resolveResp(101);
      });
      req.on("error", rejectResp);
      req.end();
    });

  // The /ws proxy to the Paseo daemon is gone: no upgrade is ever accepted, whatever the Origin or credentials.
  test("never accepts a WebSocket upgrade from an evil Origin", async () => {
    assert.notEqual(await tryUpgrade({ Origin: "http://evil.example" }), 101);
  });

  test("never accepts an unauthenticated WebSocket upgrade without Origin", async () => {
    assert.notEqual(await tryUpgrade({}), 101);
  });
});

describe("needs-you rename", () => {
  const legacyUser = "au" + "b";
  const legacyNeeds = "needs-" + legacyUser;

  test("git grep -iw for the legacy owner name has 0 hits", async () => {
    let out = "";
    try {
      // The owner's name is legitimately used as the author persona across the public guide and
      // internal docs; the legacy "needs" label rename (owner name → "you") only applies to shipped code.
      out = execFileSync("git", ["grep", "-iwI", legacyUser, "--", ".", ":(exclude)guide/**", ":(exclude)docs/**"], { cwd: rootDir, encoding: "utf8" });
    } catch (e) {
      assert.equal(e.status, 1, "git grep should exit 1 (no matches)");
    }
    assert.equal(out, "");
  });

  test("legacy needs label is recognised by attentionOf", async () => {
    const { attentionOf } = await import("../src/teams.ts");
    const att = attentionOf({ id: "a1", status: "idle", labels: { [legacyNeeds]: "legacy decision needed" } });
    assert.deepEqual(att, { tone: "needs-you", reason: "legacy decision needed" });
  });

  test("legacy needs label is still recognised by push notifications", async () => {
    const { evaluateAgentTransition } = await import("../server/push.mjs");
    const notes = evaluateAgentTransition(null, { id: "a1", title: "Legacy", labels: { [legacyNeeds]: "legacy decision needed" } }, new Set());
    assert.equal(notes.length, 1);
    assert.equal(notes[0].kind, "needs-you");
    assert.equal(notes[0].title, "VibeSquad · Needs you");
  });

  describe("/__vibesquad/settings", () => {
    let server;
    let port;
    before(async () => {
      server = createServer(api.createVibesquadMiddleware(rootDir));
      await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
      port = server.address().port;
    });
    after(() => server.close());

    const call = (method, body) =>
      new Promise((ok, fail) => {
        const req = request({ host: "127.0.0.1", port, path: "/__vibesquad/settings", method, headers: ownerHeaders({ "content-type": "application/json" }) }, (res) => {
          let data = "";
          res.on("data", (c) => (data += c));
          res.on("end", () => ok({ status: res.statusCode, body: JSON.parse(data) }));
        });
        req.on("error", fail);
        req.end(body ? JSON.stringify(body) : undefined);
      });

    test("defaults to 'you', then persists a new name to settings.json", async () => {
      assert.deepEqual((await call("GET")).body, { ok: true, userName: "you", lanEnabled: false, activeLanEnabled: false, exposedIps: [] });
      const saved = await call("POST", { userName: "Alex" });
      assert.deepEqual(saved.body, { ok: true, userName: "Alex", lanEnabled: false, activeLanEnabled: false, exposedIps: [] });
      assert.equal(JSON.parse(readFileSync(join(home, "settings.json"), "utf8")).userName, "Alex");
      assert.deepEqual((await call("GET")).body, { ok: true, userName: "Alex", lanEnabled: false, activeLanEnabled: false, exposedIps: [] });
    });
  });
});

describe("desktop runtime staging", () => {
  test("stages built-in docs/skills recipes without staging arbitrary docs/", async () => {
    const { BUILTIN_SKILLS_PATH, listSkills } = await import("../server/vs-skills.mjs");
    const { stageBuiltinSkills } = await import("../server/build-desktop.mjs");
    assert.equal(BUILTIN_SKILLS_PATH, "docs/skills");

    const buildDesktopSrc = readFileSync(join(rootDir, "server", "build-desktop.mjs"), "utf8");
    assert.match(buildDesktopSrc, /import\s+\{\s*BUILTIN_SKILLS_PATH,\s*confinedSkillFiles\s*\}\s+from\s+"\.\/vs-skills\.mjs";/);
    assert.match(buildDesktopSrc, /for\s+\(const entry of \["dist", "public", "server", "cli", "runner"\]\)\s+cpSync\(/);
    assert.match(buildDesktopSrc, /\bstageBuiltinSkills\(rootDir,\s*runtimeDir,\s*\{\s*env\s*\}\)/);
    assert.doesNotMatch(buildDesktopSrc, /cpSync\(join\(rootDir,\s*"docs"\)/);
    assert.doesNotMatch(buildDesktopSrc, /BUILTIN_SKILLS_PATH\]\)\s*cpSync\(/);

    const skillsDir = join(rootDir, BUILTIN_SKILLS_PATH);
    const entries = readdirSync(skillsDir, { withFileTypes: true });
    assert.ok(entries.length > 0, "expected at least one built-in recipe in docs/skills");
    for (const entry of entries) {
      assert.equal(entry.isFile(), true, `docs/skills/${entry.name} must be a regular file`);
      assert.match(entry.name, /\.md$/, `docs/skills/${entry.name} must be a markdown recipe`);
    }

    const emptyRoot = mkdtempSync(join(tmpdir(), "vs-skills-stage-"));
    try {
      const recipes = listSkills({ cwd: emptyRoot, repoRoot: emptyRoot, vibesquadHome: join(emptyRoot, "home") });
      assert.equal(recipes.length, entries.length, "every built-in docs/skills recipe should parse cleanly");

      const srcRoot = join(emptyRoot, "src");
      const destRuntime = join(emptyRoot, "runtime");
      mkdirSync(join(srcRoot, "docs", "skills", "nested"), { recursive: true });
      mkdirSync(join(srcRoot, "docs", "other"), { recursive: true });
      writeFileSync(join(srcRoot, "docs", "skills", "valid.md"), "# Valid\n");
      writeFileSync(join(srcRoot, "docs", "skills", "local.txt"), "ignore non-md\n");
      writeFileSync(join(srcRoot, "docs", "skills", "nested", "sub.md"), "# Nested\n");
      writeFileSync(join(srcRoot, "docs", "other", "private.md"), "# Private\n");
      const outsideFile = join(emptyRoot, "outside.md");
      writeFileSync(outsideFile, "# Outside\n");
      try {
        symlinkSync(outsideFile, join(srcRoot, "docs", "skills", "escape.md"));
      } catch {}

      const staged = stageBuiltinSkills(srcRoot, destRuntime);
      assert.deepEqual(staged, ["valid.md"]);
      assert.deepEqual(readdirSync(join(destRuntime, "docs", "skills")), ["valid.md"]);
      assert.equal(existsSync(join(destRuntime, "docs", "other")), false);
    } finally {
      rmSync(emptyRoot, { recursive: true, force: true });
    }
  });
});
