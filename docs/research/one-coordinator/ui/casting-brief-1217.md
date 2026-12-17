# Dynamic casting: add to the redesign (owner 12-17)

The owner wants the system to keep choosing which model plays each role as things change, not from a fixed list.

Roles: coordinator/riff (One Chat seat), implementer, UI designer, art/spatial, reviewer (always a different family from the writer), side chores (cheapest is fine).

The pick per role re-ranks itself from five inputs:
1. Subscriptions: owner-edited list (add, drop, plan change).
2. Live usage: quota left and reset time per pool.
3. Outcomes per role: first-try PASS, fix-after-merge, review overturns, $/unit.
4. Owner taste: keep/prefer/reject on tried builds, ratings, manual model picks.
5. Research: periodic market scans.

Every change shows a one-line reason, e.g. "UI designer: Neon -> Sonnet, Gemini at 95%, resets Fri".
Fixed gates never re-rank: cross-family review, top tier for high-stakes units, spend caps.
Existing data: @mod ROLE_FIT_MAP.md, model scorecard, usage tracking, vs judgment. Backend owner: @mod lane.

## UI questions for the redesign
- Where does casting live in the shell: a header chip, a panel behind a tap, or a line in the since-you-last-looked summary?
- How does the owner see "who's playing what right now" and why, in one glance?
- How does the owner override a pick (pin a model to a role) and undo the override, in one tap?
- How do "I liked that" signals get captured without extra chores (e.g. from the Try/keep/reject flow)?
- Phone view of the same.
