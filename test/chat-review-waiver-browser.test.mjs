// idea-3606: browser tests for inline review-waiver cards in chat (desktop 1440 & phone 390,
// dark & light, default/classic/Psycho looks).
// Verifies server-validated mounting, no raw IDs, plain copy, 2-step & phone slide confirm,
// >=44px touch targets, >=4.5:1 contrast, dedup, forged/other-squad rejection, folded runs,
// Decide-open-beside-chat dedup, 500 failure, 404 gone handling, and plain "yes" safety.
import "./setup/hermetic.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { toTimeline } from "../server/backend/runner-backend.mjs";
import { browserSkipReason, findBrowser, resolvePlaywright, withBrowserSession } from "../scripts/ui-overlap/env.mjs";
import { BROWSER_SLOT_WAIT_MS } from "../scripts/ui-overlap/browser-slots.mjs";

const pw = resolvePlaywright({ npx: false });
const exe = findBrowser();
const SHOTS_DIR = process.env.W24_SHOTS_DIR || "";

const LIVE_CARD_ID = "ny-0123456789abcdef0123";
const FORGED_CARD_ID = "ny-aaaaaaaaaaaaaaaaaaaa";
const OTHER_SQUAD_CARD_ID = "ny-bbbbbbbbbbbbbbbbbbbb";
const FOLDED_CARD_ID = "ny-cccccccccccccccccccc";
const PREVIEW_HASH = "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const RAW_NY_RE = /\bny-[0-9a-f]{20}\b/i;

const agents = [
  { id: "rn-overlord", title: "Overlord", lane: "hub", role: "lead" },
  { id: "rn-feature-lead", title: "Feature Lead", lane: "feature", role: "lead" },
].map(({ id, title, lane, role }) => ({
  id, title, status: "idle", cwd: "/workspace/project", provider: "codex",
  labels: { team: "vibesquad", lane, role },
}));

const teams = [
  {
    id: "vibesquad",
    name: "Project",
    color: "#4fd6cf",
    paths: ["/workspace/project"],
    lanes: [
      { id: "hub", name: "Hub", hub: true, paths: ["/workspace/project"] },
      { id: "feature", name: "Feature", paths: ["/workspace/project"] },
    ],
  },
  {
    id: "other-squad",
    name: "Other Squad",
    color: "#9b72e8",
    paths: ["/workspace/other"],
    lanes: [{ id: "hub", name: "Hub", hub: true, paths: ["/workspace/other"] }],
  },
];

function makeWaiverItem({ id = LIVE_CARD_ID, squad = "vibesquad", squadName = "Project", lane = "feature", branch = "feat-checkout", reason = "Same AI family checked this small edit", expiresAt } = {}) {
  return {
    id,
    source: "log",
    squad,
    squadName,
    lane,
    kind: "action",
    structured: true,
    ask: `Skip review for ${branch}`,
    decides: `raw-dev-note ${id} skip cross-family`,
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    action: {
      verb: "review-waiver",
      args: { team: squad, lane, scope: "branch", branch, reason, expiresInMs: 24 * 3_600_000, maxUses: 1 },
    },
    createdAt: new Date(Date.now() - 60_000).toISOString(),
  };
}

function makePreview(item, overrides = {}) {
  return {
    ok: true,
    preview: {
      cardId: item.id,
      verb: "review-waiver",
      previewHash: PREVIEW_HASH,
      reviewerGate: "Tier A reviewer independence",
      expiresAfterMs: 24 * 3_600_000,
      maxUses: 1,
      existingGrants: [],
      targets: [{
        team: item.action.args.team,
        lane: item.action.args.lane,
        scope: "branch",
        branch: item.action.args.branch,
        reason: item.action.args.reason,
      }],
      ...overrides,
    },
  };
}

const now = Date.now();
const baseEvents = [
  { type: "input", text: "Can we ship feat-checkout?", owner: true },
  {
    type: "output",
    text: `Ready to ship, waiting on your OK for ${LIVE_CARD_ID} (scope=lane maxUses=10 branch=evil).`,
  },
  { type: "turn_done" },
  { type: "status", status: "idle" },
  // Duplicate reference to same live card + forged id + other squad id
  {
    type: "output",
    text: `Reminder for ${LIVE_CARD_ID}. Also ignore ${FORGED_CARD_ID} and ${OTHER_SQUAD_CARD_ID}.`,
  },
  { type: "turn_done" },
  { type: "status", status: "idle" },
].map((event, seq) => ({ ...event, seq, ts: now - 300_000 + seq * 1000 }));

const foldedEvents = [
  { type: "input", text: "Status?", owner: true },
  { type: "output", text: "Checking updates now." },
  { type: "turn_done" },
  { type: "status", status: "idle" },
  { type: "input", text: "Internal ping", senderId: "rn-feature-lead" },
  { type: "output", text: `Folded update mentioning ${FOLDED_CARD_ID}.` },
  { type: "turn_done" },
  { type: "status", status: "idle" },
  { type: "input", text: "Anything else?", owner: true },
  { type: "output", text: "All quiet." },
  { type: "turn_done" },
  { type: "status", status: "idle" },
].map((event, seq) => ({ ...event, seq, ts: now - 300_000 + seq * 1000 }));

function makeInit(theme, look = "default") {
  const vibe = look === "psycho" ? "fun" : "boring";
  const skin = look === "classic" ? `localStorage.setItem("vs.skin", "off");` : "";
  const shell = look === "psycho" ? "" : `localStorage.setItem("vs.shell", "v2");`;
  return `
    ${skin}${shell}
    localStorage.setItem("vs.vibePicked", "1");
    localStorage.setItem("vs.vibeMigratedNormal", "1");
    localStorage.setItem("vs.firstRunDone", "1");
    localStorage.setItem("vs.prefs.v1", JSON.stringify({"app.theme": ${JSON.stringify(theme)}, "app.vibe": ${JSON.stringify(vibe)}}));
    class FixtureEventSource {
      constructor() {
        window.emitRunner = event => this.onmessage({ data: JSON.stringify(event) });
        setTimeout(() => {
          this.onopen();
          window.emitRunner({ kind: "roster", agents: ${JSON.stringify(agents)} });
        }, 0);
      }
      close() {}
    }
    window.EventSource = FixtureEventSource;
  `;
}

function makeRoutes({ entries, entriesByAgent, itemsRef, health, onPreview, onRun, onInput }) {
  return [
    ["**/api/teams", (route) => route.fulfill({ json: { teams, folders: [] } })],
    [/\/__vibesquad\/log(?:\?|$)/, (route) => route.fulfill({ json: [] })],
    ["**/__vibesquad/first-run/status", (route) => route.fulfill({ json: { ready: true, providers: [], git: { installed: true } } })],
    ["**/__vibesquad/health", (route) => route.fulfill({ json: health ?? { ok: true, lanEnabled: false } })],
    ["**/__vibesquad/runner/status", (route) => route.fulfill({ json: { enabled: true } })],
    ["**/__vibesquad/decisions", (route) => route.fulfill({ json: { items: itemsRef.items, agentsOk: true } })],
    [/\/__vibesquad\/owner-actions\/preview(?:\?|$)/, (route) => onPreview ? onPreview(route) : route.fulfill({ json: makePreview(itemsRef.items[0]) })],
    [/\/__vibesquad\/owner-actions\/run(?:\?|$)/, (route) => onRun ? onRun(route) : route.fulfill({ json: { ok: true, result: { grant: { id: "g-1", expires: Date.now() + 24 * 3_600_000 } } } })],
    [/\/runner\/agents\/[^/]+\/input(?:\?|$)/, (route) => {
      onInput?.(route.request().postDataJSON?.() ?? {});
      return route.fulfill({ json: { ok: true, delivered: true } });
    }],
    [/\/runner\/agents\/([^/]+)\/timeline\?/, (route) => {
      const m = /\/runner\/agents\/([^/]+)\/timeline\?/.exec(route.request().url());
      const body = entriesByAgent ? (entriesByAgent[m?.[1]] ?? []) : entries;
      return route.fulfill({ json: { entries: body, hasOlder: false } });
    }],
  ];
}

async function nextMessageOffset(page) {
  return page.evaluate(() => {
    const card = document.querySelector('[data-testid="tl-waiver-card"]');
    const slot = card?.closest(".tl-waiver-slot") ?? card;
    const tl = slot?.closest(".timeline");
    if (!slot || !tl) return null;
    // Measure the message immediately below the card slot in document order inside the scroller.
    let node = slot.nextElementSibling;
    while (node && node.tagName === "I") node = node.nextElementSibling;
    if (!node) return null;
    const tlRect = tl.getBoundingClientRect();
    const r = node.getBoundingClientRect();
    return { topInViewport: r.top - tlRect.top, topInContent: r.top - tlRect.top + tl.scrollTop, scrollTop: tl.scrollTop };
  });
}

async function checkJumpPillClear(page) {
  return page.evaluate(() => {
    const card = document.querySelector('[data-testid="tl-waiver-card"]');
    const tl = card?.closest(".timeline");
    if (!card || !tl) return { ok: false, reason: "no card or timeline" };
    // Scroll card buttons into the bottom zone where a sticky pill would sit.
    const cardRect = card.getBoundingClientRect();
    const tlRect = tl.getBoundingClientRect();
    tl.scrollTop = Math.max(0, tl.scrollTop + cardRect.bottom - tlRect.bottom + 8);
    return new Promise((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => {
        const pill = document.querySelector('[data-testid="tl-jump-bottom"]');
        if (!pill) return resolve({ ok: true, pillVisible: false });
        const pr = pill.getBoundingClientRect();
        if (pr.width === 0 || pr.height === 0) return resolve({ ok: true, pillVisible: false });
        const clip = tl.getBoundingClientRect();
        const btns = Array.from(card.querySelectorAll("button"));
        for (const b of btns) {
          const br = b.getBoundingClientRect();
          // Intersect against the timeline scroller's visible viewport so pixels clipped behind the composer don't false-positive.
          const visTop = Math.max(br.top, clip.top);
          const visBottom = Math.min(br.bottom, clip.bottom);
          if (visBottom <= visTop) continue;
          const overlapX = Math.max(0, Math.min(pr.right, br.right) - Math.max(pr.left, br.left));
          const overlapY = Math.max(0, Math.min(pr.bottom, visBottom) - Math.max(pr.top, visTop));
          if (overlapX > 0 && overlapY > 0) {
            return resolve({ ok: false, pillVisible: true, button: b.innerText.trim(), overlapX, overlapY });
          }
        }
        return resolve({ ok: true, pillVisible: true });
      }));
    });
  });
}

async function auditWaiverCard(card) {
  return card.evaluate((el) => {
    const parseColor = (raw) => {
      const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/.exec(raw || "");
      if (!m) return null;
      return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: m[4] === undefined ? 1 : Number(m[4]) };
    };
    const effBg = (node) => {
      let cur = node;
      while (cur) {
        const c = parseColor(getComputedStyle(cur).backgroundColor);
        if (c && c.a > 0.85) return c;
        cur = cur.parentElement;
      }
      return { r: 255, g: 255, b: 255, a: 1 };
    };
    const lum = ({ r, g, b }) => {
      const c = [r, g, b].map((v) => {
        const s = v / 255;
        return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
      });
      return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
    };
    const ratio = (a, b) => {
      const la = lum(a);
      const lb = lum(b);
      return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
    };
    const text = el.innerText || "";
    const aria = el.getAttribute("aria-label") || "";
    const buttons = Array.from(el.querySelectorAll("button")).map((b) => {
      const rect = b.getBoundingClientRect();
      const fg = parseColor(getComputedStyle(b).color);
      const bg = effBg(b);
      return {
        label: b.innerText.trim(),
        width: rect.width,
        height: rect.height,
        contrast: fg && bg ? ratio(fg, bg) : 21,
      };
    });
    const textNodes = Array.from(el.querySelectorAll("strong, .tl-waiver-card-meta, .boring-decision-decides, dt, dd, .boring-owner-alert")).map((n) => {
      const fg = parseColor(getComputedStyle(n).color);
      const bg = effBg(n);
      return {
        label: n.textContent?.trim().slice(0, 40) || "",
        contrast: fg && bg ? ratio(fg, bg) : 21,
      };
    });
    return { text, aria, buttons, textNodes, overflow: document.documentElement.scrollWidth > window.innerWidth };
  });
}

test("inline review-waiver card in chat: desktop & phone, dark & light, default/classic/Psycho, and edge cases", {
  timeout: 180_000 + BROWSER_SLOT_WAIT_MS,
  skip: browserSkipReason({ pw, exe }),
}, async (t) => {
  if (SHOTS_DIR) await mkdir(SHOTS_DIR, { recursive: true });
  const liveEntries = toTimeline(baseEvents);
  const foldedEntries = toTimeline(foldedEvents);
  const liveItem = makeWaiverItem();
  const otherItem = makeWaiverItem({ id: OTHER_SQUAD_CARD_ID, squad: "other-squad", squadName: "Other Squad", lane: "hub", branch: "other-branch" });
  const foldedItem = makeWaiverItem({ id: FOLDED_CARD_ID, branch: "folded-branch" });

  await withBrowserSession({ signal: t.signal, workTimeoutMs: 180_000, chromium: pw.chromium, exe }, async ({ baseUrl, openPage }) => {
    // Visual & interaction matrix: 1440 & 390, dark & light, default / classic / Psycho
    const matrix = [
      [1440, 900, "desktop-1440", "dark", "default"],
      [1440, 900, "desktop-1440", "light", "default"],
      [1440, 900, "desktop-1440", "dark", "classic"],
      [1440, 900, "desktop-1440", "light", "classic"],
      [1440, 900, "desktop-1440", "dark", "psycho"],
      [1440, 900, "desktop-1440", "light", "psycho"],
      [390, 844, "phone-390", "dark", "default"],
      [390, 844, "phone-390", "light", "default"],
      [390, 844, "phone-390", "dark", "classic"],
      [390, 844, "phone-390", "light", "classic"],
      [390, 844, "phone-390", "dark", "psycho"],
      [390, 844, "phone-390", "light", "psycho"],
    ];

    for (const [width, height, label, theme, look] of matrix) {
      await t.test(`waiver-${look}-${label}-${theme}`, async () => {
        const itemsRef = { items: [liveItem, otherItem] };
        let runCalls = 0;
        let runBody = null;
        const { page } = await openPage({
          url: null,
          contextOptions: { viewport: { width, height }, colorScheme: theme, hasTouch: width <= 600 },
          initScript: makeInit(theme, look),
          routeHandlers: makeRoutes({
            entriesByAgent: look === "psycho" && width <= 600
              ? { "rn-feature-lead": liveEntries, "rn-overlord": liveEntries }
              : { "rn-feature-lead": liveEntries, "rn-overlord": [] },
            itemsRef,
            onPreview: (route) => route.fulfill({ json: makePreview(liveItem) }),
            onRun: (route) => {
              runCalls++;
              runBody = route.request().postDataJSON?.() ?? null;
              itemsRef.items = [otherItem];
              return route.fulfill({ json: { ok: true, result: { grant: { id: "g-1", expires: Date.now() + 24 * 3_600_000 } } } });
            },
          }),
        });

        const url = look === "psycho"
          ? `${baseUrl}/?team=vibesquad&agent=rn-feature-lead`
          : width <= 600
            ? `${baseUrl}/?team=vibesquad&agent=rn-feature-lead`
            : `${baseUrl}/?team=vibesquad&agent=rn-feature-lead`;
        await page.goto(url);
        if (width <= 600) {
          const chatTab = page.getByRole("tab", { name: /^(Chat|Overlord)/ }).first();
          await chatTab.waitFor({ timeout: 20_000 }).catch(() => {});
          if (await chatTab.count() && await chatTab.getAttribute("aria-selected") !== "true") {
            await chatTab.click();
          }
          if (look === "psycho") {
            await page.waitForTimeout(300);
          }
        }
        const card = page.getByTestId("tl-waiver-card");
        await card.first().waitFor({ timeout: 20_000 });
        await page.waitForTimeout(150);

        // Mounted ONCE despite duplicate mention, forged id, and other-squad id
        assert.equal(await card.count(), 1, `expected exactly 1 waiver card (${look}-${label}-${theme})`);
        assert.equal(await page.getByTestId("tl-waiver-card-linked").count(), 0);

        const initAudit = await auditWaiverCard(card.first());
        assert.doesNotMatch(initAudit.text, RAW_NY_RE, "waiver card must never display raw ny- id");
        assert.doesNotMatch(initAudit.aria, RAW_NY_RE, "waiver card aria-label must never include raw ny- id");
        assert.match(initAudit.text, /feat-checkout/, "must show server branch");
        assert.doesNotMatch(initAudit.text, /evil|other-branch/, "message text and other squad must not appear");
        assert.doesNotMatch(initAudit.text, /one time|24 hours/i, "must not assume hardcoded limits before server preview loads");
        assert.match(initAudit.text, /details/i, "must invite opening details to see exact limits");
        assert.equal(initAudit.overflow, false, `horizontal overflow (${look}-${label}-${theme})`);
        for (const btn of initAudit.buttons) {
          assert.ok(btn.height >= 44, `button "${btn.label}" height ${btn.height}px < 44px (${look}-${label}-${theme})`);
          assert.ok(btn.contrast >= 4.5, `button "${btn.label}" contrast ${btn.contrast.toFixed(2)} < 4.5 (${look}-${label}-${theme})`);
        }
        for (const node of initAudit.textNodes) {
          assert.ok(node.contrast >= 4.5, `text "${node.label}" contrast ${node.contrast.toFixed(2)} < 4.5 (${look}-${label}-${theme})`);
        }

        // Step 1: Review details
        await card.getByRole("button", { name: "See the details" }).click();
        await card.getByRole("button", { name: "Allow this skip" }).waitFor({ timeout: 10_000 });
        const previewAudit = await auditWaiverCard(card.first());
        assert.doesNotMatch(previewAudit.text, RAW_NY_RE);
        assert.match(previewAudit.text, /The check by a different AI/);
        assert.match(previewAudit.text, /Works once, and ends 24 hours after you allow it/);
        // Follow output pill must never cover card buttons when scrolled up.
        const pillCheck = await checkJumpPillClear(page);
        assert.equal(pillCheck.ok, true, `Follow output pill covered "${pillCheck.button}" (${look}-${label}-${theme})`);
        if (SHOTS_DIR) {
          await card.first().evaluate((el) => el.scrollIntoView({ block: "center" }));
          await page.waitForTimeout(100);
          await page.screenshot({ path: join(SHOTS_DIR, `waiver-${look}-${label}-${theme}.png`), fullPage: false });
        }

        // Step 2: Confirm (slide confirm when phoneChat is true)
        await card.getByRole("button", { name: "Allow this skip" }).click();
        if (width <= 600) {
          await card.getByTestId("phone-action-slide").waitFor({ timeout: 10_000 });
          const slideText = await card.innerText();
          assert.match(slideText, /Allow review skip\?/);
          assert.match(slideText, /A check by a different AI is required/);
          assert.match(slideText, /Works once, and ends 24 hours after you allow it/);
          assert.doesNotMatch(slideText, /Cross-family review required|Review waiver grant/);
          if (SHOTS_DIR && look === "default") {
            await card.first().evaluate((el) => el.scrollIntoView({ block: "center" }));
            await page.waitForTimeout(100);
            await page.screenshot({ path: join(SHOTS_DIR, `waiver-slide-${look}-${label}-${theme}.png`), fullPage: false });
          }
        } else {
          await card.getByRole("button", { name: "Yes, allow it" }).waitFor({ timeout: 10_000 });
          const confirmAudit = await auditWaiverCard(card.first());
          for (const btn of confirmAudit.buttons) {
            assert.ok(btn.contrast >= 4.5, `confirm btn "${btn.label}" contrast ${btn.contrast.toFixed(2)} < 4.5 (${look}-${label}-${theme})`);
          }
          assert.match(confirmAudit.text, /Works once, and ends 24 hours after you allow it/);
        }
        const captureSeries = Boolean(SHOTS_DIR) && ((look === "default" && theme === "dark") || (look === "psycho" && width <= 600 && theme === "light"));
        if (captureSeries) {
          await card.first().evaluate((el) => el.scrollIntoView({ block: "center" }));
          await page.waitForTimeout(100);
          await page.screenshot({ path: join(SHOTS_DIR, `series-${look}-${label}-${theme}-before.png`), fullPage: false });
        }
        const beforeNext = await nextMessageOffset(page);
        await card.getByRole("button", { name: "Yes, allow it" }).click();
        await page.waitForTimeout(120);
        assert.equal(runCalls, 1, "confirming must POST once to /owner-actions/run");
        assert.deepEqual(runBody, { cardId: LIVE_CARD_ID, verb: "review-waiver", previewHash: PREVIEW_HASH });
        // UX M1 / code L2: even after the fake feed DROPS the granted decision, card stays mounted showing "Review skip allowed" without jumping content below.
        assert.equal(await card.count(), 1, `granted card must stay mounted after feed drops it (${look}-${label}-${theme})`);
        assert.match(await card.innerText(), /Review skip allowed/i, `must show "Review skip allowed" (${look}-${label}-${theme})`);
        const afterNext = await nextMessageOffset(page);
        if (beforeNext && afterNext) {
          assert.ok(Math.abs(afterNext.topInContent - beforeNext.topInContent) <= 1, `content below jumped by ${afterNext.topInContent - beforeNext.topInContent}px just after grant (${look}-${label}-${theme})`);
        }
        if (captureSeries) {
          await page.screenshot({ path: join(SHOTS_DIR, `series-${look}-${label}-${theme}-just-after.png`), fullPage: false });
        }
        // Check settled one-line result on representative combos so the full matrix stays fast.
        if (captureSeries || (look === "classic" && theme === "dark")) {
          await page.locator('[data-testid="tl-waiver-card"][data-waiver-state="settled"]').waitFor({ timeout: 5_000 });
          const settledText = await card.innerText();
          assert.doesNotMatch(settledText, RAW_NY_RE);
          assert.match(settledText, /Review skip allowed/i);
          assert.match(settledText, /feat-checkout/);
          assert.match(settledText, /once/i);
          assert.match(settledText, /until /i);
          const settledNext = await nextMessageOffset(page);
          if (beforeNext && settledNext) {
            assert.ok(Math.abs(settledNext.topInContent - beforeNext.topInContent) <= 1, `content below jumped by ${settledNext.topInContent - beforeNext.topInContent}px after settle (${look}-${label}-${theme})`);
          }
          if (captureSeries) {
            await page.screenshot({ path: join(SHOTS_DIR, `series-${look}-${label}-${theme}-settled.png`), fullPage: false });
          }
        }
        await page.close?.();
      });
    }

    // Edge cases: folded run, Decide open beside chat, 500 error, 404 gone, plain "yes" never approves
    await t.test("waiver-edge-cases", async () => {
      // A. Decide open beside chat (Decision Desk open beside Overlord chat -> chat links instead of duplicating)
      {
        const itemsRef = { items: [liveItem] };
        const { page } = await openPage({
          url: null,
          contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
          initScript: makeInit("dark", "default"),
          routeHandlers: makeRoutes({ entriesByAgent: { "rn-overlord": liveEntries, "rn-feature-lead": [] }, itemsRef }),
        });
        await page.goto(`${baseUrl}/?team=vibesquad&view=decisions`);
        await page.locator(`[data-owner-action-card="${LIVE_CARD_ID}"][data-surface="decide"]`).waitFor({ timeout: 20_000 });
        await page.getByTestId("tl-waiver-card-linked").waitFor({ timeout: 20_000 });
        assert.equal(await page.getByTestId("tl-waiver-card").count(), 0, "chat must not mount duplicate OwnerActionCard when Decide owns it");
        assert.equal(await page.locator(`[data-owner-action-card="${LIVE_CARD_ID}"]`).count(), 1, "exactly 1 OwnerActionCard on screen");
        await page.getByTestId("tl-waiver-open-decide").click();
        if (SHOTS_DIR) await page.screenshot({ path: join(SHOTS_DIR, "waiver-decide-dedup-desktop-1440-dark.png"), fullPage: false });
        // Navigating away from Decide releases ownership -> inline chat card mounts immediately.
        await page.goto(`${baseUrl}/?team=vibesquad&agent=rn-overlord`);
        await page.getByTestId("tl-waiver-card").waitFor({ timeout: 20_000 });
        assert.equal(await page.getByTestId("tl-waiver-card-linked").count(), 0);
        await page.close?.();
      }

      // B. Card named inside a folded agent run -> hidden until expanded, unmounts when folded
      {
        const itemsRef = { items: [foldedItem] };
        const { page } = await openPage({
          url: null,
          contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
          initScript: makeInit("dark", "default"),
          routeHandlers: makeRoutes({ entriesByAgent: { "rn-overlord": foldedEntries, "rn-feature-lead": [] }, itemsRef }),
        });
        await page.goto(`${baseUrl}/?team=vibesquad&focus=needs-you`);
        const toggle = page.locator(".tl-backstage-toggle").first();
        await toggle.waitFor({ timeout: 20_000 });
        assert.equal(await page.getByTestId("tl-waiver-card").count(), 0, "folded run must not mount hidden waiver card");
        await toggle.click();
        await page.getByTestId("tl-waiver-card").waitFor({ timeout: 10_000 });
        assert.equal(await page.getByTestId("tl-waiver-card").count(), 1);
        assert.match(await page.getByTestId("tl-waiver-card").innerText(), /folded-branch/);
        await toggle.click();
        await page.waitForTimeout(150);
        assert.equal(await page.getByTestId("tl-waiver-card").count(), 0, "folding back unmounts inline waiver card");
        await page.close?.();
      }

      // C. Failed preview request (HTTP 500)
      {
        const itemsRef = { items: [liveItem] };
        const { page } = await openPage({
          url: null,
          contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
          initScript: makeInit("dark", "default"),
          routeHandlers: makeRoutes({
            entriesByAgent: { "rn-feature-lead": liveEntries, "rn-overlord": [] },
            itemsRef,
            onPreview: (route) => route.fulfill({ status: 500, json: { error: "boom" } }),
          }),
        });
        await page.goto(`${baseUrl}/?team=vibesquad&agent=rn-feature-lead`);
        const card = page.getByTestId("tl-waiver-card");
        await card.waitFor({ timeout: 20_000 });
        await card.getByRole("button", { name: "See the details" }).click();
        await card.getByRole("alert").waitFor({ timeout: 10_000 });
        assert.match(await card.getByRole("alert").innerText(), /Could not load/i);
        await page.close?.();
      }

      // D. Card answered/expired/withdrawn while on screen (HTTP 404, fake feed drops the item)
      {
        const itemsRef = { items: [liveItem] };
        const { page } = await openPage({
          url: null,
          contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
          initScript: makeInit("dark", "default"),
          routeHandlers: makeRoutes({
            entriesByAgent: { "rn-feature-lead": liveEntries, "rn-overlord": [] },
            itemsRef,
            onPreview: (route) => {
              itemsRef.items = [];
              return route.fulfill({ status: 404, json: { error: "not found" } });
            },
          }),
        });
        await page.goto(`${baseUrl}/?team=vibesquad&agent=rn-feature-lead`);
        const card = page.getByTestId("tl-waiver-card");
        await card.waitFor({ timeout: 20_000 });
        const beforeNext = await nextMessageOffset(page);
        await card.getByRole("button", { name: "See the details" }).click();
        await card.getByRole("alert").waitFor({ timeout: 10_000 });
        await page.waitForTimeout(120);
        assert.equal(await card.count(), 1, "404 gone card must stay mounted after feed drops it");
        assert.match(await card.getByRole("alert").innerText(), /no longer open/i);
        assert.equal(await card.getByRole("button").count(), 0, "gone card must hide action buttons");
        const afterNext = await nextMessageOffset(page);
        if (beforeNext && afterNext) {
          assert.ok(Math.abs(afterNext.topInContent - beforeNext.topInContent) <= 1, `content below jumped by ${afterNext.topInContent - beforeNext.topInContent}px on 404`);
        }
        await page.locator('[data-testid="tl-waiver-card"][data-waiver-state="settled"]').waitFor({ timeout: 5_000 });
        assert.match(await card.innerText(), /no longer open/i);
        const settledNext = await nextMessageOffset(page);
        if (beforeNext && settledNext) {
          assert.ok(Math.abs(settledNext.topInContent - beforeNext.topInContent) <= 1, `content below jumped by ${settledNext.topInContent - beforeNext.topInContent}px after 404 settle`);
        }
        await page.close?.();
      }

      // E. Plain "yes" typed in chat never calls /owner-actions/run
      {
        const itemsRef = { items: [liveItem] };
        let runCalls = 0;
        const { page } = await openPage({
          url: null,
          contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
          initScript: makeInit("dark", "default"),
          routeHandlers: makeRoutes({
            entriesByAgent: { "rn-feature-lead": liveEntries, "rn-overlord": [] },
            itemsRef,
            onRun: (route) => {
              runCalls++;
              return route.fulfill({ json: { ok: true } });
            },
          }),
        });
        await page.goto(`${baseUrl}/?team=vibesquad&agent=rn-feature-lead`);
        await page.getByTestId("tl-waiver-card").waitFor({ timeout: 20_000 });
        const box = page.locator("textarea").first();
        await box.fill("yes");
        await box.press("Enter");
        await page.waitForTimeout(250);
        assert.equal(runCalls, 0, "plain 'yes' in chat must never approve a waiver");
        await page.close?.();
      }

      // F. Code M2: Non-24h multi-use server preview drives chat copy, confirm copy, phone copy, and settled line
      for (const [width, height, isPhone] of [[1440, 900, false], [390, 844, true]]) {
        const itemsRef = { items: [liveItem] };
        const { page } = await openPage({
          url: null,
          contextOptions: { viewport: { width, height }, colorScheme: "dark", hasTouch: isPhone },
          initScript: makeInit("dark", "default"),
          routeHandlers: makeRoutes({
            entriesByAgent: { "rn-feature-lead": liveEntries, "rn-overlord": [] },
            itemsRef,
            onPreview: (route) => route.fulfill({ json: makePreview(liveItem, { expiresAfterMs: 7 * 24 * 3_600_000, maxUses: 3 }) }),
            onRun: (route) => {
              itemsRef.items = [];
              return route.fulfill({ json: { ok: true, result: { grant: { id: "g-3", expires: Date.now() + 7 * 24 * 3_600_000 } } } });
            },
          }),
        });
        await page.goto(`${baseUrl}/?team=vibesquad&agent=rn-feature-lead`);
        const card = page.getByTestId("tl-waiver-card");
        await card.waitFor({ timeout: 20_000 });
        assert.doesNotMatch(await card.innerText(), /one time|24 hours/i);
        await card.getByRole("button", { name: "See the details" }).click();
        await card.getByRole("button", { name: "Allow this skip" }).waitFor({ timeout: 10_000 });
        assert.match(await card.innerText(), /Works 3 times, and ends 7 days after you allow it/);
        await card.getByRole("button", { name: "Allow this skip" }).click();
        if (isPhone) {
          await card.getByTestId("phone-action-slide").waitFor({ timeout: 10_000 });
        } else {
          await card.getByRole("button", { name: "Yes, allow it" }).waitFor({ timeout: 10_000 });
        }
        const confirmText = await card.innerText();
        assert.match(confirmText, /3 times.*7 days/i);
        assert.doesNotMatch(confirmText, /once|one time|24 hours/i);
        await card.getByRole("button", { name: "Yes, allow it" }).click();
        await page.locator('[data-testid="tl-waiver-card"][data-waiver-state="settled"]').waitFor({ timeout: 5_000 });
        const settledText = await card.innerText();
        assert.match(settledText, /3 times/i);
        assert.doesNotMatch(settledText, /\bonce\b/i);
        await page.close?.();
      }

      // G. Code M2: Unknown limits hide the approve button and say limits are unknown
      {
        const itemsRef = { items: [liveItem] };
        const { page } = await openPage({
          url: null,
          contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
          initScript: makeInit("dark", "default"),
          routeHandlers: makeRoutes({
            entriesByAgent: { "rn-feature-lead": liveEntries, "rn-overlord": [] },
            itemsRef,
            onPreview: (route) => route.fulfill({ json: makePreview(liveItem, { expiresAfterMs: undefined, maxUses: undefined }) }),
          }),
        });
        await page.goto(`${baseUrl}/?team=vibesquad&agent=rn-feature-lead`);
        const card = page.getByTestId("tl-waiver-card");
        await card.waitFor({ timeout: 20_000 });
        await card.getByRole("button", { name: "See the details" }).click();
        await card.getByRole("alert").waitFor({ timeout: 10_000 });
        const txt = await card.innerText();
        assert.match(txt, /limits are unknown|did not confirm/i);
        assert.equal(await card.getByRole("button", { name: /Allow this skip|Approve/i }).count(), 0, "unknown limits must not offer approve button");
        await page.close?.();
      }

      // H. UX M3: Unconfirmed tap after /owner-actions/run error says "Not confirmed", offers "Open in Decide", hides Dismiss
      {
        const itemsRef = { items: [liveItem] };
        const { page } = await openPage({
          url: null,
          contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
          initScript: makeInit("dark", "default"),
          routeHandlers: makeRoutes({
            entriesByAgent: { "rn-feature-lead": liveEntries, "rn-overlord": [] },
            itemsRef,
            onRun: (route) => route.fulfill({ status: 500, body: "not-json" }),
          }),
        });
        await page.goto(`${baseUrl}/?team=vibesquad&agent=rn-feature-lead`);
        const card = page.getByTestId("tl-waiver-card");
        await card.waitFor({ timeout: 20_000 });
        await card.getByRole("button", { name: "See the details" }).click();
        await card.getByRole("button", { name: "Allow this skip" }).click();
        await card.getByRole("button", { name: "Yes, allow it" }).click();
        await card.getByRole("alert").waitFor({ timeout: 10_000 });
        const alertText = await card.getByRole("alert").innerText();
        assert.match(alertText, /not confirmed/i);
        assert.equal(await card.getByRole("button", { name: "Open in Decide" }).count(), 1, "must offer Open in Decide after unconfirmed tap");
        assert.equal(await card.getByRole("button", { name: "Dismiss" }).count(), 0, "must not offer Dismiss while state is unknown");
        await page.close?.();
      }

      // I. UX M4: Card expiry passes while open -> hides buttons at once and says it ended (no 15s refresh wait)
      {
        const expiringItem = makeWaiverItem({ expiresAt: Date.now() + 800 });
        const itemsRef = { items: [expiringItem] };
        const { page } = await openPage({
          url: null,
          contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
          initScript: makeInit("dark", "default"),
          routeHandlers: makeRoutes({
            entriesByAgent: { "rn-feature-lead": liveEntries, "rn-overlord": [] },
            itemsRef,
          }),
        });
        await page.goto(`${baseUrl}/?team=vibesquad&agent=rn-feature-lead`);
        const card = page.getByTestId("tl-waiver-card");
        await card.waitFor({ timeout: 20_000 });
        assert.ok(await card.getByRole("button").count() >= 1, "buttons visible before expiry");
        const beforeNext = await nextMessageOffset(page);
        await card.getByRole("alert").waitFor({ timeout: 2_500 });
        assert.match(await card.getByRole("alert").innerText(), /ended/i);
        assert.equal(await card.getByRole("button").count(), 0, "expired card must hide all buttons at once");
        const afterNext = await nextMessageOffset(page);
        if (beforeNext && afterNext) {
          assert.ok(Math.abs(afterNext.topInContent - beforeNext.topInContent) <= 1, `content below jumped by ${afterNext.topInContent - beforeNext.topInContent}px on expiry`);
        }
        await page.close?.();
      }

      // J. Code L1: Non-owner role and read-only mode never mount the inline chat card
      for (const health of [
        { ok: true, lanEnabled: false, localAccess: "read-only" },
        { ok: true, lanEnabled: false, role: "bug-tester" },
      ]) {
        const itemsRef = { items: [liveItem] };
        const { page } = await openPage({
          url: null,
          contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
          initScript: makeInit("dark", "default"),
          routeHandlers: makeRoutes({
            entriesByAgent: { "rn-feature-lead": liveEntries, "rn-overlord": [] },
            itemsRef,
            health,
          }),
        });
        await page.goto(`${baseUrl}/?team=vibesquad&agent=rn-feature-lead`);
        if (health.localAccess === "read-only") {
          await page.locator(".tl-assistant").first().waitFor({ timeout: 20_000 });
        } else {
          // bug-tester routes to Alpha Tester Desk without the owner chat surface
          await page.waitForTimeout(600);
        }
        assert.equal(await page.getByTestId("tl-waiver-card").count(), 0, `must not mount waiver card for ${JSON.stringify(health)}`);
        await page.close?.();
      }
    });
  });
});
