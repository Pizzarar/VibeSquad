import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { run } from "../scripts/ui-clicks.mjs";

test("a setup failure fails the click audit even when another surface passes", async (t) => {
  const out = mkdtempSync(join(tmpdir(), "ui-clicks-"));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  t.mock.method(process.stderr, "write", () => true);
  const argv = process.argv;
  process.argv = [...argv.slice(0, 2), "--sizes", "mobile", "--themes", "dark",
    "--surfaces", "mock-station-run,phone-home", "--no-popovers", "--out", out];
  t.after(() => { process.argv = argv; });

  const page = {
    goto: async () => {},
    route: async () => {},
    evaluate: async (expression) => {
      if (typeof expression === "string" && expression.includes("return (P.hitTest(")) return { count: 1, hits: [] };
    },
    locator: (selector) => ({
      waitFor: async () => {
        if (selector.includes("mock-run-scripts")) throw new Error("Run scripts button timed out");
      },
      fill: async () => {},
      click: async () => {},
    }),
  };
  const context = { addInitScript: async () => {}, newPage: async () => page, close: async () => {} };
  const browser = { newContext: async () => context, close: async () => {} };
  const report = await run({
    resolvePlaywright: () => ({ chromium: { launch: async () => browser } }),
    findBrowser: () => "fake-chromium",
    ensureDist: async () => {},
    serveDist: async () => ({ server: { close() {} }, baseUrl: "http://localhost" }),
    installRoutes: async () => {},
  });

  assert.equal(report.controls, 1);
  assert.equal(report.total, 0);
  assert.equal(report.pass, false);
  assert.deepEqual(report.surfaceFailures, [{
    surface: "mock-station-run", combo: "mobile/dark", phase: "setup", reason: "Run scripts button timed out",
  }]);
  assert.equal(report.perCombo["mobile/dark"].failedSurfaces, 1);
  assert.equal(report.triggersSkipped, 0);
  const failure = "mock-station-run mobile/dark: setup failed: Run scripts button timed out";
  assert.ok(process.stderr.write.mock.calls.some(({ arguments: [line] }) => line.includes(`FAIL ${failure}`)));
  assert.match(readFileSync(join(out, "report.md"), "utf8"), /## Surface failures/);
});
