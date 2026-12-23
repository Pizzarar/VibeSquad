// @Dra M2 (docs/PLAN_WIREFRAME_ARTIFACTS_1220.md, tierA-security): MockFrame's pure logic. Sandbox string carries no
// privilege beyond allow-scripts; the CSP meta is the first element of <head> for every input shape, and hostile
// mocks cannot place anything before it. Browser-level proof (parent access, fetch, top navigation) lives in
// test/mock-frame-sandbox-e2e.test.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  MOCK_CSP, MOCK_SANDBOX, MOCK_PROLOGUE, FORBIDDEN_SANDBOX_TOKENS, MAX_MOCK_BYTES,
  buildMockSrcdoc, getMockFrameProps, assertSafeSandbox, utf8Bytes, buildMockShell, escapeAttr, SHELL_PROLOGUE,
} from "../src/mockFrameDoc.ts";
import { HOSTILE_SHAPES } from "./fixtures/mock-hostile-shapes.mjs";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const CSP_META = `<meta http-equiv="Content-Security-Policy" content="${MOCK_CSP}">`;


test("sandbox is exactly allow-scripts: no allow-same-origin or any other privilege", () => {
  assert.equal(MOCK_SANDBOX, "allow-scripts");
  const tokens = MOCK_SANDBOX.split(/\s+/);
  for (const bad of FORBIDDEN_SANDBOX_TOKENS) assert.ok(!tokens.includes(bad), `sandbox must not carry ${bad}`);
  assert.ok(!/same-origin|top-navigation|popups|forms|modals|downloads/.test(MOCK_SANDBOX));
  const def = getMockFrameProps("<p>x</p>");
  assert.ok(def.ok);
  assert.equal(def.props.sandbox, "", "scripts default to off when caller omits scripts");
  assert.equal(def.props.referrerPolicy, "no-referrer");
  assert.equal(def.props.csp, MOCK_CSP);
  const r = getMockFrameProps("<p>x</p>", "Mock", { scripts: true });
  assert.ok(r.ok);
  assert.equal(r.props.sandbox, "allow-scripts");
  assert.equal(r.props.referrerPolicy, "no-referrer");
  assert.equal(r.props.csp, MOCK_CSP);
});

test("assertSafeSandbox refuses any widened sandbox (guards a future edit)", () => {
  assert.doesNotThrow(() => assertSafeSandbox("allow-scripts"));
  for (const bad of FORBIDDEN_SANDBOX_TOKENS) {
    assert.throws(() => assertSafeSandbox(`allow-scripts ${bad}`), /may only be allow-scripts/, bad);
    assert.throws(() => assertSafeSandbox(`ALLOW-SCRIPTS ${bad.toUpperCase()}`), /may only be allow-scripts/, bad);
  }
});

test("CSP has every required directive and no network source", () => {
  for (const d of ["default-src 'none'", "style-src 'unsafe-inline'", "script-src 'unsafe-inline'", "img-src data:", "form-action 'none'", "base-uri 'none'", "webrtc 'block'"]) {
    assert.ok(MOCK_CSP.includes(d), `missing ${d}`);
  }
  assert.ok(!/https?:|\*|'self'|connect-src|frame-src|blob:/.test(MOCK_CSP), "CSP must not allow any network source");
  assert.ok(!/report-uri|report-to/.test(MOCK_CSP), "no reporting endpoint (that is a network channel)");
});

test("prologue opens head and the CSP meta is its first element", () => {
  assert.ok(MOCK_PROLOGUE.startsWith(`<!DOCTYPE html><html><head>${CSP_META}`));
  // WebRTC speed bump runs after the CSP meta and before any mock byte (it is the prologue's last element).
  assert.ok(MOCK_PROLOGUE.indexOf("RTCPeerConnection") > MOCK_PROLOGUE.indexOf(CSP_META));
  assert.ok(MOCK_PROLOGUE.trimEnd().endsWith("</script>"));
  // Nothing user-controlled ever precedes the prologue.
  for (const [name, html] of Object.entries(HOSTILE_SHAPES)) {
    const r = buildMockSrcdoc(html);
    assert.ok(r.ok, name);
    assert.ok(r.srcdoc.startsWith(MOCK_PROLOGUE), `${name}: srcdoc must start with the prologue`);
    assert.equal(r.srcdoc.indexOf(CSP_META), MOCK_PROLOGUE.indexOf(CSP_META), `${name}: our CSP meta is at a fixed offset`);
    assert.equal(r.srcdoc.slice(MOCK_PROLOGUE.length), html, `${name}: mock appended verbatim after the prologue`);
    // The only bytes before the CSP meta are the fixed doctype/html/head open tags.
    assert.equal(r.srcdoc.slice(0, r.srcdoc.indexOf(CSP_META)), "<!DOCTYPE html><html><head>", name);
  }
});

test("size guard: over 512 KB (UTF-8 bytes) is refused, at the cap is accepted", () => {
  assert.equal(MAX_MOCK_BYTES, 512 * 1024);
  const atCap = "a".repeat(MAX_MOCK_BYTES);
  assert.equal(buildMockSrcdoc(atCap).ok, true);
  const over = buildMockSrcdoc("a".repeat(MAX_MOCK_BYTES + 1));
  assert.equal(over.ok, false);
  assert.equal(over.reason, "too-large");
  // Multi-byte: 3 bytes per char, so a string with fewer chars than the cap can still be over it in bytes.
  const wide = "€".repeat(Math.floor(MAX_MOCK_BYTES / 3) + 1);
  assert.ok(wide.length < MAX_MOCK_BYTES);
  assert.equal(utf8Bytes(wide) > MAX_MOCK_BYTES, true);
  assert.equal(buildMockSrcdoc(wide).reason, "too-large");
  const r = getMockFrameProps("a".repeat(MAX_MOCK_BYTES + 10));
  assert.equal(r.ok, false);
  assert.match(r.message, /limit is 512 KB/);
});

test("non-text and empty mocks are refused, never thrown", () => {
  for (const v of [null, undefined, 42, {}, [], new Uint8Array(3)]) {
    const r = buildMockSrcdoc(v);
    assert.equal(r.ok, false);
    assert.equal(r.reason, "not-text");
  }
  assert.equal(buildMockSrcdoc("").reason, "empty");
  assert.equal(buildMockSrcdoc("   \n\t").reason, "empty");
});

test("shell: fixed CSP shell, mock only inside one escaped srcdoc attribute, inner frame sandboxed the same", () => {
  assert.ok(SHELL_PROLOGUE.startsWith(`<!DOCTYPE html><html><head>${CSP_META}`), "shell CSP first in its head too");
  assert.ok(!/<script/i.test(SHELL_PROLOGUE), "shell runs no script");
  for (const [name, html] of Object.entries(HOSTILE_SHAPES)) {
    const r = getMockFrameProps(html, "Mock", { scripts: true });
    assert.ok(r.ok, name);
    const shell = r.props.srcDoc;
    assert.ok(shell.startsWith(SHELL_PROLOGUE), name);
    const open = `<iframe sandbox="allow-scripts" csp="${escapeAttr(MOCK_CSP)}" referrerpolicy="no-referrer" title="Mock" srcdoc="`;
    assert.ok(shell.startsWith(SHELL_PROLOGUE + open), `${name}: inner iframe tag is fixed`);
    const value = shell.slice((SHELL_PROLOGUE + open).length, shell.length - `"></iframe></body></html>`.length);
    assert.ok(shell.endsWith(`"></iframe></body></html>`), name);
    assert.ok(!value.includes('"'), `${name}: no quote inside the srcdoc value, so it cannot close the attribute`);
    assert.ok(!/[<>]/.test(value), `${name}: no raw angle brackets in the value`);
    assert.equal(value, escapeAttr(r.props.mockDoc), name);
    assert.ok(r.props.mockDoc.startsWith(MOCK_PROLOGUE), name);
  }
  // Hostile title cannot break out either, and buildMockShell defaults to inert sandbox "".
  const t = buildMockShell("<p>x</p>", `"><script>alert(1)</script>`);
  assert.ok(!t.includes("<script>"), "title escaped");
  assert.match(t, /<iframe sandbox="" tabindex="-1" csp=/, "buildMockShell defaults to inert sandbox");
  assert.doesNotMatch(t, /<iframe[^>]*\binert\b/, "scripts-off iframe omits inert so wheel scroll works");
  assert.equal(escapeAttr(`a&"<>'`), "a&amp;&quot;&lt;&gt;'");
});

test("MockFrame.tsx spreads the module props and adds no sandbox/sanitizer of its own", () => {
  const src = readFileSync(path.join(root, "src", "MockFrame.tsx"), "utf8");
  assert.match(src, /getMockFrameProps\(/);
  assert.match(src, /\{\.\.\.props\}/);
  assert.ok(!/allow-same-origin|allow-top-navigation|allow-popups|allow-forms|allow-modals/.test(src.replace(/\/\/.*$/gm, "")));
  assert.ok(!/sandbox\s*=/.test(src), "sandbox comes only from mockFrameDoc.ts");
  assert.ok(!/sanitizeHtmlPreview|from "\.\/FilePreview"/.test(src), "must not reuse FilePreview's sanitizer");
  assert.ok(!/\bsrc\s*=/.test(src), "srcdoc only, never src");
  assert.ok(!/\binert\b/.test(src.replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "")), "outer frame omits inert so wheel scroll works");
  assert.match(src, /tabIndex=\{scripts \? undefined : -1\}/, "outer frame keeps tabIndex=-1 while scripts are off");
});

// @Dra seat fix H2 + L2: scripts default to off (empty sandbox on outer and inner frame); explicit scripts:true enables allow-scripts.
test("H2: scripts default to off (empty sandbox on outer and inner frame); explicit scripts:true enables allow-scripts", async () => {
  const { MOCK_SANDBOX_INERT } = await import("../src/mockFrameDoc.ts");
  const off = getMockFrameProps("<p>x</p><script>fetch('//e')</script>", "T");
  assert.equal(off.ok, true);
  assert.equal(off.props.sandbox, MOCK_SANDBOX_INERT); assert.equal(off.props.sandbox, "");
  assert.equal(off.props.csp, MOCK_CSP);
  assert.doesNotMatch(off.props.srcDoc, /allow-scripts/);
  assert.match(off.props.srcDoc, /<iframe sandbox="" tabindex="-1" csp=/);
  assert.doesNotMatch(off.props.srcDoc, /<iframe[^>]*\binert\b/);
  const on = getMockFrameProps("<p>x</p>", "T", { scripts: true });
  assert.equal(on.props.sandbox, MOCK_SANDBOX);
  assert.match(on.props.srcDoc, /<iframe sandbox="allow-scripts" csp=/);
  assert.throws(() => buildMockShell("<p></p>", "T", "allow-scripts allow-same-origin"));
});

test("L2: full self-contained HTML page renders script-less with styles/markup intact and no allow-scripts", () => {
  const fullPage = [
    "<!DOCTYPE html>",
    '<html lang="en">',
    "<head>",
    '  <meta charset="utf-8">',
    "  <title>Claude Design</title>",
    "  <style>body{background:#121212;color:#f5f5f5;font-family:sans-serif}.card{padding:16px}</style>",
    "</head>",
    "<body>",
    '  <main class="card"><h1>Decide</h1><p>Static preview</p></main>',
    "  <script>document.body.innerHTML = 'should not run';</script>",
    "</body>",
    "</html>",
  ].join("\n");
  const off = getMockFrameProps(fullPage, "Claude Design", { scripts: false });
  assert.equal(off.ok, true);
  assert.equal(off.props.sandbox, "");
  assert.equal(off.props.csp, MOCK_CSP);
  assert.doesNotMatch(off.props.srcDoc, /allow-scripts/);
  assert.match(off.props.srcDoc, /<iframe sandbox="" tabindex="-1" csp=/);
  assert.doesNotMatch(off.props.srcDoc, /<iframe[^>]*\binert\b/);
  assert.ok(off.props.mockDoc.startsWith(MOCK_PROLOGUE));
  assert.equal(off.props.mockDoc.slice(MOCK_PROLOGUE.length), fullPage);
  assert.ok(off.props.srcDoc.includes("background:#121212"));
  assert.ok(off.props.srcDoc.includes("Static preview"));
});
