# Release Desk

Only the owner can set or clear `team.direction.releaseFreeze = { commit, at, release?, items? }` in `teams.json`. Absence means no freeze. P3 enforces the frozen scope only when `release` matches the candidate version or is omitted.
