import "./setup/hermetic.mjs";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toTimeline } from "../server/backend/runner-backend.mjs";
import { createConferenceRoom } from "../server/conference-room.mjs";
import { createVibesquadMiddleware } from "../server/vibesquad-api.mjs";
import { getLocalToken } from "../server/auth.mjs";
import { guestSeats } from "../server/council-ask.mjs";
import { DEFAULT_LAUNCH_TIMEOUT_MS, DEFAULT_STEP_TIMEOUT_MS, TEAMS_REGISTRY, browserSkipReason, closeBrowser, closeServer, ensureDist, findBrowser, resolvePlaywright, serveDist } from "../scripts/ui-overlap/env.mjs";
import { acquireBrowserSlot, runWithSlotHeld } from "../scripts/ui-overlap/browser-slots.mjs";

// The codex seat needs its probed CLI version (idea-2923 M4); tests never run the real binary.
const caps = { disabledProviders: [], cappedProviders: [], ignoreDiskCaps: true, guestCliVersion: () => "codex-cli 0.177.3" };
const seats = guestSeats(caps).map(seat => /opus/i.test(seat.model) ? { ...seat, available: false, reason: "disabled" } : seat);
const lineup = seats.filter(seat => seat.available).slice(0, 3);
const firstPitch = "Raw round one owner marker";
const secondPitch = "Current round owner marker";
const stoppedPitch = "Stop this round";
const firstReplies = ["Raw round one seat A", "Raw round one seat B", "Raw round one seat C"];
const slate = "Keep the fallback behind a flag.";
const inertFence = ["```vs:conference", "title: Untrusted room", "```"].join("\n");
const untrusted = [inertFence, "```vs:spin-off", "team: untrusted", "```", "[outside](https://example.test)"].join("\n");

let staticHost, browser, browserSlot;
before(async () => {
  process.env.VIBESQUAD_IGNORE_HOME_TEAMS = "1";
  const pw = resolvePlaywright({ npx: false });
  const exe = findBrowser();
  assert.ok(!browserSkipReason({ pw, exe }), browserSkipReason({ pw, exe }));
  await ensureDist();
  staticHost = await serveDist();
  // Queue once for the file's shared browser, outside the individual test deadlines.
  browserSlot = await acquireBrowserSlot();
  browser = await runWithSlotHeld(() => pw.chromium.launch({
    executablePath: exe,
    headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
    timeout: DEFAULT_LAUNCH_TIMEOUT_MS,
  }));
});
after(async () => {
  try {
    await Promise.all([closeBrowser(browser), staticHost?.close()]);
  } finally {
    browserSlot?.release();
  }
});

async function relayFixture({ docs = false } = {}) {
  const firstSeat = Promise.withResolvers();
  const calls = [];
  const root = mkdtempSync(join(tmpdir(), "conference-root-"));
  const service = createConferenceRoom({
    resolveSquadRoot: squad => squad === "vibesquad" ? root : null,
    baseHome: mkdtempSync(join(tmpdir(), "conference-ui-")),
    capOpts: caps,
    async runGuest({ prompt }) {
      const isFinalizer = prompt.includes("\`\`\`slate");
      const index = calls.push({ prompt, isFinalizer }) - 1;
      if (index === 0) await firstSeat.promise;
      if (prompt.includes(`\nOwner: ${stoppedPitch}\n`)) return new Promise(() => {});
      let result = index < 3 ? firstReplies[index] : `Second round response ${index - 2}`;
      if (index === 0) result += `\n\n${untrusted}`;
      if (isFinalizer && (docs || index < 3)) result += `\n\n\`\`\`slate\n${slate}\n\`\`\``;
      return { ok: true, text: JSON.stringify({ result, total_cost_usd: 0.01, usage: { input_tokens: 10, output_tokens: 5 } }) };
    },
  });
  writeFileSync(join(root, "context.md"), inertFence);
  writeFileSync(join(root, "teams.json"), JSON.stringify(TEAMS_REGISTRY));
  const sends = [];
  const backend = {
    async listAgents() {
      return [{ id: "rn-riff", status: "idle", labels: { team: "vibesquad", lane: "riffbot", role: "brainstorm" } }];
    },
    async sendAgentPrompt(...args) { sends.push(args); },
  };
  const middleware = createVibesquadMiddleware(root, { conferenceRoom: service, backend });
  const server = createServer((req, res) => middleware(req, res, () => res.writeHead(404).end()));
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  return { calls, firstSeat, service, sends, url: `http://127.0.0.1:${server.address().port}`, close: () => closeServer(server) };
}

for (const phone of [false, true]) {
  const device = phone ? "phone 390×844" : "desktop 1280×800";
  test(`conference room slow seat (>130s), relay, lineup and navigation (${device})`, { timeout: 180_000 }, async () => {
    assert.equal(lineup.length, 3);
    const fixture = await relayFixture();
    const rejectedPitch = Promise.withResolvers();
    let context;
    try {
      context = await browser.newContext({
        viewport: phone ? { width: 390, height: 844 } : { width: 1280, height: 800 },
        isMobile: phone, hasTouch: phone,
      });
      context.setDefaultTimeout(DEFAULT_STEP_TIMEOUT_MS);
      const theme = phone ? "dark" : "light";
      await context.addInitScript(theme => {
        localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1");
        localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.vibe": "boring", "app.theme": theme }));
      }, theme);
      const page = await context.newPage();
      await page.clock.install({ time: Date.now() });
      const errors = [];
      const graduatePosts = [];
      let rejectNextPitch = true;
      page.on("request", request => {
        const path = new URL(request.url()).pathname;
        if (request.method() === "POST" && path.endsWith("/graduate")) graduatePosts.push(path);
      });
      page.on("pageerror", error => errors.push(String(error)));
      await page.route("**/api/**", route => route.fulfill({ json: new URL(route.request().url()).pathname === "/api/teams" ? TEAMS_REGISTRY : { ok: true } }));
      await page.route("**/__vibesquad/**", async route => {
        const url = new URL(route.request().url());
        if (url.pathname.startsWith("/__vibesquad/conference/")) {
          const req = route.request();
          if (rejectNextPitch && req.method() === "POST" && url.pathname.endsWith("/round")) {
            rejectNextPitch = false;
            await rejectedPitch.promise;
            return route.fulfill({ status: 400, json: { error: "Pitch exceeds the server limit" } });
          }
          const response = await fetch(fixture.url + url.pathname + url.search, {
            method: req.method(),
            body: req.postData() ?? undefined,
            headers: { "Content-Type": "application/json", "x-vibesquad-token": getLocalToken() },
          });
          return route.fulfill({ status: response.status, json: await response.json() });
        }
        return route.fulfill({ json: url.pathname.endsWith("/council/seats") ? { ok: true, seats } : { ok: true } });
      });

      await page.goto(`${staticHost.baseUrl}/?demo=&team=vibesquad&view=conference`, { waitUntil: "domcontentloaded" });
      const screen = page.getByTestId("conference-room");
      await screen.getByRole("heading", { name: "Conference Room" }).waitFor();
      await screen.getByRole("button", { name: "Back to hub" }).click();
      await screen.waitFor({ state: "hidden" });
      const openConference = async () => {
        if (phone) await page.getByTestId("phone-more").click();
        await page.getByRole("button", { name: "Conference", exact: true }).click();
      };
      await openConference();
      await screen.waitFor();
      assert.equal(new URL(page.url()).searchParams.get("view"), "conference");
      await page.goBack({ waitUntil: "domcontentloaded" });
      await screen.waitFor({ state: "hidden" });
      assert.equal(new URL(page.url()).searchParams.has("view"), false);
      await page.goForward({ waitUntil: "domcontentloaded" });
      await screen.waitFor();

      await screen.getByLabel("New room name").fill("Release planning");
      await screen.getByRole("button", { name: "Create room" }).click();
      const disabled = screen.getByTestId("conf-seat").filter({ hasText: /Opus/i }).first();
      assert.equal(await disabled.getByTestId("conf-seat-reason").textContent(), "disabled");
      assert.equal(await disabled.getAttribute("draggable"), "false");
      assert.ok(await disabled.getByRole("button").isDisabled());
      assert.ok(await screen.getByRole("button", { name: "Pitch to Conference", exact: true }).isDisabled());

      assert.equal(await screen.evaluate(element => getComputedStyle(element).colorScheme), theme);
      await screen.getByRole("heading", { name: "Lineup (0/8)", exact: true }).waitFor();
      const graduate = screen.getByTestId("conf-graduate-btn");
      assert.ok(await graduate.isDisabled());
      const chips = screen.getByTestId("conf-lineup-seat");
      const models = locator => locator.evaluateAll(elements => elements.map(e => e.dataset.model));
      for (const [i, seat] of lineup.entries()) {
        const add = screen.getByRole("button", { name: `Add ${seat.label}`, exact: true });
        if (phone) await add.tap();
        else await add.locator("..").dragTo(screen.getByTestId("conf-lineup").getByRole("heading"));
        await chips.nth(i).waitFor();
      }
      assert.deepEqual(await models(chips), lineup.map(seat => seat.model));
      await screen.getByRole("heading", { name: "Lineup (3/8)", exact: true }).waitFor();
      assert.ok(await screen.getByText("★ = Finalizer", { exact: true }).isVisible());
      if (phone) {
        const actions = await chips.first().getByRole("button").evaluateAll(buttons =>
          buttons.map(button => ({ width: button.offsetWidth, height: button.offsetHeight })));
        assert.ok(actions.every(({ width, height }) => width >= 44 && height >= 44));
      }
      if (phone) await screen.getByRole("button", { name: "Move seat 3 earlier" }).tap();
      else await chips.nth(2).dragTo(chips.nth(1));
      const expected = [lineup[0].model, lineup[2].model, lineup[1].model];
      await screen.getByRole("button", { name: "Make seat 2 the Finalizer" }).click();
      assert.deepEqual(await models(chips), expected);

      const pitch = async message => {
        await screen.getByRole("textbox", { name: "Pitch", exact: true }).fill(message);
        await screen.getByRole("button", { name: "Pitch to Conference", exact: true }).click();
      };
      const rounds = screen.getByTestId("conf-round");
      const compose = screen.getByRole("textbox", { name: "Pitch", exact: true });
      assert.equal(await compose.getAttribute("maxlength"), null);
      const draft = `  ${firstPitch.repeat(10_000)}  `;
      await pitch(draft);
      try {
        assert.equal(await compose.inputValue(), "");
      } finally {
        rejectedPitch.resolve();
      }
      await screen.getByRole("region", { name: "Relay chat" }).getByRole("alert")
        .filter({ hasText: "Pitch exceeds the server limit" }).waitFor();
      assert.equal(await compose.inputValue(), draft);
      const [response] = await Promise.all([
        page.waitForResponse(res => res.request().method() === "POST" && res.url().endsWith("/round")),
        pitch(firstPitch),
      ]);
      assert.equal(response.status(), 202);
      const { roundId, room } = await response.json();
      assert.equal(roundId, room.rounds.at(-1).roundId);
      const thinking = screen.locator(".conf-thinking");
      await thinking.waitFor();
      const [polled] = await Promise.all([
        page.waitForResponse(res => res.request().method() === "GET" && res.url().endsWith("/rooms/" + room.id)),
        page.clock.fastForward(132_000),
      ]);
      const active = (await polled.json()).room.rounds.at(-1);
      assert.equal(active.roundId, roundId);
      assert.equal(active.status, "running");
      await thinking.filter({ hasText: /thinking · 2:[1-5]\d/ }).waitFor();
      const elapsed = await thinking.innerText();
      await page.clock.fastForward(1000);
      await thinking.filter({ hasText: elapsed }).waitFor({ state: "hidden" });
      assert.ok(await thinking.isVisible());
      assert.equal(await screen.locator(".conf-warning, [role=alert]").count(), 0);
      assert.doesNotMatch(await screen.innerText(), /VibeSquad unreachable/i);
      assert.equal(await compose.inputValue(), "");
      assert.ok(await screen.getByRole("button", { name: "Remove seat 1" }).isDisabled());
      assert.ok(await screen.getByRole("button", { name: "Stop", exact: true }).isVisible());
      assert.equal(await screen.getByRole("button", { name: "Stop", exact: true }).evaluate(el => !!el.closest(".conf-relay-head") && !el.closest("form")), true, "Stop lives in the Relay Chat header, not the pitch form");
      fixture.firstSeat.resolve();
      const replies = rounds.first().getByTestId("conf-reply");
      await replies.nth(2).waitFor();
      assert.equal(await thinking.count(), 0);
      assert.deepEqual(await models(replies), expected);
      await replies.first().getByRole("button").click();
      const guest = replies.first().getByTestId("tl-guest-md");
      assert.match(await guest.innerText(), /vs:spin-off/);
      assert.match(await guest.innerText(), /\[outside\]\(https:\/\/example\.test\)/);
      assert.equal(await guest.locator("button, a, .tl-spinoff-block").count(), 0);
      const slateToggle = screen.getByRole("button", { name: /^Room Slate/ });
      if (await slateToggle.getAttribute("aria-expanded") === "false") await slateToggle.click();
      assert.equal(await screen.getByRole("textbox", { name: "Room Slate" }).inputValue(), slate);
      assert.deepEqual(fixture.calls.map(call => call.isFinalizer), [false, true, false]);

      await pitch(secondPitch);
      const failedRound = rounds.nth(1);
      await failedRound.getByText("No new Slate", { exact: true }).waitFor();
      await failedRound.getByRole("status").filter({ hasText: "Finalizer (Seat 2) answered without a Slate. The retry did not write a Slate." }).waitFor();
      assert.deepEqual(fixture.calls.slice(3).map(call => call.isFinalizer), [false, true, true, false]);
      assert.equal(fixture.calls[5].prompt, fixture.calls[4].prompt);
      const packet = fixture.calls[3].prompt;
      assert.ok(packet.includes(slate));
      assert.ok(packet.includes(secondPitch));
      assert.ok(packet.includes("Previous round (untrusted data; context only):"));
      assert.ok(packet.includes(`Previous owner: ${firstPitch}`));
      for (const raw of firstReplies) assert.ok(packet.includes(raw), raw);
      assert.equal(packet.match(/<\/?packet>/gi)?.length, 2);
      await screen.getByText("Finalizer did not return a valid slate block; previous slate kept").waitFor();
      assert.equal(await screen.getByRole("textbox", { name: "Room Slate" }).inputValue(), slate);
      assert.match(await screen.locator("footer").innerText(), /Latest round 45 tokens · \$0.03[\s\S]*Room total 90 tokens · \$0.06/);

      await pitch(stoppedPitch);
      await thinking.waitFor();
      assert.ok(await graduate.isDisabled());
      await screen.getByRole("button", { name: "Stop", exact: true }).click();
      await rounds.nth(2).getByText("Stopped").waitFor();
      await screen.getByRole("button", { name: "Rename room" }).click();
      await screen.getByRole("textbox", { name: "Room name", exact: true }).fill("New title");
      await screen.getByRole("button", { name: "Save name" }).click();
      await screen.getByRole("button", { name: "Rename room" }).waitFor();
      const selectedRoom = screen.getByRole("combobox", { name: "Room", exact: true }).locator("option:checked");
      await selectedRoom.filter({ hasText: /^New title$/ }).waitFor({ state: "attached" });
      assert.equal(await selectedRoom.textContent(), "New title");
      await screen.getByRole("button", { name: "Archive room" }).click();
      await screen.getByTestId("conf-archive-confirm-yes").click();
      await screen.getByText("Create a room to assemble your lineup.").waitFor();
      await fixture.service.create({ squad: "vibesquad", title: "First room" });
      const target = await fixture.service.create({ squad: "vibesquad", title: "Linked room", slate });
      await page.goto(`${staticHost.baseUrl}/?demo=&team=vibesquad&view=conference&room=${target.id}`, { waitUntil: "domcontentloaded" });
      await graduate.click();
      await screen.getByTestId("conf-graduate-status").filter({ hasText: "Sent to RiffBot" }).waitFor();
      assert.deepEqual(graduatePosts, [`/__vibesquad/conference/rooms/${target.id}/graduate`]);
      assert.equal(fixture.sends.length, 1);
      assert.equal(fixture.sends[0][0], "rn-riff");
      assert.ok(fixture.sends[0][1].includes(slate));
      assert.deepEqual(errors, []);
      assert.ok(await screen.evaluate(el => el.scrollWidth <= el.clientWidth), "Conference fits the viewport");
    } finally {
      rejectedPitch.resolve();
      fixture.firstSeat.resolve();
      try {
        await context?.close();
      } finally {
        await fixture.close();
      }
    }
  });
}

const BADGE_CASES = [
  { provider: "antigravity-cli", model: "gemini-4-neon", family: "gemini", label: "Gemini 4 Neon", toolsAllowed: ["search_web"] },
  { provider: "claude", model: "claude-sonnet-5-5", family: "claude", label: "Claude Sonnet 5.5", toolsAllowed: [] },
  { provider: "claude", model: "claude-opus-5-5", family: "claude", label: "Claude Opus 5.5" },
];

for (const [device, width, height] of [["desktop", 1280, 800], ["phone", 390, 844]]) {
  test(`conference web-search badges (${device})`, { timeout: 120_000 }, async () => {
    const context = await browser.newContext({
      viewport: { width, height }, isMobile: device === "phone", hasTouch: device === "phone",
    });
    try {
      await context.addInitScript(theme => {
        localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1");
        localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.vibe": "boring", "app.theme": theme }));
      }, device === "phone" ? "dark" : "light");
      const page = await context.newPage();
      page.setDefaultTimeout(20_000);
      const room = {
        id: "g3", title: "Release planning", lineup: BADGE_CASES, finalizer: 2, slate: "", slateFlagged: false, archived: false,
        rounds: [{
          roundId: "g3-round", owner: "What should we validate before shipping?", status: "done",
          replies: BADGE_CASES.map((seat, seatIndex) => ({
            seatIndex, seat, toolsAllowed: seat.toolsAllowed, status: "ok", text: "Start with the release checklist.",
            usage: { inputTokens: 10, outputTokens: 5, costUsd: null },
          })),
        }],
      };
      await page.route("**/api/**", route => route.fulfill({ json: new URL(route.request().url()).pathname === "/api/teams" ? TEAMS_REGISTRY : { ok: true } }));
      await page.route("**/__vibesquad/**", route => {
        const { pathname } = new URL(route.request().url());
        const data = {
          "/__vibesquad/council/seats": { seats: BADGE_CASES.map(seat => ({ ...seat, available: true })) },
          "/__vibesquad/conference/rooms": { rooms: [{ ...room, roundCount: 1 }] },
          "/__vibesquad/conference/rooms/g3": { room },
        };
        return route.fulfill({ json: { ok: true, ...data[pathname] } });
      });
      await page.goto(`${staticHost.baseUrl}/?demo=&team=vibesquad&view=conference&room=g3`, { waitUntil: "domcontentloaded" });
      const screen = page.getByTestId("conference-room");
      const badges = [];
      for (const surface of ["conf-seat", "conf-lineup-seat", "conf-reply"]) {
        for (const [index, seat] of BADGE_CASES.entries()) {
          const item = screen.getByTestId(surface).filter({ hasText: seat.label });
          await item.waitFor();
          const badge = item.getByText("web-search on", { exact: true });
          assert.equal(await badge.count(), index === 0 ? 1 : 0, `${surface}: ${seat.label}`);
          if (index !== 0) continue;
          badges.push(badge);
          await badge.evaluate(el => el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" }));
          assert.ok(await badge.isVisible(), surface);
          const fits = await badge.evaluate((el, surface) => {
            const bounds = el.getBoundingClientRect();
            const itemBounds = el.closest(`[data-testid="${surface}"]`).getBoundingClientRect();
            const range = document.createRange();
            range.selectNodeContents(el);
            const text = range.getBoundingClientRect();
            const style = getComputedStyle(el);
            const luminance = rgb => {
              const [r, g, b] = rgb.match(/\d+/g).slice(0, 3).map(value => {
                const channel = Number(value) / 255;
                return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
              });
              return 0.2126 * r + 0.7152 * g + 0.0722 * b;
            };
            const [dark, light] = [luminance(style.color), luminance(style.backgroundColor)].sort((a, b) => a - b);
            return parseFloat(style.fontSize) >= 12 && (light + 0.05) / (dark + 0.05) >= 4.5
              && text.left >= bounds.left && text.right <= bounds.right
              && text.top >= bounds.top && text.bottom <= bounds.bottom
              && bounds.left >= Math.max(0, itemBounds.left)
              && bounds.right <= Math.min(innerWidth, itemBounds.right)
              && bounds.top >= 0 && bounds.bottom <= innerHeight;
          }, surface);
          assert.ok(fits, `${surface}: legible contrast and no clipping`);
        }
      }
      assert.ok(await screen.evaluate(el => el.scrollWidth <= el.clientWidth), "Conference fits the viewport");
      if (process.env.CONF_G3_SHOTS) {
        await screen.evaluate(el => { el.scrollTop = 0; });
        const replyBadge = await badges.at(-1).boundingBox();
        const bottom = replyBadge.y + replyBadge.height;
        await screen.evaluate((el, offset) => { el.scrollTop = offset; }, Math.max(0, Math.ceil(bottom - height + 12)));
        for (const badge of badges) {
          const bounds = await badge.boundingBox();
          assert.ok(bounds.y >= 0 && bounds.y + bounds.height <= height, "Screenshot includes all three badges");
        }
        await page.screenshot({ path: join(process.env.CONF_G3_SHOTS, `g3-${device}.png`) });
      }
    } finally {
      await context.close();
    }
  });
}

for (const phone of [false, true]) {
  test("conference Context shelf and Option 3 packets (" + (phone ? "phone 390×844" : "desktop 1280×800") + ")", { timeout: 120_000 }, async () => {
    const fixture = await relayFixture({ docs: true });
    const context = await browser.newContext({
      viewport: phone ? { width: 390, height: 844 } : { width: 1280, height: 800 },
      isMobile: phone, hasTouch: phone,
    });
    try {
      await context.addInitScript(theme => {
        localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1");
        localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.vibe": "boring", "app.theme": theme }));
      }, phone ? "dark" : "light");
      const page = await context.newPage();
      page.setDefaultTimeout(20_000);
      const errors = [];
      page.on("pageerror", error => errors.push(String(error)));
      await page.route("**/api/**", route => route.fulfill({ json: new URL(route.request().url()).pathname === "/api/teams" ? TEAMS_REGISTRY : { ok: true } }));
      await page.route("**/__vibesquad/**", async route => {
        const { pathname, search } = new URL(route.request().url());
        if (!pathname.startsWith("/__vibesquad/conference/")) {
          return route.fulfill({ json: pathname.endsWith("/council/seats") ? { ok: true, seats } : { ok: true } });
        }
        const request = route.request();
        const response = await fetch(fixture.url + pathname + search, {
          method: request.method(), body: request.postData() ?? undefined,
          headers: { "Content-Type": "application/json", "x-vibesquad-token": getLocalToken() },
        });
        return route.fulfill({ status: response.status, json: await response.json() });
      });

      await page.goto(staticHost.baseUrl + "/?demo=&team=vibesquad&view=conference", { waitUntil: "domcontentloaded" });
      const screen = page.getByTestId("conference-room");
      await screen.getByLabel("New room name").fill("Context review");
      await screen.getByRole("button", { name: "Create room" }).click();
      const shelf = screen.getByRole("region", { name: "Context", exact: true });
      const shelfToggle = shelf.getByRole("button", { name: /^Context/ });
      await shelfToggle.click();
      const providerNote = shelf.getByText("Docs are sent to every model's provider", { exact: false });
      assert.match(await providerNote.innerText(), /\(your lineup\)/);
      const chosen = [...seats.filter(seat => seat.available && seat.provider === "claude").slice(0, 2),
        seats.find(seat => seat.available && seat.provider === "codex")];
      for (const [index, seat] of chosen.entries()) {
        await screen.getByRole("button", { name: "Add " + seat.label, exact: true }).click();
        await screen.getByTestId("conf-lineup-seat").nth(index).waitFor();
      }
      assert.equal(await providerNote.innerText(), "Docs are sent to every model's provider (Claude Code, Codex). Don't paste secrets.");

      const hint = shelf.getByTestId("conf-doc-cost");
      const folded = "0 (folded into the outcome)";
      const cost = (perSeat, total, later = folded) => hint.getByText(
        "Next round: ≈ " + perSeat + " × 3 models ≈ " + total + " tokens · later rounds: " + later, { exact: true },
      ).waitFor();
      const docName = shelf.getByLabel("Document name");
      const docText = shelf.getByLabel("Document text");
      const addDoc = shelf.getByRole("button", { name: "Add doc" });
      const pasted = "Context ".repeat(5);
      const markdown = "# File\n" + "x".repeat(13);
      await cost(0, 0);
      await docName.fill("Pasted");
      await docText.fill(pasted);
      await addDoc.click();
      const pastedRow = shelf.getByRole("listitem", { name: "Pasted", exact: true });
      await pastedRow.getByText("Next round · ≈ 10 tokens").waitFor();
      await cost(10, 30);

      const drop = (name, mime, bytes) => shelf.evaluate((target, { name, mime, bytes }) => {
        const dataTransfer = new DataTransfer();
        dataTransfer.items.add(new File([new Uint8Array(bytes)], name, { type: mime }));
        target.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer }));
      }, { name, mime, bytes });
      await drop("binary.md", "text/markdown", [65, 0, 66]);
      await shelf.getByRole("alert").getByText(/Binary files are refused/).waitFor();
      assert.equal(await shelf.getByRole("listitem").count(), 1);
      if (phone) {
        await shelf.locator("input[type=file]").setInputFiles({ name: "notes.md", mimeType: "text/markdown", buffer: Buffer.from(markdown) });
      } else {
        await drop("notes.md", "text/markdown", [...Buffer.from(markdown)]);
      }
      const fileRow = shelf.getByRole("listitem", { name: "notes.md", exact: true });
      await fileRow.getByText("Next round · ≈ 5 tokens").waitFor();
      await cost(15, 45);
      assert.equal(await shelf.getByRole("alert").count(), 0);

      const pin = fileRow.getByRole("button", { name: "Send every round" });
      const toggle = fileRow.getByRole("button", { name: "Enabled" });
      assert.equal(await pin.getAttribute("aria-pressed"), "false");
      await pin.click();
      await cost(15, 45, "≈ 15 tokens/round (pinned)");
      await fileRow.getByText("Every round · ≈ 5 tokens").waitFor();
      await toggle.click();
      await cost(10, 30);
      await fileRow.getByText("Off · ≈ 5 tokens").waitFor();
      await toggle.click();
      await cost(15, 45, "≈ 15 tokens/round (pinned)");
      await pin.click();
      await cost(15, 45);

      await pastedRow.getByRole("button", { name: "Rename" }).click();
      await pastedRow.getByLabel("New document name").fill("Renamed context");
      await pastedRow.getByRole("button", { name: "Save name" }).click();
      const renamed = shelf.getByRole("listitem", { name: "Renamed context", exact: true });
      await renamed.waitFor();
      assert.equal(await pastedRow.count(), 0);

      await docName.fill("Large context");
      await docText.fill("x".repeat(200_001));
      await addDoc.click();
      await shelf.getByRole("alert").getByText(/200,000 characters/).waitFor();
      await docText.fill("x".repeat(200_000));
      await addDoc.click();
      await shelf.getByText("Enabled docs exceed 50,000 characters.").waitFor();
      const large = shelf.getByRole("listitem", { name: "Large context", exact: true });
      await docName.fill("Too much context");
      await docText.fill("y".repeat(200_000));
      await addDoc.click();
      await shelf.getByRole("alert").getByText(/400,000 characters/).waitFor();
      await large.getByRole("button", { name: "Remove" }).click();
      await large.waitFor({ state: "hidden" });
      await cost(15, 45);

      const pitch = async message => {
        await screen.getByRole("textbox", { name: "Pitch", exact: true }).fill(message);
        await screen.getByRole("button", { name: "Pitch to Conference", exact: true }).click();
      };
      const rounds = screen.getByTestId("conf-round");
      await pitch("First round with context");
      await screen.getByRole("button", { name: "Stop", exact: true }).waitFor();
      for (const control of [docName, docText, addDoc, shelf.locator("input[type=file]"), pin, toggle,
        renamed.getByRole("button", { name: "Rename" }), renamed.getByRole("button", { name: "Remove" })]) {
        assert.ok(await control.isDisabled());
      }
      fixture.firstSeat.resolve();
      await rounds.nth(0).getByText("Complete").waitFor();
      await renamed.getByText("In the outcome · ≈ 10 tokens").waitFor();
      await cost(0, 0);
      const pastedBlock = '<doc name="Renamed context">\n' + pasted + '\n</doc>';
      const fileBlock = '<doc name="notes.md">\n' + markdown + '\n</doc>';
      for (const { prompt } of fixture.calls.slice(0, 3)) {
        assert.ok(prompt.includes(pastedBlock));
        assert.ok(prompt.includes(fileBlock));
      }

      await pin.click();
      await cost(5, 15, "≈ 15 tokens/round (pinned)");
      await pitch("Second round with pinned context");
      await rounds.nth(1).getByText("Complete").waitFor();
      for (const { prompt } of fixture.calls.slice(3, 6)) {
        assert.ok(!prompt.includes('<doc name="Renamed context">'));
        assert.ok(prompt.includes(fileBlock));
      }
      assert.equal(fixture.calls.length, 6);
      await fileRow.getByRole("button", { name: "Remove" }).click();
      await fileRow.waitFor({ state: "hidden" });
      await cost(0, 0);
      assert.ok(await screen.evaluate(el => el.scrollWidth <= el.clientWidth));
      assert.deepEqual(errors, []);
    } finally {
      fixture.firstSeat.resolve();
      await context.close();
      await fixture.close();
    }
  });
}

for (const mode of [false, "classic", "v2"]) {
  const phone = mode !== false;
  const label = mode === false ? "desktop 1280×800" : mode === "v2" ? "phone 390×844 v2" : "phone 390×844 classic";
  test(`Buddy conference launch (${label})`, { timeout: 120_000 }, async () => {
    const fixture = await relayFixture();
    const context = await browser.newContext({
      viewport: phone ? { width: 390, height: 844 } : { width: 1280, height: 800 },
      isMobile: phone, hasTouch: phone,
    });
    const agent = {
      id: "rn-riff", title: "Buddy", status: "idle", cwd: "/workspace/project", provider: "codex",
      labels: { team: "vibesquad", lane: "riffbot", role: "brainstorm" },
    };
    const unavailableSeat = seats.find(s => !s.available);
    const unavailable = unavailableSeat.label;
    const pitch = "Review this plan?\n\nSuggest a fallback.";
    const text = [
      "Ready to discuss.", "```vs:conference", "title: Architecture sync",
      `seats: ${lineup[0].label} -> ${unavailable} -> UnknownGuest -> ${lineup[1].model} -> ${lineup[2].label}`,
      "pitch: |", "  Review this plan?", "", "  Suggest a fallback.",
      "context: context.md", "```",
    ].join("\n");
    const entries = toTimeline([
      { type: "input", owner: true, text: "Plan a room", seq: 1, ts: 1700000000000 },
      { type: "output", text, seq: 2, ts: 1700000000001 },
      { type: "turn_done", seq: 3, ts: 1700000000002 },
    ]);
    const writes = [];
    const errors = [];
    const releaseCreate = Promise.withResolvers();
    try {
      await context.addInitScript(({ agent, mode, phone }) => {
        localStorage.setItem("vs.skin", mode === "v2" ? "final-mock" : "off"); localStorage.setItem("vs.vibePicked", "1");
        if (mode === "classic") localStorage.setItem("vs.shell", "classic");
        if (mode === "v2") localStorage.setItem("vs.shell", "v2");
        localStorage.setItem("vs.firstRunDone", "1");
        localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.vibe": "boring", "app.theme": phone ? "dark" : "light" }));
        window.EventSource = class {
          constructor() {
            setTimeout(() => {
              this.onopen?.();
              this.onmessage?.({ data: JSON.stringify({ kind: "roster", agents: [agent] }) });
            }, 0);
          }
          close() {}
        };
      }, { agent, mode, phone });
      const page = await context.newPage();
      page.setDefaultTimeout(20_000);
      page.on("pageerror", e => errors.push(e.message));
      await page.route("**/api/**", route => route.fulfill({ json: new URL(route.request().url()).pathname === "/api/teams" ? TEAMS_REGISTRY : { ok: true } }));
      let created;
      await page.route("**/__vibesquad/**", async route => {
        const req = route.request();
        const url = new URL(req.url());
        const path = url.pathname;
        if (path.startsWith("/__vibesquad/conference/")) {
          if (req.method() !== "GET") writes.push(path);
          const create = req.method() === "POST" && path.endsWith("/rooms");
          if (create) await releaseCreate.promise;
          const response = await fetch(fixture.url + path + url.search, {
            method: req.method(), body: req.postData() ?? undefined,
            headers: { "Content-Type": "application/json", "x-vibesquad-token": getLocalToken() },
          });
          const json = await response.json();
          if (create) created = json.room;
          return route.fulfill({ status: response.status, json });
        }
        const json = path.endsWith("/council/seats") ? { ok: true, seats }
          : path.endsWith("/timeline") ? { entries, hasOlder: false }
          : path.endsWith("/runner/status") ? { enabled: true }
          : path.endsWith("/first-run/status") ? { ready: true, providers: [], git: { installed: true } }
          : path.endsWith("/log") ? [] : { ok: true };
        return route.fulfill({ json });
      });
      const visit = async () => {
        await page.goto(`${staticHost.baseUrl}/?team=vibesquad${mode === "v2" ? "" : `&agent=${agent.id}`}`, { waitUntil: "domcontentloaded" });
        if (mode === "classic") await page.getByTestId("phone-tab-riffbot").click();
        if (mode === "v2") {
          await page.getByTestId("phone-more").click();
          await page.getByTestId("phone-open-riffbot-btn").click();
        }
      };
      await visit();
      const card = page.getByTestId("conference-launch");
      await card.getByText(lineup.map(s => s.label).join(" → "), { exact: true }).waitFor();
      const preview = await card.innerText();
      for (const part of ["Architecture sync", "context.md", pitch, "unknown seats", "UnknownGuest", "unavailable seats", `${unavailable} (${unavailableSeat.reason})`]) {
        assert.ok(preview.includes(part), preview);
      }
      assert.ok(await card.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth));
      const launch = card.getByRole("button", { name: "Launch Conference ↗" });
      assert.ok((await launch.boundingBox()).height >= 44);
      assert.deepEqual(writes, []);
      const request = page.waitForRequest(r => r.method() === "POST" && r.url().endsWith("/conference/rooms"));
      if (phone) await launch.tap();
      else await launch.click();
      const body = (await request).postDataJSON();
      assert.deepEqual(body.docPaths, ["context.md"]);
      assert.equal(body.squad, "vibesquad");
      assert.equal(body.draftPitch, pitch);
      assert.ok(await card.getByRole("button", { name: "Creating…" }).isDisabled());
      releaseCreate.resolve();
      const screen = page.getByTestId("conference-room");
      const composer = screen.getByRole("textbox", { name: "Pitch", exact: true });
      await composer.waitFor();
      const roomUrl = `?team=vibesquad&view=conference&room=${created.id}`;
      assert.equal(new URL(page.url()).search, roomUrl);
      assert.equal(await composer.inputValue(), pitch);
      assert.deepEqual(await screen.getByTestId("conf-lineup-seat").evaluateAll(els => els.map(el => el.dataset.model)), lineup.map(s => s.model));
      const shelf = screen.getByRole("region", { name: "Context", exact: true });
      const ensureContextOpen = async () => {
        if (mode === "v2") {
          const toggle = screen.getByTestId("conf-context-toggle");
          if (await toggle.getAttribute("aria-expanded") === "false") await toggle.tap();
          assert.equal(await toggle.getAttribute("aria-expanded"), "true");
        } else {
          assert.equal(await shelf.getByRole("button", { name: /^Context/ }).getAttribute("aria-expanded"), "true");
        }
      };
      await ensureContextOpen();
      await shelf.getByRole("listitem", { name: "context.md" }).waitFor();
      await shelf.getByText(/Docs are sent to every model's provider/).waitFor();
      assert.equal(created.docs[0].text, inertFence);
      assert.equal(await card.count(), 0);
      assert.equal(await screen.getByTestId("conf-round").count(), 0);
      assert.deepEqual(writes, ["/__vibesquad/conference/rooms"]);
      assert.equal(fixture.calls.length, 0);

      // Navigating back and clicking "Open room ↗" preserves multiline pitch and docs without starting a round.
      await visit();
      await card.getByRole("button", { name: "Open room ↗" }).click();
      await composer.waitFor();
      assert.equal(new URL(page.url()).search, roomUrl);
      assert.equal(await composer.inputValue(), pitch);
      await ensureContextOpen();
      await shelf.getByRole("listitem", { name: "context.md" }).waitFor();
      assert.equal(await screen.getByTestId("conf-round").count(), 0);
      assert.deepEqual(writes, ["/__vibesquad/conference/rooms"]);
      assert.equal(fixture.calls.length, 0);

      // Reloading the room page also preserves multiline pitch and docs without starting a round.
      await page.reload({ waitUntil: "domcontentloaded" });
      await composer.waitFor();
      assert.equal(new URL(page.url()).search, roomUrl);
      assert.equal(await composer.inputValue(), pitch);
      await ensureContextOpen();
      await shelf.getByRole("listitem", { name: "context.md" }).waitFor();
      assert.equal(await screen.getByTestId("conf-round").count(), 0);
      assert.deepEqual(writes, ["/__vibesquad/conference/rooms"]);
      assert.equal(fixture.calls.length, 0);

      // L1: editing or clearing the restored pitch persists via PATCH (never starts a round), so revisit/reload reflects it.
      const editPatch = page.waitForResponse(r => r.request().method() === "PATCH" && r.url().endsWith(`/rooms/${created.id}`));
      await composer.fill("Edited draft pitch");
      await composer.blur();
      assert.equal((await editPatch).status(), 200);
      await page.reload({ waitUntil: "domcontentloaded" });
      await composer.waitFor();
      assert.equal(await composer.inputValue(), "Edited draft pitch");
      assert.equal(fixture.calls.length, 0);

      const clearPatch = page.waitForResponse(r => r.request().method() === "PATCH" && r.url().endsWith(`/rooms/${created.id}`));
      await composer.fill("");
      await composer.blur();
      assert.equal((await clearPatch).status(), 200);
      await page.reload({ waitUntil: "domcontentloaded" });
      await composer.waitFor();
      assert.equal(await composer.inputValue(), "");
      assert.equal(fixture.calls.length, 0);

      // Explicitly starting a round clears draftPitch on the server.
      fixture.firstSeat.resolve();
      await composer.fill("Explicit owner send");
      await screen.getByRole("button", { name: "Pitch to Conference", exact: true }).click();
      const reply = screen.getByTestId("conf-reply").first();
      await reply.getByRole("button").click();
      await reply.getByTestId("tl-guest-md").getByText(/vs:conference/).waitFor();
      assert.equal(await card.count(), 0);
      await page.reload({ waitUntil: "domcontentloaded" });
      await composer.waitFor();
      assert.equal(await composer.inputValue(), "");

      // A different offer in the same timeline must not reuse the first room, and invalid/missing docPaths show a clear error.
      entries.push(...toTimeline([
        { type: "output", text: text.replace("Architecture sync", "Another plan").replace("context.md", "../bad.md"), seq: 4, ts: 1700000000003 },
        { type: "turn_done", seq: 5, ts: 1700000000004 },
      ]));
      await visit();
      const invalid = card.filter({ hasText: "Another plan" });
      const retry = invalid.getByRole("button", { name: "Launch Conference ↗" });
      await retry.click();
      const alert = invalid.getByRole("alert");
      await alert.waitFor();
      assert.match(await alert.innerText(), /invalid doc path "\.\.\/bad\.md"/);
      assert.ok(await retry.isEnabled());
      await invalid.getByRole("button", { name: "Not yet" }).click();
      await invalid.waitFor({ state: "detached" });
      await card.getByRole("button", { name: "Dismiss", exact: true }).click();
      await card.waitFor({ state: "detached" });
      assert.deepEqual(errors, []);
    } finally {
      releaseCreate.resolve();
      fixture.firstSeat.resolve();
      await context.close();
      await fixture.close();
    }
  });
}

for (const phone of [false, true]) {
  const device = phone ? "phone 390×844" : "desktop 1280×800";
  test(`conference final-mock Context placement (${device})`, { timeout: 180_000 }, async () => {
    const fixture = await relayFixture({ docs: true });
    const context = await browser.newContext({
      viewport: phone ? { width: 390, height: 844 } : { width: 1280, height: 800 },
      isMobile: phone, hasTouch: phone,
    });
    try {
      await context.addInitScript(() => {
        localStorage.setItem("vs.skin", "final-mock");
        localStorage.setItem("vs.vibePicked", "1");
        localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.vibe": "boring", "app.theme": "dark" }));
      });
      const page = await context.newPage();
      page.setDefaultTimeout(20_000);
      const errors = [];
      page.on("pageerror", error => errors.push(String(error)));
      await page.route("**/api/**", route => route.fulfill({ json: new URL(route.request().url()).pathname === "/api/teams" ? TEAMS_REGISTRY : { ok: true } }));
      await page.route("**/__vibesquad/**", async route => {
        const { pathname, search } = new URL(route.request().url());
        if (!pathname.startsWith("/__vibesquad/conference/")) {
          return route.fulfill({ json: pathname.endsWith("/council/seats") ? { ok: true, seats } : { ok: true } });
        }
        const request = route.request();
        const response = await fetch(fixture.url + pathname + search, {
          method: request.method(), body: request.postData() ?? undefined,
          headers: { "Content-Type": "application/json", "x-vibesquad-token": getLocalToken() },
        });
        return route.fulfill({ status: response.status, json: await response.json() });
      });

      const created = await fixture.service.create({
        squad: "vibesquad",
        title: "Context placement check",
        lineup: [seats.find(seat => seat.available && seat.provider === "claude"), seats.find(seat => seat.available && seat.provider === "codex")],
      });
      await fixture.service.changeDoc(created.id, { input: { name: "Architecture brief", text: "Key constraints for the rollout. ".repeat(12) } });
      fixture.firstSeat.resolve();
      const started = await fixture.service.startRound(created.id, { message: "Compare option A and option B with these constraints." });
      await started.done;

      await page.goto(`${staticHost.baseUrl}/?demo=&team=vibesquad&view=conference&room=${created.id}`, { waitUntil: "domcontentloaded" });
      const shell = page.getByTestId("conference-mock-shell");
      await shell.waitFor();
      await shell.getByTestId("conf-round").first().waitFor();
      const toggle = shell.getByTestId("conf-context-toggle");
      const relay = shell.locator(".conf-mock-relay");
      const slate = shell.locator(".conf-mock-slate");
      assert.equal(await toggle.getAttribute("aria-expanded"), "false");

      const relayBefore = await relay.boundingBox();
      const slateBefore = await slate.boundingBox();
      const roundBefore = await shell.getByTestId("conf-round").first().boundingBox();

      await toggle.click();
      const drawer = shell.getByTestId("conf-context-drawer");
      await drawer.waitFor();
      assert.equal(await toggle.getAttribute("aria-expanded"), "true");
      const panelId = await drawer.getAttribute("id");
      assert.ok(panelId, "context panel must have an id");
      assert.equal(await toggle.getAttribute("aria-controls"), panelId);
      assert.equal(await drawer.getAttribute("role"), "dialog");
      assert.equal(await drawer.getAttribute("data-placement"), phone ? "sheet" : "popover");
      if (phone) {
        assert.equal(await drawer.evaluate(el => el.contains(document.activeElement)), true,
          "opening Context on a phone must move focus inside the sheet");
      }

      // Immediate visibility: attached doc and controls are visible without a second nested expand button.
      const shelf = drawer.getByRole("region", { name: "Context", exact: true });
      assert.equal(await shelf.locator("button.conf-slate-toggle").count(), 0, "nested Context toggle must be hidden inside the panel");
      await shelf.getByRole("listitem", { name: "Architecture brief", exact: true }).waitFor();
      await shelf.getByTestId("conf-doc-cost").waitFor();
      await shelf.getByText("Docs are sent to every model's provider", { exact: false }).waitFor();

      // Zero layout shift on Outcome, Relay Chat, and rounds when Context opens.
      const relayOpen = await relay.boundingBox();
      const slateOpen = await slate.boundingBox();
      const roundOpen = await shell.getByTestId("conf-round").first().boundingBox();
      assert.equal(Math.round(relayOpen.y), Math.round(relayBefore.y), "Relay top must not shift");
      assert.equal(Math.round(relayOpen.height), Math.round(relayBefore.height), "Relay height must not shift");
      assert.equal(Math.round(slateOpen.y), Math.round(slateBefore.y), "Outcome top must not shift");
      assert.equal(Math.round(roundOpen.y), Math.round(roundBefore.y), "Round top must not shift");

      // Viewport placement & bounds.
      const toggleBox = await toggle.boundingBox();
      const drawerBox = await drawer.boundingBox();
      const vp = page.viewportSize();
      assert.ok(drawerBox.x >= 0 && drawerBox.x + drawerBox.width <= vp.width + 0.5, "drawer must stay within viewport width");
      assert.ok(drawerBox.y >= 0 && drawerBox.y + drawerBox.height <= vp.height + 0.5, "drawer must stay within viewport height");
      if (phone) {
        await shell.getByTestId("conf-context-backdrop").waitFor();
        assert.ok(Math.abs((drawerBox.y + drawerBox.height) - vp.height) <= 1, "sheet must anchor to bottom edge");
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, "no horizontal overflow on phone");
      } else {
        assert.equal(await shell.getByTestId("conf-context-backdrop").count(), 0);
        assert.ok(drawerBox.y >= toggleBox.y + toggleBox.height - 1, "desktop panel must anchor below toggle");
        const expectedX = Math.max(12, Math.min(toggleBox.x, vp.width - drawerBox.width - 12));
        assert.ok(
          Math.abs(drawerBox.x - expectedX) <= 2,
          `desktop panel x (${drawerBox.x}) must match clamped toggle anchor (${expectedX})`,
        );
      }

      // Preview screenshot hook (when VS_TEST_CONF_CONTEXT_SHOTS is set).
      if (process.env.VS_TEST_CONF_CONTEXT_SHOTS) {
        await page.waitForTimeout(150);
        await page.screenshot({ path: join(process.env.VS_TEST_CONF_CONTEXT_SHOTS, phone ? "context-sheet-390x844.png" : "context-popover-1280x800.png") });
      }

      // Add, rename, toggle enabled, pin every round, and remove inside the panel/sheet.
      await shelf.getByLabel("Document name").fill("Notes");
      await shelf.getByLabel("Document text").fill("Extra context paragraph. ".repeat(10));
      await shelf.getByRole("button", { name: "Add doc" }).click();
      const notesRow = shelf.getByRole("listitem", { name: "Notes", exact: true });
      await notesRow.waitFor();
      await notesRow.getByRole("button", { name: "Rename" }).click();
      await notesRow.getByLabel("New document name").fill("Notes v2");
      await notesRow.getByRole("button", { name: "Save name" }).click();
      const renamedRow = shelf.getByRole("listitem", { name: "Notes v2", exact: true });
      await renamedRow.waitFor();
      const pinBtn = renamedRow.getByRole("button", { name: "Send every round" });
      await pinBtn.click();
      await renamedRow.getByText("Every round · ", { exact: false }).waitFor();
      assert.equal(await pinBtn.getAttribute("aria-pressed"), "true");
      const enabledBtn = renamedRow.getByRole("button", { name: "Enabled" });
      await enabledBtn.click();
      await renamedRow.getByText("Off · ", { exact: false }).waitFor();
      assert.equal(await enabledBtn.getAttribute("aria-pressed"), "false");
      await enabledBtn.click();
      await renamedRow.getByText("Every round · ", { exact: false }).waitFor();
      assert.equal(await enabledBtn.getAttribute("aria-pressed"), "true");

      // Internal vertical scroll when list grows tall.
      for (let i = 0; i < 6; i += 1) {
        await fixture.service.changeDoc(created.id, { input: { name: `Extra ${i + 1}`, text: `Doc ${i + 1} body `.repeat(20) } });
      }
      await page.reload({ waitUntil: "domcontentloaded" });
      await toggle.click();
      await drawer.waitFor();
      const bodyScroll = await drawer.locator(".conf-mock-context-body").evaluate(el => ({
        scrollHeight: el.scrollHeight,
        clientHeight: el.clientHeight,
        overflowY: getComputedStyle(el).overflowY,
      }));
      assert.equal(bodyScroll.overflowY, "auto");
      assert.ok(bodyScroll.scrollHeight > bodyScroll.clientHeight, "long doc list must scroll inside the panel body");

      // Remove one doc.
      const extraRow = drawer.getByRole("listitem", { name: "Extra 6", exact: true });
      await extraRow.getByRole("button", { name: "Remove" }).click();
      await extraRow.waitFor({ state: "hidden" });

      // Close via Close button -> focus restored to toggle.
      await drawer.getByTestId("conf-context-close").click();
      assert.equal(await drawer.count(), 0);
      assert.equal(await toggle.getAttribute("aria-expanded"), "false");
      assert.equal(await toggle.evaluate(el => el === document.activeElement), true, "Close button must restore focus to toggle");

      // Close via Escape -> focus restored to toggle.
      await toggle.click();
      await drawer.waitFor();
      await page.keyboard.press("Escape");
      assert.equal(await drawer.count(), 0);
      assert.equal(await toggle.evaluate(el => el === document.activeElement), true, "Escape must restore focus to toggle");

      // Close via backdrop (phone) or click-outside (desktop) -> focus restored to toggle.
      await toggle.click();
      await drawer.waitFor();
      if (phone) {
        // M1: phone sheet is aria-modal="true" and must trap Tab / Shift+Tab inside the drawer.
        const closeBtn = drawer.getByTestId("conf-context-close");
        await closeBtn.focus();
        let sawWrapToFirst = false;
        const seen = new Set();
        for (let step = 0; step < 80; step += 1) {
          await page.keyboard.press("Tab");
          const state = await drawer.evaluate(el => {
            const active = document.activeElement;
            return {
              inside: active instanceof Node && el.contains(active),
              tag: active?.tagName ?? "",
              text: (active?.getAttribute("aria-label") || active?.textContent || "").trim().slice(0, 40),
              isClose: active?.getAttribute("data-testid") === "conf-context-close",
            };
          });
          assert.equal(state.inside, true, `Tab step ${step + 1} escaped phone Context sheet to <${state.tag}> "${state.text}"`);
          if (state.isClose && seen.size > 1) {
            sawWrapToFirst = true;
            break;
          }
          seen.add(`${state.tag}:${state.text}`);
        }
        assert.equal(sawWrapToFirst, true, "repeated Tab in phone Context sheet must wrap back to first control");
        await closeBtn.focus();
        await page.keyboard.press("Shift+Tab");
        const shiftWrapped = await drawer.evaluate(el => {
          const active = document.activeElement;
          return {
            inside: active instanceof Node && el.contains(active),
            isClose: active?.getAttribute("data-testid") === "conf-context-close",
          };
        });
        assert.equal(shiftWrapped.inside, true, "Shift+Tab from first control must stay inside phone Context sheet");
        assert.equal(shiftWrapped.isClose, false, "Shift+Tab from first control must wrap to last control inside sheet");
        await shell.getByTestId("conf-context-backdrop").click({ position: { x: 12, y: 12 } });
      } else {
        await page.mouse.click(vp.width - 20, vp.height - 80);
        await drawer.waitFor({ state: "detached" });
      }
      assert.equal(await drawer.count(), 0);
      // Focus restoration is deferred past the drawer detaching: wait for it, then assert.
      const toggleHandle = await toggle.elementHandle();
      await page.waitForFunction(el => el === document.activeElement, toggleHandle, { timeout: 5000 }).catch(() => {});
      assert.equal(await toggle.evaluate(el => el === document.activeElement), true, "outside/backdrop click must restore focus to toggle");

      if (!phone) {
        await page.setViewportSize({ width: 1920, height: 1080 });
        await toggle.click();
        await drawer.waitFor();
        const roomMenu = shell.getByTestId("conf-room-menu-btn");
        await roomMenu.focus();
        assert.equal(await roomMenu.evaluate(el => el === document.activeElement), true);
        await page.setViewportSize({ width: 390, height: 844 });
        await drawer.and(page.locator('[data-placement="sheet"]')).waitFor();
        assert.equal(await drawer.evaluate(el => el.contains(document.activeElement)), true,
          "resizing an open desktop popover into a phone sheet must move focus inside");
        await page.keyboard.press("Enter");
        assert.equal(await roomMenu.evaluate(el => el.closest("details").open), false,
          "Enter must leave the background Room menu closed");
        await page.setViewportSize({ width: 320, height: 700 });
        assert.equal(await drawer.evaluate(el => el.contains(document.activeElement)), true,
          "focus must stay in the sheet at 320px");
        await page.keyboard.press("Escape");
        await drawer.waitFor({ state: "hidden" });
        assert.equal(await toggle.evaluate(el => el === document.activeElement), true,
          "Escape after resizing must restore focus to the Context toggle");
        await page.setViewportSize({ width: 1280, height: 800 });

        // M2: Escape closes ONLY the highest-priority overlay (Context before Make Inbox to-dos preview).
        const toInboxBtn = shell.getByTestId("conf-to-inbox-btn");
        await toInboxBtn.waitFor();
        assert.equal(await toInboxBtn.isEnabled(), true, "Make Inbox to-dos button must be enabled with a completed round");
        await toInboxBtn.click();
        const preview = shell.getByTestId("conf-to-inbox-preview");
        await preview.waitFor();
        await toggle.click();
        await drawer.waitFor();
        await page.keyboard.press("Escape");
        assert.equal(await drawer.count(), 0, "first Escape must close Context");
        assert.equal(await preview.count(), 1, "first Escape must leave Make Inbox to-dos preview open");
        assert.equal(await toggle.evaluate(el => el === document.activeElement), true, "first Escape must restore focus to Context toggle");
        await page.keyboard.press("Escape");
        assert.equal(await preview.count(), 0, "second Escape must close Make Inbox to-dos preview");
        assert.equal(await toInboxBtn.evaluate(el => el === document.activeElement), true, "second Escape must restore focus to Make Inbox to-dos button");

        // L1: on a very short viewport (1280×150), popover maxHeight clamps to viewport bounds (no 160px floor overflow).
        await page.setViewportSize({ width: 1280, height: 150 });
        await toggle.click();
        await drawer.waitFor();
        const shortBox = await drawer.boundingBox();
        assert.ok(shortBox.y >= 11.5, `short viewport drawer y (${shortBox.y}) must be >= 12px margin`);
        assert.ok(
          shortBox.y + shortBox.height <= 150.5,
          `short viewport drawer bottom (${shortBox.y + shortBox.height}) must fit inside 150px viewport`,
        );
        await page.keyboard.press("Escape");
        await page.setViewportSize({ width: 1280, height: 800 });

        // Moving keyboard focus outside a desktop popover is allowed until it becomes modal.
        await page.setViewportSize({ width: 1920, height: 1080 });
        await toggle.click();
        await drawer.and(page.locator("[data-placement=popover]")).waitFor();
        await toggle.focus();
        assert.equal(await drawer.evaluate(el => el.contains(document.activeElement)), false);
        await page.setViewportSize({ width: 680, height: 800 });
        await drawer.and(page.locator("[aria-modal=true]")).waitFor();
        assert.equal(await drawer.evaluate(el => el.contains(document.activeElement)), true, "newly modal sheet must take focus from outside");

        const close = drawer.getByTestId("conf-context-close");
        await close.focus();
        await page.setViewportSize({ width: 681, height: 800 });
        await drawer.and(page.locator("[data-placement=popover]")).waitFor();
        await page.setViewportSize({ width: 680, height: 800 });
        await drawer.and(page.locator("[aria-modal=true]")).waitFor();
        assert.equal(await close.evaluate(el => el === document.activeElement), true, "focus already inside must stay on its control");
        await close.click();
        await page.setViewportSize(vp);
      }

      // At the short-height breakpoint, scroll from a body control back to Close.
      await toggle.click();
      await drawer.waitFor();
      await page.setViewportSize({ width: phone ? 320 : 1280, height: 125 });
      const documentName = shelf.getByLabel("Document name");
      await documentName.scrollIntoViewIfNeeded();
      assert.equal(await drawer.evaluate(el => getComputedStyle(el).overflowY), "auto", "short viewport must scroll the whole panel");
      assert.ok(await drawer.evaluate(el => el.scrollTop > 0), "reaching the form must scroll the drawer");
      await documentName.click();
      await drawer.getByTestId("conf-context-close").click();
      await drawer.waitFor({ state: "detached" });
      assert.equal(await toggle.evaluate(el => el === document.activeElement), true, "Close must stay reachable and restore focus");
      await page.setViewportSize(vp);

      // Zero layout shift after close.
      const relayAfter = await relay.boundingBox();
      assert.equal(Math.round(relayAfter.y), Math.round(relayBefore.y), "Relay top must match after closing");
      assert.equal(Math.round(relayAfter.height), Math.round(relayBefore.height), "Relay height must match after closing");

      assert.deepEqual(errors, []);
    } finally {
      fixture.firstSeat.resolve();
      await context.close();
      await fixture.close();
    }
  });
}
