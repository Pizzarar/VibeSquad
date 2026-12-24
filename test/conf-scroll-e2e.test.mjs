import "./setup/hermetic.mjs";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { TEAMS_REGISTRY, browserSkipReason, ensureDist, findBrowser, resolvePlaywright, serveDist } from "../scripts/ui-overlap/env.mjs";

const lineup = [
  { provider: "codex", family: "openai", model: "gpt-6", label: "GPT-6" },
  { provider: "claude", family: "claude", model: "claude-sonnet", label: "Claude Sonnet" },
  { provider: "antigravity-cli", family: "gemini", model: "gemini-flash", label: "Gemini Flash", toolsAllowed: ["search_web"] },
];
const initialSlate = "Ship a small pilot behind a flag. Measure adoption before expanding the rollout.";
const screenshots = process.env.CONF_SCROLL_SCREENSHOTS;
let host, browser;

before(async () => {
  const pw = resolvePlaywright({ npx: false });
  const exe = findBrowser();
  const why = browserSkipReason({ pw, exe });
  assert.ok(!why, why);
  await ensureDist();
  host = await serveDist();
  browser = await pw.chromium.launch({ executablePath: exe, headless: true, args: ["--no-sandbox"] });
});
after(async () => {
  await browser?.close();
  await host?.close();
});

function fixture() {
  const owners = [
    "Decide what the pilot should measure",
    "Review the permission model with the support team",
    "Set the thresholds for expanding the rollout",
    "Confirm the rollback steps and who owns them",
    "What should we include in the pilot launch checklist?",
  ];
  return {
    id: "scroll-qa", title: "Pilot planning", archived: false, finalizer: 2,
    slate: initialSlate, slateFlagged: false, lineup,
    rounds: owners.map((owner, round) => ({
      roundId: String(round + 1), owner, status: "done",
      replies: lineup.map((seat, seatIndex) => ({
        seat, seatIndex, status: "ok",
        text: [
          "Start with a small pilot cohort so the team can review feedback and adjust the rollout before adding more accounts. Track sign-in completion before expanding.",
          "Set a daily review while the pilot is active.",
          "Assign someone to inspect unexpected errors.",
          "Share access instructions with the cohort.",
          "Publish a short note about the test window.",
          "Write down when to pause enrollment.",
          "Verify the rollback steps.",
          "Summarize what the team learns.",
          "Review the findings before opening enrollment.",
          "Close the pilot once the decision is recorded.",
        ].join("\n\n"),
        usage: { inputTokens: 40, outputTokens: 120, costUsd: 0.01 },
      })),
    })),
  };
}

for (const { phone, theme } of [
  { phone: false, theme: "light" },
  { phone: false, theme: "dark" },
  { phone: true, theme: "dark" },
]) {
  const device = phone ? "phone" : "desktop";
  const viewport = phone ? { width: 390, height: 844 } : { width: 1280, height: 800 };
  test(`conference scroll S1–S4 (${device}, ${theme})`, { timeout: 40_000 }, async () => {
    const room = fixture();
    const latest = room.rounds.at(-1);
    const replies = latest.replies;
    const context = await browser.newContext({ viewport, isMobile: phone, hasTouch: phone });
    try {
      await context.addInitScript(theme => {
        localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1");
        localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.vibe": "boring", "app.theme": theme }));
      }, theme);
      const page = await context.newPage();
      page.setDefaultTimeout(8000);
      await page.route("**/api/**", route => route.fulfill({
        json: new URL(route.request().url()).pathname === "/api/teams" ? TEAMS_REGISTRY : { ok: true },
      }));
      await page.route("**/__vibesquad/**", route => {
        const request = route.request();
        const { pathname } = new URL(request.url());
        if (pathname.endsWith("/council/seats")) return route.fulfill({ json: { ok: true, seats: lineup.map(seat => ({ ...seat, available: true })) } });
        if (pathname.endsWith("/conference/rooms")) return route.fulfill({ json: { ok: true, rooms: [room] } });
        if (pathname.endsWith("/conference/rooms/scroll-qa")) {
          if (request.method() === "PATCH") {
            const patch = request.postDataJSON();
            if (patch.slate.length > 200_000) {
              return route.fulfill({ status: 400, json: { error: "Slate exceeds the server limit" } });
            }
            Object.assign(room, patch);
          }
          return route.fulfill({ json: { ok: true, room } });
        }
        return route.fulfill({ json: { ok: true } });
      });
      const openRoom = () => page.goto(`${host.baseUrl}/?demo=&team=vibesquad&view=conference&room=scroll-qa`, { waitUntil: "domcontentloaded" });
      await openRoom();
      const screen = page.getByTestId("conference-room");
      const rounds = screen.getByTestId("conf-round");
      const chat = screen.getByRole("region", { name: "Relay chat" });
      const slate = screen.getByRole("button", { name: /^Room Slate/ });
      const slateBox = screen.getByRole("textbox", { name: "Room Slate" });
      const current = rounds.last();
      const currentReplies = current.getByTestId("conf-reply");
      await currentReplies.nth(2).waitFor();
      assert.equal(await rounds.count(), 5);
      assert.deepEqual(await rounds.getByRole("button", { name: /^Round/ }).evaluateAll(buttons =>
        buttons.map(button => button.getAttribute("aria-expanded"))), ["false", "false", "false", "false", "true"]);
      assert.ok(await rounds.first().getByRole("button", { name: /Round 1 · Owner: Decide/ }).isVisible());
      for (const past of await rounds.all().then(all => all.slice(0, 4))) {
        const previews = past.locator(".conf-reply-preview");
        assert.equal(await previews.count(), 3);
        assert.equal(await previews.getByTestId("tl-guest-face").count(), 3);
        assert.match(await previews.first().innerText(), /GPT-6\s+Start with a small pilot cohort/);
        assert.doesNotMatch(await previews.first().innerText(), /Track sign-in/);
        assert.equal(await previews.first().locator("span.conf-preview").evaluate(el => getComputedStyle(el).whiteSpace), "nowrap");
      }
      const height = (await chat.boundingBox()).height;
      assert.ok(height <= viewport.height * 2, `chat height ${height} exceeds two ${viewport.height}px viewports`);
      assert.equal(await screen.evaluate(el => el.scrollTop), 0);
      const slateBounds = await slate.boundingBox();
      assert.ok(slateBounds.y >= 0 && slateBounds.y + slateBounds.height <= viewport.height);
      assert.equal(await slate.getAttribute("aria-expanded"), String(!phone));
      assert.equal(await slateBox.isVisible(), !phone);
      assert.ok(await screen.evaluate(el => el.scrollWidth <= el.clientWidth));
      const capture = async (name, anchor) => {
        await anchor.evaluate(el => {
          const screen = el.closest(".conference");
          const slate = screen.querySelector(".conf-slate");
          screen.scrollTop += el.getBoundingClientRect().top - slate.offsetHeight - 8;
        });
        await page.screenshot({ path: join(screenshots, name) });
      };
      if (screenshots && phone) await capture("accordion-phone-dark.png", chat);
      if (screenshots && !phone && theme === "light") {
        await slate.click();
        await capture("accordion-desktop-light.png", chat);
        await slate.click();
      }
      await screen.evaluate(el => { el.scrollTop = 0; });

      const firstRound = rounds.first();
      const pastHeader = firstRound.getByRole("button", { name: /^Round 1/ });
      await pastHeader.click();
      assert.equal(await pastHeader.getAttribute("aria-expanded"), "true");
      const pastSeats = firstRound.getByTestId("conf-reply").getByRole("button");
      assert.equal(await pastSeats.count(), 3);
      assert.deepEqual(await pastSeats.evaluateAll(buttons => buttons.map(button => button.getAttribute("aria-expanded"))),
        ["false", "false", "false"]);
      await pastSeats.first().click();
      assert.equal(await pastSeats.first().getAttribute("aria-expanded"), "true");
      await pastSeats.nth(1).click();
      assert.equal(await pastSeats.first().getAttribute("aria-expanded"), "false");
      assert.equal(await pastSeats.nth(1).getAttribute("aria-expanded"), "true");
      await pastHeader.click();
      assert.equal(await pastHeader.getAttribute("aria-expanded"), "false");

      const buttons = currentReplies.getByRole("button");
      assert.deepEqual(await buttons.evaluateAll(headers => headers.map(header => {
        const preview = header.querySelector(".conf-seat-excerpt");
        return [header.getAttribute("aria-expanded"), getComputedStyle(preview).whiteSpace, getComputedStyle(preview).textOverflow, preview.textContent];
      })), Array.from({ length: 3 }, () => ["false", "nowrap", "ellipsis", replies[0].text.split(". ", 1)[0] + "."]));
      assert.equal(await currentReplies.getByTestId("tl-guest-md").count(), 0);
      assert.equal(await buttons.getByText("web-search on", { exact: true }).count(), 1);
      const first = buttons.first();
      const second = buttons.nth(1);
      const answer = currentReplies.first().locator(".conf-answer");
      await first.focus();
      await page.keyboard.press("Enter");
      assert.equal(await first.getAttribute("aria-expanded"), "true");
      assert.match(await answer.innerText(), /Close the pilot once the decision is recorded\./);
      assert.equal((await answer.innerText()).replace(/\s+/g, " "), replies[0].text.replace(/\s+/g, " "));
      assert.ok(await answer.evaluate(el => el.scrollHeight <= el.clientHeight + 1 && getComputedStyle(el).maxHeight === "none"));
      if (screenshots && !phone && theme === "light") await capture("accordion-desktop-open.png", current);
      await second.click();
      assert.equal(await first.getAttribute("aria-expanded"), "false");
      assert.equal(await second.getAttribute("aria-expanded"), "true");
      assert.equal(await screen.locator(".conf-reply-head[aria-expanded=true]").count(), 1);
      assert.equal(await answer.isVisible(), false);
      assert.match(await currentReplies.nth(1).locator(".conf-answer").innerText(), /Close the pilot once the decision is recorded\./);
      await second.click();
      assert.equal(await second.getAttribute("aria-expanded"), "false");
      assert.equal(await currentReplies.getByTestId("tl-guest-md").count(), 0);

      await screen.evaluate(el => { el.scrollTop = el.scrollHeight; });
      assert.ok(Math.abs((await screen.locator(".conf-slate").boundingBox()).y) <= 1, "Slate sticks at the top");
      if (phone) await slate.click();
      assert.equal(await slateBox.getAttribute("maxlength"), null);
      const oversizedSlate = "a".repeat(200_001);
      await slateBox.fill(oversizedSlate);
      const saveSlate = screen.getByRole("button", { name: "Save slate" });
      await saveSlate.click();
      const slateAlert = screen.locator(".conf-slate").getByRole("alert").filter({ hasText: "Slate exceeds the server limit" });
      await slateAlert.waitFor();
      assert.equal(await slateBox.inputValue(), oversizedSlate);
      assert.equal(room.slate, initialSlate);
      await slateBox.fill("Save the updated pilot summary.");
      await slate.click();
      assert.equal(await slate.getAttribute("aria-expanded"), "false");
      await slate.click();
      assert.equal(await slateBox.inputValue(), "Save the updated pilot summary.");
      const saved = page.waitForResponse(res => res.request().method() === "PATCH");
      await saveSlate.click();
      assert.equal((await saved).status(), 200);
      await slateAlert.waitFor({ state: "hidden" });
      assert.equal(room.slate, "Save the updated pilot summary.");
      assert.equal(await slateBox.inputValue(), room.slate);

      latest.status = "running";
      latest.replies = [];
      await openRoom();
      const thinking = current.getByRole("status");
      await thinking.waitFor();
      const waitBelowSlate = async card => {
        await page.waitForFunction(el => {
          const bounds = el.getBoundingClientRect();
          const pinned = document.querySelector(".conf-slate").getBoundingClientRect();
          return bounds.top >= pinned.bottom - 1 && bounds.bottom <= innerHeight;
        }, await card.elementHandle());
      };
      await waitBelowSlate(thinking);
      latest.replies = replies.slice(0, 1);
      await waitBelowSlate(currentReplies.first());
      await waitBelowSlate(thinking);

      await page.mouse.move(viewport.width / 2, viewport.height / 2);
      if (phone) {
        const cdp = await context.newCDPSession(page);
        const x = viewport.width / 2, y = 380;
        await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
        await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: y + 180 }] });
        await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      } else {
        await page.mouse.wheel(0, -260);
      }
      const jump = screen.getByRole("button", { name: /Jump to latest/ });
      await jump.waitFor();
      const pausedAt = await screen.evaluate(el => new Promise(resolve => {
        let stableFrames = 0;
        let previous = el.scrollTop;
        const check = () => {
          const current = el.scrollTop;
          stableFrames = current === previous ? stableFrames + 1 : 0;
          previous = current;
          if (stableFrames >= 8) resolve(current);
          else requestAnimationFrame(check);
        };
        requestAnimationFrame(check);
      }));
      latest.replies = [...replies.slice(0, 2)];
      await currentReplies.nth(1).waitFor();
      assert.equal(await screen.evaluate(el => el.scrollTop), pausedAt, "new answer preserves the owner's scroll position");
      assert.ok(await jump.isVisible());
      await jump.click();
      await waitBelowSlate(thinking);
      assert.ok(await screen.evaluate(el => el.scrollTop) > pausedAt);
      assert.equal(await jump.count(), 0);

      latest.replies = [...replies.slice(0, 2), { ...replies[2], text: "The pilot is ready." }];
      latest.status = "done";
      const short = currentReplies.nth(2);
      await short.waitFor();
      await waitBelowSlate(short);
      assert.equal(await short.getByRole("button").getAttribute("aria-expanded"), "false");
      assert.ok(await screen.evaluate(el => el.scrollWidth <= el.clientWidth));
    } finally {
      await context.close();
    }
  });
}
