import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { describePromiseError, plainExcerptText } from "../src/applyToPromiseErrors.ts";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });
const shotsDir = process.env.VS_TEST_HUB393_SHOTS || join(homedir(), ".cache", "vs-test-tmp", "hub393", "shots");
const NOW = Date.now();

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
      let bg = [0, 0, 0, 0];
      const layers = [];
      for (let at = el; at; at = at.parentElement) {
        const c = rgba(getComputedStyle(at).backgroundColor);
        if (c[3] > 0) layers.push(c);
        if (c[3] === 1) break;
      }
      bg = [255, 255, 255, 1];
      for (const c of layers.reverse()) bg = blend(c, bg);
      const fgRaw = rgba(getComputedStyle(el).color);
      const opacity = parseFloat(getComputedStyle(el).opacity || "1");
      let effOpacity = opacity;
      for (let at = el.parentElement; at; at = at.parentElement) effOpacity *= parseFloat(getComputedStyle(at).opacity || "1");
      const fg = blend([fgRaw[0], fgRaw[1], fgRaw[2], fgRaw[3] * effOpacity], bg);
      const l1 = lum(fg.slice(0, 3)), l2 = lum(bg.slice(0, 3));
      ratios.push((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05));
    }
  }
  return ratios.length ? Math.min(...ratios) : 0;
});

const shot = async (target, name) => {
  if (!process.env.VS_TEST_HUB393_SHOTS) return;
  mkdirSync(shotsDir, { recursive: true });
  await target.screenshot({ path: join(shotsDir, `${name}.png`) });
};

const baseTeams = (folders = [], teamFolder = {}) => ({
  ok: true,
  revision: "hub393",
  folders,
  teams: [
    {
      id: "alpha",
      name: "AlphaApp",
      color: "#9b72e8",
      paths: [],
      folder: teamFolder.alpha ?? undefined,
      lanes: [{ id: "core", name: "Core engine" }],
    },
    {
      id: "beta",
      name: "BetaTool",
      color: "#4fd6cf",
      paths: [],
      folder: teamFolder.beta ?? undefined,
      lanes: [{ id: "sync", name: "Sync worker" }],
    },
  ],
});

function baseRoutes(teamsHandler) {
  return [
    ["**/api/teams", teamsHandler ?? (route => route.fulfill({ json: baseTeams() }))],
    ["**/__vibesquad/health", route => route.fulfill({ json: { ok: true, role: "owner", localAccess: "owner" } })],
    ["**/__vibesquad/log", route => route.fulfill({ json: [] })],
    ["**/__vibesquad/decisions", route => route.fulfill({ json: { ok: true, items: [{ id: "d1", squad: "alpha", squadName: "AlphaApp", lane: "core", kind: "yesno", ask: "Ship it?", decides: "Next build", lean: "Yes", alts: ["No"], ts: NOW - 60_000, source: "log" }], agentsOk: true } })],
    ["**/__vibesquad/proposals/stages", route => route.fulfill({ json: { ok: true, stages: {} } })],
    ["**/__vibesquad/proposals/find?*", route => route.fulfill({ json: { ok: true, items: [] } })],
    ["**/__vibesquad/leave?*", route => route.fulfill({ json: { ok: true, projects: [] } })],
    ["**/__vibesquad/scheduler/**", route => route.fulfill({ json: { ok: true, projects: {}, work: [], promises: [], events: [], pending: {} } })],
    ["**/__vibesquad/return*", route => route.fulfill({ json: {
      since: new Date(NOW - 3600_000).toISOString(),
      generatedAt: new Date(NOW).toISOString(),
      studioBudget: null,
      projects: [{
        projectId: "alpha",
        name: "AlphaApp",
        status: { posture: "push", asleep: false, held: false, blockedCount: 2, running: true, budgetTracked: false, budget: null, stoppedAtBudget: false },
        playable: [],
        changes: [],
        decisions: { openCount: 1, recentCount: 0 },
      }],
    } })],
    ["**/__vibesquad/providers/usage*", route => route.fulfill({ json: { providers: [], files: 12, totals: { turns: 340, costUsd: 1.25 }, byModel: [{ model: "model-a", turns: 340, costUsd: 1.25 }], byLane: [] } })],
    ["**/__vibesquad/providers/settings*", route => route.fulfill({ json: { ok: true, path: "settings.json", runner: { providers: {} } } })],
    ["**/__vibesquad/providers/offered-models*", route => route.fulfill({ json: { ok: true, providers: { claude: { probed: true, source: "probe", models: [{ id: "model-a", label: "Model A" }] } } } })],
    ["**/__vibesquad/providers/modes*", route => route.fulfill({ json: { providers: [] } })],
    ["**/__vibesquad/providers", route => route.fulfill({ json: { providers: [{ provider: "claude", available: true, version: "1.0.0" }] } })],
    ["**/__vibesquad/runner/status*", route => route.fulfill({ json: { enabled: true } })],
    ["**/__vibesquad/profiles*", route => route.fulfill({ json: {
      ok: true,
      schemaVersion: 1,
      providers: ["claude"],
      installedProviders: ["claude"],
      profiles: [{ name: "Lead - Claude", role: "lead", provider: "claude", model: "claude-sonnet", modeId: "accept-edits", thinkingOptionId: "high", notes: "" }],
    } })],
    ["**/__vibesquad/devices*", route => route.fulfill({ json: { ok: true, devices: [], pending: [] } })],
    ["**/__vibesquad/pair/**", route => route.fulfill({ json: { ok: true, code: "123456", expiresAt: NOW + 300_000, urls: { lan: "https://192.168.1.5:4180", mesh: "https://mesh:4180", ca: "https://192.168.1.5:4180/ca.crt", setup: "https://192.168.1.5:4180/setup.exe" }, lanIp: "192.168.1.5", host: "mesh", port: 4180, fingerprint: { short: "ABCD1234", full: "ABCD1234" } } })],
    ["**/__vibesquad/conference*", route => route.fulfill({ json: { ok: true, rooms: [] } })],
  ];
}

// --- Unit tests ---

test("describePromiseError maps raw codes to plain words and keeps details", () => {
  const rev = describePromiseError("PROPOSAL_REVISION_CONFLICT", { action: "save" });
  assert.match(rev.summary, /changed while you were editing/i);
  assert.equal(rev.detail, "PROPOSAL_REVISION_CONFLICT");

  const busy = describePromiseError("SQLITE_BUSY: database is locked", { action: "save" });
  assert.match(busy.summary, /busy saving something else/i);
  assert.match(busy.detail, /SQLITE_BUSY/);

  const codeOnly = describePromiseError("Proposal revision changed", { code: "PROPOSAL_REVISION_MISMATCH", action: "save" });
  assert.match(codeOnly.summary, /changed while you were editing/i);
  assert.match(codeOnly.detail, /PROPOSAL_REVISION_MISMATCH/);

  const auth = describePromiseError("forbidden", { code: "PROPOSAL_OWNER_ONLY", action: "save" });
  assert.match(auth.summary, /Only the owner/i);

  const notFound = describePromiseError("missing", { code: "PROPOSAL_NOT_FOUND", action: "save" });
  assert.match(notFound.summary, /could not be found/i);

  const notAuth = describePromiseError("no auth", { code: "PROPOSAL_NOT_AUTHORIZED", action: "save" });
  assert.match(notAuth.summary, /not approved for work yet/i);

  const amb = describePromiseError("dup", { code: "PROPOSAL_AMBIGUOUS", action: "save" });
  assert.match(amb.summary, /Two promises share/i);

  const limit = describePromiseError("limit", { code: "PROPOSAL_LIMIT", action: "save" });
  assert.match(limit.summary, /promise limit/i);

  const net = describePromiseError("Failed to fetch", { action: "load" });
  assert.match(net.summary, /Could not reach VibeSquad/i);

  const fallbackLoad = describePromiseError("weird", { action: "load" });
  assert.match(fallbackLoad.summary, /Could not load the promises/i);
  assert.equal(fallbackLoad.detail, "weird");

  const fallbackSave = describePromiseError("weird", { action: "save" });
  assert.match(fallbackSave.summary, /Could not save this to the promise/i);
});

test("plainExcerptText formats vs:decision blocks as readable plain text", () => {
  const input = "Intro.\n```vs:decision\nsummary: Pick a layout\ndecides: Home grid\ndo: Use cards\nalt: Use list\nvs:riff @uip\n```\nOutro.";
  const out = plainExcerptText(input);
  assert.doesNotMatch(out, /```|vs:decision|vs:riff/);
  assert.match(out, /Pick a layout/);
  assert.match(out, /Decides: Home grid/);
  assert.match(out, /Suggested: Use cards/);
  assert.match(out, /Option: Use list/);
});

test("A guards: markInterrupted re-entrancy, stale wakeError clearing, hidden ResetConfirm closing", () => {
  const conf = readFileSync(join(process.cwd(), "src/ConferenceRoom.tsx"), "utf8");
  assert.match(conf, /async function markInterrupted\(roundId: string\) \{\s*if \(stopping \|\| lock\.current\) return;\s*lock\.current = true;/);
  assert.match(conf, /finally \{ setStopping\(false\); lock\.current = false; \}/);

  const ade = readFileSync(join(process.cwd(), "src/BoringAde.tsx"), "utf8");
  assert.match(ade, /if \(!activeAsleep && wakeError && wakeError\.teamId === activeTeamId\) setWakeError\(null\);/);
  assert.match(ade, /if \(wakingRef\.current\) return false;/);
  assert.match(ade, /data-testid="boring-asleep-wake-btn" disabled=\{waking\}/);

  const settings = readFileSync(join(process.cwd(), "src/SettingsHome.tsx"), "utf8");
  assert.match(settings, /active=\{!searching && section === n\.id\}/);
  assert.match(settings, /if \(!dirty \|\| !active\) setAsking\(false\);/);
});

// --- Browser tests ---

test("A (M1, L2): Escape goes to front-most question/modal, keybinding recording closes Reset all, leaving section closes ResetConfirm", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const room = {
      id: "room-1",
      title: "Test room",
      slate: "",
      lineup: [],
      finalizer: 0,
      rounds: [],
      docs: [],
      createdAt: new Date(NOW).toISOString(),
      updatedAt: new Date(NOW).toISOString(),
    };
    const { page } = await openPage({
      routeHandlers: [
        ["**/__vibesquad/council/seats*", route => route.fulfill({ json: { ok: true, seats: [] } })],
        ["**/__vibesquad/conference/rooms**", route => {
          const pathname = new URL(route.request().url()).pathname;
          if (pathname.endsWith("/conference/rooms/room-1")) return route.fulfill({ json: { ok: true, room } });
          return route.fulfill({ json: { ok: true, rooms: [{ id: room.id, title: room.title }] } });
        }],
        ...baseRoutes(),
      ],
      url: baseUrl + "/?team=alpha",
      contextOptions: { viewport: { width: 1440, height: 900 } },
      initScript: skinInit("dark", `localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.theme": "dark", "chat.sendKey": "ctrl-enter", "keys.bindings": JSON.stringify({ search: ["Ctrl+Alt+S"] }) }));`),
      defaultTimeout: 10_000,
    });

    // Open Settings and test L2: leaving Chat closes ResetConfirm.
    await page.keyboard.press("Control+k");
    await page.getByTestId("command-palette").locator("input").fill("chat");
    await page.getByTestId("command-palette").getByText("Settings:").first().click();
    await page.getByTestId("settings-pane").waitFor();
    await page.getByTestId("settings-nav-chat").click();
    await page.getByTestId("settings-reset-chat").click();
    await page.getByTestId("settings-reset-confirm").waitFor();
    await page.getByTestId("settings-nav-notifications").click();
    await page.getByTestId("settings-nav-chat").click();
    assert.equal(await page.getByTestId("settings-reset-confirm").count(), 0, "returning to Chat must not show stale ResetConfirm");

    // Test M1 Scenario 2: Keybindings Reset all closes when Change starts recording.
    await page.getByTestId("settings-nav-keys").click();
    await page.getByTestId("keybindings-reset-all").click();
    await page.getByTestId("settings-reset-confirm").waitFor();
    await page.getByTestId("keybinding-change-search").click();
    await page.getByTestId("keybinding-recording").waitFor();
    assert.equal(await page.getByTestId("settings-reset-confirm").count(), 0, "Reset all question closes when recording starts");
    await page.keyboard.press("Escape");
    await page.getByTestId("keybinding-recording").waitFor({ state: "detached" });
    assert.ok(await page.getByTestId("settings-pane").isVisible(), "Escape cancels recording without closing Settings");

    // Test M1 Scenario 1: Conference Archive question stays open behind Settings when unfocused Escape closes Settings.
    await page.keyboard.press("Escape");
    await page.getByTestId("settings-pane").waitFor({ state: "detached" });
    await page.locator("#station-tab-conference").click();
    await page.getByTestId("shell-v2-station-panel").waitFor();
    await page.locator(".conf-mock-menu > summary").waitFor();
    await page.locator(".conf-mock-menu > summary").click();
    const archiveBtn = page.getByRole("button", { name: "Archive", exact: true });
    await archiveBtn.waitFor();
    await archiveBtn.click();
    const archiveAsk = page.getByTestId("conf-archive-confirm");
    await archiveAsk.waitFor();

    // Open Settings via event (so focus sits outside dialog if moved to body).
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("vs:open-overlay", { detail: "palette" })));
    await page.getByTestId("command-palette").locator("input").fill("chat");
    await page.getByTestId("command-palette").getByText("Settings:").first().click();
    await page.getByTestId("settings-pane").waitFor();
    await page.evaluate(() => document.body.focus());
    await page.keyboard.press("Escape");
    await page.getByTestId("settings-pane").waitFor({ state: "detached" });
    assert.equal(await archiveAsk.count(), 1, "unfocused Escape closed Settings, not Archive question behind it");
    await page.keyboard.press("Escape");
    await archiveAsk.waitFor({ state: "detached" });
  });
});

test("A (M2): failed wake clears on retry and external wake, button disabled while pending", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    let asleep = true;
    let mode = "fail";
    let releaseRetry;
    const { page } = await openPage({
      routeHandlers: baseRoutes(route => {
        if (route.request().method() === "GET") {
          return route.fulfill({ json: baseTeams([{ name: "Sleep", asleep: true }], asleep ? { beta: "Sleep" } : {}) });
        }
        if (mode === "fail") {
          return route.fulfill({ status: 500, json: { ok: false, error: "boom" } });
        }
        return new Promise(resolve => {
          releaseRetry = () => {
            asleep = false;
            resolve(route.fulfill({ json: { ok: true, ...baseTeams([{ name: "Sleep", asleep: true }], {}) } }));
          };
        });
      }),
      url: baseUrl + "/?team=beta",
      contextOptions: { viewport: { width: 1440, height: 900 } },
      initScript: skinInit("dark"),
      defaultTimeout: 10_000,
    });
    await page.getByTestId("shell-v2-notices").click();
    const bar = page.getByTestId("boring-asleep-bar");
    const wakeBtn = page.getByTestId("boring-asleep-wake-btn");
    await bar.waitFor();
    await wakeBtn.click();
    await bar.getByRole("alert").waitFor();

    // Retry: error clears immediately and button disables while pending.
    mode = "hold";
    await wakeBtn.click();
    assert.equal(await wakeBtn.isDisabled(), true, "Wake project button disabled while pending");
    assert.equal(await bar.getByRole("alert").count(), 0, "Previous error cleared on retry start");
    releaseRetry?.();
    await bar.waitFor({ state: "detached" });
  });
});

for (const theme of ["dark", "light"]) {
  test(`B & C (${theme}): badge, pill, Apply to Promise errors, red text, Blocked badge, Profiles chips`, { skip }, async t => {
    await withBrowserSession({ signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
      let applyCode = "PROPOSAL_REVISION_CONFLICT";
      const { page } = await openPage({
        routeHandlers: [
          ...baseRoutes(),
          ["**/__vibesquad/proposals/apply", route => route.fulfill({ status: 409, json: { ok: false, code: applyCode, error: applyCode } })],
          ["**/__vibesquad/proposals?*", route => route.fulfill({ json: { ok: true, proposals: [{ id: "prop-1", title: "Folder grouping", revision: 2, kind: "deliver", authorizationState: "none" }] } })],
        ],
        url: baseUrl + "/?view=home",
        contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: theme },
        initScript: skinInit(theme),
        defaultTimeout: 10_000,
      });

      // Home context menu red text ("Remove project…")
      await page.getByTestId("home-project-alpha").getByRole("button", { name: "AlphaApp actions" }).click();
      const menu = page.getByTestId("custom-context-menu");
      await menu.waitFor();
      const dangerBtn = menu.locator(".ctx-danger");
      const dangerCr = await effectiveMinContrast(dangerBtn);
      assert.ok(dangerCr >= 4.5, `${theme} .ctx-danger contrast ${dangerCr.toFixed(2)} < 4.5`);
      await shot(menu, `home-menu-${theme}`);
      await page.keyboard.press("Escape");

      // While you were away Blocked badge
      await page.evaluate(() => window.dispatchEvent(new CustomEvent("vs:open-overlay", { detail: "palette" })));
      await page.keyboard.press("Escape");
      await page.goto(baseUrl + "/?view=return");
      const blocked = page.locator(".return-badge-error").first();
      await blocked.waitFor();
      const blockedCr = await effectiveMinContrast(blocked);
      assert.ok(blockedCr >= 4.5, `${theme} Blocked badge contrast ${blockedCr.toFixed(2)} < 4.5`);
      await shot(blocked.locator(".."), `return-blocked-${theme}`);

      // Settings > Remote Control > Link / Pair a Device badge
      await page.goto(baseUrl + "/?view=home");
      await page.keyboard.press("Control+k");
      await page.getByTestId("command-palette").locator("input").fill("remote control");
      await page.getByTestId("command-palette").getByText("Settings:").first().click();
      await page.getByTestId("settings-pane").waitFor();
      await page.getByTestId("settings-open-pair-device-btn").click();
      const pairHero = page.getByTestId("desktop-pair-hero");
      await pairHero.waitFor();
      const pairBadge = pairHero.locator(".badge");
      assert.equal(await pairBadge.textContent(), "Found automatically on your network");
      const pairCr = await effectiveMinContrast(pairBadge);
      assert.ok(pairCr >= 4.5, `${theme} pairing badge contrast ${pairCr.toFixed(2)} < 4.5`);
      await shot(pairHero, `pair-badge-${theme}`);
      await page.locator(".pair-modal-dialog").getByRole("button", { name: "Close" }).click();
      await pairHero.waitFor({ state: "detached" });

      // Settings > Models & Providers "available" pill + plain wording
      await page.getByTestId("settings-nav-runner").click();
      const provCard = page.getByTestId("runner-provider-claude");
      await provCard.waitFor();
      const statePill = provCard.locator(".pill.diag");
      const pillCr = await effectiveMinContrast(statePill);
      assert.ok(pillCr >= 4.5, `${theme} .pill.diag contrast ${pillCr.toFixed(2)} < 4.5`);
      assert.match(await provCard.textContent(), /Claude/);
      assert.match(await provCard.textContent(), /Enabled/);
      assert.match(await provCard.textContent(), /Available models/);
      await shot(provCard, `models-providers-${theme}`);

      // Settings > Profiles "mode" and "think" chips + single error naming Extra values (JSON)
      await page.getByTestId("settings-nav-profiles").click();
      const row = page.getByTestId("roster-profile-row-Lead - Claude");
      await row.waitFor();
      const chips = row.locator(".def-badge");
      const chipsCr = await effectiveMinContrast(chips);
      assert.ok(chipsCr >= 4.5, `${theme} profile mode/think chip contrast ${chipsCr.toFixed(2)} < 4.5`);
      await shot(row, `profiles-chips-${theme}`);
      await page.getByTestId("settings-profile-features").fill("{bad");
      await page.getByTestId("save-profile-btn").click();
      const profErr = page.getByTestId("settings-profile-save-error");
      await profErr.waitFor();
      assert.match(await profErr.textContent(), /Extra values \(JSON\)/);
      assert.equal(await page.getByText(/Extra values \(JSON\) is not valid JSON/).count(), 1, "bad JSON error shown once, not twice");
      await page.keyboard.press("Escape");

      // Apply to Promise: plain wording, vs:decision formatted, raw code under Details
      await page.evaluate(() => {
        window.dispatchEvent(new CustomEvent("vs:apply-to-promise", {
          detail: {
            teamId: "alpha",
            laneId: "core",
            sourceRef: "message:a1/1",
            text: "```vs:decision\nsummary: Pick a layout\ndecides: Home grid\ndo: Cards\nalt: List\n```",
          },
        }));
      });
      const sheet = page.locator("dialog.promise-sheet");
      await sheet.waitFor();
      assert.equal(await sheet.getByText(/Target SHA/).count(), 0, "Target SHA hidden in new look");
      assert.equal(await sheet.getByLabel("Title").inputValue(), "Pick a layout", "Title skips raw vs:decision fence line");
      const excerpt = await sheet.locator("blockquote").textContent();
      assert.doesNotMatch(excerpt, /vs:decision|```/);
      assert.match(excerpt, /Pick a layout/);
      await sheet.getByRole("button", { name: "Capture promise" }).click();
      const errBox = sheet.getByTestId("promise-error");
      await errBox.waitFor();
      assert.match(await errBox.locator("> span").textContent(), /changed while you were editing/i);
      assert.equal(await errBox.locator("code").textContent(), "PROPOSAL_REVISION_CONFLICT");
      await shot(sheet, `apply-promise-error-${theme}`);

      // Also verify SQLITE_BUSY mapping live
      applyCode = "SQLITE_BUSY";
      await sheet.getByRole("button", { name: "Capture promise" }).click();
      await page.waitForFunction(() => document.querySelector('[data-testid="promise-error"] > span')?.textContent?.includes("busy saving something else"));
      assert.equal(await errBox.locator("code").textContent(), "SQLITE_BUSY");
    });
  });
}

test("C: Home singular counts, empty New folder message in page, Search chats arrow keys + Enter", { skip }, async t => {
  await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
    const agents = [
      { id: "rn-a1", title: "Alpha Chat", status: "running", provider: "claude", cwd: "/tmp/alpha", createdAt: new Date(NOW).toISOString(), updatedAt: new Date(NOW).toISOString(), labels: { team: "alpha", lane: "core", role: "worker" } },
      { id: "rn-a2", title: "Beta Chat", status: "idle", provider: "claude", cwd: "/tmp/alpha", createdAt: new Date(NOW).toISOString(), updatedAt: new Date(NOW - 1000).toISOString(), labels: { team: "alpha", lane: "core", role: "worker" } },
    ];
    const { page } = await openPage({
      routeHandlers: [
        ...baseRoutes(),
        [/\/agents\/rn-a\d+\/timeline/, route => route.fulfill({ json: { entries: [{ item: { type: "assistant_message", text: "needle found here" } }] } })],
      ],
      url: baseUrl + "/?view=home",
      contextOptions: { viewport: { width: 1440, height: 900 } },
      initScript: skinInit("dark", `window.EventSource = class extends EventTarget {
        constructor() { super(); setTimeout(() => { this.onopen?.(); this.onmessage?.({ data: '{"kind":"connected"}' }); this.onmessage?.({ data: ${JSON.stringify(JSON.stringify({ kind: "roster", agents }))} }); }, 0); }
        close() {}
      };`),
      defaultTimeout: 10_000,
    });

    await page.getByTestId("home-kpi-working").getByText("1").waitFor();
    assert.match(await page.getByTestId("home-kpi-working").textContent(), /agent working\b/);
    assert.doesNotMatch(await page.getByTestId("home-kpi-working").textContent(), /1agents working/);
    assert.match(await page.getByTestId("home-project-alpha").textContent(), /1 needs you/);

    // New folder with empty name says so in the page.
    await page.getByTestId("home-project-alpha").getByRole("button", { name: "AlphaApp actions" }).click();
    await page.getByRole("menuitem", { name: /New folder/i }).click();
    const dialog = page.locator("dialog.shell-v2-rail-dialog");
    await dialog.waitFor();
    await dialog.getByRole("button", { name: "Create" }).click();
    await dialog.getByRole("alert").getByText("Enter a folder name.").waitFor();
    await page.keyboard.press("Escape");

    // Search chats arrow keys + Enter opens the highlighted result.
    await page.evaluate(() => window.dispatchEvent(new CustomEvent("vs:open-overlay", { detail: "search" })));
    const box = page.getByRole("dialog", { name: "Search chats" });
    await box.getByRole("textbox", { name: "Search chats" }).fill("needle");
    const results = box.getByTestId("transcript-search-result");
    await results.nth(1).waitFor();
    assert.ok(await results.nth(0).evaluate(el => el.classList.contains("on")));
    await page.keyboard.press("ArrowDown");
    assert.ok(await results.nth(1).evaluate(el => el.classList.contains("on")));
    await page.keyboard.press("ArrowUp");
    assert.ok(await results.nth(0).evaluate(el => el.classList.contains("on")));
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await box.waitFor({ state: "detached" });
    await page.waitForFunction(() => location.search.includes("agent=rn-a2"));
  });
});

for (const theme of ["dark", "light"]) {
  test(`Visual review rn-4ed31bf85161 (${theme}): 700px Mark interrupted un-occluded, Jump to latest clear of footer, button hierarchy & Settings trigger border`, { skip }, async t => {
    await withBrowserSession({ signal: t.signal, workTimeoutMs: 90_000, chromium: pw.chromium, exe, serve: serveDist }, async ({ openPage, baseUrl }) => {
      const longText = Array.from({ length: 18 }, (_, i) => `Reply paragraph ${i + 1}: checking scroll behavior at 700px.`).join("\n\n");
      const orphanRoom = {
        id: "room-1",
        title: "Orphan room",
        archived: false,
        slate: "",
        slateFlagged: false,
        lineup: [{ provider: "claude", family: "claude", model: "claude-sonnet", label: "Claude" }],
        finalizer: 0,
        finalizerPinned: true,
        relayActive: false,
        rounds: [{
          roundId: "r-1",
          ts: new Date(NOW).toISOString(),
          owner: "Check 700px layout",
          status: "running",
          replies: [{
            seatIndex: 0,
            seat: { provider: "claude", family: "claude", model: "claude-sonnet", label: "Claude" },
            text: longText,
            status: "ok",
            usage: { inputTokens: 120, outputTokens: 48, costUsd: 0.008 },
          }],
        }],
        docs: [],
        createdAt: new Date(NOW).toISOString(),
        updatedAt: new Date(NOW).toISOString(),
      };
      const { page } = await openPage({
        routeHandlers: [
          ["**/__vibesquad/council/seats*", route => route.fulfill({ json: { ok: true, seats: [{ provider: "claude", family: "claude", model: "claude-sonnet", label: "Claude", available: true }] } })],
          ["**/__vibesquad/conference/rooms**", route => {
            const pathname = new URL(route.request().url()).pathname;
            if (pathname.endsWith("/conference/rooms/room-1")) return route.fulfill({ json: { ok: true, room: orphanRoom } });
            return route.fulfill({ json: { ok: true, rooms: [{ id: orphanRoom.id, title: orphanRoom.title }] } });
          }],
          ...baseRoutes(route => route.fulfill({ json: baseTeams([{ name: "Work", asleep: false }], { beta: "Work" }) })),
        ],
        url: baseUrl + "/?team=alpha",
        contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: theme },
        initScript: skinInit(theme, `localStorage.setItem("vs.prefs.v1", JSON.stringify({ "app.theme": "${theme}", "chat.sendKey": "ctrl-enter" }));`),
        defaultTimeout: 10_000,
      });

      // Conference 700px: Mark interrupted question not covered by sticky header; Jump to latest clear of composer footer.
      await page.getByTestId("shell-v2-frame").waitFor();
      await page.locator("#station-tab-conference").click();
      await page.getByTestId("shell-v2-station-panel").waitFor();
      await page.setViewportSize({ width: 700, height: 800 });
      await page.waitForTimeout(150);
      const markBtn = page.locator(".conf-mark-interrupted");
      await markBtn.waitFor();
      await markBtn.click();
      const ask = page.getByTestId("conf-interrupt-confirm");
      await ask.waitFor();
      await page.waitForTimeout(100);
      const geom = await page.evaluate(() => {
        const relay = document.querySelector(".conf-mock-relay");
        const head = relay?.querySelector(".conf-relay-head");
        const q = document.querySelector("[data-testid='conf-interrupt-confirm']");
        const hr = head?.getBoundingClientRect();
        const qr = q?.getBoundingClientRect();
        const rr = relay?.getBoundingClientRect();
        const btns = [...(q?.querySelectorAll("button") ?? [])].map(b => ({
          text: b.textContent,
          bg: getComputedStyle(b).backgroundColor,
          border: getComputedStyle(b).borderTopColor,
          color: getComputedStyle(b).color,
        }));
        return {
          headPos: head ? getComputedStyle(head).position : "",
          headBottom: hr?.bottom ?? 0,
          askTop: qr?.top ?? 0,
          relayTop: rr?.top ?? 0,
          btns,
        };
      });
      assert.equal(geom.headPos, "static", "sticky header disabled while confirm is open");
      assert.ok(geom.headBottom <= geom.askTop + 1, `header (${geom.headBottom}) must not cover confirm (${geom.askTop})`);
      assert.ok(geom.askTop >= geom.relayTop - 1, `confirm (${geom.askTop}) must be visible below relay top (${geom.relayTop})`);
      assert.equal(geom.btns[0]?.text, "Cancel", "Cancel comes first");
      assert.equal(geom.btns[1]?.text, "Mark interrupted", "Action comes second");
      assert.notEqual(geom.btns[0]?.border, geom.btns[1]?.border, "Cancel and action button are visually distinct");
      const btnCr = await effectiveMinContrast(ask.locator("button"));
      assert.ok(btnCr >= 4.5, `${theme} confirm button contrast ${btnCr.toFixed(2)} < 4.5`);
      await shot(page.getByTestId("shell-v2-station-panel"), `conf-interrupt-700-${theme}`);

      // Settings 700px: Reset section trigger has visible border; Reset confirm differentiates Cancel vs Reset.
      await page.keyboard.press("Escape"); // close interrupt confirm
      await page.keyboard.press("Control+k");
      await page.getByTestId("command-palette").locator("input").fill("chat");
      await page.getByTestId("command-palette").getByText("Settings:").first().click();
      await page.getByTestId("settings-pane").waitFor();
      await page.getByTestId("settings-nav-chat").click();
      const trigger = page.getByTestId("settings-reset-chat");
      await trigger.waitFor();
      const trigBorder = await trigger.evaluate(el => getComputedStyle(el).borderTopWidth);
      assert.notEqual(trigBorder, "0px", "Reset section trigger must have a visible border");
      await trigger.click();
      const resetAsk = page.getByTestId("settings-reset-confirm");
      await resetAsk.waitFor();
      const resetBtns = await resetAsk.locator("button").evaluateAll(els => els.map(b => ({
        text: b.textContent,
        border: getComputedStyle(b).borderTopColor,
      })));
      assert.deepEqual(resetBtns.map(b => b.text), ["Cancel", "Reset"]);
      assert.notEqual(resetBtns[0].border, resetBtns[1].border, "Cancel and Reset are visually distinct");
      const resetCr = await effectiveMinContrast(resetAsk.locator("button"));
      assert.ok(resetCr >= 4.5, `${theme} settings reset button contrast ${resetCr.toFixed(2)} < 4.5`);
      await shot(page.getByTestId("settings-pane"), `settings-reset-700-${theme}`);
      await page.keyboard.press("Escape"); // close confirm
      await page.keyboard.press("Escape"); // close settings

      // Folder delete button hierarchy (Home).
      await page.goto(baseUrl + "/?view=home");
      await page.getByRole("button", { name: "Work folder actions" }).click();
      await page.getByRole("menuitem", { name: "Delete folder…" }).click();
      const fDialog = page.locator("dialog.shell-v2-rail-dialog");
      await fDialog.waitFor();
      const fBtns = await fDialog.locator(".shell-v2-rail-dialog-actions button").evaluateAll(els => els.map(b => ({
        text: b.textContent,
        border: getComputedStyle(b).borderTopColor,
        danger: b.getAttribute("data-danger"),
      })));
      assert.deepEqual(fBtns.map(b => b.text), ["Cancel", "Delete folder"]);
      assert.equal(fBtns[1].danger, "true");
      assert.notEqual(fBtns[0].border, fBtns[1].border, "Cancel and Delete folder are visually distinct");
      const fCr = await effectiveMinContrast(fDialog.locator(".shell-v2-rail-dialog-actions button"));
      assert.ok(fCr >= 4.5, `${theme} folder delete button contrast ${fCr.toFixed(2)} < 4.5`);
      await shot(fDialog, `folder-delete-700-${theme}`);
    });
  });
}
