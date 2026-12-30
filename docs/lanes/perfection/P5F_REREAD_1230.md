# P5f legacy profile audit · December 30, 2026

**Gate not met.** The trailing 14 × 24 hours contained **132** legacy route lines. December 30 had **1** through 1:20 AM ET. The last hit was the VibeSquad lead handoff to `rn-518096ad7f07` at 10:22 PM ET on December 29 (`2026-12-30T03:22:57.450Z`).

## Method

- Snapshot cutoff `2026-12-30T06:20:16.838Z`. Count JSON metric entries whose text begins `route: ` and whose `reason=` contains the plus-delimited token `legacy-name`. This includes `failover+legacy-name`, counts route decisions, and excludes their separate `route-agent:` copies. See `server/hooks/agent-duties.ts:4440`, `:6397`, `:7449` and `server/spawn-route.mjs:871`.
- Scanned 18 local Squad team log files (`~/.vibesquad/teams/*/log.jsonl*`), 147 local lane/log JSONL files including matching rotations (`~/.vibesquad/logs/*.jsonl*`), and `~/.vibesquad/runner/runner.log`. All 133 matching lines from December 16 onward were in the team logs. Lane/log JSONL and runner contributed zero. Team split was VibeSquad 117, EFI 9, DRAT 2, team-9 2, Load Bearing 2, Red Frontier 1.
- For the seven UTC date buckets December 24–30, paired all 51 route lines to a same-team/lane `route-agent:` row within 10 seconds with the same route text, allowing the added suffix. Read the created event in `runner/agents` or `runner/agents-archive` and followed `vs.parent` or `vs.handoff-from` to the caller. For handoffs the predecessor supplies the role/lane, including runner-triggered rotations. For missing ancestry the destination lane is the fallback. The route metric omits the exact requested string. The name breakdown uses the created profile label, with the two Codex landings attributed to their recorded `vs.failover-from` name.

## UTC date buckets

| Date | Legacy routes |
|---|---:|
| Dec 16 | 2 |
| Dec 17 | 14 |
| Dec 18 | 7 |
| Dec 19 | 17 |
| Dec 20 | 7 |
| Dec 21 | 10 |
| Dec 22 | 13 |
| Dec 23 | 12 |
| Dec 24 | 9 |
| Dec 25 | 14 |
| Dec 26 | 20 |
| Dec 27 | 5 |
| Dec 28 | 0 |
| Dec 29 | 2 |
| Dec 30 (partial) | 1 |

December 17–30 contains 131 lines. The exact trailing 14-day total adds the December 16 line at `23:28:12.148Z`. December 16–30 as printed sums to 133.

## December 24–30

| Recorded legacy name | Routes |
|---|---:|
| Lead - Claude | 37 |
| Lead - Gemini | 12 |
| Brainstorm - Gemini | 1 |
| Implement - Gemini | 1 |

| Caller Squad / lane / role | Routes |
|---|---:|
| vibesquad / vibesquad / lead | 19 |
| vibesquad / solid / lead | 5 |
| vibesquad / bug-chaser / lead | 4 |
| vibesquad / android-app / lead | 3 |
| efi / efi / lead | 2 |
| efi / sim-core / lead | 2 |
| efi / audio / lead | 1 |
| efi / content-breadth / lead | 1 |
| efi / ui-shell-hideout / lead | 1 |
| efi / bug-runner / unknown | 1 |

Twelve additional caller groups tied at one. Ties in the table use alphabetical Squad/lane order.

## Callers to move

- **Lead successor engine (41/51).** `resolveLeadProfile` takes the stored coordinator default or inherited pick, walks stored-profile failover and sends the resolved name in both spawn labels and `VS_PROFILE`. Use the `lead` role input for automatic successors, with provider/model overrides where a choice must survive. Cover self (22), turn rotation (12), buddy (1), auto-250 (1), capped (1), hard-300 (1), and three handoffs with no trigger stamp. Verify saved owner choices through the same boundary. The Dec 30 successor carried `vs.profile-owner=1`.
- **Parent-linked spawns (8/51).** Migrate VibeSquad hub lead starts for Android (`rn-f9b248c5bf87`) and Solid (`rn-7c470b203ce2`), plus Buddy lead starts in Wiki (`rn-48809f6dc10e`), Bug Chaser (`rn-6fbaac8c3d6f`), Conference (`rn-8e1b3da4b446`), Usage (`rn-e7b52158a004`) and Desk (`rn-ce1710f31c3e`) to `lead`. Usage and Desk recorded a Claude legacy origin and landed on Codex. Move EFI Sim Core's lead worker dispatch (`rn-2b30ab3a72ce`) to `implement` with an explicit model override if needed. Parent IDs establish the caller. The route records omit the originating UI or CLI entry point.
- **Two starts lack caller ancestry.** Trace EFI Bug Runner's Buddy start (`rn-f74a02ae50a4`, `Brainstorm - Gemini`) and Load Bearing's automatic lead start (`rn-77fa32e19203`, `Lead - Claude`). Check the corresponding Buddy restart and coordinator start paths below.

## Source hits at ecbd01b35

Searched model-named profiles and short alias spawn arguments in `server/`, `src/`, `runner/`, `scripts/` and `docs/*.md`. This checkout has no `bin/`. The relevant literal and generated inputs are:

| File and line | Spawn input |
|---|---|
| `server/coordinator-profiles.mjs:145`, `:164` | Generates model/provider-named coordinator defaults and lane variants. |
| `server/lead-handoff.mjs:1947`, `:2040`, `:2783`, `:2819` | Stored coordinator names propagate to successor spawn labels and env. |
| `server/provider-failover.mjs:153`, `:196`, `:1407` | Legacy counterpart/chain literals feed stored-profile replacements, including the successor path. |
| `server/brainstorm.mjs:1077`, `:1097`, `:1176`, `:1275` | Buddy restart can inherit or default to a stored model-named profile and send it in env. |
| `src/skyZonesLogic.ts:205` | Coordinator start emits the picked profile name. |
| `src/prefs.ts:579`, `:583`, `src/TeamActions.tsx:216`, `:338` | New Agent preference fallback hard-codes `Implement - Sonnet`; the spawn labels can send the stored name. |
| `src/TeamActions.tsx:855` | Add Buddy can send the selected stored name. |
| `docs/UX_REVIEW_PROCESS.md:38` | Copyable guidance still mentions the `UX Reviewer - Opus` alias alongside the role command. |

Tests, fixtures, alias declarations used only for lookup, and historical UX examples were excluded from the spawn-input list. The referenced plan `docs/PLAN_PROFILES_ROLE_ONLY.md` is absent in this checkout. `docs/WORKFLOWS.md:11` documents role-name inputs and the legacy metric, and the audit uses the 14-day criterion supplied in the brief.

Keep the aliases until the measured route count reaches zero for 14 days after the callers migrate.
