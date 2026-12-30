import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { withBrowserSession } from "../scripts/ui-overlap/env.mjs";

function fixture(t, newPage, { onContextClose } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "browser-startup-"));
  const lock = path.join(dir, "slot-0.lock");
  const oldDir = process.env.VS_BROWSER_SLOTS_DIR;
  const oldCount = process.env.VS_BROWSER_SLOTS;
  process.env.VS_BROWSER_SLOTS_DIR = dir;
  process.env.VS_BROWSER_SLOTS = "1";
  t.after(() => {
    if (oldDir === undefined) delete process.env.VS_BROWSER_SLOTS_DIR;
    else process.env.VS_BROWSER_SLOTS_DIR = oldDir;
    if (oldCount === undefined) delete process.env.VS_BROWSER_SLOTS;
    else process.env.VS_BROWSER_SLOTS = oldCount;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const warnings = t.mock.method(console, "warn", () => {});
  const events = [];
  const tokens = [];
  const timings = [];
  const chromium = {
    name: () => "chromium",
    async launch() {
      tokens.push(JSON.parse(fs.readFileSync(lock, "utf8")).token);
      const attempt = tokens.length;
      events.push(`launch ${attempt}`);
      return {
        async close() { events.push(`browser.close ${attempt}`); },
        async newContext() {
          events.push(`newContext ${attempt}`);
          return {
            async close() {
              assert.equal(JSON.parse(fs.readFileSync(lock, "utf8")).token, tokens[attempt - 1]);
              events.push(`context.close ${attempt}`);
              timings.push(Math.round(performance.now() - started));
              onContextClose?.();
            },
            async newPage() {
              events.push(`newPage ${attempt}`);
              return newPage(attempt);
            },
          };
        },
      };
    },
  };
  const started = performance.now();
  const session = (fn, options = {}) => withBrowserSession({
    chromium,
    exe: process.execPath,
    ensure: false,
    serve: false,
    stepTimeoutMs: 65,
    closeTimeoutMs: 100,
    workTimeoutMs: 2_000,
    signal: t.signal,
    ...options,
  }, fn);
  return { session, warnings, events, timings, tokens, lock };
}

const openOptions = { label: "startup-probe", routes: false, url: null };
const hang = () => new Promise(() => {});
function playwrightPageTimeout() {
  const error = new Error("context.newPage: Timeout 30000ms exceeded.");
  error.name = "TimeoutError";
  return error;
}

test("a hung first newPage retries once on a fresh browser and slot", async (t) => {
  const fx = fixture(t, attempt => attempt === 1 ? hang() : {});
  try {
    await fx.session(async ({ openPage }) => {
      fx.events.push("body entered");
      await openPage(openOptions);
      fx.events.push("test work");
    });
  } finally {
    t.diagnostic(`${fx.events.join(" → ")}; context closed at ${fx.timings.join(", ")}ms`);
  }
  assert.deepEqual(fx.events, [
    "launch 1", "body entered", "newContext 1", "newPage 1", "context.close 1", "browser.close 1",
    "launch 2", "newContext 2", "newPage 2", "test work", "browser.close 2",
  ]);
  assert.notEqual(fx.tokens[0], fx.tokens[1]);
  assert.equal(fs.existsSync(fx.lock), false);
  assert.equal(fx.warnings.mock.callCount(), 1);
  assert.match(fx.warnings.mock.calls[0].arguments.join(" "), /slot 0.*\d+ms/s);
});

test("persistent startup failure retains the native first message, stack, timing and slot", async (t) => {
  const first = playwrightPageTimeout();
  const second = new Error("replacement browser also failed to open a page");
  const fx = fixture(t, attempt => { throw attempt === 1 ? first : second; });
  await assert.rejects(
    fx.session(({ openPage }) => openPage(openOptions)),
    err => {
      assert.deepEqual(err.errors, [first, second]);
      assert.match(err.message, /First page startup failure: slot 0, context\.newPage elapsed \d+ms/);
      assert.ok(err.message.includes(first.stack));
      assert.ok(err.message.includes(second.message));
      return true;
    },
  );
  assert.deepEqual(fx.events, [
    "launch 1", "newContext 1", "newPage 1", "context.close 1", "browser.close 1",
    "launch 2", "newContext 2", "newPage 2", "context.close 2", "browser.close 2",
  ]);
  assert.equal(fs.existsSync(fx.lock), false);
  assert.equal(fx.warnings.mock.callCount(), 1);
});

test("abort during the first newPage releases its slot without trying again", async (t) => {
  const abort = new AbortController();
  const fx = fixture(t, () => {
    abort.abort(new Error("fixture aborted"));
    return hang();
  });
  await assert.rejects(
    fx.session(({ openPage }) => openPage(openOptions), { signal: abort.signal }),
    /context\.newPage aborted \(fixture aborted\)/,
  );
  assert.equal(fx.tokens.length, 1);
  assert.equal(fx.warnings.mock.callCount(), 0);
  assert.equal(fs.existsSync(fx.lock), false);
});

test("abort during first context.close reports the page timeout once and skips the retry", async (t) => {
  const abort = new AbortController();
  const first = playwrightPageTimeout();
  const fx = fixture(t, () => { throw first; }, {
    onContextClose: () => abort.abort(new Error("fixture aborted during context.close")),
  });
  await assert.rejects(
    fx.session(({ openPage }) => openPage(openOptions), { signal: abort.signal }),
    err => {
      assert.ok(err instanceof AggregateError);
      assert.equal(err.errors.length, 1);
      assert.equal(err.errors[0], first);
      assert.match(err.message, /First page startup failure: slot 0, context\.newPage elapsed \d+ms/);
      return true;
    },
  );
  assert.deepEqual(fx.events, ["launch 1", "newContext 1", "newPage 1", "context.close 1", "browser.close 1"]);
  assert.equal(fx.warnings.mock.callCount(), 0);
  assert.equal(fs.existsSync(fx.lock), false);
});

for (const [label, runWork] of [
  ["reading the browser getter", session => session.browser],
  ["calling step directly", session => session.step("test work", () => {})],
]) {
  test(`newPage is not retried after ${label}`, async (t) => {
    const first = playwrightPageTimeout();
    const fx = fixture(t, () => { throw first; });
    await assert.rejects(fx.session(async session => {
      await runWork(session);
      await session.openPage(openOptions);
    }), err => err === first);
    assert.deepEqual(fx.events, ["launch 1", "newContext 1", "newPage 1", "context.close 1", "browser.close 1"]);
    assert.equal(fx.warnings.mock.callCount(), 0);
    assert.equal(fs.existsSync(fx.lock), false);
  });
}

test("a replacement newPage shares the original session deadline", async (t) => {
  const first = playwrightPageTimeout();
  const fx = fixture(t, attempt => {
    if (attempt === 1) throw first;
    return hang();
  });
  await assert.rejects(
    fx.session(({ openPage }) => openPage(openOptions), { stepTimeoutMs: 5_000, workTimeoutMs: 300 }),
    err => {
      assert.match(err.message, /browser session timed out after 300ms/);
      assert.ok(err.message.includes(first.stack));
      return true;
    },
  );
  assert.equal(fx.tokens.length, 2);
  assert.equal(fx.warnings.mock.callCount(), 1);
  assert.equal(fs.existsSync(fx.lock), false);
});

test("newPage is not retried after the first page was returned to the test", async (t) => {
  let calls = 0;
  const fx = fixture(t, () => {
    if (calls++ === 0) return {};
    throw playwrightPageTimeout();
  });
  await assert.rejects(fx.session(async ({ openPage }) => {
    await openPage(openOptions);
    fx.events.push("test work");
    await openPage(openOptions);
  }), /context\.newPage: Timeout 30000ms exceeded/);
  assert.equal(fx.tokens.length, 1);
  assert.equal(fx.events.filter(event => event === "test work").length, 1);
  assert.equal(fx.warnings.mock.callCount(), 0);
  assert.equal(fs.existsSync(fx.lock), false);
});

test("a navigation timeout never triggers a startup retry", async (t) => {
  const fx = fixture(t, () => ({
    goto() { return hang(); },
  }));
  await assert.rejects(
    fx.session(({ openPage }) => openPage({ ...openOptions, url: "about:blank" })),
    /page\.goto timed out after 65ms/,
  );
  assert.equal(fx.tokens.length, 1);
  assert.equal(fx.warnings.mock.callCount(), 0);
  assert.equal(fs.existsSync(fx.lock), false);
});
