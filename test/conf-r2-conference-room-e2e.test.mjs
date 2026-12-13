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
  test(`conference room relay, lineup and navigation (${device})`, { timeout: 60_000 }, async () => {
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
            return route.fulfill({ status: 503, json: { error: "Test pitch rejected" } });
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
      const draft = `  ${firstPitch}  `;
      await pitch(draft);
      try {
        assert.equal(await compose.inputValue(), "");
      } finally {
        rejectedPitch.resolve();
      }
      await screen.getByText("Test pitch rejected", { exact: true }).waitFor();
      assert.equal(await compose.inputValue(), draft);
      await pitch(firstPitch);
      await screen.getByText("thinking…").waitFor();
      assert.equal(await compose.inputValue(), "");
      assert.ok(await screen.getByRole("button", { name: "Remove seat 1" }).isDisabled());
      assert.ok(await screen.getByRole("button", { name: "Stop", exact: true }).isVisible());
      fixture.firstSeat.resolve();
      const replies = rounds.first().getByTestId("conf-reply");
      await replies.nth(2).waitFor();
      assert.deepEqual(await models(replies), expected);
      const guest = replies.first().getByTestId("tl-guest-md");
      assert.match(await guest.innerText(), /vs:spin-off/);
      assert.match(await guest.innerText(), /\[outside\]\(https:\/\/example\.test\)/);
      assert.equal(await guest.locator("button, a, .tl-spinoff-block").count(), 0);
      await screen.locator("summary").click();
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
      await screen.getByText("thinking…").waitFor();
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
