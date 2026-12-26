import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { toTimeline } from "../server/backend/runner-backend.mjs";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const shotsDir = process.env.VS_TEST_CHAT_MOCK_SHOTS || join(homedir(), ".cache", "vs-test-tmp", "hub-mock2-chat", "shots");
const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const OVERLORD = "rn-overlord";
const agents = [
  { id: OVERLORD, title: "Overlord", lane: "vibesquad", role: "lead", status: "running", model: "claude-opus-5-6" },
  { id: "rn-feature-lead", title: "Feature Lead", lane: "feature", role: "lead", status: "idle" },
].map(({ id, title, lane, role, status, model }) => ({ id, title, status, model, cwd: "/workspace/VibeSquad", provider: "claude", labels: { team: "vibesquad", lane, role } }));
const teams = [{ id: "vibesquad", name: "VibeSquad", color: "#9b72e8", paths: ["VibeSquad"], lanes: [
  { id: "vibesquad", name: "VibeSquad", hub: true, paths: ["VibeSquad"] },
  { id: "feature", name: "Feature", paths: [] },
] }];

const START = Date.parse("2026-12-23T23:00:00Z");
const stamp = events => events.map((event, seq) => ({ ...event, seq, ts: START + seq * 20_000 }));
const tool = (id, name, input, result) => [
  { type: "tool", phase: "call", id, name, input },
  ...(result ? [{ type: "tool", phase: "result", id, ...result }] : []),
];
const history = Array.from({ length: 14 }, (_, n) => [
  { type: "input", owner: true, text: `Question ${n + 1}: how far along is the shared window frame, and what is left before I can try it?` },
  { type: "output", text: `Answer ${n + 1}. The frame is on every station. The chat bar and the narrow layout are left, and both are being checked in a browser now.` },
  { type: "turn_done" },
]).flat();
const events = stamp([
  ...history,
  // Another agent's turn: a failed tool sits between steps that the backstage fold would take.
  { type: "input", text: "Lane review complete", senderId: "rn-feature-lead" },
  { type: "thought", text: "Check the review." },
  ...tool("b1", "Read", { path: "a.md" }, {}),
  ...tool("b2", "Bash", { command: "npm test" }, { isError: true, content: "exit 1" }),
  ...tool("b3", "Read", { path: "b.md" }, {}),
  { type: "output", text: "The review found one failing check." },
  { type: "turn_done" },
  { type: "input", text: "Watch complete", owner: true, serverPing: true },
  { type: "turn_done" },
  { type: "input", owner: true, text: "Should I pick a channel?" },
  { type: "output", text: "Rechecking msg:-1 above; idea-729 covers it, not src/idea-12/x.\n\n```vs:decision\nsummary: Release on the beta channel?\ndecides: Who gets the build first\ndo: Apply prop-1a2b3c4d\nalt: Wait\n```" },
  { type: "turn_done" },
  { type: "input", owner: true, text: "Run the checks again." },
  { type: "thought", text: "Start with the types." },
  ...tool("o1", "Read", { path: "a.md" }, {}),
  ...tool("o2", "Bash", { command: "npm test" }, { isError: true, content: "exit 1" }),
  ...tool("o3", "Bash", { command: "npm run build" }),
]);

const FAKE_SPEECH = `
  window.recognizers = [];
  window.SpeechRecognition = class {
    constructor() { window.recognizers.push(this); this.started = 0; }
    start() { this.started++; }
    stop() { this.onend?.(); }
  };`;
const NO_SPEECH = "delete window.webkitSpeechRecognition; delete window.SpeechRecognition;";

const options = ({ skin = true, theme = "dark", speech = FAKE_SPEECH, viewport = { width: 1920, height: 1040 }, timeline = () => ({ entries: toTimeline(events), hasOlder: false }), find = () => ({ json: { ok: true, items: [] } }) } = {}) => ({
  url: null,
  contextOptions: { viewport, colorScheme: theme },
  initScript: `
    localStorage.setItem("vs.vibePicked", "1");
    localStorage.setItem("vs.shell", "v2");
    localStorage.setItem("vs.firstRunDone", "1");
    ${skin ? 'localStorage.setItem("vs.skin", "final-mock");' : 'localStorage.setItem("vs.skin", "off");'}
    localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.theme": "${theme}" }));
    ${speech}
    window.EventSource = class {
      constructor() { setTimeout(() => { this.onopen?.(); this.onmessage?.({ data: ${JSON.stringify(JSON.stringify({ kind: "roster", agents }))} }); }, 0); }
      close() {}
    };`,
  routeHandlers: [
    ["**/api/teams", route => route.fulfill({ json: { teams, folders: [] } })],
    [/\/__vibesquad\//, route => {
      const { pathname } = new URL(route.request().url());
      if (pathname.endsWith(`/agents/${OVERLORD}/timeline`)) {
        const reply = timeline();
        return route.fulfill(typeof reply === "string" ? { contentType: "text/html", body: reply } : { json: reply });
      }
      if (pathname.endsWith("/timeline")) return route.fulfill({ json: { entries: [], hasOlder: false } });
      if (pathname.endsWith("/health")) return route.fulfill({ json: { ok: true, role: "owner", lanEnabled: false, exposedIps: [] } });
      if (pathname.endsWith("/runner/status")) return route.fulfill({ json: { enabled: true } });
      if (pathname.endsWith("/first-run/status")) return route.fulfill({ json: { ready: true, providers: [], git: { installed: true } } });
      if (pathname.endsWith("/log")) return route.fulfill({ json: [] });
      if (pathname.endsWith("/proposals/find")) return Promise.resolve(find(new URL(route.request().url()).searchParams)).then(reply => route.fulfill(reply));
      if (pathname.endsWith("/decisions")) return route.fulfill({ json: { ok: true, items: [] } });
      if (pathname.endsWith("/proposals/stages")) return route.fulfill({ json: { ok: true, stages: {} } });
      if (pathname.includes("/scheduler/")) return route.fulfill({ json: { ok: true, projects: {}, work: [], events: [], pending: {} } });
      if (pathname.endsWith("/leave")) return route.fulfill({ json: { ok: true, projects: [] } });
      if (pathname.includes("/conference/")) return route.fulfill({ json: { ok: true, rooms: [] } });
      if (pathname.endsWith("/timeline-promises")) return route.fulfill({ json: { promises: [] } });
      return route.fulfill({ json: { ok: true } });
    }],
  ],
});

const session = (t, fn) => withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, fn);
async function openChat(openPage, baseUrl, opts) {
  const { page } = await openPage(options(opts));
  await page.goto(`${baseUrl}/?team=vibesquad`);
  await page.locator("#station-tab-timeline").click();
  const chat = page.locator("#shell-v2-overlord-chat");
  await chat.locator(".timeline").waitFor();
  return { page, chat };
}

test("mock chat: one tool line, teal refs, no answer buttons, screenshots in dark, light and plain", { skip }, async t => {
  mkdirSync(shotsDir, { recursive: true });
  await session(t, async ({ openPage, baseUrl }) => {
    const { page, chat } = await openChat(openPage, baseUrl);
    await chat.getByText("Run the checks again.").waitFor();
    await page.screenshot({ path: join(shotsDir, "chat-dark-1920.png") });

    const lines = await chat.locator(".timeline button.tl-tool[aria-expanded] .boring-toolgroup-summary").allInnerTexts();
    assert.deepEqual(lines, ["3 tools, 1 failed", "3 tools, 1 failed, 1 still running"]);
    assert.equal(await chat.locator(".tl-backstage").count(), 0, "a stretch with a failed tool is not cut up by the backstage fold");

    assert.deepEqual(await chat.locator(".timeline .tl-ref-link").allInnerTexts(), ["msg:-1", "idea-729"]);

    const card = chat.getByTestId("decision-card-inline");
    assert.deepEqual(await card.getByRole("button").allInnerTexts(), ["Open in Decide ↗"]);
    assert.equal(await chat.getByTestId("proposal-apply-card").count(), 0);
    assert.equal(await chat.getByRole("button", { name: /^Apply prop-/ }).count(), 0);

    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
    await page.waitForTimeout(150);
    await page.screenshot({ path: join(shotsDir, "chat-light-1920.png") });
    await page.evaluate(() => { document.documentElement.setAttribute("data-theme", "dark"); document.documentElement.setAttribute("data-plain", "1"); });
    await page.waitForTimeout(150);
    await page.screenshot({ path: join(shotsDir, "chat-plain-1920.png") });
  });
});

test("mock chat: proposals are named by title, never by id, and untitled ones are numbered", { skip }, async t => {
  const TITLED = "prop-0000000a", UNTITLED = "prop-0000000b", FAILED = "prop-0000000c";
  const finds = [];
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const find = async query => {
    const id = query.get("proposalId");
    if (!id) return { json: { ok: true, items: [] } };
    finds.push(`${query.get("teamId")} ${id}`);
    await held;
    if (id === FAILED) return { status: 500, json: { ok: false } };
    return { json: { ok: true, proposal: { id, title: id === TITLED ? "Ship the shared window frame, with the narrow layout and the chat bar" : "" } } };
  };
  const timeline = () => ({ hasOlder: false, entries: toTimeline(stamp([
    { type: "input", owner: true, text: "What is waiting?" },
    { type: "output", text: `Waiting on ${TITLED}, ${UNTITLED} and ${FAILED}.` },
    { type: "turn_done" },
    { type: "input", owner: true, text: "Which one first?" },
    { type: "output", text: `Start here.\n\n\`\`\`vs:promise\nproposal: ${TITLED}\nlane: feature\n\`\`\`` },
    { type: "turn_done" },
  ])) });
  await session(t, async ({ openPage, baseUrl }) => {
    const { page, chat } = await openChat(openPage, baseUrl, { timeline, find });
    const links = chat.getByTestId("tl-proposal-decide");
    await links.first().waitFor();
    for (const text of await links.allInnerTexts()) assert.match(text, /^Open this proposal( \(\d\))? in Decide ↗$/, "while loading");
    release();
    const titled = "Open Ship the shared window frame, with the narrow layout and the chat bar in Decide ↗";
    await links.filter({ hasText: "Ship the shared" }).first().waitFor();
    await page.waitForLoadState("networkidle");
    const texts = await links.allInnerTexts();
    assert.equal(new Set(texts).size, 3, `three proposals, three names: ${texts}`);
    assert.deepEqual([...new Set(texts)].sort(), [titled, "Open this proposal (1) in Decide ↗", "Open this proposal (2) in Decide ↗"]);
    assert.ok(texts.filter(text => text === titled).length >= 1);
    assert.deepEqual([...finds].sort(), [TITLED, UNTITLED, FAILED].map(id => `vibesquad ${id}`), "each is read once, however often it is shown");
    assert.ok(await links.evaluateAll(els => els.every(el => el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().right <= el.closest(".timeline").getBoundingClientRect().right)), "long titles stay inside the chat");
    await page.screenshot({ path: join(shotsDir, "chat-proposal-names.png") });
  });
});

test("new look: View and Apply name the proposal by title on desktop; the phone links to Decide with the id and reads nothing extra", { skip }, async t => {
  await session(t, async ({ openPage, baseUrl }) => {
    for (const [viewport, wanted] of [
      [{ width: 1920, height: 1040 }, ["Apply Fixture 2", "View Fixture 5"]],
      [{ width: 390, height: 844 }, ["Open prop-a3000002 in Decide ↗", "Open prop-a3000005 in Decide ↗"]],
    ]) {
      const read = new Set();
      const { page } = await openPage({
        url: `${baseUrl}/?demo=1&riff=1&team=vibesquad&agent=demo-bs-vs&a3fixture=1`,
        routes: null,
        contextOptions: { viewport },
        initScript: 'localStorage.setItem("vs.skin", "final-mock"); localStorage.setItem("vs.vibePicked", "1");',
        routeHandlers: [[/\/(api|__vibesquad)\//, route => {
          const url = new URL(route.request().url());
          const id = url.searchParams.get("proposalId");
          if (url.pathname.endsWith("/health")) return route.fulfill({ json: { localAccess: "owner" } });
          if (!url.pathname.endsWith("/proposals/find") || !id) return route.fulfill({ status: 404, json: {} });
          read.add(id);
          return route.fulfill({ json: { ok: true, laneId: "studio-scheduler", authorizationState: "none", proposal: {
            id, title: `Fixture ${id.at(-1)}`, summary: "Fixture", status: "open", revision: 2, promise: { kind: "deliver", direction: "Ship", spendingLimit: { maxUnits: 1 } } } } });
        }]],
      });
      const chips = page.locator(".tl-proposal-chip");
      for (const name of wanted) await chips.filter({ hasText: name }).first().waitFor();
      const texts = await chips.allInnerTexts();
      const phone = viewport.width < 600;
      assert.ok(texts.every(text => /prop-/.test(text) === phone), `${viewport.width}: ${texts}`);
      assert.equal(read.has("prop-a3000002"), !phone, "only the new look on desktop looks a title up");
      if (phone) continue;
      const chip = chips.filter({ hasText: "Apply Fixture 2" }).first();
      await chip.click();
      await page.locator('[data-testid="proposal-apply-card"][data-proposal-id="prop-a3000002"]').waitFor();
      assert.equal(await chip.getAttribute("aria-expanded"), "true", "the request still goes by id");
    }
  });
});

test("mock chat: spacing beside the mock, wide and at the narrowest side column", { skip }, async t => {
  await session(t, async ({ openPage, baseUrl }) => {
    for (const viewport of [{ width: 1920, height: 1040 }, { width: 1100, height: 900 }]) {
      const { page, chat } = await openChat(openPage, baseUrl, { viewport });
      await chat.getByText("Run the checks again.").waitFor();
      const at = `at ${viewport.width}px`;
      // The longest usual line; the narrow column has to wrap it, not cut it.
      const line = chat.locator(".timeline button.tl-tool[aria-expanded] .boring-toolgroup-summary").last();
      await line.evaluate(el => { el.textContent = "15 tools, 11 failed, 12 still running"; });
      assert.ok(await line.evaluate(el => el.scrollWidth <= el.clientWidth), `the tool line is not cut ${at}`);
      const m = await chat.evaluate(root => {
        const box = selector => { const r = root.querySelector(selector).getBoundingClientRect(); return { left: r.left, right: r.right, top: r.top, bottom: r.bottom }; };
        const meta = [...root.querySelectorAll(".shell-v2-chat-meta")].at(-1);
        const name = document.createRange();
        name.selectNodeContents(meta.firstChild);
        const card = root.querySelector(".decision-card");
        return {
          well: box(".composer-row"), send: box(".shell-v2-chat-send"), traffic: box(".shell-v2-right-traffic-slot button"),
          nameGap: meta.querySelector("time").getBoundingClientRect().left - name.getBoundingClientRect().right,
          belowCard: card.closest(".tl-assistant").getBoundingClientRect().bottom - card.getBoundingClientRect().bottom,
          radii: [card, card.querySelector("button")].map(el => getComputedStyle(el).borderRadius),
          jump: box(".decision-card button"), actions: box(".tl-assistant:has(.decision-card) > .tl-actions"),
        };
      });
      assert.ok(Math.abs(m.traffic.right - 8 - m.well.right) <= 1, `Agent traffic ends with the message box ${at}`);
      assert.ok(m.well.right - m.send.right <= 16, `Send is on the right ${at}`);
      assert.ok(m.nameGap >= 8 && m.nameGap <= 12, `name to time is ${m.nameGap}px ${at}`);
      assert.ok(m.belowCard <= 10, `${m.belowCard}px empty below the decision card ${at}`);
      assert.deepEqual(m.radii, ["0px", "0px"]);
      assert.ok(m.actions.bottom <= m.jump.top, `the hover actions stay clear of Open in Decide ${at}`);
      await page.close();
    }
  });
});

test("mock chat: mid-turn at 1440 every message box button shares one line, none overlapping", { skip }, async t => {
  await session(t, async ({ openPage, baseUrl }) => {
    const { chat } = await openChat(openPage, baseUrl, { viewport: { width: 1440, height: 900 } });
    await chat.getByRole("button", { name: "Stop", exact: true }).waitFor();
    assert.equal(await chat.getByTestId("one-chat-tools-btn").count(), 1);
    const row = await chat.locator(".composer-row > button").evaluateAll(els => els.map(el => { const r = el.getBoundingClientRect(); return { left: r.left, right: r.right, mid: (r.top + r.bottom) / 2 }; }));
    assert.equal(row.length, 6, "Attach, Stop, Interrupt, model, Dictate, Send");
    row.forEach((b, i) => {
      assert.ok(Math.abs(b.mid - row[0].mid) <= 2, `button ${i + 1} is on the same line: ${JSON.stringify(row)}`);
      if (i) assert.ok(b.left >= row[i - 1].right, `button ${i + 1} clears the one before it: ${JSON.stringify(row)}`);
    });
  });
});

test("mock chat: Full size and back keeps the draft and the reader's place", { skip }, async t => {
  await session(t, async ({ openPage, baseUrl }) => {
    const { page, chat } = await openChat(openPage, baseUrl);
    const box = chat.getByRole("textbox", { name: "Message Overlord" });
    await box.fill("half a thought");
    const list = chat.locator(".timeline");
    const mark = chat.locator(".tl-user").filter({ hasText: "Question 6:" });
    await mark.waitFor();
    await list.evaluate(el => { el.scrollTop = el.scrollHeight; });
    await list.hover();
    await page.mouse.wheel(0, -400);
    await mark.evaluate(el => { const l = el.closest(".timeline"); l.scrollTop += el.getBoundingClientRect().top - l.getBoundingClientRect().top; });
    await page.waitForTimeout(200);
    const offset = () => mark.evaluate(el => Math.round(el.getBoundingClientRect().top - el.closest(".timeline").getBoundingClientRect().top));
    const before = await offset();
    const toggle = page.getByTestId("shell-v2-chat-full-toggle");
    await toggle.click();
    assert.equal(await toggle.innerText(), "Back to side");
    assert.equal(await box.inputValue(), "half a thought");
    await page.screenshot({ path: join(shotsDir, "chat-full-1920.png") });
    await toggle.click();
    await page.waitForTimeout(200);
    assert.equal(await box.inputValue(), "half a thought");
    assert.ok(Math.abs(await offset() - before) <= 2, `place moved from ${before} to ${await offset()}`);
  });
});

test("mock chat: Agent traffic opens from the prompt row and brings its rows into view", { skip }, async t => {
  await session(t, async ({ openPage, baseUrl }) => {
    const { page, chat } = await openChat(openPage, baseUrl);
    const traffic = chat.getByRole("group", { name: "Overlord prompts" }).getByRole("button", { name: "Agent traffic 2", exact: true });
    await traffic.waitFor();
    assert.equal(await chat.getByText("Lane review complete").count(), 0);
    await traffic.press("Enter");
    assert.equal(await traffic.getAttribute("aria-expanded"), "true");
    const row = chat.getByText("Lane review complete");
    await row.waitFor();
    await page.waitForTimeout(100);
    assert.ok(await row.evaluate(el => {
      const r = el.getBoundingClientRect(), l = el.closest(".timeline").getBoundingClientRect();
      return r.top >= l.top - 1 && r.bottom <= l.bottom + 1;
    }), "opened rows are on screen");
    await traffic.press("Enter");
    assert.equal(await chat.getByText("Lane review complete").count(), 0);
  });
});

test("mock chat: Dictate adds words to the draft and never sends; hidden without speech support", { skip }, async t => {
  await session(t, async ({ openPage, baseUrl }) => {
    const { page, chat } = await openChat(openPage, baseUrl);
    const sent = [];
    page.on("request", request => { if (request.method() === "POST" && /\/agents\/.*\/(input|send|steer)/.test(request.url())) sent.push(request.url()); });
    const box = chat.getByRole("textbox", { name: "Message Overlord" });
    const dictate = chat.getByTestId("one-chat-dictate");
    await box.fill("Please");
    await dictate.click();
    assert.equal(await dictate.innerText(), "Stop");
    assert.equal(await dictate.getAttribute("aria-pressed"), "true");
    await page.evaluate(() => window.recognizers[0].onresult({ results: [[{ transcript: "check the build" }]] }));
    assert.equal(await box.inputValue(), "Please check the build");
    await dictate.click();
    assert.equal(await dictate.innerText(), "Dictate");
    await dictate.click();
    await page.evaluate(() => window.recognizers[1].onerror({ error: "not-allowed" }));
    await chat.getByText("Dictation needs permission to use the microphone.").waitFor();
    assert.equal(await dictate.innerText(), "Dictate");
    assert.equal(await box.inputValue(), "Please check the build");
    assert.deepEqual(sent, []);

    const silent = await openChat(openPage, baseUrl, { speech: NO_SPEECH });
    await silent.chat.getByRole("textbox", { name: "Message Overlord" }).waitFor();
    assert.equal(await silent.chat.getByTestId("one-chat-dictate").count(), 0);
  });
});

test("chat says so when a 200 reply carries no history, instead of a TypeError", { skip }, async t => {
  await session(t, async ({ openPage, baseUrl }) => {
    for (const reply of [{ ok: true }, "<!doctype html><title>VibeSquad</title>"]) {
      const { chat } = await openChat(openPage, baseUrl, { timeline: () => reply });
      await chat.getByText("the server's reply had no chat history in it").waitFor();
      assert.equal(await chat.getByText("is not iterable").count(), 0);
    }
  });
});

test("skin off: the chat has none of the mock's controls", { skip }, async t => {
  await session(t, async ({ openPage, baseUrl }) => {
    const { page } = await openPage(options({ skin: false }));
    await page.goto(`${baseUrl}/?team=vibesquad&focus=needs-you`);
    const chat = page.getByRole("region", { name: "Overlord chat" });
    await chat.getByRole("button", { name: "Agent traffic (2)", exact: true }).waitFor();
    assert.equal(await chat.getByTestId("one-chat-dictate").count(), 0);
    assert.equal(await chat.locator(".tl-ref-link").count(), 0);
  });
});

test("mock chat fits a 320px screen", { skip }, async t => {
  await session(t, async ({ openPage, baseUrl }) => {
    const { page } = await openPage(options({ viewport: { width: 320, height: 720 } }));
    await page.goto(`${baseUrl}/?team=vibesquad`);
    await page.waitForTimeout(1500);
    await page.screenshot({ path: join(shotsDir, "chat-320.png") });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  });
});

/** Contrast of an element's text on the first solid background behind it. */
const textContrast = locator => locator.evaluate(el => {
  const rgb = value => (value.match(/[\d.]+/g) ?? []).map(Number);
  const lum = ([r, g, b]) => [r, g, b].map(v => v / 255).map(v => v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
    .reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
  let node = el, back;
  for (; node; node = node.parentElement) {
    back = rgb(getComputedStyle(node).backgroundColor);
    if (back.length === 3 || back[3] === 1) break;
  }
  const [a, b] = [lum(rgb(getComputedStyle(el).color)), lum(back)].sort((x, y) => y - x);
  return (a + 0.05) / (b + 0.05);
});

for (const theme of ["dark", "light"]) {
  test(`mock chat, ${theme}: a pointed-at tool line stays readable, agent traffic has names, Settings and Secure input use plain words`, { skip }, async t => {
    await session(t, async ({ openPage, baseUrl }) => {
      const { page, chat } = await openChat(openPage, baseUrl, { theme });
      const line = chat.locator(".timeline button.tl-tool[aria-expanded]").last();
      await line.hover();
      await page.waitForTimeout(300);
      const lineRatio = await textContrast(line.locator(".boring-toolgroup-summary"));
      assert.ok(lineRatio >= 4.5, `tool line under the pointer is ${lineRatio.toFixed(2)} to 1`);

      await chat.getByRole("button", { name: "Agent traffic 2", exact: true }).click();
      const names = chat.locator(".shell-v2-chat-traffic .shell-v2-chat-meta");
      await names.first().waitFor();
      assert.match(await names.first().innerText(), /^Feature Lead/);
      assert.equal((await names.allInnerTexts()).some(text => text.includes("rn-")), false);

      await chat.getByRole("button", { name: /^More composer controls/ }).click();
      await page.getByTestId("composer-secret-btn").click();
      const secret = await page.getByTestId("secret-input-popover").innerText();
      assert.match(secret, /Saved in a private file/);
      assert.doesNotMatch(secret, /0600|\.vibesquad/);

      await page.getByTestId("secret-cancel-btn").click();
      await page.getByTestId("shell-v2-mock-more-trigger").click();
      await page.getByRole("button", { name: "Settings" }).last().click();
      const done = page.getByRole("button", { name: "Done", exact: true });
      await done.waitFor();
      for (const state of ["rest", "hover"]) {
        if (state === "hover") { await done.hover(); await page.waitForTimeout(300); }
        const ratio = await textContrast(done);
        assert.ok(ratio >= 4.5, `Done, ${state}, is ${ratio.toFixed(2)} to 1`);
      }
      await page.getByTestId("settings-nav-projects").click();
      await page.getByRole("button", { name: "Copy settings as text", exact: true }).waitFor();
      await page.getByTestId("project-toggle-0").click();
      await page.getByRole("checkbox", { name: "Crunch mode", exact: true }).first().waitFor();
      await page.locator('[data-testid="project-advanced-0"] > summary').click();
      await page.getByRole("button", { name: "Add an area", exact: true }).first().waitFor();
      await page.getByTestId("settings-nav-about").click();
      await page.getByRole("button", { name: "Restart agent service", exact: true }).waitFor();
      assert.match(await page.getByTestId("settings-unstick").innerText(), /Nothing closes until you choose/);
    });
  });
}

test("mock desktop: Overlord link focuses One Chat instead of mounting Overlord twice (idea-3616)", { skip }, async t => {
  await session(t, async ({ openPage, baseUrl }) => {
    const linkAgents = [
      { id: OVERLORD, title: "Overlord", status: "idle", model: "claude-opus-5-6", cwd: "/workspace/VibeSquad", provider: "claude", labels: { team: "vibesquad", lane: "vibesquad", role: "lead" } },
      { id: "rn-riffbot", title: "RiffBot", status: "idle", model: "claude-opus-5-6", cwd: "/workspace/VibeSquad", provider: "claude", labels: { team: "vibesquad", lane: "vibesquad", role: "brainstorm" } },
      { id: "rn-buddy", title: "Buddy", status: "idle", model: "claude-opus-5-6", cwd: "/workspace/VibeSquad", provider: "claude", labels: { team: "vibesquad", lane: "feature", role: "brainstorm" } },
      { id: "rn-worker", title: "Worker", status: "running", model: "claude-opus-5-6", cwd: "/workspace/VibeSquad", provider: "claude", labels: { team: "vibesquad", lane: "feature", role: "worker" } },
    ];
    const openWith = async (urlPath, roster = linkAgents) => {
      const opts = options({ viewport: { width: 1440, height: 900 } });
      opts.initScript = opts.initScript.replace(JSON.stringify(JSON.stringify({ kind: "roster", agents })), JSON.stringify(JSON.stringify({ kind: "roster", agents: roster })));
      const { page } = await openPage({ ...opts, url: baseUrl + urlPath });
      await page.locator("#shell-v2-overlord-chat").waitFor();
      await page.waitForTimeout(400);
      return page;
    };
    const stateOf = page => page.evaluate(() => ({
      search: location.search,
      cockpit: !!document.querySelector('[data-testid="shell-v2-cockpit-grid"]'),
      chatCol: document.querySelectorAll('[data-testid="boring-chat-column"]').length,
      overlordChat: document.querySelectorAll('#shell-v2-overlord-chat').length,
      drawers: document.querySelectorAll('.drawer').length,
    }));

    // 1. Cold link to Overlord mounts Overlord once (in One Chat), keeping cockpit open.
    const p1 = await openWith(`/?team=vibesquad&agent=${OVERLORD}`);
    const s1 = await stateOf(p1);
    assert.equal(s1.cockpit, true, "Overlord link stays in cockpit");
    assert.equal(s1.chatCol, 0, "Overlord link does not open a second chat column");
    assert.equal(s1.overlordChat, 1, "Overlord One Chat stays mounted once");
    assert.equal(new URLSearchParams(s1.search).get("agent"), null, "Overlord link canonicalizes off ?agent=");
    await p1.reload();
    await p1.locator("#shell-v2-overlord-chat").waitFor();
    await p1.waitForTimeout(400);
    const s1Reload = await stateOf(p1);
    assert.equal(s1Reload.cockpit, true, "reload keeps cockpit");
    assert.equal(s1Reload.chatCol, 0, "reload does not open a second Overlord");

    // 2. Opening Overlord card from Project overview focuses One Chat without opening a second chat column.
    await p1.getByTestId("shell-v2-mock-more-trigger").click();
    await p1.getByTestId("shell-v2-mock-overview").click();
    await p1.getByTestId("boring-project-core-overlord").click();
    await p1.waitForTimeout(300);
    const sCard = await stateOf(p1);
    assert.equal(sCard.cockpit, true, "Overlord card returns to cockpit");
    assert.equal(sCard.chatCol, 0, "Overlord card does not open a second chat column");
    await p1.close();

    // 3. RiffBot, Buddy, and worker links still open a separate chat column beside the Overlord.
    for (const id of ["rn-riffbot", "rn-buddy", "rn-worker"]) {
      const p = await openWith(`/?team=vibesquad&agent=${id}`);
      const s = await stateOf(p);
      assert.equal(s.chatCol, 1, `${id} opens beside One Chat`);
      assert.equal(s.overlordChat, 1, `${id} keeps One Chat mounted`);
      await p.close();
    }

    // 4. Back/Forward between Buddy and an Overlord URL keeps Overlord single.
    const pNav = await openWith(`/?team=vibesquad&agent=rn-buddy`);
    await pNav.getByTestId("boring-chat-column").waitFor();
    await pNav.keyboard.press("Shift");
    await pNav.evaluate(id => {
      history.pushState(null, "", `/?team=vibesquad&agent=${id}`);
      window.dispatchEvent(new PopStateEvent("popstate"));
    }, OVERLORD);
    await pNav.waitForTimeout(400);
    const sFwd = await stateOf(pNav);
    assert.equal(sFwd.cockpit, true, "pop to Overlord lands in cockpit");
    assert.equal(sFwd.chatCol, 0, "pop to Overlord does not double-mount");
    await pNav.close();

    // 5. No-Overlord roster still opens RiffBot in the chat column.
    const noOverlord = linkAgents.filter(a => a.id !== OVERLORD);
    const pNo = await openWith(`/?team=vibesquad&agent=rn-riffbot`, noOverlord);
    const sNo = await stateOf(pNo);
    assert.equal(sNo.chatCol, 1, "without Overlord, RiffBot link still opens chat column");
    await pNo.close();

    // 6. Cold Overlord link with ?focus=usage (coldUsage set) still opens One Chat on desktop;
    //    bare ?focus=usage without an Overlord link stays on Usage.
    const pCold = await openWith(`/?team=vibesquad&agent=${OVERLORD}&focus=usage`);
    const sCold = await stateOf(pCold);
    assert.equal(sCold.cockpit, true, "cold Overlord link with focus=usage opens cockpit");
    assert.equal(sCold.chatCol, 0, "cold Overlord link with focus=usage does not open a second chat column");
    assert.equal(sCold.overlordChat, 1, "cold Overlord link with focus=usage mounts One Chat once");
    assert.equal(await pCold.locator(".usage-mock-frame").count(), 0, "cold Overlord link does not stay on Usage");
    await pCold.close();

    const pUsage = await openWith(`/?team=vibesquad&focus=usage`);
    await pUsage.locator(".usage-mock-frame").waitFor();
    assert.equal(await pUsage.locator(".usage-mock-frame").isVisible(), true, "bare ?focus=usage stays on Usage");
    await pUsage.close();
  });
});
