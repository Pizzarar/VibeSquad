import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const SHOTS_DIR = process.env.WF_MOCK_SHOTS || "";
const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const PAGE = (accent) => `<!doctype html><html><head><style>body{margin:0;background:#21163d;color:#f7f0ff;font:28px sans-serif}header{padding:22px 26px;background:#54428a;font-weight:700}main{display:grid;grid-template-columns:430px 1fr;gap:42px;padding:26px}.l{height:740px;background:#140c26}.c{height:360px;padding:24px;background:${accent};color:#140c26;font-weight:700}</style></head><body><header>Sample screen</header><main><div class="l"></div><div><h1>Sample question</h1><div class="c">First option</div></div></main></body></html>`;
const PICTURE = '<svg xmlns="http://www.w3.org/2000/svg" width="1440" height="900"><rect width="1440" height="900" fill="#33255c"/><rect x="40" y="120" width="1360" height="700" fill="#140c26"/></svg>';
const FILE = (v) => `/data/mock-artifacts/ma_one/v${v}.html`;

function makeApi() {
  const state = { versions: [], riffs: [], prompts: [], failList: false, holdRiff: null, holdSpec: null, failRiff: false, screens: true, made: [], extra: {} };
  const row = (version, createdBy, note, accent) => ({ version, title: null, createdAt: "2026-12-20T19:00:00.000Z", createdBy, note, file: FILE(version), html: PAGE(accent) });
  const handle = async (route, url) => {
    const base = "/__vibesquad/mock-artifacts";
    const method = route.request().method();
    const rest = url.pathname.slice(base.length);
    if (rest === "/screens") {
      return route.fulfill({ json: { ok: true, screens: !state.screens ? [] : [{ id: "decide-dark", screenId: "decide", name: "Decide", theme: "dark", capturedAt: "2026-12-20T19:00:00.000Z", pngUrl: `${base}/picture.svg` }] } });
    }
    if (rest === "/picture.svg") return route.fulfill({ contentType: "image/svg+xml", body: PICTURE });
    if (rest === "/from-screen" && method === "POST") {
      state.versions = [row(1, "snapshot", null, "#b5a5d8")];
      return route.fulfill({ json: { ok: true, artifactId: "ma_one", version: 1, screenId: "decide" } });
    }
    if (rest === "" && method === "POST") { // a pasted page or a picture of the running app
      const body = route.request().postDataJSON();
      state.made.push({ title: body.title ?? null, bytes: body.html.length, html: body.html });
      const id = `ma_new${state.made.length}`;
      if (state.made.length === 1) state.versions = [{ ...row(1, "import", null, "#fff"), title: body.title ?? null, html: body.html }];
      state.extra[id] = { ...row(1, "import", null, "#fff"), title: body.title ?? null, html: body.html };
      return route.fulfill({ json: { ok: true, artifactId: state.made.length === 1 ? "ma_one" : id, version: 1 } });
    }
    if (rest === "/from-spec") {
      if (state.holdSpec) await state.holdSpec;
      state.extra.ma_new99 = { ...row(1, "seat", null, "#fff"), title: "Drawn from words" };
      return route.fulfill({ json: { ok: true, artifactId: "ma_new99", version: 1 } });
    }
    const other = /^\/(ma_new\d+)$/.exec(rest);
    const list = /^\/(ma_new\d+)\/versions$/.exec(rest);
    if (list && state.extra[list[1]]) { const { html: _h, ...v } = state.extra[list[1]]; return route.fulfill({ json: { ok: true, versions: [v] } }); }
    if (other && state.extra[other[1]]) return route.fulfill({ json: { ok: true, ...state.extra[other[1]] } });
    if (rest === "/ma_one/riff") {
      const body = route.request().postDataJSON();
      state.riffs.push(body.instruction);
      if (state.holdRiff) await state.holdRiff;
      if (state.failRiff) return route.fulfill({ status: 504, json: { ok: false, error: "SEAT_TIMEOUT", message: "Seat timed out" } });
      const version = state.versions.length + 1;
      state.versions.push(row(version, "seat", body.instruction, version === 2 ? "#ffc46c" : "#4fd6cf"));
      return route.fulfill({ json: { ok: true, artifactId: "ma_one", version } });
    }
    if (rest === "/ma_one/versions") {
      if (!state.versions.length) return route.fulfill({ status: 404, json: { ok: false, error: "MOCK_NOT_FOUND", message: "Unknown mock artifact" } }); // as server/mock-artifacts-routes.mjs does
      return route.fulfill({ json: { ok: true, versions: state.versions.map(({ html: _h, ...v }) => v) } });
    }
    if (rest === "/ma_one") {
      const v = state.versions.find((x) => x.version === Number(url.searchParams.get("version")));
      return v ? route.fulfill({ json: { ok: true, ...v } }) : route.fulfill({ status: 404, json: { ok: false, error: "unknown mock artifact" } });
    }
    return route.fulfill({ status: 404, json: { ok: false, error: "unknown mock artifact" } });
  };
  return { state, handle };
}

const contextFor = (api, { width = 1920, height = 1040, theme = "dark", plain = false, skin = "final-mock" } = {}) => ({
  contextOptions: { viewport: { width, height }, colorScheme: theme },
  initScript: `if (window.top === window) { // not inside the sandboxed preview frames
    localStorage.setItem("vs.vibeMigratedNormal", "1");
    localStorage.setItem("vs.vibePicked", "1");
    localStorage.setItem("vs.shell", "v2");
    localStorage.setItem("vs.skin", ${JSON.stringify(skin)});
    localStorage.setItem("vs.theme", ${JSON.stringify(theme)});
    ${plain ? 'document.addEventListener("DOMContentLoaded", () => { document.documentElement.dataset.plain = "1"; });' : ""}
    localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.vibe": "boring", "app.theme": ${JSON.stringify(theme)} }));
    }`,
  routes: (context) => context.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname.startsWith("/__vibesquad/mock-artifacts")) return api.handle(route, url);
    if (/^\/api\/agents\/[^/]+\/prompt/.test(url.pathname)) { api.state.prompts.push(url.pathname); return route.fulfill({ json: { ok: true } }); }
    if (url.pathname === "/api/teams") return route.fulfill({ json: TEAMS_REGISTRY });
    if (url.pathname === "/__vibesquad/health") return route.fulfill({ json: { ok: true, role: "owner" } });
    if (url.pathname === "/__vibesquad/first-run/status") return route.fulfill({ status: 404 });
    if (url.pathname === "/__vibesquad/log") return route.fulfill({ json: [] });
    if (url.pathname === "/__vibesquad/decisions" || url.pathname === "/__vibesquad/proposals/find") return route.fulfill({ json: { ok: true, items: [] } });
    if (url.pathname === "/__vibesquad/proposals/stages") return route.fulfill({ json: { ok: true, stages: {} } });
    if (url.pathname === "/__vibesquad/leave") return route.fulfill({ json: { ok: true, projects: [{ id: "vibesquad", keepBuilding: false }] } });
    if (url.pathname.startsWith("/__vibesquad/")) return route.fulfill({ json: { ok: true } });
    return route.continue();
  }),
  url: null,
  defaultTimeout: 10_000,
});

async function openWireframe(page, baseUrl) {
  await page.goto(`${baseUrl}/?demo=1&riff=1&team=vibesquad`, { waitUntil: "domcontentloaded" });
  // On a narrow window no tab fits and the strip is empty: every page is then in the More menu beside it.
  const strip = page.getByTestId("shell-v2-station-strip");
  const more = page.locator("summary.shell-v2-station-more-summary");
  await strip.locator("[data-station-id]").or(more).filter({ visible: true }).first().waitFor({ timeout: 20_000 });
  const tab = strip.locator('[data-station-id="wireframe"]');
  if (await tab.count() && await tab.first().isVisible()) await tab.first().click();
  else {
    await more.click();
    await page.locator(".shell-v2-station-more").getByRole("button", { name: /^Wireframe/ }).first().click();
  }
  await page.getByTestId("wireframe-unified").waitFor();
}

const composer = (page) => page.locator("#shell-v2-overlord-chat .composer textarea");
async function riffInChat(page, text) {
  await page.getByTestId("mock-riff-arm").click();
  await page.getByText(/^Riffing on Decide, version \d+$/).first().waitFor();
  await composer(page).fill(text);
  await composer(page).press("Enter");
}

async function lowContrast(page) {
  return page.evaluate(() => {
    const canvas = document.createElement("canvas"); canvas.width = canvas.height = 1;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    const rgba = (c) => { ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = c; ctx.fillRect(0, 0, 1, 1); return [...ctx.getImageData(0, 0, 1, 1).data]; };
    const lum = (c) => c.slice(0, 3).map((v) => v / 255).map((s) => (s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4)).reduce((n, v, i) => n + v * [0.2126, 0.7152, 0.0722][i], 0);
    const bad = [];
    for (const el of document.querySelectorAll(".wf-steps :is(b, span), .wfl :is(b, span, p, button, select), .wf-mockbar :is(button, span, select), .wf-station :is(button, b, span, p, em)")) {
      if (!el.checkVisibility() || !el.textContent.trim() || el.closest(".mock-b1, .mock-b2, .wfl-pic, .mock-rule")) continue; // pixel buttons draw their own fill image
      let at = el; let bg = [0, 0, 0, 0];
      while (at && bg[3] < 255) { bg = rgba(getComputedStyle(at).backgroundColor); at = at.parentElement; }
      const a = lum(rgba(getComputedStyle(el).color)); const b = lum(bg);
      const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      if (ratio < 4.5) bad.push(`${el.textContent.trim().slice(0, 40)}: ${ratio.toFixed(2)}`);
    }
    return bad;
  });
}
const shot = async (page, name) => { if (SHOTS_DIR) { await page.waitForTimeout(300); await page.screenshot({ path: join(SHOTS_DIR, `${name}.png`), animations: "disabled" }); } };

test("Wireframe final-mock: Mock, Riff, Make and Implement run end to end without sending anything by themselves", { skip, timeout: 150_000 }, async (t) => {
  if (SHOTS_DIR) mkdirSync(SHOTS_DIR, { recursive: true });
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 140_000, chromium: pw.chromium, exe }, async ({ baseUrl, openPage }) => {
    const api = makeApi();
    const { page } = await openPage({ label: "wireframe-mock", ...contextFor(api) });
    const pageErrors = [];
    page.on("pageerror", (e) => pageErrors.push(e.message));
    await openWireframe(page, baseUrl);
    const ramp = page.getByTestId("shell-v2-station-ramp").filter({ hasText: "Wireframe" });
    const step = (id) => page.getByTestId(`wf-step-${id}`);

    // Nothing loaded yet: a picked screen without a mock starts at Mock and the later steps are off.
    await page.getByTestId("wf-screen-picker").selectOption("decide");
    await page.getByTestId("wf-view-mock").click();
    await page.getByTestId("wfl-mock").filter({ visible: true }).waitFor();
    for (const id of ["riff", "make", "implement"]) assert.equal(await step(id).isDisabled(), true, `${id} needs a mock`);
    assert.match(await ramp.innerText(), /Wireframe: Decide/);

    // Plain words pasted into HTML are refused, not sent to an agent.
    await page.getByTestId("wfl-start-html").filter({ visible: true }).click();
    await page.getByTestId("wfl-html").fill("just some words");
    await page.getByTestId("wfl-html-start").click();
    await page.getByText("That does not look like HTML.", { exact: false }).waitFor();
    // Blank boxes opens Boxes; the step bar stays and brings us back.
    await page.getByTestId("wfl-start-boxes").filter({ visible: true }).click();
    assert.equal(await page.getByTestId("wf-view-boxes").getAttribute("aria-selected"), "true");
    await shot(page, "wireframe-boxes-dark");
    assert.deepEqual(await lowContrast(page), []);
    await step("mock").click();
    await page.getByTestId("wfl-start-screen").filter({ visible: true }).click();
    await shot(page, "wireframe-mock-dark");

    // Start from the real screen -> Riff.
    await page.getByTestId("mock-screen-decide-dark").filter({ visible: true }).click();
    await page.getByTestId("wfl-riff").waitFor();
    assert.equal(await step("riff").getAttribute("aria-current"), "step");
    const stage = await page.getByTestId("mock-frame-stage").boundingBox();
    assert.equal(Math.round(stage.width), 864);
    assert.equal(Math.round(stage.height), 540);
    assert.equal(await page.getByTestId("mock-undo").isDisabled(), true, "nothing to undo at version 1");

    // Two riffs through the One Chat.
    await riffInChat(page, "Make the lean option bigger");
    await page.getByTestId("wfl-version-2").waitFor();
    await riffInChat(page, "Hide the details until I tap");
    await page.getByTestId("wfl-version-3").waitFor();
    assert.deepEqual(api.state.riffs, ["Make the lean option bigger", "Hide the details until I tap"]);
    assert.match(await page.getByTestId("wfl-version-3").innerText(), /“Hide the details until I tap”/);
    await page.waitForFunction(() => document.querySelectorAll(".wfl-versions iframe").length === 3);
    assert.equal(await page.locator(".wfl-versions button iframe").count(), 0, "a preview frame never sits inside a button");
    assert.equal(await page.locator('.wfl-versions iframe[data-scripts="on"]').count(), 0);
    assert.deepEqual(await lowContrast(page), []);
    await page.getByTestId("mock-riff-arm").click();
    await page.getByText("Riffing on Decide, version 3").first().waitFor();
    const chip = await page.getByTestId("one-chat-armed").evaluate(el => {
      const box = el.getBoundingClientRect(), css = getComputedStyle(el), composer = el.closest(".composer");
      const probe = composer.appendChild(document.createElement("i"));
      probe.style.color = "var(--violet)";
      const violet = getComputedStyle(probe).color;
      probe.remove();
      return { bottom: box.bottom, prompts: composer.querySelector(".shell-v2-right-prompts").getBoundingClientRect().top, row: composer.querySelector(".composer-row").getBoundingClientRect().top, fill: css.backgroundColor, violet };
    });
    assert.ok(chip.bottom <= chip.prompts && chip.prompts < chip.row, `the riff chip sits above the Status row: ${JSON.stringify(chip)}`);
    assert.equal(chip.fill, chip.violet, "the riff chip is solid purple");
    await shot(page, "wireframe-riff-dark");
    await page.evaluate(() => { document.documentElement.dataset.plain = "1"; });
    await shot(page, "wireframe-riff-plain");
    assert.deepEqual(await lowContrast(page), []);
    await page.evaluate(() => { delete document.documentElement.dataset.plain; });

    // Undo shows the version before.
    await page.getByTestId("mock-undo").click();
    await page.waitForFunction(() => document.querySelector('[data-testid="wfl-version-2"]')?.getAttribute("aria-current") === "true");

    // Make: pick one. The pick survives a trip to Riff, and leaving Riff dropped the chip.
    await page.getByTestId("wfl-to-make").click();
    assert.equal(await page.getByText(/^Riffing on Decide/).count(), 0, "leaving Riff clears its chip");
    assert.equal(await page.getByTestId("wfl-to-implement").isDisabled(), true);
    await page.getByTestId("wfl-pick-3").click();
    assert.equal(await page.getByTestId("wfl-pick-3").getAttribute("aria-pressed"), "true");
    await page.waitForFunction(() => document.querySelectorAll(".wfl-make iframe").length >= 2);
    assert.deepEqual(await lowContrast(page), []);
    await shot(page, "wireframe-make-dark");
    await page.getByTestId("wfl-to-implement").click();

    // Implement: drafts one request, never sends, and a second click does not add it twice.
    await page.getByRole("img", { name: "Decide as it looks today" }).waitFor();
    await page.getByTestId("wfl-build").click();
    await page.getByText("The build request is in the chat box.", { exact: false }).waitFor();
    await page.getByTestId("wfl-build").click();
    await page.waitForFunction(() => document.querySelector('[data-testid="wfl-build"]')?.disabled === false);
    await page.getByText("The build request is in the chat box.", { exact: false }).waitFor();
    const draft = await composer(page).inputValue();
    assert.equal(draft.split("Build this Wireframe mock").length - 1, 1);
    assert.match(draft, /Decide, version 3/);
    assert.ok(draft.includes(FILE(3)), "names the exact picked file");
    assert.deepEqual(api.state.prompts, [], "nothing is sent by itself");
    assert.equal(api.state.riffs.length, 2, "the brief is not taken as a riff");
    await shot(page, "wireframe-implement-dark");

    // Step and pick survive switching to Diff and back.
    await page.getByTestId("wfl-compare").click();
    assert.equal(await page.getByTestId("wf-view-diff").getAttribute("aria-selected"), "true");
    await shot(page, "wireframe-diff-dark");
    assert.deepEqual(await lowContrast(page), []);
    // The captured screen sits dimmed under the grid: its own colour (#33255c at the edge) must not come through.
    const box = await page.getByTestId("wf-capture-bg").filter({ visible: true }).boundingBox();
    const png = (await page.screenshot({ clip: { x: Math.round(box.x) + 8, y: Math.round(box.y) + 8, width: 1, height: 1 } })).toString("base64");
    const pixel = await page.evaluate(async (b64) => {
      const img = new Image(); img.src = `data:image/png;base64,${b64}`; await img.decode();
      const c = document.createElement("canvas"); c.width = c.height = 1;
      const g = c.getContext("2d"); g.drawImage(img, 0, 0);
      return [...g.getImageData(0, 0, 1, 1).data].slice(0, 3);
    }, png);
    assert.ok(pixel[2] < 70, `the captured screen is dimmed, got ${pixel}`);
    await step("make").click();
    assert.equal(await page.getByTestId("wfl-pick-3").getAttribute("aria-pressed"), "true");
    // Blueprint in the Boxes toolbar opens the Blueprint tab; the new look has no panes to put it in.
    await page.getByTestId("wf-view-boxes").click();
    await page.getByTestId("wf-blueprint").filter({ visible: true }).click();
    await page.locator('#station-tab-blueprint[aria-pressed="true"]').waitFor();
    assert.deepEqual(pageErrors, []);
  });
});

test("Wireframe final-mock: light, the narrowest desktop width, a missing mock, and the old look with the skin off", { skip, timeout: 150_000 }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 140_000, chromium: pw.chromium, exe }, async ({ baseUrl, openPage }) => {
    const start = async (opts, label) => {
      const api = makeApi();
      const { page } = await openPage({ label, ...contextFor(api, opts) });
      await openWireframe(page, baseUrl);
      await page.getByTestId("wf-screen-picker").selectOption("decide");
      await page.getByTestId("wf-view-mock").click();
      return { page, api };
    };
    const light = await start({ theme: "light" }, "wireframe-light");
    await light.page.getByTestId("mock-screen-decide-dark").filter({ visible: true }).waitFor();
    assert.deepEqual(await lowContrast(light.page), []);
    await light.page.getByTestId("mock-screen-decide-dark").filter({ visible: true }).click();
    await riffInChat(light.page, "Make the lean option bigger");
    await light.page.getByTestId("wfl-version-2").waitFor();
    assert.deepEqual(await lowContrast(light.page), []);
    await shot(light.page, "wireframe-riff-light");
    await light.page.getByTestId("wf-view-diff").click();
    await light.page.getByTestId("wf-capture-bg").filter({ visible: true }).waitFor();
    await shot(light.page, "wireframe-diff-light");
    assert.deepEqual(await lowContrast(light.page), []);

    // The linked mock is gone on the server: say so, keep later steps off.
    light.api.state.versions = [];
    await light.page.reload({ waitUntil: "domcontentloaded" });
    await openWireframe(light.page, baseUrl);
    await light.page.getByTestId("wf-screen-picker").selectOption("decide");
    await light.page.getByTestId("wf-view-mock").click();
    await light.page.getByTestId("wfl-mock").filter({ visible: true }).waitFor();
    await light.page.getByText("The mock for this screen is missing or was removed.", { exact: false }).filter({ visible: true }).waitFor();
    for (const id of ["riff", "make", "implement"]) assert.equal(await light.page.getByTestId(`wf-step-${id}`).isDisabled(), true, `${id} needs a mock`);

    // At 600px and below App mounts PhoneCockpit, which has no Wireframe route, so 320px never shows this page. 601px is the narrowest it gets.
    const narrow = await start({ width: 601, height: 720 }, "wireframe-601");
    await narrow.page.getByTestId("mock-screen-decide-dark").filter({ visible: true }).click();
    await narrow.page.getByTestId("wfl-riff").waitFor();
    assert.equal(await narrow.page.locator(".wf-viewpanel").filter({ visible: true }).first().evaluate((el) => el.scrollTop), 0, "Riff opens at its top");
    const over = await narrow.page.getByTestId("wireframe-unified").evaluate((el) => {
      const right = el.getBoundingClientRect().right;
      return [...el.querySelectorAll(".wf-step, .wfl button, .wfl-pic, .mock-frame-stage")].filter((n) => n.checkVisibility() && n.getBoundingClientRect().right > right + 1).map((n) => n.className);
    });
    assert.deepEqual(over, [], "nothing runs off the right edge at 601px");
    await shot(narrow.page, "wireframe-riff-601");

    const off = await start({ skin: "off" }, "wireframe-skin-off");
    await off.page.getByTestId("mock-pane-empty").filter({ visible: true }).waitFor();
    assert.equal(await off.page.locator(".wf-steps, .wfl").count(), 0);
    assert.equal(await off.page.locator(".wf-viewbar").count(), 1);
    await shot(off.page, "wireframe-skin-off");
  });
});

test("Wireframe final-mock: a page of the running app goes through the whole loop, by talking and by drawing, and survives a reload", { skip, timeout: 150_000 }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 140_000, chromium: pw.chromium, exe }, async ({ baseUrl, openPage }) => {
    const api = makeApi();
    api.state.screens = false; // as on a machine where nobody ran the capture script
    const { page } = await openPage({ label: "wireframe-live", ...contextFor(api, { width: 1440, height: 900 }) });
    const pageErrors = [];
    page.on("pageerror", (e) => pageErrors.push(e.message));
    await openWireframe(page, baseUrl);
    await page.getByTestId("wfl-live").waitFor();
    assert.doesNotMatch(await page.getByTestId("wireframe-unified").innerText(), /node scripts/, "never sends the owner to a terminal");
    assert.deepEqual(await lowContrast(page), []);
    await shot(page, "live-start");

    // Usage as it looks now becomes version 1, and we are back in Wireframe.
    await page.getByTestId("wfl-live-usage").click();
    await page.getByTestId("wfl-riff").filter({ visible: true }).waitFor({ timeout: 25_000 });
    assert.equal(await page.locator(".wfl-capturing").count(), 0);
    const [made] = api.state.made;
    assert.equal(made.title, "Usage as it looks today");
    assert.ok(made.bytes > 5_000 && made.bytes < 400_000, `size ${made.bytes}`);
    assert.doesNotMatch(made.html, /<script|<iframe|\son[a-z]+=/i);
    assert.match(made.html, /Usage/);
    // The picture keeps the look: the captured panel fills the page and has the app's own colour behind it.
    const probe = await openPage({ label: "snapshot", contextOptions: { viewport: { width: 1440, height: 900 } } });
    await probe.page.setContent(made.html);
    const look = await probe.page.locator("[data-vs-screen]").evaluate((el) => ({ w: el.getBoundingClientRect().width, h: el.getBoundingClientRect().height, bg: getComputedStyle(document.documentElement).backgroundColor }));
    assert.deepEqual([look.w, look.h], [1440, 900]);
    assert.notEqual(look.bg, "rgb(255, 255, 255)");
    await page.waitForFunction(() => /Usage/.test(document.querySelector('[data-testid="wf-screen-picker"]')?.selectedOptions[0]?.textContent ?? ""));
    assert.match(await page.getByTestId("wfl-version-1").innerText(), /Usage as it looks today/);
    await shot(page, "live-riff");

    // One arm, two changes: the chat stays on the mock.
    await page.getByTestId("mock-riff-arm").click();
    await page.getByText("Riffing on Usage, version 1").first().waitFor();
    await composer(page).fill("Bigger numbers"); await composer(page).press("Enter");
    await page.getByTestId("wfl-version-2").waitFor();
    await page.getByText("Riffing on Usage, version 2").first().waitFor();

    // Draw: the boxes start from the picture; moving one changes the mock.
    await page.getByTestId("wfl-draw").click();
    await page.locator("[data-box]").filter({ visible: true }).first().waitFor();
    assert.ok(await page.locator("[data-box]").filter({ visible: true }).count() >= 2, "boxes start from the picture");
    await shot(page, "live-boxes");
    assert.deepEqual(await lowContrast(page), []);
    const box = page.locator("[data-box]").filter({ visible: true }).last();
    await box.focus(); await box.press("Shift+ArrowUp"); await box.press("Shift+ArrowLeft");
    await page.getByTestId("wf-use-boxes").filter({ visible: true }).click();
    await page.getByTestId("wfl-version-3").waitFor();
    assert.match(api.state.riffs.at(-1), /^Rearrange this screen to match my boxes\.[\s\S]*columns \d+/);
    assert.match(await page.getByTestId("wfl-version-3").innerText(), /Rearranged to match your boxes/);

    // A change that fails says so plainly and can be sent again; one that runs can be stopped.
    api.state.failRiff = true;
    await page.getByTestId("mock-riff-arm").click();
    await composer(page).fill("Hide the table"); await composer(page).press("Enter");
    await page.getByText("This took too long, so it was stopped. Nothing was changed.").waitFor();
    api.state.failRiff = false;
    let release; api.state.holdRiff = new Promise((r) => { release = r; });
    await page.getByTestId("wfl-retry").click();
    await page.getByTestId("wfl-stop").click();
    await page.getByText("Stopped. Nothing was changed.").waitFor();
    assert.equal(await page.getByTestId("wfl-version-4").count(), 0);
    release(); api.state.holdRiff = null;

    // Pick, then come back after a reload to the same step.
    await page.getByTestId("wfl-to-make").click();
    await page.getByTestId("wfl-pick-3").click();
    await page.getByTestId("wfl-to-implement").click();
    await page.getByTestId("wfl-implement").waitFor();
    await page.reload({ waitUntil: "domcontentloaded" });
    await openWireframe(page, baseUrl);
    await page.getByTestId("wfl-implement").filter({ visible: true }).waitFor();
    await shot(page, "live-implement");

    // After the build: a new picture replaces Today, and the mock and the pick stay.
    await page.getByTestId("wfl-recapture").click();
    await page.waitForFunction(() => !document.querySelector(".wfl-capturing") && document.querySelector('[data-testid="wfl-recapture"]')?.disabled === false, null, { timeout: 25_000 });
    assert.equal(api.state.made.length, 2);
    assert.match(await page.getByTestId("wfl-implement").innerText(), /Your pick, version 3/);
    await page.getByTestId("wfl-compare").click();
    await page.getByTestId("wf-diff-toast").filter({ visible: true }).waitFor();
    await shot(page, "live-diff");
    await page.getByTestId("wf-step-mock").click();
    await page.getByTestId("wfl-continue-usage").filter({ visible: true }).waitFor();

    // Decide is not a station: it still comes back here, as its own screen, and Usage keeps its mock.
    await page.getByTestId("wfl-live-decide").filter({ visible: true }).click();
    await page.waitForFunction(() => document.querySelector('[data-testid="wireframe-unified"]')?.getAttribute("data-screen") === "decide" && !document.querySelector(".wfl-capturing"), null, { timeout: 25_000 });
    assert.equal(api.state.made[2].title, "Decide as it looks today");
    await page.getByTestId("wf-screen-picker").selectOption("usage");
    await page.getByTestId("wf-step-riff").click();
    await page.getByTestId("wfl-version-3").filter({ visible: true }).waitFor();
    assert.deepEqual(api.state.prompts, []);
    assert.deepEqual(pageErrors, []);
  });
});

test("Wireframe final-mock: a mock from pasted HTML or a description is a screen of its own in Mock, Boxes and Diff", { skip, timeout: 150_000 }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 140_000, chromium: pw.chromium, exe }, async ({ baseUrl, openPage }) => {
    const api = makeApi();
    api.state.screens = false;
    const { page } = await openPage({ label: "wireframe-own-screen", ...contextFor(api, { width: 1440, height: 900 }) });
    const body = page.getByTestId("wireframe-unified");
    const at = (screen, artifact) => page.waitForFunction(([s, a]) => {
      const el = document.querySelector('[data-testid="wireframe-unified"]');
      return el?.getAttribute("data-screen") === s && (a === null || el.getAttribute("data-artifact") === a);
    }, [screen, artifact]);
    const picked = () => page.getByTestId("wf-screen-picker").evaluate((el) => el.selectedOptions[0]?.textContent);
    const paste = async (title) => {
      await page.getByTestId("wfl-start-html").filter({ visible: true }).click();
      await page.getByTestId("wfl-html").filter({ visible: true }).fill(`<!doctype html><html><body><h1>${title}</h1></body></html>`);
      await page.getByTestId("wfl-html-start").filter({ visible: true }).click();
    };
    await openWireframe(page, baseUrl);
    const drawn = () => page.locator("[data-grid-slot]").filter({ visible: true }).getAttribute("data-grid-slot");
    // Nothing open yet: Blank boxes and the Boxes tab are empty, not another screen's layout.
    await page.getByTestId("wfl-start-boxes").click();
    await at("new-screen", null);
    assert.equal(await drawn(), "new-screen");
    assert.equal(await page.locator("[data-box]").filter({ visible: true }).count(), 0);
    await page.evaluate(() => {
      localStorage.removeItem("vibesquad.wireframe.last.v1:vibesquad");
      history.replaceState(null, "", `${location.pathname}?demo=1&riff=1&team=vibesquad`);
    });
    await page.reload({ waitUntil: "domcontentloaded" });
    await openWireframe(page, baseUrl);
    await paste("Raid board");
    await at("new-screen", "ma_one");
    await page.getByTestId("wfl-riff").filter({ visible: true }).waitFor();
    assert.equal(await picked(), "New Screen");
    const options = () => page.getByTestId("wf-screen-picker").locator("option").allTextContents();
    assert.deepEqual(await options(), ["Blank", "New Screen"], "this project's screens, no samples");
    for (const view of ["boxes", "diff"]) {
      await page.getByTestId(`wf-view-${view}`).click();
      assert.equal(await drawn(), "new-screen", view);
    }

    // A second one leaves the first alone.
    await page.getByTestId("wf-step-mock").click();
    await page.getByTestId("wfl-start-boxes").filter({ visible: true }).click();
    assert.equal(await drawn(), "new-screen-2", "Blank boxes is not the open mock's boxes");
    await page.getByTestId("wf-screen-picker").selectOption("new-screen");
    await page.getByTestId("wf-step-mock").click();
    await paste("Loot table");
    await at("new-screen-3", "ma_new2"); // new-screen-2 is still open
    await page.getByTestId("wfl-riff").filter({ visible: true }).waitFor();
    await page.getByTestId("wf-screen-picker").selectOption("new-screen");
    await at("new-screen", "ma_one");
    await page.getByTestId("wfl-riff").filter({ visible: true }).waitFor();
    await page.reload({ waitUntil: "domcontentloaded" });
    await openWireframe(page, baseUrl);
    await at("new-screen", "ma_one");
    assert.deepEqual(await options(), ["Blank", "New Screen", "New Screen 3"], "a screen with a mock is listed before it is opened again");

    // A mock left open from before mocks had screens gets one when it is opened again.
    await page.evaluate(() => {
      for (const k of Object.keys(localStorage)) if (k.startsWith("vibesquad.wireframe.mock")) localStorage.removeItem(k);
      localStorage.setItem("vibesquad.wireframe.last.v1:vibesquad", JSON.stringify({ artifactId: "ma_new2", view: "mock", step: "make", at: Date.now() }));
    });
    await page.reload({ waitUntil: "domcontentloaded" });
    await openWireframe(page, baseUrl);
    await at("new-screen", "ma_new2");
    await page.getByTestId("wfl-make").filter({ visible: true }).waitFor();
    assert.doesNotMatch(await body.innerText(), /Unlinked mock/);
  });
});

test("Wireframe final-mock: every screen drawn on in this project stays in the picker after a reload", { skip, timeout: 90_000 }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 80_000, chromium: pw.chromium, exe }, async ({ baseUrl, openPage }) => {
    const api = makeApi();
    api.state.screens = false;
    const { page } = await openPage({ label: "wireframe-saved-boxes", ...contextFor(api, { width: 1440, height: 900 }) });
    await openWireframe(page, baseUrl);
    await page.evaluate(() => {
      const box = { id: "b1", title: "My raid list", kind: "list", x: 0, y: 0, w: 6, h: 4, intent: "", steer: [] };
      const saved = JSON.stringify({ v: 1, data: { name: "Mine", cols: 24, rows: 16, boxes: [box], versions: [], riffs: [], pinned: false, ver: null } });
      for (const key of ["vibesquad:new-screen", "vibesquad:new-screen-2", "other:not-mine", "vibesquad:sub:not-mine-either"]) localStorage.setItem(`vibesquad.wireframe.v1:${key}`, saved);
      localStorage.setItem("vibesquad.wireframe.mockHistory.v1:vibesquad", JSON.stringify({ v: 1, history: { "new-screen-3": ["ma_old"] } })); // its link was cleared
    });
    await page.reload({ waitUntil: "domcontentloaded" });
    await openWireframe(page, baseUrl);
    const picker = page.getByTestId("wf-screen-picker");
    assert.deepEqual((await picker.locator("option").allTextContents()).filter((s) => s !== "Pick a screen"), ["Blank", "New Screen", "New Screen 2", "New Screen 3"]);
    await picker.selectOption("new-screen");
    await page.getByTestId("wf-view-boxes").click();
    await page.locator('[data-grid-slot="new-screen"] [data-box]').filter({ visible: true }).waitFor();
  });
});

test("Wireframe final-mock: a mock still being drawn keeps its screen when another one is made", { skip, timeout: 90_000 }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 80_000, chromium: pw.chromium, exe }, async ({ baseUrl, openPage }) => {
    const api = makeApi();
    api.state.screens = false;
    let release;
    api.state.holdSpec = new Promise((r) => { release = r; });
    t.after(() => release());
    const { page } = await openPage({ label: "wireframe-in-flight", ...contextFor(api, { width: 1440, height: 900 }) });
    const visible = (id) => page.getByTestId(id).filter({ visible: true });
    const at = (screen, artifact) => page.locator(`[data-testid="wireframe-unified"][data-screen="${screen}"][data-artifact="${artifact}"]`).waitFor();
    const paste = async (title) => {
      await visible("wfl-start-html").click();
      await visible("wfl-html").fill(`<!doctype html><html><body><h1>${title}</h1></body></html>`);
      await visible("wfl-html-start").click();
    };
    await openWireframe(page, baseUrl);
    await paste("Raid board");
    await at("new-screen", "ma_one");
    await visible("wfl-riff").waitFor();
    await page.getByTestId("wf-screen-picker").selectOption("blank"); // new-screen-2
    await page.locator('[data-testid="wireframe-unified"][data-screen="new-screen-2"]').waitFor({ timeout: 20_000 }); // the switch has rendered before we click into it
    await visible("wfl-start-words").click({ timeout: 20_000 });
    await visible("wfl-words").waitFor({ timeout: 20_000 });
    await visible("wfl-words").fill("A loot table", { timeout: 20_000 });
    await visible("wfl-words-start").click();
    await visible("wfl-stop").waitFor();
    await page.getByTestId("wf-screen-picker").selectOption("new-screen");
    await page.getByTestId("wf-step-mock").click();
    await paste("Bank");
    await at("new-screen-3", "ma_new2");
    release();
    await page.waitForFunction(() => JSON.parse(localStorage.getItem("vibesquad.wireframe.mockLink.v1:vibesquad")).links["new-screen-2"] === "ma_new99");
  });
});

test("Wireframe final-mock: a mock that finishes late does not take a screen opened meanwhile", { skip, timeout: 90_000 }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 80_000, chromium: pw.chromium, exe }, async ({ baseUrl, openPage }) => {
    const api = makeApi();
    api.state.screens = false;
    let release;
    api.state.holdSpec = new Promise((r) => { release = r; });
    t.after(() => release());
    const { page } = await openPage({ label: "wireframe-late", ...contextFor(api, { width: 1440, height: 900 }) });
    const visible = (id) => page.getByTestId(id).filter({ visible: true });
    const body = page.getByTestId("wireframe-unified");
    await openWireframe(page, baseUrl);
    await visible("wfl-start-words").click();
    await visible("wfl-words").fill("A loot table");
    await visible("wfl-words-start").click(); // from the start page, so it gets a screen when it is done
    await visible("wfl-stop").waitFor();
    await page.getByTestId("wf-screen-picker").selectOption("blank"); // new-screen, opened after the drawing began
    assert.equal(await body.getAttribute("data-screen"), "new-screen");
    release();
    await page.locator('[data-testid="wireframe-unified"][data-artifact="ma_new99"]').waitFor();
    assert.equal(await body.getAttribute("data-screen"), "new-screen-2");
  });
});

test("Wireframe final-mock: Accept or undo after a screen is built (confirm, cancel, reload, nothing-built)", { skip, timeout: 150_000 }, async (t) => {
  if (SHOTS_DIR) mkdirSync(SHOTS_DIR, { recursive: true });
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 140_000, chromium: pw.chromium, exe }, async ({ baseUrl, openPage }) => {
    const startUsageImplement = async (opts, label) => {
      const api = makeApi();
      api.state.screens = false;
      const { page } = await openPage({ label, ...contextFor(api, opts) });
      const pageErrors = [];
      page.on("pageerror", (e) => pageErrors.push(e.message));
      await openWireframe(page, baseUrl);
      await page.getByTestId("wfl-live-usage").click();
      await page.getByTestId("wfl-riff").filter({ visible: true }).waitFor({ timeout: 25_000 });
      await page.getByTestId("wfl-to-make").click();
      await page.getByTestId("wfl-pick-1").click();
      await page.getByTestId("wfl-to-implement").click();
      await page.getByTestId("wfl-implement").filter({ visible: true }).waitFor();
      return { page, api, pageErrors };
    };

    // 1. Dark desktop (1440x900): ask-first -> take-picture -> screen-now -> Undo cancel -> Undo confirm -> reload -> Accept -> reload.
    const dark = await startUsageImplement({ width: 1440, height: 900, theme: "dark" }, "wf-accept-dark");
    assert.equal(await dark.page.getByTestId("wfl-review").count(), 0, "no Accept/Undo buttons before asking to build");
    assert.equal(await dark.page.getByTestId("wfl-accept").count(), 0);
    assert.equal(await dark.page.getByTestId("wfl-undo").count(), 0);
    assert.match(await dark.page.getByTestId("wfl-review-empty").innerText(), /Ask to build version 1 first\./);
    assert.deepEqual(await lowContrast(dark.page), []);
    await shot(dark.page, "implement-ask-first-dark-1440x900");

    // Ask to build v1 (drafts request without marking sent yet!)
    await dark.page.getByTestId("wfl-build").click();
    await dark.page.getByText("The build request is in the chat box.", { exact: false }).waitFor();
    assert.equal(await dark.page.getByTestId("wfl-review").count(), 0, "still no review strip until sent and captured");
    assert.match(await dark.page.getByTestId("wfl-review-empty").innerText(), /Ask to build version 1 first\./, "unsent draft must not claim build was asked");
    assert.deepEqual(dark.api.state.prompts, [], "drafting never sends");

    // Press Send in chat -> now build request is recorded and waiting for a new picture
    await composer(dark.page).press("Enter");
    await dark.page.getByText("Build request sent.", { exact: false }).waitFor();
    const promptsAfterBuild = dark.api.state.prompts.length;
    assert.equal(await dark.page.getByTestId("wfl-review").count(), 0, "still no review strip until a picture is taken after asking");
    assert.match(await dark.page.getByTestId("wfl-review-empty").innerText(), /Take a new picture after the build\./);
    assert.deepEqual(await lowContrast(dark.page), []);
    await shot(dark.page, "implement-take-picture-dark-1440x900");

    // Take a new picture after asking to build v1 -> review strip appears with honest wording
    await dark.page.getByTestId("wfl-recapture").click();
    await dark.page.waitForFunction(() => !document.querySelector(".wfl-capturing") && Boolean(document.querySelector('[data-testid="wfl-review"]')), null, { timeout: 25_000 });
    assert.match(await dark.page.getByTestId("wfl-built-card").innerText(), /Screen now/);
    assert.match(await dark.page.getByTestId("wfl-built-card").innerText(), /Picture taken .+, after you asked to build version 1/);
    assert.match(await dark.page.getByTestId("wfl-review-status").innerText(), /Does this match what you wanted\?/);
    assert.doesNotMatch(await dark.page.getByTestId("wfl-implement").innerText(), /Built result/);
    assert.match(await dark.page.getByTestId("wfl-implement").innerText(), /Your pick, version 1/);
    assert.equal(await dark.page.getByTestId("wfl-accept").isDisabled(), false);
    assert.equal(await dark.page.getByTestId("wfl-undo").isDisabled(), false);
    assert.deepEqual(await lowContrast(dark.page), []);
    await shot(dark.page, "implement-screen-now-dark-1440x900");

    // Undo cancel: asks in plain words, Cancel changes nothing and drafts nothing
    await dark.page.getByTestId("wfl-undo").click();
    await dark.page.getByTestId("wfl-undo-confirm").waitFor();
    assert.match(await dark.page.getByTestId("wfl-undo-confirm").innerText(), /Ask an agent to put Usage back/);
    assert.deepEqual(await lowContrast(dark.page), []);
    await shot(dark.page, "implement-undo-confirm-dark-1440x900");
    await dark.page.getByTestId("wfl-undo-cancel").click();
    assert.equal(await dark.page.getByTestId("wfl-undo-confirm").count(), 0);
    assert.doesNotMatch(await composer(dark.page).inputValue(), /Undo the build/);
    assert.equal(await dark.page.getByTestId("wfl-review-chip").count(), 0);
    assert.equal(dark.api.state.prompts.length, promptsAfterBuild, "cancel sends nothing");

    // Undo confirm: drafts via One Chat path, never calls prompt API, says asked for (not done), survives reload
    await dark.page.getByTestId("wfl-undo").click();
    await dark.page.getByTestId("wfl-undo-send").click();
    await dark.page.getByTestId("wfl-review-chip").filter({ hasText: "Undo requested" }).waitFor();
    assert.match(await dark.page.getByTestId("wfl-review-status").innerText(), /Undo was asked for.*not undone yet/i);
    const undoDraft = await composer(dark.page).inputValue();
    assert.match(undoDraft, /Undo the build for Usage, version 1/);
    assert.equal(dark.api.state.prompts.length, promptsAfterBuild, "undo never sends directly behind the owner's back");
    assert.deepEqual(await lowContrast(dark.page), []);
    await shot(dark.page, "implement-undo-requested-dark-1440x900");

    await dark.page.reload({ waitUntil: "domcontentloaded" });
    await openWireframe(dark.page, baseUrl);
    await dark.page.getByTestId("wfl-review-chip").filter({ hasText: "Undo requested" }).waitFor();
    assert.match(await dark.page.getByTestId("wfl-review-status").innerText(), /Undo was asked for.*not done yet/i);

    // Accept: records state, survives reload
    await dark.page.getByTestId("wfl-accept").click();
    await dark.page.getByTestId("wfl-review-chip").filter({ hasText: "Accepted" }).waitFor();
    assert.equal(await dark.page.getByTestId("wfl-accept").getAttribute("aria-pressed"), "true");
    assert.equal(await dark.page.getByTestId("wfl-accept").isDisabled(), true);
    assert.match(await dark.page.getByTestId("wfl-review-status").innerText(), /Accepted version 1/);
    assert.deepEqual(await lowContrast(dark.page), []);
    await shot(dark.page, "implement-accepted-dark-1440x900");

    await dark.page.reload({ waitUntil: "domcontentloaded" });
    await openWireframe(dark.page, baseUrl);
    await dark.page.getByTestId("wfl-review-chip").filter({ hasText: "Accepted" }).waitFor();
    assert.equal(await dark.page.getByTestId("wfl-accept").isDisabled(), true);
    assert.deepEqual(dark.pageErrors, []);

    // 2. Light desktop (1440x900): all three states (ask-first, take-picture, screen-now) + undo confirm + accepted + contrast check
    const light = await startUsageImplement({ width: 1440, height: 900, theme: "light" }, "wf-accept-light");
    assert.match(await light.page.getByTestId("wfl-review-empty").innerText(), /Ask to build version 1 first\./);
    assert.deepEqual(await lowContrast(light.page), []);
    await shot(light.page, "implement-ask-first-light-1440x900");
    await light.page.getByTestId("wfl-build").click();
    await light.page.getByText("The build request is in the chat box.", { exact: false }).waitFor();
    assert.match(await light.page.getByTestId("wfl-review-empty").innerText(), /Ask to build version 1 first\./);
    await composer(light.page).press("Enter");
    await light.page.getByText("Build request sent.", { exact: false }).waitFor();
    assert.match(await light.page.getByTestId("wfl-review-empty").innerText(), /Take a new picture after the build\./);
    assert.deepEqual(await lowContrast(light.page), []);
    await shot(light.page, "implement-take-picture-light-1440x900");
    await light.page.getByTestId("wfl-recapture").click();
    await light.page.waitForFunction(() => !document.querySelector(".wfl-capturing") && Boolean(document.querySelector('[data-testid="wfl-review"]')), null, { timeout: 25_000 });
    assert.deepEqual(await lowContrast(light.page), []);
    await shot(light.page, "implement-screen-now-light-1440x900");
    await light.page.getByTestId("wfl-undo").click();
    await light.page.getByTestId("wfl-undo-confirm").waitFor();
    assert.deepEqual(await lowContrast(light.page), []);
    await light.page.getByTestId("wfl-undo-cancel").click();
    await light.page.getByTestId("wfl-accept").click();
    await light.page.getByTestId("wfl-review-chip").filter({ hasText: "Accepted" }).waitFor();
    assert.deepEqual(await lowContrast(light.page), []);
    await shot(light.page, "implement-accepted-light-1440x900");
    assert.deepEqual(light.pageErrors, []);

    // 3. Narrowest desktop width where Wireframe mounts (601x844), dark and light: nothing overflows horizontally
    for (const theme of ["dark", "light"]) {
      const narrow = await startUsageImplement({ width: 601, height: 844, theme }, `wf-accept-601-${theme}`);
      await narrow.page.getByTestId("wfl-build").click();
      // On a narrow window, drafting in chat brings the chat forward; wait for the draft then return to the page.
      await narrow.page.waitForFunction(() => document.querySelector('[data-testid="wfl-build-status"]')?.textContent?.includes("The build request is in the chat box."));
      await composer(narrow.page).press("Enter");
      const backBtn = narrow.page.getByRole("button", { name: "Back to page" });
      if (await backBtn.count() && await backBtn.first().isVisible()) await backBtn.first().click();
      await narrow.page.getByText("Build request sent.", { exact: false }).waitFor();
      await narrow.page.getByTestId("wfl-recapture").filter({ visible: true }).waitFor();
      await narrow.page.getByTestId("wfl-recapture").click();
      await narrow.page.waitForFunction(() => !document.querySelector(".wfl-capturing") && Boolean(document.querySelector('[data-testid="wfl-review"]')), null, { timeout: 25_000 });
      await narrow.page.getByTestId("wfl-accept").click();
      await narrow.page.getByTestId("wfl-review-chip").filter({ hasText: "Accepted" }).waitFor();
      const over = await narrow.page.getByTestId("wfl-review").evaluate((el) => {
        const right = el.closest('[data-testid="wireframe-unified"]').getBoundingClientRect().right;
        return [...el.querySelectorAll("button, span")].filter((n) => n.checkVisibility() && n.getBoundingClientRect().right > right + 1).map((n) => n.textContent.trim());
      });
      assert.deepEqual(over, [], `review controls fit at 601px (${theme})`);
      assert.deepEqual(await lowContrast(narrow.page), []);
      await shot(narrow.page, `implement-accepted-${theme}-601x844`);
      assert.deepEqual(narrow.pageErrors, []);
    }

    // 4. Phone viewport (390x844), dark and light: App mounts PhoneCockpit (no Wireframe route at <= 600px). Capture for visual verification.
    if (SHOTS_DIR) {
      for (const theme of ["dark", "light"]) {
        const phoneApi = makeApi();
        const phone = await openPage({ label: `wf-phone-${theme}`, ...contextFor(phoneApi, { width: 390, height: 844, theme }) });
        await phone.page.goto(`${baseUrl}/?demo=1&riff=1&team=vibesquad`, { waitUntil: "domcontentloaded" });
        await phone.page.waitForTimeout(1000);
        await shot(phone.page, `app-phone-${theme}-390x844`);
      }
    }
  });
});

test("Wireframe final-mock: review strip requires a build request for the picked version and warns if undo cannot be remembered", { skip, timeout: 150_000 }, async (t) => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 140_000, chromium: pw.chromium, exe }, async ({ baseUrl, openPage }) => {
    const api = makeApi();
    api.state.screens = false;
    const { page } = await openPage({ label: "wf-m1-cases", ...contextFor(api, { width: 1440, height: 900, theme: "dark" }) });
    const pageErrors = [];
    page.on("pageerror", (e) => pageErrors.push(e.message));
    await openWireframe(page, baseUrl);
    await page.getByTestId("wfl-live-usage").click();
    await page.getByTestId("wfl-riff").filter({ visible: true }).waitFor({ timeout: 25_000 });
    // Create version 2 so we can switch between v1 and v2
    await page.getByTestId("mock-riff-arm").click();
    await page.getByText("Riffing on Usage, version 1").first().waitFor();
    await composer(page).fill("Bigger title");
    await composer(page).press("Enter");
    await page.getByTestId("wfl-version-2").waitFor();

    // False case 1: pick v1, never ask to build, press Take a new picture -> no review strip, no Accept
    await page.getByTestId("wfl-to-make").click();
    await page.getByTestId("wfl-pick-1").click();
    await page.getByTestId("wfl-to-implement").click();
    await page.getByTestId("wfl-implement").filter({ visible: true }).waitFor();
    await page.getByTestId("wfl-recapture").click();
    await page.waitForFunction(() => !document.querySelector(".wfl-capturing") && document.querySelector('[data-testid="wfl-recapture"]')?.disabled === false, null, { timeout: 25_000 });
    assert.equal(await page.getByTestId("wfl-review").count(), 0, "no review strip without a build request");
    assert.equal(await page.getByTestId("wfl-accept").count(), 0, "Accept is not live without a build request");
    assert.equal(await page.getByTestId("wfl-built-card").count(), 0);
    assert.match(await page.getByTestId("wfl-implement").innerText(), /\bToday\b/);
    assert.doesNotMatch(await page.getByTestId("wfl-implement").innerText(), /Built result|Screen now/);
    assert.match(await page.getByTestId("wfl-review-empty").innerText(), /Ask to build version 1 first\./);

    // Ask to build v1 (draft only) -> unsent draft must NOT count as asked
    await page.getByTestId("wfl-build").click();
    await page.getByText("The build request is in the chat box.", { exact: false }).waitFor();
    assert.equal(await page.getByTestId("wfl-review").count(), 0, "unsent draft does not enable review");
    assert.match(await page.getByTestId("wfl-review-empty").innerText(), /Ask to build version 1 first\./);

    // Send the drafted build request -> still no review strip because the earlier picture predates the send
    await composer(page).press("Enter");
    await page.getByText("Build request sent.", { exact: false }).waitFor();
    assert.equal(await page.getByTestId("wfl-review").count(), 0, "old picture taken before asking does not enable review");
    assert.match(await page.getByTestId("wfl-review-empty").innerText(), /Take a new picture after the build\./);

    // Take a picture after asking to build v1 -> review strip is live with honest wording
    await page.getByTestId("wfl-recapture").click();
    await page.waitForFunction(() => !document.querySelector(".wfl-capturing") && Boolean(document.querySelector('[data-testid="wfl-review"]')), null, { timeout: 25_000 });
    assert.match(await page.getByTestId("wfl-built-card").innerText(), /Screen now/);
    assert.match(await page.getByTestId("wfl-built-card").innerText(), /Picture taken .+, after you asked to build version 1/);
    assert.match(await page.getByTestId("wfl-review-status").innerText(), /Does this match what you wanted\?/);
    assert.equal(await page.getByTestId("wfl-accept").isDisabled(), false);

    // Ask for v1, take a picture, then pick v2 -> v1's picture does NOT apply to v2
    await page.getByTestId("wf-step-make").click();
    await page.getByTestId("wfl-pick-2").click();
    await page.getByTestId("wfl-to-implement").click();
    await page.getByTestId("wfl-implement").filter({ visible: true }).waitFor();
    assert.equal(await page.getByTestId("wfl-review").count(), 0, "v1 picture must not open review strip for v2");
    assert.equal(await page.getByTestId("wfl-accept").count(), 0);
    assert.match(await page.getByTestId("wfl-implement").innerText(), /\bToday\b/);
    assert.doesNotMatch(await page.getByTestId("wfl-implement").innerText(), /Built result|Screen now/);
    assert.match(await page.getByTestId("wfl-review-empty").innerText(), /Ask to build version 2 first\./);

    // False case 2: build v1, picture, accept v1, then pick v2 -> still no review strip for v2
    await page.getByTestId("wf-step-make").click();
    await page.getByTestId("wfl-pick-1").click();
    await page.getByTestId("wfl-to-implement").click();
    await page.getByTestId("wfl-accept").click();
    await page.getByTestId("wfl-review-chip").filter({ hasText: "Accepted" }).waitFor();
    await page.getByTestId("wf-step-make").click();
    await page.getByTestId("wfl-pick-2").click();
    await page.getByTestId("wfl-to-implement").click();
    assert.equal(await page.getByTestId("wfl-review").count(), 0, "accepted v1 picture must not open review strip for v2");
    assert.equal(await page.getByTestId("wfl-accept").count(), 0);
    assert.match(await page.getByTestId("wfl-review-empty").innerText(), /Ask to build version 2 first\./);

    // Undo record save failure after chat text was drafted: still says written in chat box AND could not be remembered
    await page.getByTestId("wf-step-make").click();
    await page.getByTestId("wfl-pick-1").click();
    await page.getByTestId("wfl-to-implement").click();
    await page.getByTestId("wfl-undo").waitFor();
    await page.evaluate(() => {
      const orig = Storage.prototype.setItem;
      globalThis.__restoreSetItem = () => { Storage.prototype.setItem = orig; };
      Storage.prototype.setItem = function (k, v) {
        if (String(k).includes("buildReview")) throw new Error("quota exceeded");
        return orig.call(this, k, v);
      };
    });
    await page.getByTestId("wfl-undo").click();
    await page.getByTestId("wfl-undo-send").click();
    await page.getByTestId("mock-error").waitFor();
    assert.equal(await page.getByTestId("wfl-undo-confirm").count(), 0, "confirm dialog closes after draft was written");
    assert.match(await page.getByTestId("wfl-review-status").innerText(), /Undo was written in the chat box/i);
    assert.match(await page.getByTestId("mock-error").innerText(), /written in the chat box.*could not be remembered/i);
    assert.match(await composer(page).inputValue(), /Undo the build for Usage, version 1/);
    await page.evaluate(() => globalThis.__restoreSetItem?.());
    assert.deepEqual(pageErrors, []);
  });
});
