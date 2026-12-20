import assert from "node:assert/strict";
import test from "node:test";
import { fetchBugsHits, subscribeBugsHits } from "../src/shellV2BugsHits.ts";
import { sendTryHit } from "../src/shellV2TryMonitorLogic.ts";

const card = n => ({
  id: `idea-${n}`, teamId: "Studio", source: "owner-playtest", intent: "apply",
  text: `[Owner playtest]\nHit ${n}\n\n**Telemetry**`, createdAt: `2026-12-19T22:0${n}:00Z`,
  telemetry: { versionId: "pv_abcdef" },
});

test("Bugs inbox shows five newest build reports for the selected project", async () => {
  const cards = [{ ...card(1), status: "untriaged" }, { ...card(4), status: "active" },
    { ...card(2), status: "accepted" }, { ...card(6), status: "parked" },
    card(3), { ...card(5), status: "handed-off" },
    { ...card(7), status: "archived" }, { ...card(8), status: "rejected" },
    { ...card(7), teamId: "Other" }, { ...card(8), intent: "note" },
    { ...card(8), telemetry: {} }, { ...card(8), source: "user" }, null];
  const result = await fetchBugsHits("studio", new AbortController().signal, async path => {
    const url = new URL(path, "https://example.test");
    assert.equal(url.pathname, "/__vibesquad/inbox");
    assert.equal(url.searchParams.get("teamId"), "studio");
    return Response.json({ ok: true, cards });
  });
  assert.deepEqual(result.hits.map(hit => hit.id), ["idea-6", "idea-5", "idea-4", "idea-3", "idea-2"]);
  assert.deepEqual(result.hits[0], {
    id: "idea-6", title: "Hit 6", createdAt: card(6).createdAt, buildTag: "pv_abcdef",
  });
  assert.equal(result.more, 1);
});

test("Bugs inbox distinguishes an empty feed from an unavailable feed", async () => {
  const signal = new AbortController().signal;
  assert.deepEqual(await fetchBugsHits("studio", signal, async () => Response.json({ ok: true, cards: [] })),
    { hits: [], more: 0 });
  await assert.rejects(fetchBugsHits("studio", signal, async () => new Response(null, { status: 503 })));
});

test("only a confirmed Try send refreshes its project's Bugs feed, even when delivery is pending", async () => {
  const input = { projectId: "Studio", build: { versionId: "pv_abcdef" }, text: "Button jumps", tag: null, clientReportId: "retry-id" };
  let refreshes = 0;
  const off = subscribeBugsHits("studio", () => refreshes++);
  const offOther = subscribeBugsHits("other", () => assert.fail("other project refreshed"));
  try {
    await assert.rejects(sendTryHit(input, async () => new Response(null, { status: 500 })));
    assert.equal(refreshes, 0);
    await sendTryHit(input, async () => Response.json({ ok: true, cardId: "idea-1", delivered: false }));
    assert.equal(refreshes, 1);
  } finally {
    off();
    offOther();
  }
});
