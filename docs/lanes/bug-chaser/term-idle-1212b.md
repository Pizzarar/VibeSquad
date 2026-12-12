# term-idle-1212b: which hop ends an idle terminal stream (PLAN_INBOX_1212B T1)

## Verdict
**The hop is the desktop app's local proxy. It is not the server and not the relay.** `build_http_and_ws_clients`
builds the pooled reqwest client with `.timeout(Duration::from_secs(120))` (src-tauri/src/main.rs:979-984). In reqwest
0.12 (locked 0.12.28) `ClientBuilder::timeout` is a *total* deadline: it runs "from when the request starts connecting
until the response body has finished". The proxy streams the upstream body straight into the webview
(`Upstream::Pooled(r) => Body::from_stream(r.bytes_stream())`, main.rs:2475; served at :2809). Nothing overrides the
timeout per request (send_upstream, main.rs:2695-2729). So every stream proxied through the pooled client is cut
**120 s after it opens**, whether or not it is idle, and the `: ping` frames can't help. The webview's fetch body then
ends without an `exit` event, and vsStream calls onLost, which prints LOST_NOTICE (src/vsShells.ts:63, src/terminalIo.ts:10-11).

Which desktop setups go through the pooled client:
- **Remote mode** (mainpc → server PC over https): always. This is the owner's setup. The desktop has no relay mode
  since the P3 relay cut (main.rs:210, :253, which map legacy "relay" to local).
- Local mode with no token: also the pooled client (main.rs:2695-2711).
- Local mode with a token goes through `send_proven_local`, a hyper connection with no total timeout, so local desktop
  terminals are not affected.

"A minute or two" fits: the pane dies about 2:00 after it opened (or re-subscribed), and a user who walked away reads
that as "idle". The same cut hits `/events` and script-log streams through the proxy; EventSource auto-reconnects
(src/runnerBridge.ts:334), so those failures are masked.

Caveat: there is no cargo on this box, so the proxy cut is proven from code plus reqwest's documented semantics, not
from a live run. **Owner check on mainpc:** open a terminal and don't touch it. The lost notice should appear about 2:00
after opening (not after the last keypress), and a terminal you keep typing in should die at 2:00 too.

## Measured hops (scripts/repro-term-idle.mjs, 2026-12-12, real handleTerminalsApi + TerminalManager, pty=true, 200 s)
```
  0.0s [setup] node http server.requestTimeout=300000 headersTimeout=60000 keepAliveTimeout=5000 timeout=0
  0.0s [a-direct] status 200 text/event-stream
 20.0s [b-bridge] ping #1 forwarded (": ping\n\n")      20.0s [a-direct] ping #1
 60.0s [c-dispatch] resolved status 504, body 0 bytes
 ... pings every 20 s on both a and b through 180.1s (#9)
 200.0s a: ALIVE, b: ALIVE after 9 pings (closed by the harness)
```
| Hop | Result | Evidence |
|---|---|---|
| (a) Direct HTTP to the server | Alive at 200 s, 9 pings received | The server sets no response timeout: serve.mjs:453 https / :479 http use Node defaults, and `requestTimeout` covers request receipt only |
| (b) Relay SSE bridge (`createInProcessStreamBridge`, relay-tunnel.mjs:440-519) | Alive at 200 s. `: ping` comment frames **are forwarded** verbatim (it sends every chunk, with no line filtering and no timer) | run log above |
| (c) Relay buffering dispatcher (`createInProcessDispatcher`, relay-tunnel.mjs:416) | **504 with an empty body at 60.0 s** | run log above |
| (d) Desktop proxy, pooled reqwest | Cut at 120 s from open (by code, not run) | main.rs:982, :2475, :2809 |

### Side finding (relay clients, not the owner's symptom)
relayFetchShim routes `fetch()` of `/__vibesquad/*` to `client.fetch`, an http frame that ends up in the buffering
dispatcher (relayFetchShim.ts:4). Only `EventSource` goes to the stream bridge (:6). vsStream uses `fetch()`, so a
relay-paired browser or APK opening a terminal stream gets nothing for 60 s and then a 504. And because the
`if (!res.ok || !res.body) return;` at vsShells.ts:40 returns *before* the onLost line, the pane stays silently blank.
Queue this as a separate @bug item (relay plus client; tierA-security if the shim or tunnel changes).

## What the server exposes for T2
- No boot or build id in `/api/health` (vibesquad-api.mjs:631-656). It isn't needed: terminal ids are random per process
  (`tm-<12 hex>`), so after a real restart `GET /__vibesquad/terminals/<id>/stream` returns a **404**
  (terminals-api.mjs:44, where subscribe throws for an unknown id before the 200). A 404 on re-subscribe means "shell gone"; anything else is a
  transport drop.
- Replay: `subscribe()` replays the whole retained scrollback `t.buf` first (terminals.mjs:149-152). A naive re-subscribe
  prints that scrollback twice. Cursor reads already exist for poll (`poll(id, since)`, terminals.mjs:164-173, with
  `next` and `dropped`).

## Proposed T2
1. **Hop fix (desktop, src-tauri/src/main.rs):** drop the client-wide `.timeout(120s)` on the pooled client. Use
   `.read_timeout(Duration::from_secs(60))` instead, a per-read idle timer that the 20 s pings keep resetting, so a
   dead upstream is still caught. Callers that want a hard deadline already set one per request (`.timeout(...)` at
   main.rs:941, :2435, and others). Add a proxy test: a streamed upstream body that is still alive past the old deadline
   (use a short injected timeout in the test, not 120 s). Live-Needs: a desktop rebuild (the app's own update), plus
   build and frontend-reload for the client part.
2. **Client resume (src/vsShells.ts, src/terminalIo.ts, src/TerminalPanel.tsx):** when the stream ends without `exit`
   (including a `!res.ok` answer, so fix the early `return` at :40), re-subscribe to the same id with backoff
   (0.5/1/2/4/8 s, capped). Treat a **404** as "shell gone" and show the restart/LOST notice then. For any other drop,
   reconnect quietly. Avoid the duplicate replay with a server `?since=<cursor>` on `/stream`: subscribe sends only
   output after the cursor, and each data event carries the running total `n` the client keeps. This is a small change
   to terminals-api.mjs and terminals.mjs that reuses the poll cursor math. If `since` has scrolled out, print
   "[reconnected: some output was lost]". The fallback without a server change is `term.reset()` before the replay.
3. The relay side finding stays a separate queued item. **T2 as proposed does not touch relay code** (relay-tunnel.mjs
   and relayFetchShim.ts are unchanged). Stakes: normal. Live-Needs: server-restart (if `since` lands), build,
   frontend-reload, plus a desktop release for the proxy fix.

Repro: `VIBESQUAD_HOME=<scratch> node scripts/repro-term-idle.mjs [idleMs]` (default 200000).

## T2 as built (2026-12-12)
- Proxy (2350e8f4): `pooled_client_options()` sets `.read_timeout(POOLED_READ_TIMEOUT)` = **120 s** (not the 60 s
  proposed above). An idle gap can never be longer than the whole request, so any call that finished inside the old
  120 s total still can't trip it, and streams that ping every 20 s never will. Only `send_upstream` (proxy) relied on
  the global deadline; every other pooled caller sets its own `.timeout` (main.rs check_local_server_healthy 1.8 s,
  check_shell_ready 1.8 s, the /ca.crt probes 1.2 s, fetch_and_pin_remote_ca 2 s). Built and tested on mediapp
  (cargo 1.99.1, scratch clone): main.rs tests 58 pass / 0 fail / 1 ignored. The `.timeout(read_timeout)` mutant fails the
  new test.
- Server (5ff56ba0): `subscribe(id, h, { since })`; data events are `{d, n}`; `event: gap` `{from,to}` when the cursor
  scrolled out; no `since` keeps the full replay.
- Client (3fe2219d): src/terminalStream.ts `resumableTerminalStream`, used by TerminalPanel through `vsTerminalStream`.
  The script-log `vsStream` is unchanged.
