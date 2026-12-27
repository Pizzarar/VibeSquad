# Handoff

Every turn, an agent re-reads the whole chat. A long chat is slow, costs more, and gets fuzzier. So a Lead should not run forever. When its context gets heavy, it writes a handoff note and a fresh Lead takes over.

## The steps

1. When a Lead's context passes the flag threshold (default 150k), VibeSquad compacts it in place where supported; if compaction fails or the provider cannot compact, the Lead keeps working with no 150k wrap-up nudge.
2. When VibeSquad needs to hand off automatically (coordinator 250k auto-handoff / 300k hard cap), workers already running finish.
3. The Lead writes a handoff file: the state of the project, every worker still running, open pull requests, the queue, and decisions not yet filed.
4. A fresh Lead starts from that file and the repo. It checks each running worker itself.
5. The old Lead does no more work.

**VibeSquad:** messages follow the handoff. If someone runs `vs send` to a Lead or Buddy that has been replaced, the message goes to the live successor and the sender is told it was redirected (`redirectedTo`). If there is no live successor, the send fails instead of vanishing. This only applies to Leads and Buddies: a message to a worker is never rerouted to its Lead.

The template is [LEAD_HANDOFF.md](../Setup/templates/LEAD_HANDOFF.md). The matching rule is in [LEAD_RULES.md](../Setup/templates/LEAD_RULES.md).

**VibeSquad:** it shows a context bar on each Lead. Agents compact in place and carry on, with no wrap-up nudge or hand-off at 150k. The only automatic size handoff is the coordinator's own 250k auto-handoff (hard cap 300k). Workers, reviewers, and digests are never nudged or stopped for size; VibeSquad only logs size metrics for them.

In Claude Code you can also run `/context` to see how full a chat is (Claude Code only). When it is heavy, ask the Lead to write the handoff file, then open a new chat and paste it in.

Used in [Step 2](../Guide/02-lead-and-workers.md). Buddies follow the same rules as Leads: no 80k warning, compact in place at 150k where supported (failed compactions retry after 10 minutes), and automatic restart from their summary only at 250k.

> **Aub:** The work stayed great. Context windows and models are good enough now that quality wasn't the problem. Cost was. Heavy Leads were expensive as hell, and I kept hitting usage limits. So I asked how to be more efficient. That led to team roles and instructions, which led to the roster, which led to VibeSquad.
>
> This is why the old manual handoff advice used 100k-150k. Today, agents compact in place and carry on, so you only hand off a Lead at the 250k automatic threshold (or when stuck).
