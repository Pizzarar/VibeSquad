import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { withComposerPage } from "./helpers/composer-browser.mjs";

const options = { label: "composer", defaultTimeout: 20 };
const page = {};
const session = (close) => ({ openPage: async () => ({ page, context: { close } }) });

test("withComposerPage returns the callback result and closes the context", async (t) => {
  const close = t.mock.fn();
  const result = await withComposerPage(session(close), options, (openedPage) => openedPage);
  assert.equal(result, page);
  assert.equal(close.mock.callCount(), 1);
});

test("withComposerPage preserves the callback error when context.close throws", async (t) => {
  const runError = new Error("browser crashed");
  const close = t.mock.fn(() => { throw new Error("context already closed"); });
  await assert.rejects(withComposerPage(session(close), options, async () => { throw runError; }),
    (error) => error === runError);
  assert.equal(close.mock.callCount(), 1);
});

test("withComposerPage preserves the callback rejection when context.close times out", async () => {
  await assert.rejects(withComposerPage(session(() => new Promise(() => {})), options, () => Promise.reject(undefined)),
    (error) => error === undefined);
});

test("withComposerPage surfaces a cleanup failure after the callback succeeds", async () => {
  const closeError = new Error("could not close context");
  await assert.rejects(withComposerPage(session(() => Promise.reject(closeError)), options, () => page),
    (error) => error === closeError);
});
