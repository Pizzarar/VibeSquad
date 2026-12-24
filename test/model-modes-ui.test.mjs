import assert from "node:assert/strict";
import { test } from "node:test";
import { browserSkipReason, findBrowser, installRoutes, resolvePlaywright, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

test("remote Phone Cockpit reaches registry modes in two taps, with serialized optimistic updates", { skip }, async (t) => {
  const providerId = "fixture-pool";
  const modelId = "fixture-model";
  const initialModel = {
    id: modelId, label: "Fixture model", configuredMode: "active", effectiveMode: "manual-only",
    registryStatus: "trial", registryCeiling: "manual-only", tiers: ["mid"],
    bestRoles: [{ role: "review", stakes: "mid", thinking: null }], guestCapable: true,
  };
  const server = {
    ok: true, modes: {}, modelModes: {}, disabled: [],
    providers: [{
      id: providerId, label: "Fixture pool", kind: "pool", runner: "fixture-runner",
      family: "fixture-family", mode: "active", effectiveMode: "active", models: [
        initialModel,
        { ...initialModel, id: "retired-fixture", label: "Retired fixture", registryStatus: "off",
          registryCeiling: "off", effectiveMode: "off", guestCapable: false },
      ],
    }, ...Array.from({ length: 5 }, (_, i) => ({
      id: `other-provider-${i}`, label: `Other provider ${i}`, kind: "provider",
      mode: "active", effectiveMode: "active", models: [],
    }))],
  };
  const gates = Array.from({ length: 4 }, () => Promise.withResolvers());
  const received = Array.from({ length: gates.length }, () => Promise.withResolvers());
  let posts = 0;
  let cliRequests = 0;
  const barrier = "At least one auto-routable model must remain active";

  await withBrowserSession({ signal: t.signal, workTimeoutMs: 85000, chromium: pw.chromium, exe }, async ({ openPage }) => {
    try {
      const { page } = await openPage({
        contextOptions: {
          viewport: { width: 320, height: 740 }, isMobile: true, hasTouch: true,
          userAgent: "Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/145.0.0.0 Mobile Safari/537.36",
        },
        defaultTimeout: 8000,
        initScript: `localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibeMigratedNormal", "1");
          localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.vibe": "boring" }));`,
        routes: async (context) => {
          await installRoutes(context);
          await context.route("**/__desktop/status", (route) => route.fulfill({ json: { serverMode: "remote" } }));
          await context.route("**/__vibesquad/providers/settings", (route) => {
            cliRequests++;
            return route.fulfill({ json: { runner: { providers: {} } } });
          });
          await context.route("**/__vibesquad/providers/modes", async (route) => {
            if (route.request().method() === "GET") return route.fulfill({ json: server });
            const i = posts++;
            const update = route.request().postDataJSON();
            received[i].resolve(update);
            await gates[i].promise;
            if (i === 2) return route.fulfill({ status: 400, json: { error: barrier } });
            if (i === 3) return route.abort("failed");
            if (update.target === "provider") {
              server.providers[0].mode = server.providers[0].effectiveMode = update.mode;
              initialModel.effectiveMode = update.mode === "off" ? "off" : "manual-only";
            }
            return route.fulfill({ json: server });
          });
        },
      });

      await page.getByTestId("phone-settings-btn").click();
      await page.getByTestId("settings-nav-runner").click();
      const section = page.getByTestId("model-modes-section");
      await section.getByRole("heading", { name: "Fixture pool" }).waitFor();
      assert.match(await section.innerText(), /Route pool · fixture-runner · fixture-family/);
      assert.equal(cliRequests, 0);
      assert.equal(await page.getByTestId("runner-settings-section").count(), 0);
      assert.equal(await page.getByTestId("settings-nav-runner").isVisible(), true);
      assert.equal(await section.getByText("Conference").count(), 1);
      assert.equal(await section.getByText("Conference").isVisible(), false);
      await section.getByText("2 models", { exact: true }).click();

      const pool = section.getByRole("group", { name: "Fixture pool routing mode" });
      const model = section.getByRole("group", { name: "Fixture model routing mode" });
      const retired = section.getByRole("group", { name: "Retired fixture routing mode" });
      const button = (group, name) => group.getByRole("button", { name });
      const pressed = (group, name) => group.getByRole("button", { name, pressed: true });
      const card = section.locator("article").filter({ has: page.getByRole("heading", { name: "Fixture pool" }) });
      assert.equal(await card.getAttribute("aria-busy"), "false");
      assert.equal(await section.getByText("Conference").isVisible(), true);
      assert.match(await section.innerText(), /mid · review/);
      assert.match(await section.innerText(), /Model list: trial/);
      assert.match(await section.innerText(), /Using: Manual \(from model list\)/);
      assert.match(await section.innerText(), /Model list: off/);
      assert.equal(await button(model, "Active").isDisabled(), true);
      assert.equal(await button(model, "Manual").isEnabled(), true);
      assert.equal(await button(retired, "Active").isDisabled(), true);
      assert.equal(await button(retired, "Manual").isDisabled(), true);

      assert.equal(await button(model, "Active").getAttribute("aria-pressed"), "false");
      assert.equal(await pressed(model, "Manual").isVisible(), true);
      assert.equal(await button(retired, "Active").getAttribute("aria-pressed"), "false");
      assert.equal(await button(retired, "Manual").getAttribute("aria-pressed"), "false");
      assert.equal(await pressed(retired, "Off").isVisible(), true);

      for (const width of [320, 375, 640]) {
        await page.setViewportSize({ width, height: 740 });
        const geometry = await section.evaluate((element) => {
          const pane = element.closest(".settings-pane");
          const controls = [...element.querySelectorAll(".model-mode-pill button, summary")];
          return {
            fits: [element, pane, document.documentElement].every((el) => el.scrollWidth <= el.clientWidth),
            minTarget: Math.min(...controls.map((el) => el.getBoundingClientRect().height)),
            columns: getComputedStyle(element.querySelector(".model-mode-row")).gridTemplateColumns.split(" ").length,
          };
        });
        assert.deepEqual(geometry, { fits: true, minTarget: 44, columns: 1 }, `${width}px`);
      }

      await page.setViewportSize({ width: 320, height: 740 });
      await button(pool, "Manual").click();
      assert.deepEqual(await received[0].promise, { target: "provider", id: providerId, mode: "manual-only" });
      await pressed(pool, "Manual").waitFor();
      assert.equal(await card.getAttribute("aria-busy"), "true");
      assert.equal(await card.getByText("Saving…").isVisible(), true);
      await button(pool, "Off").click();
      await pressed(pool, "Off").waitFor();
      assert.equal(posts, 1);
      gates[0].resolve();
      assert.deepEqual(await received[1].promise, { target: "provider", id: providerId, mode: "off" });
      assert.equal(await pressed(pool, "Off").isVisible(), true);

      await button(model, "Off").click();
      await pressed(model, "Off").waitFor();
      assert.equal(posts, 2);
      gates[1].resolve();
      assert.deepEqual(await received[2].promise, { target: "model", id: modelId, mode: "off" });
      assert.equal(await pressed(model, "Off").isVisible(), true);
      await section.evaluate((element) => { element.closest(".settings-pane").scrollTop = 250; });
      gates[2].resolve();
      const alert = section.getByRole("alert");
      await alert.waitFor();
      assert.match(await alert.textContent(), /Could not save that change/);
      assert.equal(await alert.locator("code").textContent(), barrier);
      await pressed(model, "Manual").waitFor();
      assert.equal(await card.getAttribute("aria-busy"), "false");
      assert.equal(await card.getByText("Saving…").count(), 0);
      assert.equal(await model.getAttribute("data-constrained"), "true");
      for (const width of [320, 375]) {
        await page.setViewportSize({ width, height: 740 });
        const sticky = await alert.evaluate((element) => {
          const pane = element.closest(".settings-pane");
          const style = getComputedStyle(element);
          const banner = element.getBoundingClientRect();
          const bounds = pane.getBoundingClientRect();
          return style.position === "sticky" && style.borderTopWidth === "1px"
            && pane.scrollTop >= 200 && banner.top >= bounds.top && banner.top <= bounds.top + 15
            && banner.bottom <= bounds.bottom;
        });
        assert.equal(sticky, true, `Refusal is boxed and visible at ${width}px while scrolled`);
      }
      assert.equal(await pressed(pool, "Off").isVisible(), true);
      assert.match(await section.innerText(), /Using: Off \(from provider\)/);

      await button(pool, "Active").click();
      await received[3].promise;
      await pressed(pool, "Active").waitFor();
      gates[3].resolve();
      await alert.waitFor();
      assert.match(await alert.textContent(), /fetch/i);
      await pressed(pool, "Off").waitFor();
    } finally {
      for (const gate of gates) gate.resolve();
    }
  });
});
