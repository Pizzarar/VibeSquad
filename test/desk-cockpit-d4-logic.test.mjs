import assert from "node:assert/strict";
import test from "node:test";
import { selectTryBuild, sendTryHit, tagTryPoint } from "../src/shellV2TryMonitorLogic.ts";

const version = { kind: "version", versionId: "pv_abcdef", label: "Ready build", status: "ready", href: "https://preview.example/build" };
const digest = (...playable) => ({ projects: [{ projectId: "Studio", playable }] });

test("Try picks the newest ready, attributable web version for the selected project", () => {
  const result = selectTryBuild(digest(
    { ...version, versionId: "pv_waiting", status: "queued" },
    { ...version, href: "javascript:alert(1)" },
    { ...version, href: "https://user:password@preview.example/" },
    { kind: "playtest", href: "https://preview.example/latest" },
    version,
    { ...version, versionId: "pv_older1" },
  ), "studio");
  assert.deepEqual(result, { versionId: version.versionId, label: version.label, href: version.href });
  assert.equal(selectTryBuild(digest(version), "other"), null);
  assert.equal(selectTryBuild(digest({ ...version, href: null }), "studio"), null);
  assert.throws(() => selectTryBuild(null, "studio"), /unavailable/);
});

test("Try coordinates use frame-local pixels and reject a collapsed viewport", () => {
  assert.deepEqual(tagTryPoint(-2, 130, 240, 100), { clickedPoint: { x: 0, y: 100 }, viewport: { w: 240, h: 100 } });
  assert.equal(tagTryPoint(0, 0, 0, 0), null);
});

test("Try sends an attributable, idempotent apply through the existing Riff intake", async () => {
  const tag = tagTryPoint(30, 80, 240, 100);
  const input = { projectId: "Studio", build: version, tag, text: "  Button jumps  ", clientReportId: "stable-id" };
  async function request(path, { method, body }) {
    assert.equal(path, "/__vibesquad/tester/report");
    assert.equal(method, "POST");
    assert.deepEqual(JSON.parse(body), {
      teamId: "Studio", clientReportId: "stable-id", intent: "apply",
      text: "Button jumps", telemetry: { versionId: version.versionId, ...tag },
    });
    return Response.json({ ok: true, cardId: "ib-1", delivered: false });
  }
  assert.deepEqual(await sendTryHit(input, request), { cardId: "ib-1", delivered: false });
  await assert.rejects(sendTryHit(input, async () => new Response(null, { status: 403 })), /unavailable in this session/);
  await assert.rejects(sendTryHit(input, async () => new Response(null, { status: 409 })), /no Bugs intake lane/);
  await assert.rejects(sendTryHit(input, async () => Response.json({ ok: true })), /Couldn't confirm the pin was filed/);
});
