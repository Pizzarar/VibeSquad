// idea-3879: IdeaInbox must surface failed inbox loads visibly instead of looking empty or stale.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { rolldown } from "rolldown";
import { findBrowser, resolvePlaywright, withBrowserSession } from "../scripts/ui-overlap/env.mjs";
import { BROWSER_SLOT_WAIT_MS } from "../scripts/ui-overlap/browser-slots.mjs";

const CARD = {
  id: "idea-101",
  title: "Keep inbox visible on error",
  text: "Make sure load errors never look like an empty inbox.",
  teamId: "vibesquad",
  laneId: "vibesquad",
  scope: "UI",
  status: "parked",
  createdAt: "2026-12-26T12:00:00.000Z",
  updatedAt: "2026-12-26T12:00:00.000Z",
};

test("IdeaInbox shows load errors on HTTP/JSON/network failures, keeps stale cards, and clears on retry", { timeout: 45_000 + BROWSER_SLOT_WAIT_MS }, async (t) => {
  const entry = fileURLToPath(new URL("./idea-inbox-load-error-harness.jsx", import.meta.url));
  const bundle = await rolldown({
    input: entry,
    platform: "browser",
    transform: { define: { "process.env.NODE_ENV": '"development"', "import.meta": '{"env":{}}' } },
    plugins: [{
      name: "idea-inbox-load-error-fixture",
      resolveId(source) {
        if (source === entry) return entry;
        if (source.endsWith(".css")) return "\0empty-css";
      },
      load(id) {
        if (id === "\0empty-css") return "";
        if (id !== entry) return;
        return `
          import { createRoot } from "react-dom/client";
          import { flushSync } from "react-dom";
          import {
            IdeaInbox,
            SidebarInboxBadge,
            isInboxLoadedOnce,
            refreshInboxCards,
            setInboxOpen,
          } from "../src/IdeaInbox.tsx";
          const team = { id: "vibesquad", name: "VibeSquad", lanes: [{ id: "vibesquad", name: "Hub" }] };
          const root = createRoot(document.body.appendChild(document.createElement("div")));
          globalThis.__inboxTest = {
            render() {
              setInboxOpen(true);
              flushSync(() => root.render(<>
                <SidebarInboxBadge />
                <IdeaInbox team={team} />
              </>));
            },
            refresh: () => refreshInboxCards(),
            loadedOnce: () => isInboxLoadedOnce(),
          };
        `;
      },
    }],
  });

  try {
    const { output } = await bundle.generate({ format: "iife" });
    const { chromium } = resolvePlaywright({ npx: false });
    await withBrowserSession({ chromium, exe: findBrowser(), signal: t.signal, workTimeoutMs: 45_000, ensure: null, serve: null }, async ({ openPage }) => {
      const { page } = await openPage({ routes: null });
      const pageErrors = [];
      page.on("pageerror", (err) => pageErrors.push(err.message));
      let mode = "http500";
      await page.route("http://inbox.test/**", async (route) => {
        const url = route.request().url();
        if (!url.includes("/__vibesquad/")) {
          return route.fulfill({ status: 200, contentType: "text/html", body: "<!doctype html><html><body></body></html>" });
        }
        if (!url.includes("/__vibesquad/inbox")) {
          return route.fulfill({ status: 200, contentType: "application/json", body: "{}" });
        }
        if (mode === "http500") {
          return route.fulfill({
            status: 500,
            contentType: "application/json",
            body: JSON.stringify({
              ok: false,
              error: "inbox.json cannot be read or parsed; refusing to overwrite it. A copy was saved beside it.",
            }),
          });
        }
        if (mode === "badjson") {
          return route.fulfill({
            status: 200,
            contentType: "application/json",
            body: "{not-json",
          });
        }
        if (mode === "network") {
          return route.abort("failed");
        }
        if (mode === "empty") {
          return route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({ ok: true, cards: [] }),
          });
        }
        return route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({ ok: true, cards: [CARD] }),
        });
      });

      await page.goto("http://inbox.test/");
      await page.addScriptTag({ content: output[0].code });
      assert.deepEqual(pageErrors, [], `unexpected page errors: ${pageErrors.join("; ")}`);
      await page.evaluate(() => globalThis.__inboxTest.render());

      // 1. HTTP 500 damaged inbox: alert visible, not shown as empty 0 cards.
      await page.locator('[data-testid="inbox-load-error"]').waitFor({ state: "visible" });
      assert.match(await page.locator('[data-testid="inbox-load-error"]').textContent(), /inbox\.json cannot be read or parsed/);
      assert.match(await page.locator('[data-testid="inbox-load-empty"]').textContent(), /could not be loaded/i);
      assert.doesNotMatch(await page.locator('[data-testid="idea-inbox"]').textContent(), /No parked ideas in this filter/);
      assert.match(await page.locator(".inbox-toggle").textContent(), /unavailable/i);
      assert.match(await page.locator('[data-testid="sidebar-inbox-badge"]').textContent(), /\(!\)/);
      assert.match(await page.locator(".inbox-filters").textContent(), /All teams \(—\)/);
      assert.match(await page.locator(".inbox-filters").textContent(), /\(—\).*\(—\)/);
      assert.equal(await page.evaluate(() => globalThis.__inboxTest.loadedOnce()), false);

      // 2. Invalid JSON on HTTP 200: still surfaces error clearly.
      mode = "badjson";
      await page.locator('[data-testid="inbox-load-retry"]').click();
      await page.waitForFunction(() => /invalid JSON/i.test(document.querySelector('[data-testid="inbox-load-error"]')?.textContent || ""));
      assert.equal(await page.evaluate(() => globalThis.__inboxTest.loadedOnce()), false);

      // 3. Recovery via Retry button: clears error and renders cards.
      mode = "cards";
      await page.locator('[data-testid="inbox-load-retry"]').click();
      await page.locator('[data-testid="inbox-card-idea-101"]').waitFor({ state: "visible" });
      assert.equal(await page.locator('[data-testid="inbox-load-error"]').count(), 0);
      assert.match(await page.locator(".inbox-toggle").textContent(), /\(1\)/);
      assert.match(await page.locator('[data-testid="sidebar-inbox-badge"]').textContent(), /\(1\)/);
      assert.equal(await page.evaluate(() => globalThis.__inboxTest.loadedOnce()), true);

      // 4. Network failure after a good load: keeps last loaded cards and shows warning.
      mode = "network";
      await page.evaluate(() => globalThis.__inboxTest.refresh());
      await page.locator('[data-testid="inbox-load-error"]').waitFor({ state: "visible" });
      assert.match(await page.locator('[data-testid="inbox-load-error"]').textContent(), /Showing the last loaded cards/);
      assert.equal(await page.locator('[data-testid="inbox-card-idea-101"]').count(), 1);
      assert.match(await page.locator(".inbox-toggle").textContent(), /1 · load error/);

      // 5. Truly empty inbox after retry: clears error and shows normal empty message.
      mode = "empty";
      await page.locator('[data-testid="inbox-load-retry"]').click();
      await page.waitForFunction(() => !document.querySelector('[data-testid="inbox-load-error"]'));
      assert.match(await page.locator(".inbox-empty").textContent(), /No parked ideas in this filter/);
      assert.match(await page.locator(".inbox-toggle").textContent(), /\(0\)/);
    });
  } finally {
    await bundle.close();
  }
});
