# DESIGN 1214: route boundary for agent spawns (idea-1205 W1 residual)

Card idea-1214 (Gemini rn-dae362898108 L1). Base: master 76d3f068 (W1 = 8c21f18e, merged e89664b9). Spike, read-only.

## 1. Threat and impact

**Who reaches runner `POST /agents`, with what.** The runner has two caller kinds (`runner/server.mjs:4-9`, `resolveCaller` `:116-125`):
- **admin**: `Authorization: Bearer <home>/token` with no agent headers. Used by the VS server, its hook host and restart-runtime.
- **agent**: `x-vs-agent-id` + `x-vs-agent-token` (`VS_AGENT_TOKEN` in the agent's env). Agent headers win over the bearer.

An agent-tier `POST /agents` (`runner/server.mjs:248-254`) goes only through `spawnMetaForAgent` (`runner/runner.mjs:250-289`). That function forces role/lane/team/`vs.parent`, refuses Buddy and digest spawns, and drops `STRIPPED_SPAWN_LABELS` (`:150`, `:254`). It does not touch `vs.route`, by design (`HOOK_ONLY_SPAWN_LABELS`, `:141-146`).

**Why the runner can't tell today.** Every legitimate agent spawn runs `before("agent.create")` *inside the agent's own process tree*:
- MCP `spawn_worker` (`server/mcp/tools.mjs:581-596`) calls `ctx.withBackend` (`:277-282`), which calls `sharedRunnerBackend()` in the sidecar, which calls `RunnerBackend.createAgent`. That runs the hook in-process (`server/backend/runner-backend.mjs:994-1025`) and POSTs with the agent's headers (`server/backend/runner-client.mjs:48-66`).
- `vs spawn` from an agent shell is the same tool, in-process (`cli/vs.mjs:2345`).
- The server route `POST /__vibesquad/runner/spawn` (`server/runner-api.mjs:88-90`, allowlisted for agents at `server/vibesquad-api.mjs:378`) runs the hook in the server. It still calls the runner with **agent headers only** (`caller: agent`, `runner-api.mjs:63-64`).

So the hook's `vs.route` and a forged one arrive with the same credential. Any agent can `curl` the runner with its own `VS_AGENT_ID`/`VS_AGENT_TOKEN` and labels of its choice. This skips the whole before-hook (prompt layering, spawn guard, quota/cap refusal), not just the label.

**Readers of `vs.route`:**

| Reader | file:line | Use | Effect of a forged value |
|---|---|---|---|
| `isReviewerAgent` | `server/verdict.mjs:52`, `:196-199` | `role=`: a UX or implementer key makes it return false | Can only turn a reviewer into "not a reviewer". It never turns anything into one. |
| usage fold `foldIdentity` | `server/providers-catalog.mjs:743-750` (out `:1503`, grouped `:3804`, `:4021`) | `stakes=` (an explicit `labels.stakes` wins, `:745-746`), `family=` | Misattributes the child's cost/units in usage reports. Routing doesn't read it: caps come from quota reports + capped-providers (`server/hooks/agent-duties.ts:2220-2226`, `server/spawn-route.mjs:79`). |
| `route-agent` metric | `server/hooks/agent-duties.ts:3135-3139` | logged verbatim as a `plugin` metric (structured `appendLog`, `:2006`) | Puts caller text into one metric line attributed to `plugin`. Nothing parses `route-agent`. |
| spawn result line | `server/mcp/tools.mjs:603`, `:612`, `:625` | `why=`, `reason=`, `soft=` text | Not reachable by a direct POST: this is the tool path itself. |
| UI role chip | `src/roleSpawn.ts:21`, `:26`, `src/DrawerHeader.tsx:716` (parsers `server/spawn-reason.mjs:57`, `:65`) | display | Wrong reason text on the child's drawer. |
| respawn | `server/hooks/agent-duties.ts:183` | dropped from inherited labels | none |

**Verdict: "DoS-only" is confirmed, with a narrower scope.** A forged value lands only on an agent the forger itself creates. `POST /agents` makes a new record with `vs.parent` = the caller (`runner.mjs:287`), and a meta patch on `vs.route` is a 403 (`PROTECTED_LABEL_KEYS` `:139`, `protectedMetaIn` `:179-184`). Realistic harm:
- Self-sabotage of a merge gate: the forger's own reviewer reads "not a reviewer", and the lead spawns another.
- Skew in usage/experiment reports.

There is no gain in privilege, scope or verdict.

**Sibling label (same hole, slightly worse).** `vs.spawn-configured` is also hook-only (set after the hook, `runner-backend.mjs:1025`), but nothing strips it. A direct POST with `vs.spawn-configured=1` skips the server-side backstop in `enforceProfileAfterSpawn`:
- the role re-route at `agent-duties.ts:2061`;
- the model/mode patch at `:2128-2133`.

So a role-named child can run on a capped or off-route model (quota burn, still DoS/cost). The tool-stamped labels (`vs.arm*`, `vs.model`, `vs.route-override`, `vs.profile-derived`; `tools.mjs:560-578`) are computed in the agent's process on every path. They are caller intent and out of scope.

## 2. Options

The admin/agent split already exists, so I reused it rather than adding a new credential. I checked:
- `resolveCaller` (`runner/server.mjs:116-125`);
- `verifyAgent` (`runner/runner.mjs:858-878`);
- `authHeadersFor` / `agentCallerFromEnv` (`runner-client.mjs:48-66`): an agent env never sends the bearer, X1d;
- the VS-server caller kinds (`server/auth.mjs`, SECURITY.md:12).

**Missing piece:** a way for the server to say "this spawn is for verified agent X, and *I* ran the hook". Proposed shape: **"via server" = valid agent headers AND a valid admin bearer on the same request.** The runner then still applies `spawnMetaForAgent(caller)` but trusts hook-only labels. Every other route ignores the bearer when agent headers are present (scope unchanged).

Strength: the bearer is on disk under the same OS user, so a determined agent can read it. That is the accepted limit already documented for `local-token` (SECURITY.md:23). Options (a), (b) and (d) all cap at this strength until per-agent OS isolation lands (post-0.3).

**(a) Strip unless via server.**
- Change: add `HOOK_ONLY_SPAWN_LABELS` (+ `vs.spawn-configured`) to the agent-tier strip unless via server.
- Move agent spawns onto `/__vibesquad/runner/spawn`, so the hook runs in the server, which sends bearer + agent headers.
- Files:
  - `runner/runner.mjs`: `spawnMetaForAgent` option `{ viaServer }`; `vs.spawn-configured` joins `HOOK_ONLY_SPAWN_LABELS`.
  - `runner/server.mjs`: `resolveCaller` sets `viaServer`.
  - `server/backend/runner-client.mjs`: `authHeadersFor` both-headers mode, refused when `agentCallerFromEnv(process.env)` is set.
  - `server/backend/runner-backend.mjs`: `createAgent` (server side passes `viaServer`; agent side delegates to the VS server).
  - `server/runner-api.mjs`.
  - tests.
- Size: medium, ~120-180 lines + ~150 test lines.
- Breaks: agent spawns need the VS server up (today the runner alone is enough). A direct POST still spawns but loses route/backstop signals, so the before-hook bypass stays open.

**(b) Refuse agent-tier `POST /agents` unless via server.** Same files and move as (a). The runner answers 403 `spawn via the VS server (/__vibesquad/runner/spawn)` instead of stripping.
- Size: same as (a), plus one branch.
- Closes the whole before-hook bypass, not only `vs.route`.
- Breaks: same as (a). Any out-of-repo script that spawns with an agent token gets a 403; I found none in the repo. `tools.mjs:582` is the only agent-side `createAgent`.
- Rollout: restarts drain to running:0 and sidecars start per turn, so no stale sidecar should hit the 403 mid-turn.

**(c) The runner recomputes the route.** The runner would need the plugin profiles, quota/capped state, arm state, the soft line and the stakes ladder (`agent-duties.ts:2780-2880`). That duplicates the hook in a process built to be plugin-free.
- Size: large.
- Breaks: route drift between two implementations. **Rejected.**

**(d) Readers trust `vs.route` only with a server-signed marker.** The hook in the sidecar can't sign, so this still needs the server path from (a)/(b). Every reader must also verify (verdict, fold, UI).
- Same-user strength as (b) unless the key lives only in server memory, and same-user memory reads are already the accepted limit.
- Size: medium-large. **Rejected.**

(Baseline: accept the residual and document it in SECURITY.md. Zero code, but the before-hook bypass stays.)

## 3. Recommendation: (b)

It costs the same as (a) and closes the real gap the card names ("moves routing to a trusted boundary"). It reuses the existing admin/agent tiers.

**Seam (lean, not a design call).** Delegate inside `RunnerBackend.createAgent`: in an agent env, POST to the VS server instead of running the hook locally. This keeps the "every spawn path gets the hook" invariant (`runner-backend.mjs:994`) in one place. It also leaves the 19 tests that stub `ctx.withBackend().createAgent` untouched (`grep -rl withBackend test | xargs grep -l createAgent`).

Other points for the implementer:
- Use a spawn timeout of 120 s or more; `postToVsServer` defaults to 20 s (`tools.mjs:208`).
- Fail closed when the server is unreachable. Unlike `vs log` (`tools.mjs:268-271`), there is no local fallback.

**Tests (Tier A):**
1. Runner: an agent-headers-only `POST /agents` is 403 with the "via the VS server" message. Admin-only `POST /agents` is unchanged (201).
2. Runner: agent headers + valid bearer → 201, and `spawnMetaForAgent` still applies: role forced to worker, team + `vs.parent` = the caller, Buddy/digest 403, `STRIPPED_SPAWN_LABELS` dropped.
3. Runner: agent headers + valid bearer + invalid agent token → 403. Agent headers + wrong bearer → 401/403, never admin.
4. Runner: bearer + agent headers on `meta`/`cancel`/`input`/`archive` keeps agent scope (`agentMay`). `vs.route` meta patch still 403.
5. Runner: a via-server spawn keeps the hook's `vs.route` and `vs.spawn-configured`. A forged `vs.route` in the body is still dropped by `createAgent` before the hook (W1 test stays green).
6. Client: `authHeadersFor` refuses the both-headers mode when `VS_AGENT_ID`/`VS_AGENT_TOKEN` is in `process.env` (an agent shell never sends the bearer, X1d R1 H1).
7. Server: `/__vibesquad/runner/spawn` as an agent runs the hook once in the server and sends bearer + that agent's headers. A body `caller` is ignored (`runner-api.mjs:89`).
8. Sidecar: `RunnerBackend.createAgent` in an agent env POSTs to the VS server, never to the runner. Server down → the error names the VS server, and nothing is spawned.
9. `vs.spawn-configured=1` from a non-hook caller no longer skips `enforceProfileAfterSpawn` (unit on the strip in `createAgent`).
10. Regression: `test/runner-auth.test.mjs` X1a `POST /agents` cases (`:222`) are rewritten to go via the server. The `spawn_worker` e2e still returns `Role · model · reason`.

**Live-Needs:** `server-restart, runner-restart`.

**Size:** medium, about 6 source files, ~150-200 lines + ~200 test lines. One implementer, one Tier A review.

## 4. Open question for the owner

- **Agent spawns need the VS server up.** Today a worker or lead can spawn while the VS server is down, as long as the runner is up. With (b), `spawn_worker` / `vs spawn` from an agent fail with "VS server unreachable" until the server is back. Owner, `vs spawn` from your own shell and UI spawns are unchanged. Lean: accept, since handoff, inbox and verdict already need the server. Alternative: (a), which keeps server-down spawns working but leaves the before-hook bypass open.
