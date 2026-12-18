# Review ladder — @mod

Owner, Dec 18, 2:03 PM ET and 2:05 PM ET — Sol and Grok should be viable
Review choices alongside Neon and Opus. Use Sol for the GPT reviewer seat;
GPT-authored commits still require an independent family at Tier A.
Astra and Fable are manual Review choices. Grok automatic eligibility follows
verified registry data under privacy card `ny-7413d3498e47a2ebc0ed`.

Anchors below are from local `origin/master` at `d140cf05`, which has the
Grok Build registry. Re-anchor against the integration base before dispatch.
Coordinate overlap with @bug idea-2743/G2 (Squad decision, Dec 18, 2:04 PM ET)
and @mod `coord-effort-medium` before editing the Codex rows.

| Block | Touches | Clashes with |
| --- | --- | --- |
| R1 · Sol and manual Review arms | `server/provider-registry.mjs`, `test/review-route-b3.test.mjs`, `test/ranked-routing.test.mjs` | R2 registry verification, @bug 2743/G2, coordinator effort |
| R2 · Grok activation contract | `test/grok-sub-review.test.mjs`, `test/provider-registry.test.mjs` | R1 integrated registry verification; privacy card gates live promotion |
| R3 · Review instructions | `server/review-rule.mjs`, `test/review-rule.test.mjs` | Land with R1/R2 so profile wording reflects shipped behavior |

R1–R3 may be prepared in parallel. Run the combined verification after all
three are integrated. File write scope is the table.

## R1 · Sol and manual Review arms

Stakes — `tierA-invariant`.

1. In `server/provider-registry.mjs:448–464`, Sol currently has
   `["review", "normal", "medium"]` and Astra includes Review in
   `["implement", "review", ...CODEX_COORDINATORS]`. Add Sol Review fits for
   `top`, `tierA-security`, and `tierA-invariant` at high. Remove only
   Review from Astra's generated fits. Keep its catalog entry and other role
   fits. This order scopes manual-only to Review because the owner request
   concerns the Review ladder.
2. In `server/provider-registry.mjs:1024–1031`, automatic candidates already
   require active rows and role fits. Before that check reject Astra and Fable
   for automatic Review, including a hosted prefix or advertised effort
   suffix, using the existing Fable explicit-only matcher and an Astra
   Review-specific match. Preserve explicit selection and the existing
   permission path. Fable already has no rung (`server/provider-registry.mjs:214`);
   retain its explicit Tier A arm so a properly authorized independent
   selection still works.
3. Add route cases beside `test/review-route-b3.test.mjs:492` and update
   Review's expected high/top model at both Tier A stakes. Cover capped agy,
   an independent Sol with no pin or override-auth, GPT among the writer
   families, unknown provenance, and exhausted independent options. Assert
   full-range writer exclusion with mixed writers. Assert the existing
   authorization and family checks still govern explicit Astra/Fable.
   At `test/ranked-routing.test.mjs:65`, split Review's Sol expectation from
   Astra's other roles. Cover stale/custom ladders and decorated Astra/Fable
   IDs, plus Neon and Opus remaining eligible when independent.

## R2 · Grok activation contract

Stakes — `tierA-invariant`.

1. Exercise the existing gate. `server/provider-registry.mjs:99–105` gives
   Grok Build `bestRoles: []`, trial fits, and `zdr: false`; lines 720–723
   register trial rows. Lines 847–858 distinguish shadow from active
   candidates. Lines 1024–1043 require an active fit for automatic routing
   and for Tier A pins. Keep `reviewLines: []` at line 297, which grants
   zero same-family routes.
2. Extend the fixture in `test/grok-sub-review.test.mjs:24–28` to exercise
   active, privacy-cleared Grok 4.7 with Review fits. Assert an independent
   automatic route using the fixture, cap handling, Grok writer exclusion,
   and strongest-line-only Tier A eligibility. Keep trial/shadow coverage.
   Extend the validator tests in `test/provider-registry.test.mjs` to
   assert active `zdr: false` and active `privacyUnverified: true` are
   rejected (`server/provider-registry.mjs:1992–1998`).
3. Live promotion is a later registry data change after the privacy card
   clears the exact account/pool. Give that row active status and the
   approved Review fits in `bestRoles`; Tier A fits belong to the strongest
   Grok Build line only (`server/provider-registry.mjs:2017–2021`). This
   order ships fixture coverage with the current shadow rows intact.

## R3 · Review instructions

Stakes — mechanical.

1. `server/profiles.mjs:89,151–166` renders `renderReviewRule()`. Update
   its source at `server/review-rule.mjs:155–160` with the automatic and
   manual eligibility rules and point readers to the live chain.
2. Extend the render assertions in `test/review-rule.test.mjs` to cover the
   updated text and the existing full base..tip requirement.

## Decided

- `vs profiles chain set` can reorder provider pools. Registry ordering
  derives from active role fits and ranks eligible rungs
  (`server/provider-registry.mjs:852`, `server/headroom-spill.mjs:17–36`).
  Use registry fits and keep custom order semantics.
- Checked for `review-line-99` in tracked sources and docs at the reference
  above. No literal match. The existing line policy is `topReviewAllowed`
  (`server/provider-registry.mjs:1014–1019`), plus `tierAArms` and
  `isExplicitOnlyModel` (`server/stakes-ladder.mjs:124`).
- Keep writer resolution and fail-closed routing in
  `server/spawn-route.mjs:265` and `server/review-rule.mjs:159`.
  Keep WF1 W1–W4 gates and authorized override semantics in place.
  If all independent routes are unavailable, the review waits.

## Verification and rollback

Run from the implementation worktree in the foreground.

```sh
node --test test/review-route-b3.test.mjs test/ranked-routing.test.mjs test/role-route.test.mjs test/review-override.test.mjs test/review-writer-eligibility.test.mjs test/review-writer-evidence.test.mjs
node --test test/grok-sub-review.test.mjs test/provider-registry.test.mjs test/review-rule.test.mjs test/profiles.test.mjs
node --test test/studio-scheduler-acceptance.test.mjs test/wf1-return.test.mjs test/wf1-return-api.test.mjs
```

Expect exit 0 and zero failures in each run. The first run proves independent
Sol fallback and refusal when independent capacity is absent. The second
proves shadow/live separation and privacy validation. The third checks WF1
regressions with the routing change in place.

Rollback R1 and R3 together to restore the previous Review default and
instructions. R2 adds coverage. If later Grok promotion needs rollback,
restore that row's shadow status and remove its automatic Review fits.
