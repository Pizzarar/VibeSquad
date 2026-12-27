import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { BLIP_LINES, blipLine, isTransientErrorText, recoveredBlips } from "../src/transientBlip.ts";
import { classifyTransientError } from "../src/antigravity.ts";

const e = (item, seqStart) => ({ item, seqStart });
const EOF_ERR = "⚠ API error (attempt 1): Post https://example.googleapis.com/v1: unexpected EOF";

test("classifier reuse: transient texts yes, quota/other/empty no", () => {
  assert.equal(isTransientErrorText(EOF_ERR), true);
  assert.equal(isTransientErrorText("dial tcp: no such host"), true);
  assert.equal(isTransientErrorText("read ECONNRESET"), true);
  for (const m of [
    "API Error: SSL certificate has expired",
    "SSL certificate expired",
    "request failed: certificate has expired",
    "fetch failed (CERT_HAS_EXPIRED)",
    "write EPROTO 140234:error:14094410:SSL routines",
    "Post https://api.example.com: net/http: TLS handshake timeout",
  ]) {
    assert.equal(isTransientErrorText(m), true, m);
    const classified = classifyTransientError({ status: "error", lastError: m });
    assert.equal(classified?.kind, "tls", m);
    assert.equal(classified?.retryable, true, m);
  }
  for (const m of [
    "curl: (60) SSL certificate problem: self signed certificate",
    "unable to get local issuer certificate",
    "unable to verify the first certificate",
    "Post https://api.example.com: TLS handshake failed: x509: certificate signed by unknown authority",
    "TLS handshake: unknown CA",
    "TLS handshake: cert verify failed",
    "write EPROTO 140234:error:0A00010B:SSL routines::wrong version number (ERR_SSL_WRONG_VERSION_NUMBER)",
    "429 rate limit",
    "syntax error in EPROTOCOL parser",
    "boom",
    "",
  ]) {
    assert.equal(isTransientErrorText(m), false, m);
  }
});

const blipAt = (list, i, status) => recoveredBlips(list, status).get(list[i]) ?? null;
const err = (seq) => e({ type: "error", message: EOF_ERR }, seq);
const msg = (seq) => e({ type: "assistant_message", text: "ok" }, seq);
const usr = (seq) => e({ type: "user_message", text: "previous turn failed on a transient network error" }, seq);

test("transient error followed by activity -> blip with raw preserved", () => {
  const list = [e({ type: "user_message", text: "go" }, 0), err(1), msg(2)];
  const b = blipAt(list, 1);
  assert.ok(b);
  assert.equal(b.raw, EOF_ERR);
  assert.ok(BLIP_LINES.includes(b.line));
});

test("non-transient error stays an error even with later activity", () => {
  const list = [e({ type: "error", message: "boom" }, 1), msg(2)];
  assert.equal(blipAt(list, 0), null);
});

test("no recovery: last item / only errors and retry user_messages after stay errors", () => {
  assert.equal(blipAt([err(1)], 0), null);
  const chain = [err(1), usr(2), err(3), usr(4), err(5)];
  for (let i = 0; i < chain.length; i += 2) assert.equal(blipAt(chain, i), null);
  assert.equal(blipAt([err(1), usr(2)], 0), null);
});

test("activity then a later terminal error: first blips, terminal stays", () => {
  const list = [err(1), msg(2), err(3)];
  assert.ok(blipAt(list, 0));
  assert.equal(blipAt(list, 2), null);
});

test("agentStatus=error keeps the last error as error even if activity follows it", () => {
  const list = [err(1), msg(2)];
  assert.ok(blipAt(list, 0, "idle"));
  assert.equal(blipAt(list, 0, "error"), null);
  const two = [err(1), msg(2), err(3), msg(4)];
  assert.equal(blipAt(two, 0, "error") !== null, true);
  assert.equal(blipAt(two, 2, "error"), null);
});

test("object error payloads classify and tooltip carries real text", () => {
  const list = [e({ type: "error", error: { message: EOF_ERR } }, 1), msg(2)];
  const b = blipAt(list, 0);
  assert.ok(b);
  assert.equal(b.raw, EOF_ERR);
  const custom = recoveredBlips(list, undefined, () => "read ECONNRESET").get(list[0]);
  assert.equal(custom.raw, "read ECONNRESET");
});

test("cut/rewind: computing over the truncated list drops the recovery", () => {
  const full = [err(1), msg(2)];
  assert.ok(blipAt(full, 0));
  const cut = full.slice(0, 1);
  assert.equal(blipAt(cut, 0), null);
});

test("Timeline wires blips from base and renders tl-blip with title = raw", () => {
  const src = readFileSync(new URL("../src/Timeline.tsx", import.meta.url), "utf8");
  assert.match(src, /recoveredBlips\(base, agentStatus, formatToolError\)/);
  assert.match(src, /data-testid="tl-blip" title=\{blip\.raw\}/);
});

test("line choice is deterministic and rotates", () => {
  assert.equal(blipLine(7), blipLine(7));
  assert.notEqual(blipLine(0), blipLine(1));
  assert.equal(blipLine(0), blipLine(BLIP_LINES.length));
  assert.ok(BLIP_LINES.includes(blipLine(NaN)));
});

test("idea-4073: permanent TLS errors are not transient even with googleapis/EOF/reset/no such host", () => {
  for (const m of [
    "Post https://example.googleapis.com/v1: x509: certificate signed by unknown authority",
    "EOF: x509: unknown CA",
    "x509: unknown\tCA",
    "no such host; certificate verify failed",
    "EOF: TLS handshake: cert verify failed",
    "ECONNRESET: wrong version number",
  ]) {
    const c = classifyTransientError({ status: "error", lastError: m });
    assert.equal(c?.retryable, false, m);
  }
  for (const m of ["EOF: unknown cause", "TLS handshake: unknown cause", "TLS handshake timeout"]) {
    assert.equal(classifyTransientError({ status: "error", lastError: m })?.retryable, true, m);
  }
});

test("idea-4073 M1/M2: cert trust errors are permanent even behind HTTP 5xx or TLS handshake", () => {
  for (const m of ["HTTP 502: upstream TLS handshake: cert verify failed","TLS handshake: unable to verify the first certificate","HTTP 502: TLS handshake: unable to verify the first certificate","HTTP 502: DEPTH_ZERO_SELF_SIGNED_CERT","TLS handshake: self-signed certificate in certificate chain","HTTP 503: ERR_TLS_CERT_ALTNAME_INVALID","HTTP 502: TLS handshake: certificate verification failed","HTTP 502: TLS handshake: certificate is not trusted","x509: certificate signed by unknown authority"]) {
    const c = classifyTransientError({ status: "error", lastError: m });
    assert.equal(c?.retryable, false, m);
    assert.equal(isTransientErrorText(m), false, m);
  }
  for (const m of ["EOF", "ECONNRESET", "ETIMEDOUT", "socket hang up", "no such host", "TLS handshake timeout", "x509: certificate has expired"]) {
    assert.equal(isTransientErrorText(m), true, m);
  }
});
