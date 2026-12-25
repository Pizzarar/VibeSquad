# Release record: VibeSquad v0.5.0 (stable, draft)

> **Status: DRAFT — UNPUBLISHED.** No tag created, no release published, no final freeze commit yet. Prepared from `origin/master` at `7b470f7ba`; final commit, builds, hashes, audits, and approval are pending.

| Field | Value |
| --- | --- |
| Status | draft (unpublished) |
| Version | 0.5.0 |
| Channel | stable |
| Frozen commit | TBD (draft prepared against `origin/master` `7b470f7ba`) |
| Release commits | `dc9a55f92` (version strings bumped to `0.5.0` in `package.json`, `package-lock.json`, `src-tauri/tauri.conf.json`, `src-tauri/tauri.android.conf.json`, `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock`); `196fc9aec` (gitleaks test-fixture allowlist) |
| Requester | Release Desk |
| Approval | TBD (owner go pending) |
| Release URL | TBD (unpublished; no tag) |
| Range | `v0.4.0..7b470f7ba` (`v0.4.0` = `fa4fa8cf0`): 4859 commits, 825 first-parent merges (1299 total merges), 3868 files changed |

Target artifacts: Windows installer (minisign updater-signed; Authenticode waiver carried over with `NO-AUTHENTICODE` marker) and Android APK (release-key signed, or desktop-only fallback if Android signing is deferred). `latest.json` will carry `windows-x86_64` and `android-aarch64` when the APK ships.

## Tests
Pending final frozen commit.

- Windows full suite (with built exe): TBD (expected 0 fails)
- Linux full suite: TBD
- Release-path test list (`SPEC.md`): TBD
- Typecheck: TBD
- Skip census: TBD

## Build
Pending final frozen commit.

- Windows desktop build + minisign updater sign: TBD
- Privacy host-path scan (UTF-8 + UTF-16LE, 0 hits): TBD
- Android APK build + release keystore sign (`apksigner verify --print-certs` + cert SHA-256 pin): TBD
- Licenses file baseline at `7b470f7ba`: `public/THIRD-PARTY-LICENSES.txt` sha256 `28e943820ccc5d9243bb8af196f6f233cbe9c659f2d089142fd54bbe6604b518` (regenerate/verify at freeze)

## Artifacts (SHA-256)
| File | SHA-256 | Bytes |
| --- | --- | --- |
| VibeSquad-setup.exe | TBD | TBD |
| VibeSquad-setup.exe.sig | TBD | TBD |
| latest.json | TBD | TBD |
| VibeSquad.apk | TBD | TBD |
| VibeSquad.apk.sha256 | TBD | TBD |
| THIRD-PARTY-LICENSES.txt | TBD | TBD |
| NO-AUTHENTICODE (marker, not published) | TBD | TBD |

## Audit B1-B9
Pending final frozen commit and built artifacts.

| # | Check | Result | Evidence |
| --- | --- | --- | --- |
| B1 | secrets in diff + tree | TBD | Two passes: (1) git-log mode (`v0.4.0..freeze`) with `--config .gitleaks.toml`; (2) dir mode over a `git-archive` extract (`--no-git`) with `--config .gitleaks.toml` |
| B2 | secrets/personal data in artifacts | TBD | Whole-payload scan (NSIS + APK, UTF-8 + UTF-16LE, `--config <repo>/.gitleaks.toml`) |
| B3 | telemetry / PII | TBD | Outbound host diff check |
| B4 | network exposure | TBD | Bind defaults and route/upgrade auth check |
| B5 | dependencies | TBD | `npm audit --omit=dev` and `cargo-audit audit -f Cargo.lock` |
| B6 | permissions/capabilities | TBD | Tauri capabilities, CSP, and Android manifest diff |
| B7 | update + signing integrity | TBD | Updater pubkey, minisign verify, `latest.json`, APK cert pin |
| B8 | provenance | TBD | Clean tree, tag matches commit, version strings match |
| B9 | credits and licenses | TBD | 15/15 new `CREDITS.md` "Thanks to" lines + 4 dependency lines included below (confirmed by Desk Buddy; all stay as credits) |

## Reviews
Pending final frozen commit.

| Review | Scope | Result | Commit |
| --- | --- | --- | --- |
| TBD | Tier A / delta | TBD | TBD |
| TBD | Artifact re-audit | TBD | TBD |
| TBD | P1 packaged review | Waived by owner for 0.5 (owner 'yes' in chat 12-25 after 9:15 AM ET, relayed by the Overlord); automated checks still run. | TBD |

## Findings
- Draft only; no audit run yet.
- Critical: none yet. High: none yet.
- P1 packaged review: Waived by owner for 0.5 (owner 'yes' in chat 12-25 after 9:15 AM ET, relayed by the Overlord); automated checks still run.
- B9: all 15 added `CREDITS.md` "Thanks to" lines are included in Release notes and confirmed by Desk Buddy to stay as credits.

## Known issues
- Windows codex/agy/opencode workers have no mid-turn command gate (no R6 sleep/poll refusal, no drain-time bg-shell refusal); git/mkdir PATH shim no-op on win32 (runner/git-guard.mjs:774). Still applies: runner turn-end checks, self-refusing guarded tools (release-gate, sign-windows, .githooks, push-guard), Claude drain-hook (Claude only).
- Not Authenticode-signed yet (owner waiver carried over); Windows SmartScreen may warn.

## Publish
Status: **draft** — not published, no tag created, no release assets uploaded.

## Release notes
# VibeSquad v0.5.0

Draft release notes for VibeSquad v0.5.0 (Windows installer and Android APK, pending final build and signing). Not Authenticode-signed yet, so Windows SmartScreen may warn.

### The new look (Shell v2)
- A redesigned workspace with a calmer four-column layout, a collapsible left project rail with Discord-style folders and a Sleep folder, a top station strip that swaps the center view in place, and refreshed light and dark themes.
- Crisp new mascot, chrome, and vignette artwork across the cockpit, plus a plain toggle to dial it back whenever you want.
- Built-in stations for Release, Playtest, Phone, Dials, Sound, Wireframe, Blueprint, Gallery, Darkroom, Storybook, and Conference, with clearer empty, loading, and read-only states.
- Faster, smoother navigation across Timeline, Map, and Home with input lag and page-freeze fixes, and readable layouts on wide screens.

### Timeline (Map and Donut)
- Timeline now tracks features and promises instead of just lanes, showing a full 14 days of merges with upcoming work on top and finished work folded away.
- New **Map** and **Donut** promise views show live workers, real changes, part links, sharper part pictures, and a larger Donut preview that opens full size.
- Map resizes cleanly with your window, shows when its data is stale, keeps itself current, and keeps keyboard focus properly trapped when a panel is open.
- Unknown work state is shown clearly so unfinished or unverified work is never mislabelled as shipped.

### One Chat
- One unified conversation brings your inbox ideas, handoff prompts, riff chips, brief updates, files-tab inline edits, permission replies, and decision answers together in one place with inline reply chips and receipts.
- Decision Desk folds into a single Needs-you surface with inline answers, Undo, chunked sending, sent/not-confirmed/closed notices, and saved drafts that survive leaving the page.
- Sent messages no longer stay stuck as "Sending" after a handoff or restart.
- Owner asks are picked up automatically as commitments, with deduping so resent messages do not create duplicates.
- Your Overlord chat stays one continuous conversation across handoffs, restarts, and provider switches, keeping your place and returning cleanly to your draft, while agent-to-agent noise folds out of the way.

### The phone app (Android redesign)
- The Android app (VibeSquad.apk) ships with 0.5.0, signed with the new release key. A phone with an older test build needs that build uninstalled first.
- Phones now open directly in the new look with simple tabs, a single Overlord chat, a cleaner phone menu with approval confirmations (plus RiffBot and Ask a second model access where available), and Look controls placed first in Settings.
- Pairing a phone is now a three-step flow (install, scan, Pair) with separate QR codes for the app download and pairing, while advanced options and browser-certificate fallback stay tucked away.
- Phone **Needs you** and **Limits** improvements: clearer single-item vs. undo-all labels, a capped Undo picker, larger touch targets, hidden desktop-only window buttons, and last-known usage limits shown with their age when readings are stale.
- Capture a screenshot of the phone screen and draw on it directly inside a bug report to point out exactly what needs fixing.
- Slide-to-confirm with a before/after diff sheet on phone Decide protects risky actions like sweep deletes, waiver grants, and shared-main catch-ups.
- Tighter phone padding, softer quota warnings, and improved layouts across short and narrow screens.
- Phone chat: the phone app's chat is now the same chat as on the PC.
- Android Back: pressing Back while the phone menu is open closes the menu instead of leaving the page.

### Other changes since v0.4.0
- **Release and version:** Bumped VibeSquad to `0.5.0` across desktop, Android, and Rust packages.
- **Phone screen pane, SDK, and try-on-phone:** Stream a real or practice Android device into a VibeSquad pane with single-owner stream leases, start and stop the practice phone from VibeSquad, and build/deploy any branch to a phone with cancel support and clear busy/unknown states. The Android SDK now defaults to the managed cache folder (`~/.vibesquad/cache/android-sdk`) with legacy fallback, and Android builds work on Linux hosts too.
- **Play-local cleanup:** Removed a private game address from tracked config and clarified the message shown when a repository URL is missing.
- **Darkroom:** New workspace to search generated art, ask for missing art, compare takes on a contact sheet, cut between stages, and preview audio in an audio dock.
- **Storybook Studio (V3):** Schema-validated narrative format with a CLI, live watch, interactive graph navigation and layout, path simulator, flag ledger, and a Godot StoryDB addon.
- **Wireframe, Blueprint, Gallery, and Conference:** Start wireframes from real screens with Mock, Boxes, and Diff views; browse your app map in Blueprint; pick per-role looks and compare project art in Gallery; and paste or drop images in Conference rooms with guest seats and clearer unavailable-model handling.
- **Providers, usage, and routing:** Added Codex ACP support, Grok Build (grok-sub) subscription pools and guest seats, Qwen/Llama pools and custom ACP providers, redesigned Usage tabs (Overview, Providers, Routing, Quality, Cost, Lanes), live quota cap messages, and a provider-disable toggle.
- **Playtest addon (0.2.x):** Exact click coordinates, screen jumps for review, timeout protection so a hung screen no longer locks Review, server-resolved version ids, and optional encounters data.
- **Desktop, terminals, and reliability:** Idle terminals no longer drop at 120 seconds, terminal streams resume seamlessly after disconnects, per-lane Crunch toggles, safe remote host config via `~/.vibesquad/remote-hosts.json`, browser relay hardening, deterministic third-party license output, and stronger Windows/Linux build and privacy checks.

### Known limitations
On Windows, Codex, Antigravity and OpenCode workers aren't stopped mid-turn by VibeSquad's command safety checks yet, so some guard rails only apply on Linux and macOS.

### Credits
- Implemented phone pane device host — Thanks to scrcpy by Genymobile (Romain Vimont)
- Implemented phone pane device stream bridge — Thanks to scrcpy by Genymobile (Romain Vimont)
- Implemented phone pane browser decode and input bridge protocol (protocol reference only, nothing vendored) — Thanks to ws-scrcpy by NetrisTV
- Implemented Grok Build (grok-sub) ACP subscription pool and usage meter — Thanks to Paseo by getpaseo
- Implemented Grok guest seat — Thanks to Paseo by Mohamed Boudra (ACP spawn pattern)
- Implemented Shell v2 interface redesign — Thanks to Carbon (redesign conference with Fable + Astra) by VibeSquad
- Implemented slide-to-confirm and diff sheet — Thanks to Carbon (redesign conference with Fable + Astra) by VibeSquad
- Implemented xAI row research — Thanks to Artificial Analysis (benchmarks) by Artificial Analysis
- Implemented the Darkroom media bin — Thanks to Sony Vegas by Sony Creative Software
- Implemented Darkroom workspace chrome — Thanks to Hypnospace Outlaw by No More Robots
- Implemented Codex ACP adapter (probe, pricing, plan-limit placeholder) — Thanks to codex-acp by Zed Industries
- Implemented Studio graph navigation — Thanks to React Flow by xyflow
- Implemented Studio graph layout — Thanks to Dagre by Chris Pettitt
- Implemented E4 mechanical worker prefix arm — Thanks to the harness-efficiency conference slate by Carbon (Gemini app pass)
- Implemented collapsible project rail folders — Thanks to Discord by Discord Inc.

**New Storybook Studio dependencies:**
- **Ajv 8.20.0** by Evgeny Poberezkin and contributors (MIT) — Storybook Studio JSON Schema validation for the server, CLI, and fixture tests.
- **yaml 2.9.1** by eemeli (ISC) — Storybook Studio YAML parsing for the server and CLI.
- **React Flow 13.1.0** by xyflow (MIT) — lazy desktop Studio graph navigation.
- **Dagre 3.1.5** by Chris Pettitt (MIT) — stable Studio graph layout.
