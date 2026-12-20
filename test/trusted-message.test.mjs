import assert from "node:assert/strict";
import test from "node:test";
import { isTrustedWindowMessage } from "../src/trustedMessage.ts";

const own = "https://vs.example:4173";
const ownWin = { name: "parent-window" };
const iframeWin = { name: "child-iframe-contentWindow" };

test("window messages: only same origin and non-iframe source passes", () => {
  assert.equal(isTrustedWindowMessage({ origin: own, source: ownWin }, own, ownWin), true, "same-origin self postMessage");
  assert.equal(isTrustedWindowMessage({ origin: own, source: null }, own, ownWin), true, "same-origin null source");
  assert.equal(isTrustedWindowMessage({ origin: own }, own, ownWin), true, "same-origin omitted source");
  assert.equal(isTrustedWindowMessage({ origin: "null", source: iframeWin }, own, ownWin), false, "sandboxed mock frame");
  assert.equal(isTrustedWindowMessage({ origin: "null", source: null }, own, ownWin), false, "opaque origin even with null source");
  assert.equal(isTrustedWindowMessage({ origin: "null", source: ownWin }, "null", ownWin), false, "opaque ownOrigin rejected");
  assert.equal(isTrustedWindowMessage({ origin: "https://evil.example", source: ownWin }, own, ownWin), false);
  assert.equal(isTrustedWindowMessage({ origin: "", source: ownWin }, own, ownWin), false);
  assert.equal(isTrustedWindowMessage({ origin: "http://vs.example:4173", source: ownWin }, own, ownWin), false, "scheme differs");
  assert.equal(isTrustedWindowMessage({ origin: own, source: iframeWin }, own, ownWin), false, "same-origin child iframe rejected");
  assert.equal(isTrustedWindowMessage({ origin: own, source: {} }, own, ownWin), false, "other window/port source rejected");
});

test("window messages: ServiceWorker source is accepted when same-origin", () => {
  class FakeServiceWorker {}
  const prev = globalThis.ServiceWorker;
  globalThis.ServiceWorker = FakeServiceWorker;
  try {
    const sw = new FakeServiceWorker();
    assert.equal(isTrustedWindowMessage({ origin: own, source: sw }, own, ownWin), true, "same-origin ServiceWorker source");
    assert.equal(isTrustedWindowMessage({ origin: "null", source: sw }, own, ownWin), false, "opaque-origin ServiceWorker source rejected");
  } finally {
    if (prev === undefined) delete globalThis.ServiceWorker;
    else globalThis.ServiceWorker = prev;
  }
});

test("vs:select-agent dispatch: ignores opaque-origin and child-iframe messages, honors same-origin self messages", () => {
  const opened = [];
  let focused = false;
  const onSwMessage = (event) => {
    const data = event.data;
    if (!data || typeof data !== "object") return;
    if (data.type === "vs:select-agent") {
      if (typeof data.agentId === "string" && data.agentId) opened.push(data.agentId);
      if (typeof data.url === "string" && data.url.includes("focus=needs-you")) focused = true;
    }
  };
  const onWindowMessage = (event) => {
    if (!isTrustedWindowMessage(event, own, ownWin)) return;
    onSwMessage(event);
  };

  // Sandboxed MockFrame (opaque origin "null") attempts to hijack focus/agent.
  onWindowMessage({ origin: "null", source: iframeWin, data: { type: "vs:select-agent", agentId: "hijack-1", url: "/?focus=needs-you" } });
  // Same-origin child iframe attempts to hijack focus/agent.
  onWindowMessage({ origin: own, source: iframeWin, data: { type: "vs:select-agent", agentId: "hijack-2", url: "/?focus=needs-you" } });
  assert.deepEqual(opened, [], "untrusted messages must not open any agent");
  assert.equal(focused, false, "untrusted messages must not set focus");

  // Legitimate same-origin window postMessage is honored.
  onWindowMessage({ origin: own, source: ownWin, data: { type: "vs:select-agent", agentId: "demo-lead-ui", url: "/?focus=needs-you" } });
  assert.deepEqual(opened, ["demo-lead-ui"]);
  assert.equal(focused, true);
});

test("App wires the guard only on the window listener; service-worker path stays unguarded", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  assert.match(src, /navigator\.serviceWorker\?\.addEventListener\("message", onSwMessage\)/);
  assert.match(src, /window\.addEventListener\("message", onWindowMessage\)/);
  assert.doesNotMatch(src, /window\.addEventListener\("message", onSwMessage\)/);
  assert.match(src, /isTrustedWindowMessage\(event, window\.location\.origin, window\)/);
  assert.match(src, /navigator\.serviceWorker\?\.removeEventListener\("message", onSwMessage\)/);
  assert.match(src, /window\.removeEventListener\("message", onWindowMessage\)/);
});
