import assert from "node:assert/strict";

/**
 * Guard for scheduler CLI tests: fails loudly if a CLI request would ever reach
 * the live VS server on port 4180 (or any port other than the test's ephemeral port).
 */
export function makeNo4180Fetch(expectedPort) {
  const target = Number(expectedPort);
  assert.ok(
    Number.isInteger(target) && target > 0 && target !== 4180,
    `hermetic test server port must be an ephemeral non-4180 port (got ${expectedPort})`,
  );
  return (url, init) => {
    const parsed = new URL(String(url));
    const port = Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80));
    if (port === 4180) {
      throw Object.assign(
        new Error(`TEST GUARD: blocked request to live server port 4180 (${parsed})`),
        { code: "TEST_GUARD_BLOCKED_4180", cause: { code: "TEST_GUARD_BLOCKED_4180" } },
      );
    }
    if (port !== target) {
      throw Object.assign(
        new Error(`TEST GUARD: expected hermetic port ${target}, got ${port} (${parsed})`),
        { code: "TEST_GUARD_WRONG_PORT", cause: { code: "TEST_GUARD_WRONG_PORT" } },
      );
    }
    return fetch(url, init);
  };
}

/**
 * Guard for negative CLI tests that must fail before making any HTTP call.
 */
export function blockAllFetch(url) {
  throw new Error(`TEST GUARD: unexpected HTTP request (${url})`);
}
