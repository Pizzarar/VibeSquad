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
const SECOND_CARD_ID = "ny-1234567890abcdef0124";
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

function makeWaiverItem({ id = LIVE_CARD_ID, squad = "vibesquad", squadName = "Project", lane = "feature", branch = "feat-checkout", reason = "Same AI family checked this small edit", payload } = {}) {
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
    ...(payload !== undefined ? { payload } : {}),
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
    [/\/__vibesquad\/owner-actions\/run(?:\?|$)/, (route) => onRun ? onRun(route) : route.fulfill({ json: { ok: true, result: { grant: { id: "g-1", expires: Date.now() + 24 * 3_600_000, maxUses: 1 } } } })],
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

async function cardGeometry(page, index = 0) {
  return page.evaluate((idx) => {
    const cards = Array.from(document.querySelectorAll('[data-testid="tl-waiver-card"]'));
    const card = cards[idx];
    const slot = card?.closest(".tl-waiver-slot");
    const tl = slot?.closest(".timeline");
    if (!card || !slot || !tl) return null;
    const tr = tl.getBoundingClientRect();
    const sr = slot.getBoundingClientRect();
    const cr = card.getBoundingClientRect();
    return {
      tlTop: tr.top,
      tlBottom: tr.bottom,
      scrollTop: tl.scrollTop,
      slotHeight: sr.height,
      slotTopInViewport: sr.top - tr.top,
      cardHeight: cr.height,
      cardTopInViewport: cr.top - tr.top,
      cardBottomInViewport: cr.bottom - tr.top,
      cardTopInContent: cr.top - tr.top + tl.scrollTop,
      gap: sr.height - cr.height,
      insideScroller: cr.top >= tr.top - 1 && cr.bottom <= tr.bottom + 1,
    };
  }, index);
}

async function nextMessageOffset(page, index = 0) {
  return page.evaluate((idx) => {
    const cards = Array.from(document.querySelectorAll('[data-testid="tl-waiver-card"]'));
    const card = cards[idx];
    const slot = card?.closest(".tl-waiver-slot") ?? card;
    const tl = slot?.closest(".timeline");
    if (!slot || !tl) return null;
    // Measure the message immediately below the card slot relative to the slot top (immune to unrelated changes above).
    let node = slot.nextElementSibling;
    while (node && node.tagName === "I") node = node.nextElementSibling;
    if (!node) return null;
    const tlRect = tl.getBoundingClientRect();
    const sr = slot.getBoundingClientRect();
    const r = node.getBoundingClientRect();
    return { topInViewport: r.top - tlRect.top, topInContent: r.top - sr.top, scrollTop: tl.scrollTop };
  }, index);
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
              return route.fulfill({ json: { ok: true, result: { grant: { id: "g-1", expires: Date.now() + 24 * 3_600_000, maxUses: 1 } } } });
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
          // Solid297 L4: SkipPreviewDetails inside PhoneActionConfirmation must not repeat What is skipped / Limits.
          const factLabels = await card.locator(".boring-waiver-facts dt").allInnerTexts();
          assert.deepEqual(factLabels.map((s) => s.trim()), ["Where", "Covers", "Why"]);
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
          // Solid297 L2: Cancel comes first in desktop confirm step too.
          assert.equal(confirmAudit.buttons[0]?.label, "Cancel", `Cancel must be first button in confirm (${look}-${label}-${theme})`);
        }
        const captureSeries = Boolean(SHOTS_DIR) && ((look === "default" && theme === "dark") || (look === "psycho" && width <= 600 && theme === "light"));
        if (captureSeries) {
          await card.first().evaluate((el) => el.scrollIntoView({ block: "center" }));
          await page.waitForTimeout(100);
          await page.screenshot({ path: join(SHOTS_DIR, `series-${look}-${label}-${theme}-before.png`), fullPage: false });
        }
        const beforeNext = await nextMessageOffset(page);
        const beforeGeom = await cardGeometry(page);
        await card.getByRole("button", { name: "Yes, allow it" }).click();
        await page.waitForTimeout(120);
        assert.equal(runCalls, 1, "confirming must POST once to /owner-actions/run");
        assert.deepEqual(runBody, { cardId: LIVE_CARD_ID, verb: "review-waiver", previewHash: PREVIEW_HASH });
        // UX M1 / code L2: even after the fake feed DROPS the granted decision, card stays mounted showing "Review skip allowed" without jumping content below or dropping the result.
        assert.equal(await card.count(), 1, `granted card must stay mounted after feed drops it (${look}-${label}-${theme})`);
        assert.match(await card.innerText(), /Review skip allowed/i, `must show "Review skip allowed" (${look}-${label}-${theme})`);
        const afterNext = await nextMessageOffset(page);
        const afterGeom = await cardGeometry(page);
        if (beforeNext && afterNext) {
          assert.ok(Math.abs(afterNext.topInContent - beforeNext.topInContent) <= 1, `content below jumped by ${afterNext.topInContent - beforeNext.topInContent}px just after grant (${look}-${label}-${theme})`);
        }
        if (beforeGeom && afterGeom) {
          assert.ok(afterGeom.insideScroller, `result card must be fully inside scroller just after grant (${look}-${label}-${theme}): ${JSON.stringify(afterGeom)}`);
          const alignedEnd = await card.first().evaluate((el) => Boolean(el.closest(".tl-waiver-slot-align-end")));
          if (!alignedEnd && beforeGeom.cardTopInViewport >= 0) {
            assert.ok(afterGeom.cardTopInViewport <= beforeGeom.cardTopInViewport + 4, `result card dropped from ${beforeGeom.cardTopInViewport} to ${afterGeom.cardTopInViewport} (${look}-${label}-${theme})`);
          }
        }
        if (captureSeries) {
          await page.screenshot({ path: join(SHOTS_DIR, `series-${look}-${label}-${theme}-just-after.png`), fullPage: false });
        }
        // Check settled one-line result on representative combos (and 390 default dark) so the full matrix stays fast.
        if (captureSeries || (look === "classic" && theme === "dark")) {
          await page.locator('[data-testid="tl-waiver-card"][data-waiver-state="settled"]').waitFor({ timeout: 2_000 });
          const settledText = await card.innerText();
          assert.doesNotMatch(settledText, RAW_NY_RE);
          assert.match(settledText, /Review skip allowed/i);
          assert.match(settledText, /feat-checkout/);
          assert.match(settledText, /once/i);
          assert.match(settledText, /until /i);
          const settledGeom = await cardGeometry(page);
          assert.ok(settledGeom && settledGeom.gap <= 2, `settled slot kept blank gap of ${settledGeom?.gap}px (${look}-${label}-${theme})`);
          assert.ok(settledGeom && settledGeom.insideScroller, `settled card must be inside scroller (${look}-${label}-${theme}): ${JSON.stringify(settledGeom)}`);
          // Solid297 L1: phone result must not jump 342 px when the 0.8s reserve collapses.
          if (width <= 600 && afterGeom && settledGeom) {
            const topShift = Math.abs(settledGeom.cardTopInViewport - afterGeom.cardTopInViewport);
            assert.ok(topShift <= 48, `phone result jumped ${topShift}px at 0.8s (${look}-${label}-${theme}): after=${JSON.stringify(afterGeom)} settled=${JSON.stringify(settledGeom)}`);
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

      // D. Card answered/expired/withdrawn while on screen (HTTP 404, fake feed drops the item) at 1440 and 390
      for (const [width, height, isPhone] of [[1440, 900, false], [390, 844, true]]) {
        const itemsRef = { items: [liveItem] };
        const { page } = await openPage({
          url: null,
          contextOptions: { viewport: { width, height }, colorScheme: "dark", hasTouch: isPhone },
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
        const liveNode = page.getByTestId("tl-waiver-live");
        assert.equal(await liveNode.count(), 1, "persistent live region must exist before tap");
        const beforeNext = await nextMessageOffset(page);
        await card.getByRole("button", { name: "See the details" }).click();
        await card.getByRole("alert").waitFor({ timeout: 10_000 });
        await page.waitForTimeout(120);
        assert.equal(await card.count(), 1, `404 gone card must stay mounted after feed drops it (${width})`);
        assert.match(await card.getByRole("alert").innerText(), /no longer open/i);
        assert.match(await card.getByRole("alert").innerText(), /nothing to do/i);
        assert.match(await liveNode.innerText(), /no longer open/i, `live region must announce gone (${width})`);
        assert.match(await liveNode.innerText(), /nothing to do/i, `live region must say nothing to do (${width})`);
        assert.equal(await card.getByRole("button").count(), 0, "gone card must hide action buttons");
        const afterNext = await nextMessageOffset(page);
        if (beforeNext && afterNext) {
          assert.ok(Math.abs(afterNext.topInContent - beforeNext.topInContent) <= 1, `content below jumped by ${afterNext.topInContent - beforeNext.topInContent}px on 404 (${width})`);
        }
        const afterGeom = await cardGeometry(page);
        assert.ok(afterGeom && afterGeom.insideScroller, `gone explanation must be fully inside scroller (${width}): ${JSON.stringify(afterGeom)}`);
        if (SHOTS_DIR && isPhone) {
          await page.screenshot({ path: join(SHOTS_DIR, "waiver-gone-phone-390-dark.png"), fullPage: false });
        }
        await page.locator('[data-testid="tl-waiver-card"][data-waiver-state="settled"]').waitFor({ timeout: 2_000 });
        assert.match(await card.innerText(), /no longer open/i);
        assert.match(await card.innerText(), /nothing to do/i);
        const settledGeom = await cardGeometry(page);
        assert.ok(settledGeom && settledGeom.gap <= 2, `gone settled slot kept blank gap of ${settledGeom?.gap}px (${width})`);
        assert.ok(settledGeom && settledGeom.insideScroller, `gone settled card must be inside scroller (${width}): ${JSON.stringify(settledGeom)}`);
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
              return route.fulfill({ json: { ok: true, result: { grant: { id: "g-3", expires: Date.now() + 7 * 24 * 3_600_000, maxUses: 3 } } } });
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
        // Solid296 L3: if server grant omits maxUses, UI must NOT fall back to preview.maxUses (3).
        {
          const itemsRef = { items: [liveItem] };
          const { page } = await openPage({
            url: null,
            contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
            initScript: makeInit("dark", "default"),
            routeHandlers: makeRoutes({
              entriesByAgent: { "rn-feature-lead": liveEntries, "rn-overlord": [] },
              itemsRef,
              onPreview: (route) => route.fulfill({ json: makePreview(liveItem, { expiresAfterMs: 7 * 24 * 3_600_000, maxUses: 3 }) }),
              onRun: (route) => {
                itemsRef.items = [];
                return route.fulfill({ json: { ok: true, result: { grant: { id: "g-nomax", expires: Date.now() + 7 * 24 * 3_600_000 } } } });
              },
            }),
          });
          await page.goto(`${baseUrl}/?team=vibesquad&agent=rn-feature-lead`);
          const card = page.getByTestId("tl-waiver-card");
          await card.waitFor({ timeout: 20_000 });
          await card.getByRole("button", { name: "See the details" }).click();
          await card.getByRole("button", { name: "Allow this skip" }).click();
          await card.getByRole("button", { name: "Yes, allow it" }).click();
          await page.locator('[data-testid="tl-waiver-card"][data-waiver-state="settled"]').waitFor({ timeout: 5_000 });
          const settledText = await card.innerText();
          assert.match(settledText, /Review skip allowed/i);
          assert.doesNotMatch(settledText, /3 times/i, "must not fall back to preview.maxUses when server grant omits maxUses");
          await page.close?.();
        }
      }

      // G. Code M2 / UX L2: Unknown limits hide the approve button, say limits are unknown, give a next step, and Dismiss is explained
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
        assert.match(await card.innerText(), /dismiss.*without allowing/i, "Dismiss hint must explain what Dismiss does");
        await card.getByRole("button", { name: "See the details" }).click();
        await card.getByRole("alert").waitFor({ timeout: 10_000 });
        const txt = await card.innerText();
        assert.match(txt, /limits are unknown|did not confirm/i);
        assert.match(txt, /Try 'Check again' in a moment\./, "limits-unknown alert must quote Check again cleanly");
        assert.equal(await card.getByRole("button", { name: /Allow this skip|Approve/i }).count(), 0, "unknown limits must not offer approve button");
        await page.close?.();
      }

      // G2. Sec L3: 90 minutes must not read "2 hours"
      {
        const itemsRef = { items: [liveItem] };
        const { page } = await openPage({
          url: null,
          contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
          initScript: makeInit("dark", "default"),
          routeHandlers: makeRoutes({
            entriesByAgent: { "rn-feature-lead": liveEntries, "rn-overlord": [] },
            itemsRef,
            onPreview: (route) => route.fulfill({ json: makePreview(liveItem, { expiresAfterMs: 90 * 60_000, maxUses: 1 }) }),
          }),
        });
        await page.goto(`${baseUrl}/?team=vibesquad&agent=rn-feature-lead`);
        const card = page.getByTestId("tl-waiver-card");
        await card.waitFor({ timeout: 20_000 });
        await card.getByRole("button", { name: "See the details" }).click();
        await card.getByRole("button", { name: "Allow this skip" }).waitFor({ timeout: 10_000 });
        const txt = await card.innerText();
        assert.match(txt, /1 hour 30 min/);
        assert.doesNotMatch(txt, /2 hours/);
        await page.close?.();
      }

      // H. UX M3 / Solid284 L3 & L4 / Solid285 L2: Unconfirmed tap after /owner-actions/run error says
      // "Not confirmed", offers "Open in Decide", hides Dismiss, focuses the alert (never dropping to BODY
      // and never stealing from the composer), and persists across remounts.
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
        await card.getByRole("button", { name: "Yes, allow it" }).focus();
        await page.keyboard.press("Enter");
        await card.getByRole("alert").waitFor({ timeout: 10_000 });
        const alertText = await card.getByRole("alert").innerText();
        assert.match(alertText, /not confirmed/i);
        assert.equal(await card.getByRole("button", { name: "Open in Decide" }).count(), 1, "must offer Open in Decide after unconfirmed tap");
        assert.equal(await card.getByRole("button", { name: "Dismiss" }).count(), 0, "must not offer Dismiss while state is unknown");
        const focusAfterErr = await page.evaluate(() => {
          const active = document.activeElement;
          const cardEl = document.querySelector('[data-testid="tl-waiver-card"]');
          return {
            tag: active?.tagName,
            role: active?.getAttribute?.("role"),
            insideCard: Boolean(cardEl && active && cardEl.contains(active)),
          };
        });
        assert.notEqual(focusAfterErr.tag, "BODY", "focus must not drop to BODY after unconfirmed run");
        assert.equal(focusAfterErr.insideCard, true, `focus must land inside card on unconfirmed alert (got ${JSON.stringify(focusAfterErr)})`);
        assert.equal(focusAfterErr.role, "alert", "focus must land on the unconfirmed alert");
        await page.close?.();
      }
      // Unconfirmed run must not steal focus from the message box when owner moved on during /run.
      {
        const itemsRef = { items: [liveItem] };
        const { page } = await openPage({
          url: null,
          contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
          initScript: makeInit("dark", "default"),
          routeHandlers: makeRoutes({
            entriesByAgent: { "rn-feature-lead": liveEntries, "rn-overlord": [] },
            itemsRef,
            onRun: async (route) => {
              await new Promise((r) => setTimeout(r, 250));
              return route.fulfill({ status: 500, body: "not-json" });
            },
          }),
        });
        await page.goto(`${baseUrl}/?team=vibesquad&agent=rn-feature-lead`);
        const card = page.getByTestId("tl-waiver-card");
        await card.waitFor({ timeout: 20_000 });
        await card.getByRole("button", { name: "See the details" }).click();
        await card.getByRole("button", { name: "Allow this skip" }).click();
        await card.getByRole("button", { name: "Yes, allow it" }).click();
        const box = page.locator("textarea").first();
        await box.focus();
        await card.getByRole("alert").waitFor({ timeout: 10_000 });
        const activeIsBox = await box.evaluate((el) => document.activeElement === el);
        assert.equal(activeIsBox, true, "unconfirmed run must not steal focus from message box");
        await page.close?.();
      }

      // H1a (Solid284 H1): held Enter on chat "Open in Decide" with Decide at confirm step must never grant,
      // and deliberate Enter / Space on "Yes, allow it" must still work.
      {
        const itemsRef = { items: [liveItem] };
        let runCalls = 0;
        const { page } = await openPage({
          url: null,
          contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
          initScript: makeInit("dark", "default"),
          routeHandlers: makeRoutes({
            entriesByAgent: { "rn-overlord": liveEntries, "rn-feature-lead": [] },
            itemsRef,
            onPreview: (route) => route.fulfill({ json: makePreview(liveItem) }),
            onRun: (route) => {
              runCalls++;
              return route.fulfill({ json: { ok: true, result: { grant: { id: "g-h1", expires: Date.now() + 86_400_000 } } } });
            },
          }),
        });
        await page.goto(`${baseUrl}/?team=vibesquad&view=decisions`);
        const decide = page.locator(`[data-owner-action-card="${LIVE_CARD_ID}"][data-surface="decide"]`);
        await decide.waitFor({ timeout: 20_000 });
        await page.getByTestId("tl-waiver-card-linked").waitFor({ timeout: 20_000 });
        await decide.getByRole("button", { name: /See the details|Review waiver/ }).click();
        await decide.getByRole("button", { name: /Allow this skip|Approve/ }).click();
        const grantBtn = decide.getByRole("button", { name: /Yes, allow it|Confirm waiver/ });
        await grantBtn.waitFor({ timeout: 10_000 });

        const openBtn = page.getByTestId("tl-waiver-open-decide");
        await openBtn.focus();
        await page.keyboard.down("Enter");
        await page.waitForTimeout(50);
        const focusedAfterOpen = await page.evaluate(() => {
          const el = document.activeElement;
          return {
            tag: el?.tagName,
            role: el?.getAttribute?.("role") ?? "",
            label: el?.getAttribute?.("aria-label") ?? "",
            text: el?.textContent?.trim() ?? "",
            isGrantBtn: Boolean(el?.classList?.contains("boring-waiver-approve")),
          };
        });
        assert.equal(focusedAfterOpen.isGrantBtn, false, `Open in Decide must not focus grant button (got ${JSON.stringify(focusedAfterOpen)})`);
        // Solid297 L2: focused Decide card must have an accessible name without raw ny- IDs.
        assert.equal(focusedAfterOpen.role, "group");
        assert.ok(focusedAfterOpen.label.length > 0, "focused Decide card must have an accessible name");
        assert.doesNotMatch(focusedAfterOpen.label, RAW_NY_RE, "focused Decide card label must not expose raw ny- id");
        // Simulate OS auto-repeat while Enter stays held.
        await page.keyboard.down("Enter");
        await page.keyboard.down("Enter");
        await page.keyboard.up("Enter");
        await page.waitForTimeout(250);
        assert.equal(runCalls, 0, "held Enter on Open in Decide must cause zero /owner-actions/run calls");

        // Even if the grant button itself receives focus while Enter or Space is held from another element,
        // trusted auto-repeat Enter and orphaned Space keyup must be ignored.
        await openBtn.focus();
        await page.keyboard.down("Enter");
        await grantBtn.focus();
        await page.keyboard.down("Enter"); // real trusted repeat:true on grant button
        await page.keyboard.up("Enter");
        await page.waitForTimeout(150);
        assert.equal(runCalls, 0, "trusted repeat Enter on grant button must be ignored");

        await openBtn.focus();
        await page.keyboard.down(" ");
        await grantBtn.focus();
        await page.keyboard.up(" "); // real trusted Space keyup with no matching keydown on grant button
        await page.waitForTimeout(150);
        assert.equal(runCalls, 0, "trusted orphaned Space keyup on grant button must be ignored");

        // Deliberate Enter on grant button still works.
        await grantBtn.focus();
        await page.keyboard.press("Enter");
        await page.waitForTimeout(200);
        assert.equal(runCalls, 1, "deliberate Enter on grant button must still grant");
        await page.close?.();
      }

      // H1b (Solid284 H1): deliberate Space on "Yes, allow it" still works, and held Enter through each step
      // of the chat card itself never grants.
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
            onPreview: (route) => route.fulfill({ json: makePreview(liveItem) }),
            onRun: (route) => {
              runCalls++;
              itemsRef.items = [];
              return route.fulfill({ json: { ok: true, result: { grant: { id: "g-h1b", expires: Date.now() + 86_400_000 } } } });
            },
          }),
        });
        await page.goto(`${baseUrl}/?team=vibesquad&agent=rn-feature-lead`);
        const card = page.getByTestId("tl-waiver-card");
        await card.waitFor({ timeout: 20_000 });

        // Step 1: hold Enter on "See the details" through auto-repeats.
        await card.getByRole("button", { name: "See the details" }).focus();
        await page.keyboard.down("Enter");
        await page.waitForTimeout(80);
        await page.keyboard.down("Enter");
        await page.waitForTimeout(80);
        await page.keyboard.down("Enter");
        await page.keyboard.up("Enter");
        await page.waitForTimeout(200);
        assert.equal(runCalls, 0, "held Enter from step 1 of chat card must never grant");

        // Ensure step 2 is visible, then hold Enter on "Allow this skip" through auto-repeats.
        if (await card.getByRole("button", { name: "See the details" }).count()) {
          await card.getByRole("button", { name: "See the details" }).click();
        }
        await card.getByRole("button", { name: "Allow this skip" }).waitFor({ timeout: 10_000 });
        await card.getByRole("button", { name: "Allow this skip" }).focus();
        await page.keyboard.down("Enter");
        await page.waitForTimeout(80);
        await page.keyboard.down("Enter");
        await page.waitForTimeout(80);
        await page.keyboard.down("Enter");
        await page.keyboard.up("Enter");
        await page.waitForTimeout(200);
        assert.equal(runCalls, 0, "held Enter from step 2 of chat card must never grant");

        // Deliberately open confirm step and confirm with Space.
        if (await card.getByRole("button", { name: "Allow this skip" }).count()) {
          await card.getByRole("button", { name: "Allow this skip" }).click();
        }
        const yesBtn = card.getByRole("button", { name: "Yes, allow it" });
        await yesBtn.waitFor({ timeout: 10_000 });
        await yesBtn.focus();
        await page.keyboard.press(" ");
        await page.locator('[data-testid="tl-waiver-card"][data-waiver-outcome="done"]').waitFor({ timeout: 5_000 });
        assert.equal(runCalls, 1, "deliberate Space on 'Yes, allow it' must still grant");
        await page.close?.();
      }

      // H1c (Solid284 H1): phone keyboard equivalent button ignores repeat Enter & orphaned Space keyup,
      // and accepts deliberate Space.
      {
        const itemsRef = { items: [liveItem] };
        let runCalls = 0;
        const { page } = await openPage({
          url: null,
          contextOptions: { viewport: { width: 390, height: 844 }, colorScheme: "dark", hasTouch: true },
          initScript: makeInit("dark", "default"),
          routeHandlers: makeRoutes({
            entriesByAgent: { "rn-feature-lead": liveEntries, "rn-overlord": [] },
            itemsRef,
            onPreview: (route) => route.fulfill({ json: makePreview(liveItem) }),
            onRun: (route) => {
              runCalls++;
              itemsRef.items = [];
              return route.fulfill({ json: { ok: true, result: { grant: { id: "g-h1c", expires: Date.now() + 86_400_000 } } } });
            },
          }),
        });
        await page.goto(`${baseUrl}/?team=vibesquad&agent=rn-feature-lead`);
        const card = page.getByTestId("tl-waiver-card");
        await card.waitFor({ timeout: 20_000 });
        await card.getByRole("button", { name: "See the details" }).click();
        await card.getByRole("button", { name: "Allow this skip" }).click();
        await card.getByTestId("phone-action-slide").waitFor({ timeout: 10_000 });
        const phoneGrant = card.getByRole("button", { name: "Yes, allow it" });
        const phoneCancel = card.getByRole("button", { name: "Cancel" });
        // Hold Enter on another element, move focus to phone grant button, trigger trusted repeat:true.
        await card.getByText(/Allow review skip\?/).evaluate((el) => { el.tabIndex = -1; el.focus(); });
        await page.keyboard.down("Enter");
        await phoneGrant.focus();
        await page.keyboard.down("Enter");
        await page.keyboard.up("Enter");
        await page.waitForTimeout(150);
        assert.equal(runCalls, 0, "phone grant button must ignore trusted repeat Enter");

        // Hold Space on another element, move focus to phone grant button, release Space.
        await card.getByText(/Allow review skip\?/).evaluate((el) => el.focus());
        await page.keyboard.down(" ");
        await phoneGrant.focus();
        await page.keyboard.up(" ");
        await page.waitForTimeout(150);
        assert.equal(runCalls, 0, "phone grant button must ignore orphaned Space keyup");

        // Deliberate Space on phone grant button held past repeat delay (~600ms) still grants once (Solid296 L1).
        await phoneCancel.focus();
        await phoneGrant.focus();
        await page.keyboard.down(" ");
        await page.keyboard.down(" "); // repeat: true while initial Space started on phoneGrant
        await page.keyboard.up(" ");
        await page.locator('[data-testid="tl-waiver-card"][data-waiver-outcome="done"]').waitFor({ timeout: 5_000 });
        assert.equal(runCalls, 1, "deliberate held Space on phone grant button must still grant once");
        await page.close?.();
      }

      // H2 (Solid296 L2): On phone, Open in Decide must skip a hidden/inert Decide card and navigate to ?view=decisions.
      {
        const itemsRef = { items: [liveItem] };
        const { page } = await openPage({
          url: null,
          contextOptions: { viewport: { width: 390, height: 844 }, colorScheme: "dark", hasTouch: true },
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
        // Simulate a hidden/inert Decide panel staying mounted on phone while Chat is visible.
        await page.evaluate((id) => {
          const panel = document.createElement("div");
          panel.setAttribute("inert", "");
          panel.setAttribute("hidden", "");
          const fakeHost = document.createElement("div");
          fakeHost.setAttribute("data-owner-action-card", id);
          fakeHost.setAttribute("data-surface", "decide");
          fakeHost.tabIndex = -1;
          panel.appendChild(fakeHost);
          document.body.appendChild(panel);
        }, LIVE_CARD_ID);
        await card.getByRole("button", { name: "See the details" }).click();
        await card.getByRole("button", { name: "Allow this skip" }).click();
        await card.getByRole("button", { name: "Yes, allow it" }).click();
        await card.getByRole("button", { name: "Open in Decide" }).waitFor({ timeout: 10_000 });
        await Promise.all([
          page.waitForURL((u) => u.searchParams.get("view") === "decisions", { timeout: 10_000 }),
          card.getByRole("button", { name: "Open in Decide" }).click(),
        ]);
        await page.close?.();
      }

      // H3 (Solid297 M1): Retained "unconfirmed" reconciles when live decisions feed shows the card is no longer open,
      // and offers Clear without re-mounting approve buttons.
      {
        const itemsRef = { items: [liveItem] };
        let runHits = 0;
        let decisionsDown = false;
        const { page } = await openPage({
          url: null,
          contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
          initScript: makeInit("dark", "default"),
          routeHandlers: [
            ["**/__vibesquad/decisions", (route) => decisionsDown
              ? route.fulfill({ status: 500, json: { error: "down" } })
              : route.fulfill({ json: { items: itemsRef.items, agentsOk: true } })],
            ...makeRoutes({
              entriesByAgent: { "rn-feature-lead": liveEntries, "rn-overlord": [] },
              itemsRef,
              onRun: (route) => {
                runHits++;
                decisionsDown = true;
                return route.fulfill({ status: 500, body: "not-json" });
              },
            }).filter(([pat]) => pat !== "**/__vibesquad/decisions"),
          ],
        });
        await page.goto(`${baseUrl}/?team=vibesquad&agent=rn-feature-lead`);
        const card = page.getByTestId("tl-waiver-card");
        await card.waitFor({ timeout: 20_000 });
        await card.getByRole("button", { name: "See the details" }).click();
        await card.getByRole("button", { name: "Allow this skip" }).click();
        await card.getByRole("button", { name: "Yes, allow it" }).click();
        await page.locator('[data-testid="tl-waiver-card"][data-waiver-outcome="unconfirmed"]').waitFor({ timeout: 5_000 });
        assert.equal(runHits, 1);
        // While decisions feed is down, stay sticky "Not confirmed" with NO Clear button.
        assert.equal(await card.getByTestId("tl-waiver-clear").count(), 0);
        // Now the card was answered/resolved in Decide and the healthy feed no longer lists it.
        decisionsDown = false;
        itemsRef.items = [];
        await page.evaluate(() => window.dispatchEvent(new Event("focus")));
        await page.locator('[data-testid="tl-waiver-card"][data-waiver-state="resolved"]').waitFor({ timeout: 10_000 });
        assert.match(await card.innerText(), /no longer open/i);
        assert.equal(await card.getByRole("button", { name: /See the details|Allow this skip|Yes, allow it|Approve|Dismiss/i }).count(), 0);
        assert.equal(await card.getByRole("button", { name: "Open in Decide" }).count(), 1);
        await card.getByTestId("tl-waiver-clear").click();
        await page.waitForTimeout(100);
        assert.equal(await card.count(), 0, "Clear must remove the resolved unconfirmed note");
        await page.close?.();
      }

      // I. Sec M2 / L2: Agent-supplied payload.expiresAt in the past cannot mark a live owner waiver card expired
      {
        const spoofedItem = makeWaiverItem({ payload: { expiresAt: Date.now() - 60_000 } });
        const itemsRef = { items: [spoofedItem] };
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
        assert.ok(await card.getByRole("button", { name: "See the details" }).count() === 1, "agent payload.expiresAt must not expire owner waiver card");
        assert.equal(await card.getByRole("alert").count(), 0);
        await page.close?.();
      }

      // I2. Sec M1 / Solid284 L3: Remounted kept card (backstage fold -> unfold) never shows approve buttons
      // or Dismiss again for done, audit, OR unconfirmed.
      for (const mode of ["done", "audit", "unconfirmed"]) {
        const itemsRef = { items: [foldedItem] };
        const { page } = await openPage({
          url: null,
          contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
          initScript: makeInit("dark", "default"),
          routeHandlers: makeRoutes({
            entriesByAgent: { "rn-overlord": foldedEntries, "rn-feature-lead": [] },
            itemsRef,
            onPreview: (route) => route.fulfill({ json: makePreview(foldedItem) }),
            onRun: (route) => {
              if (mode === "unconfirmed") return route.fulfill({ status: 500, body: "not-json" });
              if (mode === "done") itemsRef.items = [];
              return route.fulfill({
                json: {
                  ok: true,
                  ...(mode === "audit" ? { auditWarning: "audit write failed" } : {}),
                  result: { grant: { id: "g-remount", expires: Date.now() + 24 * 3_600_000 } },
                },
              });
            },
          }),
        });
        await page.goto(`${baseUrl}/?team=vibesquad&focus=needs-you`);
        const toggle = page.locator(".tl-backstage-toggle").first();
        await toggle.waitFor({ timeout: 20_000 });
        await toggle.click();
        const card = page.getByTestId("tl-waiver-card");
        await card.waitFor({ timeout: 10_000 });
        await card.getByRole("button", { name: "See the details" }).click();
        await card.getByRole("button", { name: "Allow this skip" }).click();
        await card.getByRole("button", { name: "Yes, allow it" }).click();
        await page.locator(`[data-testid="tl-waiver-card"][data-waiver-outcome="${mode}"]`).waitFor({ timeout: 5_000 });
        // Fold and unfold to unmount & remount the card row
        await toggle.click();
        await page.waitForTimeout(100);
        assert.equal(await card.count(), 0);
        await toggle.click();
        await card.waitFor({ timeout: 10_000 });
        assert.equal(await card.getByRole("button", { name: /See the details|Allow this skip|Yes, allow it|Approve|Dismiss/i }).count(), 0, `remounted ${mode} card must never show approve or Dismiss buttons`);
        if (mode === "done") {
          assert.match(await card.innerText(), /Review skip allowed/i);
        } else if (mode === "audit") {
          assert.match(await card.innerText(), /not saved/i);
          assert.equal(await card.getByRole("button", { name: "Open in Decide" }).count(), 1);
        } else {
          assert.match(await card.innerText(), /not confirmed/i);
          assert.equal(await card.getByRole("button", { name: "Open in Decide" }).count(), 1);
        }
        await page.close?.();
      }

      // I3. UX M2: Persistent live region and keyboard focus retention (1440 & 390), plus no focus steal from message box
      for (const [width, height, isPhone] of [[1440, 900, false], [390, 844, true]]) {
        const itemsRef = { items: [liveItem] };
        const { page } = await openPage({
          url: null,
          contextOptions: { viewport: { width, height }, colorScheme: "dark", hasTouch: isPhone },
          initScript: makeInit("dark", "default"),
          routeHandlers: makeRoutes({
            entriesByAgent: { "rn-feature-lead": liveEntries, "rn-overlord": [] },
            itemsRef,
            onRun: (route) => {
              itemsRef.items = [];
              return route.fulfill({ json: { ok: true, result: { grant: { id: "g-kbd", expires: Date.now() + 24 * 3_600_000 } } } });
            },
          }),
        });
        await page.goto(`${baseUrl}/?team=vibesquad&agent=rn-feature-lead`);
        const card = page.getByTestId("tl-waiver-card");
        await card.waitFor({ timeout: 20_000 });
        const liveHandle = await page.getByTestId("tl-waiver-live").elementHandle();
        assert.ok(liveHandle, `persistent live region must be mounted from start (${width})`);
        assert.equal(await liveHandle.getAttribute("role"), "status");
        assert.equal(await liveHandle.getAttribute("aria-live"), "polite");
        await card.getByRole("button", { name: "See the details" }).focus();
        await page.keyboard.press("Enter");
        await card.getByRole("button", { name: "Allow this skip" }).waitFor({ timeout: 10_000 });
        await card.getByRole("button", { name: "Allow this skip" }).focus();
        await page.keyboard.press("Enter");
        const yesBtn = card.getByRole("button", { name: "Yes, allow it" });
        await yesBtn.waitFor({ timeout: 10_000 });
        await yesBtn.focus();
        await page.keyboard.press("Enter");
        await page.locator('[data-testid="tl-waiver-card"][data-waiver-outcome="done"]').waitFor({ timeout: 5_000 });
        const focusAfter = await page.evaluate(() => {
          const active = document.activeElement;
          const cardEl = document.querySelector('[data-testid="tl-waiver-card"]');
          return { tag: active?.tagName, insideCard: Boolean(cardEl && active && cardEl.contains(active)) };
        });
        assert.notEqual(focusAfter.tag, "BODY", `focus must not drop to BODY after Enter (${width})`);
        assert.equal(focusAfter.insideCard, true, `focus must land on result inside card (${width})`);
        const sameLive = await page.evaluate((el) => el === document.querySelector('[data-testid="tl-waiver-live"]'), liveHandle);
        assert.equal(sameLive, true, `live region must remain the same DOM node (${width})`);
        assert.match(await liveHandle.innerText(), /Review skip allowed/i, `live region must announce result (${width})`);
        await page.locator('[data-testid="tl-waiver-card"][data-waiver-state="settled"]').waitFor({ timeout: 5_000 });
        const focusSettled = await page.evaluate(() => {
          const active = document.activeElement;
          const cardEl = document.querySelector('[data-testid="tl-waiver-card"]');
          return { tag: active?.tagName, insideCard: Boolean(cardEl && active && cardEl.contains(active)) };
        });
        assert.equal(focusSettled.insideCard, true, `focus must stay inside card after settle (${width})`);
        await page.close?.();
      }
      // Focus not stolen when owner moves to the message box while /run is in flight
      {
        const itemsRef = { items: [liveItem] };
        const { page } = await openPage({
          url: null,
          contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
          initScript: makeInit("dark", "default"),
          routeHandlers: makeRoutes({
            entriesByAgent: { "rn-feature-lead": liveEntries, "rn-overlord": [] },
            itemsRef,
            onRun: async (route) => {
              await new Promise((r) => setTimeout(r, 250));
              itemsRef.items = [];
              return route.fulfill({ json: { ok: true, result: { grant: { id: "g-nofocus", expires: Date.now() + 24 * 3_600_000 } } } });
            },
          }),
        });
        await page.goto(`${baseUrl}/?team=vibesquad&agent=rn-feature-lead`);
        const card = page.getByTestId("tl-waiver-card");
        await card.waitFor({ timeout: 20_000 });
        await card.getByRole("button", { name: "See the details" }).click();
        await card.getByRole("button", { name: "Allow this skip" }).click();
        await card.getByRole("button", { name: "Yes, allow it" }).click();
        const box = page.locator("textarea").first();
        await box.focus();
        await page.locator('[data-testid="tl-waiver-card"][data-waiver-outcome="done"]').waitFor({ timeout: 5_000 });
        const activeIsBox = await box.evaluate((el) => document.activeElement === el);
        assert.equal(activeIsBox, true, "result must not steal focus from message box");
        await page.close?.();
      }

      // I4. UX M1: Two cards in one chat (390 & 1440) — allowing the first keeps second steady and leaves no lasting gap
      {
        const secondItem = makeWaiverItem({ id: SECOND_CARD_ID, branch: "feat-billing" });
        const twoEntries = toTimeline([
          { type: "input", text: "Two skips ready?", owner: true },
          { type: "output", text: `First request: ${LIVE_CARD_ID}.` },
          { type: "turn_done" },
          { type: "status", status: "idle" },
          { type: "output", text: `Second request: ${SECOND_CARD_ID}.` },
          { type: "turn_done" },
          { type: "status", status: "idle" },
        ].map((event, seq) => ({ ...event, seq, ts: now - 300_000 + seq * 1000 })));
        for (const [width, height, isPhone] of [[390, 844, true], [1440, 900, false]]) {
          const itemsRef = { items: [liveItem, secondItem] };
          const { page } = await openPage({
            url: null,
            contextOptions: { viewport: { width, height }, colorScheme: "dark", hasTouch: isPhone },
            initScript: makeInit("dark", "default"),
            routeHandlers: makeRoutes({
              entriesByAgent: { "rn-feature-lead": twoEntries, "rn-overlord": [] },
              itemsRef,
              onPreview: (route) => {
                const cardId = new URL(route.request().url()).searchParams.get("cardId");
                const target = itemsRef.items.find((i) => i.id === cardId) ?? itemsRef.items[0];
                return route.fulfill({ json: makePreview(target) });
              },
              onRun: (route) => {
                itemsRef.items = [secondItem];
                return route.fulfill({ json: { ok: true, result: { grant: { id: "g-two", expires: Date.now() + 24 * 3_600_000 } } } });
              },
            }),
          });
          await page.goto(`${baseUrl}/?team=vibesquad&agent=rn-feature-lead`);
          const cards = page.getByTestId("tl-waiver-card");
          await cards.first().waitFor({ timeout: 20_000 });
          assert.equal(await cards.count(), 2, `both waiver cards should mount (${width})`);
          await cards.first().getByRole("button", { name: "See the details" }).click();
          await cards.first().getByRole("button", { name: "Allow this skip" }).click();
          await cards.first().getByRole("button", { name: "Yes, allow it" }).waitFor({ timeout: 10_000 });
          const secondBefore = await cardGeometry(page, 1);
          const firstBefore = await cardGeometry(page, 0);
          await cards.first().getByRole("button", { name: "Yes, allow it" }).click();
          await page.locator('[data-testid="tl-waiver-card"][data-waiver-outcome="done"]').first().waitFor({ timeout: 5_000 });
          await page.waitForTimeout(120);
          const firstAfter = await cardGeometry(page, 0);
          const secondAfter = await cardGeometry(page, 1);
          if (secondBefore && secondAfter) {
            assert.ok(Math.abs(secondAfter.cardTopInContent - secondBefore.cardTopInContent) <= 2, `second card shifted in content by ${secondAfter.cardTopInContent - secondBefore.cardTopInContent}px on tap (${width})`);
          }
          if (firstBefore && firstAfter) {
            assert.ok(firstAfter.insideScroller, `first result card must be inside scroller (${width})`);
            const firstAlignedEnd = await cards.first().evaluate((el) => Boolean(el.closest(".tl-waiver-slot-align-end")));
            if (!firstAlignedEnd && firstBefore.cardTopInViewport >= 0) {
              assert.ok(firstAfter.cardTopInViewport <= firstBefore.cardTopInViewport + 4, `first result card dropped (${width})`);
            }
          }
          await page.locator('[data-testid="tl-waiver-card"][data-waiver-state="settled"]').first().waitFor({ timeout: 5_000 });
          const firstSettled = await cardGeometry(page, 0);
          assert.ok(firstSettled && firstSettled.gap <= 2, `first settled slot kept blank gap of ${firstSettled?.gap}px (${width})`);
          if (width <= 600 && firstAfter && firstSettled) {
            const topShift = Math.abs(firstSettled.cardTopInViewport - firstAfter.cardTopInViewport);
            assert.ok(topShift <= 48, `two-card phone result jumped ${topShift}px at 0.8s: after=${JSON.stringify(firstAfter)} settled=${JSON.stringify(firstSettled)}`);
          }
          assert.match(await cards.nth(1).innerText(), /feat-billing/);
          if (SHOTS_DIR) {
            await page.screenshot({ path: join(SHOTS_DIR, `waiver-two-cards-${width}.png`), fullPage: false });
          }
          await page.close?.();
        }
      }

      // J. Code L1 / UX L1: Read-only viewers get a non-interactive explanation (no approve buttons); bug-tester gets nothing
      for (const health of [
        { ok: true, lanEnabled: false, localAccess: "read-only" },
        { ok: true, lanEnabled: false, role: "read-only" },
        { ok: true, lanEnabled: false, role: "bug-tester" },
      ]) {
        const isReadOnly = health.localAccess === "read-only" || health.role === "read-only";
        const itemsRef = { items: isReadOnly ? [] : [liveItem] };
        const { page } = await openPage({
          url: null,
          contextOptions: { viewport: { width: 1440, height: 900 }, colorScheme: "dark" },
          initScript: makeInit("dark", "default"),
          routeHandlers: [
            ...makeRoutes({
              entriesByAgent: { "rn-feature-lead": liveEntries, "rn-overlord": [] },
              itemsRef,
              health,
            }).filter(([pat]) => !(isReadOnly && pat === "**/__vibesquad/decisions")),
            ...(isReadOnly ? [["**/__vibesquad/decisions", (route) => route.fulfill({ status: 403, json: { error: "read-only" } })]] : []),
          ],
        });
        await page.goto(`${baseUrl}/?team=vibesquad&agent=rn-feature-lead`);
        if (isReadOnly) {
          await page.locator(".tl-assistant").first().waitFor({ timeout: 20_000 });
          await page.getByTestId("tl-waiver-card-readonly").first().waitFor({ timeout: 10_000 });
          assert.match(await page.getByTestId("tl-waiver-card-readonly").first().innerText(), /Only the owner device can allow this/i);
          assert.equal(await page.getByTestId("tl-waiver-card-readonly").first().getByRole("button").count(), 0);
        } else {
          // bug-tester routes to Alpha Tester Desk without the owner chat surface
          await page.waitForTimeout(600);
          assert.equal(await page.getByTestId("tl-waiver-card-readonly").count(), 0);
        }
        assert.equal(await page.getByTestId("tl-waiver-card").count(), 0, `must not mount waiver card for ${JSON.stringify(health)}`);
        await page.close?.();
      }
    });
  });
});
