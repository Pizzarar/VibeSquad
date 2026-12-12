# UX review: usa-87 one box per provider (@usa, R1)

Date: 2026-12-12. Branch `usa-87-provider-boxes`, tip `c14d222c`. Reviewer: UX Reviewer (worker).
Scope: the redesigned Usage Overview, which now has one box per provider. I checked it against the owner's "a mess" complaint and the done-check in `docs/PLAN_USAGE_TABS_AND_PROVIDERS.md` (Addendum 12-12 15:51Z), plus the implementer's open question about bar colour.

**Verdict: FAIL 0/1/6** (0 critical, 1 major, 6 minor, plus 5 nits).

**The Overview boxes are good:**
- Each provider has exactly one box, sorted worst first.
- Sub-accounts nest under their provider, and the boxes say only "% left".
- Off and not-installed providers are dimmed and sorted last.
- Codex says "no limit data yet".
- Spend is real: Claude shows $260 today.
- No text is truncated, there is no sideways scroll, every text reaches at least 5.1:1 contrast, and there are no page errors in any combo.

**The major finding:** the owner's core complaint, that one view contradicts another, has moved one click away. Clicking a box name opens the Providers tab. That tab still says Antigravity is **ok · "99% · weekly"**, and its detail panel says "99% used". The box says **near cap · 1% left**.

**Bar colour:** I've made the implementer's call. Yes, the fill should carry status. The amber and pink meter sprites already exist (see m1).

## Method

- **Harness:** `~/.vibesquad/scratch/VibeSquad/usa-87-uxr1/drive.mjs`, adapted from the usa-86 R4 harness.
  - The app is the real `dist/index.html?demo`, rebuilt from `c14d222c` (`UI_OVERLAP_REBUILD=1`) and served from a local static server.
  - `/__vibesquad/providers/usage` is mocked. Transitions are off, the timezone is America/New_York, and TMPDIR is `~/.cache/vs-test-tmp/usa-87-ux1`.
- **Data:**
  - `live.json`: a fresh `getUsageAsync()` from this branch's `server/providers-catalog.mjs`. It has 4 registry providers: Claude, Codex, Antigravity and OpenCode.
  - `stress.json`: live plus 3 made-up providers:
    - a stale custom "Kimi K2 (custom provider with a long name)" with 2 live agents;
    - "Qwen Code", status `off`;
    - "Aider", status `not installed`.
- **Screens:**
  - Phone: 390x844 (touch).
  - Desktop: 1920x1080.
  - 4K: 3200x1800, Boring dark and Fun light.
  - Phone and desktop each ran Boring and Fun × light and dark.
  - Fun desktop is the real Fun layout (Squads screen, then the Usage panel), not Boring with `data-vibe` flipped (see n5).
- **Per box I recorded:** order, chip, why-line, each bar (text, fill % against track, fill colour and sprite, "% left" colour, the gap between the window label and the bar, bar left and right edges), sub-account indent, footer, and any clipped or ellipsed text. I also measured the contrast of every text class against its painted background.
- **Consistency probe:** I opened the Providers tab, then the Antigravity detail, in Boring and Fun.
- **Tests:** `node --test test/usage-provider-boxes.test.mjs test/usage-providers.test.mjs` gave tests 24, pass 22, fail 0, skipped 2 (the opt-in shots tests).
- **Implementer's shots:** reviewed. Their "fun-*-1080" shots are the Boring layout with `data-vibe` removed (`test/usage-providers.test.mjs:346`), which is the harness artifact the brief mentions.

## Status vs the owner's complaint (spec "What the screenshot shows")

| Before usa-87 | Now | Evidence |
|---|---|---|
| Cards were one per window, so Gemini was split, with Claude between its two cards | **Fixed.** One Antigravity box holds 5H, then WEEKLY, with the 3rd-party pool indented 24px under it. | `d-boring-dark-view.png`, `p-fun-dark-boxes.png` |
| The strip contradicted the cards ("99% · weekly ok" against "1% left") | **Fixed on Overview:** the strip is gone. **Still open one click away:** the Providers tab row and detail (see **M1**). | `c-boring-dark-providers-detail.png` |
| DeepSeek, Qwen/Llama and the 3rd-party pool had no provider row | **DeepSeek and the pool: fixed.** DeepSeek credit nests under OpenCode, and the pool nests under Antigravity. **Qwen/Llama:** there is no data source (n4). | `d-boring-light-boxes.png` |
| `$0 today` everywhere | **Fixed.** Claude shows today $260 / 7d $3166, and Antigravity $0.47 / $377. These match the Providers tab exactly. Codex and OpenCode $0 are real (no runs today). | `d-boring-dark-view.png` |
| Spec: status chip worst first | **OK.** Live order: OpenCode capped, Antigravity near cap (1% left), Claude near cap (34% left, ETA before the reset), Codex ok. Stress order: … Claude, Kimi stale, Codex ok, Qwen Code off, Aider not installed. | `s-d-boring-dark-boxes.png` |
| Spec: off and not installed dimmed and last | **OK.** Opacity 0.6 with a dashed border. | `s-d-fun-light-boxes.png` |
| Spec: "% left" only on Overview | **OK.** No "% used" anywhere in `usage-limits`, in any combo. | logs `run-*.log` |
| Spec: Codex "no limit data yet" plus spend | **OK** (the chip wording is m5). | all `*-boxes.png` |
| Spec: a custom provider gets a box | **OK.** "Kimi K2 (custom…)" wraps to 2 lines with nothing truncated. Its "custom" tag and stale chip show, and its footer reads "live: 1 reviewer · 1 worker". | `s-d-boring-dark-boxes.png` |

## Invariants

- **Counts agree:** spend matches. **Status and limit figures do not match (M1).** Box against Providers tab, per provider:

  | Provider | Overview box | Providers tab |
  |---|---|---|
  | Antigravity | near cap, 1% left | ok, "99% · weekly" |
  | Claude | near cap | ok, "66% · weekly" |

- **Exactly one selected tab:** OK.
- **Nothing that explains WHY is truncated:** OK.
  - `scrollWidth > clientWidth` with ellipsis: none in any of the 11 combos.
  - Claude's "near cap" at 34% left is explained in place by "hits cap ~Sun 06:07".
- **No sideways scroll:** OK. `document.scrollWidth` is 390, 1920 and 3200.
- **Readability gate (art direction U4, WCAG at least 4.5:1):** OK. The worst text in each combo:

  | Combo | Worst contrast | Element |
  |---|---|---|
  | Boring light | 8.53 | chip and "% left" |
  | Boring dark | 5.11 | the 10px "CREDIT"/window label, and the "ok" chip |
  | Fun light | 5.66 | "near cap" chip and "13% left" |
  | Fun dark | 7.02 | — |

## Findings

### Critical
None.

### Major

#### M1 · The Providers tab still contradicts the Overview box, and the box links straight to it
- **Job hurt:** 2 (monitor work: "can I keep routing to Gemini?"). This is the same failure the owner called "a mess": two views of one fact disagree, so neither can be trusted.
- **Evidence** (`c-boring-dark-providers-detail.png`, Boring and Fun identical). Clicking the "Antigravity (Gemini)" box name calls `pickProvider(id, "providers")` and lands on:
  - the table row: status **ok**, Nearest limit **"99% · weekly"**. That reads as 99% *left*, the opposite of the box's "1% left". The row sorts **last**, below Codex.
  - the detail: chip **ok**, then "weekly **99% used**", "5h 0% used", and the pool rows "87% used" and "0% used".
  - the same split for Claude: the box says **near cap**, the tab says **ok, "66% · weekly"**.
- **Cause:**
  - The box status is computed client-side only: `boxStatus` (`src/usageHelpers.ts:1446`) adds near cap at 90% or more used, or an ETA before the reset.
  - The tab still renders the server's `r.status`:
    - `src/UsageDashboard.tsx:578` (row chip);
    - `src/UsageDashboard.tsx:157` (detail chip).
  - The server status (`server/providers-catalog.mjs:4371-4373`) has no near cap.
  - "% used" wording remains in two places:
    - `providerLimitText` (`src/usageHelpers.ts:1339`, "99% · weekly");
    - the detail (`src/UsageDashboard.tsx:172`, "% used").
  - The spec says: "Use '% left' wording everywhere, never '% used' next to it."
- **Fix:** give the tab the same status and wording as the box.
  - **Preferred:** add `near cap` to the server status (same rule: own windows at 90% or more, or an ETA before the reset; pools and credits excluded). Then every consumer agrees, including alerts and failover. `boxStatus` then just passes it through.
  - **Smaller:** call `boxStatus(r, now)` at `:157` and `:578`.
  - **Either way:**
    - change `providerLimitText` to "1% left · weekly";
    - change the detail rows to "N% left";
    - sort the table worst first, or at least make its default sort the box order.
  - **Test:** for one fixture at 99% used, the Overview chip, the Providers row chip and the detail chip all read `near cap`, and none of the three surfaces contains `% used`.
- **Files:** `src/UsageDashboard.tsx`, `src/usageHelpers.ts`, optionally `server/providers-catalog.mjs`, plus tests.
- **Effort:** S.

### Minor

#### m1 · The bar fill stays teal at 1% and 13% left. Fill colour should carry status (the open question: yes)
- **Job hurt:** 2. The bar is the strongest glance cue in the box.
  - Today the Antigravity weekly bar at 1% left is a teal sliver, and the pool at 13% left is a teal stub.
  - Only the 12px "% left" text and the chip turn amber or pink. A glance at the bars reads "all healthy".
- **Evidence:** `d-fun-dark-boxes.png`, `p-boring-dark-view.png`. The computed `background-color` already follows the level (pink 214,63,136 or 255,104,168; amber 255,193,94). But `background-image: var(--u3-meter-teal)` paints over it in **both** vibes: the rule at `src/styles.css:5752` is global, so Boring gets the sprite too.
- **Why the sprite isn't a blocker:**
  - `meter-amber-{light,dark}.png` and `meter-pink-{light,dark}.png` already ship (`src/styles.css:5581-5582`, `:5641-5643`).
  - `.meter.warn` / `.meter.alert` already swap to them (`:5753-5754`).
- **Fix:**

  ```css
  .usage-pbar.usage-warn .usage-bar-fill { background-image: var(--u3-meter-amber); }
  .usage-pbar.usage-hot  .usage-bar-fill { background-image: var(--u3-meter-pink); }
  ```

  Keep the teal track. A stale bar (`.is-stale`) should stay muted teal, so stale never reads as healthy *or* as alarmed. Apply this together with m2 so the colours mean the same as the chip.
- **Files:** `src/styles.css`. **Effort:** XS.

#### m2 · Bar colours don't match the chip: pink means "capped" on the chip, "near cap" on the bar
- **Evidence:**
  - Claude: amber **near cap** chip, but "34% left" in **pink** (`d-boring-dark-view.png`).
  - Antigravity: amber chip, "1% left" pink.
  - "not installed" also uses the pink capped colour (`src/styles.css:6678`) on a dimmed box (`s-d-boring-dark-boxes.png`).
- **Cause:** `limitBar` sets `level: "hot"` for 90% or more used **or** an ETA hit (`src/usageHelpers.ts:1425`). The chip maps exactly that case to amber "near cap". Pink is the chip's capped colour.
- **Fix:**
  - `hot` (pink) only when `used >= 100` or the credit is capped.
  - `warn` (amber) for near cap (90% or more, or an ETA before the reset) and for 70–89%.
  - The "not installed" chip should use the muted colour, like `off`.
- **Files:** `src/usageHelpers.ts:1425`, `:1441`; `src/styles.css:6678`. **Effort:** XS.

#### m3 · Bars in one box have different lengths, so a full bar looks shorter than an empty track
- **Evidence:** in the Antigravity box, 5H is **150px** and WEEKLY is **165px** at 1080p (left edge 730; right edges 881 and 895). On phone they are 217px and 232px. The pool rows show the same difference.
  - The 100% bar ends 15px before the 1%-left track, so comparing windows by length is wrong.
  - "WEEKLY" sits **5px** from its bar in Fun (10px in Boring); "5H" sits 34px from its bar.
- **Cause:** each `<li class="usage-pbar">` is its own grid with an `auto` "% left" column (`src/styles.css:6663`, phone `:6701`), so the bar column is whatever that row's text leaves over.
- **Fix:**
  - give the last column a fixed width, e.g. `grid-template-columns: 3.6em minmax(40px,1fr) 7.5ch`, with "% left" right-aligned;
  - or use `display: grid` with `subgrid` on `.usage-pbars`;
  - widen the label column so "WEEKLY" gets the same 8px gap as the others.
- **Files:** `src/styles.css`. **Effort:** XS.

#### m4 · The OpenCode box states the DeepSeek credit twice, with two different minus signs
- **Evidence:** the why-line reads "cli cap · DeepSeek credit **−**$0.06" (U+2212). Directly below it, the sub-account reads "DeepSeek credit / CREDIT **-**$0.06 left / capped · alerts paused" (hyphen). That is 3 lines for one fact, and "-$0.06 left" reads oddly: what is left is a debt.
- **Cause:**
  - The server builds the why-line with the credit appended (`server/providers-catalog.mjs:4371`).
  - The box keeps it for capped status (`src/usageHelpers.ts:1470`).
  - The bar text comes from `formatCreditBalance` (hyphen).
- **Fix:**
  - When the box has a capped credit sub-account, drop the credit clause from the why-line. "cli cap" alone is jargon; prefer "capped: DeepSeek credit used up".
  - Word a negative balance as "$0.06 overdrawn".
  - Use one minus glyph across the app.
- **Effort:** XS.

#### m5 · Codex shows an "ok" chip with no readings ever
- **Evidence:** the Codex box has no window data, no spend, no live agents, and the chip says **ok** (`d-boring-dark-view.png`). The spec still says Codex has no limit sampler, so "ok" is a claim nothing backs. It also sorts above any provider whose status is genuinely ok but which has a lower "% left".
- **Fix:** when a box has no bars and no subs, show a muted **"no data"** chip, ranked between `ok` and `off`. Keep "no limit data yet" as the body line.
- **Files:** `src/usageHelpers.ts` (`boxStatus`, `BOX_RANK`). **Effort:** XS.
- **Spec note:** the spec's status list doesn't cover a provider with no data. This adds one state; it doesn't change any decided rule.

#### m6 (pre-existing) · The provider boxes aren't first on Overview, and in Fun at 1080p they sit at the fold
- **Evidence:** in Fun 1920x1080, the boxes start at **y=821**, under the Squads cards, the 200px Perfection angel bezel and the bug inbox. Antigravity's pool rows are cut by the fold (`d-fun-light-view.png`). In Boring they start at y=483, after the inbox. At 4K everything fits.
- **Cause:** the Overview order is `AngelBezel` → `TriageCrt` → `secLimits` (`src/UsageDashboard.tsx:1337-1339`). That order predates usa-87.
- **Why it matters:** the lane spec says provider limit windows come first ("the main goal").
- **Fix:** render `{secLimits}` first. That is an owner call because it moves the @per Perfection art (see Owner decisions).
- **Effort:** XS.

### Nits
- **n1 (pre-existing) · No time zone on "hits cap ~Sun 06:07".**
  - `dayTime` uses the local clock with no zone (`src/usageHelpers.ts:240-243`).
  - The reset tooltips use `etDateTime`.
  - The owner's browser is in ET, so the time is right, but R15 wants "ET" in the text.
- **n2 (pre-existing) · "today" is a UTC day.** The spend tooltip says so, but at 7 PM ET "today" resets to $0. Consider an ET day, or label it "today (UTC)".
- **n3 (pre-existing, Fun only):** the sidebar "Provider signals" legend still says "% used" (`src/App.tsx:485`).
- **n4 (spec) · Qwen/Llama.**
  - `SUB_LABEL` has `qwen` and `llama` (`src/usageHelpers.ts:1402`), but no data carries them:
    - no Qwen/Llama models in `byModel` (OpenCode ran only `deepseek-v4-pro` and `deepseek-flash`);
    - none in `byProfile`;
    - none in `~/.vibesquad/profiles.json`.
  - Nothing is missing from the UI. The spec line "OpenCode → … Qwen, Llama" can't be met until such a profile exists (see Owner decisions).
- **n5 (test) · The usa-87 shots test doesn't capture the real Fun layout.** It removes `data-vibe` on the Boring layout (`test/usage-providers.test.mjs:346`), which gives a Boring layout with Fun skin. The real Fun desktop Overview lives on the Squads screen (`d-fun-light-view.png`). If future shots need Fun, set `app.vibe=fun` in prefs and open the Squads → Usage panel.

## Owner decisions
1. **Overview order (m6).** Should provider limits sit at the top of Overview, above the Perfection angel bezel and the bug inbox?
   - **Recommend: yes.** You named limits as the main goal, and in Fun at 1080p they are currently cut by the fold.
   - **Alternative:** keep the current order and shrink the bezel to a 60px strip on Overview.
2. **Qwen/Llama under OpenCode (n4).**
   - **Recommend:** show a sub-account only when a profile or usage exists for it, and drop the fixed "Qwen, Llama" from the spec until you add those profiles.
   - **Alternative:** always show muted "Qwen · not set up" and "Llama · not set up" lines under OpenCode.

The bar-colour question isn't an owner decision. I've made the call in m1 and m2: the fill carries status, and the colours match the chip.

## Screenshots (`docs/ux-usa87-r1/`)
All shots use the live snapshot from this branch's server unless marked as stress. Prefixes:
- `p-` phone 390;
- `d-` desktop 1920x1080;
- `k-` 3200x1800;
- `s-` stress fixture;
- `c-` consistency probe.

The full set (with Fun dark and light views at every size) is in `~/.vibesquad/scratch/VibeSquad/usa-87-shots/ux-r1/`.
- **M1:** `c-boring-dark-providers-detail.png`. Antigravity "ok · 99% · weekly" and "99% used", against the box's near cap and 1% left.
- **Overview, desktop:**
  - `d-boring-dark-view.png` (whole window);
  - `d-boring-light-boxes.png`;
  - `d-fun-dark-boxes.png` (teal fills at 1% and 13% left, m1);
  - `d-fun-light-view.png` (real Fun layout, boxes at the fold, m6).
- **Overview, phone:** `p-boring-light-view.png`, `p-boring-dark-view.png`, `p-fun-light-view.png`, `p-fun-dark-boxes.png`.
- **4K:** `k-boring-dark-boxes.png`.
- **Stress** (stale custom, off, not installed): `s-d-boring-dark-boxes.png`, `s-d-fun-light-boxes.png`, `s-p-boring-light-boxes.png`.
