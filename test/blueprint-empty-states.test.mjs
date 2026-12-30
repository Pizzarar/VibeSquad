import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { buildGraph } from "../server/blueprint/schema.mjs";
import { browserSkipReason, findBrowser, resolvePlaywright, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
const project = {
  id: "vibesquad", name: "VibeSquad", color: "#b07cf5", paths: ["VibeSquad"],
  lanes: [{ id: "vibesquad", name: "VibeSquad", hub: true, paths: ["VibeSquad"] }],
};

function graphFixture({ nodes = [], issues = [], ...options } = {}) {
  return buildGraph({
    root: tmpdir(), scannedAt: new Date().toISOString(), limits: {}, truncated: false,
    results: [{ adapter: "react", nodes, edges: [], issues }],
    ...options,
  });
}

test("Blueprint renders specialized empty states and their recovery actions", { skip }, async (t) => {
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe }, async ({ baseUrl, openPage }) => {
    async function open(graphForQuery, { phone = false } = {}) {
      const { page } = await openPage({
        label: phone ? "blueprint-empty-phone" : "blueprint-empty-desktop",
        contextOptions: {
          viewport: phone ? { width: 320, height: 700 } : { width: 1920, height: 1080 },
          colorScheme: "dark", isMobile: phone, hasTouch: phone,
        },
        initScript: () => {
          localStorage.setItem("vs.vibeMigratedNormal", "1");
          localStorage.setItem("vs.vibePicked", "1");
          localStorage.setItem("vs.shell", "v2");
          localStorage.setItem("vs.skin", "final-mock");
          localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.vibe": "boring", "app.theme": "dark" }));
        },
        routes: (context) => context.route("**/*", async (route) => {
          const { pathname, searchParams } = new URL(route.request().url());
          switch (pathname) {
            case "/api/teams":
              return route.fulfill({ json: { teams: [project], revision: "bp-empty-states" } });
            case "/__vibesquad/health":
              return route.fulfill({ json: { ok: true, role: "owner" } });
            case "/__vibesquad/runner/status":
              return route.fulfill({ json: { enabled: true } });
            case "/__vibesquad/runner/events":
              return route.fulfill({ contentType: "text/event-stream", body: 'data: {"kind":"roster","agents":[]}\n\n' });
            case "/__vibesquad/blueprint/graph":
              return route.fulfill({ json: graphForQuery(searchParams) });
            case "/__vibesquad/files":
              return route.fulfill({ json: { cwd: tmpdir(), files: [], truncated: false } });
            case "/__vibesquad/first-run/status":
              return route.fulfill({ status: 404 });
            default:
              if (pathname.startsWith("/api/storybook/")) return route.fulfill({ status: 404 });
              if (pathname.startsWith("/__vibesquad/")) return route.fulfill({ json: [] });
              return route.continue();
          }
        }),
        url: null,
        defaultTimeout: 5000,
      });
      if (phone) {
        const cdp = await page.context().newCDPSession(page);
        await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { top: 20, right: 12, bottom: 24, left: 12 } });
      }
      await page.goto(`${baseUrl}/?team=${project.id}&bp=${project.id}${phone ? "&focus=needs-you" : ""}`);
      const canvas = page.getByRole("region", { name: "Blueprint canvas" });
      return { page, canvas, state: canvas.locator(".bp-empty-state") };
    }

    await t.test("target picker has no eligible alternative and Cancel restores the source", async () => {
      const source = { id: "home", kind: "screen", label: "Home", adapter: "react", status: "dead", file: "src/Home.tsx", line: 1 };
      const graph = graphFixture({ nodes: [source], issues: [{
        id: "dead-home", nodeId: source.id, kind: "dead-screen", label: source.label,
        message: "No incoming screen references", severity: "warn", suggestedAction: "remove-dead", file: source.file, line: source.line,
      }] });
      const { page, canvas, state } = await open(() => graph);
      try {
        const home = canvas.locator(".bp-node").filter({ hasText: "Home" });
        await home.click();
        await page.getByRole("button", { name: "Change this", exact: true }).click();
        const picker = page.getByRole("region", { name: "Rewire target picker" });
        await state.getByRole("heading", { name: "No targets available" }).waitFor();
        assert.equal(await picker.getByRole("list", { name: "Eligible targets" }).getByRole("listitem").count(), 0);
        assert.equal(await state.getByRole("button").count(), 0);
        await picker.getByRole("button", { name: "Cancel", exact: true }).click();
        await home.waitFor();
        await state.waitFor({ state: "hidden" });
      } finally {
        await page.close();
      }
    });

    await t.test("controls-only scan reveals its button in the phone list", async () => {
      const graph = graphFixture({ nodes: [{
        id: "retry", kind: "control", label: "Retry scan", adapter: "react", status: "ok", file: "src/Controls.tsx", line: 1,
      }] });
      const { page, canvas, state } = await open(() => graph, { phone: true });
      try {
        await page.getByRole("group", { name: "View mode" }).getByRole("button", { name: "List", exact: true }).click();
        const list = canvas.getByRole("region", { name: "Blueprint list view" });
        await list.getByRole("heading", { name: "This map only has buttons" }).waitFor();
        const box = await state.boundingBox();
        assert.ok(box && box.x >= 12 && box.x + box.width <= 308 && box.y >= 20 && box.y + box.height <= 676);
        await state.getByRole("button", { name: "Show buttons", exact: true }).click();
        await list.getByRole("button", { name: /Retry scan/ }).waitFor();
        await state.waitFor({ state: "hidden" });
      } finally {
        await page.close();
      }
    });

    await t.test("empty partial and folder scans keep their scope when rebuilding", async () => {
      const partial = graphFixture({ truncated: true, folders: ["src"] });
      const scoped = graphFixture({ scopedFolder: "src", scopedLinks: "folder" });
      const scans = [];
      const { page, state } = await open((query) => {
        const folder = query.get("folder");
        scans.push([folder, query.get("refresh")]);
        return folder ? scoped : partial;
      });
      try {
        const picker = page.getByRole("region", { name: "Pick a folder" });
        await picker.waitFor();
        assert.equal(await state.count(), 0);
        await picker.getByRole("button", { name: "Show partial map" }).click();
        await state.getByRole("heading", { name: "No items in this partial scan" }).waitFor();
        await page.getByRole("group", { name: "Scan one folder" }).getByRole("button", { name: "src", exact: true }).click();
        await state.getByRole("heading", { name: "No items in this folder" }).waitFor();
        const rebuild = state.getByRole("button", { name: "Rebuild map", exact: true });
        await Promise.all([
          page.waitForResponse((response) => {
            const url = new URL(response.url());
            return url.pathname === "/__vibesquad/blueprint/graph" && url.searchParams.get("refresh") === "1";
          }),
          rebuild.click(),
        ]);
        await page.getByText("Folder: src", { exact: true }).waitFor();
        await state.getByRole("heading", { name: "No items in this folder" }).waitFor();
        assert.deepEqual(scans, [[null, null], ["src", null], ["src", "1"]]);
      } finally {
        await page.close();
      }
    });
  });
});
