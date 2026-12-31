// Browser verification for StorybookVault (Block B1) at 1920x1080 and 3200x1800.
// Uses invented fictional data only; saves screenshots under the scratch shots_b1 folder.
import "./setup/hermetic.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { browserSkipReason, findBrowser, resolvePlaywright, serveDist, TEAMS_REGISTRY, withBrowserSession } from "../scripts/ui-overlap/env.mjs";

const h = (s) => createHash("sha256").update(String(s ?? "").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trim(), "utf8").digest("hex");

function withHashes(payload) {
  return {
    ...payload,
    ready: (payload.ready ?? []).map((item) => ({
      ...item,
      beforeHash: item.beforeHash ?? h(item.liveText ?? item.baseText),
      afterHash: item.afterHash ?? h(item.text),
    })),
    conflicts: (payload.conflicts ?? []).map((c) =>
      c.kind === "duplicate"
        ? {
            ...c,
            baseHash: c.baseHash ?? h(c.baseText),
            liveHash: c.liveHash !== undefined ? c.liveHash : (c.liveText != null ? h(c.liveText) : null),
            options: c.options.map((o) => ({ ...o, hash: o.hash ?? h(o.text) })),
          }
        : {
            ...c,
            baseHash: c.baseHash ?? h(c.baseText),
            liveHash: c.liveHash ?? h(c.liveText),
            textHash: c.textHash ?? h(c.text),
          },
    ),
  };
}

const SHOTS = process.env.VS_TEST_VAULT_SHOTS || path.join(process.env.VS_TEST_TMPDIR || path.join(os.homedir(), ".cache", "vs-test-tmp"), "sb-vault-shots");
const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const skip = browserSkipReason({ pw, exe });

const OVERLORD = {
  id: "agent-overlord-1", name: "Overlord", title: "Overlord", status: "idle",
  cwd: "/tmp/test", model: "mock-model", labels: { role: "lead", team: "harbor", lane: "harbor" },
};

const TEAMS = {
  ...TEAMS_REGISTRY,
  teams: [{ ...TEAMS_REGISTRY.teams[0], id: "harbor", name: "Harbor Watch", studioEnabled: false }],
};

const MINI_SNAP = {
  schemaVersion: 1, project: "harbor", ref: "origin/main", sha: "abcdef1234567890",
  generatedAt: "2026-12-26T17:00:00Z", warnings: [], findings: [], audit: [],
  entities: [
    { id: "bram", kind: "trader", display: "Bram", aliases: [], source: { path: "data/traders.json", line: 3 }, links: [], production: "draft", data: { description: "Rope seller." } },
    { id: "bram_1", kind: "quest_step", display: "Salt Rope", aliases: [], source: { path: "data/questlines.json", line: 5 }, links: [{ rel: "giver", kind: "trader", id: "bram" }], production: "draft", data: { trader: "bram", story: "Bring thirty coils of dry salt rope to the slipway.", task: { type: "deliver", qty: 30 } } },
  ],
};

const CHANGES_PAYLOAD = {
  configured: true, project: "harbor", format: "export-v1", host: "vault-host",
  reachable: true, cached: false, seeded: true, error: null, warnings: [],
  lastReadAt: "2026-12-26T17:30:00.000Z", lastReachableAt: "2026-12-26T17:30:00.000Z",
  branch: "storybook/review-2026-12-26", inMainGame: false, lastApply: null,
  ready: [
    { id: "bram_1", targetId: "bram_1.story", kind: "quest_story", label: "Bram · Salt Rope", file: "data/questlines.json", relPath: "Characters/Traders/Bram.md", line: 15, canonical: true, source: "Characters/Traders/Bram.md:15", baseText: "Bring thirty coils of dry salt rope to the slipway.", liveText: "Bring thirty coils of dry salt rope to the slipway.", text: "Bring twenty coils of dry salt rope before high tide." },
    { id: "bram.wary", targetId: "traders.bram.lines.wary", kind: "reaction_line", label: "Bram · Getting suspicious", file: "data/trader_relations.json", relPath: "Characters/Traders/Bram.md", line: 32, canonical: true, source: "Characters/Traders/Bram.md:32", baseText: "'Saw you hauling lamp oil for the clerk.'", liveText: "'Saw you hauling lamp oil for the clerk.'", text: "'Saw you hauling lamp oil past the clerk's shed.'" },
  ],
  conflicts: [],
  seen: [
    { key: "note:bram_1", kind: "note", label: "Note · Bram · Salt Rope note", relPath: "Characters/Traders/Bram.md", after: "Maybe trim this by one sentence." },
    { key: "obj:bram_1", kind: "objective_edit", label: "Objective edited · Bram · Salt Rope objective", relPath: "Characters/Traders/Bram.md", after: "Deliver 20 x Salt Rope" },
    { key: "new:nora", kind: "new_page", label: "New page", relPath: "Characters/Squad/Newbie.md", detail: "Newbie" },
  ],
};

const EMPTY_PAYLOAD = { ...CHANGES_PAYLOAD, ready: [], conflicts: [], seen: [] };

const CONFLICT_PAYLOAD = {
  ...CHANGES_PAYLOAD,
  ready: [],
  seen: [],
  conflicts: [
    {
      id: "bram_1", targetId: "bram_1.story", kind: "duplicate", label: "Bram · Salt Rope",
      baseText: "Original line.", liveText: "Original line.",
      options: [
        { source: "Characters/Traders/Bram.md:15", relPath: "Characters/Traders/Bram.md", line: 15, canonical: true, text: "Bring twenty coils to the north pier." },
        { source: "Quests - all in order.md:9", relPath: "Quests - all in order.md", line: 9, canonical: false, text: "Bring fifteen dry coils before dusk." },
      ],
    },
    {
      id: "bram_2", targetId: "bram_2.story", kind: "three_way", label: "Bram · Lantern Count",
      relPath: "Characters/Traders/Bram.md", line: 24, file: "data/questlines.json",
      baseText: "Count the red lanterns.", liveText: "Count the harbor lanterns before fog rolls in.",
      text: "Count every red lantern along the breakwater.",
    },
  ],
};

const UNREACHABLE_PAYLOAD = {
  ...CHANGES_PAYLOAD,
  reachable: false, cached: true,
  error: "Timed out reaching vault-host.",
  lastReachableAt: "2026-12-26T15:10:00.000Z",
};

function makeInitScript(theme = "dark") {
  return `
    localStorage.setItem("vs.vibePicked", "1");
    localStorage.setItem("vs.shell", "v2");
    localStorage.setItem("vs.firstRunDone", "1");
    localStorage.setItem("vs.theme", ${JSON.stringify(theme)});
    localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme": ${JSON.stringify(theme)}}));
    localStorage.setItem("vs.skin", "off");
    window.EventSource = class {
      constructor() {
        setTimeout(() => {
          this.onopen && this.onopen();
          this.onmessage({ data: JSON.stringify({ kind: "connected" }) });
          this.onmessage({ data: JSON.stringify({ kind: "roster", agents: [${JSON.stringify(OVERLORD)}] }) });
        }, 0);
      }
      close() {}
    };
  `;
}

function makeRouteHandlers(stateRef) {
  const json = (route, body, status = 200) =>
    route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
  // Playwright evaluates context.route in LIFO order: most generic first, most specific last.
  return [
    ["**/api/teams", (route) => json(route, TEAMS)],
    ["**/api/storybook/harbor?*", (route) => {
      if (route.request().method() === "HEAD") return route.fulfill({ status: 200 });
      return json(route, MINI_SNAP);
    }],
    ["**/api/storybook/harbor", (route) => json(route, MINI_SNAP)],
    ["**/api/storybook/harbor/suggestions*", (route) => json(route, { exists: false, suggestions: [], dismissed: [] })],
    ["**/api/storybook/harbor/changes*", (route) => json(route, { first: true, from: null, to: { sha: MINI_SNAP.sha, at: MINI_SNAP.generatedAt, total: 2 }, counts: { new: 0, changed: 0, gone: 0 }, new: [], changed: [], gone: [] })],
    ["**/api/storybook/harbor/marks*", (route) => json(route, { branch: "storybook/review-2026-12-26", exists: false, head: null, pending: 0, marks: [], hasApplyTool: true, applyableCount: 0 })],
    ["**/api/storybook/harbor/vault", (route) => stateRef.onRead
      ? stateRef.onRead(route, json)
      : json(route, withHashes(stateRef.current))],
    ["**/api/storybook/harbor/vault/undo", (route) => {
      stateRef.undone = true;
      stateRef.current = CHANGES_PAYLOAD;
      return json(route, { ok: true, undoneCount: 2, message: "Undid 2 changes on storybook/review-2026-12-26." });
    }],
    ["**/api/storybook/harbor/vault/apply", (route) => {
      if (typeof stateRef.onApply === "function") return stateRef.onApply(route, json);
      stateRef.applied = true;
      stateRef.current = {
        ...EMPTY_PAYLOAD,
        lastApply: { branch: "storybook/review-2026-12-26", beforeHead: "aaa", afterHead: "bbb", committed: "bbb", appliedCount: 2, files: ["data/questlines.json"], appliedIds: ["bram_1", "bram.wary"], at: "2026-12-26T17:31:00.000Z", canUndo: true },
      };
      return json(route, { ok: true, appliedCount: 2, branch: "storybook/review-2026-12-26", canUndo: true, message: "Saved 2 changes for review on storybook/review-2026-12-26. Not in the main game yet." });
    }],
  ];
}

test("Vault read retries back off and keep controls available while a background read is pending", { skip }, async (t) => {
  const stateRef = { current: CHANGES_PAYLOAD };
  const staleRead = Promise.withResolvers();
  let reads = 0;
  stateRef.onRead = async (route, json) => {
    reads++;
    if (reads === 5) {
      await staleRead.promise;
      return json(route, { error: "Outdated read error" }, 503);
    }
    if ([2, 3, 4, 7].includes(reads)) return json(route, { error: "Vault read failed" }, 503);
    return json(route, withHashes(stateRef.current));
  };

  await withBrowserSession(
    { signal: t.signal, chromium: pw.chromium, exe, serve: serveDist },
    async ({ baseUrl, openPage }) => {
      const { page } = await openPage({
        url: `${baseUrl}/?sb=harbor`,
        contextOptions: { viewport: { width: 320, height: 740 }, reducedMotion: "reduce" },
        initScript: makeInitScript("dark") + `
          window.vaultReadOffset = 0;
          window.vaultReadCount = 0;
          const now = Date.now();
          Date.now = () => now + window.vaultReadOffset;
          const originalFetch = window.fetch;
          window.fetch = (url, ...args) => {
            if (String(url).endsWith("/api/storybook/harbor/vault")) window.vaultReadCount++;
            return originalFetch(url, ...args);
          };
        `,
        routeHandlers: makeRouteHandlers(stateRef),
        defaultTimeout: 10_000,
      });
      const refresh = page.getByTestId("sb-vault-refresh");
      const apply = page.getByTestId("sb-vault-apply");
      const error = page.getByTestId("sb-vault-read-error");
      const focusAt = (offset) => page.evaluate((ms) => {
        window.vaultReadOffset = ms;
        window.dispatchEvent(new Event("focus"));
        return window.vaultReadCount;
      }, offset);
      const readResponse = () => page.waitForResponse((r) => r.url().endsWith("/api/storybook/harbor/vault"));

      try {
        await apply.waitFor({ state: "visible" });
        await refresh.click();
        assert.equal(await error.innerText(), "Vault read failed");
        await error.evaluate((el) => { window.firstVaultError = el; });
        assert.equal(await focusAt(4_999), 2);
        const failedRetry = readResponse();
        assert.equal(await focusAt(5_000), 3);
        await (await failedRetry).finished();
        await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
        assert.equal(await error.evaluate((el) => el === window.firstVaultError), true);
        assert.equal(await focusAt(10_000), 3);

        // Refresh bypasses the longer cooldown and a failed manual read starts back at five seconds.
        const manualFailure = readResponse();
        await refresh.click();
        await (await manualFailure).finished();
        await page.waitForFunction(() => document.querySelector('[data-testid="sb-vault-refresh"]').textContent === "Refresh");
        assert.equal(await focusAt(14_999), 4);
        assert.equal(await focusAt(15_000), 5);
        assert.equal(await apply.isEnabled(), true);
        assert.equal(await refresh.isEnabled(), true);

        // A manual read can overtake a pending automatic read. The old response must stay invisible.
        await refresh.click();
        await error.waitFor({ state: "hidden" });
        const staleResponse = readResponse();
        staleRead.resolve();
        await (await staleResponse).finished();
        await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
        assert.equal(await error.count(), 0);
        assert.equal(await focusAt(75_000), 6);

        // A failed post-Apply read gets the first retry delay again. Automatic success clears it.
        await apply.click();
        await error.waitFor({ state: "visible" });
        assert.equal(stateRef.applied, true);
        assert.equal(await focusAt(79_999), 7);
        assert.equal(await focusAt(80_000), 8);
        await error.waitFor({ state: "hidden" });
        await page.getByTestId("sb-vault-undo").waitFor({ state: "visible" });
        assert.equal(await focusAt(140_000), 8);
      } finally {
        staleRead.resolve();
      }
    },
  );
});

test("StorybookVault browser verification: 4 states, 1-click Apply/Undo/Browse, 1920x1080 & 3200x1800", { skip }, async (t) => {
  fs.mkdirSync(SHOTS, { recursive: true });
  const errors = [];
  const stateRef = { current: CHANGES_PAYLOAD, applied: false, undone: false };

  await withBrowserSession(
    { signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist },
    async ({ baseUrl, openPage }) => {
      const { page } = await openPage({
        url: `${baseUrl}/?sb=harbor`,
        contextOptions: { viewport: { width: 1920, height: 1080 }, colorScheme: "dark", reducedMotion: "reduce" },
        initScript: makeInitScript("dark"),
        routeHandlers: makeRouteHandlers(stateRef),
        defaultTimeout: 10_000,
      });
      page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
      page.on("console", (m) => { if (m.type() === "error" && !/favicon|404/i.test(m.text())) errors.push(`console.error: ${m.text()}`); });

      await page.getByTestId("sb-vault-view").waitFor({ state: "visible" });
      await page.getByTestId("sb-vault-group-ready").waitFor({ state: "visible" });
      await page.screenshot({ path: path.join(SHOTS, "vault-changes-1920x1080.png") });

      // Check no horizontal overflow at 1920x1080
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1), false, "overflow at 1920x1080");

      // 3200x1800 check
      await page.setViewportSize({ width: 3200, height: 1800 });
      await page.waitForTimeout(100);
      await page.screenshot({ path: path.join(SHOTS, "vault-changes-3200x1800.png") });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1), false, "overflow at 3200x1800");
      await page.setViewportSize({ width: 1920, height: 1080 });

      // 1-click Apply
      await page.getByTestId("sb-vault-apply").click();
      await page.getByTestId("sb-vault-message").waitFor({ state: "visible" });
      assert.equal(stateRef.applied, true);
      assert.match(await page.getByTestId("sb-vault-message").innerText(), /Not in the main game yet/i);

      // 1-click Undo
      await page.getByTestId("sb-vault-undo").click();
      await page.getByTestId("sb-vault-group-ready").waitFor({ state: "visible" });
      assert.equal(stateRef.undone, true);

      // 1-click Checks & browse -> 1-click back to Vault
      await page.getByTestId("sb-vault-browse").click();
      await page.getByTestId("sb-vault-back").waitFor({ state: "visible" });
      await page.getByTestId("sb-vault-back").click();
      await page.getByTestId("sb-vault-view").waitFor({ state: "visible" });

      // Empty state shot
      stateRef.current = EMPTY_PAYLOAD;
      await page.getByTestId("sb-vault-refresh").click();
      await page.getByTestId("sb-vault-empty").waitFor({ state: "visible" });
      await page.screenshot({ path: path.join(SHOTS, "vault-empty-1920x1080.png") });

      // Conflict state shot
      stateRef.current = CONFLICT_PAYLOAD;
      await page.getByTestId("sb-vault-refresh").click();
      await page.getByTestId("sb-vault-group-conflicts").waitFor({ state: "visible" });
      await page.screenshot({ path: path.join(SHOTS, "vault-conflict-1920x1080.png") });

      // Unreachable state shot
      stateRef.current = UNREACHABLE_PAYLOAD;
      await page.getByTestId("sb-vault-refresh").click();
      await page.getByTestId("sb-vault-unreachable").waitFor({ state: "visible" });
      await page.screenshot({ path: path.join(SHOTS, "vault-unreachable-1920x1080.png") });

      // Light theme check (fresh page)
      stateRef.current = CHANGES_PAYLOAD;
      const { page: lightPage } = await openPage({
        url: `${baseUrl}/?sb=harbor`,
        contextOptions: { viewport: { width: 1920, height: 1080 }, colorScheme: "light", reducedMotion: "reduce" },
        initScript: makeInitScript("light"),
        routeHandlers: makeRouteHandlers(stateRef),
        defaultTimeout: 10_000,
      });
      await lightPage.getByTestId("sb-vault-view").waitFor({ state: "visible" });
      await lightPage.getByTestId("sb-vault-group-ready").waitFor({ state: "visible" });
      await lightPage.screenshot({ path: path.join(SHOTS, "vault-changes-light-1920x1080.png") });
    },
  );
  assert.deepEqual(errors, [], `Browser errors: ${errors.join("\n")}`);
});

test("StorybookVault look fixes 1-7 & L2-L4: sticky Apply, preserved state, word diff, conflicts, unreachable details", { skip }, async (t) => {
  fs.mkdirSync(SHOTS, { recursive: true });
  const errors = [];
  const longParaBase =
    "The harbor bell rang three times across the breakwater while the morning fog still hung low above the wooden slips. " +
    "Along the far pier, a quiet clerk checked the brass lanterns one by one and chalked every crate of dry salt rope onto a damp slate. " +
    "By the time the ferry cleared the outer marker, the tide had already climbed past the iron rings bolted into the seawall. " +
    "Sailors tied their skiffs tighter, coiled extra hemp beneath the canvas awning, and waited for the harbor master to raise the amber flag. " +
    "Down near the fish stalls, nobody spoke above a murmur until the customs skiff drifted out of sight behind the lighthouse bend. " +
    "Every crate that reached the quay before noon would go straight into the north warehouse, locked until the evening ledger was signed. " +
    "Still, the old dockhands watched the northern channel carefully, knowing the courier boat never missed a high tide without good reason. " +
    "When the gulls finally rose in a sharp white cloud above the boathouse roof, the clerk closed the ledger and slipped the brass key away.";
  const longParaNew = longParaBase.replace("a quiet clerk checked", "a quiet dockhand checked");

  const fortyReady = Array.from({ length: 40 }, (_, i) => ({
    id: `bram_${i + 1}`,
    targetId: `bram_${i + 1}.story`,
    kind: "quest_story",
    label: `Bram · Entry ${i + 1}`,
    file: "data/questlines.json",
    relPath: "Characters/Traders/Bram.md",
    line: 10 + i * 5,
    canonical: true,
    source: `Characters/Traders/Bram.md:${10 + i * 5}`,
    baseText: i === 0 ? longParaBase : `Bring ${i + 1} coils of dry rope to the pier.`,
    liveText: i === 0 ? longParaBase : `Bring ${i + 1} coils of dry rope to the pier.`,
    text: i === 0 ? longParaNew : `Bring ${i + 1} coils of braided hemp to the north pier.`,
  }));

  const ONE_CHANGE_PAYLOAD = {
    ...CHANGES_PAYLOAD,
    ready: [CHANGES_PAYLOAD.ready[0]],
    conflicts: [],
    seen: [],
  };
  const FORTY_PAYLOAD = {
    ...CHANGES_PAYLOAD,
    ready: fortyReady,
    conflicts: CONFLICT_PAYLOAD.conflicts,
    seen: [
      { key: "unreadable:Characters/Squad/Nora.md", kind: "unreadable", label: "Could not be read", relPath: "Characters/Squad/Nora.md", detail: "File was locked or unreadable during this read; not treated as deleted.", before: "", after: "" },
      { key: "new_page:Characters/Traders/Bram copy.md", kind: "new_page", label: "New page", relPath: "Characters/Traders/Bram copy.md", detail: "1 edited line of 2 keyed blocks · from Characters/Traders/Bram.md", edits: [{ id: "bram_2", label: "Bram · Lantern Count", before: "Count the red lanterns.", after: "Count the blue lanterns." }] },
    ],
  };

  const stateRef = { current: ONE_CHANGE_PAYLOAD, applied: false, undone: false };

  await withBrowserSession(
    { signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist },
    async ({ baseUrl, openPage }) => {
      const { page } = await openPage({
        url: `${baseUrl}/?sb=harbor`,
        contextOptions: { viewport: { width: 1920, height: 1080 }, colorScheme: "dark", reducedMotion: "reduce" },
        initScript: makeInitScript("dark"),
        routeHandlers: makeRouteHandlers(stateRef),
        defaultTimeout: 10_000,
      });
      page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
      page.on("console", (m) => { if (m.type() === "error" && !/favicon|404/i.test(m.text())) errors.push(`console.error: ${m.text()}`); });

      // 1-change view: no redundant "1 of 1 selected", plain footer with branch in title
      await page.getByTestId("sb-vault-view").waitFor({ state: "visible" });
      assert.equal(await page.getByText("1 of 1 selected").count(), 0, "redundant 1 of 1 selected should be hidden");
      const footText = await page.getByTestId("sb-vault-foot").innerText();
      assert.match(footText, /Goes to a review copy, not the main game yet/);
      assert.ok(!footText.includes("storybook/review-2026-12-26"), "raw branch name must not show inline");
      assert.match(await page.locator(".sb-vault-foot-note").getAttribute("title") ?? "", /storybook\/review-2026-12-26/);
      await page.screenshot({ path: path.join(SHOTS, "vault-1-change-dark-1920x1080.png") });

      // Switch to 40-change payload (bram_1 text changed since ONE_CHANGE_PAYLOAD, so M1 unticks and marks it)
      stateRef.current = FORTY_PAYLOAD;
      await page.getByTestId("sb-vault-refresh").click();
      await page.getByTestId("sb-vault-ready-bram_40").waitFor({ state: "visible" });

      // M1: bram_1 changed text on refresh -> unticked and marked "changed since you looked"; brand-new bram_2..40 stay ticked
      assert.equal(await page.getByTestId("sb-vault-ready-bram_1").locator("input[type=checkbox]").isChecked(), false);
      assert.match(await page.getByTestId("sb-vault-changed-bram_1").innerText(), /changed since you looked/i);
      assert.equal(await page.getByTestId("sb-vault-apply").innerText(), "Apply 39 of 40");
      await page.getByTestId("sb-vault-ready-bram_1").locator("input[type=checkbox]").check();

      // Look 1: Sticky Apply bar visible at bottom of 1920x1080 viewport
      const applyBox = await page.getByTestId("sb-vault-apply").boundingBox();
      assert.ok(applyBox && applyBox.y + applyBox.height <= 1080, `Apply button must be visible inside 1080p viewport, got ${JSON.stringify(applyBox)}`);
      assert.equal(await page.getByTestId("sb-vault-apply").innerText(), "Apply 40 of 40");

      // Look 4: Unpicked conflict note next to Apply
      assert.match(await page.getByTestId("sb-vault-unpicked-note").innerText(), /2 still need a pick/i);

      // Look 3: Word-level diff with <del>/<ins> and Show full toggle
      const firstDiff = page.getByTestId("sb-vault-diff-bram_1");
      assert.match(await firstDiff.locator("del").innerText(), /clerk/);
      assert.match(await firstDiff.locator("ins").innerText(), /dockhand/);
      const toggle = page.getByTestId("sb-vault-diff-bram_1-toggle");
      assert.equal(await toggle.innerText(), "Show full");

      // Look 6: Focus ring offset on Apply button (press Tab so Chromium enters keyboard focus modality)
      await page.keyboard.press("Tab");
      await page.getByTestId("sb-vault-apply").focus();
      const focusStyle = await page.getByTestId("sb-vault-apply").evaluate((el) => {
        const cs = getComputedStyle(el);
        return { focusVisible: el.matches(":focus-visible"), style: cs.outlineStyle, offset: cs.outlineOffset };
      });
      assert.equal(focusStyle.focusVisible, true, "Apply button should match :focus-visible under keyboard focus");
      assert.notEqual(focusStyle.style, "none");
      assert.equal(focusStyle.offset, "2px");

      // Capture 40-change dark 1920x1080 shot (with Apply focused so focus ring is visible too)
      await page.screenshot({ path: path.join(SHOTS, "vault-40-changes-dark-1920x1080.png") });

      // Expand word diff toggle
      await toggle.click();
      assert.equal(await toggle.innerText(), "Show less");
      await toggle.click();

      // Select none / Select all / uncheck 2
      await page.getByTestId("sb-vault-select-none").click();
      assert.equal(await page.getByTestId("sb-vault-apply").innerText(), "Apply 0 of 40");
      await page.getByTestId("sb-vault-select-all").click();
      assert.equal(await page.getByTestId("sb-vault-apply").innerText(), "Apply 40 of 40");
      await page.getByTestId("sb-vault-ready-bram_2").locator("input[type=checkbox]").uncheck();
      await page.getByTestId("sb-vault-ready-bram_3").locator("input[type=checkbox]").uncheck();
      assert.equal(await page.getByTestId("sb-vault-apply").innerText(), "Apply 38 of 40");

      // Pick 1 conflict & collapse Seen group & scroll down
      const threeWayText = await page.getByTestId("sb-vault-conflict-bram_2").innerText();
      assert.match(threeWayText, /Both changed/i);
      assert.match(threeWayText, /Use your note/i);
      assert.match(threeWayText, /Keep what the game says now/i);
      assert.match(threeWayText, /Replaces the game's line with your note\./i);
      assert.match(threeWayText, /Leaves the game as it is\./i);
      await page.getByTestId("sb-vault-conflict-bram_2").locator("input[type=radio]").first().check();
      assert.match(await page.getByTestId("sb-vault-unpicked-note").innerText(), /1 still needs a pick/i);
      await page.getByTestId("sb-vault-toggle-seen").click();
      assert.equal(await page.getByTestId("sb-vault-toggle-seen").getAttribute("aria-expanded"), "false");
      await page.evaluate(() => {
        const el = document.querySelector(".sb-root");
        if (el) el.scrollTop = 600;
      });
      const beforeScroll = await page.evaluate(() => document.querySelector(".sb-root")?.scrollTop ?? 0);
      assert.ok(beforeScroll > 0, "expected scrollTop > 0 before browsing");

      // Look 2: Go Checks & browse -> Back to Vault -> state & scroll preserved.
      // Use DOM click so Playwright doesn't auto-scroll the top header button to scrollTop=0 before firing.
      await page.getByTestId("sb-vault-browse").evaluate((el) => el.click());
      await page.getByTestId("sb-vault-back").waitFor({ state: "visible" });
      await page.getByTestId("sb-vault-back").click();
      await page.getByTestId("sb-vault-view").waitFor({ state: "visible" });
      await page.waitForTimeout(100);
      assert.equal(await page.getByTestId("sb-vault-apply").innerText(), "Apply 39 of 41");
      assert.equal(await page.getByTestId("sb-vault-toggle-seen").getAttribute("aria-expanded"), "false");
      const afterScroll = await page.evaluate(() => document.querySelector(".sb-root")?.scrollTop ?? 0);
      assert.ok(afterScroll >= beforeScroll - 40, `expected scroll preserved (~${beforeScroll}), got ${afterScroll}`);

      // Expand Seen to verify L3 & L4 UI
      await page.getByTestId("sb-vault-toggle-seen").click();
      const seenText = await page.getByTestId("sb-vault-group-seen").innerText();
      assert.match(seenText, /Could not be read/);
      assert.match(seenText, /Count the blue lanterns\./);

      // Look 5: Unreachable banner wording + Details toggle
      stateRef.current = { ...UNREACHABLE_PAYLOAD, cached: false, error: "Connection refused" };
      await page.getByTestId("sb-vault-refresh").click();
      await page.getByTestId("sb-vault-unreachable").waitFor({ state: "visible" });
      const banText = await page.getByTestId("sb-vault-unreachable").innerText();
      assert.match(banText, /Can't reach vault-host\.\s+Nothing can be applied/);
      assert.ok(!banText.includes("Connection refused"), "raw error must be hidden behind Details");
      await page.getByTestId("sb-vault-unreachable-details").click();
      assert.match(await page.getByTestId("sb-vault-unreachable-detail-text").innerText(), /Connection refused/);

      // L2 UI: Undo unavailable reason in plain words
      stateRef.current = {
        ...EMPTY_PAYLOAD,
        lastApply: {
          branch: "storybook/review-2026-12-26",
          beforeHead: "aaa",
          afterHead: "bbb",
          committed: "bbb",
          appliedCount: 1,
          files: ["data/questlines.json"],
          appliedIds: ["bram_1"],
          at: "2026-12-26T17:31:00.000Z",
          canUndo: false,
          undoUnavailableReason: "Undo isn't available because someone else committed on the review branch after your Apply.",
        },
      };
      await page.getByTestId("sb-vault-refresh").click();
      await page.getByTestId("sb-vault-undo-unavailable").waitFor({ state: "visible" });
      assert.match(await page.getByTestId("sb-vault-undo-unavailable").innerText(), /someone else committed/i);
    },
  );
  assert.deepEqual(errors, [], `Browser errors: ${errors.join("\n")}`);
});

test("Storybook guide waits for a slow vault lookup before deciding to open", { skip }, async (t) => {
  await withBrowserSession(
    { signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist },
    async ({ baseUrl, openPage }) => {
      for (const configured of [true, false]) {
        const stateRef = { current: configured ? EMPTY_PAYLOAD : { configured: false } };
        const { promise: vaultReply, resolve: releaseVault } = Promise.withResolvers();
        const { page } = await openPage({
          url: `${baseUrl}/?sb=harbor`,
          contextOptions: { viewport: { width: configured ? 1920 : 320, height: configured ? 1080 : 740 }, reducedMotion: "reduce" },
          initScript: makeInitScript(),
          routeHandlers: [
            ...makeRouteHandlers(stateRef),
            ["**/api/storybook/harbor/vault", async (route) => {
              await vaultReply;
              await route.fallback();
            }],
          ],
          defaultTimeout: 10_000,
        });
        const guide = page.getByTestId("sb-guide-back");
        try {
          await page.getByTestId("sb-guide-btn").waitFor({ state: "visible" });
          // Give the snapshot render and its effects time to paint while the vault route is held.
          await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
          assert.equal(await guide.count(), 0, "guide opened while vault lookup was pending");
        } finally {
          releaseVault();
        }
        if (configured) {
          await page.getByTestId("sb-vault-view").waitFor({ state: "visible" });
          assert.equal(await guide.count(), 0);
        } else {
          await guide.waitFor({ state: "visible" });
        }
      }
    },
  );
});

test("StorybookVault 409 stale-apply flow: sends hashes, refreshes, unticks and marks changed items, drops stale picks, keeps new ticked", { skip }, async (t) => {
  const shots = fs.mkdtempSync(path.join(os.tmpdir(), "sb-vault-409-"));
  t.after(() => fs.rmSync(shots, { recursive: true, force: true }));
  const errors = [];
  let applyBody = null;
  const stateRef = {
    current: {
      ...CHANGES_PAYLOAD,
      conflicts: CONFLICT_PAYLOAD.conflicts,
    },
    onApply(route, json) {
      applyBody = JSON.parse(route.request().postData() || "{}");
      // Vault moved while owner was looking: bram_1 changed, bram_new appeared, dup conflict option changed
      stateRef.current = {
        ...CHANGES_PAYLOAD,
        ready: [
          { ...CHANGES_PAYLOAD.ready[0], text: "Bring FIFTEEN coils of dry salt rope after dusk." },
          CHANGES_PAYLOAD.ready[1],
          { id: "bram_new", targetId: "bram_new.story", kind: "quest_story", label: "Bram · Brand New Line", file: "data/questlines.json", relPath: "Characters/Traders/Bram.md", line: 50, canonical: true, source: "Characters/Traders/Bram.md:50", baseText: "Old new line.", liveText: "Old new line.", text: "Brand new vault edit." },
        ],
        conflicts: [
          {
            ...CONFLICT_PAYLOAD.conflicts[0],
            options: [
              { ...CONFLICT_PAYLOAD.conflicts[0].options[0], text: "Changed option text unseen." },
              CONFLICT_PAYLOAD.conflicts[0].options[1],
            ],
          },
          CONFLICT_PAYLOAD.conflicts[1],
        ],
      };
      return json(route, {
        error: "The page changed while you were looking (Bram · Salt Rope). Nothing was applied.",
        code: "vault_mismatch",
        changedIds: ["bram_1"],
        changedItems: [{ id: "bram_1", label: "Bram · Salt Rope", reason: "changed since you looked" }],
      }, 409);
    },
  };

  await withBrowserSession(
    { signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist },
    async ({ baseUrl, openPage }) => {
      const { page } = await openPage({
        url: `${baseUrl}/?sb=harbor`,
        contextOptions: { viewport: { width: 1920, height: 1080 }, colorScheme: "dark", reducedMotion: "reduce" },
        initScript: makeInitScript("dark"),
        routeHandlers: makeRouteHandlers(stateRef),
        defaultTimeout: 10_000,
      });
      page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
      page.on("console", (m) => { if (m.type() === "error" && !/favicon|404|409/i.test(m.text())) errors.push(`console.error: ${m.text()}`); });

      await page.getByTestId("sb-vault-view").waitFor({ state: "visible" });
      await page.getByTestId("sb-vault-conflict-bram_1").locator("input[type=radio]").first().check();
      const [response] = await Promise.all([
        page.waitForResponse((r) => r.url().endsWith("/vault/apply") && r.request().method() === "POST"),
        page.getByTestId("sb-vault-apply").click(),
      ]);
      assert.equal(response.status(), 409);

      // Plain-words banner explaining nothing was applied
      await page.getByTestId("sb-vault-message").waitFor({ state: "visible" });
      assert.match(await page.getByTestId("sb-vault-message").innerText(), /changed while you were looking/i);

      // Client sent before/after hashes for ready items and option/base/live hashes for the duplicate pick.
      assert.ok(applyBody?.expected?.bram_1?.beforeHash, "expected beforeHash sent for bram_1");
      assert.ok(applyBody?.expected?.bram_1?.afterHash, "expected afterHash sent for bram_1");
      assert.ok(applyBody?.picks?.bram_1?.hash, "expected option hash sent for duplicate pick");
      assert.ok(applyBody?.picks?.bram_1?.baseHash, "expected baseHash sent for duplicate pick");
      assert.equal(applyBody?.picks?.bram_1?.liveHash, h(CONFLICT_PAYLOAD.conflicts[0].liveText));

      // After refresh: bram_1 is unticked and marked "changed since you looked"
      await page.getByTestId("sb-vault-changed-bram_1").waitFor({ state: "visible" });
      assert.equal(await page.getByTestId("sb-vault-ready-bram_1").locator("input[type=checkbox]").isChecked(), false);
      assert.match(await page.getByTestId("sb-vault-changed-bram_1").innerText(), /changed since you looked/i);

      // Unchanged bram.wary stays ticked and unmarked
      assert.equal(await page.getByTestId("sb-vault-ready-bram.wary").locator("input[type=checkbox]").isChecked(), true);
      assert.equal(await page.getByTestId("sb-vault-changed-bram.wary").count(), 0);

      // Brand-new bram_new stays ticked by default
      await page.getByTestId("sb-vault-ready-bram_new").waitFor({ state: "visible" });
      assert.equal(await page.getByTestId("sb-vault-ready-bram_new").locator("input[type=checkbox]").isChecked(), true);

      // Duplicate pick on bram_1 was dropped because its option text changed
      assert.equal(await page.getByTestId("sb-vault-conflict-bram_1").locator("input[type=radio]:checked").count(), 0);
      assert.match(await page.getByTestId("sb-vault-conflict-changed-bram_1").innerText(), /changed since you looked/i);
      await page.screenshot({ path: path.join(shots, "vault-stale-apply-1920x1080.png") });
    },
  );
  assert.deepEqual(errors, [], `Browser errors: ${errors.join("\n")}`);
});

test("L2: vault Comparing with line and Older marks needing a look group, plus Review page stale marks (desktop & phone)", { skip }, async (t) => {
  fs.mkdirSync(SHOTS, { recursive: true });
  const errors = [];
  const staleMarks = [
    {
      key: "d\u0000data/questlines.json\u0000[\"questlines\",\"bram\",\"steps\",0,\"story\"]",
      id: "bram_1",
      file: "data/questlines.json",
      line: "15",
      data_path: "[\"questlines\",\"bram\",\"steps\",0,\"story\"]",
      where_seen: "",
      status: "NEEDS-REWRITE",
      note: "Shorten the opening clause",
      contracts: {},
      rewrite: "",
      oldText: "Bring thirty coils of dry salt rope to the slipway.",
      newText: "Bring thirty dry coils to the slipway before dusk.",
      reason: "text-changed",
      sourceBranch: "storybook/review-2026-12-20",
    },
    {
      key: "applied\u0000storybook/review-2026-12-20\u0000data/trader_relations.json",
      id: "trader_relations.json",
      file: "data/trader_relations.json",
      line: "",
      data_path: "",
      where_seen: "",
      status: "APPLIED",
      note: "Check whether this edit from the older review is already in the latest game.",
      contracts: {},
      rewrite: "",
      oldText: null,
      newText: null,
      reason: "edit-needs-look",
      sourceBranch: "storybook/review-2026-12-20",
    },
  ];
  const stateRef = {
    current: {
      ...CHANGES_PAYLOAD,
      gameRef: "origin/main",
      compareKind: "main-plus-carry",
      compareSummary: "Latest game (carrying 1 open mark, 2 needing a look from an older review)",
      behindMain: 12,
      staleMarks,
      sourceReviewBranch: "storybook/review-2026-12-20",
    },
  };
  let marksStale = [...staleMarks];
  const json = (route, body, status = 200) =>
    route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });

  await withBrowserSession(
    { signal: t.signal, workTimeoutMs: 120_000, chromium: pw.chromium, exe, serve: serveDist },
    async ({ baseUrl, openPage }) => {
      const { page } = await openPage({
        url: `${baseUrl}/?sb=harbor`,
        contextOptions: { viewport: { width: 1920, height: 1080 }, colorScheme: "dark", reducedMotion: "reduce" },
        initScript: makeInitScript("dark"),
        routeHandlers: [
          ...makeRouteHandlers(stateRef),
          ["**/api/storybook/harbor/marks", (route) => json(route, {
            branch: "storybook/review-2026-12-26",
            exists: true,
            head: "abc1234",
            pending: 0,
            marks: [],
            hasApplyTool: true,
            applyableCount: 0,
            staleMarks: marksStale,
            behindMain: 0,
            compareKind: "open-review",
          })],
          ["**/api/storybook/harbor/marks/dismiss-stale", (route) => {
            const body = JSON.parse(route.request().postData() || "{}");
            marksStale = marksStale.filter((m) => !(m.sourceBranch === body.sourceBranch && m.key === body.key));
            stateRef.current = { ...stateRef.current, staleMarks: marksStale };
            return json(route, { ok: true, staleMarks: marksStale });
          }],
        ],
        defaultTimeout: 10_000,
      });
      page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
      page.on("console", (m) => { if (m.type() === "error" && !/favicon|404/i.test(m.text())) errors.push(`console.error: ${m.text()}`); });

      // Vault page: Comparing with line + Older marks needing a look group
      await page.getByTestId("sb-vault-view").waitFor({ state: "visible" });
      const subtitleText = await page.getByTestId("sb-vault-subtitle").innerText();
      assert.match(subtitleText, /Comparing with:\s*Latest game/i);
      await page.getByTestId("sb-vault-group-stale-marks").waitFor({ state: "visible" });
      assert.equal(await page.getByTestId("sb-vault-stale-mark-row").count(), 2);
      assert.match(await page.getByTestId("sb-vault-group-stale-marks").innerText(), /Older marks needing a look/i);
      assert.match(await page.getByTestId("sb-vault-group-stale-marks").innerText(), /also changed in the latest game/i);

      // Navigate to Review page -> verify Older marks needing a look shows there too
      await page.getByTestId("sb-vault-browse").click();
      await page.getByTestId("sb-tab-review").click();
      await page.getByTestId("sb-stale-marks").waitFor({ state: "visible" });
      assert.equal(await page.getByTestId("sb-stale-mark-row").count(), 2);
      assert.match(await page.getByTestId("sb-stale-marks").innerText(), /Older marks needing a look/i);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1), false, "no overflow desktop review page");
      await page.screenshot({ path: path.join(SHOTS, "review-stale-marks-desktop.png") });

      // Phone screenshot
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(150);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1), false, "no overflow phone review page");
      await page.screenshot({ path: path.join(SHOTS, "review-stale-marks-phone.png") });

      // Dismiss one mark -> count drops to 1
      await page.getByTestId("sb-stale-mark-dismiss").first().click();
      await page.waitForFunction(() => document.querySelectorAll('[data-testid="sb-stale-mark-row"]').length === 1);
    },
  );
  assert.deepEqual(errors, [], `Browser errors: ${errors.join("\n")}`);
});
