import assert from "node:assert/strict";
import test from "node:test";
import { isTrustedWindowMessage } from "../src/trustedMessage.ts";

const own = "https://vs.example:4173";
test("window messages: only same origin passes", () => {
  assert.equal(isTrustedWindowMessage({ origin: own }, own), true);
  assert.equal(isTrustedWindowMessage({ origin: "null" }, own), false, "sandboxed mock frame");
  assert.equal(isTrustedWindowMessage({ origin: "https://evil.example" }, own), false);
  assert.equal(isTrustedWindowMessage({ origin: "" }, own), false);
  assert.equal(isTrustedWindowMessage({ origin: "http://vs.example:4173" }, own), false, "scheme differs");
});
test("App wires the guard only on the window listener; service-worker path stays unguarded", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  assert.match(src, /navigator\.serviceWorker\?\.addEventListener\("message", onSwMessage\)/);
  assert.match(src, /window\.addEventListener\("message", onWindowMessage\)/);
  assert.doesNotMatch(src, /window\.addEventListener\("message", onSwMessage\)/);
  assert.match(src, /isTrustedWindowMessage\(event, location\.origin\)/);
});
