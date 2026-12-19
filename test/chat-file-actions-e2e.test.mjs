// idea-2764: right-clicking an assistant chat file link adds "Download" and "Attach to Conference room…" to the
// existing message context menu. Hermetic: fixture runner roster + timeline, mocked fs/read and conference routes,
// no real app data, no external calls. Needs the built dist (ensureDist) that includes the Timeline change.
import test from "node:test";
import assert from "node:assert/strict";
import { toTimeline } from "../server/backend/runner-backend.mjs";
import { browserSkipReason, findBrowser, resolvePlaywright, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const SQUAD = "project";
const CWD = "/workspace/project/worktrees/chat-lane";
const DOC_PATH = "docs/example.md";
const DOC_BYTES = Buffer.from("# Example\n\nBytes: café ✓\n", "utf8");
const agents = [{
  id: "rn-chat-lane", title: "Chat Lane", status: "idle", cwd: CWD, provider: "codex",
  labels: { team: SQUAD, lane: "feature", role: "lead" },
}];
const teams = [{ id: SQUAD, name: "Project", lanes: [{ id: "hub", name: "Hub", hub: true }, { id: "feature", name: "Feature" }] }, { id: "elsewhere", name: "Elsewhere", lanes: [{ id: "hub", name: "Hub", hub: true }, { id: "feature", name: "Feature" }] }];
const room = (id, title, extra = {}) => ({
  id, title, squad: SQUAD, lineup: [], finalizer: 0, slate: "", slateFlagged: false, archived: false,
  docs: [], roundCount: 1, status: "done", ...extra,
});
const ROOMS = [
  room("room-idle", "Idle room"),
  room("room-fresh", "Fresh room", { roundCount: 0, status: undefined }),
  room("room-running", "Running room", { status: "running" }),
  room("room-archived", "Archived room", { archived: true }),
  room("room-other", "Other squad room", { squad: "elsewhere" }),
];
const ELIGIBLE = ["room-idle", "room-fresh"];
const EXCLUDED_TITLES = ["Running room", "Archived room", "Other squad room"];

let extraText = "";
let resolveHits = {};
function timelineEvents() {
  const events = [];
  const add = (type, fields) => events.push({ type, seq: events.length, ts: 1700000000000 + events.length, ...fields });
  add("input", { text: "Where is the example?", owner: true });
  add("output", { text: [
    "Docs: `docs/example.md` is the example.",
    "Source: `src/main.ts` and the folder `docs/`.",
    "Link: [site](https://example.test/page).",
    "Plain assistant text with no file.",
    ...(extraText ? [extraText] : []),
  ].join("\n\n") });
  add("turn_done");
  return events;
}

const pw = resolvePlaywright();
const exe = findBrowser();

async function openChat(t, fn, { viewport = { width: 1280, height: 800 }, readStatus = 200, addDocStatus = 200, rooms = ROOMS, toolRow = false, addDocDelayMs = 0, roomGetDelayMs = 0 } = {}) {
  const unavailable = browserSkipReason({ pw, exe });
  if (unavailable) return t.skip(unavailable);
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe }, async ({ baseUrl, openPage }) => {
    const state = { toolRows: toolRow ? (Array.isArray(toolRow) ? [...toolRow] : [DOC_PATH]) : [], reads: [], resolves: [], resolveDone: [], guards: [], addDocs: [], rounds: [], posts: [], listQueries: [], errors: [], other: [], readStatus, addDocStatus, addDocDelayMs, roomGetDelayMs };
    const { page } = await openPage({
      url: null,
      contextOptions: { viewport, colorScheme: "dark", acceptDownloads: true },
      initScript: `
        localStorage.setItem("vs.vibePicked", "1");
        localStorage.setItem("vs.firstRunDone", "1");
        localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme": "dark"}));
        class FixtureEventSource {
          constructor() {
            window.emitRunner = event => this.onmessage({ data: JSON.stringify(event) });
            setTimeout(() => {
              this.onopen();
              window.emitRunner({ kind: "roster", agents: ${JSON.stringify(agents)} });
            }, 0);
          }
          close() {}
        }
        window.EventSource = FixtureEventSource;
        // Per-name marker: set once THAT name's own response body has been parsed by the app's fetch chain (after Response.json()).
        window.__resolvedNames = [];
        const realFetch = window.fetch.bind(window);
        window.fetch = async (input, init) => {
          const res = await realFetch(input, init);
          const u = String(typeof input === "string" ? input : input?.url ?? input);
          if (!u.includes("/__vibesquad/fs/resolve?")) return res;
          const name = new URL(u, location.href).searchParams.get("name");
          const json = res.json.bind(res);
          res.json = async () => { const v = await json(); queueMicrotask(() => window.__resolvedNames.push(name)); return v; };
          return res;
        };
      `,
      routeHandlers: [
        ["**/api/teams", (route) => route.fulfill({ json: { teams, folders: [] } })],
        [/\/__vibesquad\/log(?:\?|$)/, (route) => route.fulfill({ json: [] })],
        ["**/__vibesquad/first-run/status", (route) => route.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
        ["**/__vibesquad/health", (route) => route.fulfill({ json: { ok: true, lanEnabled: false } })],
        ["**/__vibesquad/runner/status", (route) => route.fulfill({ json: { enabled: true } })],
        [/\/runner\/agents\/[^/]+\/timeline\?/, (route) => route.fulfill({ json: { entries: [...toTimeline(timelineEvents()), ...(state.toolRows.map((filePath, i) => ({ timestamp: "2023-11-14T22:13:30.000Z", seqStart: 90 + i, seqEnd: 90 + i, item: { type: "tool_call", callId: `t-read-${i}`, name: "Read", status: "completed", detail: { type: "read", filePath } } })))], hasOlder: false } })],
        [/\/__vibesquad\/fs\/resolve\?/, async (route) => {
          const name = new URL(route.request().url()).searchParams.get("name");
          state.resolves.push(name);
          await route.fulfill({ json: { ok: true, cwd: CWD, path: resolveHits[name] ?? null } });
          state.resolveDone.push(name); // the response was handed to the page
        }],
        [/\/__vibesquad\/fs\/read\?/, (route) => {
          const url = new URL(route.request().url());
          state.reads.push({ cwd: url.searchParams.get("cwd"), path: url.searchParams.get("path") });
          state.guards.push(url.searchParams.get("guard"));
          if (state.readStatus !== 200) return route.fulfill({ status: state.readStatus, json: { error: "boom" } });
          return route.fulfill({ status: 200, body: DOC_BYTES, headers: { "content-type": "text/markdown", "x-vs-size": String(DOC_BYTES.length), "x-vs-modified": new Date().toISOString() } });
        }],
        [/\/__vibesquad\/conference\//, async (route) => {
          const req = route.request();
          const url = new URL(req.url());
          if (req.method() !== "GET") state.posts.push({ method: req.method(), path: url.pathname });
          if (req.method() === "GET" && url.pathname.endsWith("/rooms")) {
            state.listQueries.push(url.searchParams.get("squad"));
            // Like the real server: only the requested squad's rooms (running/archived ones still come back).
            return route.fulfill({ json: { ok: true, rooms: rooms.filter((r) => r.squad === url.searchParams.get("squad")) } });
          }
          const one = /\/rooms\/([^/]+)$/.exec(url.pathname);
          if (req.method() === "GET" && one) {
            if (state.roomGetDelayMs) await new Promise((r) => setTimeout(r, state.roomGetDelayMs));
            const r = rooms.find((x) => x.id === decodeURIComponent(one[1]));
            return route.fulfill({ json: { ok: true, room: { ...r, rounds: [] } } });
          }
          const docs = /\/rooms\/([^/]+)\/docs$/.exec(url.pathname);
          if (req.method() === "POST" && docs) {
            const body = JSON.parse(req.postData() ?? "{}");
            state.addDocs.push({ roomId: decodeURIComponent(docs[1]), ...body });
            if (state.addDocDelayMs) await new Promise((r) => setTimeout(r, state.addDocDelayMs));
            if (state.addDocStatus !== 200) return route.fulfill({ status: state.addDocStatus, json: { ok: false, error: "Doc limit reached" } });
            return route.fulfill({ json: { ok: true, room: room(decodeURIComponent(docs[1]), "x"), doc: { id: "doc-1", name: body.name, chars: body.text?.length ?? 0, addedAt: new Date().toISOString(), enabled: true, pinned: false, sentInRound: null } } });
          }
          if (/\/round$/.test(url.pathname)) state.rounds.push(url.pathname);
          return route.fulfill({ json: { ok: true } });
        }],
      ],
    });
    page.on("pageerror", (error) => state.errors.push(error.message));
    // Any non-GET request that is not a conference write (e.g. a runner config / mode change) is recorded.
    page.on("request", (rq) => { if (rq.method() !== "GET" && !/\/__vibesquad\/conference\//.test(rq.url())) state.other.push({ method: rq.method(), url: rq.url(), body: rq.postData() ?? "" }); });
    await page.goto(`${baseUrl}/?team=${SQUAD}&agent=rn-chat-lane`);
    const timeline = page.locator(".timeline");
    await timeline.locator(".tl-assistant").first().waitFor();
    const menu = page.getByTestId("custom-context-menu");
    const docLink = timeline.locator(".tl-assistant .tl-file-link", { hasText: DOC_PATH }).first();
    await docLink.waitFor();
    await fn({ page, timeline, menu, docLink, state });
    assert.deepEqual(state.errors, []);
  });
}

const menuLabels = async (menu) => (await menu.getByRole("menuitem").allTextContents()).map((s) => s.trim());
const dialogOf = (page) => page.getByRole("dialog", { name: /Attach to Conference room/i });


async function attachFromLink(page, menu, link) {
  await link.focus();
  await page.keyboard.press("ContextMenu");
  await menu.getByRole("menuitem", { name: /^Attach to Conference room/ }).click();
}
const hidePane = (page) => page.addStyleTag({ content: ".timeline-col { display: none !important; }", });

test("v2-2: regrouping tool rows keeps the dialog, its error and retry; focus returns to the same pane, not <body>", { timeout: 120_000 }, async (t) => {
  await openChat(t, async ({ page, timeline, menu, state }) => {
    const link = timeline.getByTestId("tl-tool-row").first().locator(".bt-target .tl-file-link").first();
    await link.waitFor();
    const original = await link.elementHandle();
    await attachFromLink(page, menu, link);
    const dialog = dialogOf(page);
    await dialog.waitFor();
    await dialog.getByLabel("Conference room").selectOption("room-idle");
    await dialog.getByRole("button", { name: /^Attach/ }).click();
    await dialog.getByRole("button", { name: "Attaching…" }).waitFor();
    state.toolRows.push("docs/other.md");
    await page.evaluate(() => window.emitRunner({ kind: "timeline", agentId: "rn-chat-lane" }));
    await page.waitForFunction((el) => !el.isConnected, original); // the row really was replaced by the group
    await dialog.getByTestId("chat-file-attach-error").waitFor();
    assert.equal(await dialog.isVisible(), true, "dialog survived the regroup");
    state.addDocStatus = 200;
    await dialog.getByRole("button", { name: "Attach", exact: true }).click();
    await dialog.waitFor({ state: "detached" });
    assert.equal(state.addDocs.length, 2);
    await page.waitForTimeout(100);
    const where = await page.evaluate(() => { const a = document.activeElement; return { tag: a?.tagName, inPane: !!a?.closest(".timeline-col") }; });
    assert.notEqual(where.tag, "BODY");
    assert.equal(where.inPane, true, "focus returned inside the source pane");
  }, { toolRow: ["docs/tool-only.md"], addDocDelayMs: 800, addDocStatus: 400 });
});

test("v2-3: focus returns to the invoking link after Escape", { timeout: 120_000 }, async (t) => {
  await openChat(t, async ({ page, menu, docLink }) => {
    await docLink.focus();
    await page.keyboard.press("ContextMenu");
    await menu.getByRole("menuitem", { name: /^Attach to Conference room/ }).click();
    const dialog = dialogOf(page);
    await dialog.waitFor();
    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "detached" });
    await page.waitForFunction(() => document.activeElement?.getAttribute("data-vs-file") === "docs/example.md");
  });
});

test("v2-4: hiding the pane (CSS, still mounted) closes an open menu and an open dialog; nothing is read or written", { timeout: 120_000 }, async (t) => {
  await openChat(t, async ({ page, menu, docLink, state }) => {
    await docLink.click({ button: "right" });
    await menu.waitFor();
    await hidePane(page);
    await menu.waitFor({ state: "detached" });
    assert.equal(state.reads.length, 0);
    assert.deepEqual(state.posts, []);
  });
  await openChat(t, async ({ page, menu, docLink, state }) => {
    await attachFromLink(page, menu, docLink);
    const dialog = dialogOf(page);
    await dialog.waitFor();
    await dialog.getByLabel("Conference room").selectOption("room-idle");
    await hidePane(page);
    await dialog.waitFor({ state: "detached" });
    assert.deepEqual(state.addDocs, [], "no write after the pane was hidden");
  });
});

test("v2-5: a pending Attach whose pane is hidden during the room GET never posts", { timeout: 120_000 }, async (t) => {
  await openChat(t, async ({ page, menu, docLink, state }) => {
    await attachFromLink(page, menu, docLink);
    const dialog = dialogOf(page);
    await dialog.waitFor();
    await dialog.getByLabel("Conference room").selectOption("room-idle");
    await dialog.getByRole("button", { name: /^Attach/ }).click();
    await hidePane(page);
    await page.waitForTimeout(1200);
    assert.deepEqual(state.addDocs, []);
  }, { roomGetDelayMs: 700 });
});

test("v2-6: a structured tool path with trailing whitespace downloads that exact file name", { timeout: 120_000 }, async (t) => {
  await openChat(t, async ({ page, timeline, menu, state }) => {
    const link = timeline.getByTestId("tl-tool-row").first().locator(".bt-target .tl-file-link").first();
    await link.waitFor();
    assert.equal(await link.getAttribute("data-vs-file"), "docs/notes.md ");
    await link.focus();
    await page.keyboard.press("ContextMenu");
    const dl = page.waitForEvent("download");
    await menu.getByRole("menuitem", { name: "Download" }).click();
    await dl;
    assert.equal(state.reads.at(-1).path, "docs/notes.md ");
    assert.equal(state.guards.at(-1), "download");
  }, { toolRow: [CWD + "/docs/notes.md "] });
});

test("r2-4: after a collapsed regroup focus lands on THAT row's group control, not a duplicate link elsewhere", { timeout: 120_000 }, async (t) => {
  await openChat(t, async ({ page, timeline, menu, state }) => {
    // The tool row and the assistant message both link docs/example.md: a pane-wide path query would pick the assistant link.
    const link = timeline.getByTestId("tl-tool-row").first().locator(".bt-target .tl-file-link").first();
    await link.waitFor();
    const original = await link.elementHandle();
    await attachFromLink(page, menu, link);
    const dialog = dialogOf(page);
    await dialog.getByLabel("Conference room").waitFor();
    state.toolRows.push("docs/other.md");
    await page.evaluate(() => window.emitRunner({ kind: "timeline", agentId: "rn-chat-lane" }));
    await page.waitForFunction((el) => !el.isConnected, original);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await dialog.waitFor({ state: "detached" });
    await page.waitForFunction(() => document.activeElement?.getAttribute("data-testid") === "tl-tool-run");
    const at = await page.evaluate(() => ({ tid: document.activeElement?.getAttribute("data-testid"), dup: !!document.activeElement?.closest(".tl-assistant") }));
    assert.equal(at.tid, "tl-tool-run");
    assert.equal(at.dup, false);
  }, { toolRow: [DOC_PATH] });
});

test("r2-4: after the source pane is torn down focus goes to the active chat navigation control, not <body>", { timeout: 120_000 }, async (t) => {
  await openChat(t, async ({ page, timeline, menu }) => {
    const link = timeline.getByTestId("tl-tool-row").first().locator(".bt-target .tl-file-link").first();
    await link.waitFor();
    await attachFromLink(page, menu, link);
    const dialog = dialogOf(page);
    await dialog.getByLabel("Conference room").waitFor();
    await hidePane(page); // paneGone closes the dialog; no pane is visible any more
    await dialog.waitFor({ state: "detached" });
    await page.waitForTimeout(100);
    const at = await page.evaluate(() => ({ tag: document.activeElement?.tagName, current: document.activeElement?.getAttribute("aria-current") }));
    assert.notEqual(at.tag, "BODY");
    assert.ok(at.current, "focus is on the active navigation control (aria-current)");
  }, { toolRow: [DOC_PATH] });
});

// Observable completion: every named resolve was answered AND a valid sibling control that shares the same resolver lifecycle
// (asked after them, same notify/re-render) is on screen, so a regressed link for a rejected name would be visible by now.
async function settled(page, state, names, sibling) {
  const want = [].concat(names);
  const t0 = Date.now();
  while (!want.every((n) => state.resolveDone.includes(n)) && Date.now() - t0 < 10_000) await page.waitForTimeout(25);
  assert.ok(want.every((n) => state.resolveDone.includes(n)), `resolver answered ${want}: ${state.resolveDone}`);
  // Each name's OWN body was parsed by the page (not just fulfilled by the route), then two frames let its notify/re-render land.
  await page.waitForFunction((w) => w.every((n) => window.__resolvedNames.includes(n)), want, { timeout: 10_000 });
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
  if (sibling) await page.locator(".tl-assistant .tl-file-link", { hasText: sibling }).first().waitFor({ timeout: 10_000 });
}
const captureDock = (page) => page.evaluate(() => { window.__dock = []; window.addEventListener("vs:open-right-dock", (e) => window.__dock.push(e.detail)); });
const dockEvents = (page) => page.evaluate(() => window.__dock);

test("r4-1: a resolved prose bare name whose parent holds a POSIX backslash gets no link (no rewritten file)", { timeout: 120_000 }, async (t) => {
  extraText = "See Guide.md for details, then `Zed.md`.";
  resolveHits = { "Guide.md": "docs\\notes/Guide.md", "Zed.md": "docs/z/Zed.md" };
  try {
    await openChat(t, async ({ page, timeline, state }) => {
            await settled(page, state, ["Guide.md", "Zed.md"], /^Zed\.md$/);
      assert.equal(await timeline.locator(".tl-file-link", { hasText: /^Guide\.md$/ }).count(), 0);
      assert.deepEqual(state.reads, []);
    });
  } finally { extraText = ""; resolveHits = {}; }
});

test("r4-1b: a resolved prose bare name with a clean path still links, click reads the literal path", { timeout: 120_000 }, async (t) => {
  extraText = "See Guide.md for details.";
  resolveHits = { "Guide.md": "docs/notes/Guide.md" };
  try {
    await openChat(t, async ({ page, timeline, state }) => {
      const link = timeline.locator(".tl-file-link", { hasText: /^Guide\.md$/ }).first();
      await link.waitFor();
      assert.equal(await link.getAttribute("data-vs-file"), "docs/notes/Guide.md");
      await link.click();
      await page.waitForFunction(() => true);
      const t0 = Date.now();
      while (!state.reads.some((r) => r.path === "docs/notes/Guide.md") && Date.now() - t0 < 10_000) await page.waitForTimeout(50);
      assert.ok(state.reads.some((r) => r.path === "docs/notes/Guide.md" && r.cwd === CWD), JSON.stringify(state.reads));
      assert.deepEqual(state.errors, []);
    });
  } finally { extraText = ""; resolveHits = {}; }
});

test("r4-2: an explicit sibling-worktree absolute inline-code path stays click-only (no actions) and dispatches path + line", { timeout: 120_000 }, async (t) => {
  extraText = "Sibling: `/workspace/project/worktrees/repo/unit/docs/readme.md:3` here.";
  try {
    await openChat(t, async ({ page, timeline, menu, state }) => {
      const link = timeline.locator(".tl-assistant .tl-file-link", { hasText: "worktrees/repo/unit/docs/readme.md:3" }).first();
      await link.waitFor();
      assert.equal(await link.getAttribute("data-vs-file"), null);
      await link.focus();
      await page.keyboard.press("ContextMenu");
      const labels = await menuLabels(menu).catch(() => []);
      assert.ok(!labels.includes("Download"), `no Download on a click-only link: ${labels}`);
      assert.ok(!labels.some((l) => /^Attach to Conference room/.test(l)));
      await page.keyboard.press("Escape");
      await captureDock(page);
      await link.click();
      const ev = await dockEvents(page);
      assert.equal(ev.length, 1);
      assert.equal(ev[0].tab, "Files");
      assert.equal(ev[0].filePath, "worktrees/repo/unit/docs/readme.md");
      assert.equal(ev[0].line, 3);
      const t0 = Date.now();
      while (!state.reads.some((r) => r.path === "worktrees/repo/unit/docs/readme.md") && Date.now() - t0 < 10_000) await page.waitForTimeout(50);
      const rd = state.reads.find((r) => r.path === "worktrees/repo/unit/docs/readme.md");
      assert.ok(rd, JSON.stringify(state.reads));
      assert.equal(state.guards[state.reads.indexOf(rd)], null);
    });
  } finally { extraText = ""; }
});

test("r5-1: explicit POSIX `.\\Guide.md` / `./Guide.md` never become a bare-name lookup of a different indexed Guide.md", { timeout: 120_000 }, async (t) => {
  extraText = "Back: `.\\Guide.md` and dot: `./Guide.md` and `Guide.md` end.";
  resolveHits = { "Guide.md": "docs/notes/Guide.md" };
  try {
    await openChat(t, async ({ page, timeline, state }) => {
      // The plain `Guide.md` is a real bare name: it links to the indexed file and proves the resolver ran for this name.
      const bare = timeline.locator(".tl-assistant .tl-file-link", { hasText: /^Guide\.md$/ });
      await bare.first().waitFor();
      assert.equal(await bare.first().getAttribute("data-vs-file"), "docs/notes/Guide.md");
      await settled(page, state, "Guide.md", /^Guide\.md$/);
      // Backslash token: no link at all (POSIX literal refused). Explicit ./ token: links to the literal workspace file, not the index.
      assert.equal(await timeline.locator(".tl-assistant .tl-file-link", { hasText: ".\\Guide.md" }).count(), 0);
      const dot = timeline.locator(".tl-assistant .tl-file-link", { hasText: "./Guide.md" }).first();
      await dot.waitFor();
      assert.equal(await dot.getAttribute("data-vs-file"), "Guide.md");
      await dot.click();
      const t0 = Date.now();
      while (!state.reads.length && Date.now() - t0 < 10_000) await page.waitForTimeout(50);
      assert.ok(state.reads.some((r) => r.path === "Guide.md"), JSON.stringify(state.reads));
      assert.ok(!state.reads.some((r) => r.path === "docs/notes/Guide.md"), JSON.stringify(state.reads));
    });
  } finally { extraText = ""; resolveHits = {}; }
});

// r6: every spelling the syntax parser would normalise stays out of the bare-name lookup (see the unit table in literal-path.test.mjs).
test("r6-1: inline-code tokens the parser would normalise never look up or open the indexed Guide.md; legit bare names do", { timeout: 120_000 }, async (t) => {
  const bad = [" Guide.md ", "Guide.md ", " Guide.md", "Guide .md", "\tGuide.md", "\u00a0Guide.md", "Guide.md.", "Guide.md,", "Guide.md/", "../Guide.md", "docs\\Guide.md", " Guide.md:3 "];
  extraText = bad.map((b) => `\`${b}\``).join(" ") + " ok `guide.md` `Zed.md` `Zed.md:3`.";
  resolveHits = { "Guide.md": "docs/notes/Guide.md", "Zed.md": "docs/z/Zed.md" };
  try {
    await openChat(t, async ({ page, timeline, state }) => {
      await settled(page, state, ["Zed.md", "guide.md"], /^Zed\.md$/);
      assert.deepEqual([...new Set(state.resolves)].sort(), ["Zed.md", "guide.md"], "only exact bare names were looked up (case kept)");
      assert.equal(await timeline.locator(".tl-assistant [data-vs-file='docs/notes/Guide.md']").count(), 0);
      assert.equal(await timeline.locator(".tl-assistant .tl-file-link", { hasText: /^guide\.md$/ }).count(), 0);
      await captureDock(page);
      await timeline.locator(".tl-assistant .tl-file-link", { hasText: /^Zed\.md:3$/ }).first().click();
      const t0 = Date.now();
      while (!state.reads.some((r) => r.path === "docs/z/Zed.md") && Date.now() - t0 < 10_000) await page.waitForTimeout(50);
      assert.ok(state.reads.some((r) => r.path === "docs/z/Zed.md" && r.cwd === CWD), JSON.stringify(state.reads));
      assert.ok(!state.reads.some((r) => /Guide/.test(r.path)), JSON.stringify(state.reads));
      assert.equal((await dockEvents(page))[0]?.line, 3);
    });
  } finally { extraText = ""; resolveHits = {}; }
});

// r7: a leading hyphen or dot is part of a single filename: it goes to the index like any other bare name (./ and ../ stay explicit literals).
test("r7-1: `-Guide.md` and `.hidden.md` are looked up; hit links to the nested file, miss and ambiguous stay plain", { timeout: 120_000 }, async (t) => {
  extraText = "Try `-Guide.md` and `.hidden.md` and `-Miss.md` and `-Amb.md` and `Zed.md` end.";
  resolveHits = { "-Guide.md": "docs/notes/-Guide.md", ".hidden.md": "docs/.hidden.md", "Zed.md": "docs/z/Zed.md" }; // -Miss.md: null; -Amb.md: null (server answers null for ambiguity)
  try {
    await openChat(t, async ({ page, timeline, menu, state }) => {
      await settled(page, state, ["-Guide.md", ".hidden.md", "-Miss.md", "-Amb.md", "Zed.md"], /^Zed\.md$/);
      assert.deepEqual([...new Set(state.resolves)].sort(), ["-Amb.md", "-Guide.md", "-Miss.md", ".hidden.md", "Zed.md"]);
      const link = (n) => timeline.locator(".tl-assistant .tl-file-link", { hasText: n });
      assert.equal(await link(/^-Guide\.md$/).first().getAttribute("data-vs-file"), "docs/notes/-Guide.md");
      assert.equal(await link(/^\.hidden\.md$/).first().getAttribute("data-vs-file"), "docs/.hidden.md");
      assert.equal(await link(/^-Miss\.md$/).count(), 0);
      assert.equal(await link(/^-Amb\.md$/).count(), 0);
      assert.equal(await timeline.locator(".tl-assistant [data-vs-file='-Guide.md']").count(), 0);
      // r8: hidden paths get no Download/Attach (the guarded read and Conference both refuse them); -Guide.md and a normal file keep both.
      const labelsOf = async (l) => { await l.focus(); await page.keyboard.press("ContextMenu"); const r = await menuLabels(menu).catch(() => []); await page.keyboard.press("Escape"); return r; };
      const hid = await labelsOf(link(/^\.hidden\.md$/).first());
      assert.ok(!hid.includes("Download") && !hid.some((x) => /^Attach to Conference room/.test(x)), `hidden: ${hid}`);
      for (const n of [/^-Guide\.md$/, /^Zed\.md$/]) {
        const ls = await labelsOf(link(n).first());
        assert.ok(ls.includes("Download") && ls.some((x) => /^Attach to Conference room/.test(x)), `${n}: ${ls}`);
      }
      await link(/^\.hidden\.md$/).first().click();
      const t0 = Date.now();
      while (!state.reads.some((r) => r.path === "docs/.hidden.md") && Date.now() - t0 < 10_000) await page.waitForTimeout(50);
      assert.ok(state.reads.some((r) => r.path === "docs/.hidden.md"), JSON.stringify(state.reads));
    });
  } finally { extraText = ""; resolveHits = {}; }
});
