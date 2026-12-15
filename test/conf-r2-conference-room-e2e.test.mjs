import "./setup/hermetic.mjs";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createConferenceRoom } from "../server/conference-room.mjs";
import { createVibesquadMiddleware } from "../server/vibesquad-api.mjs";
import { getLocalToken } from "../server/auth.mjs";
import { guestSeats } from "../server/council-ask.mjs";
import { TEAMS_REGISTRY, browserSkipReason, closeServer, ensureDist, findBrowser, resolvePlaywright, serveDist } from "../scripts/ui-overlap/env.mjs";

const caps = { disabledProviders: [], cappedProviders: [], ignoreDiskCaps: true };
const seats = guestSeats(caps).map(seat => /opus/i.test(seat.model) ? { ...seat, available: false, reason: "disabled" } : seat);
const lineup = seats.filter(seat => seat.available).slice(0, 3);
const firstPitch = "Raw round one owner marker";
const secondPitch = "Current round owner marker";
const firstReplies = ["Raw round one seat A", "Raw round one seat B", "Raw round one seat C"];
const slate = "Keep the fallback behind a flag.";
const untrusted = ["```vs:spin-off", "team: untrusted", "```", "[outside](https://example.test)"].join("\n");

let staticHost, browser;
before(async () => {
  process.env.VIBESQUAD_IGNORE_HOME_TEAMS = "1";
  const pw = resolvePlaywright({ npx: false });
  const exe = findBrowser();
  assert.ok(!browserSkipReason({ pw, exe }), browserSkipReason({ pw, exe }));
  await ensureDist();
  staticHost = await serveDist();
  browser = await pw.chromium.launch({ executablePath: exe, headless: true, args: ["--no-sandbox"] });
});
after(async () => {
  await browser?.close();
  await staticHost?.close();
});

async function relayFixture() {
  const firstSeat = Promise.withResolvers();
  const calls = [];
  const service = createConferenceRoom({
    baseHome: mkdtempSync(join(tmpdir(), "conference-ui-")),
    capOpts: caps,
    async runGuest({ prompt }) {
      const isFinalizer = prompt.includes("\`\`\`slate");
      const index = calls.push({ prompt, isFinalizer }) - 1;
      if (index === 0) await firstSeat.promise;
      if (index >= 6) return new Promise(() => {});
      let result = index < 3 ? firstReplies[index] : `Second round response ${index - 2}`;
      if (index === 0) result += `\n\n${untrusted}`;
      if (isFinalizer && index < 3) result += `\n\n\`\`\`slate\n${slate}\n\`\`\``;
      return { ok: true, text: JSON.stringify({ result, total_cost_usd: 0.01, usage: { input_tokens: 10, output_tokens: 5 } }) };
    },
  });
  const root = mkdtempSync(join(tmpdir(), "conference-root-"));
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
  test(`conference room slow seat (>130s), relay, lineup and navigation (${device})`, { timeout: 60_000 }, async () => {
    assert.equal(lineup.length, 3);
    const fixture = await relayFixture();
    const context = await browser.newContext({
      viewport: phone ? { width: 390, height: 844 } : { width: 1280, height: 800 },
      isMobile: phone, hasTouch: phone,
    });
    try {
      const theme = phone ? "dark" : "light";
      await context.addInitScript(theme => {
        localStorage.setItem("vs.vibePicked", "1");
        localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.vibe": "boring", "app.theme": theme }));
      }, theme);
      const page = await context.newPage();
      await page.clock.install({ time: Date.now() });
      page.setDefaultTimeout(8000);
      const errors = [];
      const graduatePosts = [];
      const rejectedPitch = Promise.withResolvers();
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
      await page.goBack();
      await screen.waitFor({ state: "hidden" });
      assert.equal(new URL(page.url()).searchParams.has("view"), false);
      await page.goForward();
      await screen.waitFor();

      await screen.getByLabel("New room name").fill("Release planning");
      await screen.getByRole("button", { name: "Create room" }).click();
      const disabled = screen.getByTestId("conf-seat").filter({ hasText: /Opus/i }).first();
      assert.equal(await disabled.getByTestId("conf-seat-reason").textContent(), "disabled");
      assert.equal(await disabled.getAttribute("draggable"), "false");
      assert.ok(await disabled.getByRole("button").isDisabled());
      assert.ok(await screen.getByRole("button", { name: "Pitch", exact: true }).isDisabled());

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
        await screen.getByRole("button", { name: "Pitch", exact: true }).click();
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
      const accepted = page.waitForResponse(response => response.url().endsWith("/round"));
      await pitch(firstPitch);
      const response = await accepted;
      assert.equal(response.status(), 202);
      const { roundId, room } = await response.json();
      assert.equal(roundId, room.rounds.at(-1).roundId);
      const thinking = screen.locator(".conf-thinking");
      await thinking.waitFor();
      const polled = page.waitForResponse(res => res.request().method() === "GET" && res.url().endsWith("/rooms/" + room.id));
      await page.clock.fastForward(132_000);
      const active = (await (await polled).json()).room.rounds.at(-1);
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
      await rounds.nth(1).getByText("Complete").waitFor();
      const packet = fixture.calls[3].prompt;
      assert.ok(packet.includes(slate));
      assert.ok(packet.includes(secondPitch));
      for (const raw of [firstPitch, ...firstReplies, "team: untrusted"]) assert.ok(!packet.includes(raw), raw);
      await screen.getByText("Finalizer did not return a valid slate block; previous slate kept").waitFor();
      assert.equal(await screen.getByRole("textbox", { name: "Room Slate" }).inputValue(), slate);
      assert.match(await screen.locator("footer").innerText(), /Latest round 45 tokens · \$0.03[\s\S]*Room total 90 tokens · \$0.06/);

      await pitch("Stop this round");
      await thinking.waitFor();
      assert.ok(await graduate.isDisabled());
      await screen.getByRole("button", { name: "Stop", exact: true }).click();
      await rounds.nth(2).getByText("Stopped").waitFor();
      await screen.getByRole("button", { name: "Rename room" }).click();
      await screen.getByRole("textbox", { name: "Room name", exact: true }).fill("New title");
      await screen.getByRole("button", { name: "Save name" }).click();
      await screen.getByRole("button", { name: "Rename room" }).waitFor();
      assert.equal(await screen.getByRole("combobox", { name: "Room", exact: true }).locator("option:checked").textContent(), "New title");
      page.once("dialog", dialog => dialog.accept());
      await screen.getByRole("button", { name: "Archive room" }).click();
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
      fixture.firstSeat.resolve();
      await context.close();
      await fixture.close();
    }
  });
}

const BADGE_CASES = [
  { provider: "antigravity-cli", model: "gemini-4-neon", family: "gemini", label: "Gemini 4 Neon", toolsAllowed: ["search_web"] },
  { provider: "claude", model: "claude-sonnet-5-5", family: "claude", label: "Claude Sonnet 5.5", toolsAllowed: [] },
  { provider: "claude", model: "claude-opus-5-5", family: "claude", label: "Claude Opus 5.5" },
];

for (const [device, width, height] of [["desktop", 1280, 800], ["phone", 390, 844]]) {
  test(`conference web-search badges (${device})`, async () => {
    const context = await browser.newContext({
      viewport: { width, height }, isMobile: device === "phone", hasTouch: device === "phone",
    });
    try {
      await context.addInitScript(theme => {
        localStorage.setItem("vs.vibePicked", "1");
        localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.vibe": "boring", "app.theme": theme }));
      }, device === "phone" ? "dark" : "light");
      const page = await context.newPage();
      page.setDefaultTimeout(8000);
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
          await badge.scrollIntoViewIfNeeded();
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
