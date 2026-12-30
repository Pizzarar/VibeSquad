import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const shotsDir = process.env.VS_TEST_TRY_MOCK_SHOTS || join(homedir(), ".cache", "vs-test-tmp", "hub-mock2-try", "shots");
const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const project = {
  id: "vibesquad", name: "VibeSquad", color: "#9b72e8", paths: ["VibeSquad"],
  lanes: [{ id: "vibesquad", name: "VibeSquad", hub: true, paths: ["VibeSquad"] }],
};
const DIGEST_POLL = 60_000;

const buildRow = (n, createdAt, baseUrl) => ({
  kind: "version", versionId: `pv_trybuild${n}`, label: `Build ${n}`, status: "ready", createdAt, href: `${baseUrl}/try-preview-${n}`, verdicts: [],
});
const previewHtml = n => `<!doctype html><body style="margin:0;height:100vh;background:#140c26;color:#f7f0ff;font:16px sans-serif">
  <p style="margin:0;padding:60px 20px">Sample build ${n}</p><button onclick="this.textContent='Hit '+(++this.dataset.n)" data-n="0">Hit 0</button></body>`;

/** Runs before the app: a clock the test can move, polls it can fire, and stand-ins for screen capture and speech. */
const fakes = skin => `if (window.top === window) {
  localStorage.setItem("vs.vibePicked", "1");
  localStorage.setItem("vs.shell", "v2");
  ${skin ? 'localStorage.setItem("vs.skin", "final-mock")' : 'localStorage.setItem("vs.skin", "off")'};
  localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.vibe": "boring", "app.theme": "dark" }));
  const realNow = Date.now.bind(Date);
  window.__skew = 0;
  Date.now = () => realNow() + window.__skew;
  const polls = new Map();
  const realSet = window.setInterval.bind(window), realClear = window.clearInterval.bind(window);
  window.setInterval = (run, delay, ...rest) => { const id = realSet(run, delay, ...rest); polls.set(id, { run, delay }); return id; };
  window.clearInterval = id => { polls.delete(id); realClear(id); };
  window.__poll = delay => [...polls.values()].filter(item => item.delay === delay).forEach(item => item.run());
  window.__capture = { calls: 0, mode: "refuse", tracks: [] };
  if (navigator.mediaDevices) navigator.mediaDevices.getDisplayMedia = async () => {
    const capture = window.__capture;
    capture.calls += 1;
    if (capture.mode === "refuse") throw new DOMException("Permission denied", "NotAllowedError");
    const canvas = document.createElement("canvas");
    canvas.width = innerWidth; canvas.height = innerHeight;
    const paint = () => { const ctx = canvas.getContext("2d"); ctx.fillStyle = "#9b72e8"; ctx.fillRect(0, 0, canvas.width, canvas.height); };
    paint();
    realSet(paint, 50);
    const stream = canvas.captureStream(20);
    const surface = capture.mode;
    for (const track of stream.getTracks()) { track.getSettings = () => ({ displaySurface: surface }); capture.tracks.push(track); }
    return stream;
  };
  window.webkitSpeechRecognition = window.SpeechRecognition = class {
    start() { window.__speech = this; }
    stop() { this.onend?.(); }
  };
}`;

async function withTry(t, run, { cards = [], options = [], phone = false, skin = true, empty = false, query = "&station=try", viewport = { width: 1920, height: 1040 } } = {}) {
  mkdirSync(shotsDir, { recursive: true });
  const now = new Date().toISOString();
  const agents = [{
    id: "rn-lead", title: "Overlord", provider: "fixture", model: null, status: "idle",
    labels: { team: project.id, lane: project.id, role: "lead" },
    cwd: "/fixture/VibeSquad", createdAt: now, updatedAt: now, pendingPermissions: [], requiresAttention: false,
  }];
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const state = {
      cards, reports: [], keeps: [], triage: [], thread: [], loads: {}, reportStatus: 200, stillAttached: true, digestFails: false,
      builds: [buildRow(42, "2026-12-23T18:00:00Z", baseUrl), buildRow(41, "2026-12-23T12:00:00Z", baseUrl)],
      ...(empty && { builds: [] }),
      addBuild(n, at) { this.builds.unshift(buildRow(n, at, baseUrl)); },
    };
    const changes = [{ label: "Try", entries: [
      { kind: "merge", at: "2026-12-23T15:00:00Z", text: "Softer landing sound" },
      { kind: "merge", at: "2026-12-23T16:00:00Z", text: "Longer parry window" },
      { kind: "merge", at: "2026-12-23T10:00:00Z", text: "Before the last build" },
    ] }];
    const errors = [];
    const { page } = await openPage({
      label: "try-mock", url: null,
      contextOptions: { viewport, colorScheme: "dark" },
      initScript: fakes(skin),
      routes: context => context.route("**/*", async route => {
        const request = route.request();
        const url = new URL(request.url());
        const preview = /^\/try-preview-(\d+)$/.exec(url.pathname);
        if (preview) {
          state.loads[preview[1]] = (state.loads[preview[1]] ?? 0) + 1;
          return route.fulfill({ contentType: "text/html", body: previewHtml(preview[1]) });
        }
        switch (url.pathname) {
          case "/api/teams": return route.fulfill({ json: { teams: [project], revision: "try-mock" } });
          case "/__vibesquad/health": return route.fulfill({ json: { ok: true, role: "owner" } });
          case "/__vibesquad/runner/status": return route.fulfill({ json: { enabled: true } });
          case "/__vibesquad/runner/events":
            return route.fulfill({ contentType: "text/event-stream", body: `data: ${JSON.stringify({ kind: "roster", agents })}\n\n` });
          case "/__vibesquad/scheduler/status":
            return route.fulfill({ json: { ok: true, projects: { vibesquad: { project: "vibesquad", held: false, waveNumber: 2 } }, work: [], events: [], pending: {} } });
          case "/__vibesquad/decisions": case "/__vibesquad/proposals/find": return route.fulfill({ json: { ok: true, items: [] } });
          case "/__vibesquad/proposals/stages": return route.fulfill({ json: { ok: true, stages: {} } });
          case "/__vibesquad/leave": return route.fulfill({ json: { ok: true, projects: [{ id: "vibesquad", keepBuilding: false }] } });
          case "/__vibesquad/log": return route.fulfill({ json: [] });
          case "/__vibesquad/first-run/status": return route.fulfill({ status: 404 });
          case "/__vibesquad/return":
            return state.digestFails ? route.fulfill({ status: 503 })
              : route.fulfill({ json: { projects: [{ projectId: "vibesquad", playable: state.builds, changes }] } });
          case "/__vibesquad/try-builds": return route.fulfill({ json: { ok: true, options } });
          case "/__vibesquad/inbox": return route.fulfill({ json: { ok: true, cards: state.cards } });
          case "/__vibesquad/tester/report": {
            const body = request.postDataJSON();
            state.reports.push(body);
            if (state.reportStatus !== 200) return route.fulfill({ status: state.reportStatus, json: { ok: false } });
            const cardId = `ib-${state.reports.length}`;
            state.cards.push({
              id: cardId, teamId: body.teamId, source: "owner-playtest", intent: body.intent, status: "inbox",
              text: `[Owner playtest]\n${body.text}\n\n**Telemetry**\n{}`, createdAt: new Date().toISOString(), telemetry: body.telemetry,
              ...(body.intent === "apply" && { deliveredAt: new Date().toISOString() }),
            });
            return route.fulfill({ json: { ok: true, cardId, delivered: body.intent === "apply", screenshotAttached: Boolean(body.screenshotBase64) && state.stillAttached } });
          }
          case "/__vibesquad/judgments": {
            const body = request.postDataJSON();
            state.keeps.push(body);
            state.builds.find(item => item.versionId === body.versionId)?.verdicts.push({ kind: "keep", status: "active", objectRef: body.objectRef });
            return route.fulfill({ json: { ok: true } });
          }
          case "/__vibesquad/inbox/triage": {
            const body = request.postDataJSON();
            state.triage.push(body);
            Object.assign(state.cards.find(card => card.id === body.cardId), body.patch);
            return route.fulfill({ json: { ok: true } });
          }
          case "/__vibesquad/tester/thread": state.thread.push(request.postDataJSON()); return route.fulfill({ json: { ok: true } });
        }
        if (/\/runner\/agents\/[^/]+\/timeline$/.test(url.pathname)) return route.fulfill({ json: { entries: [], hasOlder: false } });
        if (url.pathname.startsWith("/api/storybook/")) return route.fulfill({ status: 404 });
        if (url.pathname.startsWith("/__vibesquad/")) return route.fulfill({ json: { ok: true } });
        return route.continue();
      }),
      defaultTimeout: 10_000,
    });
    page.on("pageerror", error => errors.push(error.message));
    const monitor = page.getByTestId(phone ? "phone-cockpit" : "shell-v2-try-monitor");
    const openTry = async where => {
      await page.goto(`${baseUrl}/?team=${project.id}${where}`, { waitUntil: "domcontentloaded" });
      if (!phone) await page.locator("#station-tab-try").click();
      await monitor.waitFor();
    };
    await openTry(query);
    // The browser routes a press by the last painted frame. Pressing within a frame or two of a change under the pointer
    // (the picker covering the build) sends it to what was there before, faster than any person can.
    const painted = () => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(done)))));
    const tool = name => monitor.getByRole("toolbar", { name: "Marking tools" }).getByRole("button", { name, exact: true });
    const picker = monitor.locator(".try-mock-picker");
    const draw = async (name, from, to = from) => {
      await tool(name).click();
      const box = await picker.boundingBox();
      await painted();
      await page.mouse.move(box.x + from[0] * box.width, box.y + from[1] * box.height);
      await page.mouse.down();
      await page.mouse.move(box.x + to[0] * box.width, box.y + to[1] * box.height, { steps: 4 });
      await page.mouse.up();
      await monitor.locator(".try-mock-composer").waitFor();
    };
    const at = seconds => page.evaluate(value => { window.__skew = value * 1000; }, seconds);
    const poll = delay => page.evaluate(value => window.__poll(value), delay);
    const shot = name => page.screenshot({ path: join(shotsDir, `${name}.png`) });
    const button = name => monitor.getByRole("button", { name, exact: true });
    await run({ page, state, monitor, openTry, painted, tool, picker, draw, at, poll, shot, button, note: monitor.getByLabel("Your note for this mark") });
    assert.deepEqual(errors, []);
  });
}

const closedCard = (id, minute, text, status = "archived") => ({
  id, teamId: "vibesquad", source: "owner-playtest", intent: "apply", status, deliveredAt: "2026-12-23T12:40:00Z",
  text: `[Owner playtest]\n${text}\n\n**Telemetry**\n{}`, createdAt: `2026-12-23T12:${minute}:00Z`,
  telemetry: { versionId: "pv_trybuild41", bucket: "change", mark: { shape: "circle", from: { x: 0.5, y: 0.2 }, to: { x: 0.76, y: 0.46 }, at: 31, session: "earlier", versionId: "pv_trybuild41" } },
});

/** Every visible text colour against the nearest solid background behind it. */
const lowContrast = page => page.evaluate(() => {
  const ctx = Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext("2d", { willReadFrequently: true });
  const rgba = css => { ctx.clearRect(0, 0, 1, 1); ctx.fillStyle = css; ctx.fillRect(0, 0, 1, 1); return [...ctx.getImageData(0, 0, 1, 1).data]; };
  const lum = ([r, g, b]) => [r, g, b].map(v => (v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
  const bad = [];
  for (const el of document.querySelectorAll(".try-mock *, .shell-v2-station-subbar *")) {
    const own = [...el.childNodes].some(node => node.nodeType === 3 && node.data.trim());
    if (!own || !el.getClientRects().length || el.closest("svg, option") || el.matches(".mock-chip, .mock-b1, .mock-b2")) continue;
    let back = el, fill = [0, 0, 0, 0];
    while (back && fill[3] < 255) { fill = rgba(getComputedStyle(back).backgroundColor); back = back.parentElement; }
    const [a, b] = [lum(rgba(getComputedStyle(el).color)), lum(fill)];
    const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    if (ratio < 4.5) bad.push(`${el.className || el.tagName} "${el.textContent.trim().slice(0, 30)}" ${ratio.toFixed(2)}`);
  }
  return bad;
});

test("Try mock: marks go to all three buckets, a failed send retries as the same report, and every theme reads", { skip }, async t => {
  await withTry(t, async ({ page, state, monitor, painted, draw, at, shot, button, note }) => {
    // Hub74: Tune/Coming soon slider is hidden, Marks folds to a thin strip with 0 marks, and Running badge sits outside the iframe.
    assert.equal(await monitor.locator(".try-mock-tune").count(), 0, "Tune placeholder slider is hidden");
    assert.equal(await monitor.locator(".try-mock-aside").getAttribute("data-collapsed"), "true", "Marks aside folds when empty");
    const badgeOverlap = await monitor.evaluate(() => {
      const iframe = document.querySelector(".try-mock-screen iframe")?.getBoundingClientRect();
      const badge = document.querySelector(".try-mock-badge")?.getBoundingClientRect();
      if (!iframe || !badge) return true;
      return !(badge.top >= iframe.bottom - 1 || badge.bottom <= iframe.top + 1 || badge.left >= iframe.right - 1 || badge.right <= iframe.left + 1);
    });
    assert.equal(badgeOverlap, false, "Running badge must not cover the game iframe");
    await monitor.locator(".try-mock-aside-toggle").click();
    await monitor.getByText("No marks yet.", { exact: false }).waitFor();
    await monitor.getByText("since it loaded", { exact: false }).waitFor();
    await painted();
    await monitor.frameLocator("iframe").getByRole("button", { name: "Hit 0" }).click();
    await monitor.frameLocator("iframe").getByRole("button", { name: "Hit 1" }).waitFor();

    await at(31);
    await draw("Circle", [0.41, 0.23], [0.61, 0.45]);
    await note.fill("wind-up still too fast");
    state.reportStatus = 500;
    await button("Change").click();
    await monitor.getByRole("alert").getByText("It is still here, so send it again.", { exact: false }).waitFor();
    assert.equal(await note.inputValue(), "wind-up still too fast");
    state.reportStatus = 200;
    await button("Change").click();
    await monitor.getByText("Sent to Bugs.").waitFor();
    assert.equal(state.reports.length, 2);
    assert.deepEqual(state.reports[1], state.reports[0], "a retry is the same report, id included");
    const [sent] = state.reports;
    assert.equal(sent.intent, "apply");
    assert.equal(sent.telemetry.bucket, "change");
    assert.equal(sent.telemetry.versionId, "pv_trybuild42");
    assert.equal(sent.telemetry.mark.shape, "circle");
    assert.ok(sent.telemetry.mark.at >= 31 && sent.telemetry.mark.at < 36, `session time ${sent.telemetry.mark.at}`);
    assert.equal(sent.screenshotBase64, undefined);
    await monitor.getByRole("article", { name: "Mark 1", exact: true }).getByText("With Bugs").waitFor();

    await at(38);
    await draw("Arrow", [0.56, 0.13], [0.44, 0.19]);
    await note.fill("love this");
    await button("Keep").click();
    await monitor.getByText("Kept.", { exact: true }).waitFor();
    assert.equal(state.reports[2].intent, "note");
    assert.equal(state.reports[2].telemetry.bucket, "keep");
    assert.notEqual(state.reports[2].clientReportId, sent.clientReportId);
    await monitor.getByRole("article", { name: "Mark 2", exact: true }).getByText("Kept").waitFor();

    await at(46);
    await draw("Mark", [0.44, 0.52]);
    await note.fill("can’t see the claw through the sparks");
    await monitor.getByRole("article", { name: "Mark 3, not sent" }).getByText("Writing it now").waitFor();
    await monitor.getByText("Marking 0:4", { exact: false }).waitFor();
    await page.waitForTimeout(1100); // let the session clock tick to the moved time
    await shot("try-mark-dark-1920x1040");

    await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
    await page.waitForTimeout(200);
    await shot("try-mark-light-1920x1040");
    assert.deepEqual(await lowContrast(page), [], "light text is at least 4.5:1");
    await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; document.documentElement.dataset.plain = "1"; });
    await page.waitForTimeout(200);
    await shot("try-mark-plain-1920x1040");
    assert.deepEqual(await lowContrast(page), [], "plain text is at least 4.5:1");
    await page.evaluate(() => { delete document.documentElement.dataset.plain; });
    assert.deepEqual(await lowContrast(page), [], "dark text is at least 4.5:1");

    await button("Next").click();
    await monitor.getByText("Saved for next.", { exact: true }).waitFor();
    assert.equal(state.reports[3].intent, "note");
    assert.equal(state.reports[3].telemetry.bucket, "next");
    await monitor.getByRole("article", { name: "Mark 3", exact: true }).getByText("Saved for next").waitFor();
    assert.equal(await button("Play").evaluate(node => node === document.activeElement), true, "focus returns to Play");
    assert.equal(await monitor.locator("button.try-mock-flag").count(), 3);

    // Keyboard only: Enter marks the middle, and an empty note still says where.
    await button("Note").focus();
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    await note.waitFor();
    await button("Next").click();
    await monitor.getByRole("article", { name: "Mark 4", exact: true }).waitFor();
    assert.equal(state.reports[4].text, "Note at 50% across, 50% down");

    await button("Dictate").click();
    await page.evaluate(() => window.__speech.onresult({ results: [[{ transcript: "too dark here" }]] }));
    await page.waitForFunction(() => document.querySelector(".try-mock-composer textarea")?.value === "too dark here");
    await button("Discard").click();
    await note.waitFor({ state: "detached" });
    assert.equal(state.reports.length, 5, "Discard sends nothing");
    assert.equal(state.loads[42], 1, "marking never reloads the build");
    assert.doesNotMatch(await monitor.innerText(), /Fixed|Fixing|Frozen|Replay/i);
  });
});

test("Try mock: polling offers a new build without loading it, Switch waits for a draft, and closed marks can be kept or reopened", { skip }, async t => {
  const cards = [closedCard("ib-old1", "31", "wind-up still too fast"), closedCard("ib-old2", "32", "claw hides behind sparks")];
  await withTry(t, async ({ page, state, monitor, draw, poll, shot, button, note }) => {
    const banner = monitor.locator(".try-mock-banner");
    const first = monitor.getByRole("article", { name: "Mark 1", exact: true });
    const second = monitor.getByRole("article", { name: "Mark 2", exact: true });
    await first.waitFor();
    assert.equal(await banner.count(), 0);

    state.addBuild(43, "2026-12-23T19:00:00Z");
    await poll(DIGEST_POLL);
    await banner.getByText("New build ready: Build 43").waitFor();
    assert.equal(state.loads[43], undefined, "a new build never loads by itself");
    assert.equal(state.loads[42], 1);
    await shot("try-newbuild-dark-1920x1040");

    await banner.getByRole("button", { name: "Later" }).click();
    await banner.waitFor({ state: "detached" });
    await poll(DIGEST_POLL);
    await page.waitForTimeout(200);
    assert.equal(await banner.count(), 0, "Later holds for that build");
    state.addBuild(44, "2026-12-23T19:30:00Z");
    await poll(DIGEST_POLL);
    await banner.getByText("New build ready: Build 44").waitFor();

    await draw("Mark", [0.4, 0.4]);
    await note.fill("half a thought");
    assert.equal(await banner.getByRole("button", { name: "Switch" }).isDisabled(), true);
    assert.equal(await monitor.getByLabel("Build", { exact: true }).or(page.getByLabel("Build", { exact: true })).first().isDisabled(), true);
    await banner.getByText("Finish your mark first").waitFor();
    assert.equal(await note.inputValue(), "half a thought");
    await button("Discard").click();
    await banner.getByRole("button", { name: "Switch" }).click();
    await banner.waitFor({ state: "detached" });
    await monitor.frameLocator("iframe").getByText("Sample build 44").waitFor();
    assert.equal(await page.getByRole("combobox", { name: "Build", exact: true }).inputValue(), "pv_trybuild44");

    await first.getByText("Closed, try it again").waitFor();
    assert.equal(await first.getByRole("button", { name: "Keep it" }).count(), 0, "look at the spot before judging it");
    await first.getByRole("button", { name: "Show the spot" }).click();
    await first.getByText("Closed. Feel right?").waitFor();
    await monitor.getByText("Mark 1 was here. Play to it yourself").waitFor();
    assert.equal(await monitor.locator(".try-mock-mark[data-ghost]").count(), 1);
    await shot("try-closed-dark-1920x1040");
    await first.getByRole("button", { name: "Keep it" }).click();
    await first.getByText("Kept in this build").waitFor();
    assert.deepEqual(state.keeps, [{ project: "vibesquad", objectRef: "card:ib-old1", versionId: "pv_trybuild44", kind: "keep" }]);

    await second.getByRole("button", { name: "Show the spot" }).click();
    await second.getByRole("button", { name: "Still off" }).click();
    await monitor.getByText("Mark 2 is open again and Bugs was told.").waitFor();
    assert.deepEqual(state.triage, [{ action: "update", cardId: "ib-old2", patch: { status: "accepted" } }]);
    assert.deepEqual(state.thread, [{ teamId: "vibesquad", cardId: "ib-old2", text: "Still off in Build 44: claw hides behind sparks" }]);
    await second.getByText("With Bugs").waitFor();

    await button("Compare with last").click();
    await monitor.getByTitle("Last build: Build 43").waitFor();
    assert.equal(await monitor.locator("iframe").count(), 2);
    await page.waitForTimeout(200);
    await shot("try-compare-dark-1920x1040");
    assert.deepEqual((await monitor.locator(".try-mock-side").allInnerTexts()).map(s => s.trim()), ["This build", "Last build"], "both sides are named");
    await monitor.getByRole("toolbar", { name: "Marking tools" }).getByRole("button", { name: "Play", exact: true }).click();
    await page.waitForTimeout(100);
    assert.equal(await monitor.locator("iframe").count(), 2, "Play keeps comparing");
    assert.equal(await button("Stop comparing").count(), 1);
    await button("Stop comparing").click();
    await monitor.locator(".try-mock-verdict").getByRole("button", { name: "Keep it" }).click();
    await monitor.getByText("You kept this build").waitFor();
    assert.equal(state.keeps[1].objectRef, "version:pv_trybuild44");

    state.digestFails = true;
    await poll(DIGEST_POLL);
    await monitor.getByText("Could not check for new builds.", { exact: false }).waitFor();
    await monitor.frameLocator("iframe").getByText("Sample build 44").waitFor();
    assert.equal(state.loads[44], 1, "a failed check leaves the running build alone");
  }, { cards });
});

test("Try mock: a still is asked for only on click, shown before sending, and always stops sharing", { skip }, async t => {
  await withTry(t, async ({ page, state, monitor, draw, button, note }) => {
    const capture = () => page.evaluate(() => ({ calls: window.__capture.calls, live: window.__capture.tracks.filter(track => track.readyState === "live").length, made: window.__capture.tracks.length }));
    const mode = value => page.evaluate(next => { window.__capture.mode = next; }, value);
    const still = monitor.getByAltText("The still that will be sent with this mark");
    await draw("Circle", [0.3, 0.3], [0.5, 0.5]);
    await note.fill("with a picture");
    assert.equal((await capture()).calls, 0, "drawing never asks to share");

    await button("Take a still").click();
    await monitor.getByText("No still was taken. You can send the mark without one.").waitFor();
    assert.equal(await note.inputValue(), "with a picture");
    assert.deepEqual(await capture(), { calls: 1, live: 0, made: 0 });

    await mode("window");
    await button("Take a still").click();
    await monitor.getByText("No still was kept. Choose this tab when the browser asks.").waitFor();
    assert.equal(await still.count(), 0);
    assert.deepEqual(await capture(), { calls: 2, live: 0, made: 1 });

    await mode("browser");
    await button("Take a still").click();
    await still.waitFor();
    assert.deepEqual(await capture(), { calls: 3, live: 0, made: 2 });
    assert.equal(state.reports.length, 0, "the still is shown before anything is sent");
    const pixel = await still.evaluate(async img => {
      await img.decode();
      const ctx = Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext("2d");
      ctx.drawImage(img, 0, 0, 1, 1);
      return [...ctx.getImageData(0, 0, 1, 1).data];
    });
    assert.ok(Math.abs(pixel[0] - 0x9b) < 12 && Math.abs(pixel[1] - 0x72) < 12 && Math.abs(pixel[2] - 0xe8) < 12, `still shows the shared tab: ${pixel}`);

    await button("Remove still").click();
    assert.equal(await still.count(), 0);
    await button("Take a still").click();
    const src = await still.getAttribute("src");
    state.stillAttached = false;
    await button("Change").click();
    await monitor.getByText("Sent to Bugs. The still may not have attached.").waitFor();
    assert.equal(state.reports[0].screenshotBase64, src);
    assert.equal((await capture()).live, 0);
  });
});

test("Try mock: fits the narrowest desktop shell (601px; phones get PhoneCockpit), and with the skin off the plain monitor is back", { skip }, async t => {
  await withTry(t, async ({ page, state, monitor, openTry, painted, tool, shot, button, note }) => {
    await page.setViewportSize({ width: 601, height: 800 });
    await page.waitForTimeout(300);
    await tool("Mark").click();
    await painted();
    await monitor.locator(".try-mock-picker").click();
    await note.waitFor();
    await shot("try-mark-dark-601");
    const fit = await page.evaluate(() => {
      const root = document.querySelector(".try-mock"), box = document.querySelector(".try-mock-composer").getBoundingClientRect(), stage = document.querySelector(".try-mock-screen").getBoundingClientRect();
      return { page: document.documentElement.scrollWidth <= innerWidth, root: root.scrollWidth <= root.clientWidth,
        composer: box.left >= stage.left && box.right <= stage.right + 1 && box.top >= stage.top && box.bottom <= stage.bottom + 1 };
    });
    assert.deepEqual(fit, { page: true, root: true, composer: true });
    await button("Discard").click();

    await page.setViewportSize({ width: 1920, height: 1040 });
    // The same three steps as Settings (writeSkin): the shared frame listens for the event, not the attribute.
    const skinOff = () => page.evaluate(() => {
      localStorage.setItem("vs.skin", "off");
      delete document.documentElement.dataset.skin;
      window.dispatchEvent(new Event("vs:skin-changed"));
    });
    // On the project's overview the old look has no Try panel: its Try tab is the build-flow grid.
    await skinOff();
    await page.locator(".try-mock").waitFor({ state: "detached" });
    await page.getByRole("heading", { name: "Build flow" }).waitFor();
    // On the project's other tabs the old look keeps the plain monitor in the panel.
    await page.evaluate(() => {
      history.pushState(null, "", `${location.pathname}?team=${new URLSearchParams(location.search).get("team")}&tab=inbox`);
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await page.locator("#station-tab-try").click();
    await monitor.getByRole("button", { name: "Tag a spot" }).waitFor();
    assert.equal(await page.locator(".try-mock").count(), 0);
    await monitor.getByRole("button", { name: "Refresh" }).waitFor();
    assert.equal(await monitor.getByRole("button", { name: "Take a still" }).count(), 0);
    await shot("try-skin-off-1920x1040");
    await monitor.getByRole("button", { name: "Tag a spot" }).click();
    await monitor.getByRole("button", { name: /Tag a preview spot/ }).click({ position: { x: 40, y: 60 } });
    await monitor.getByText("Hit sent to Bugs.").waitFor();
    assert.deepEqual(Object.keys(state.reports[0].telemetry).sort(), ["clickedPoint", "versionId", "viewport"]);
  });
});

test("Try mock: loading with the skin off from the start opens the plain monitor", { skip }, async t => {
  await withTry(t, async ({ page, monitor }) => {
    await monitor.getByRole("button", { name: "Tag a spot" }).waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.dataset.skin), undefined);
    assert.equal(await page.locator(".try-mock").count(), 0);
  }, { skin: false, query: "&tab=inbox" });
});

test("Try skin off: monitor opens and closes cleanly via Back/Forward, after reload, and via open-station event", { skip }, async t => {
  await withTry(t, async ({ page, monitor }) => {
    // Wait for initial load on ?tab=inbox -> Try monitor (opened by withTry's openTry).
    await monitor.getByRole("button", { name: "Tag a spot" }).waitFor();
    // Reload while URL is on Build flow (tab cleared by onExitOverview): no stale monitor stuck open.
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.locator("#station-tab-try").waitFor();
    await page.getByRole("heading", { name: "Build flow" }).waitFor();
    assert.equal(await monitor.count(), 0, "reload after Try from overview starts cleanly on Build flow");

    // 1. After a reload directly on ?tab=inbox (skin off), Try opens the plain monitor and closes cleanly on Escape.
    await page.goto(`${new URL(page.url()).origin}/?team=${project.id}&tab=inbox`, { waitUntil: "domcontentloaded" });
    await page.getByTestId("boring-tab-inbox").waitFor({ state: "visible" });
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.getByTestId("boring-tab-inbox").waitFor({ state: "visible" });
    await page.locator("#station-tab-try").click();
    await monitor.getByRole("button", { name: "Tag a spot" }).waitFor();
    assert.equal(await page.locator(".try-mock").count(), 0);
    await page.keyboard.press("Escape");
    await monitor.waitFor({ state: "detached" });
    await page.getByRole("heading", { name: "Build flow" }).waitFor();

    // 2. open-station event from Project overview opens plain Try monitor; __close__ closes it cleanly to Build flow.
    await page.locator(".shell-v2-cockpit-menu > summary").click();
    await page.locator(".shell-v2-cockpit-menu > div").getByRole("button", { name: "Project overview", exact: true }).click();
    await page.getByTestId("boring-overview-title").waitFor({ state: "visible" });
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("vs:shell-open-station", { detail: { stationId: "try" } })));
    await monitor.getByRole("button", { name: "Tag a spot" }).waitFor();
    assert.equal(await page.getByTestId("boring-overview-title").count(), 0, "open-station exits overview");
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("vs:shell-open-station", { detail: { stationId: "__close__" } })));
    await monitor.waitFor({ state: "detached" });
    await page.getByRole("heading", { name: "Build flow" }).waitFor();

    // open-station from Build flow (overview closed) stays on Build flow when skin is off.
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("vs:shell-open-station", { detail: { stationId: "try" } })));
    await page.waitForTimeout(100);
    assert.equal(await monitor.count(), 0, "open-station from Build flow stays on Build flow with skin off");
    assert.equal(await page.getByRole("heading", { name: "Build flow" }).isVisible(), true);

    // 3. Back/Forward with ?tab=inbox -> click Try -> Back hides monitor and shows Idea Inbox -> Forward shows Build flow cleanly.
    await page.evaluate(() => {
      history.pushState(null, "", `${location.pathname}?team=${new URLSearchParams(location.search).get("team")}&tab=inbox`);
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await page.getByTestId("boring-tab-inbox").waitFor({ state: "visible" });
    await page.locator("#station-tab-try").click();
    await monitor.getByRole("button", { name: "Tag a spot" }).waitFor();
    await page.goBack();
    await page.waitForFunction(() => document.querySelector('[data-testid="boring-tab-inbox"]')?.classList.contains("on"));
    assert.equal(await monitor.isVisible(), false, "Back from Try monitor returns to Idea Inbox with monitor hidden");
    await page.goForward();
    await page.getByRole("heading", { name: "Build flow" }).waitFor();
    assert.equal(await monitor.count(), 0, "Forward past overview lands cleanly on Build flow without stale Try monitor");

    // 4. Back from Try monitor opened from Project overview over a station URL must leave the Try monitor.
    await page.evaluate(() => {
      history.pushState(null, "", `${location.pathname}?team=${new URLSearchParams(location.search).get("team")}&focus=1&agent=station%3Atimeline`);
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await page.locator("#station-tab-timeline").waitFor();
    await page.locator(".shell-v2-cockpit-menu > summary").click();
    await page.locator(".shell-v2-cockpit-menu > div").getByRole("button", { name: "Project overview", exact: true }).click();
    await page.getByTestId("boring-overview-title").waitFor({ state: "visible" });
    await page.locator("#station-tab-try").click();
    await monitor.getByRole("button", { name: "Tag a spot" }).waitFor();
    await page.goBack();
    await monitor.waitFor({ state: "detached", timeout: 4000 });
    assert.equal(await page.getByTestId("shell-v2-station-panel").getAttribute("aria-labelledby"), "station-tab-timeline", "Back leaves Try monitor back to Timeline");
  }, { skin: false, query: "&tab=inbox" });
});

test("Try mock: a project with nothing to open says so in plain words and asks for a browser version in chat", { skip }, async t => {
  await withTry(t, async ({ page, monitor, state }) => {
    await monitor.getByText("There is nothing to open here yet.").waitFor();
    await monitor.getByText("Softer landing sound").waitFor();
    assert.doesNotMatch(await monitor.innerText(), /HEAD|Branch|checkout|vs version|diagnostics/i);
    await monitor.getByRole("button", { name: "Ask Overlord for a browser version" }).click();
    await monitor.getByText("Added to the chat. Nothing was sent.").waitFor();
    assert.match(await page.locator("#shell-v2-overlord-chat textarea").inputValue(), /open in the browser/);
    assert.deepEqual(state.reports, []);
  }, { empty: true });
});

const buildingOption = {
  ref: "layout-check", title: "Build the alternative Try layout", state: "building", updatedAt: "2026-12-23T18:00:00Z",
};

test("Try picker caps card rows on wide desktop", { skip }, async t => {
  await withTry(t, async ({ page, monitor }) => {
    const picker = monitor.getByRole("region", { name: "Pick something to try" });
    const row = picker.getByRole("listitem");
    await row.getByRole("button", { name: /^Stop / }).waitFor();
    const desktop = await row.boundingBox();
    await page.setViewportSize({ width: 3200, height: 1080 });
    const wide = await row.boundingBox();
    const pickerBox = await picker.boundingBox();
    assert.ok(wide.width <= desktop.width + 1, `row grew from ${desktop.width}px to ${wide.width}px`);
    assert.ok(wide.width < pickerBox.width / 2, `row is ${wide.width}px in a ${pickerBox.width}px picker`);
  }, { empty: true, options: [buildingOption], query: "&station=try&focus=try", viewport: { width: 1920, height: 1080 } });
});

test("Try phone status cards place actions below their text at 320px", { skip }, async t => {
  const failed = { ...buildingOption, ref: "layout-check-failed", state: "failed", error: "Build failed at " + "long-output-path/".repeat(8) };
  await withTry(t, async ({ page, monitor }) => {
    const safeArea = await page.context().newCDPSession(page);
    await safeArea.send("Emulation.setSafeAreaInsetsOverride", { insets: { top: 20, left: 12, right: 12, bottom: 24 } });
    for (const name of ["Stop", "Try again"]) {
      const card = monitor.getByTestId("phone-try-option-status").filter({ has: page.getByRole("button", { name, exact: true }) });
      await card.waitFor();
      const layout = await card.evaluate(node => {
        const text = node.firstElementChild.getBoundingClientRect();
        const actions = node.querySelector("button").getBoundingClientRect();
        const card = node.getBoundingClientRect();
        return {
          stacked: actions.top >= text.bottom - 1,
          fits: node.scrollWidth <= node.clientWidth + 1 && card.left >= 0 && card.right <= innerWidth
            && actions.left >= card.left && actions.right <= card.right && document.documentElement.scrollWidth <= innerWidth,
        };
      });
      assert.deepEqual(layout, { stacked: true, fits: true }, name);
    }
  }, { phone: true, options: [buildingOption, failed], query: "&focus=1&agent=station%3Atry", viewport: { width: 320, height: 740 } });
});
