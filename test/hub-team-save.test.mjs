import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
const shotsDir = process.env.VS_TEST_HUB399_SHOTS && process.env.VS_TEST_HUB399_SHOTS !== "1" ? process.env.VS_TEST_HUB399_SHOTS : join(homedir(), ".cache", "vs-test-tmp", "hub404", "shots");
const NOW = Date.now();
const FULL_FP = "ab".repeat(32);
const APK_SHA = "cd".repeat(32);

const skinInit = (theme, extra = "") =>
  `localStorage.setItem("vs.vibePicked", "1"); localStorage.setItem("vs.shell", "v2"); localStorage.setItem("vs.skin", "final-mock"); localStorage.removeItem("vs.plain"); localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme":"${theme}"})); ${extra}`;

/** Composite translucent backgrounds accurately and report the lowest text contrast ratio. */
const effectiveMinContrast = locator => locator.evaluateAll(els => {
  const rgba = css => {
    const c = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
    c.fillStyle = css;
    c.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = c.getImageData(0, 0, 1, 1).data;
    return [r, g, b, a / 255];
  };
  const blend = (top, bot) => {
    const a = top[3] + bot[3] * (1 - top[3]);
    if (a === 0) return [0, 0, 0, 0];
    return [
      (top[0] * top[3] + bot[0] * bot[3] * (1 - top[3])) / a,
      (top[1] * top[3] + bot[1] * bot[3] * (1 - top[3])) / a,
      (top[2] * top[3] + bot[2] * bot[3] * (1 - top[3])) / a,
      a,
    ];
  };
  const lum = c => {
    const [r, g, b] = c.map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const ratios = [];
  for (const root of els) {
    for (const el of [root, ...root.querySelectorAll("*")]) {
      if (![...el.childNodes].some(n => n.nodeType === 3 && n.data.trim())) continue;
      if (el.closest("[hidden]")) continue;
      const cs = getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden") continue;
      const layers = [];
      for (let at = el; at; at = at.parentElement) {
        const c = rgba(getComputedStyle(at).backgroundColor);
        if (c[3] > 0) layers.push(c);
        if (c[3] === 1) break;
      }
      let bg = [255, 255, 255, 1];
      for (const c of layers.reverse()) bg = blend(c, bg);
      const fgRaw = rgba(cs.color);
      let effOpacity = parseFloat(cs.opacity || "1");
      for (let at = el.parentElement; at; at = at.parentElement) effOpacity *= parseFloat(getComputedStyle(at).opacity || "1");
      const fg = blend([fgRaw[0], fgRaw[1], fgRaw[2], fgRaw[3] * effOpacity], bg);
      const l1 = lum(fg.slice(0, 3)), l2 = lum(bg.slice(0, 3));
      ratios.push((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05));
    }
  }
  return ratios.length ? Math.min(...ratios) : 0;
});

const shot = async (target, name) => {
  if (!process.env.VS_TEST_HUB399_SHOTS) return;
  mkdirSync(shotsDir, { recursive: true });
  await target.screenshot({ path: join(shotsDir, `${name}.png`) });
};

const baseTeams = () => ({
  ok: true,
  revision: "rev-1",
  folders: [],
  teams: [
    {
      id: "alpha",
      name: "AlphaApp",
      color: "#9b72e8",
      paths: ["alpha"],
      lanes: [{ id: "core", name: "Core engine" }],
    },
    {
      id: "beta",
      name: "BetaTool",
      color: "#4fd6cf",
      paths: ["beta"],
      lanes: [{ id: "sync", name: "Sync worker" }],
    },
  ],
});

const sampleDevices = () => [
  { id: "dev-cur", name: "This Laptop", createdAt: new Date(NOW - 86400_000).toISOString(), lastSeenAt: new Date(NOW - 5_000).toISOString(), current: true, role: "owner", allowedTeams: null },
  { id: "dev-tester", name: "Tester Phone", createdAt: new Date(NOW - 86400_000).toISOString(), lastSeenAt: new Date(NOW - 60_000).toISOString(), current: false, role: "bug-tester", allowedTeams: ["alpha"] },
  { id: "dev-play", name: "Godot Dock", createdAt: new Date(NOW - 86400_000).toISOString(), lastSeenAt: new Date(NOW - 120_000).toISOString(), current: false, role: "owner-playtest", allowedTeams: null },
];

const samplePairStart = () => ({
  code: "482913",
  pairUrl: "https://home-pc.example:4180/pair?code=482913",
  pairIpUrl: "https://100.64.0.10:4180/pair?code=482913",
  lanIp: "192.168.1.5",
  lanPairUrl: "https://192.168.1.5:4180/pair?code=482913",
  lanQrSvg: "<svg xmlns='http://www.w3.org/2000/svg' width='120' height='120'><rect width='120' height='120' fill='#fff'/></svg>",
  lanAndroidApkUrl: "https://192.168.1.5:4180/VibeSquad.apk",
  androidApkHttpUrl: "https://100.64.0.10:4180/VibeSquad.apk",
  androidApkAvailable: true,
  androidApkSha256: { full: APK_SHA, short: APK_SHA.slice(0, 16) },
  caHttpUrl: "http://100.64.0.10:4180/ca.crt",
  caFingerprint: { full: FULL_FP, short: "abab:abab" },
  meshnetHost: "home-pc.example",
  meshnetIp: "100.64.0.10",
  expiresAt: NOW + 300_000,
  qrSvg: "<svg xmlns='http://www.w3.org/2000/svg' width='120' height='120'><rect width='120' height='120' fill='#fff'/></svg>",
  qrSvgIp: "<svg xmlns='http://www.w3.org/2000/svg' width='120' height='120'><rect width='120' height='120' fill='#fff'/></svg>",
});

const sampleRoles = () => ({
  schemaVersion: 2,
  source: "v2",
  providers: ["claude"],
  installedProviders: ["claude"],
  capped: [],
  ladderDefaults: { claude: { top: { model: "claude-opus", effort: "high" }, mid: { model: "claude-sonnet", effort: "medium" }, cheap: { model: "claude-haiku", effort: "low" } } },
  ladder: { claude: { top: { model: "claude-opus", effort: "high" }, mid: { model: "claude-sonnet", effort: "medium" }, cheap: { model: "claude-haiku", effort: "low" } } },
  roles: {
    lead: { name: "Lead", tier: "top", providers: ["claude"], prompt: "Plan and delegate.", modes: { claude: { modeId: "accept-edits", effort: "high" } } },
    brainstorm: { name: "Brainstorm", tier: "top", providers: ["claude"], prompt: "Brainstorm only.", modes: { claude: { modeId: "plan", effort: "high" } } },
  },
});

function baseRoutes(overrides = {}) {
  return [
    ["**/api/teams", overrides.teams ?? (route => route.fulfill({ json: baseTeams() }))],
    ["**/__vibesquad/teams", overrides.legacyTeams ?? (route => route.fulfill({ json: { ok: true } }))],
    ["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, role: "owner", localAccess: "owner" } })],
    ["**/__vibesquad/log", route => route.fulfill({ json: [] })],
    ["**/__vibesquad/decisions", route => route.fulfill({ json: { ok: true, items: [], agentsOk: true } })],
    ["**/__vibesquad/proposals/stages", route => route.fulfill({ json: { ok: true, stages: {} } })],
    ["**/__vibesquad/proposals/find?*", route => route.fulfill({ json: { ok: true, items: [] } })],
    ["**/__vibesquad/leave?*", route => route.fulfill({ json: { ok: true, projects: [] } })],
    ["**/__vibesquad/scheduler/**", route => route.fulfill({ json: { ok: true, projects: {}, work: [], promises: [], events: [], pending: {} } })],
    ["**/__vibesquad/return*", route => route.fulfill({ json: { since: new Date(NOW - 3600_000).toISOString(), generatedAt: new Date(NOW).toISOString(), studioBudget: null, projects: [] } })],
    ["**/__vibesquad/providers/usage*", route => route.fulfill({ json: { providers: [], files: 0, totals: { turns: 0, costUsd: 0 }, byModel: [], byLane: [] } })],
    ["**/__vibesquad/providers/settings*", route => route.fulfill({ json: { ok: true, path: "settings.json", runner: { providers: {} } } })],
    ["**/__vibesquad/providers/offered-models*", route => route.fulfill({ json: { ok: true, providers: {} } })],
    ["**/__vibesquad/providers/modes*", route => route.fulfill({ json: { providers: [] } })],
    ["**/__vibesquad/providers", route => route.fulfill({ json: { providers: [{ provider: "claude", available: true, version: "1.0.0" }] } })],
    ["**/__vibesquad/runner/status*", route => route.fulfill({ json: { enabled: true } })],
    ["**/__vibesquad/roles*", route => route.fulfill({ json: sampleRoles() })],
    ["**/__vibesquad/profiles*", route => route.fulfill({ json: {
      ok: true,
      schemaVersion: 2,
      providers: ["claude"],
      installedProviders: ["claude"],
      profiles: [{ name: "Lead - Claude", role: "lead", provider: "claude", model: "claude-sonnet", modeId: "accept-edits", thinkingOptionId: "high", notes: "" }],
    } })],
    ["**/__vibesquad/devices/revoke", overrides.revoke ?? (route => route.fulfill({ json: { ok: true, devices: sampleDevices().slice(1) } }))],
    ["**/__vibesquad/devices", overrides.devices ?? (route => route.fulfill({ json: { ok: true, devices: sampleDevices(), caFingerprint: { full: FULL_FP, short: "abab:abab" }, meshnetHost: "home-pc.example", meshnetIp: "100.64.0.10", lanIp: "192.168.1.5", port: 4180, caHttpUrl: "http://100.64.0.10:4180/ca.crt", androidApkAvailable: true, androidApkHttpUrl: "https://100.64.0.10:4180/VibeSquad.apk", androidApkSha256: { full: APK_SHA, short: APK_SHA.slice(0, 16) } } }))],
    ["**/__vibesquad/pair/start", overrides.pairStart ?? (route => route.fulfill({ json: samplePairStart() }))],
    ["**/__vibesquad/conference*", route => route.fulfill({ json: { ok: true, rooms: [] } })],
  ];
}

async function openSettings(page, section = "projects") {
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("vs:open-overlay", { detail: "palette" })));
  await page.getByTestId("command-palette").locator("input").fill("settings:");
  await page.getByTestId("command-palette").getByText("Settings:").first().click();
  await page.locator(".settings-home").waitFor();
  await page.getByTestId(`settings-nav-${section}`).click();
  await page.getByTestId(`settings-section-${section}`).waitFor();
}

test("Must-fix 1 & Minor: stale Saved ignored, Remove Undo, scroll resets, Done/Escape confirm unsaved Team edits", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    let currentTeams = baseTeams();
    const putBodies = [];
    const { page } = await openPage({
      routeHandlers: baseRoutes({
        teams: async route => {
          if (route.request().method() === "PUT") {
            const body = JSON.parse(route.request().postData() || "{}");
            putBodies.push(body);
            currentTeams = { ...currentTeams, revision: "rev-2", teams: body.teams };
            return route.fulfill({ json: currentTeams });
          }
          return route.fulfill({ json: currentTeams });
        },
      }),
      url: baseUrl + "/",
      contextOptions: { viewport: { width: 1440, height: 900 } },
      initScript: skinInit("dark", `localStorage.setItem("vs.draft:settings:msg", "Saved");`),
      defaultTimeout: 10_000,
    });

    await openSettings(page, "projects");

    // Stale "Saved" from localStorage must not show.
    assert.equal(await page.getByTestId("team-save-msg").innerText(), "");

    // Scroll Projects down, switch to Specialists -> opens at top + plain words + Buddy label.
    await page.getByTestId("settings-pane").evaluate(el => { el.scrollTop = 900; });
    await page.getByTestId("settings-nav-profiles").click();
    await page.getByTestId("settings-section-profiles").waitFor();
    assert.equal(await page.getByTestId("settings-pane").evaluate(el => el.scrollTop), 0, "Specialists opens at top");
    const profText = await page.getByTestId("settings-section-profiles").innerText();
    assert.match(profText, /Who does what, and which model does it\./);
    assert.match(profText, /ROLES \(what each agent does\)/);
    assert.match(profText, /MODEL LEVELS/);
    assert.match(profText, /Save levels/);
    assert.match(profText, /Buddy/);
    assert.doesNotMatch(profText, /ROLES \(prompt|TIER LADDER|Save ladder/);

    // Switch back to Projects, open AlphaApp, remove it -> Undo restores it.
    await page.getByTestId("settings-nav-projects").click();
    await page.getByTestId("project-toggle-0").click();
    const firstCard = page.locator('[data-setting-id="teams"]');
    await firstCard.getByRole("button", { name: "Remove project" }).click();
    await page.getByTestId("team-removed-undo").waitFor();
    assert.match(await page.getByTestId("team-removed-undo").innerText(), /AlphaApp/);
    await page.getByTestId("team-removed-undo-btn").click();
    assert.equal(await page.getByTestId("team-removed-undo").count(), 0);
    await page.getByTestId("project-toggle-0").click();
    assert.equal(await page.locator('[data-setting-id="teams"] input[aria-label="Project name"]').inputValue(), "AlphaApp");

    // Edit project name -> "Unsaved changes".
    const nameInput = page.locator('[data-setting-id="teams"] input[aria-label="Project name"]');
    await nameInput.fill("AlphaRenamed");
    assert.match(await page.getByTestId("team-save-msg").innerText(), /Unsaved changes/);

    // Switch to App and click Done -> still asks!
    await page.getByTestId("settings-nav-app").click();
    await page.locator(".settings-home").getByRole("button", { name: "Done" }).click();
    await page.getByTestId("settings-unsaved-confirm").waitFor();
    assert.match(await page.getByTestId("settings-unsaved-confirm").innerText(), /unsaved project changes/i);

    // Cancel / Escape keeps editing.
    await page.keyboard.press("Escape");
    assert.equal(await page.getByTestId("settings-unsaved-confirm").count(), 0);
    assert.equal(await page.locator(".settings-home").count(), 1);

    // Back to Projects, press Escape -> asks again.
    await page.getByTestId("settings-nav-projects").click();
    await page.keyboard.press("Escape");
    await page.getByTestId("settings-unsaved-confirm").waitFor();
    await shot(page.locator(".settings-home"), "dark-team-unsaved-confirm");

    // Save and close succeeds and sends PUT /api/teams.
    await page.getByTestId("settings-unsaved-confirm-yes").click();
    await page.locator(".settings-home").waitFor({ state: "detached" });
    assert.equal(putBodies.length, 1);
    assert.equal(putBodies[0].teams[0].name, "AlphaRenamed");

    // Re-open, edit, Done -> Discard changes closes without saving.
    await openSettings(page, "projects");
    await page.getByTestId("project-toggle-0").click();
    await page.locator('[data-setting-id="teams"] input[aria-label="Project name"]').fill("ShouldDiscard");
    await page.locator(".settings-home").getByRole("button", { name: "Done" }).click();
    await page.getByTestId("settings-unsaved-confirm").waitFor();
    await page.getByTestId("settings-unsaved-discard").click();
    await page.locator(".settings-home").waitFor({ state: "detached" });
    assert.equal(putBodies.length, 1, "Discard did not PUT");

    await openSettings(page, "projects");
    await page.getByTestId("project-toggle-0").click();
    assert.equal(await page.locator('[data-setting-id="teams"] input[aria-label="Project name"]').inputValue(), "AlphaRenamed");
  });
});

test("Must-fix 2: failed Team save (409 & 500) never falls back to legacy route, keeps edits, shows readable error inside visible pane & footer in both themes at 1440px and 700px", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const assertInPane = async (page, locator, label) => {
      const box = await locator.boundingBox();
      const pane = await page.getByTestId("settings-pane").boundingBox();
      assert.ok(box && pane, `${label}: bounding boxes exist`);
      assert.ok(
        box.y >= pane.y - 1 && box.y + box.height <= pane.y + pane.height + 1,
        `${label}: expected y=${box.y.toFixed(1)}..${(box.y + box.height).toFixed(1)} inside pane ${pane.y.toFixed(1)}..${(pane.y + pane.height).toFixed(1)}`,
      );
    };

    for (const theme of ["dark", "light"]) {
      for (const vp of [{ width: 1440, height: 900 }, { width: 700, height: 900 }]) {
        const tag = `${theme}-${vp.width}`;
        let legacyCalls = 0;
        let putMode = "409";
        const { page } = await openPage({
          routeHandlers: baseRoutes({
            teams: route => {
              if (route.request().method() === "PUT") {
                if (putMode === "409") return route.fulfill({ status: 409, json: { error: "revision mismatch" } });
                return route.fulfill({ status: 500, json: { error: "disk full" } });
              }
              return route.fulfill({ json: baseTeams() });
            },
            legacyTeams: route => {
              legacyCalls++;
              return route.fulfill({ json: { ok: true } });
            },
          }),
          url: baseUrl + "/",
          contextOptions: { viewport: vp },
          initScript: skinInit(theme),
          defaultTimeout: 10_000,
        });

        await openSettings(page, "projects");

        await page.getByTestId("project-toggle-0").click();
        const nameInput = page.locator('[data-setting-id="teams"] input[aria-label="Project name"]');
        await nameInput.fill("EditedName");
        await page.getByTestId("team-save-btn").click();
        await page.getByTestId("team-save-error").waitFor();
        assert.equal(legacyCalls, 0, `${tag} 409 must not fall back to /__vibesquad/teams`);
        assert.match(await page.getByTestId("team-save-error").innerText(), /changed somewhere else.*revision mismatch/i);
        assert.equal(await nameInput.inputValue(), "EditedName", "edits stay on screen on 409");
        assert.match(await page.getByTestId("team-save-msg").innerText(), /Not saved/i);
        assert.doesNotMatch(await page.getByTestId("team-save-msg").innerText(), /Saved$/);
        await assertInPane(page, page.getByTestId("team-save-error"), `${tag} 409 error`);
        await assertInPane(page, page.getByTestId("team-save-msg"), `${tag} 409 footer msg`);

        // Scroll far down before repeat save to prove failed save scrolls the error back into view.
        putMode = "500";
        await page.getByTestId("settings-pane").evaluate(el => { el.scrollTop = el.scrollHeight; });
        await page.getByTestId("team-save-btn").click();
        await page.getByTestId("team-save-error").waitFor();
        assert.equal(legacyCalls, 0, `${tag} 500 must not fall back to /__vibesquad/teams`);
        assert.match(await page.getByTestId("team-save-error").innerText(), /ran into a problem.*disk full/i);
        assert.equal(await nameInput.inputValue(), "EditedName", "edits stay on screen on 500");
        assert.match(await page.getByTestId("team-save-msg").innerText(), /Not saved.*server problem/i);

        // No scrollIntoViewIfNeeded() here: the app itself must keep both error & footer visible.
        await page.waitForFunction(() => {
          const err = document.querySelector('[data-testid="team-save-error"]');
          const pane = document.querySelector('[data-testid="settings-pane"]');
          if (!err || !pane) return false;
          const eb = err.getBoundingClientRect();
          const pb = pane.getBoundingClientRect();
          return eb.top >= pb.top - 1 && eb.bottom <= pb.bottom + 1;
        });
        await assertInPane(page, page.getByTestId("team-save-error"), `${tag} 500 error (no manual scroll)`);
        await assertInPane(page, page.getByTestId("team-save-msg"), `${tag} 500 footer msg`);

        const errContrast = await effectiveMinContrast(page.getByTestId("team-save-error"));
        assert.ok(errContrast >= 4.5, `${tag} team-save-error contrast ${errContrast.toFixed(2)} >= 4.5`);
        const msgContrast = await effectiveMinContrast(page.getByTestId("team-save-msg"));
        assert.ok(msgContrast >= 4.5, `${tag} team-save-msg contrast ${msgContrast.toFixed(2)} >= 4.5`);
        await shot(page.locator(".settings-home"), `${tag}-team-save-error`);

        // Unsaved confirm: Cancel focused by default, Save and close is primary, aligned at 1440px and 700px.
        await page.getByTestId("settings-nav-app").click();
        await page.locator(".settings-home").getByRole("button", { name: "Done" }).click();
        await page.getByTestId("settings-unsaved-confirm").waitFor();
        const activeBtn = await page.evaluate(() => document.activeElement?.textContent?.trim() ?? "");
        assert.equal(activeBtn, "Cancel", `${tag} unsaved confirm keeps Cancel focused by default`);

        const yesBg = await page.getByTestId("settings-unsaved-confirm-yes").evaluate(el => getComputedStyle(el).backgroundColor);
        const cancelBg = await page.getByTestId("settings-unsaved-confirm").getByRole("button", { name: "Cancel" }).evaluate(el => getComputedStyle(el).backgroundColor);
        assert.notEqual(yesBg, cancelBg, `${tag} Save and close looks primary (distinct from Cancel)`);
        const yesContrast = await effectiveMinContrast(page.getByTestId("settings-unsaved-confirm-yes"));
        assert.ok(yesContrast >= 4.5, `${tag} Save and close contrast ${yesContrast.toFixed(2)} >= 4.5`);
        const confirmOverflow = await page.getByTestId("settings-unsaved-confirm").evaluate(el => ({ sw: el.scrollWidth, cw: el.clientWidth }));
        assert.ok(confirmOverflow.sw <= confirmOverflow.cw + 1, `${tag} unsaved confirm no overflow (${confirmOverflow.sw} <= ${confirmOverflow.cw})`);
        await shot(page.locator(".settings-home"), `${tag}-team-unsaved-confirm`);

        // Save and close failing from App lands on Team with error + footer error visible (no manual scroll).
        await page.getByTestId("settings-unsaved-confirm-yes").click();
        await page.getByTestId("team-save-error").waitFor();
        assert.equal(await page.locator(".settings-home").count(), 1, `${tag} Settings stayed open after failed save`);
        await assertInPane(page, page.getByTestId("team-save-error"), `${tag} save-and-close fail error`);
        await assertInPane(page, page.getByTestId("team-save-msg"), `${tag} save-and-close fail footer msg`);
        await shot(page.locator(".settings-home"), `${tag}-team-saveclose-fail`);
      }
    }
  });
});

test("Must-fix 3, 4, 5 & Minor: Pair modal badge contrast, plain wording, no 700px overflow, Remove confirm & error, Escape stack, role cards", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    for (const theme of ["dark", "light"]) {
      for (const vp of [{ width: 1440, height: 900 }, { width: 700, height: 900 }]) {
        const tag = `${theme}-${vp.width}`;
        let devices = sampleDevices();
        const revokeCalls = [];
        let failRevoke = false;
        let failMint = false;
        const { page } = await openPage({
          routeHandlers: baseRoutes({
            devices: route => route.fulfill({ json: { ok: true, devices, caFingerprint: { full: FULL_FP, short: "abab:abab" }, meshnetHost: "home-pc.example", meshnetIp: "100.64.0.10", lanIp: "192.168.1.5", port: 4180, caHttpUrl: "http://100.64.0.10:4180/ca.crt", androidApkAvailable: true, androidApkHttpUrl: "https://100.64.0.10:4180/VibeSquad.apk", androidApkSha256: { full: APK_SHA, short: APK_SHA.slice(0, 16) } } }),
            pairStart: route => failMint ? route.fulfill({ status: 500, json: { error: "REMOTE_PAIR_FAILED: ca missing" } }) : route.fulfill({ json: samplePairStart() }),
            revoke: async route => {
              const body = JSON.parse(route.request().postData() || "{}");
              revokeCalls.push(body);
              if (failRevoke) {
                await page.getByTestId("pair-revoke-confirm-yes").and(page.locator(":disabled")).waitFor();
                return route.fulfill({ status: 500, json: { error: "store locked" } });
              }
              devices = devices.filter(d => d.id !== body.id);
              return route.fulfill({ json: { ok: true, devices } });
            },
          }),
          url: baseUrl + "/",
          contextOptions: { viewport: vp },
          initScript: skinInit(theme),
          defaultTimeout: 10_000,
        });

        await openSettings(page, "projects");

        // Dirty Projects first so we also prove closing Pair modal leaves Settings & edits intact.
        await page.getByTestId("project-toggle-0").click();
        await page.locator('[data-setting-id="teams"] input[aria-label="Project name"]').fill("KeptAfterPairEsc");
        await page.getByTestId("settings-nav-remote").click();
        await page.getByTestId("settings-open-pair-device-btn").click();
        await page.locator(".pair-modal-dialog").waitFor();

        // Plain wording across Owner view.
        await page.getByTestId("desktop-pair-toggle").click();
        const dialogText = await page.locator(".pair-modal-dialog").innerText();
        assert.doesNotMatch(dialogText, /\bRevoke\b/i, `${tag} no visible Revoke`);
        assert.doesNotMatch(dialogText, /One-file NSIS|built-in Root CA/i, `${tag} plain installer description`);
        assert.doesNotMatch(dialogText, /APK SHA-256|Installer SHA-256/i, `${tag} plain file fingerprint`);
        assert.doesNotMatch(dialogText, /SECURITY FINGERPRINT/i, `${tag} plain security code`);
        assert.doesNotMatch(dialogText, /\bFull hex\b/i, `${tag} plain Show full fingerprint`);
        assert.match(dialogText, /installer file/i, `${tag} mentions installer file`);
        assert.match(dialogText, /APK file fingerprint:/i, `${tag} APK file fingerprint`);
        assert.match(dialogText, /Installer file fingerprint:/i, `${tag} Installer file fingerprint`);
        assert.match(dialogText, /SECURITY CODE/i, `${tag} SECURITY CODE`);
        assert.match(dialogText, /Show full security code/, `${tag} Show full security code`);

        // Security code folded by default.
        assert.equal(await page.locator(".pair-modal-dialog").getByText(FULL_FP).count(), 0, "full code folded by default");
        await page.locator(".pair-modal-dialog").getByRole("button", { name: "Show full security code" }).click();
        assert.equal(await page.locator(".pair-modal-dialog").getByText(FULL_FP).count(), 1, "full code expands on click");
        assert.equal(await page.locator(".pair-modal-dialog").getByRole("button", { name: "Hide full security code" }).count(), 1, "button updates to Hide full security code");

        // Badge contrast in both themes (THIS DEVICE, TESTER · alpha, PLAYTEST).
        const badges = page.locator(".pair-modal-dialog .badge");
        const badgeCount = await badges.count();
        assert.ok(badgeCount >= 4, `expected at least 4 badges, got ${badgeCount}`);
        const badgeContrast = await effectiveMinContrast(badges);
        assert.ok(badgeContrast >= 4.5, `${tag} pair badges contrast ${badgeContrast.toFixed(2)} >= 4.5`);

        // No horizontal overflow at 700px (or 1440px).
        const checkNoOverflow = async (label) => {
          const metrics = await page.locator(".pair-modal-dialog .modal-body").evaluate(el => ({
            scrollWidth: el.scrollWidth,
            clientWidth: el.clientWidth,
          }));
          assert.ok(
            metrics.scrollWidth <= metrics.clientWidth + 1,
            `${tag} ${label}: horizontal overflow scrollWidth=${metrics.scrollWidth} > clientWidth=${metrics.clientWidth}`,
          );
        };
        await checkNoOverflow("owner");
        await shot(page.locator(".pair-modal-dialog"), `${tag}-pair-modal-owner`);

        // Role-scoped cards: Playtest hides Android APK; Alpha Tester hides Desktop App & Root CA.
        await page.getByTestId("pair-options-toggle").click();
        await page.getByTestId("pair-role-playtest").click();
        await page.getByTestId("playtest-panel").waitFor();
        assert.equal(await page.getByTestId("android-apk-card").count(), 0, "Playtest hides Android APK");
        assert.equal(await page.getByTestId("desktop-pair-hero").count(), 0, "Playtest hides Desktop App");
        assert.doesNotMatch(await page.locator(".pair-modal-dialog").innerText(), /SECURITY FINGERPRINT|\bFull hex\b/i);
        await checkNoOverflow("playtest");

        await page.getByTestId("pair-role-tester").click();
        await page.getByTestId("pair-tester-squads").waitFor();
        assert.match(await page.getByTestId("pair-tester-squads").innerText(), /Projects this tester can report bugs for/);
        assert.equal(await page.getByTestId("desktop-pair-hero").count(), 0, "Alpha Tester hides Desktop App");
        assert.equal(await page.getByTestId("ca-http-link").count(), 0, "Alpha Tester hides Root CA card");
        assert.equal(await page.getByTestId("pair-server-addresses").count(), 0, "Alpha Tester hides Server Addresses");
        await checkNoOverflow("tester");

        // Failed mint shows plain words (not raw REMOTE_PAIR_FAILED: ca missing).
        failMint = true;
        await page.getByTestId("pair-generate").click();
        await page.getByTestId("pair-error").waitFor();
        assert.match(await page.getByTestId("pair-error").innerText(), /security certificate is missing/i);
        assert.doesNotMatch(await page.getByTestId("pair-error").innerText(), /REMOTE_PAIR_FAILED/);

        // Remove confirm: row button says "Remove", asks first, names device, Escape closes only the confirm.
        assert.equal((await page.getByTestId("pair-revoke-btn-dev-tester").innerText()).trim(), "Remove");
        await page.getByTestId("pair-revoke-btn-dev-tester").click();
        await page.getByTestId("pair-revoke-confirm").waitFor();
        assert.equal(revokeCalls.length, 0, "Remove must not fire before confirm");
        assert.match(await page.getByTestId("pair-revoke-confirm").innerText(), /Tester Phone/);
        await page.keyboard.press("Escape");
        assert.equal(await page.getByTestId("pair-revoke-confirm").count(), 0, "Escape cancelled remove confirm");
        assert.equal(await page.locator(".pair-modal-dialog").count(), 1, "Pairing modal stayed open after confirm Escape");

        // Remove "This device" warns extra clearly and shows error on HTTP failure.
        failRevoke = true;
        await page.getByTestId("pair-revoke-btn-dev-cur").click();
        await page.getByTestId("pair-revoke-confirm").waitFor();
        const curText = await page.getByTestId("pair-revoke-confirm").innerText();
        assert.match(curText, /This Laptop/);
        assert.match(curText, /using right now/i);
        assert.match(curText, /signs you out immediately/i);
        const revokeContrast = await effectiveMinContrast(page.getByTestId("pair-revoke-confirm"));
        assert.ok(revokeContrast >= 4.5, `${tag} pair-revoke-confirm contrast ${revokeContrast.toFixed(2)} >= 4.5`);
        await checkNoOverflow("remove-confirm");
        await page.getByTestId("pair-revoke-confirm").scrollIntoViewIfNeeded();
        await shot(page.locator(".pair-modal-dialog"), `${tag}-pair-remove-confirm`);

        await page.getByTestId("pair-revoke-confirm-yes").click();
        await page.getByTestId("pair-revoke-error").waitFor();
        assert.match(await page.getByTestId("pair-revoke-error").innerText(), /Could not remove "This Laptop".*store locked/i);
        assert.equal(await page.getByTestId("pair-device-row-dev-cur").count(), 1, "failed remove keeps device row");
        assert.equal(await page.getByTestId("pair-revoke-confirm-cancel").evaluate(el => el === document.activeElement), true,
          `${tag} focus returns to Cancel after a failed removal`);
        assert.deepEqual(revokeCalls, [{ id: "dev-cur" }], "failed removal submitted once");
        await page.keyboard.press("Escape");
        await page.getByTestId("pair-revoke-confirm").waitFor({ state: "detached" });
        assert.equal(await page.locator(".pair-modal-dialog").count(), 1, "Escape after failed remove dismissed only the confirmation");

        // Successful remove deletes the device.
        failRevoke = false;
        await page.getByTestId("pair-revoke-btn-dev-tester").click();
        await page.getByTestId("pair-revoke-confirm-yes").click();
        await page.getByTestId("pair-device-row-dev-tester").waitFor({ state: "detached" });
        assert.equal(await page.locator(".pair-modal-dialog").evaluate(el => el.contains(document.activeElement)), true,
          `${tag} focus stays in Pairing when the focused Remove control disappears`);

        // Must-fix 5: Escape closes ONLY the pairing window, leaving Settings open with dirty project edits.
        await page.keyboard.press("Escape");
        await page.locator(".pair-modal-dialog").waitFor({ state: "detached" });
        assert.equal(await page.locator(".settings-home").count(), 1, "Settings stayed open after closing Pair modal with Escape");
        assert.equal(await page.getByTestId("settings-unsaved-confirm").count(), 0, "Escape did not reach Settings");
        assert.equal(await page.getByTestId("settings-open-pair-device-btn").evaluate(el => el === document.activeElement), true,
          `${tag} focus returned to the Pairing opener in Settings`);
        await page.getByTestId("settings-nav-projects").click();
        assert.equal(await page.locator('[data-setting-id="teams"] input[aria-label="Project name"]').inputValue(), "KeptAfterPairEsc");

        // Next Escape triggers Settings unsaved confirmation!
        await page.keyboard.press("Escape");
        await page.getByTestId("settings-unsaved-confirm").waitFor();
      }
    }
  });
});
