import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
// Match the header's DOM and load the real styles in app import order.
const header = `
  <div class="sb-root">
    <header class="sb-head">
      <button class="sb-btn sb-back" aria-label="Back">←<span class="sb-back-text"> Back</span></button>
      <div class="sb-title">
        <span class="sb-eye" aria-hidden="true">◉</span>
        <h2><span class="sb-word">Storybook </span><span class="sb-sep">· </span><span class="sb-proj">A project with a long name</span></h2>
      </div>
      <div class="project-tabs" role="group" aria-label="Workspace">
        <button class="boring-switch-pill" aria-pressed="false">Code</button>
        <button class="boring-switch-pill" aria-pressed="false">Darkroom</button>
        <button class="boring-switch-pill" aria-pressed="false">Blueprint</button>
        <button class="boring-switch-pill on" aria-pressed="true">Storybook</button>
      </div>
      <div class="sb-head-right">
        <button class="sb-btn sb-guide-btn" aria-label="How to use Storybook">?</button>
        <button class="sb-btn sb-refresh" aria-label="Refresh"><span class="sb-refresh-icon">↻</span><span class="sb-refresh-text">Refresh</span></button>
      </div>
    </header>
  </div>`;
const sheets = ["storybook.css", "styles.css", "boring.css"].map((name) =>
  readFileSync(new URL(`../src/${name}`, import.meta.url), "utf8"));

function luminance(color) {
  const channels = /^rgb\((\d+), (\d+), (\d+)\)$/.exec(color);
  assert.ok(channels, `expected an opaque RGB color, got ${color}`);
  const [r, g, b] = channels.slice(1).map((channel) => {
    const srgb = Number(channel) / 255;
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function assertContrast(foreground, background, minimum, label) {
  const a = luminance(foreground);
  const b = luminance(background);
  const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  assert.ok(ratio >= minimum, `${label}: ${ratio.toFixed(2)}:1, expected at least ${minimum}:1`);
}

async function setTheme(page, vibe, theme) {
  await page.evaluate(({ vibe, theme }) => Object.assign(document.documentElement.dataset, { vibe, theme }), { vibe, theme });
}

async function pillStyle(pill, expectedTokens) {
  return pill.evaluate((button, expectedTokens) => {
    const swatch = document.createElement("span");
    button.append(swatch);
    const expected = Object.fromEntries(Object.entries(expectedTokens).map(([property, token]) => {
      swatch.style.color = `var(${token})`;
      return [property, getComputedStyle(swatch).color];
    }));
    swatch.remove();
    const style = getComputedStyle(button);
    return {
      backgroundColor: style.backgroundColor,
      color: style.color,
      borderTopColor: style.borderTopColor,
      borderTopStyle: style.borderTopStyle,
      borderTopWidth: parseFloat(style.borderTopWidth),
      boxShadow: style.boxShadow,
      expected,
    };
  }, expectedTokens);
}

async function checkPill(pill, tokens, label) {
  const { expected, ...actual } = await pillStyle(pill, tokens);
  for (const [property, color] of Object.entries(expected)) {
    assert.equal(actual[property], color, `${label} ${property}`);
  }
  return actual;
}

test("Storybook header contrast across modes, themes, and the 320px layout", { skip, timeout: 120_000 }, async (t) => {
  await withBrowserSession({ signal: t.signal, chromium: pw.chromium, exe, ensure: null, serve: null }, async ({ openPage }) => {
    const { page } = await openPage({ contextOptions: { viewport: { width: 1920, height: 1080 }, reducedMotion: "reduce" } });
    await page.setContent(`<!doctype html>${header}`);
    for (const content of sheets) await page.addStyleTag({ content });
    // Read the settled colors immediately after switching mode, theme, or hover state.
    await page.addStyleTag({ content: ".sb-head .project-tabs .boring-switch-pill { transition: none !important; }" });
    const group = page.getByRole("group", { name: "Workspace" });
    const selected = group.getByRole("button", { pressed: true });
    const code = group.getByRole("button", { name: "Code", exact: true });

    async function checkNormal(theme) {
      const label = `Normal ${theme}`;
      const inactive = await checkPill(code, { backgroundColor: "--sb-panel2", color: "--sb-text" }, label);
      const active = await checkPill(selected, {
        backgroundColor: "--sb-accent", color: "--sb-on-accent", borderTopColor: "--sb-accent",
      }, label);
      assert.equal(active.boxShadow, "none", `${label} uses the pill border as its ring`);
      assert.equal(active.borderTopStyle, "solid", `${label} ring style`);
      assert.ok(active.borderTopWidth >= 1, `${label} ring width`);
      const { expected: { headerSurface } } = await pillStyle(selected, { headerSurface: "--sb-panel" });
      assertContrast(active.borderTopColor, headerSurface, 3, `${label} ring against the header surface`);
      assertContrast(active.borderTopColor, inactive.backgroundColor, 3, `${label} ring against the inactive pill surface`);
      assertContrast(active.color, active.backgroundColor, 4.5, `${label} selected text`);
      assertContrast(inactive.color, inactive.backgroundColor, 4.5, `${label} inactive text`);
    }

    await t.test("selected Normal pill has a contrasting ring in light and dark", async () => {
      for (const theme of ["light", "dark"]) {
        await setTheme(page, "boring", theme);
        await checkNormal(theme);
      }
    });

    await t.test("Normal and Psycho keep their own inactive, selected, and hover colors", async () => {
      for (const theme of ["light", "dark"]) {
        const label = `Psycho ${theme}`;
        await setTheme(page, "fun", theme);
        await checkPill(code, {
          backgroundColor: "--sb-panel2", color: "--sb-text2", borderTopColor: "--sb-line",
        }, label);
        await checkPill(selected, {
          backgroundColor: "--sb-panel2",
          color: theme === "light" ? "--sb-text" : "--sb-accent-text",
          borderTopColor: "--sb-accent",
        }, label);
        await code.hover();
        await checkPill(code, { borderTopColor: "--sb-accent" }, label);
        await page.mouse.move(0, 0);
        await setTheme(page, "boring", theme);
        await checkNormal(theme);
        await code.hover();
        await checkPill(code, { borderTopColor: "--sb-accent", color: "--sb-text" }, `Normal ${theme}`);
        await page.mouse.move(0, 0);
      }
    });

    await t.test("Normal light keeps all four pills visible and readable at 320px", async () => {
      await page.setViewportSize({ width: 320, height: 640 });
      await setTheme(page, "boring", "light");
      await checkNormal("light");
      const pills = await group.getByRole("button").all();
      assert.equal(pills.length, 4);
      for (const pill of pills) {
        const label = await pill.textContent();
        const box = await pill.boundingBox();
        assert.ok(box && await pill.evaluate((button) => button.checkVisibility({
          checkOpacity: true, checkVisibilityCSS: true,
        })), `${label} is visible`);
        assert.ok(box.height >= 44, `${label} retains its touch height`);
        assert.ok(box.x >= 0 && box.x + box.width <= 320, `${label} fits the viewport`);
        await pill.click({ trial: true });
      }
      assert.equal(await page.locator(".sb-root").evaluate((root) => root.scrollWidth), 320);
    });
  });
});
