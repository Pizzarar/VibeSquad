# Release record: VibeSquad v0.4.1-beta.1 (beta, Windows only)

| Field | Value |
| --- | --- |
| Version | 0.4.1-beta.1 |
| Channel | beta (prerelease, not Latest; rolling `beta` tag, title `VibeSquad Beta (0.4.1-beta.1)`) |
| Frozen commit | `a34dbe47` (branch `release/vibesquad-0.4.1-beta.1`); built and tested commit = TBD |
| Release commits | TBD (version bump + record commit on `release/vibesquad-0.4.1-beta.1`) |
| Requester | TBD |
| Approval | TBD |
| Release URL | TBD (expected `https://github.com/Pizzarar/VibeSquad/releases/tag/beta`) |
| Range | `v0.4.0..a34dbe47`: TBD |

Windows only. Authenticode status: TBD (follows the 0.4.0 owner waiver unless changed; `NO-AUTHENTICODE` marker if waived). Updater-signed with minisign. `latest.json` is Windows-only. No Android APK is built.

Version bumped in `package.json`, `package-lock.json` (2 entries), `src-tauri/tauri.conf.json`, `src-tauri/tauri.android.conf.json`, `src-tauri/Cargo.toml` and the `vibesquad-desktop` entry of `src-tauri/Cargo.lock`. Cargo.lock changed only on that version line, so no `licenses:refresh-cargo` was needed.

## Changes since v0.4.0
- **Idle terminals no longer die at 120 s (@bug PLAN_INBOX_1212B).** Desktop proxy: the pooled reqwest client in `src-tauri/src/main.rs` uses `read_timeout(120s)` instead of a total `.timeout(120s)`, which had cut every proxied SSE stream (terminals, `/events`, script logs) 120 s after open (commit `2350e8f4`). This part ships only in the new desktop binary.
- **Terminal stream resume (server + client).** `/stream?since=<n>` resumes a dropped stream with only the missed output, data events carry `n`, and `event: gap` is sent when the cursor has scrolled out (`5ff56ba0`). Terminal panes resume on the same id with capped 0.5/1/2/4/8 s backoff; the lost notice shows only on 404 and the "some output was lost" notice only on a gap (`3fe2219d`). The server half also takes effect on a server restart.
- **Release-path hardening (1130E/F/G).** Fail-closed updater credential read (idea-1232), deterministic `THIRD-PARTY-LICENSES.txt` across Linux and Windows (idea-1234), UTF-16LE and case-insensitive privacy scan (idea-1240), build-desktop taskkill scoped to this checkout's `VibeSquad.exe` and no absolute paths in its logs (idea-1245), home-path gate over all shipped files (idea-1241).

## Credits
- @bug lane (lead Bug13): PLAN_INBOX_1212B T1+T2 (builder rn-fbeee2d5c3ea), review Review-Sonnet PASS 0/0/1 at `02349fcf` (rn-ac1298aeca62). No `CREDITS.md` change.

## Tests
TBD (Windows full suite and Linux release-path list at the built commit).

## Build
TBD.

## Artifacts (SHA-256)
| File | SHA-256 | Bytes |
| --- | --- | --- |
| VibeSquad-setup.exe | TBD | TBD |
| VibeSquad-setup.exe.sig | TBD | TBD |
| latest.json | TBD | TBD |
| THIRD-PARTY-LICENSES.txt | TBD | TBD |

## Audit B1-B9
TBD.

## Findings
TBD.

## Publish
TBD.
