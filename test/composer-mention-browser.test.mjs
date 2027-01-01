import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const shotsDir = process.env.VS_TEST_MENTION_SHOTS || join(homedir(), ".cache", "vs-test-tmp", "hub91-mention-2216", "shots");
const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const OVERLORD = "rn-overlord";
const agents = [
  { id: OVERLORD, title: "Overlord", lane: "vibesquad", role: "lead", status: "idle", model: "claude-opus-5-6" },
].map(({ id, title, lane, role, status, model }) => ({
  id,
  title,
  status,
  model,
  cwd: "/workspace/VibeSquad",
  provider: "claude",
  labels: { team: "vibesquad", lane, role },
}));

// Partial roster data allowed by server/teams-file.mjs (id required, name/code optional):
// valid lanes mixed with lanes missing name or both name and code.
const partialTeams = [
  {
    id: "vibesquad",
    name: "VibeSquad",
    color: "#9b72e8",
    paths: ["VibeSquad"],
    lanes: [
      { id: "vibesquad", name: "VibeSquad", hub: true, paths: ["VibeSquad"] },
      { id: "art", code: "Art" }, // missing name (exact @b crash trigger on unpatched code!)
      { id: "bug-chaser", name: "Bug Chaser", code: "Bug" },
      { id: "no-code-no-name" }, // missing both name and code
    ],
  },
];

const session = (t, fn) => withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, fn);

function makeOptions({ teams = partialTeams, fsEntries = [], sendRequests = [] } = {}) {
  return {
    url: null,
    contextOptions: { viewport: { width: 1280, height: 800 }, colorScheme: "dark" },
    initScript: `
      localStorage.setItem("vs.vibePicked", "1");
      localStorage.setItem("vs.shell", "v2");
      localStorage.setItem("vs.firstRunDone", "1");
      localStorage.setItem("vs.skin", "final-mock");
      localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.theme": "dark" }));
      window.EventSource = class {
        constructor() {
          setTimeout(() => {
            this.onopen?.();
            this.onmessage?.({ data: ${JSON.stringify(JSON.stringify({ kind: "roster", agents }))} });
          }, 0);
        }
        close() {}
      };
    `,
    routeHandlers: [
      ["**/api/teams", (route) => route.fulfill({ json: { revision: "rev-test-1", teams, folders: [] } })],
      [/\/__vibesquad\//, (route) => {
        const req = route.request();
        const { pathname } = new URL(req.url());
        if (req.method() === "POST" && (pathname.includes("/send") || pathname.includes("/messages") || pathname.includes("/input") || pathname.includes("/prompt"))) {
          sendRequests.push(`${req.method()} ${pathname}`);
        }
        if (pathname.endsWith("/fs/list")) {
          return route.fulfill({ json: { ok: true, entries: fsEntries } });
        }
        if (pathname.endsWith("/timeline")) return route.fulfill({ json: { entries: [], hasOlder: false } });
        if (pathname.endsWith("/health")) return route.fulfill({ json: { ok: true, role: "owner", lanEnabled: false, exposedIps: [] } });
        if (pathname.endsWith("/runner/status")) return route.fulfill({ json: { enabled: true } });
        if (pathname.endsWith("/first-run/status")) return route.fulfill({ json: { ready: true, providers: [], git: { installed: true } } });
        if (pathname.endsWith("/log")) return route.fulfill({ json: [] });
        if (pathname.endsWith("/proposals/find")) return route.fulfill({ json: { ok: true, items: [] } });
        if (pathname.endsWith("/decisions")) return route.fulfill({ json: { ok: true, items: [] } });
        if (pathname.endsWith("/proposals/stages")) return route.fulfill({ json: { ok: true, stages: {} } });
        if (pathname.includes("/scheduler/")) return route.fulfill({ json: { ok: true, projects: {}, work: [], events: [], pending: {} } });
        if (pathname.endsWith("/leave")) return route.fulfill({ json: { ok: true, projects: [] } });
        if (pathname.includes("/conference/")) return route.fulfill({ json: { ok: true, rooms: [] } });
        if (pathname.endsWith("/timeline-promises")) return route.fulfill({ json: { promises: [] } });
        return route.fulfill({ json: { ok: true } });
      }],
    ],
  };
}

async function openComposer(openPage, baseUrl, opts) {
  const { page } = await openPage(makeOptions(opts));
  const errors = [];
  page.on("pageerror", (err) => errors.push(err.message));
  await page.goto(`${baseUrl}/?team=vibesquad`);
  await page.locator("#station-tab-timeline").click();
  const chat = page.locator("#shell-v2-overlord-chat");
  const ta = chat.locator("textarea");
  await ta.waitFor({ timeout: 10_000 });
  return { page, chat, ta, errors };
}

test("composer @mention: typing @, @b, @bug with partial roster and fs entries does not crash, supports keyboard select, preserves draft/routing, and sends nothing", { skip }, async (t) => {
  mkdirSync(shotsDir, { recursive: true });
  const sendRequests = [];
  const fsEntries = [
    { name: "README.md", path: "README.md", kind: "file" },
    { kind: "file" }, // malformed entry missing path
    null,
  ];
  await session(t, async ({ openPage, baseUrl }) => {
    const { page, chat, ta, errors } = await openComposer(openPage, baseUrl, {
      teams: partialTeams,
      fsEntries,
      sendRequests,
    });

    const initialLabel = await ta.getAttribute("aria-label");
    assert.ok(initialLabel, "composer textarea has a target aria-label");

    // 1. Type prefix + "@"
    await ta.click();
    await ta.type("check with @");
    const menu = chat.getByTestId("composer-mention-menu");
    await menu.waitFor({ timeout: 5_000 });
    assert.equal(await page.getByTestId("root-error").count(), 0, "no root error boundary after typing @");

    const itemsAt = await menu.locator(".composer-menu-item").allInnerTexts();
    assert.ok(itemsAt.includes("@art"), `expected @art in ${JSON.stringify(itemsAt)}`);
    assert.ok(itemsAt.includes("@bug"), `expected @bug in ${JSON.stringify(itemsAt)}`);
    assert.ok(itemsAt.includes("@no-"), `expected @no- in ${JSON.stringify(itemsAt)}`);
    assert.ok(!itemsAt.includes("@"), `must not render bare "@" item in ${JSON.stringify(itemsAt)}`);

    // 2. Type "b" -> exact owner crash path (@b with partial lane missing name)
    await ta.type("b");
    await page.waitForTimeout(150);
    if (await page.getByTestId("root-error").count()) {
      const msg = await page.getByTestId("root-error").innerText();
      await page.screenshot({ path: join(shotsDir, "mention-b-crash.png") });
      assert.fail(`typing @b crashed RootErrorBoundary:\n${msg}`);
    }

    const itemsAtB = await menu.locator(".composer-menu-item").allInnerTexts();
    assert.ok(itemsAtB.includes("@bug"), `expected @bug in ${JSON.stringify(itemsAtB)}`);
    assert.ok(!itemsAtB.includes("@art"), `expected @art filtered out in ${JSON.stringify(itemsAtB)}`);
    await page.screenshot({ path: join(shotsDir, "mention-b-menu.png") });

    // 3. Keyboard selection on @b using ArrowDown/ArrowUp + Tab preserves draft and does not send
    const bugIdx = itemsAtB.indexOf("@bug");
    for (let i = 0; i < bugIdx; i++) await ta.press("ArrowDown");
    await ta.press("Tab");
    assert.equal(await ta.inputValue(), "check with @bug ", "Tab inserts @bug and keeps prefix draft");
    assert.equal(await ta.getAttribute("aria-label"), initialLabel, "routing target label unchanged");
    assert.deepEqual(sendRequests, [], "Tab selection must not send");

    // 4. Type "@bug" with trailing text preserved and select with Enter (no send!)
    await ta.fill("cc @b please review");
    await ta.evaluate((el) => {
      el.focus();
      el.setSelectionRange(5, 5);
    });
    await ta.press("u");
    await ta.press("g");
    await menu.waitFor({ timeout: 5_000 });
    assert.equal(await page.getByTestId("root-error").count(), 0, "no root error boundary after typing @bug");
    const itemsAtBug = await menu.locator(".composer-menu-item").allInnerTexts();
    assert.deepEqual(itemsAtBug, ["@bug"], `expected only @bug for @bug query, got ${JSON.stringify(itemsAtBug)}`);
    await ta.press("Enter");
    assert.equal(await ta.inputValue(), "cc @bug  please review", "Enter inserts @bug and keeps surrounding draft");
    assert.equal(await ta.getAttribute("aria-label"), initialLabel, "routing target label still unchanged");
    assert.equal(await page.getByTestId("root-error").count(), 0, "no root error boundary after selection");
    assert.deepEqual(sendRequests, [], "Enter selection must not send");
    assert.deepEqual(errors, [], `unexpected pageerrors: ${errors.join("; ")}`);
    await page.screenshot({ path: join(shotsDir, "mention-bug-selected.png") });
  });
});
