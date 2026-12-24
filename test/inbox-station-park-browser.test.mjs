import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { triageInboxCardsAsync } from "../server/inbox.mjs";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

// The page's own request goes through the real server code into a real inbox.json, so "saved" means saved.
test("Inbox Park and Unpark save to the card file, never approve it, and roll back when the save fails", { skip }, async t => {
  const home = mkdtempSync(path.join(tmpdir(), "vs-inbox-park-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const file = path.join(home, "inbox.json");
  const now = new Date().toISOString();
  writeFileSync(file, JSON.stringify([{ id: "idea-1", text: "Add a map", title: "Add a map", cardType: "owner-confirm", teamId: "vibesquad", laneId: "ui-bois", scope: "app", status: "parked", createdAt: now, updatedAt: now }]));
  const cards = () => { const raw = JSON.parse(readFileSync(file, "utf8")); return Array.isArray(raw) ? raw : raw.cards; };
  let fail = false;

  await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      routeHandlers: [
        ["**/api/teams", route => route.fulfill({ json: TEAMS_REGISTRY })],
        ["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, role: "owner", localAccess: "owner" } })],
        ["**/__vibesquad/inbox", route => route.fulfill({ json: { ok: true, cards: cards() } })],
        ["**/__vibesquad/inbox/triage", async route => {
          if (fail) return route.fulfill({ status: 500, json: { error: "disk full" } });
          return route.fulfill({ json: await triageInboxCardsAsync({ ...route.request().postDataJSON(), baseHome: home }) });
        }],
      ],
      url: baseUrl + "/?team=vibesquad&focus=1&agent=station%3Ainbox",
      initScript: `localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); localStorage.setItem("vs.firstRunDone", "1"); localStorage.setItem("vs.skin", "final-mock");`,
      contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" }, defaultTimeout: 10_000,
    });
    const inbox = page.getByTestId("station-inbox-body");
    const pick = () => inbox.getByRole("button", { name: /Add a map/ }).click();
    const notice = inbox.locator(".ib-notice");
    await pick();
    const parked = page.waitForResponse(r => r.url().endsWith("/inbox/triage"));
    await inbox.getByRole("button", { name: "Park", exact: true }).click();
    await parked;
    await inbox.getByRole("button", { name: "Unpark", exact: true }).waitFor();
    assert.equal(cards()[0].status, "parked");
    assert.ok(cards()[0].parkedAt, "Park is stamped on disk");

    // A reload shows what was saved, not what the page remembered.
    await page.reload();
    await pick();
    await inbox.getByRole("button", { name: "Unpark", exact: true }).waitFor();

    fail = true;
    await inbox.getByRole("button", { name: "Unpark", exact: true }).click();
    await notice.filter({ hasText: "Failed to unpark: disk full" }).waitFor();
    await inbox.getByRole("button", { name: "Unpark", exact: true }).waitFor();
    assert.ok(cards()[0].parkedAt, "a failed save leaves the card parked");

    fail = false;
    const saved = page.waitForResponse(r => r.url().endsWith("/inbox/triage"));
    await inbox.getByRole("button", { name: "Unpark", exact: true }).click();
    await saved;
    assert.equal(cards()[0].parkedAt, undefined, "Unpark clears the stamp on disk");
    assert.equal(cards()[0].status, "parked", "Unpark does not accept the card");
    await page.reload();
    await pick();
    await inbox.getByRole("button", { name: "Park", exact: true }).waitFor();
    assert.equal(await inbox.getByRole("button", { name: "Approve the build" }).isEnabled(), true, "Unpark does not approve the build");
  });
});
