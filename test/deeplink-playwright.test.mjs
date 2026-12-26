// R6-1 gate (docs/UX_REVIEW_R6.md): a ?agent= deep link lands on its agent in a real browser on the LIVE runner path
// (not ?demo). The fake runner behaves like the real one on a big squad: the SSE stream opens first, and ~1s later one
// roster snapshot of 520 agents arrives with the linked lead sorting LAST. Fresh browser context (no saved panes / pin).
// Once settled (waits on the breadcrumb, then holds 3s for no bounce-back) the breadcrumb must end in that agent and the URL must still name it. Skips when no Playwright / browser.
// Debug: R6_DEBUG=<png path> saves a screenshot and prints the page text.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import fs from "node:fs";
import path from "node:path";
import { REPO_ROOT, browserSkipReason, findBrowser, resolvePlaywright, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const LINKED = "rn-zzzz-desk-lead";
const ROSTER_SIZE = 520;
const TEAMS = {
  revision: "r6-1-deeplink",
  teams: [
    { id: "efi", name: "Escape From Idle", color: "#f5a524", lanes: [{ id: "main-game", name: "Main Game", paths: ["EFI"] }], paths: ["EFI"] },
    { id: "vibesquad", name: "VibeSquad", color: "#b07cf5", lanes: [{ id: "riffbot", name: "RiffBot", hub: true, paths: ["VibeSquad"] }, { id: "desk", name: "Desk UX", paths: ["VibeSquad"] }], paths: ["VibeSquad"] },
  ],
};
const now = new Date().toISOString();
const agent = (id, labels, title, cwd) => ({ id, provider: "claude", model: "claude-opus-5-5", status: "idle", title, labels, cwd, createdAt: now, updatedAt: now, pendingPermissions: [], requiresAttention: false });
const ROSTER = [
  ...Array.from({ length: ROSTER_SIZE - 1 }, (_, i) => agent(`rn-${String(i).padStart(4, "0")}`, { team: "efi", lane: "main-game", role: "worker" }, `Worker ${i}`, "C:/p/EFI")),
  agent(LINKED, { team: "vibesquad", lane: "desk", role: "lead", ord: "7" }, "★ DESK ord7", "C:/p/VibeSquad"),
];

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png", ".webmanifest": "application/manifest+json" };
const pw = resolvePlaywright({ npx: false });
const executablePath = findBrowser();
const skip = browserSkipReason({ pw, exe: executablePath });
const STEP_MS = 30_000;

async function serveFakeRunner() {
  const distDir = path.join(REPO_ROOT, "dist");
  const streams = new Set();
  const cleanups = new Set();
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const p = url.pathname;
    const json = (o) => (res.setHeader("content-type", "application/json"), res.end(JSON.stringify(o)));
    if (p === "/__vibesquad/runner/events") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      res.write(": open\n\n");
      streams.add(res);
      const hb = setInterval(() => res.write(`data: ${JSON.stringify({ kind: "hb" })}\n\n`), 2000);
      hb.unref?.();
      // Like the real squad: the stream is open (conn = connected) well before the one big snapshot lands.
      const snap = setTimeout(() => res.write(`data: ${JSON.stringify({ kind: "roster", agents: ROSTER })}\n\n`), 1000);
      snap.unref?.();
      const cleanup = () => {
        clearInterval(hb);
        clearTimeout(snap);
        streams.delete(res);
        cleanups.delete(cleanup);
      };
      cleanups.add(cleanup);
      req.on("close", cleanup);
      res.on("close", cleanup);
      return;
    }
    if (p === "/__vibesquad/runner/status") return json({ enabled: true, lanes: [] });
    if (p === "/api/teams") return json(TEAMS);
    if (p === "/__vibesquad/log") return json([]);
    if (p === "/__vibesquad/first-run/status") return (res.statusCode = 404), res.end();
    if (p.startsWith("/__vibesquad/") || p.startsWith("/api/")) return json({ ok: true });
    let file = path.join(distDir, p === "/" ? "index.html" : decodeURIComponent(p));
    let isFile = false;
    try { isFile = fs.statSync(file).isFile(); } catch {}
    if (!isFile) file = path.join(distDir, "index.html");
    res.setHeader("content-type", MIME[path.extname(file).toLowerCase()] ?? "application/octet-stream");
    fs.createReadStream(file).on("error", () => { res.statusCode = 404; res.end(); }).pipe(res);
  });
  server.on("close", () => {
    for (const cleanup of [...cleanups]) cleanup();
    for (const s of [...streams]) {
      try { s.destroy(); } catch {}
    }
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { server, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

test("R6-1: ?agent= for a lead that sorts last in a 520-agent live snapshot opens that agent (fresh context)", { skip }, async (t) => {
  await withBrowserSession(
    {
      signal: t.signal, workTimeoutMs: 120_000,
      chromium: pw.chromium,
      exe: executablePath,
      serve: serveFakeRunner,
      stepTimeoutMs: STEP_MS,
    },
    async ({ baseUrl, step, openPage }) => {
      const { context, page } = await openPage({
        label: "r6-1-deeplink",
        contextOptions: { viewport: { width: 1600, height: 1000 } },
        // Normal mode in the old look, nothing else saved: a fresh profile following a shared link.
        initScript: () => {
          localStorage.setItem("vs.skin", "off");
          if (!localStorage.getItem("vs.prefs.v1")) localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.vibe": "boring" }));
        },
        routes: false,
        url: null,
        defaultTimeout: STEP_MS,
      });
      const errors = [];
      page.on("pageerror", (e) => errors.push(String(e)));
      await step("goto ?agent= deep link", () =>
        page.goto(`${baseUrl}/?agent=${LINKED}`, { waitUntil: "domcontentloaded", timeout: STEP_MS }),
      );
      // Wait on the condition, not a clock: the breadcrumb reaches the linked lead (30s ceiling for a loaded host). The old
      // bug bounced to Overview 1.5-2.3s after the snapshot, so then hold 3s more and assert the state stayed put.
      const readCrumbs = () => page.locator('[data-testid="boring-breadcrumb"] .boring-crumb-seg').allInnerTexts();
      await step(
        "wait for breadcrumb to reach linked Lead",
        () =>
          page
            .waitForFunction(
              () => {
                const segs = [...document.querySelectorAll('[data-testid="boring-breadcrumb"] .boring-crumb-seg')];
                return segs.at(-1)?.textContent?.replace(/^›\s*/, "").trim() === "Lead";
              },
              null,
              { timeout: 30000 },
            )
            .catch(() => {}),
        35_000,
      );
      await step("hold 3s to verify no delayed bounce-back to Overview", () => page.waitForTimeout(3000), 10_000);
      const { crumbs, search } = await step("read settled breadcrumb and URL", async () => ({
        crumbs: await readCrumbs(),
        search: await page.evaluate(() => location.search),
      }));
      if (process.env.R6_DEBUG) {
        await step("capture R6_DEBUG screenshot", async () => {
          await page.screenshot({ path: process.env.R6_DEBUG });
          console.log((await page.locator("body").innerText()).slice(0, 600));
        });
      }
      await step("context.close", () => context.close());
      const segs = crumbs.map((c) => c.replace(/^›\s*/, "").trim());
      assert.deepEqual(errors, [], "no page errors");
      assert.notEqual(segs.at(-1), "Overview", `did not fall back to Overview: ${JSON.stringify(segs)} ${search}`);
      assert.deepEqual(segs, ["VibeSquad", "Desk UX", "Lead"], "breadcrumb ends in the linked lead, in its own project and lane");
      assert.equal(new URLSearchParams(search).get("agent"), LINKED, `URL still names the agent: ${search}`);
    },
  );
});
