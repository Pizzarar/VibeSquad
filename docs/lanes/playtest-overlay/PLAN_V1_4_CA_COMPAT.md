# PLAN V1.4 · Godot can't parse the VS CA (critical nameConstraints)

Lane `@pto`. Buddy plan, 11-27, Crunch mode (auto). Found by PLAN_V1_3_PREFLIGHT V2 (worker rn-45f28c121582).

## Owner words (verbatim)
- "Pick your lean and go" (Crunch ON).

## Defect (evidence)
- Live CA `~/.vibesquad/tls/ca.crt` has `X509v3 Name Constraints: critical` (written at server/auth.mjs:423,
  from @and e61e08c2 idea-69 meshnet-ca).
- Godot's mbedtls refuses it: `Error parsing X509 certificates: -9570` (4.7.2) / `-98` (4.8-dev7) at
  token.gd:415 `pem_single_cert_der` ← transport.gd:152 `fetch_ca`. A control CA without the extension loads fine.
- So **the Godot addon can't pair with any VS install that has a constrained CA**, and the owner's done-check is blocked.
  Unit tests missed it because godot/tests/run_tests.gd:23 uses a fixture CA without nameConstraints.

## Decided
- Primitives checked: server/auth.mjs CA writer (:408-440), the existing CA rotation path from e61e08c2 (Meshnet host
  change), the addon's pinning (token.gd / transport.gd uses `TLSOptions.client(X509Certificate)`, so no X509 parse means
  no pinned TLS). No new command.
- Not acceptable: dropping nameConstraints entirely (it's @and's blast-radius limit on a CA that every device trusts),
  or `client_unsafe` with no pin (security hole).
- Lean: keep the constraint but mark it **non-critical**, if S1 proves (1) Godot 4.7.2 mbedtls then parses it and
  pins/verifies the leaf, and (2) the clients that matter still enforce it: Chrome/Chromium (BoringSSL), Android
  (Conscrypt, the @and APK), Firefox, and Node/openssl `verify`. If S1 says no, the lead picks a fallback and reports it
  to the Buddy before building (for example the addon pins a dedicated playtest intermediate). No silent workaround.
- Code change applies to **newly generated CAs only**. Rotating the live forge CA makes every paired device (phone APK,
  browsers, desktop app) re-trust it. That is owner-timed: it goes in the needs-you digest, not done by an agent.
- @and Buddy (CA owner) gets the plan path as an FYI. The lead proceeds unless they object.
- Stakes: F1 = **tierA-security** (CA generation).

## Decided 11-27 after S1 (Buddy, auto)
- **Route changed: addon-only, CA untouched.** S1 showed mbedtls never enforces nameConstraints (critical or not) and
  never checks the trust anchor's own signature. So `Token.load_ca` hands mbedtls a copy of the CA DER with only the
  nameConstraints extension removed (`der_without_name_constraints`); the pin/fingerprint/confirm step uses the original
  bytes. Godot security = identical to the non-critical route, with no RFC 5280 deviation, no rotation, no device
  re-trust. F1 (server) dropped; the needs-you rotation item is withdrawn. Worker rn-7db8565c4c02, commit 16210871 on
  `pto-ca-godot`; Godot 551/0 on 4.7.2 + 4.8-dev7 (old code 540/11 against the real CA fixture).
- Review focus (Tier A, different family): the hand-written DER parser (bounds on every length, nested lengths, long-form
  lengths, an extension list that is empty after the strip, other critical extensions still refused), and that the pin is
  computed on the original bytes.

## Blocks
| Block | Touches | Clashes with |
|---|---|---|
| S1 spike (Root cause, verify) | /tmp only: throwaway CAs critical vs non-critical; Godot 4.7.2 load + TLS handshake to a leaf from that CA; openssl verify + Chromium/Node enforcement of a non-permitted name | none |
| F1 server CA non-critical (Root cause) | server/auth.mjs CA writer, test/*tls*/*ca* tests | @and (CA code owner, idea-69); @forge-host (TLS runbook) |
| G1 Godot test uses the real CA shape (Root cause) | godot/tests/run_tests.gd fixture: generate the CA the way server/auth.mjs does (or a checked-in fixture from it); add a pinned-handshake test if headless allows | none |

Order: S1 → (F1 ‖ G1). G1 must fail on today's critical CA and pass after F1.

## Done-check
- S1: table per client (Godot 4.7.2 parse + handshake, openssl verify, Chromium, Node, Android if checkable) for
  critical vs non-critical, raw output.
- F1: tests prove a new CA has non-critical nameConstraints with the same permitted set; Tier A review 0H/0M;
  `vs verdict` exit 0; full suite 0 branch-only fails.
- G1: Godot suite green with the real-shape fixture; red against the old critical shape (pasted).
- Then re-run PLAN_V1_3 V2 against a forge instance with a new CA (a scratch VIBESQUAD_HOME on a spare port is fine) →
  pair, report, reply under 5 s.

## Needs-you (digest)
- None (route needs no rotation).

## Lead
Pla2 rn-e6e0ce27f5dd. Merge in a worktree from origin/master, push origin.

## Out of scope
Bridge install on the forge (bridge runs on the dev PC over SSH by design), headless screenshot, tester mode.
