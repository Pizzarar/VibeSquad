# PLAN: data-only model rows (idea-2721, @mod model-agnostic-ops), 12-17

Owner 12-17 12:40 PM ET: "let new OpenCode/ACP models be added from profiles.json as data (no code change), after the revamp.
Needs validator parity (family/pool/priceRef/privacy); review-eligibility proof gates stay code." Related: idea-2714 (model drift:
opencode, xAI key added 12-17). Docs-only plan; no code touched. Build after the registry revamp lands (Order below).

Note: `docs/PLAN_MODEL_REGISTRY_1212.md` and `docs/PLAN_GROK_SUB_POOL_1217.md` are not in this tree (origin/master 97bb981a); the
row schema comment at `server/provider-registry.mjs:38-77` and `validateModelRegistry` (`:1937`) are the live source.

## Goal and non-goals

A new model id under an EXISTING provider/pool (opencode, opencode-go, opencode-xai, opencode-qwen/llama, agy, codex) becomes a
one-line profiles.json add, validated like a code row, usable only by explicit pick or as a tracked watch row. Not in scope: new
providers or adapters (stay `providers.custom` / code), ladders, bestRoles, Tier A, review-eligibility proof, scores.

## What exists today (the facts the design rests on)

- `PROVIDERS` is `deepFreeze`d at import (`provider-registry.mjs:716`). `registry`, `rowsById`, `DEFAULT_TIER_LADDER`,
  `ROLE_PROVIDER_CHAINS` are import-time consts (`:893-898`). So a data row cannot be "merged into PROVIDERS"; it needs an overlay
  that the row readers consult. This is safe because routing tables only read `status === "active"` rows with bestRoles
  (`routingTables`, `:838`); a data row never is, so the frozen tables stay correct.
- Row readers that must see overlay rows: `modelRows()` (`:1543`, feeds `providerModesView`, `diffRegistry` default `rows`,
  `validateModelRegistry` default), `registryRow`/`modeRow`/`modelRowOf` (`:899-920`, `:1547`, via `rowsById`).
- Precedent for file-backed registry data: `providers.custom` loader (`setCustomProviderLoader`, `provider-registry.mjs:1161`;
  `readCustomProviderList`, `provider-failover.mjs:376`; stat-sig cache, 2 s recheck, fails to `[]`, test-isolated when no
  `VIBESQUAD_PROFILES_PATH`). Custom rows are already forced `off` unless `status:"active"` + bestRoles + clean privacy
  (`normalizeCustomEntry`, `:1106-1146`) but they create a new provider id, which is not our case.
- Persistence trap: `PROFILES_FILE_KEEP_KEYS = ["schemaVersion","providers","providerIcons","roles"]` (`profiles.mjs:368`). A new
  top-level `models` key would be dropped by `saveProfiles`/`profilesFileBody` (`:374`, `:817`). `providers.*` is kept and
  `writeProviderModes` copies `{...doc.providers}` (`:470`), so unknown `providers.*` keys survive.
- Writers: `providers.modes/modelModes/disabled` via `/__vibesquad/providers/{modes,disabled,budget,chain}` in the agent-allowed
  route list (`vibesquad-api.mjs:411-418`), gate `providerSwitchActor` (owner or Overlord), audit `auditProviderSwitch`. CLI:
  `vs provider list|mode|disable|enable|budget|reconcile`, `vs profiles chain set`.
- Validator rules to inherit (`:1937-2042`): status in active|trial|off|watch; `privacyUnverified` rows never active; `training:true`
  or `zdr:false` rows must be off (only exception: unverified grok-pool trial/watch, `isUnverifiedGrokPool`, `:1926`); trial/watch/off
  rows carry no bestRoles; watch needs family + source; active/trial need a real `pool`, `family` in `MODEL_FAMILIES`, and
  `priceRef` = "plan" or resolvable via `priceFor`; unique ids; `retireDate` shape; non-empty `source`; region gate rules.
- Drift: `diffRegistry` treats any id in `modelRows()` as known (`model-drift.mjs:71-80`), so overlay rows silence the "no registry
  row" card by construction. Existing watch seed: `DRIFT_SEED` rows (`provider-registry.mjs:107`), also data-shaped.

## Decided (what I checked, what I chose)

Checked, nothing to reuse as-is: `vs --help` (`vs provider mode <id>` sets routing modes only, cannot add a row; `vs profiles chain
set` is order only); `providers.custom` (new-provider scope, forces `off`/ladder opt-in, wrong blast radius); `providers.modelModes`
(per-model switch, ceiling comes from the row status, so it needs the row to exist first); `model-drift` (reports drift, adds no
rows); `review-eligibility.mjs` and `coordinator-profiles.mjs` (read rows via `familyOfProviderModel`/`modelRows`, never write).

1. **Location: `providers.models` in profiles.json**, an array of rows `{ provider, id, family, pool, priceRef, status, source,
   retireDate?, zdr?, training?, privacyUnverified?, label?, routeId?, goMonthlyCap?, peakBands?, notes? }`. Not a separate file
   (a second owner-edited file needs its own lock, atomic write, test isolation, restart-needs-build story; profiles.json already has
   all four) and not a top-level `models` key (dropped by `PROFILES_FILE_KEEP_KEYS`). Loader mirrors `readCustomProviderList`
   (stat-sig cache, `[]` on parse error, `[]` under the test runner without an explicit path), installed through a new
   `setDataRowLoader` next to `setCustomProviderLoader`.
2. **Merge is an overlay, not a mutation.** `PROVIDERS`, `registry`, ladders and chains stay frozen. A new `dataRows()` (memoized on
   the loader array, like `customProviders()`) returns the validated rows with `provider` attached and `dataRow: true`. `modelRows()`
   appends them; `rowsById` gets a lazy overlay lookup (`registryRow` checks frozen map first, then the overlay, so a code row
   always wins an id clash and a clash makes the data row invalid). Provider/pool/family names resolve only against existing
   `PROVIDERS` / `ROUTE_POOLS` / `MODEL_FAMILIES` (never customs).
3. **Fail closed, same validator.** Load runs `validateModelRegistry`'s per-row rules through a new exported `validateModelRow(row,
   ctx)` that the existing function also calls (one rule set, no copy). A row with ANY violation is dropped whole, never partially
   applied, and listed in `dataRowIssues()`: `[{ id, errors[] }]`. Surfaced in `vs provider list` (an "ignored data rows" block),
   the `/__vibesquad/providers/models` GET, and a once-per-signature server log line. Unknown extra fields: row invalid (strict
   allow-list), so a typo cannot silently carry a proof field.
4. **Hard limits (loader-enforced, tested as invariants):**
   - status is `trial|watch|off` only. `active` is refused: promotion is a code commit (needs bestRoles, scores, a ladder slot).
   - `bestRoles`, `trialRoles`, `roleScores`, `scoreSource`, `implementNormalMid`, `preferredFor`, `lateFor`, `spillLast`,
     `oneShotGuest`, `oneShotToolsOff`, `regionGated`-lifting, `key`, `replacedBy`, `alsoIds` are not accepted (invalid row). So no
     Tier A fit, no review-eligibility input, no guest proof, no ladder or chain slot.
   - `trial` requires verified privacy: `zdr:true`, `training:false`, a `source` URL, pool/family/priceRef all valid. Anything
     unverified or unknown is `watch` with `privacyUnverified:true` (tracked, never spawned). `zdr:false` or `training:true` is `off`
     only (same as code rows). xAI/grok-sub pools keep the existing unverified-trial exception only for code rows, not data rows.
   - Family must be an existing `MODEL_FAMILIES` key; model `lines` and the `weakest` floor stay in the family table (code), so a
     new data row on a lined family still obeys `automaticRung` and `reviewModelRequiresTierA`.
   - `pool` must be a pool whose runner is the row's provider and whose `modelPrefix` (if any) matches the id (the id-prefix
     check that `ROUTE_POOLS` already uses), so data cannot move a model into another pool's cap or budget.
   - Pools with `budgetRequired` (xAI) or `trial` ceilings keep their gates: the overlay row inherits `registryModeCeiling`
     (`manual-only` for trial) and `providers.modes` / `modelModes` switches.
5. **Who writes:** owner or Overlord only (`providerSwitchActor`), same lock (`withFileLock(getProfilesPath())`), same
   `auditProviderSwitch` trail, same agent-route allow-list entry. Workers, leads, Buddies and testers get 403, as for
   `providers.disabled`.
6. **API + CLI parity (no second path):** `GET|POST|PUT|DELETE /__vibesquad/providers/models` and `vs provider model
   list|add|remove`. Both call one writer `writeDataRows(patch)` that runs the validator BEFORE writing (a refused add returns the
   errors, nothing is written). Hand-editing profiles.json is still honoured and still validated at load (invalid = ignored +
   surfaced). `vs provider model add` takes `--provider --id --family --pool --price-ref --status --source [--zdr --training]`.
7. **Drift (idea-2714):** a drift id from the research (usa) becomes `vs provider model add --provider opencode --id <id> --family
   <f> --pool opencode --price-ref <ref> --status watch --source "<url>"`. `diffRegistry` already counts it known; the card
   closes itself. Promote watch to trial by re-adding with verified privacy; to active by a code PR.
8. **Order:** start after the registry revamp's current units merge (do not edit `provider-registry.mjs` in parallel with them);
   B1 first, since B2-B4 depend on its `dataRows()`.

## Blocks

| Block | Touches | Clashes with | Stakes | Reviewers |
| --- | --- | --- | --- | --- |
| B1 Loader + validator parity: extract `validateModelRow`, `setDataRowLoader`, `dataRows()`/`dataRowIssues()`, overlay in `modelRows`/`registryRow`/`rowsById`, allow-list + hard limits | `server/provider-registry.mjs`, `server/provider-failover.mjs` (reader), `test/model-registry-rows.test.mjs`, new `test/data-rows.test.mjs` | any open @mod registry unit (same file); `@usa` if it edits row readers | tierA-invariant (rows gate privacy and routing) | Opus Tier A + a second-family Tier A (Codex or Gemini) |
| B2 Writer + API + `vs provider model` verb (validate-before-write, lock, audit, owner/Overlord gate, route allow-list) | `server/profiles.mjs` (`writeDataRows`), `server/vibesquad-api.mjs`, `bin`/CLI verb file, `test/provider-modes.test.mjs`, new `test/data-rows-api.test.mjs`, `docs` verb list | `@desk` if it edits `vibesquad-api.mjs` route list | tierA-security (write-authority gate) | Opus Tier A |
| B3 Consumers: `vs provider list` + providers modes view show data rows and ignored-row issues; drift (`diffRegistry`, drift card text) and model picker read overlay; docs row recipe | `server/profiles.mjs` (`providerModesView`), `server/model-drift.mjs`, `src/` providers panel (read-only listing), `docs/lanes/model-agnostic-ops/SPEC.md` (row-add recipe + gate table row) | `src/` settings panel units | normal | Sonnet or cross-family Review |
| B4 Live proof: add one real drift id as a watch row and one verified-privacy trial row on a scratch profiles path; explicit pick spawns, ladder/chains/review-eligibility unchanged; paste evidence | scratch only, `docs/lanes/model-agnostic-ops/` evidence note | none | normal | Lead reads the transcript |

## What can run in parallel

| Pair | Parallel? | Why |
| --- | --- | --- |
| B1 then B2 | No | B2 calls B1's `validateModelRow` and `dataRows()` |
| B2 and B3 | Yes, after B1 | disjoint files except `profiles.mjs` (different functions); merge B2 first |
| B3 and any `src/` panel unit | Check | only if both edit the providers panel |
| B4 | After B1-B3 | needs the verb and the picker |
| Whole plan vs registry-revamp units | No | same file `provider-registry.mjs` |

## Test plan

B1 (`test/data-rows.test.mjs`, run with the registry suites `model-registry-rows`, `provider-registry`, `router-registry`,
`registry-audit`, `provider-modes`, `model-drift`):
- valid watch row loads, appears in `modelRows()`, `registryRow` is null for watch (same as code watch), drift counts it known.
- valid trial row (zdr true, training false, priceRef plan or priceFor id): `modeRow` ceiling `manual-only`; absent from
  `DEFAULT_TIER_LADDER`, `ROLE_PROVIDER_CHAINS`, `TIER_PROVIDER_CHAINS`, `eligibleReviewersForWriter`, `reviewCoverageWarnings`
  (deep-equal before/after loading the file).
- each refusal drops the whole row and lists it in `dataRowIssues`: status `active`; any bestRoles/trialRoles/roleScores/proof
  field; unknown field; unknown provider / pool / family; pool runner or prefix mismatch; id clash with a code row or another data
  row; `privacyUnverified` or `zdr:false` or `training:true` with status trial; missing source; bad priceRef; bad retireDate.
- code rows still validate identically (snapshot of `validateModelRegistry()` result before/after refactor is `[]`).
- malformed JSON, non-array `providers.models`, huge array (cap 200 rows): `[]`, no throw, no crash of the server load.
- test isolation: no read of the real profiles.json under the test runner without an explicit path.

B2: owner and Overlord pass; lead, Buddy, worker, tester get 403; refused add writes nothing and returns the error list; add then
remove round-trips and `saveProfiles` / roles-editor writes keep `providers.models`; CLI and API produce byte-identical files; audit
entry written; concurrent writers serialize on the file lock.
B3: `vs provider list` output includes data rows and the ignored block; drift text for a data-added id is silent.
Suite: `npm run build && npm test` in a worktree (foreground), plus the named files above before the full suite.

## Rollback

Everything is additive and keyed on `providers.models`. Remove the key (or `vs provider model remove <id>`) and the overlay is
empty: the registry, ladders and chains are byte-identical to today (they never depended on data rows). A bad loader release:
revert the B1 merge; profiles.json keeps an inert `providers.models` array that old builds ignore (old `PROFILES_FILE_KEEP_KEYS`
keeps `providers`). No migrations, no data conversion.

## Open items for the owner (none block B1)

- Row cap (lean 200) and whether `trial` data rows may appear in the model picker (lean yes, labelled "added by data").
- Whether Overlord may add rows in a hosted Squad or only the owner (lean owner + Overlord, as `providers.disabled`).
