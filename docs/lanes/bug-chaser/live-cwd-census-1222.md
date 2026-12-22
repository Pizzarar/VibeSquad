# live-cwd census, 12-22 (idea-3484)

Read-only pass over the real roster + VibeSquad sanctuary (502 worktrees), ~3 PM ET. Script: scratch `bug-3484/census.mjs` (roster from `listRunnerAgentsSync`, merged = sweep's `mergedStatus`, clean = `worktreeDirt`).

**255 kept as live-cwd. Every holder is role=worker** (no lead / Buddy / Overlord holds a sanctuary tree).

| holder state | n |
|---|---|
| idle (not archived) | 111 |
| auto-archived, in 24h follow-up hold | 138 |
| running | 6 |

| git | n |
|---|---|
| merged + clean | 142 |
| unmerged | 84 |
| merged + dirty | 29 |

| newest holder activity | n |
|---|---|
| < 6h | 31 |
| 6-24h | 136 |
| 1-3d | 34 |
| 3-7d | 47 |
| > 7d | 7 |

Top lanes: desk 70, bug-chaser 47, desk-redesign 34, model-agnostic-ops 24, studio-scheduler 19, vibesquad 17.

## Rule (6h default) result

- **Frees 132 of 255** (66 idle + 66 auto-archived), all merged + clean: **~86.6 GB** (`du -sb`, apparent size).
- The other 10 merged + clean keeps have a holder active < 6h.
- The 113 unmerged / dirty keeps stay kept (sweep verdict); after the rule they read `unmerged` / `dirty`, not `live-cwd`.
- On apply the worktreeInUse probe (process cwd, git op, git activity < 6h) still runs before each removal.

## Land or drop

`vs worktree sweep --keeps [--here] [--json]`: kept unmerged + dirty trees by lane (branch, ahead, last commit age, owner). 12-22 run: **330** (desk 81, no owner 60, bug-chaser 47, model-agnostic-ops 41, neon-swarm 32). Many dirty keeps are 0-ahead review trees from archived reviewers.
