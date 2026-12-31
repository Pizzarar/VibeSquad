import "./setup/hermetic.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseClaudeRateLimit } from "../runner/limits.mjs";
import { maskCommandSecrets } from "../runner/mask-cmd.mjs";
import { readLaneCodes } from "../server/providers-catalog.mjs";
import { beginSpinOffStart, endSpinOffStart, isSpinOffRunning, subscribeSpinOff, spinOffVersion } from "../src/pins.ts";

test("C1: Claude skips invalid resetsAt (1/true) and converts real epoch seconds", () => {
  const mk = (resetsAt) => parseClaudeRateLimit({ rate_limit_info: { rateLimitType: "five_hour", utilization: 0.5, resetsAt } });
  assert.deepEqual(mk(1), []);
  assert.deepEqual(mk(true), []);
  assert.equal(mk(1_800_000_000)[0].resetsAt, new Date(1_800_000_000_000).toISOString());
});

test("C2: URL creds glued to a short flag are masked; normal URLs unchanged", () => {
  assert.equal(maskCommandSecrets("curl -xhttp://u:pw@proxy x"), "curl -xhttp://***@proxy x");
  assert.equal(maskCommandSecrets("pip -ihttps://u:pw@idx/simple"), "pip -ihttps://***@idx/simple");
  assert.equal(maskCommandSecrets("curl https://u:pw@h/p"), "curl https://***@h/p");
  assert.equal(maskCommandSecrets("curl https://example.com/a@b"), "curl https://example.com/a@b");
  assert.equal(maskCommandSecrets("echo abchttp://u:pw@h"), "echo abchttp://***@h"); // whole token is a scheme: masked
});

test("C3: readLaneCodes maps aliases (array/string, case/space) to canonical lane id", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "vs-lanecodes-"));
  fs.writeFileSync(path.join(home, "teams.json"), JSON.stringify({ teams: [{ id: "t", lanes: [
    { id: "bug-chaser", code: "bug", aliases: ["BugC", " bc "] },
    { id: "other", code: "oth", aliases: "oldo, Old2" },
    { id: "bad", aliases: [null, 5] },
  ] }] }));
  const m = readLaneCodes(home);
  assert.equal(m.get("bugc"), "bug-chaser");
  assert.equal(m.get("bc"), "bug-chaser");
  assert.equal(m.get("bug"), "bug-chaser");
  assert.equal(m.get("oldo"), "other");
  assert.equal(m.get("old2"), "other");
  assert.equal(m.byTeam.get("t").get("bugc"), "bug-chaser");
});

test("C4: isSpinOffRunning stays busy during the awaited Buddy-start phase and notifies subscribers", () => {
  const key = "offer-1599";
  let hits = 0;
  const unsub = subscribeSpinOff(() => hits++);
  const v0 = spinOffVersion();
  assert.equal(isSpinOffRunning(key), false);
  assert.equal(beginSpinOffStart(key), true);
  assert.equal(beginSpinOffStart(key), false);
  assert.equal(isSpinOffRunning(key), true);
  endSpinOffStart(key);
  assert.equal(isSpinOffRunning(key), false);
  assert.equal(hits, 2);
  assert.ok(spinOffVersion() > v0);
  unsub();
});
