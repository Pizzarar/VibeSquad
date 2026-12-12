# gitleaks triage (PLAN_INBOX_1212F F1, idea-2438)

Source: @rel's gitleaks 8.30.1 dir-mode scan of a `git archive` extract of origin/master 89039738 found 18 hits (generic-api-key 12, curl-auth-header 6) and failed stable 0.4.1 gate B1.
**Verdict: 18/18 are fake test fixtures or fixed test vectors. None is a live token, a private key, or key material.** Nothing to rotate.

Values below are elided on purpose, so this doc does not trip the scanner itself.

## Fix

- **Inline `# / // gitleaks:allow <reason>`** on each of the 18 lines (7e291893). The comment travels with the line, so the result is the same in git-log mode, dir mode and any extract. No `.gitleaksignore` fingerprints: they are bound to a path (dir mode) or to a commit plus path (git-log mode), so they never match across the B1 and B2 modes.
- **`.gitleaks.toml`** (29268ea7): `extend.useDefault = true` keeps every default rule. One `[[allowlists]]` entry lists 7 anchored exact secret values (`^...$`, regexTarget=secret), one `#` reason each. It covers the same fake values in older commits that predate the inline comments: git-log `v0.4.0..HEAD` found 8 hits in 159aef5d, bba77fb4, 0110e27f, 8aebaca8 and c71c64a6. It ignores no rule and no path. A canary scan with this config still flags a new generic-api-key and curl-auth-header, and drops only the allowlisted value.

## Table

| # | finding | file:line | verdict | evidence |
|---|---|---|---|---|
| 1-4 | generic-api-key | src-tauri/src/local_proof.rs:292, 295, 296, 439 | test vector (not secret) | The value is the nonce `"0123…cdef"` (the 16-char hex run 0-f, twice), passed as the HMAC *message* input `local_proof(TOKEN, nonce, port)`, not as a key. Every hit sits inside `#[cfg(test)] mod tests` (local_proof.rs:278-279), which rustc leaves out of release builds, so it never reaches the shipped binary. The test key `TOKEN` (`"ab"` × 32, :283) is a placeholder. The production token comes from runtime config (main.rs:2074, :2528). |
| 5-6 | generic-api-key | godot/tests/run_tests.gd:17, 18 | fake fixture | `DEV_TOKEN` / `DEV_TOKEN_2`, under the comment "B2b fixtures: never real tokens." (:16). Used only for token-file round-trip checks (:579-581). The Release and ReleaseCompiled presets exclude `tests/*` (export_presets.cfg:11, :59). Playtest (:35) and ReleaseCompiledUnsafe (:83) do not, so a Godot export from those presets carries these fake strings. That is harmless (they authorize nothing), and Godot exports are not part of the VibeSquad installer. |
| 7 | generic-api-key | test/android-signing.test.mjs:9 | fake fixture | `SECRET = "s3cr3t-…"`, a fake keystore password fed to `rotateAndroidKeystore` in the test only. |
| 8 | generic-api-key | test/drain-held-truth.test.mjs:373 | fake fixture | `ghp_ABCDEF…` (16 chars) is input to a `maskCommandSecrets` test. Real `ghp_` tokens have 36 characters after the prefix. |
| 9 | curl-auth-header | test/runner-health-live.test.mjs:182 | fake fixture | `Bearer tok_abc…` is input to a `redactCmdSecrets` test. |
| 10 | curl-auth-header | test/runner-health-live.test.mjs:183 | expected output / fake | The match spans :183-186: the expected output `Bearer [REDACTED]` plus the fake `live_…` input at :186. |
| 11 | curl-auth-header | test/mask-cmd-held.test.mjs:37 | fake fixture | The match runs into :41, `Basic dXNl…`, which is base64 of the literal `user:pass`. Masking test input. |
| 12 | curl-auth-header | test/mask-cmd-held.test.mjs:129 | fake fixture | `ghp_HELD…` / `Bearer sk-live-98…`: held-command masking test input. |
| 13 | curl-auth-header | test/mask-cmd-held.test.mjs:241 | fake fixture | `Bearer ghp_CLAUDELEAK…`: Claude tool-call masking test input. |
| 14 | curl-auth-header | test/mask-cmd-held.test.mjs:370 | fake fixture | `Bearer fake_perm_…`: ACP permission-title masking test input. |
| 15 | generic-api-key | test/sec-s3.test.mjs:232 | public test vector | the `Sec-WebSocket-Key` value (`dGhl…`) is the RFC 6455 §1.3 sample nonce (base64 of "the sample nonce"). |
| 16 | generic-api-key | test/runner-adapters.test.mjs:1007 | fake fixture | `OPENAI_API_KEY=sk-live1234…` (20 chars): `redactStderr` / `rpcErrorText` input. Too short to be a real OpenAI key. |
| 17 | generic-api-key | test/runner-adapters.test.mjs:1019 | fake fixture | `api_key: sk-live1234…`: `redactStderr` input. |
| 18 | generic-api-key | test/runner-adapters.test.mjs:1033 | fake fixture | `token=sk-secret…`: fake ACP stderr for the redaction test. |

## B2 (installer contents)

- The test files never ship. The Tauri bundle resources are `runtime` (tauri.conf.json:36-37), and sync-runtime mirrors only `public server cli runner`, skipping `*.test.*` (server/sync-runtime.mjs:76, :316, :338). godot/ is not in the desktop bundle at all.
- local_proof.rs: the nonce lives only in `#[cfg(test)]`, so by construction it is not compiled into the release binary. **This is not verified by a scan.** The forge has no cargo (so no build) and no 7z (so the NSIS installer can't be unpacked). If the desk runs B2 over an extracted 0.4.1 installer and gets a hit on `0123456789abcdef0123456789abcdef`, that contradicts the claim above and should be raised.
- Inline comments and `.gitleaks.toml` do not reach the installer extract, and they don't need to: none of these values is in it.

## Verification

See the F1 final report (commands and raw counts): git-log mode over `beta..HEAD` (`git describe --tags --abbrev=0` = `beta`) and over `v0.4.0..HEAD`, plus dir mode over a `git archive HEAD` extract.
