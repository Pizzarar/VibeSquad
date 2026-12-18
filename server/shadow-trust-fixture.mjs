// The test supplies a private copy of test/fixtures/earned-trust-v1.json.
// Never open a real trial from sample data, including on a packaged server.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isForbiddenRealHome, underTestRunner } from "./test-guard.mjs";

export async function readEarnedTrust(home) {
  if (!underTestRunner() || isForbiddenRealHome(home)) return null;
  return JSON.parse(await readFile(join(home, "earned-trust-v1.json"), "utf8"));
}
