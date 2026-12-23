import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const read = p => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const dir = "public/ui/shell-v2/";
const mascots = JSON.parse(read(`${dir}mascots.json`));
const chrome = JSON.parse(read(`${dir}chrome.json`));
const css = read("src/shellV2Weird.css");
const logic = read("src/shellV2WeirdAssets.ts");

const leafFiles = o => o && typeof o === "object" ? Object.entries(o).flatMap(([k, v]) => (k === "file" || k === "file2x") && typeof v === "string" ? [v] : leafFiles(v)) : [];

test("every asset named by mascots.json and chrome.json exists", () => {
  const files = [...leafFiles(mascots), ...leafFiles(chrome)];
  assert.ok(files.length >= 60, `${files.length} files`);
  for (const f of files) assert.ok(existsSync(new URL(`../${dir}${f}`, import.meta.url)), f);
});

test("mascot roles, states and forehead offsets in shellV2WeirdAssets.ts match mascots.json", () => {
  for (const r of mascots.roles) {
    assert.match(logic, new RegExp(`"${r.id}"`), r.id);
    const [x, y] = r.forehead;
    assert.match(logic, new RegExp(`"?${r.id}"?: \\[${x}, ${y}\\]`), `${r.id} forehead`);
  }
  for (const o of mascots.overlays) assert.match(logic, new RegExp(`"${o.id}"`), o.id);
});

test("CSS references only shipped files and uses the static pole tile, not the 32px strip", () => {
  for (const [, f] of css.matchAll(/url\("\/ui\/shell-v2\/([^"]+)"\)/g)) assert.ok(existsSync(new URL(`../${dir}${f}`, import.meta.url)), f);
  assert.doesNotMatch(css, /pole-anim|pole-needs-you-anim/);
  assert.match(css, /steps\(4\)/);
  assert.match(css, /to \{ background-position: 4px 3px; \}/);
  assert.match(css, /\[data-weird-slot\] \{[^}]*pointer-events: none/);
  assert.match(css, /shell-v2-plain-toggle\[aria-pressed="true"\]/);
  assert.match(css, /shell-v2-slot-mascot-more-text[^}]*width: 24px; height: 24px/);
  assert.match(css, /--w-pole:image-set\(url\("\/ui\/shell-v2\/chrome-pole-dark\.png"\)/);
});

test("reduced motion makes every slot static, plain hides every slot background", () => {
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)[^}]*\{[^}]*\[data-weird-slot\] \{ animation: none !important/s);
  assert.match(css, /html\[data-plain="1"\] \[data-weird-slot\] \{ background-image: none !important/);
});

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
const initScript = 'localStorage.setItem("vs.skin", "off"); localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2");';
const routes = [
  ["**/api/teams", route => route.fulfill({ json: TEAMS_REGISTRY })],
  ["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, localAccess: "owner" } })],
];

async function open(openPage, baseUrl, colorScheme = "dark") {
  const { page } = await openPage({
    url: `${baseUrl}/?demo=1&riff=1&team=vibesquad&focus=1`,
    contextOptions: { viewport: { width: 1920, height: 1080 }, colorScheme },
    initScript, routeHandlers: routes,
  });
  await page.getByTestId("shell-v2-frame").waitFor();
  return page;
}

const boxes = page => page.evaluate(() => [...document.querySelectorAll(".shell-v2-frame button, .shell-v2-frame a, .boring-app button, .boring-app a, .boring-app summary")]
  .filter(el => el.getBoundingClientRect().width > 0 && !el.matches('[data-testid="shell-v2-plain-toggle"]'))
  .map(el => { const r = el.getBoundingClientRect(); return [el.getAttribute("data-testid") || el.textContent.trim().slice(0, 24) || el.getAttribute("aria-label"), r.x, r.y, r.width, r.height]; }));

test("plain toggle moves no control (weird ON vs plain)", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const page = await open(openPage, baseUrl);
    await page.getByText("Navigate", { exact: true }).click();
    const toggle = page.getByTestId("shell-v2-plain-toggle");
    await toggle.waitFor();
    await toggle.scrollIntoViewIfNeeded(); // last in the scrollable menu: scroll first so the click itself moves nothing
    assert.equal(await toggle.getAttribute("aria-pressed"), "false");
    const before = await boxes(page);
    assert.ok(before.length >= 10, `${before.length} controls`);
    await toggle.click();
    assert.equal(await page.evaluate(() => document.documentElement.dataset.plain), "1");
    assert.equal(await page.evaluate(() => localStorage.getItem("vs.plain")), "1");
    assert.equal(await toggle.getAttribute("aria-pressed"), "true");
    const after = await boxes(page);
    assert.deepEqual(after.filter((b, i) => JSON.stringify(b) !== JSON.stringify(before[i])), [], JSON.stringify(before.filter((b, i) => JSON.stringify(b) !== JSON.stringify(after[i]))));
    await toggle.click();
    assert.equal(await page.evaluate(() => document.documentElement.dataset.plain ?? null), null);
  });
});

test("header Plain button (non-cockpit) moves no header control", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const { page } = await openPage({
      url: `${baseUrl}/?demo=1&riff=1&team=vibesquad`,
      contextOptions: { viewport: { width: 1920, height: 1080 } }, initScript, routeHandlers: routes,
    });
    await page.getByTestId("shell-v2-frame").waitFor();
    const toggle = page.getByTestId("shell-v2-plain-toggle");
    if (!await toggle.isVisible()) return; // cockpit-only layout: covered by the Navigate test
    const before = await boxes(page);
    await toggle.click();
    assert.equal(await toggle.getAttribute("aria-pressed"), "true");
    const after = await boxes(page);
    assert.deepEqual(after.filter((b, i) => JSON.stringify(b) !== JSON.stringify(before[i])), []);
    await toggle.click();
  });
});

for (const theme of ["dark", "light"]) {
  test(`read layer keeps contrast with the weird layer ON (${theme})`, { skip }, async t => {
    await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
      const page = await open(openPage, baseUrl, theme);
      assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), theme);
      await page.getByTestId("shell-v2-frame").waitFor();
      const bad = await page.evaluate(() => {
        const parse = c => { let m = c.match(/[\d.]+/g)?.map(Number) ?? [0, 0, 0, 0]; if (c.startsWith("color(")) m = m.map((v, i) => i < 3 ? v * 255 : v); return { rgb: m.slice(0, 3), a: m[3] ?? 1 }; };
        const lum = ([r, g, b]) => { const f = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
        const bg = el => { for (let e = el; e; e = e.parentElement) { const p = parse(getComputedStyle(e).backgroundColor); if (p.a > 0.9) return p.rgb; } return [255, 255, 255]; };
        const out = [];
        for (const el of document.querySelectorAll(".shell-v2-frame :is(strong, button, span, a), [data-testid='boring-needs-you-empty']")) {
          if (el.closest("[data-weird-slot]") || !el.textContent.trim() || !el.getBoundingClientRect().width) continue;
          if (getComputedStyle(el).opacity !== "1" || el.disabled) continue;
          const own = [...el.childNodes].some(n => n.nodeType === 3 && n.textContent.trim());
          if (!own) continue;
          const [a, b] = [lum(parse(getComputedStyle(el).color).rgb), lum(bg(el))].sort((x, y) => y - x);
          const ratio = (a + 0.05) / (b + 0.05);
          if (ratio < 4.5) out.push(`${el.textContent.trim().slice(0, 20)} ${ratio.toFixed(2)}`);
        }
        return out;
      });
      assert.deepEqual(bad, [], `low contrast: ${bad.join("; ")}`);
      const slots = await page.evaluate(() => [...document.querySelectorAll("[data-weird-slot]")].map(el => [el.getAttribute("aria-hidden"), getComputedStyle(el).pointerEvents]));
      for (const [hidden, pe] of slots) { assert.equal(hidden, "true"); assert.equal(pe, "none"); }
    });
  });
}

test("reduced motion: weird slots do not animate", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe }, async ({ openPage, baseUrl }) => {
    const page = await open(openPage, baseUrl);
    await page.emulateMedia({ reducedMotion: "reduce" });
    const name = await page.evaluate(() => {
      const el = document.createElement("span");
      el.setAttribute("data-weird-slot", "chrome"); el.setAttribute("data-active", "");
      document.querySelector(".shell-v2-frame").append(el);
      const n = getComputedStyle(el).animationName; el.remove(); return n;
    });
    assert.equal(name, "none");
    assert.equal(await page.evaluate(() => document.documentElement.dataset.vibe), "boring");
  });
});

test("pole keyframe shifts one diagonal period (4px) so steps(4) is 1px/frame", () => {
  assert.doesNotMatch(css, /background-position: 16px/);
});

const lum = hex => { const c = [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16) / 255).map(v => v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4); return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]; };
const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05); };

test("pressed plain toggle keeps >=4.5:1 on hover in dark and light, bg+colour restated", () => {
  for (const light of [false, true]) {
    const sel = light ? 'html[data-vibe="boring"][data-theme="light"] :is(.shell-v2-frame, .shell-v2-cockpit-menu) .shell-v2-plain-toggle[aria-pressed="true"]:hover:not(:disabled)'
      : 'html[data-vibe="boring"] :is(.shell-v2-frame, .shell-v2-cockpit-menu) .shell-v2-plain-toggle[aria-pressed="true"]:hover:not(:disabled)';
    const i = css.indexOf(sel);
    assert.ok(i >= 0, `hover rule missing (${light ? "light" : "dark"})`);
    const body = css.slice(i, css.indexOf("}", i));
    const bg = /background: (#[0-9a-f]{6})/i.exec(body)?.[1], fg = /color: (#[0-9a-f]{6})/i.exec(body)?.[1];
    assert.ok(bg && fg, "bg and colour set");
    assert.ok(ratio(bg, fg) >= 4.5, `${ratio(bg, fg).toFixed(2)}:1`);
  }
});

test("mascotRoleFor anchors substrings on word boundaries", () => {
  const src = /export function mascotRoleFor[\s\S]*?\n\}/.exec(logic)[0]
    .replace(/export function mascotRoleFor\(label: [^)]*\): MascotRole \| null/, "function f(label)");
  const f = new Function(`${src}; return f;`)();
  for (const [l, r] of [["Build", null], ["suite", null], ["start", null], ["chart", null], ["Lead", "art-spatial"], ["Art", "art-spatial"], ["UI", "ui-designer"], ["Review", "reviewer"], ["Implementer", "implementer"], ["Overlord", "coordinator"], ["bug-chaser", null], ["Bugs", "reviewer"]]) assert.equal(f(l), r, l);
});
