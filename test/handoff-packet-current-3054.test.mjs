import assert from "node:assert/strict";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { handoffPacketIsCurrent } from "../server/lead-handoff.mjs";

test("idea-3054: a packet older than the lead's creation counts as missing", () => {
  const dir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), "pkt-"));
  try {
    const p = join(dir, "packet.md");
    assert.equal(handoffPacketIsCurrent(p, { createdAt: new Date().toISOString() }), false, "absent");
    writeFileSync(p, "x");
    const old = new Date(Date.now() - 3600_000);
    utimesSync(p, old, old);
    assert.equal(handoffPacketIsCurrent(p, { createdAt: new Date().toISOString() }), false, "stale");
    assert.equal(handoffPacketIsCurrent(p, { createdAt: new Date(Date.now() - 7200_000).toISOString() }), true, "fresh");
    assert.equal(handoffPacketIsCurrent(p, {}), true, "no createdAt");
    assert.equal(handoffPacketIsCurrent(p, { createdAt: "junk" }), true, "bad createdAt");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
