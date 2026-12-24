import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { rolldown } from "rolldown";
import { browserSkipReason, findBrowser, resolvePlaywright, withBrowserSession } from "../scripts/ui-overlap/env.mjs";
import { BROWSER_SLOT_WAIT_MS } from "../scripts/ui-overlap/browser-slots.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

// ── verbs, receipts and the armed store, with only the runner and the network faked ──
const FAKES = {
  "./paseo": `const S = globalThis.__f0;
    export const spawnTeamAgent = async (r) => { S.calls.push(["spawn", r]); if (S.spawnFails) throw new Error("no slot"); return { id: "new" }; };
    export const getPaseoState = () => ({ agents: S.agents });`,
  "./TeamActions": `export const buildName = (i) => ({ title: i.role + " " + (i.job || i.topic), labels: { team: i.team, lane: i.laneId, role: i.role, profile: i.profile, ord: i.ord, ...(i.role === "brainstorm" ? { topic: i.topic } : { job: i.job }) } });`,
  "./ui": "", // components only; it touches the document at load
  "./demoFlag": `export const DEMO = false;`,
};
const S = (globalThis.__f0 = { calls: [], agents: new Map() });
const dir = mkdtempSync(join(tmpdir(), "onechat-fold-f0-"));
const entry = join(ROOT, "test", "onechat-fold-f0-entry.js");
const bundle = await rolldown({
  input: entry, platform: "node", shimMissingExports: true,
  plugins: [{
    name: "fakes",
    resolveId(source) { if (source === entry) return entry; if (source in FAKES) return `\0fake:${source}`; if (source.endsWith(".css")) return "\0css"; },
    load(id) {
      if (id === "\0css") return "";
      if (id.startsWith("\0fake:")) return FAKES[id.slice(6)];
      if (id === entry) return `export * from "../src/oneChatVerbs.ts"; export * from "../src/oneChatReceipts.ts"; export * from "../src/oneChatPrefill.ts"; export { placeGuests } from "../src/councilAsk.ts";`;
    },
  }],
});
await bundle.write({ file: join(dir, "f0.mjs"), format: "esm", codeSplitting: false });
await bundle.close();
const M = await import(pathToFileURL(join(dir, "f0.mjs")));
rmSync(dir, { recursive: true, force: true });
globalThis.window ??= new EventTarget(); // after the import, so browser-only setup in the bundle stays off

const until = async (ok) => { for (let i = 0; i < 300 && !ok(); i++) await new Promise(r => setTimeout(r, 1)); assert.ok(ok(), "settled"); };
const reply = (json, status = 200) => ({ ok: status < 400, status, json: async () => json });
/** Runs one typed line. `routes` maps a path to its reply. */
function harness(routes = {}) {
  S.calls = []; S.agents = new Map(); S.spawnFails = false;
  const notes = [], posts = [], leads = [];
  globalThis.fetch = async (url, init) => {
    const path = String(url).replace("/__vibesquad/", "").split("?")[0];
    if (init?.body) posts.push([path, JSON.parse(init.body)]);
    if (!(path in routes)) return reply({ error: `no route ${path}` }, 404);
    return typeof routes[path] === "function" ? routes[path]() : reply(routes[path]);
  };
  const ctx = { teamId: "sq", laneId: "desk", cwd: "/w", note: (text, tone = "ok") => notes.push([tone, text]), replaceLead: p => leads.push(p) };
  return { notes, posts, leads, run: line => M.runOneChatVerb(M.parseOneChatVerb(line), ctx) };
}

test("only the four verbs parse, and only at the start of the message", () => {
  assert.deepEqual(M.parseOneChatVerb("/idea dark mode\nand tabs"), { verb: "idea", text: "dark mode\nand tabs" });
  assert.deepEqual(M.parseOneChatVerb("  /LOG you hi "), { verb: "log", text: "you hi" });
  assert.deepEqual(M.parseOneChatVerb("/spawn"), { verb: "spawn", text: "" });
  for (const other of ["/ideas x", "/compact", "see /idea x", "/log/file", "", "idea x"]) assert.equal(M.parseOneChatVerb(other), null, other);
});

test("/idea parks in the lane's inbox with the old dump payload", async () => {
  const h = harness({ inbox: { added: [{}], cards: [], summary: "parked 1 idea → Inbox" } });
  await h.run("/idea dark mode");
  assert.deepEqual(h.posts, [["inbox", { text: "dark mode", splitDump: true, defaultLaneId: "desk", teamId: "sq", source: "ui", laneId: "desk" }]]);
  assert.deepEqual(h.notes, [["ok", "parked 1 idea → Inbox"]]);
  const bad = harness();
  await assert.rejects(bad.run("/idea x"), /no route inbox/);
  assert.deepEqual(bad.notes, [], "no receipt for a failure");
  await assert.rejects(bad.run("/idea"), /Usage: \/idea <text>/);
  assert.equal(bad.posts.length, 1, "an empty verb posts nothing");
});

test("/log checks type and length before it posts", async () => {
  const h = harness({ log: { ts: "t" } });
  await assert.rejects(h.run("/log hello there"), /"hello" is not a log type.*needs-you/);
  await assert.rejects(h.run("/log decision"), /Add the text/);
  await assert.rejects(h.run(`/log you ${"x".repeat(241)}`), /241 characters.*240/);
  assert.deepEqual(h.posts, []);
  await h.run("/log Decision ship it");
  assert.deepEqual(h.posts, [["log", { team: "sq", type: "decision", text: "ship it" }]]);
});

test("/council sends only the question, frees the composer at once, then reports the end", async () => {
  const seat = (label, extra) => ({ provider: "p", model: label, family: "f", label, available: true, ...extra });
  let release;
  const h = harness({
    "council/seats": { ok: true, seats: [seat("Off", { available: false }), seat("Checking", { pending: true }), seat("Sol")] },
    "council/ask": () => new Promise(r => { release = () => r(reply({ ask: { askId: "a", status: "ok", text: "yes", ts: "t" } })); }),
  });
  await assert.rejects(h.run("/council why?"), /RiffBot isn't running/);
  S.agents.set("topic", { id: "topic", status: "idle", labels: { team: "sq", lane: "vibesquad", role: "brainstorm", topic: "x" } });
  S.agents.set("other", { id: "other", status: "idle", labels: { team: "zz", lane: "vibesquad", role: "brainstorm" } });
  await assert.rejects(h.run("/council why?"), /RiffBot isn't running/);
  S.agents.set("riff", { id: "riff", status: "idle", labels: { team: "sq", lane: "vibesquad", role: "brainstorm" } });
  await h.run("/council why?");
  assert.deepEqual(h.notes, [["ok", "Asking a second model: why?"]], "returned before the answer");
  await until(() => release);
  assert.deepEqual(h.posts, [["council/ask", { agentId: "riff", guest: { provider: "p", model: "Sol" }, packet: "Owner: why?", question: "why?", lane: "RiffBot" }]]);
  release();
  await until(() => h.notes.length === 2);
  assert.match(h.notes[1][1], /Sol answered/);
});

test("/council says so when no model can answer, and keeps the question in the receipt", async () => {
  const h = harness({ "council/seats": { ok: true, seats: [] } });
  S.agents.set("riff", { id: "riff", status: "idle", labels: { team: "sq", lane: "vibesquad", role: "brainstorm" } });
  await h.run("/council why?");
  await until(() => h.notes.length === 2);
  assert.deepEqual(h.notes[1], ["err", "Second model not reached: no second model is available right now. You asked: why?"]);
});

test("/spawn routes by role, gives a brainstorm a topic, and leaves lead to the dialog", async () => {
  const h = harness();
  S.agents.set("l", { id: "l", status: "idle", labels: { team: "sq", lane: "desk", role: "lead", ord: "7" } });
  await h.run("/spawn implement fix the header");
  const [, req] = S.calls[0];
  assert.equal(req.prompt, "fix the header");
  assert.equal(req.cwd, "/w");
  assert.deepEqual([req.labels.team, req.labels.lane, req.labels.role, req.labels.profile, req.labels.ord, req.labels.stakes], ["sq", "desk", "worker", "implement", "7", "normal"]);
  assert.match(h.notes[0][1], /^Started Implement in desk/);

  await h.run("/spawn UX review look at home");
  assert.equal(S.calls[1][1].labels.profile, "ux-review");
  assert.equal(S.calls[1][1].prompt, "look at home");

  await h.run("/spawn buddy sidebar ideas");
  assert.equal(S.calls[2][1].labels.topic, "sidebar ideas", "without a topic the lane's Buddy would be retired");

  assert.equal(await h.run("/spawn lead take over"), "keep");
  assert.deepEqual(h.leads, ["take over"]);
  await assert.rejects(h.run("/spawn wizard do magic"), /"wizard" is not a role.*implement/);
  await assert.rejects(h.run("/spawn buddy"), /Say what it should do/);
  assert.equal(S.calls.length, 3);
  S.spawnFails = true;
  await assert.rejects(h.run("/spawn implement x"), /no slot/);
  assert.equal(h.notes.length, 3, "no receipt for a failed spawn");
});

test("a registered UI answers its verb, even with no text, until it unregisters", async () => {
  const h = harness();
  const seen = [];
  const off = M.registerVerbUi("council", async text => { seen.push(text); return "keep"; });
  assert.equal(await h.run("/council"), "keep");
  assert.deepEqual(seen, [""]);
  const newer = M.registerVerbUi("council", async () => {});
  off();
  assert.equal(await h.run("/council"), undefined, "an old unregister leaves the newer UI");
  newer();
  await assert.rejects(h.run("/council"), /Usage/);
});

test("arming a chip or a recipient replaces the other", () => {
  const chip = { label: "Answering: x", payload: { send() {} } };
  M.setOneChatRecipient("a");
  M.setOneChatChip(chip);
  assert.deepEqual(M.getOneChatArmed(), { chip, recipient: null });
  M.setOneChatRecipient("b");
  assert.deepEqual(M.getOneChatArmed(), { chip: null, recipient: "b" });
  M.setOneChatChip(null);
  assert.equal(M.getOneChatArmed().recipient, "b", "clearing one leaves the other");
  M.setOneChatRecipient(null);
});

test("receipts stay with their chat, are capped, and are placed by time", () => {
  assert.equal(M.getOneChatReceipts("none"), M.getOneChatReceipts("none"), "stable empty list");
  for (let i = 0; i < 60; i++) M.addOneChatReceipt("c1", `r${i}`);
  const list = M.getOneChatReceipts("c1");
  assert.equal(list.length, 50);
  assert.equal(list.at(-1).text, "r59");
  assert.equal(M.getOneChatReceipts("c2").length, 0);
  const placed = M.placeGuests([1000, 3000], [{ id: "a", ts: new Date(2000).toISOString() }, { id: "b", ts: new Date(4000).toISOString() }]);
  assert.deepEqual([placed.before.map(b => b.map(r => r.id)), placed.tail.map(r => r.id)], [[[], ["a"]], ["b"]]);
});

// ── the real cockpit in demo; demo does not fake the inbox or council routes, so they are stubbed ──
const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
const shots = process.env.VS_TEST_SHOT_DIR;
if (shots) mkdirSync(shots, { recursive: true });

test("One Chat composer: verbs, chip and one-send recipient; other composers are unchanged", { timeout: 180_000 + BROWSER_SLOT_WAIT_MS, skip }, async t => {
  const { build, preview } = await import("vite");
  const react = (await import("@vitejs/plugin-react")).default;
  const outDir = mkdtempSync(join(tmpdir(), "onechat-fold-f0-dist-"));
  t.after(() => rmSync(outDir, { recursive: true, force: true }));
  let spied = false;
  await build({
    configFile: false, root: ROOT, base: "./", logLevel: "error",
    plugins: [{
      name: "f0-spies", enforce: "pre",
      transform(code, id) {
        if (id.endsWith("/src/oneChatPrefill.ts")) return `${code}\nglobalThis.__arm = { setOneChatChip, setOneChatRecipient };\n`;
        if (!id.endsWith("/src/paseo.ts")) return;
        const out = code.replace("export async function sendMessage(", `export async function sendMessage(...a: any[]) {
          if (globalThis.__sendFails) throw new Error("offline");
          (globalThis.__sent ??= []).push([a[0], a[1]]);
          return (realSendMessage as any)(...a);
        }
        async function realSendMessage(`);
        spied = out !== code;
        return `${out}\nglobalThis.__setStatus = (id, status) => upsertLocalAgent({ ...state.agents.get(id), status });\n`;
      },
    }, react()],
    build: { outDir, emptyOutDir: true, minify: false, reportCompressedSize: false },
  });
  assert.ok(spied, "send spy installed");
  const serve = async () => {
    const p = await preview({ configFile: false, root: ROOT, logLevel: "error", build: { outDir }, preview: { port: 0, host: "127.0.0.1" } });
    return { server: p.httpServer, baseUrl: `http://127.0.0.1:${p.httpServer.address().port}` };
  };
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 180_000, chromium: pw.chromium, exe, ensure: null, serve }, async ({ openPage, baseUrl }) => {
    const parked = [];
    let inboxDown = true;
    const routeHandlers = [
      ["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, localAccess: "owner" } })],
      ["**/__vibesquad/council/**", route => route.fulfill({ json: { ok: true, seats: [], asks: [] } })],
      ["**/__vibesquad/inbox*", route => {
        if (route.request().method() !== "POST") return route.fulfill({ json: { cards: [] } });
        if (inboxDown) return route.fulfill({ status: 500, json: { error: "inbox is down" } });
        parked.push(route.request().postDataJSON().text);
        return route.fulfill({ json: { added: [{}], cards: [], summary: "parked 1 idea → Inbox" } });
      }],
    ];
    const open = (path, shell) => openPage({
      url: baseUrl + path, routeHandlers,
      contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
      initScript: `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "${shell}");`,
    });
    const { page } = await open("/?demo=1&view=home", "v2");
    const chat = page.locator("#shell-v2-overlord-chat");
    const area = chat.locator("textarea").first();
    const armed = chat.getByTestId("one-chat-armed");
    const receipts = chat.locator("[data-testid^=one-chat-receipt]:visible");
    const error = chat.getByTestId("send-error");
    const sent = () => page.evaluate(() => globalThis.__sent ?? []);
    const shoot = async name => {
      if (!shots) return;
      for (const colorScheme of ["dark", "light"]) {
        await page.emulateMedia({ colorScheme });
        await page.waitForTimeout(150);
        await page.screenshot({ path: join(shots, `${name}-1440-${colorScheme}.png`) });
      }
      await page.emulateMedia({ colorScheme: "dark" });
    };
    await area.waitFor({ timeout: 15_000 });
    const chatId = await chat.getByTestId("shell-v2-right-chat-to").getAttribute("data-target-id");
    const defaultPlaceholder = await area.getAttribute("placeholder");

    // The menu: verbs first with their usage, only at the start of the message; every row can be reached.
    await area.pressSequentially("/");
    const items = chat.getByTestId("composer-slash-item");
    assert.deepEqual((await items.allInnerTexts()).slice(0, 4).map(x => x.trim().split(/\s/)[0]), ["/idea", "/log", "/council", "/spawn"]);
    assert.match(await items.first().innerText(), /<text>.*Park an idea/s);
    assert.ok(await items.count() > 8, "the verbs push nothing out");
    await shoot("verb-menu");
    await area.press("ArrowUp");
    assert.ok(await items.last().evaluate(el => {
      const r = el.getBoundingClientRect(), m = el.parentElement.getBoundingClientRect();
      return el.getAttribute("aria-selected") === "true" && r.top >= m.top - 1 && r.bottom <= m.bottom + 1;
    }), "the active row is scrolled into view");
    await area.fill("");
    await area.pressSequentially("see /");
    assert.equal((await items.allInnerTexts()).includes("/idea"), false);

    // A verb while the agent is mid-turn: handled, never queued or sent. A failure puts the text back.
    await area.fill("/idea dark mode");
    await area.press("Enter");
    await error.waitFor();
    assert.match(await error.innerText(), /inbox is down/);
    assert.equal(await area.inputValue(), "/idea dark mode");
    inboxDown = false;
    await area.press("Enter");
    await receipts.first().waitFor();
    assert.match(await receipts.first().innerText(), /\bparked 1 idea → Inbox$/);
    assert.equal(await chat.getByTestId("one-chat-receipt-latest").count() <= 1, true);
    assert.equal(await chat.locator("[role=status].one-chat-receipt").count() <= 1, true, "one status node per verb");
    assert.equal(await area.inputValue(), "");
    assert.equal(await error.count(), 0);
    assert.deepEqual(parked, ["dark mode"]);
    assert.deepEqual(await sent(), []);
    assert.equal(await page.evaluate(() => Object.keys(localStorage).some(k => /queue/i.test(k) && localStorage[k].includes("dark mode"))), false, "not queued");

    // One-send recipient: shown, survives a failed send, then the chat is back on its own agent.
    const other = "demo-lead-ui-bois";
    await page.evaluate(id => globalThis.__arm.setOneChatRecipient(id), other);
    assert.match(await armed.innerText(), /^To: /);
    assert.match(await area.getAttribute("placeholder"), /^Message /);
    await page.evaluate(() => { globalThis.__sendFails = true; });
    await area.fill("ship the header");
    await shoot("recipient");
    await area.press("Enter");
    await error.waitFor();
    assert.equal(await area.inputValue(), "ship the header");
    assert.equal(await armed.count(), 1, "still armed after a failure");
    await page.evaluate(() => { globalThis.__sendFails = false; });
    await chat.getByTestId("send-retry").click();
    await armed.waitFor({ state: "detached" });
    assert.deepEqual(await sent(), [[other, "ship the header"]]);
    assert.match(await receipts.last().innerText(), /Sent to .*ship the header$/);
    assert.equal(await area.getAttribute("placeholder"), defaultPlaceholder);
    await page.evaluate(id => globalThis.__setStatus(id, "idle"), chatId);
    await area.fill("and you?");
    await area.press("Enter");
    await page.waitForFunction(() => globalThis.__sent.length === 2);
    assert.equal((await sent())[1][0], chatId, "one send only");

    // A verb spends a one-send recipient too (M2).
    await page.evaluate(id => globalThis.__arm.setOneChatRecipient(id), other);
    await armed.waitFor();
    await area.fill("/idea spend it");
    await area.press("Enter");
    await armed.waitFor({ state: "detached" });
    assert.equal((await sent()).length, 2, "the verb sent nothing to the recipient");

    // A long draft grows the composer; its second line is visible (F13).
    await area.fill("line one\nline two");
    assert.ok(await area.evaluate(el => el.scrollHeight <= el.clientHeight + 1 && el.clientHeight > 40), "two lines fit");
    await area.fill("1\n2\n3\n4\n5\n6\n7\n8\n9\n10");
    assert.ok(await area.evaluate(el => el.clientHeight <= 140 && el.scrollHeight > el.clientHeight), "capped, then scrolls");
    await area.fill("");

    // Reply chip: Esc and ✕ clear it, a verb leaves it, a send goes to its owner and nowhere else.
    const arm = () => page.evaluate(() => globalThis.__arm.setOneChatChip({ label: "Answering: which header?", payload: { send: async text => { globalThis.__reply = text; } } }));
    await arm();
    assert.equal(await armed.getAttribute("data-tone"), "neutral", "no tone given: neutral");
    await area.press("Escape");
    assert.equal(await armed.count(), 0);
    await arm();
    await armed.getByRole("button").click();
    assert.equal(await armed.count(), 0);
    await arm();
    await area.fill("/idea tabs");
    await area.press("Enter");
    await page.waitForFunction(() => document.querySelector("#shell-v2-overlord-chat textarea").value === "");
    assert.equal(await armed.count(), 1);
    await area.fill("the new one");
    assert.equal(await area.getAttribute("aria-label"), "Answering: which header?");
    await shoot("chip");
    if (shots) {
      for (const [width, height] of [[1920, 1080], [320, 720]]) {
        await page.setViewportSize({ width, height });
        await page.waitForTimeout(150);
        await page.screenshot({ path: join(shots, `chip-${width}-dark.png`) });
      }
      await page.setViewportSize({ width: 1440, height: 900 });
    }
    await area.press("Enter");
    await armed.waitFor({ state: "detached" });
    assert.equal(await page.evaluate(() => globalThis.__reply), "the new one");
    assert.equal((await sent()).length, 2);

    // Fold flag off: no verbs offered, a verb is a plain message, as on base.
    await page.evaluate(() => localStorage.setItem("vs.onechat.fold.f0", "off"));
    await page.reload();
    await area.waitFor({ timeout: 15_000 });
    await area.pressSequentially("/");
    assert.equal((await items.allInnerTexts()).some(x => /^\/(idea|log|council|spawn)\b/.test(x.trim())), false, "no verbs in the menu");
    await area.fill("");
    const parkedBefore = parked.length, sentBefore = (await sent()).length;
    await page.evaluate(id => globalThis.__setStatus(id, "idle"), chatId);
    await area.fill("line one\nline two\nline three\nline four");
    assert.equal(await area.evaluate(el => el.style.height), "", "flag off: no inline auto-grow height");
    await area.fill("/idea flag off");
    await area.press("Enter");
    await page.waitForFunction(n => (globalThis.__sent?.length ?? 0) > n, sentBefore);
    assert.equal(parked.length, parkedBefore, "not intercepted");
    await page.evaluate(() => localStorage.removeItem("vs.onechat.fold.f0"));

    // Every other composer: no verbs offered, none intercepted.
    const { page: classic } = await open(`/?demo=1&agent=${other}`, "classic");
    const box = classic.locator(".composer-row textarea").first();
    await box.waitFor({ timeout: 15_000 });
    await box.pressSequentially("/");
    assert.equal((await classic.getByTestId("composer-slash-item").allInnerTexts()).some(x => /idea|council|spawn|log/.test(x)), false);
    const before = parked.length;
    await classic.evaluate(id => globalThis.__setStatus(id, "idle"), other);
    await box.fill("/idea stays a message");
    await box.press("Enter");
    await classic.waitForFunction(() => globalThis.__sent?.length === 1);
    assert.deepEqual(await classic.evaluate(() => globalThis.__sent), [[other, "/idea stays a message"]]);
    assert.equal(parked.length, before);
  });
});

test("fold flag: only 0/off turn F0 off; receipts hide with it", () => {
  const set = v => { globalThis.localStorage = { getItem: () => v }; };
  try {
    for (const [v, on] of [[null, true], ["1", true], ["0", false], ["off", false]]) { set(v); assert.equal(M.oneChatFoldOn("f0"), on, String(v)); }
  } finally { delete globalThis.localStorage; }
});
