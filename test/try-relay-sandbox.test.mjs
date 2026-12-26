// Tests for Unit 2 (hub-try-relay-sandbox): try-sandbox.html, src/trySandboxEntry.ts, src/tryRelayBridge.ts.
// Covers unit validation, hostile port messages, single-init enforcement, mid-stream teardown,
// bounded-memory pull/ack streaming of large files, and real Chromium tests under the exact CSP
// for both a Vite-style ES-module build and real Godot 4.7.2 loader + AudioWorklet files.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { build as viteBuild } from "vite";
import { findBrowser, resolvePlaywright } from "../scripts/ui-overlap/env.mjs";
import {
  computeMaxSessionBytes,
  createTryRelayBridge,
  DEFAULT_BRIDGE_LIMITS,
  isValidRelayAssetPath,
  MAX_SESSION_BYTES_CAP,
  MIN_SESSION_BYTES_CAP,
  relayAssetRepeatKey,
} from "../src/tryRelayBridge.ts";
import { createTryRelayFetch, createTryRelayRequestQueue, DEFAULT_MAX_RELAY_REQUESTS } from "../src/tryRelayFetch.ts";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const TMP_ROOT = process.env.VS_TEST_TMPDIR || join(homedir(), ".cache", "vs-test-tmp", "hub682");

const EXACT_SANDBOX_CSP = [
  "sandbox allow-scripts allow-forms allow-pointer-lock",
  "default-src 'none'",
  "script-src 'self' blob: 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval'",
  "style-src 'unsafe-inline' blob:",
  "img-src blob: data:",
  "media-src blob: data:",
  "font-src blob: data:",
  "worker-src blob:",
  "connect-src blob: data:",
  "frame-ancestors 'self'",
].join("; ");

const SECRET_TOKEN = "secretTok1234567890123456789012";
const SECRET_BASE = `/__vibesquad/try-frame/${SECRET_TOKEN}`;

// Tiny valid WASM exporting add(a, b) -> a + b
const TINY_WASM = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
  0x01, 0x07, 0x01, 0x60, 0x02, 0x7f, 0x7f, 0x01, 0x7f,
  0x03, 0x02, 0x01, 0x00,
  0x07, 0x07, 0x01, 0x03, 0x61, 0x64, 0x64, 0x00, 0x00,
  0x0a, 0x09, 0x01, 0x07, 0x00, 0x20, 0x00, 0x20, 0x01, 0x6a, 0x0b,
]);

// 1x1 red PNG
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

function makeFakeTargetWindow() {
  const sent = [];
  return {
    sent,
    postMessage(msg, targetOrigin, transfer) {
      sent.push({ msg, targetOrigin, port: transfer?.[0] ?? null });
    },
  };
}

function makePortClient(port) {
  const inbox = [];
  const waiters = [];
  port.onmessage = (ev) => {
    const w = waiters.shift();
    if (w) w(ev.data);
    else inbox.push(ev.data);
  };
  port.start();
  const next = (timeoutMs = 3000) => {
    if (inbox.length > 0) return Promise.resolve(inbox.shift());
    return new Promise((res, rej) => {
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(onMsg);
        if (idx >= 0) waiters.splice(idx, 1);
        rej(new Error(`Timed out waiting for port message after ${timeoutMs}ms`));
      }, timeoutMs);
      const onMsg = (m) => { clearTimeout(timer); res(m); };
      waiters.push(onMsg);
    });
  };
  return { next, inbox };
}

function sriSha384(buf) {
  return `sha384-${createHash("sha384").update(buf).digest("base64")}`;
}

function streamFromBytes(bytes, chunkSize = 64 * 1024) {
  let offset = 0;
  return new ReadableStream({
    pull(controller) {
      if (offset >= bytes.byteLength) {
        controller.close();
        return;
      }
      const end = Math.min(bytes.byteLength, offset + chunkSize);
      controller.enqueue(bytes.slice(offset, end));
      offset = end;
    },
  });
}

test("isValidRelayAssetPath accepts safe relative paths and rejects traversal, schemes, and VS roots", () => {
  assert.equal(isValidRelayAssetPath(""), true);
  assert.equal(isValidRelayAssetPath("index.html"), true);
  assert.equal(isValidRelayAssetPath("assets/app-123.js"), true);
  assert.equal(isValidRelayAssetPath("dir/file%20name.png"), true);

  for (const bad of [
    "/index.html",
    "//evil.example/a.js",
    "https://evil.example/a.js",
    "javascript:alert(1)",
    "../secret.txt",
    "a/../../b",
    "a/./b",
    "a\\b",
    "a//b",
    "a?x=1",
    "a#frag",
    "a\x00b",
    "a/%2e%2e/b",
    "a/%2f/b",
    "a/%5c/b",
    "a/%252e%252e/b",
    "a/%252f/b",
    "api/teams",
    "api",
    "__vibesquad/health",
    "__vibesquad",
    "a".repeat(2000),
    "bad%ZZ",
    123,
    null,
  ]) {
    assert.equal(isValidRelayAssetPath(bad), false, `should reject ${JSON.stringify(bad)}`);
  }
});

test("tryRelayBridge rejects hostile messages, enforces caps, strips sensitive headers/errors, and handles HEAD/Range", async () => {
  const target = makeFakeTargetWindow();
  let fetchCalls = 0;
  let headCancelled = false;
  const pendingResolvers = [];

  const bridge = createTryRelayBridge({
    targetWindow: target,
    limits: { maxInFlight: 2, maxOpenStreams: 2, maxPendingRequests: 0, maxQueuedBytes: 128 * 1024, maxStreamWindowBytes: 64 * 1024 },
    fetcher: async (path, opts) => {
      fetchCalls += 1;
      if (path === "leak.txt") {
        throw new Error(`GET ${SECRET_BASE}/leak.txt failed with bearer abc`);
      }
      if (path === "headers.txt") {
        return {
          status: 200,
          headers: {
            "content-type": "text/plain; charset=utf-8",
            "content-length": "5",
            "content-encoding": "gzip",
            "set-cookie": "session=secret",
            authorization: "Bearer xyz",
            location: SECRET_BASE,
            "x-vibesquad-token": SECRET_TOKEN,
            "cache-control": `private, ${SECRET_BASE}`,
          },
          body: streamFromBytes(new TextEncoder().encode("hello")),
        };
      }
      if (path === "head.bin") {
        const body = new ReadableStream({
          cancel() { headCancelled = true; },
        });
        return {
          status: 200,
          headers: { "content-type": "application/octet-stream", "content-length": "99999" },
          body,
        };
      }
      if (path === "range.bin") {
        assert.deepEqual(opts?.range, { start: 2, end: 5 });
        return {
          status: 206,
          headers: { "content-type": "application/octet-stream", "content-range": "bytes 2-5/10", "content-length": "4" },
          body: streamFromBytes(new Uint8Array([2, 3, 4, 5])),
        };
      }
      if (path.startsWith("hang-")) {
        return await new Promise((resolve) => {
          pendingResolvers.push({ resolve, signal: opts?.signal });
        });
      }
      return { status: 404, headers: { "content-type": "text/plain" }, body: null };
    },
  });

  assert.equal(target.sent.length, 1);
  assert.deepEqual(target.sent[0].msg, { vsTryRelayInit: 1 });
  assert.equal(target.sent[0].targetOrigin, "*");
  const port = target.sent[0].port;
  assert.ok(port, "transfers one MessagePort");
  const client = makePortClient(port);

  // Garbage messages must be silently ignored and never crash or reply.
  for (const garbage of [
    null,
    "hello",
    [],
    { op: "eval", id: 1 },
    { op: "req", id: 0, method: "GET", path: "" },
    { op: "req", id: -5, method: "GET", path: "" },
    { op: "req", id: 1.5, method: "GET", path: "" },
    { op: "req", id: "1", method: "GET", path: "" },
    { op: "req", id: 0x80000000, method: "GET", path: "" },
    { op: "pull", id: 999, bytes: -10 },
    { op: "ack", id: 999, bytes: 1_000_000_000 },
  ]) {
    port.postMessage(garbage);
  }

  // Invalid method -> 405
  port.postMessage({ op: "req", id: 1, method: "POST", path: "a.js" });
  const r1 = await client.next();
  assert.equal(r1.op, "err");
  assert.equal(r1.id, 1);
  assert.equal(r1.status, 405);

  // Traversal path -> 400
  port.postMessage({ op: "req", id: 2, method: "GET", path: "../etc/passwd" });
  const r2 = await client.next();
  assert.equal(r2.op, "err");
  assert.equal(r2.status, 400);

  // Invalid range -> 400
  port.postMessage({ op: "req", id: 3, method: "GET", path: "a.bin", range: { start: 10, end: 5 } });
  const r3 = await client.next();
  assert.equal(r3.op, "err");
  assert.equal(r3.status, 400);

  // Fetcher error must NEVER leak token or base path
  port.postMessage({ op: "req", id: 4, method: "GET", path: "leak.txt" });
  const r4 = await client.next();
  assert.equal(r4.op, "err");
  assert.equal(r4.status, 502);
  assert.ok(!r4.message.includes(SECRET_TOKEN));
  assert.ok(!r4.message.includes("__vibesquad"));

  // Sensitive headers stripped
  port.postMessage({ op: "req", id: 5, method: "GET", path: "headers.txt" });
  const r5 = await client.next();
  assert.equal(r5.op, "res");
  assert.equal(r5.headers["set-cookie"], undefined);
  assert.equal(r5.headers.authorization, undefined);
  assert.equal(r5.headers.location, undefined);
  assert.equal(r5.headers["x-vibesquad-token"], undefined);
  assert.equal(r5.headers["cache-control"], undefined);
  assert.equal(r5.headers["content-encoding"], undefined, "content-encoding must be dropped on already-decoded bytes");
  assert.equal(r5.headers["content-type"], "text/plain; charset=utf-8");
  port.postMessage({ op: "abort", id: 5 });

  // HEAD request cancels body and returns hasBody: false
  port.postMessage({ op: "req", id: 6, method: "HEAD", path: "head.bin" });
  const r6 = await client.next();
  assert.equal(r6.op, "res");
  assert.equal(r6.hasBody, false);
  assert.equal(r6.headers["content-length"], "99999");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(headCancelled, true);

  // Range request honoured
  port.postMessage({ op: "req", id: 7, method: "GET", path: "range.bin", range: { start: 2, end: 5 } });
  const r7 = await client.next();
  assert.equal(r7.op, "res");
  assert.equal(r7.status, 206);
  port.postMessage({ op: "pull", id: 7, bytes: 1024 });
  const r7c = await client.next();
  assert.equal(r7c.op, "chunk");
  assert.deepEqual([...new Uint8Array(r7c.buf)], [2, 3, 4, 5]);
  const r7e = await client.next();
  assert.equal(r7e.op, "end");

  // Concurrency cap & duplicate id rejection
  port.postMessage({ op: "req", id: 10, method: "GET", path: "hang-1" });
  port.postMessage({ op: "req", id: 11, method: "GET", path: "hang-2" });
  await new Promise((r) => setTimeout(r, 10));
  port.postMessage({ op: "req", id: 10, method: "GET", path: "headers.txt" });
  const dup = await client.next();
  assert.equal(dup.op, "err");
  assert.equal(dup.status, 400);
  port.postMessage({ op: "req", id: 12, method: "GET", path: "hang-3" });
  const over = await client.next();
  assert.equal(over.op, "err");
  assert.equal(over.id, 12);
  assert.equal(over.status, 429);

  // Destroy aborts in-flight requests and drops late replies cleanly
  bridge.destroy();
  bridge.destroy(); // idempotent
  assert.equal(bridge.getStats().destroyed, true);
  assert.equal(pendingResolvers.length, 2);
  assert.equal(pendingResolvers[0].signal.aborted, true);
  assert.equal(pendingResolvers[1].signal.aborted, true);
  pendingResolvers[0].resolve({ status: 200, headers: {}, body: streamFromBytes(new Uint8Array([1])) });
  pendingResolvers[1].resolve({ status: 200, headers: {}, body: null });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(client.inbox.length, 0, "no late messages sent after destroy");
  assert.ok(fetchCalls >= 5);
});

test("tryRelayBridge defaults maxInFlight to 6, queues 40 small files with zero 429, and times out stuck streams", async () => {
  assert.equal(DEFAULT_BRIDGE_LIMITS.maxInFlight, 6);

  // 1. 40 small files all succeed with zero 429 and at most maxInFlight concurrent fetches.
  const target = makeFakeTargetWindow();
  let active = 0;
  let maxActive = 0;
  const bridge = createTryRelayBridge({
    targetWindow: target,
    limits: { maxInFlight: 6, maxOpenStreams: 6 },
    fetcher: async (path) => {
      active += 1;
      if (active > maxActive) maxActive = active;
      await new Promise((r) => setTimeout(r, 4));
      active -= 1;
      return {
        status: 200,
        headers: { "content-type": "text/plain", "content-length": String(path.length) },
        body: streamFromBytes(new TextEncoder().encode(path)),
      };
    },
  });
  const port = target.sent[0].port;
  const statuses = new Map();
  const ended = new Set();
  port.onmessage = (ev) => {
    const m = ev.data;
    if (m.op === "res") {
      statuses.set(m.id, m.status);
      if (m.hasBody) port.postMessage({ op: "pull", id: m.id, bytes: 1024 });
    } else if (m.op === "chunk") {
      port.postMessage({ op: "ack", id: m.id, bytes: m.buf.byteLength });
    } else if (m.op === "end") {
      ended.add(m.id);
    } else if (m.op === "err") {
      statuses.set(m.id, m.status);
    }
  };
  port.start();
  for (let i = 1; i <= 40; i += 1) {
    port.postMessage({ op: "req", id: i, method: "GET", path: `file-${i}.txt` });
  }
  const deadline = Date.now() + 5000;
  while (ended.size < 40 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(ended.size, 40, `expected all 40 files to complete, got ${ended.size}`);
  for (let i = 1; i <= 40; i += 1) assert.equal(statuses.get(i), 200, `file ${i} must return 200 (no 429)`);
  assert.ok(maxActive <= 6, `maxActive must be <= 6, got ${maxActive}`);
  assert.equal(bridge.getStats().pendingRequests, 0);
  bridge.destroy();

  // 2. Stuck/idle stream times out and unblocks queued request.
  const target2 = makeFakeTargetWindow();
  const bridge2 = createTryRelayBridge({
    targetWindow: target2,
    limits: { maxInFlight: 1, maxOpenStreams: 1, idleStreamTimeoutMs: 60, requestTimeoutMs: 60 },
    fetcher: async (path, opts) => {
      if (path === "stuck") {
        return await new Promise((_, reject) => {
          opts?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
      }
      return { status: 200, headers: { "content-length": "2" }, body: streamFromBytes(new TextEncoder().encode("ok")) };
    },
  });
  const port2 = target2.sent[0].port;
  const client2 = makePortClient(port2);
  port2.postMessage({ op: "req", id: 1, method: "GET", path: "stuck" });
  port2.postMessage({ op: "req", id: 2, method: "GET", path: "after.txt" });
  const m1 = await client2.next();
  assert.equal(m1.op, "err");
  assert.equal(m1.id, 1);
  assert.equal(m1.status, 504);
  const m2 = await client2.next();
  assert.equal(m2.op, "res");
  assert.equal(m2.id, 2);
  assert.equal(m2.status, 200);
  bridge2.destroy();
});

test("tryRelayBridge + shared requestQueue cap concurrent real requests across Range-sliced streams at 6", async () => {
  const BASE = `/__vibesquad/try-frame/${"Q".repeat(32)}`;
  const sliceSize = 64;
  const fileSize = sliceSize * 4;
  const files = new Map();
  for (let i = 1; i <= 10; i += 1) {
    const buf = new Uint8Array(fileSize);
    buf.fill(i);
    files.set(`blob-${i}.bin`, buf);
  }

  let realActive = 0;
  let maxRealActive = 0;
  const requestQueue = createTryRelayRequestQueue(DEFAULT_MAX_RELAY_REQUESTS);
  const fetcher = createTryRelayFetch({
    basePath: BASE,
    sliceBytes: sliceSize,
    requestQueue,
    fetch: async (url, init) => {
      realActive += 1;
      if (realActive > maxRealActive) maxRealActive = realActive;
      try {
        await new Promise((r) => setTimeout(r, 8));
        const name = url.slice(BASE.length + 1);
        const data = files.get(name);
        if (!data) return new Response("not found", { status: 404 });
        const m = /^bytes=(\d+)-(\d+)$/.exec(init?.headers?.range ?? "");
        const start = m ? Number(m[1]) : 0;
        const end = m ? Math.min(Number(m[2]), data.length - 1) : data.length - 1;
        const slice = data.subarray(start, end + 1);
        return new Response(slice, {
          status: 206,
          headers: {
            "content-type": "application/octet-stream",
            "content-length": String(slice.length),
            "content-range": `bytes ${start}-${end}/${data.length}`,
            etag: `"etag-${name}"`,
          },
        });
      } finally {
        realActive -= 1;
      }
    },
  });

  const target = makeFakeTargetWindow();
  const bridge = createTryRelayBridge({ targetWindow: target, fetcher });
  const port = target.sent[0].port;
  const received = new Map();
  const statuses = new Map();
  const ended = new Set();
  port.onmessage = (ev) => {
    const m = ev.data;
    if (m.op === "res") {
      statuses.set(m.id, m.status);
      received.set(m.id, 0);
      if (m.hasBody) port.postMessage({ op: "pull", id: m.id, bytes: 1024 });
    } else if (m.op === "chunk") {
      received.set(m.id, (received.get(m.id) || 0) + m.buf.byteLength);
      port.postMessage({ op: "ack", id: m.id, bytes: m.buf.byteLength });
      port.postMessage({ op: "pull", id: m.id, bytes: 1024 });
    } else if (m.op === "end") {
      ended.add(m.id);
    } else if (m.op === "err") {
      statuses.set(m.id, m.status);
    }
  };
  port.start();

  for (let i = 1; i <= 10; i += 1) {
    port.postMessage({ op: "req", id: i, method: "GET", path: `blob-${i}.bin` });
  }
  const deadline = Date.now() + 8000;
  while (ended.size < 10 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(ended.size, 10, `expected all 10 sliced streams to finish, got ${ended.size}`);
  for (let i = 1; i <= 10; i += 1) {
    assert.equal(statuses.get(i), 200);
    assert.equal(received.get(i), fileSize);
  }
  assert.ok(maxRealActive <= 6, `maxRealActive across all streams and slices must be <= 6, got ${maxRealActive}`);
  assert.ok(requestQueue.getStats().maxObservedActive <= 6);
  assert.equal(requestQueue.getStats().active, 0);
  assert.equal(requestQueue.getStats().queued, 0);
  assert.equal(bridge.getStats().openStreams, 0);
  bridge.destroy();
});

test("tryRelayBridge streams 24 MiB file with pull/ack backpressure and bounded queued memory", async () => {
  const TOTAL = 24 * 1024 * 1024;
  const CHUNK = 256 * 1024;
  const MAX_QUEUED = 512 * 1024;
  const target = makeFakeTargetWindow();

  let producedBytes = 0;
  let maxQueuedSeen = 0;
  let maxLeadBytes = 0;
  let receivedBytes = 0;

  const bridge = createTryRelayBridge({
    targetWindow: target,
    limits: {
      maxQueuedBytes: MAX_QUEUED,
      maxStreamWindowBytes: 256 * 1024,
      maxChunkBytes: 128 * 1024,
    },
    fetcher: async () => {
      const body = new ReadableStream({
        pull(controller) {
          if (producedBytes >= TOTAL) {
            controller.close();
            return;
          }
          const size = Math.min(CHUNK, TOTAL - producedBytes);
          const buf = new Uint8Array(size);
          // Fill with deterministic byte pattern so integrity is verified without holding 24 MiB in memory.
          const base = producedBytes;
          for (let i = 0; i < size; i += 4096) buf[i] = (base + i) >>> 12 & 0xff;
          producedBytes += size;
          maxLeadBytes = Math.max(maxLeadBytes, producedBytes - receivedBytes);
          controller.enqueue(buf);
        },
      }, { highWaterMark: 1 });
      return {
        status: 200,
        headers: { "content-type": "application/octet-stream", "content-length": String(TOTAL) },
        body,
      };
    },
  });

  const port = target.sent[0].port;
  const client = makePortClient(port);

  port.postMessage({ op: "req", id: 1, method: "GET", path: "big.pck" });
  const hdr = await client.next();
  assert.equal(hdr.op, "res");
  assert.equal(hdr.hasBody, true);
  assert.equal(hdr.headers["content-length"], String(TOTAL));

  // Verify backpressure: before any pull is sent, zero chunks are transferred and queuedBytes is 0.
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(client.inbox.length, 0);
  assert.equal(bridge.getStats().queuedBytes, 0);

  // Pull & ack in bounded windows.
  port.postMessage({ op: "pull", id: 1, bytes: 256 * 1024 });
  while (true) {
    const msg = await client.next();
    if (msg.op === "end") break;
    assert.equal(msg.op, "chunk");
    assert.ok(msg.buf instanceof ArrayBuffer);
    assert.ok(msg.buf.byteLength <= 128 * 1024);
    const view = new Uint8Array(msg.buf);
    for (let i = 0; i < view.byteLength; i += 4096) {
      assert.equal(view[i], ((receivedBytes + i) >>> 12) & 0xff, `byte mismatch at ${receivedBytes + i}`);
    }
    receivedBytes += view.byteLength;
    maxQueuedSeen = Math.max(maxQueuedSeen, bridge.getStats().queuedBytes);
    port.postMessage({ op: "ack", id: 1, bytes: view.byteLength });
    port.postMessage({ op: "pull", id: 1, bytes: view.byteLength });
  }

  assert.equal(receivedBytes, TOTAL);
  assert.ok(maxQueuedSeen <= MAX_QUEUED, `queuedBytes (${maxQueuedSeen}) exceeded cap (${MAX_QUEUED})`);
  // Producer lead stays strictly bounded (chunk + stream highWaterMark), nowhere near 24 MiB.
  assert.ok(maxLeadBytes <= 2 * 1024 * 1024, `producer ran too far ahead: ${maxLeadBytes}`);
  assert.equal(bridge.getStats().openStreams, 0);
  assert.equal(bridge.getStats().queuedBytes, 0);
  bridge.destroy();
});

test("tryRelayBridge teardown mid-stream cancels reader cleanly", async () => {
  const target = makeFakeTargetWindow();
  let cancelled = false;
  let aborted = false;

  const bridge = createTryRelayBridge({
    targetWindow: target,
    fetcher: async (_path, opts) => {
      opts?.signal?.addEventListener("abort", () => { aborted = true; });
      const body = new ReadableStream({
        pull(controller) {
          controller.enqueue(new Uint8Array(64 * 1024));
        },
        cancel() {
          cancelled = true;
        },
      });
      return { status: 200, headers: { "content-type": "application/octet-stream" }, body };
    },
  });

  const port = target.sent[0].port;
  const client = makePortClient(port);
  port.postMessage({ op: "req", id: 1, method: "GET", path: "stream.bin" });
  const hdr = await client.next();
  assert.equal(hdr.op, "res");
  port.postMessage({ op: "pull", id: 1, bytes: 64 * 1024 });
  const chunk = await client.next();
  assert.equal(chunk.op, "chunk");

  bridge.destroy();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(aborted, true);
  assert.equal(cancelled, true);
  assert.equal(bridge.getStats().openStreams, 0);
  assert.equal(bridge.getStats().queuedBytes, 0);
});

async function buildTrySandboxBundle(outDir) {
  await viteBuild({
    root: REPO_ROOT,
    base: "/",
    logLevel: "silent",
    build: {
      outDir,
      emptyOutDir: true,
      rollupOptions: {
        input: {
          "try-sandbox": join(REPO_ROOT, "try-sandbox.html"),
        },
      },
    },
  });
  let html = readFileSync(join(outDir, "try-sandbox.html"), "utf8");
  html = html.replace(/<script\b[^>]*\ssrc\s*=\s*["']([^"']+)["'][^>]*>/gi, (tag, url) => {
    const rel = url.replace(/^\//, "");
    const integrity = sriSha384(readFileSync(join(outDir, rel)));
    const cleaned = tag.replace(/\s(integrity|crossorigin)(\s*=\s*("[^"]*"|'[^']*'|[^\s>]+))?(?=[\s>/])/gi, "");
    return cleaned.replace(/\s*\/?>$/, (end) => ` integrity="${integrity}" crossorigin="anonymous"${end.includes("/") ? " />" : ">"}`);
  });
  return html;
}

function loadGodotRealLoaderFiles() {
  const zipPath = join(homedir(), ".local/share/godot/export_templates/4.7.2.stable/web_nothreads_release.zip");
  if (!existsSync(zipPath)) return null;
  return {
    "godot.js": Buffer.from(execFileSync("unzip", ["-p", zipPath, "godot.js"], { maxBuffer: 4 * 1024 * 1024 })),
    "godot.audio.worklet.js": Buffer.from(execFileSync("unzip", ["-p", zipPath, "godot.audio.worklet.js"])),
    "godot.audio.position.worklet.js": Buffer.from(execFileSync("unzip", ["-p", zipPath, "godot.audio.position.worklet.js"])),
  };
}

function serveSandboxHost({ sandboxHtml, sandboxOutDir, parentHtml }) {
  const httpHits = [];
  const srv = createServer((req, res) => {
    const urlPath = (req.url ?? "/").split("?")[0];
    httpHits.push(urlPath);
    if (urlPath === "/") {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": "default-src 'self' 'unsafe-inline'; connect-src 'self'; frame-src 'self'",
      });
      res.end(parentHtml);
      return;
    }
    if (urlPath === "/try-sandbox") {
      res.writeHead(200, {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": EXACT_SANDBOX_CSP,
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
        "cache-control": "no-store",
      });
      res.end(sandboxHtml);
      return;
    }
    if (urlPath.startsWith("/assets/")) {
      const f = join(sandboxOutDir, urlPath.slice(1));
      if (existsSync(f)) {
        const mime = f.endsWith(".js") ? "text/javascript; charset=utf-8"
          : f.endsWith(".css") ? "text/css; charset=utf-8"
            : "application/octet-stream";
        res.writeHead(200, {
          "content-type": mime,
          "access-control-allow-origin": "*",
          "cache-control": "public, max-age=31536000, immutable",
        });
        res.end(readFileSync(f));
        return;
      }
    }
    if (urlPath === "/favicon.ico") {
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(404);
    res.end("Not found");
  });
  return new Promise((resolve, reject) => {
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      resolve({
        url: `http://127.0.0.1:${port}/`,
        httpHits,
        close: () => new Promise((r) => srv.close(() => r())),
      });
    });
  });
}

// Inline helper for parent page test harness (uses the exact pull/ack protocol of tryRelayBridge).
function makeParentHarnessHtml(filesJson, { testForeignInit = false, testSecondInit = false } = {}) {
  return `<!doctype html>
<html>
<head><meta charset="utf-8"><title>test-parent</title></head>
<body>
<iframe id="f" src="/try-sandbox" sandbox="allow-scripts allow-forms allow-pointer-lock" referrerpolicy="no-referrer"></iframe>
<script>
const FILES = ${filesJson};
const saves = { loadCount: 0, puts: [], places: [], rogueMessages: 0, done: null };
window.__saves = saves;
window.__done = new Promise((resolve) => {
  window.addEventListener("message", (ev) => {
    if (ev.data?.vsTrySave === 1) {
      if (ev.data.op === "load") {
        saves.loadCount += 1;
        const seeded = new Uint8Array([9, 8, 7, 6]).buffer;
        ev.source.postMessage({
          vsTrySave: 1,
          op: "hydrated",
          readOnly: false,
          kv: { score: "7" },
          files: { "userfs/save.dat": seeded },
        }, "*");
      } else if (ev.data.op === "put") {
        const filesOut = {};
        for (const [k, v] of Object.entries(ev.data.files || {})) {
          filesOut[k] = [...new Uint8Array(v)];
        }
        saves.puts.push({ kv: ev.data.kv, files: filesOut });
      }
      return;
    }
    if (ev.data?.vsTry === 1) {
      saves.places.push(ev.data.place);
      return;
    }
    if (ev.data?.__testDone) {
      saves.done = ev.data.result;
      resolve(ev.data.result);
    }
  });
});

function decodeBase64(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

const f = document.getElementById("f");
f.addEventListener("load", () => {
  const ch = new MessageChannel();
  const streams = new Map();
  ch.port1.onmessage = (ev) => {
    const m = ev.data;
    if (!m || typeof m !== "object") return;
    if (m.op === "req") {
      const key = m.path === "" ? "index.html" : m.path;
      const entry = FILES[key];
      if (!entry) {
        ch.port1.postMessage({ op: "err", id: m.id, status: 404, message: "Not found" });
        return;
      }
      let bytes = decodeBase64(entry.b64);
      let status = 200;
      const headers = { "content-type": entry.type, "accept-ranges": "bytes" };
      if (m.range) {
        const total = bytes.byteLength;
        const start = m.range.start;
        const end = Math.min(m.range.end, total - 1);
        bytes = bytes.slice(start, end + 1);
        status = 206;
        headers["content-range"] = "bytes " + start + "-" + end + "/" + total;
      }
      headers["content-length"] = String(bytes.byteLength);
      if (m.method === "HEAD") {
        ch.port1.postMessage({ op: "res", id: m.id, status, headers, hasBody: false });
        return;
      }
      streams.set(m.id, { bytes, offset: 0 });
      ch.port1.postMessage({ op: "res", id: m.id, status, headers, hasBody: true });
    } else if (m.op === "pull") {
      const st = streams.get(m.id);
      if (!st) return;
      const step = Math.min(m.bytes || 65536, 65536, st.bytes.byteLength - st.offset);
      if (step <= 0) {
        streams.delete(m.id);
        ch.port1.postMessage({ op: "end", id: m.id });
        return;
      }
      const chunk = st.bytes.slice(st.offset, st.offset + step);
      st.offset += step;
      ch.port1.postMessage({ op: "chunk", id: m.id, buf: chunk.buffer }, [chunk.buffer]);
      if (st.offset >= st.bytes.byteLength) {
        streams.delete(m.id);
        ch.port1.postMessage({ op: "end", id: m.id });
      }
    } else if (m.op === "abort") {
      streams.delete(m.id);
    }
  };
  ch.port1.start();

  // Send legitimate init once.
  f.contentWindow.postMessage({ vsTryRelayInit: 1 }, "*", [ch.port2]);

  if (${JSON.stringify(testSecondInit)}) {
    const rogue = new MessageChannel();
    rogue.port1.onmessage = () => { saves.rogueMessages += 1; };
    rogue.port1.start();
    f.contentWindow.postMessage({ vsTryRelayInit: 1 }, "*", [rogue.port2]);
  }
  if (${JSON.stringify(testForeignInit)}) {
    // Sibling iframe tries to send a spoofed vsTryRelayInit — event.source !== window.parent.
    const sib = document.createElement("iframe");
    sib.srcdoc = "<script>parent.document.getElementById('f').contentWindow.postMessage({vsTryRelayInit:1}, '*', [new MessageChannel().port2]);<\\/script>";
    document.body.appendChild(sib);
  }
});
</script>
</body>
</html>`;
}

function encodeFiles(map) {
  const out = {};
  for (const [k, { body, type }] of Object.entries(map)) {
    const buf = Buffer.isBuffer(body)
      ? body
      : body instanceof Uint8Array
        ? Buffer.from(body.buffer, body.byteOffset, body.byteLength)
        : Buffer.from(body, "utf8");
    out[k] = { b64: buf.toString("base64"), type };
  }
  return JSON.stringify(out);
}

test("Chromium E2E: Vite build (static, circular, dynamic, computed imports, CSS url(), img, SRI), vsTrySave, try-place, security", { timeout: 90_000 }, async (t) => {
  const pw = resolvePlaywright({ npx: false });
  const exe = findBrowser();
  assert.ok(pw && exe, `Playwright/Chromium required (no skip allowed): pw=${!!pw} exe=${exe}`);

  mkdirSync(TMP_ROOT, { recursive: true });
  const tmpDir = mkdtempSync(join(TMP_ROOT, "sandbox-vite-"));
  const outDir = join(tmpDir, "dist");
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));

  const sandboxHtml = await buildTrySandboxBundle(outDir);
  assert.ok(sandboxHtml.includes('integrity="sha384-'), "sandbox shell carries SRI integrity");
  assert.ok(sandboxHtml.includes('crossorigin="anonymous"'), "sandbox shell carries crossorigin=anonymous");

  const files = {
    "index.html": {
      type: "text/html; charset=utf-8",
      body: `<!doctype html>
<html>
<head>
  <meta charset="utf-8">
  <title>Vite Relay Test</title>
  <link rel="stylesheet" href="/assets/app.css" integrity="sha384-dummy" crossorigin="anonymous">
</head>
<body>
  <div id="box"></div>
  <img id="static-img" src="/assets/pixel.png" alt="">
  <script type="module" src="/assets/index.js"></script>
</body>
</html>`,
    },
    "assets/app.css": {
      type: "text/css; charset=utf-8",
      body: `@import "./extra.css";
#box { width: 12px; height: 12px; background-image: url(/assets/pixel.png); }`,
    },
    "assets/extra.css": {
      type: "text/css; charset=utf-8",
      body: `.dyn-style { color: rgb(1, 2, 3); }`,
    },
    "assets/pixel.png": {
      type: "image/png",
      body: TINY_PNG,
    },
    "assets/a.js": {
      type: "text/javascript; charset=utf-8",
      body: `import { bVal } from "./b.js";
export const aVal = "A";
export function both() { return aVal + bVal; }`,
    },
    "assets/b.js": {
      type: "text/javascript; charset=utf-8",
      body: `import { aVal } from "./a.js";
export const bVal = "B";
export function getA() { return aVal; }`,
    },
    "assets/dyn.js": {
      type: "text/javascript; charset=utf-8",
      body: `export const dynVal = "dyn-ok";`,
    },
    "assets/comp.js": {
      type: "text/javascript; charset=utf-8",
      body: `export const compVal = "computed-ok";`,
    },
    "assets/index.js": {
      type: "text/javascript; charset=utf-8",
      body: `import { both } from "./a.js";
import { getA } from "./b.js";
// Regex literal with quotes must not confuse specifier rewriting:
const re = /['"&<>]/g;
const sanitized = "a'b".replace(re, "");
const metaUrl = import.meta.url;
const dynMod = await import("./dyn.js");
const dynName = "comp.js";
const compMod = await import("./" + dynName);

const box = document.getElementById("box");
box.className = "dyn-style";
const bg = getComputedStyle(box).backgroundImage;
const color = getComputedStyle(box).color;

const staticImg = document.getElementById("static-img");
if (!staticImg.naturalWidth) await new Promise((r) => { staticImg.onload = r; staticImg.onerror = r; });

const dynImg = new Image();
await new Promise((r) => { dynImg.onload = r; dynImg.onerror = r; dynImg.src = "/assets/pixel.png"; });

// vsTrySave hydration & write
const hydratedScore = localStorage.getItem("score");
localStorage.setItem("score", "99");

// try-place navigation
history.pushState(null, "", "/level-2");

let lsBlocked = false;
const saveResult = { hydratedScore };

// Verify IDBFS in-memory shim received hydrated file
const idbFileBytes = await new Promise((resolve) => {
  const req = indexedDB.open("/userfs", 1);
  req.onsuccess = () => {
    const db = req.result;
    const tx = db.transaction(["FILE_DATA"], "readwrite");
    const store = tx.objectStore("FILE_DATA");
    const g = store.get("/userfs/save.dat");
    g.onsuccess = () => {
      const existing = g.result && g.result.contents ? [...g.result.contents] : null;
      store.put({ timestamp: new Date(), mode: 33206, contents: new Uint8Array([1, 2, 3]) }, "/userfs/next.dat");
      resolve(existing);
    };
  };
});

window.parent.postMessage({
  __testDone: true,
  result: {
    origin: window.origin,
    both: both(),
    getA: getA(),
    sanitized,
    metaUrl,
    dynVal: dynMod.dynVal,
    compVal: compMod.compVal,
    bgIsBlob: bg.includes("blob:"),
    extraCssColor: color,
    staticImgSize: [staticImg.naturalWidth, staticImg.naturalHeight],
    dynImgSize: [dynImg.naturalWidth, dynImg.naturalHeight],
    hydratedScore,
    idbFileBytes,
    lsBlocked,
  },
}, "*");`,
    },
  };

  const srv = await serveSandboxHost({
    sandboxHtml,
    sandboxOutDir: outDir,
    parentHtml: makeParentHarnessHtml(encodeFiles(files), { testSecondInit: true, testForeignInit: true }),
  });
  t.after(() => srv.close());

  const browser = await pw.chromium.launch({ executablePath: exe, headless: true, args: ["--no-sandbox", "--disable-gpu"] });
  t.after(() => browser.close());
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const cspViolations = [];
  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(e.message));
  page.on("console", (m) => {
    if (m.text().includes("Content Security Policy")) cspViolations.push(m.text());
  });

  await page.goto(srv.url, { waitUntil: "domcontentloaded" });
  const result = await page.evaluate(() => window.__done);
  // Wait for debounced vsTrySave put (500ms) and try-place interval (250ms).
  await page.waitForTimeout(700);
  const saves = await page.evaluate(() => window.__saves);

  assert.deepEqual(pageErrors, [], `unexpected page errors: ${pageErrors.join("; ")}`);
  assert.deepEqual(cspViolations, [], `unexpected CSP violations: ${cspViolations.join("; ")}`);
  assert.equal(result.origin, "null");
  assert.equal(result.both, "AB");
  assert.equal(result.getA, "A");
  assert.equal(result.sanitized, "ab");
  assert.ok(result.metaUrl.endsWith("/assets/index.js"), `metaUrl=${result.metaUrl}`);
  assert.equal(result.dynVal, "dyn-ok");
  assert.equal(result.compVal, "computed-ok");
  assert.equal(result.bgIsBlob, true);
  assert.equal(result.extraCssColor, "rgb(1, 2, 3)");
  assert.deepEqual(result.staticImgSize, [1, 1]);
  assert.deepEqual(result.dynImgSize, [1, 1]);
  assert.equal(result.hydratedScore, "7");
  assert.deepEqual(result.idbFileBytes, [9, 8, 7, 6]);

  // Security: rogue second init and sibling init got zero messages.
  assert.equal(saves.rogueMessages, 0);
  // vsTrySave round-trip worked.
  assert.equal(saves.loadCount, 1);
  assert.ok(saves.puts.length >= 1, "expected at least one vsTrySave put");
  const lastPut = saves.puts[saves.puts.length - 1];
  assert.equal(lastPut.kv.score, "99");
  assert.deepEqual(lastPut.files["userfs/next.dat"], [1, 2, 3]);
  // try-place reported virtual path /level-2.
  assert.ok(saves.places.includes("/level-2"), `places=${JSON.stringify(saves.places)}`);

  // Network isolation: ONLY shell files hit HTTP; zero build assets touched the server.
  const builtAssetFiles = readdirSync(join(outDir, "assets")).map((n) => `/assets/${n}`);
  const allowedHits = new Set(["/", "/try-sandbox", "/favicon.ico", ...builtAssetFiles]);
  for (const hit of srv.httpHits) {
    assert.ok(allowedHits.has(hit), `unexpected HTTP hit from sandboxed build: ${hit}`);
  }
});

test("Chromium E2E: WASM streaming, Range, 404, XHR, Worker, real Godot 4.7.2 loader + AudioWorklets, pagehide revoke", { timeout: 90_000 }, async (t) => {
  const pw = resolvePlaywright({ npx: false });
  const exe = findBrowser();
  assert.ok(pw && exe, `Playwright/Chromium required (no skip allowed): pw=${!!pw} exe=${exe}`);

  const godotFiles = loadGodotRealLoaderFiles();
  assert.ok(godotFiles, "Godot 4.7.2 web_nothreads_release.zip expected for real loader test");

  mkdirSync(TMP_ROOT, { recursive: true });
  const tmpDir = mkdtempSync(join(TMP_ROOT, "sandbox-godot-"));
  const outDir = join(tmpDir, "dist");
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));

  const sandboxHtml = await buildTrySandboxBundle(outDir);
  const pckBuf = Buffer.alloc(320 * 1024);
  for (let i = 0; i < pckBuf.length; i += 1024) pckBuf[i] = (i / 1024) & 0xff;

  const files = {
    "index.html": {
      type: "text/html; charset=utf-8",
      body: `<!doctype html>
<html>
<head><meta charset="utf-8"><title>Godot Relay Test</title></head>
<body>
<script src="/godot.js"></script>
<script>
(async () => {
  const out = {};

  // 1. Real Godot 4.7.2 Engine check
  out.godotEngineDefined = typeof window.Engine === "function";
  out.godotMissingFeatures = window.Engine.getMissingFeatures({ threads: false });

  // 2. Real Godot 4.7.2 AudioWorklet modules loaded through shimmed addModule()
  for (const [label, path, procName] of [
    ["worklet", "/godot.audio.worklet.js", "godot-processor"],
    ["posWorklet", "/godot.audio.position.worklet.js", "godot-position-reporting-processor"],
  ]) {
    const ctx = new AudioContext();
    try {
      await ctx.audioWorklet.addModule(path);
      const node = new AudioWorkletNode(ctx, procName, label === "worklet" ? { outputChannelCount: [2] } : undefined);
      out[label] = "ok:" + node.numberOfOutputs;
    } catch (e) {
      out[label] = "ERR:" + e.name + ":" + e.message;
    } finally {
      await ctx.close().catch(() => {});
    }
  }

  // 3. WASM streaming with application/wasm MIME
  const wasmRes = await fetch("/app.wasm");
  out.wasmMime = wasmRes.headers.get("content-type");
  const inst = await WebAssembly.instantiateStreaming(wasmRes, {});
  out.wasmAdd = inst.instance.exports.add(20, 22);

  // 4. Multi-chunk .pck streaming via ReadableStream reader
  const pckRes = await fetch("/game.pck");
  const reader = pckRes.body.getReader();
  let pckTotal = 0;
  let pckValid = true;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    for (let i = 0; i < value.byteLength; i++) {
      const globalIdx = pckTotal + i;
      if (globalIdx % 1024 === 0 && value[i] !== ((globalIdx / 1024) & 0xff)) pckValid = false;
    }
    pckTotal += value.byteLength;
  }
  out.pckBytes = pckTotal;
  out.pckValid = pckValid;

  // 5. Range (exact & open-ended)
  const rExact = await fetch("/data.txt", { headers: { Range: "bytes=3-7" } });
  out.rangeExact = { status: rExact.status, text: await rExact.text() };
  const rOpen = await fetch("/data.txt", { headers: { Range: "bytes=8-" } });
  out.rangeOpen = { status: rOpen.status, text: await rOpen.text() };

  // 6. Normal 404
  const r404 = await fetch("/does-not-exist.json");
  out.notFound = { status: r404.status, ok: r404.ok };

  // 7. XMLHttpRequest
  out.xhrJson = await new Promise((resolve) => {
    const x = new XMLHttpRequest();
    x.open("GET", "/info.json");
    x.responseType = "json";
    x.onload = () => resolve({ status: x.status, data: x.response });
    x.onerror = () => resolve({ error: true });
    x.send();
  });

  // 8. Classic Worker via importScripts(blob:)
  out.workerResult = await new Promise((resolve, reject) => {
    const w = new Worker("/worker.js");
    w.onmessage = (e) => { w.terminate(); resolve(e.data); };
    w.onerror = (e) => { w.terminate(); reject(new Error(e.message || "worker err")); };
    w.postMessage(21);
  });

  window.parent.postMessage({ __testDone: true, result: out }, "*");
})();
</script>
</body>
</html>`,
    },
    "godot.js": { type: "text/javascript; charset=utf-8", body: godotFiles["godot.js"] },
    "godot.audio.worklet.js": { type: "text/javascript; charset=utf-8", body: godotFiles["godot.audio.worklet.js"] },
    "godot.audio.position.worklet.js": { type: "text/javascript; charset=utf-8", body: godotFiles["godot.audio.position.worklet.js"] },
    "app.wasm": { type: "application/wasm", body: TINY_WASM },
    "game.pck": { type: "application/octet-stream", body: pckBuf },
    "data.txt": { type: "text/plain; charset=utf-8", body: "0123456789abcdef" },
    "info.json": { type: "application/json; charset=utf-8", body: '{"ok":true,"n":7}' },
    "worker.js": { type: "text/javascript; charset=utf-8", body: "self.onmessage = (e) => self.postMessage(e.data * 2);" },
  };

  const srv = await serveSandboxHost({
    sandboxHtml,
    sandboxOutDir: outDir,
    parentHtml: makeParentHarnessHtml(encodeFiles(files)),
  });
  t.after(() => srv.close());

  const browser = await pw.chromium.launch({
    executablePath: exe,
    headless: true,
    args: ["--no-sandbox", "--disable-gpu", "--autoplay-policy=no-user-gesture-required"],
  });
  t.after(() => browser.close());
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(e.message));

  // Track URL.revokeObjectURL calls inside the frame on pagehide.
  await page.addInitScript(() => {
    window.__revokedCount = 0;
    const orig = URL.revokeObjectURL.bind(URL);
    URL.revokeObjectURL = (u) => { window.__revokedCount += 1; return orig(u); };
  });

  await page.goto(srv.url, { waitUntil: "domcontentloaded" });
  const result = await page.evaluate(() => window.__done);

  assert.deepEqual(pageErrors, [], `unexpected page errors: ${pageErrors.join("; ")}`);
  assert.equal(result.godotEngineDefined, true);
  assert.deepEqual(result.godotMissingFeatures, []);
  assert.equal(result.worklet, "ok:1");
  assert.equal(result.posWorklet, "ok:1");
  assert.equal(result.wasmMime, "application/wasm");
  assert.equal(result.wasmAdd, 42);
  assert.equal(result.pckBytes, pckBuf.byteLength);
  assert.equal(result.pckValid, true);
  assert.deepEqual(result.rangeExact, { status: 206, text: "34567" });
  assert.deepEqual(result.rangeOpen, { status: 206, text: "89abcdef" });
  assert.deepEqual(result.notFound, { status: 404, ok: false });
  assert.deepEqual(result.xhrJson, { status: 200, data: { ok: true, n: 7 } });
  assert.equal(result.workerResult, 42);

  // Trigger pagehide inside the sandbox frame and confirm blobs are revoked.
  const frame = page.frames().find((fr) => fr !== page.mainFrame());
  assert.ok(frame);
  const revoked = await frame.evaluate(() => {
    window.dispatchEvent(new Event("pagehide"));
    return window.__revokedCount;
  });
  assert.ok(revoked >= 3, `expected created blob URLs to be revoked on pagehide, got ${revoked}`);

  // Zero build assets hit HTTP.
  const builtAssetFiles = readdirSync(join(outDir, "assets")).map((n) => `/assets/${n}`);
  const allowedHits = new Set(["/", "/try-sandbox", "/favicon.ico", ...builtAssetFiles]);
  for (const hit of srv.httpHits) {
    assert.ok(allowedHits.has(hit), `unexpected HTTP hit from sandboxed build: ${hit}`);
  }
});

test("real Chromium: /try-sandbox fails closed on non-null origin and preserves importmap/json/shader scripts", { timeout: 90_000 }, async (t) => {
  const pw = resolvePlaywright({ npx: false });
  const exe = findBrowser();
  assert.ok(pw && exe, `Playwright/Chromium required (no skip allowed): pw=${!!pw} exe=${exe}`);

  mkdirSync(TMP_ROOT, { recursive: true });
  const tmpDir = mkdtempSync(join(TMP_ROOT, "sandbox-hardening-"));
  const outDir = join(tmpDir, "dist");
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));

  const sandboxHtml = await buildTrySandboxBundle(outDir);
  const files = {
    "index.html": {
      type: "text/html; charset=utf-8",
      body: `<!doctype html><html><head><meta charset="utf-8">
        <script type="importmap">{"imports":{"my-alias":"./assets/helper.js"}}</script>
        <script type="application/json" id="cfg-data">{"answer":42}</script>
        <script type="x-shader/x-vertex" id="vert-src">attribute vec2 p;</script>
        <script type="x-shader/x-fragment" id="frag-src">void main(){}</script>
      </head><body>
        <script>
          window.parent.postMessage({
            __testDone: true,
            result: {
              cfgType: document.getElementById("cfg-data")?.getAttribute("type"),
              cfgParsed: JSON.parse(document.getElementById("cfg-data")?.textContent || "{}"),
              vertType: document.getElementById("vert-src")?.getAttribute("type"),
              vertText: document.getElementById("vert-src")?.textContent?.trim(),
              fragType: document.getElementById("frag-src")?.getAttribute("type"),
              fragText: document.getElementById("frag-src")?.textContent?.trim(),
              mapType: document.querySelector('script[type="importmap"]')?.getAttribute("type"),
            },
          }, "*");
        </script>
      </body></html>`,
    },
    "assets/helper.js": {
      type: "text/javascript; charset=utf-8",
      body: `export const ok = true;`,
    },
  };
  const parentHtml = makeParentHarnessHtml(encodeFiles(files));
  const srv = await serveSandboxHost({ sandboxHtml, sandboxOutDir: outDir, parentHtml });
  t.after(() => srv.close());

  const browser = await pw.chromium.launch({ executablePath: exe, headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const pageErrors = [];
  page.on("pageerror", (e) => pageErrors.push(e.message));

  // 1. Inside opaque sandbox: importmap, application/json, and x-shader/* keep their type and are not executed as JS.
  await page.goto(srv.url, { waitUntil: "load" });
  const dataCheck = await page.evaluate(() => Promise.race([
    window.__done,
    new Promise((_, rej) => setTimeout(() => rej(new Error("timed out waiting for __done")), 15_000)),
  ]));
  assert.deepEqual(pageErrors, [], `non-JS inline scripts must not throw JS errors: ${pageErrors.join("; ")}`);
  assert.equal(dataCheck.cfgType, "application/json");
  assert.deepEqual(dataCheck.cfgParsed, { answer: 42 });
  assert.equal(dataCheck.vertType, "x-shader/x-vertex");
  assert.equal(dataCheck.vertText, "attribute vec2 p;");
  assert.equal(dataCheck.fragType, "x-shader/x-fragment");
  assert.equal(dataCheck.fragText, "void main(){}");
  assert.equal(dataCheck.mapType, "importmap");

  // 2. Directly on a normal origin (without sandbox CSP): /try-sandbox must fail closed and ignore init port.
  const normalPage = await browser.newPage();
  const normalHtml = readFileSync(join(outDir, "try-sandbox.html"), "utf8");
  const normalSrv = createServer((req, res) => {
    const u = (req.url || "/").split("?")[0];
    if (u === "/try-sandbox") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(normalHtml);
      return;
    }
    if (u.startsWith("/assets/")) {
      const f = join(outDir, u.slice(1));
      if (existsSync(f)) {
        res.writeHead(200, { "content-type": "text/javascript; charset=utf-8" });
        res.end(readFileSync(f));
        return;
      }
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => normalSrv.listen(0, "127.0.0.1", r));
  try {
    const np = normalSrv.address().port;
    await normalPage.goto(`http://127.0.0.1:${np}/try-sandbox`, { waitUntil: "load" });
    const gotReply = await normalPage.evaluate(async () => {
      if (self.origin === "null") return "was-null";
      const ch = new MessageChannel();
      let replied = false;
      ch.port1.onmessage = () => { replied = true; };
      ch.port1.start();
      window.postMessage({ vsTryRelayInit: 1 }, "*", [ch.port2]);
      await new Promise((r) => setTimeout(r, 150));
      return replied;
    });
    assert.equal(gotReply, false, "try-sandbox must fail closed and ignore init on non-null origin");
  } finally {
    await normalPage.close();
    await new Promise((r) => normalSrv.close(r));
  }
});

test("createTryRelayBridge reports stream/fetch/timeout errors via onError, ignores caller abort and 404, and keeps totalBytes accurate", async () => {
  const target = makeFakeTargetWindow();
  const errors = [];
  const progress = [];
  const bridge = createTryRelayBridge({
    targetWindow: target,
    onProgress: (p) => progress.push(p),
    onError: (e) => errors.push(e),
    limits: { idleStreamTimeoutMs: 60, requestTimeoutMs: 60 },
    fetcher: async (path, opts) => {
      if (path === "opt-404.json") {
        return { status: 404, headers: { "content-length": "9" }, body: streamFromBytes(new Uint8Array(9)) };
      }
      if (path === "mid-drop.wasm") {
        let sent = false;
        return {
          status: 200,
          headers: { "content-length": "2048" },
          body: new ReadableStream({
            pull(ctrl) {
              if (!sent) {
                sent = true;
                ctrl.enqueue(new Uint8Array(512));
                opts?.onProgress?.(512, 2048);
                return;
              }
              ctrl.error(new Error("relay closed mid-stream"));
            },
          }),
        };
      }
      if (path === "fetch-fail.wasm") {
        throw new TypeError("Failed to fetch");
      }
      if (path === "abort-me.wasm") {
        return {
          status: 200,
          headers: { "content-length": "4096" },
          body: new ReadableStream({
            pull() {
              return new Promise(() => {});
            },
          }),
        };
      }
      if (path === "timeout-me.wasm") {
        return new Promise(() => {});
      }
      throw new Error(`unexpected ${path}`);
    },
  });

  const port = target.sent[0].port;
  const client = makePortClient(port);

  try {
    // 1. 404 does NOT trigger onError and does NOT inflate totalBytes.
    port.postMessage({ op: "req", id: 1, method: "GET", path: "opt-404.json" });
    const r404 = await client.next();
    assert.equal(r404.status, 404);
    assert.equal(errors.length, 0);
    assert.equal(bridge.getStats().totalBytes, null);
    port.postMessage({ op: "abort", id: 1 });
    await new Promise((r) => setTimeout(r, 10));

    // 2. Mid-stream error triggers onError(kind: "stream", status: 502).
    port.postMessage({ op: "req", id: 2, method: "GET", path: "mid-drop.wasm" });
    const rMid = await client.next();
    assert.equal(rMid.op, "res");
    port.postMessage({ op: "pull", id: 2, bytes: 1024 });
    const c1 = await client.next();
    assert.equal(c1.op, "chunk");
    port.postMessage({ op: "ack", id: 2, bytes: c1.buf.byteLength });
    port.postMessage({ op: "pull", id: 2, bytes: 1024 });
    const eMid = await client.next();
    assert.equal(eMid.op, "err");
    assert.equal(eMid.status, 502);
    assert.equal(errors.length, 1);
    assert.equal(errors[0].kind, "stream");
    assert.equal(errors[0].path, "mid-drop.wasm");

    // 3. Fetch rejection triggers onError(kind: "fetch", status: 502).
    port.postMessage({ op: "req", id: 3, method: "GET", path: "fetch-fail.wasm" });
    const eFetch = await client.next();
    assert.equal(eFetch.op, "err");
    assert.equal(errors.length, 2);
    assert.equal(errors[1].kind, "fetch");
    assert.equal(errors[1].path, "fetch-fail.wasm");

    // 4. Caller abort does NOT trigger onError and subtracts unreceived bytes from totalBytes.
    const beforeAbortTotal = bridge.getStats().totalBytes;
    port.postMessage({ op: "req", id: 4, method: "GET", path: "abort-me.wasm" });
    const rAbort = await client.next();
    assert.equal(rAbort.op, "res");
    assert.equal(bridge.getStats().totalBytes, beforeAbortTotal + 4096);
    port.postMessage({ op: "abort", id: 4 });
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(errors.length, 2, "caller abort must not emit onError");
    assert.equal(bridge.getStats().totalBytes, beforeAbortTotal, "caller abort subtracts remaining bytes");

    // 5. Timeout triggers onError(kind: "timeout", status: 504).
    port.postMessage({ op: "req", id: 5, method: "GET", path: "timeout-me.wasm" });
    const eTimeout = await client.next(1000);
    assert.equal(eTimeout.op, "err");
    assert.equal(eTimeout.status, 504);
    assert.equal(errors.length, 3);
    assert.equal(errors[2].kind, "timeout");
    assert.equal(errors[2].path, "timeout-me.wasm");
  } finally {
    bridge.destroy();
    port.close();
  }
});

test("L4: tryRelayBridge enforces per-mount byte cap, per-path large-asset repeat cap, and request-rate cap", async () => {
  assert.equal(DEFAULT_BRIDGE_LIMITS.maxSessionBytes, 512 * 1024 * 1024);
  assert.equal(DEFAULT_BRIDGE_LIMITS.maxRequestsPerMinute, 600);
  assert.equal(DEFAULT_BRIDGE_LIMITS.maxLargeAssetRepeats, 4);
  assert.equal(DEFAULT_BRIDGE_LIMITS.largeAssetThresholdBytes, 1024 * 1024);

  // 1. Per-mount maxSessionBytes stops all active downloads and rejects subsequent requests with 429.
  {
    const target = makeFakeTargetWindow();
    const errors = [];
    let fetchCalls = 0;
    const chunk = new Uint8Array(1024);
    const bridge = createTryRelayBridge({
      targetWindow: target,
      onError: (e) => errors.push(e),
      limits: {
        maxSessionBytes: 2500,
        maxLargeAssetRepeats: 100,
        maxRequestsPerMinute: 100,
      },
      fetcher: async () => {
        fetchCalls += 1;
        return {
          status: 200,
          headers: { "content-length": String(chunk.byteLength) },
          body: streamFromBytes(chunk),
        };
      },
    });
    const port = target.sent[0].port;
    const events = [];
    port.onmessage = (ev) => {
      const m = ev.data;
      events.push(m);
      if (m.op === "res" && m.hasBody) port.postMessage({ op: "pull", id: m.id, bytes: 4096 });
      else if (m.op === "chunk") port.postMessage({ op: "ack", id: m.id, bytes: m.buf.byteLength });
    };
    port.start();

    port.postMessage({ op: "req", id: 1, method: "GET", path: "a.bin" });
    port.postMessage({ op: "req", id: 2, method: "GET", path: "b.bin" });
    port.postMessage({ op: "req", id: 3, method: "GET", path: "c.bin" });
    const deadline = Date.now() + 2000;
    while (!events.some((e) => e.op === "err" && e.status === 429) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(events.some((e) => e.op === "err" && e.status === 429), "expected 429 when session byte budget exceeded");
    assert.ok(errors.some((e) => e.kind === "limit" && e.status === 429), "expected onError kind=limit");

    const callsBeforeBlocked = fetchCalls;
    port.postMessage({ op: "req", id: 4, method: "GET", path: "d.bin" });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(fetchCalls, callsBeforeBlocked, "subsequent request after budget trip must not invoke fetcher");
    assert.ok(events.some((e) => e.op === "err" && e.id === 4 && e.status === 429));
    bridge.destroy();
    port.close();
  }

  // 2. Per-path maxLargeAssetRepeats blocks repeated downloads of a large file while leaving other paths working.
  {
    const target = makeFakeTargetWindow();
    const errors = [];
    const big = new Uint8Array(1024);
    const small = new Uint8Array(256);
    const calls = new Map();
    const bridge = createTryRelayBridge({
      targetWindow: target,
      onError: (e) => errors.push(e),
      limits: {
        maxSessionBytes: 100_000,
        largeAssetThresholdBytes: 1024,
        maxLargeAssetRepeats: 2,
        maxRequestsPerMinute: 100,
      },
      fetcher: async (path) => {
        calls.set(path, (calls.get(path) ?? 0) + 1);
        const body = path === "big.pck" ? big : small;
        return {
          status: 200,
          headers: { "content-length": String(body.byteLength) },
          body: streamFromBytes(body),
        };
      },
    });
    const port = target.sent[0].port;
    const outcomes = new Map();
    port.onmessage = (ev) => {
      const m = ev.data;
      if (m.op === "res" && m.hasBody) port.postMessage({ op: "pull", id: m.id, bytes: 4096 });
      else if (m.op === "chunk") port.postMessage({ op: "ack", id: m.id, bytes: m.buf.byteLength });
      else if (m.op === "end") outcomes.set(m.id, "end");
      else if (m.op === "err") outcomes.set(m.id, m.status);
    };
    port.start();

    const waitOutcome = async (id) => {
      const deadline = Date.now() + 2000;
      while (!outcomes.has(id) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
      return outcomes.get(id);
    };

    // First two downloads of big.pck succeed (2 * 1024 == 2 * maxLargeAssetRepeats).
    port.postMessage({ op: "req", id: 1, method: "GET", path: "big.pck" });
    assert.equal(await waitOutcome(1), "end");
    port.postMessage({ op: "req", id: 2, method: "GET", path: "big.pck" });
    assert.equal(await waitOutcome(2), "end");

    // Third download exceeds 2x and fails with 429; fourth is rejected before invoking fetcher.
    port.postMessage({ op: "req", id: 3, method: "GET", path: "big.pck" });
    assert.equal(await waitOutcome(3), 429);
    const bigCallsAfterTrip = calls.get("big.pck");
    port.postMessage({ op: "req", id: 4, method: "GET", path: "big.pck" });
    assert.equal(await waitOutcome(4), 429);
    assert.equal(calls.get("big.pck"), bigCallsAfterTrip, "blocked path must not call fetcher again");

    // Small file repeated 3x still succeeds because it is below largeAssetThresholdBytes.
    for (let i = 10; i <= 12; i += 1) {
      port.postMessage({ op: "req", id: i, method: "GET", path: "small.json" });
      assert.equal(await waitOutcome(i), "end");
    }
    assert.ok(errors.some((e) => e.kind === "limit" && e.path === "big.pck"));
    bridge.destroy();
    port.close();
  }

  // 3. M1: Per-mount maxRequestsPerMinute queues over-limit requests (no immediate 429),
  //    drains them cleanly when the rolling window opens, and returns 429 only on queue overflow.
  {
    const target = makeFakeTargetWindow();
    let fetchCalls = 0;
    const bridge = createTryRelayBridge({
      targetWindow: target,
      limits: {
        maxRequestsPerMinute: 3,
        rateWindowMs: 80,
        maxPendingRequests: 2,
        maxSessionBytes: 100_000,
      },
      fetcher: async () => {
        fetchCalls += 1;
        return { status: 200, headers: { "content-length": "2" }, body: streamFromBytes(new Uint8Array([1, 2])) };
      },
    });
    const port = target.sent[0].port;
    const outcomes = new Map();
    port.onmessage = (ev) => {
      const m = ev.data;
      if (m.op === "res" && m.hasBody) port.postMessage({ op: "pull", id: m.id, bytes: 64 });
      else if (m.op === "chunk") port.postMessage({ op: "ack", id: m.id, bytes: m.buf.byteLength });
      else if (m.op === "end") outcomes.set(m.id, "end");
      else if (m.op === "err") outcomes.set(m.id, m.status);
    };
    port.start();

    for (let id = 1; id <= 6; id += 1) {
      port.postMessage({ op: "req", id, method: "GET", path: `f-${id}.txt` });
    }
    // Wait for first 3 to complete and overflow #6 to fail immediately.
    const immediateDeadline = Date.now() + 2000;
    while ((!outcomes.has(1) || !outcomes.has(2) || !outcomes.has(3) || !outcomes.has(6)) && Date.now() < immediateDeadline) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.equal(outcomes.get(1), "end");
    assert.equal(outcomes.get(2), "end");
    assert.equal(outcomes.get(3), "end");
    assert.equal(outcomes.get(4), undefined, "request 4 must be queued, not 429");
    assert.equal(outcomes.get(5), undefined, "request 5 must be queued, not 429");
    assert.equal(outcomes.get(6), 429, "overflow past maxPendingRequests must return 429");
    assert.equal(bridge.getStats().pendingRequests, 2);
    assert.equal(fetchCalls, 3);

    // After the rolling window opens, queued requests 4 and 5 drain automatically without 429.
    const drainDeadline = Date.now() + 2000;
    while ((!outcomes.has(4) || !outcomes.has(5)) && Date.now() < drainDeadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(outcomes.get(4), "end");
    assert.equal(outcomes.get(5), "end");
    assert.equal(fetchCalls, 5);
    assert.equal(bridge.getStats().pendingRequests, 0);
    bridge.destroy();
    port.close();
  }
});

test("Hub828 L1: computeMaxSessionBytes scales with build size (512 MiB floor, 4x, 4 GiB ceiling)", async () => {
  assert.equal(computeMaxSessionBytes(null), MIN_SESSION_BYTES_CAP);
  assert.equal(computeMaxSessionBytes(0), MIN_SESSION_BYTES_CAP);
  assert.equal(computeMaxSessionBytes(10 * 1024 * 1024), MIN_SESSION_BYTES_CAP);
  assert.equal(computeMaxSessionBytes(200 * 1024 * 1024), 800 * 1024 * 1024);
  assert.equal(computeMaxSessionBytes(2 * 1024 * 1024 * 1024), MAX_SESSION_BYTES_CAP);

  // Explicit small maxSessionBytes override stays enforced verbatim.
  const target = makeFakeTargetWindow();
  const bridge = createTryRelayBridge({
    targetWindow: target,
    buildSizeBytes: 200 * 1024 * 1024,
    limits: { maxSessionBytes: 100 },
    fetcher: async () => ({
      status: 200,
      headers: { "content-length": "256" },
      body: streamFromBytes(new Uint8Array(256)),
    }),
  });
  const port = target.sent[0].port;
  const outcomes = new Map();
  port.onmessage = (ev) => {
    const m = ev.data;
    if (m.op === "res" && m.hasBody) port.postMessage({ op: "pull", id: m.id, bytes: 1024 });
    else if (m.op === "chunk") port.postMessage({ op: "ack", id: m.id, bytes: m.buf.byteLength });
    else if (m.op === "err") outcomes.set(m.id, m.status);
  };
  port.start();
  port.postMessage({ op: "req", id: 1, method: "GET", path: "a.bin" });
  const deadline = Date.now() + 2000;
  while (!outcomes.has(1) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
  assert.equal(outcomes.get(1), 429);
  bridge.destroy();
  port.close();
});

test("Hub828 L2: relayAssetRepeatKey strips query/fragment cache-busters (including encoded %3f/%23)", async () => {
  assert.equal(relayAssetRepeatKey(""), "index.html");
  assert.equal(relayAssetRepeatKey("big.pck?t=1"), "big.pck");
  assert.equal(relayAssetRepeatKey("big.pck?t=2&v=3"), "big.pck");
  assert.equal(relayAssetRepeatKey("big.pck%3ft=1"), "big.pck");
  assert.equal(relayAssetRepeatKey("big.pck%253ft=2"), "big.pck");
  assert.equal(relayAssetRepeatKey("big.pck#frag"), "big.pck");
  assert.equal(relayAssetRepeatKey("big.pck%23frag"), "big.pck");

  // Bridge repeat cap must treat encoded cache-buster variants as the same file.
  const target = makeFakeTargetWindow();
  const big = new Uint8Array(1024);
  let calls = 0;
  const bridge = createTryRelayBridge({
    targetWindow: target,
    limits: {
      maxSessionBytes: 100_000,
      largeAssetThresholdBytes: 1024,
      maxLargeAssetRepeats: 2,
      maxRequestsPerMinute: 100,
    },
    fetcher: async () => {
      calls += 1;
      return { status: 200, headers: { "content-length": String(big.byteLength) }, body: streamFromBytes(big) };
    },
  });
  const port = target.sent[0].port;
  const outcomes = new Map();
  port.onmessage = (ev) => {
    const m = ev.data;
    if (m.op === "res" && m.hasBody) port.postMessage({ op: "pull", id: m.id, bytes: 4096 });
    else if (m.op === "chunk") port.postMessage({ op: "ack", id: m.id, bytes: m.buf.byteLength });
    else if (m.op === "end") outcomes.set(m.id, "end");
    else if (m.op === "err") outcomes.set(m.id, m.status);
  };
  port.start();

  const waitOutcome = async (id) => {
    const deadline = Date.now() + 2000;
    while (!outcomes.has(id) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
    return outcomes.get(id);
  };

  port.postMessage({ op: "req", id: 1, method: "GET", path: "big.pck%3ft=1" });
  assert.equal(await waitOutcome(1), "end");
  port.postMessage({ op: "req", id: 2, method: "GET", path: "big.pck%3ft=2" });
  assert.equal(await waitOutcome(2), "end");
  port.postMessage({ op: "req", id: 3, method: "GET", path: "big.pck%3ft=3" });
  assert.equal(await waitOutcome(3), 429);
  const callsAfterTrip = calls;
  port.postMessage({ op: "req", id: 4, method: "GET", path: "big.pck" });
  assert.equal(await waitOutcome(4), 429);
  assert.equal(calls, callsAfterTrip, "bare path must also be blocked after cache-busted repeat trip");

  bridge.destroy();
  port.close();
});
