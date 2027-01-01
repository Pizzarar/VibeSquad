import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { build as viteBuild } from "vite";
import react from "@vitejs/plugin-react";
import { browserSkipReason, findBrowser, resolvePlaywright, withBrowserSession, REPO_ROOT } from "../scripts/ui-overlap/env.mjs";
import { PROMISE_VIEW_KEY_V2 } from "../src/timelinePromiseLogic.ts";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

function makePayload({ pieceDone = false, workingUnavailable = false, gitStatus = null } = {}) {
  return {
    ...(workingUnavailable ? { workingUnavailable: true } : {}),
    ...(gitStatus ? { gitStatus } : {}),
    promises: [
      {
        id: "ui-complete",
        title: "UI is complete",
        detail: "Every screen is ready.",
        order: 1,
        updatedAt: "2026-12-25T13:00:00Z",
        groups: [{ id: "g1", title: "Core" }],
        parts: [
          {
            id: "home",
            title: "Home",
            groupId: "g1",
            image: null,
            pieces: [{ id: "h1", text: "Overview", done: true }],
            ready: true,
            working: [],
          },
          {
            id: "timeline",
            title: "Timeline",
            groupId: "g1",
            image: null,
            pieces: [{ id: "t1", text: "Keep promises on restart", done: pieceDone }],
            ready: pieceDone,
            working: [{ agentId: "w1", title: "Builder" }],
          },
        ],
      },
    ],
  };
}

async function buildAndServeHarness() {
  const tmpBase = process.env.VS_TEST_TMPDIR || process.env.TMPDIR || os.tmpdir();
  fs.mkdirSync(tmpBase, { recursive: true });
  const stageDir = fs.mkdtempSync(path.join(tmpBase, "tl-poll-harness-"));
  try {
    const outDir = path.join(stageDir, "out");
    const entryTsx = path.join(stageDir, "main.tsx");
    const indexHtml = path.join(stageDir, "index.html");
    const srcDir = path.join(REPO_ROOT, "src");
    const publicDir = path.join(REPO_ROOT, "public");

    fs.writeFileSync(
      indexHtml,
      `<!doctype html>
<html lang="en" data-theme="dark" data-skin="final-mock" data-vibe="boring">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Promise Poll Harness</title>
  </head>
  <body style="margin:0;padding:0;overflow:hidden;">
    <div id="root"></div>
    <script type="module" src="./main.tsx"></script>
  </body>
</html>`,
    );

    fs.writeFileSync(
      entryTsx,
      `import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import ${JSON.stringify(path.join(srcDir, "styles.css"))};
import ${JSON.stringify(path.join(srcDir, "boring.css"))};
import ${JSON.stringify(path.join(srcDir, "shellV2MockSkin.css"))};
import ${JSON.stringify(path.join(srcDir, "shellV2Cockpit.css"))};
import { useTimelinePromises } from ${JSON.stringify(path.join(srcDir, "ShellV2Timeline.tsx"))};
import { TimelinePromiseView } from ${JSON.stringify(path.join(srcDir, "TimelinePromiseViews.tsx"))};

function Harness() {
  const params = new URLSearchParams(window.location.search);
  const [project, setProject] = useState(params.get("project") || "vibesquad");
  const feed = useTimelinePromises(project);
  const [mode, setMode] = useState<"map" | "donut">("map");

  useEffect(() => {
    (window as any).__setProject = setProject;
    (window as any).__refresh = () => feed.refresh();
  }, [feed]);

  const refStore = ((window as any).__refStore ??= { list: [], last: null });
  if (feed.state.kind === "ok" && feed.state.promises !== refStore.last) {
    refStore.last = feed.state.promises;
    refStore.list.push(feed.state.promises);
  }
  const latestRefId = feed.state.kind === "ok" ? refStore.list.indexOf(feed.state.promises) : -1;
  (window as any).__pollState = {
    project,
    kind: feed.state.kind,
    refId: latestRefId,
    refCount: refStore.list.length,
    lastUpdatedAt: feed.state.kind === "ok" ? feed.state.lastUpdatedAt : null,
    refreshError: feed.state.kind === "ok" ? feed.state.refreshError : null,
    errorMessage: feed.state.kind === "error" ? feed.state.message : null,
    workingUnavailable: feed.state.kind === "ok" ? feed.state.workingUnavailable : false,
    gitStatus: feed.state.kind === "ok" ? feed.state.gitStatus : null,
    promiseCount: feed.state.kind === "ok" ? feed.state.promises.length : 0,
  };

  const promises = feed.state.kind === "ok" ? feed.state.promises : [];
  const loading = feed.state.kind === "loading";
  const error = feed.state.kind === "error" ? feed.state.message : feed.state.kind === "ok" ? feed.state.refreshError : null;
  const workingUnavailable = feed.state.kind === "ok" ? feed.state.workingUnavailable : false;
  const gitStatus = feed.state.kind === "ok" ? feed.state.gitStatus : null;
  const updatedAtMs = feed.state.kind === "ok" ? feed.state.lastUpdatedAt : null;

  return (
    <div
      className="shell-v2-timeline"
      data-testid="harness-root"
      data-state-kind={feed.state.kind}
      data-ref-id={String(latestRefId)}
      style={{ width: "100vw", height: "100vh", display: "flex", flexDirection: "column" }}
    >
      {feed.state.kind === "absent" ? (
        <div data-testid="harness-absent">absent</div>
      ) : (
        <TimelinePromiseView
          key={project}
          promises={promises}
          mode={mode}
          onModeChange={(next) => setMode(next === "donut" ? "donut" : "map")}
          projectName={project}
          loading={loading}
          error={error}
          workingUnavailable={workingUnavailable}
          gitStatus={gitStatus}
          updatedAtMs={updatedAtMs}
          onRetry={feed.refresh}
        />
      )}
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<Harness />);
`,
    );

    const req = createRequire(import.meta.url);
    const reactDir = path.dirname(req.resolve("react/package.json"));
    const reactDomDir = path.dirname(req.resolve("react-dom/package.json"));

    await viteBuild({
      root: stageDir,
      publicDir,
      plugins: [react()],
      logLevel: "error",
      build: { outDir, emptyOutDir: true },
      resolve: {
        alias: { react: reactDir, "react-dom": reactDomDir },
        dedupe: ["react", "react-dom"],
      },
    });

    const server = createServer((req, res) => {
      const pathname = decodeURIComponent(new URL(req.url ?? "/", "http://127.0.0.1").pathname);
      let filePath = path.join(outDir, pathname === "/" ? "index.html" : pathname);
      if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        filePath = path.join(outDir, "index.html");
      }
      res.setHeader("content-type", MIME[path.extname(filePath).toLowerCase()] ?? "application/octet-stream");
      fs.createReadStream(filePath).on("error", () => { res.statusCode = 404; res.end("Not found"); }).pipe(res);
    });

    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const baseUrl = `http://127.0.0.1:${server.address().port}`;
    return {
      server,
      baseUrl,
      close: async () => {
        if (server.listening) await new Promise((r) => server.close(() => r()));
        try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch {}
      },
    };
  } catch (err) {
    try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch {}
    throw err;
  }
}

async function triggerPollAndWait(page, prevCalls, getCalls) {
  await page.evaluate(() => window.dispatchEvent(new Event("vs:scheduler-changed")));
  await page.waitForFunction(() => true);
  const deadline = Date.now() + 5_000;
  while (getCalls() <= prevCalls && Date.now() < deadline) {
    await page.waitForTimeout(25);
  }
  assert.ok(getCalls() > prevCalls, `Expected poll request count > ${prevCalls}, got ${getCalls()}`);
  // Let React commit the response state.
  await page.waitForTimeout(100);
}

test("useTimelinePromises keeps loaded promises and detail sheet across 404 and HTML 200, keeps absent on first load and project switch, and preserves unchanged refs", { skip }, async (t) => {
  let closeHarness = null;
  let finished = false;
  try {
    // ensure: null skips the unused dist/ build (and .dist-build.lock wait) because buildAndServeHarness bundles directly.
    // workTimeoutMs starts after browser-slot acquisition so queue waits never cancel the test (idea-4416 / idea-4522).
    await withBrowserSession({
      signal: t.signal,
      workTimeoutMs: 120_000,
      chromium: pw.chromium,
      exe,
      ensure: null,
      serve: async () => {
        const harness = await buildAndServeHarness();
        if (finished) {
          await harness.close();
          throw new Error("browser session ended before harness finished starting");
        }
        closeHarness = harness.close;
        return harness;
      },
    }, async ({ baseUrl, openPage }) => {
    // 1. Good load -> open detail sheet -> 404 -> HTML 200 -> good load again (same data keeps ref & updates lastUpdatedAt, clears notice) -> changed data replaces ref
    {
      let calls = 0;
      let mode = "ok";
      let payload = makePayload();
      const { page, context } = await openPage({
        contextOptions: { viewport: { width: 1280, height: 800 }, colorScheme: "dark" },
        initScript: `localStorage.setItem(${JSON.stringify(PROMISE_VIEW_KEY_V2)}, "map");`,
        routeHandlers: [
          [/\/__vibesquad\/timeline-promises(?:\?|$)/, (r) => {
            calls += 1;
            if (mode === "404") return r.fulfill({ status: 404, contentType: "application/json", body: "{}" });
            if (mode === "html") return r.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: "<!doctype html><html><body>restarting</body></html>" });
            return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(payload) });
          }],
        ],
        url: `${baseUrl}/?project=vibesquad`,
      });

      await page.getByTestId("pv-map-view").waitFor({ state: "visible", timeout: 20_000 });
      await page.getByTestId("pv-map-part-timeline").click();
      await page.getByTestId("pv-map-drawer").waitFor({ state: "visible" });
      assert.match(await page.getByTestId("pv-detail").innerText(), /Timeline/);

      const initial = await page.evaluate(() => window.__pollState);
      const firstUpdatedTitle = await page.getByTestId("pv-updated-at").getAttribute("title");
      assert.equal(initial.kind, "ok");
      assert.equal(initial.refId, 0);
      assert.equal(initial.refreshError, null);
      assert.match(firstUpdatedTitle ?? "", /^Updated \d{1,2}:\d{2}:\d{2} [AP]M ET$/);

      // 404 during restart: promises & detail sheet stay open, refreshError appears, ref unchanged
      mode = "404";
      await triggerPollAndWait(page, calls, () => calls);
      const after404 = await page.evaluate(() => window.__pollState);
      assert.equal(after404.kind, "ok", "404 after a good load must keep loaded promises instead of switching to absent");
      assert.equal(after404.refId, 0, "404 must keep the existing promises array reference");
      assert.ok(after404.refreshError, "404 after a good load must set refreshError");
      assert.equal(await page.getByTestId("pv-map-view").isVisible(), true);
      assert.equal(await page.getByTestId("pv-map-drawer").isVisible(), true, "detail sheet must stay open across 404");
      assert.equal(await page.getByTestId("pv-refresh-error").isVisible(), true);

      // HTML 200 during restart: promises & detail sheet stay open, refreshError stays, ref unchanged
      mode = "html";
      await triggerPollAndWait(page, calls, () => calls);
      const afterHtml = await page.evaluate(() => window.__pollState);
      assert.equal(afterHtml.kind, "ok", "HTML 200 after a good load must keep loaded promises instead of switching to absent");
      assert.equal(afterHtml.refId, 0, "HTML 200 must keep the existing promises array reference");
      assert.ok(afterHtml.refreshError, "HTML 200 after a good load must keep refreshError");
      assert.equal(await page.getByTestId("pv-map-view").isVisible(), true);
      assert.equal(await page.getByTestId("pv-map-drawer").isVisible(), true, "detail sheet must stay open across HTML 200");
      assert.equal(await page.getByTestId("pv-refresh-error").isVisible(), true);

      // Identical good answer >1s later: clears notice, updates lastUpdatedAt & title, keeps exact promises ref
      await page.waitForTimeout(1150);
      mode = "ok";
      await triggerPollAndWait(page, calls, () => calls);
      const afterRecover = await page.evaluate(() => window.__pollState);
      assert.equal(afterRecover.kind, "ok");
      assert.equal(afterRecover.refreshError, null, "good answer must clear refreshError");
      assert.equal(afterRecover.refId, 0, "identical good answer must keep previous promises array reference");
      assert.ok(afterRecover.lastUpdatedAt > initial.lastUpdatedAt, "identical good answer must still update lastUpdatedAt");
      assert.equal(await page.getByTestId("pv-refresh-error").count(), 0);
      assert.equal(await page.getByTestId("pv-map-drawer").isVisible(), true, "detail sheet must stay open after recovery");
      const secondUpdatedTitle = await page.getByTestId("pv-updated-at").getAttribute("title");
      assert.notEqual(secondUpdatedTitle, firstUpdatedTitle, "Updated hover time (seconds) must advance on identical good poll");

      // Another identical poll with no error also keeps ref and advances lastUpdatedAt
      await page.waitForTimeout(1150);
      await triggerPollAndWait(page, calls, () => calls);
      const afterSame = await page.evaluate(() => window.__pollState);
      assert.equal(afterSame.refId, 0, "repeated identical poll must keep previous promises array reference");
      assert.ok(afterSame.lastUpdatedAt > afterRecover.lastUpdatedAt);
      const thirdUpdatedTitle = await page.getByTestId("pv-updated-at").getAttribute("title");
      assert.notEqual(thirdUpdatedTitle, secondUpdatedTitle);

      // Changed promises content replaces the reference
      payload = makePayload({ pieceDone: true });
      await triggerPollAndWait(page, calls, () => calls);
      const afterPieceChange = await page.evaluate(() => window.__pollState);
      assert.equal(afterPieceChange.refId, 1, "changed promises payload must replace the promises array reference");
      assert.match(await page.getByTestId("pv-detail").innerText(), /Ready to check/);

      // Changed workingUnavailable replaces the reference
      payload = makePayload({ pieceDone: true, workingUnavailable: true });
      await triggerPollAndWait(page, calls, () => calls);
      const afterWuChange = await page.evaluate(() => window.__pollState);
      assert.equal(afterWuChange.refId, 2, "changed workingUnavailable must replace the promises array reference");
      assert.equal(afterWuChange.workingUnavailable, true);

      // Changed gitStatus replaces the reference
      payload = makePayload({
        pieceDone: true,
        workingUnavailable: true,
        gitStatus: { stale: true, asOf: "2026-12-25T13:00:00Z", reason: "git-failed" },
      });
      await triggerPollAndWait(page, calls, () => calls);
      const afterGitChange = await page.evaluate(() => window.__pollState);
      assert.equal(afterGitChange.refId, 3, "changed gitStatus must replace the promises array reference");
      assert.deepEqual(afterGitChange.gitStatus, { stale: true, asOf: "2026-12-25T13:00:00Z", reason: "git-failed" });

      await context.close();
    }

    // 2. Absent first load (404 and HTML 200) stays absent
    for (const [label, handler] of [
      ["404", (r) => r.fulfill({ status: 404, contentType: "application/json", body: "{}" })],
      ["html", (r) => r.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: "<!doctype html>" })],
    ]) {
      const { page, context } = await openPage({
        contextOptions: { viewport: { width: 1280, height: 800 }, colorScheme: "dark" },
        routeHandlers: [[/\/__vibesquad\/timeline-promises(?:\?|$)/, handler]],
        url: `${baseUrl}/?project=vibesquad`,
      });
      await page.getByTestId("harness-absent").waitFor({ state: "visible", timeout: 20_000 });
      const st = await page.evaluate(() => window.__pollState);
      assert.equal(st.kind, "absent", `${label} on first load must remain absent`);
      assert.equal(st.errorMessage, null);
      await context.close();
    }

    // 3. Switching projects between a good load and a 404 transitions to absent for the new project
    {
      const { page, context } = await openPage({
        contextOptions: { viewport: { width: 1280, height: 800 }, colorScheme: "dark" },
        routeHandlers: [
          [/\/__vibesquad\/timeline-promises(?:\?|$)/, (r) => {
            const team = new URL(r.request().url()).searchParams.get("team");
            if (team === "playlab") {
              return r.fulfill({ status: 404, contentType: "application/json", body: "{}" });
            }
            return r.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(makePayload()) });
          }],
        ],
        url: `${baseUrl}/?project=vibesquad`,
      });

      await page.getByTestId("pv-map-view").waitFor({ state: "visible", timeout: 20_000 });
      await page.evaluate(() => window.__setProject("playlab"));
      await page.getByTestId("harness-absent").waitFor({ state: "visible", timeout: 20_000 });
      const st = await page.evaluate(() => window.__pollState);
      assert.equal(st.project, "playlab");
      assert.equal(st.kind, "absent", "404 after switching projects must be absent, not stale old project");
      assert.equal(st.promiseCount, 0);
      await context.close();
    }
    });
  } finally {
    finished = true;
    await closeHarness?.();
  }
});
