import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: true });
const exe = findBrowser();
const artifacts = join(homedir(), ".cache", "vs-test-tmp", "desk-r1-palette");
const squadId = "garden";
const laneId = "catalog";
const buddyId = "rn-catalog-buddy";
const teams = { teams: [{ id: squadId, name: "Garden", color: "#2d7562", paths: ["Garden"], lanes: [{ id: laneId, name: "Seed Catalog" }, { id: "irrigation", name: "Irrigation" }] }] };
const now = new Date().toISOString();
const buddy = { id: buddyId, title: "Catalog Buddy", provider: "claude", status: "idle", labels: { team: squadId, lane: laneId, role: "brainstorm" }, cwd: "/projects/garden", createdAt: now, updatedAt: now, pendingPermissions: [], requiresAttention: false };

test("Normal Ctrl+K binds a lane and sends once in dark and light", async (t) => {
  const unavailable = browserSkipReason({ pw, exe });
  assert.ok(!unavailable, unavailable);
  mkdirSync(artifacts, { recursive: true });
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe }, async ({ baseUrl, openPage }) => {
    for (const theme of ["dark", "light"]) {
      const sends = [];
      const replies = [];
      const { context, page } = await openPage({
        label: theme,
        url: baseUrl,
        defaultTimeout: 8_000,
        contextOptions: { viewport: { width: 1920, height: 1080 } },
        initScript: `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.theme": "${theme}" }));`,
        routes: async (context) => {
          await context.route("**/api/teams", (route) => route.fulfill({ json: teams }));
          await context.route("**/__vibesquad/**", (route) => {
            const pathname = new URL(route.request().url()).pathname;
            if (pathname.endsWith("/first-run/status")) return route.fulfill({ status: 404 });
            if (pathname.endsWith("/runner/status")) return route.fulfill({ json: { enabled: true, lanes: [] } });
            if (pathname.endsWith("/runner/events")) {
              return route.fulfill({ contentType: "text/event-stream", body: `retry: 60000\ndata: ${JSON.stringify({ kind: "roster", agents: [buddy] })}\n\n` });
            }
            if (pathname === `/__vibesquad/runner/agents/${buddyId}/input`) {
              sends.push(route.request().postDataJSON());
              return route.fulfill({ json: { ok: true } });
            }
            if (pathname.endsWith("/inbox")) return route.fulfill({ json: { cards: [{ id: "idea-17", title: "Catalog Labels", teamId: squadId, laneId }] } });
            if (pathname.endsWith("/log")) return route.fulfill({ json: [{ type: "handoff", lane: laneId, plan: "docs/PLAN_CATALOG.md" }] });
            if (pathname.endsWith("/decisions")) return route.fulfill({ json: { items: [{ id: "ny-1", ask: "Sort the catalog?", squad: squadId, lane: laneId, ts: Date.now(), asker: { id: buddyId, title: buddy.title, live: true } }] } });
            if (pathname.endsWith("/decisions/answer")) {
              replies.push(route.request().postDataJSON());
              return route.fulfill({ json: { ok: true, results: [{ id: "ny-1", choice: "reply", status: "delivered", target: buddyId }] } });
            }
            return route.fulfill({ json: {} });
          });
        },
      });
      page.on("pageerror", (error) => t.diagnostic(error.message));
      await page.locator(`html[data-vibe="boring"][data-theme="${theme}"]`).waitFor();
      await page.getByTestId("boring-sidebar-search-btn").waitFor().catch(async (error) => {
        t.diagnostic((await page.locator("body").innerText()).slice(0, 1500));
        throw error;
      });
      await page.keyboard.press("Control+k");
      const palette = page.getByRole("dialog", { name: "Command palette" });
      const input = palette.getByTestId("command-palette-input");
      const chip = palette.locator(".boring-palette-chip");
      const toast = palette.getByRole("status");
      await palette.locator(".cmd-item.on").getByText("Enter to run", { exact: true }).waitFor();
      await input.fill("Irrigation");
      await palette.getByRole("button", { name: /^lane Irrigation/ }).click();
      await toast.getByText("No live recipient — jump only", { exact: true }).waitFor();
      await input.press("Backspace");
      // The fixture's live Buddy arriving in the roster is independent of the lane registry.
      await input.fill("Catalog Buddy");
      await palette.getByRole("button", { name: /^agent Catalog Buddy/ }).waitFor();
      if (theme === "dark") {
        await palette.locator(".cmd-item.on").getByText("Enter to jump · Tab to ask", { exact: true }).waitFor();
        await input.press("Tab");
        await chip.getByText("Catalog Buddy", { exact: true }).waitFor();
        await input.press("Backspace");

        await input.fill("project:garden");
        await palette.getByRole("button", { name: /^team Garden/ }).waitFor();
        await palette.locator(".cmd-item.on").getByText("Enter to jump · Tab to ask", { exact: true }).waitFor();
        await input.press("Tab");
        await chip.getByText("Garden", { exact: true }).waitFor();
        await input.press("Backspace");
      }
      await input.fill("Seed Catalog");
      await palette.getByRole("button", { name: /^lane Seed Catalog/ }).waitFor();
      await palette.locator(".cmd-item.on").getByText("Enter / Tab to ask", { exact: true }).waitFor();
      await input.press("Enter");
      await chip.getByText("Seed Catalog", { exact: true }).waitFor();
      await chip.getByText("lane ·", { exact: true }).waitFor();
      await toast.getByText("→ Catalog Buddy", { exact: true }).waitFor();
      await palette.getByRole("button", { name: "Jump to lane" }).getByText("Enter", { exact: true }).waitFor();
      assert.equal(await input.evaluate((node) => getComputedStyle(node).outlineStyle), "none");
      assert.equal(await palette.evaluate((node) => getComputedStyle(node).borderImageSource), "none");
      await page.screenshot({ path: join(artifacts, `palette-${theme}.png`), animations: "disabled" });
      await input.fill("What needs review?");
      await input.press("Enter");
      await toast.getByText("Sent to Catalog Buddy", { exact: true }).waitFor();
      await input.press("Enter");
      assert.ok(await palette.isVisible());
      assert.equal(await toast.innerText(), "Sent to Catalog Buddy");
      const assertSends = (expected) => {
        const ids = sends.map(({ clientMsgId }) => clientMsgId);
        for (const id of ids) assert.match(id, /^[0-9a-f-]{36}$/i);
        assert.equal(new Set(ids).size, ids.length, "distinct messages have distinct dedupe IDs");
        assert.deepEqual(sends.map(({ clientMsgId, ...body }) => body), expected);
      };
      assertSends([{ text: "What needs review?" }]);

      if (theme === "dark") {
        await input.press("Backspace");
        await chip.waitFor({ state: "hidden" });
        await input.fill("idea-17");
        await palette.getByTestId("command-palette-item").filter({ hasText: "Catalog Labels" }).waitFor();
        await input.press("Tab");
        await chip.getByText("Catalog Labels").waitFor();
        await input.fill("Update the labels.");
        await input.press("Enter");
        await toast.getByText("Sent to Catalog Buddy", { exact: true }).waitFor();
        await palette.getByRole("button", { name: "Remove selected object" }).click();

        await input.fill("PLAN_CATALOG.md");
        await palette.getByTestId("command-palette-item").filter({ hasText: "PLAN_CATALOG.md" }).click();
        await input.fill("Review this plan.");
        await input.press("Enter");
        await toast.getByText("Sent to Catalog Buddy", { exact: true }).waitFor();
        await input.press("Backspace");

        await input.fill("ny-1");
        const decision = palette.getByTestId("command-palette-item").filter({ hasText: "Sort the catalog?" });
        assert.equal(await decision.locator(".cmd-kind").evaluate((node) => getComputedStyle(node).minWidth), "64px");
        await decision.click();
        await toast.getByText("→ Catalog Buddy", { exact: true }).waitFor();
        await input.fill("Sort by season.");
        await input.press("Enter");
        await toast.getByText("Sent to Catalog Buddy", { exact: true }).waitFor();
        assert.deepEqual(replies, [{ answers: [{ id: "ny-1", choice: "reply", text: "Sort by season." }] }]);
        assertSends([
          { text: "What needs review?" },
          { text: "[idea-17] Update the labels." },
          { text: "[docs/PLAN_CATALOG.md] Review this plan." },
        ]);
      }
      await context.close();
    }
  });
});
