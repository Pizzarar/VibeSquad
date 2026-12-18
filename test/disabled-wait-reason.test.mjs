// disabled-wait-reason: a providers.disabled family is not a quota wait (no reset), the text says what to do.
import test from "node:test";
import assert from "node:assert/strict";
import { GROK_SUB_POOL, OPENCODE_GO_POOL } from "../server/provider-registry.mjs";
import { formatReviewWaits, splitDisabledWaits } from "../server/review-writer.mjs";

test("splitDisabledWaits separates disabled from capped, order kept", () => {
  const r = splitDisabledWaits(["claude", "opencode", "antigravity-cli"], { disabledProviders: ["claude"] });
  assert.deepEqual(r, { waitingOn: ["opencode", "antigravity-cli"], disabledOn: ["claude"] });
  assert.deepEqual(splitDisabledWaits(["opencode"], { disabledProviders: [] }), { waitingOn: ["opencode"], disabledOn: [] });
});

test("a disabled model family covers its hosted route without disabling the runner", () => {
  assert.deepEqual(splitDisabledWaits(["agy-claude", "antigravity-cli"], { disabledProviders: ["claude"] }), {
    waitingOn: ["antigravity-cli"], disabledOn: ["agy-claude"],
  });
});

test("only-disabled wait says so and says what to do", () => {
  const t = formatReviewWaits({ writer: ["gemini"], waitingOn: [], disabledOn: ["claude"] });
  assert.match(t, /claude disabled \(providers\.disabled, not a quota cap\)/);
  assert.match(t, /waiting will not help/);
  assert.match(t, /re-enable claude in Settings or add a provider/);
  assert.doesNotMatch(t, /claude capped|cap clears/);
});

test("mixed wait keeps the cap hint and adds the disabled fix", () => {
  const t = formatReviewWaits({ writer: ["gemini"], waitingOn: ["opencode"], disabledOn: ["claude"], resets: { opencode: "2026-12-12T00:00:00.000Z" } });
  assert.match(t, /opencode capped until 2026-12-12/);
  assert.match(t, /claude disabled/);
  assert.match(t, /retry the Review spawn after 2026-12-12.*re-enable claude in Settings/);
});

test("no disabled: text unchanged", () => {
  assert.equal(formatReviewWaits({ writer: ["gemini"], waitingOn: ["opencode"] }),
    "review waits: opencode capped (no reset time known); the same family reviews its own work only when every other review family is capped (writer=gemini; profiles.mjs Review rule). No same-family substitute; retry the Review spawn once a family's cap clears (`vs cap list`).");
});

test("roleSpawnProfile reads providers.disabled from the passed profilesPath, not the default file", async () => {
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { roleSpawnProfile } = await import("../server/spawn-route.mjs");
  const base = process.env.VS_TEST_TMPDIR || process.env.TMPDIR || (await import("node:os")).tmpdir();
  const dir = mkdtempSync(join(base, "dwr-"));
  const pp = join(dir, "profiles.json");
  writeFileSync(pp, JSON.stringify({ providers: { disabled: ["codex"] } }));
  const caps = ["antigravity-cli", "codex", OPENCODE_GO_POOL, GROK_SUB_POOL];
  const args = { stakes: "normal", writerFamilies: ["claude"], caps };
  const withPath = roleSpawnProfile("Review", { ...args, profilesPath: pp });
  const without = roleSpawnProfile("Review", args);
  const flat = (r) => [...(r?.reviewWaits?.waitingOn ?? []), ...(r?.reviewWaits?.disabledOn ?? [])];
  assert.ok(flat(withPath).includes("codex"), JSON.stringify(withPath));
  assert.ok(withPath.reviewWaits.disabledOn?.includes("codex"), JSON.stringify(withPath.reviewWaits));
  assert.ok(!without?.reviewWaits?.disabledOn?.includes("codex"));
});
