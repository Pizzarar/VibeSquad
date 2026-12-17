# What VibeSquad already has (12-17), mapped to the round 1 design

Source: `vs --help` and the plan files named below, read by the hub Overlord on 12-17. These are shipped or merged primitives, not proposals. Behavior notes are one-line summaries; check the plan files for detail.

## In-flight revamp: Workflows #1 and #2 (studio scheduler + Desk)
- **WF1, Unattended Building & Effortless Return** (`docs/PLAN_STUDIO_SCHEDULER_WF1.md`, owner GO 12-14 from Conference a7c96f34). Passed 12-15, including a 1h + 3h real-time soak. It provides: studio slots (3 Deliver + 2 Explore, default 1 Deliver per project); Push/Maintain posture with deadline preemption; auto-checkpoint and worker release on blocked work; exploration stopping on evidence-ready or a spend cap; project Hold and Park/Resume that keep the last playable, direction, checkpoint and next action; durable work identity across handoffs and restarts.
- **WF2, Inert thinking spaces + Project autonomy** (`docs/PLAN_STUDIO_SCHEDULER_WF2.md`, `docs/PLAN_DESK_WF2_PROMISE_CONTEXT.md`, owner GO 12-15: "keep it going… get it all implemented"). It provides: talking grants no execution authority (Overlord and Riff are "thinking spaces"); an **Apply to Promise** button beside actionable conversation; context chips; one open creative question per project and three across the studio; per-project autonomy (`explore | build | health | leave`, "Keep building").

## Primitives by round 1 role
| Round 1 role | Existing primitive | Gap |
|---|---|---|
| **Dispatcher** (code, starts ready work, enforces holds) | `vs scheduler` (`server/studio-scheduler.mjs`, `studio-allocator.mjs`): slots, allocate, caps, posture push/maintain/park, project hold/unhold, spawn gate | Doesn't yet own the happy path end to end (lead still dispatches units and gates merges) |
| **Durable records / continuity** | `vs scheduler work` items: checkpoint (summary, next action, last playable, direction ref, verification SHA), block/unblock, evidence-ready, reaction, spend. Team log, `vs task`, lane SPEC/TASKS, `vs lesson` | Owner corrections, open disputes, and expected-outcome lists are not records yet; lead handoff still uses a prose packet |
| **Owner intents with receipts** | Proposals + `assertAuthorizedPromise` (Apply to Promise); Desk needs-you cards with lean/alt; `vs inbox` cards | No revision-binding of assent; front chat writes these only when an agent remembers to |
| **Hold / stop without a model** | `teams.json` direction: `hold`, `releaseFreeze`, `polishStopped`, `priority`, `autonomy`; `vs scheduler hold` | Release hold vs in-flight publish states are not modeled |
| **Studio-wide rules** | `vs pref set --scope project/studio --mode auto/ask-first/require-owner`, `vs pref promote` | Rules in CLAUDE/AGENTS files and lane rules are separate from prefs |
| **Cross-project requests** | `vs inbox add --lane`, bounce/merge/triage, `vs send` | No shared request ID with acceptance/rejection returned to the origin chat |
| **Independent review** | Server-routed Review chain by writer family, `vs verdict`, review range labels | Verdict format not typed (58.9% parse-clean on Gemini, see evidence pack) |
| **Evidence & owner judgments** | `vs evidence`, `vs judgment`, `vs version` (playable builds) | none noted |
| **Wake filtering** | `vs watch` (one ping for many items, stall timers), digests | Leads still woken per digest (94M-token day) |
| **Restarts / ops** | `vs restart request` with drain | none noted |
| **Lead replacement** | `vs lead handoff`, packet + 40-line judgment, failover ladder | Re-parent wakes stale workers (96 on 12-17) |
