# Handoff

A long chat can cost more to run. VibeSquad can shrink the context so the same agent keeps working. A handoff starts a fresh agent and gives it the state it needs to carry on.

## The steps

1. At about 150,000 tokens by default, VibeSquad tries to compact the Lead’s chat if the provider supports it. The Lead keeps working at this threshold even if compaction fails.
2. At 250,000 tokens by default, VibeSquad tries compaction again where supported. If the Lead still needs an automatic handoff, VibeSquad starts preparing one. A hard cap of 300,000 tokens can force the handoff.
3. The successor starts with the saved work, decisions and queue. Where a handoff note is needed, the Lead writes it or VibeSquad builds one from saved records.
4. Workers already running carry on. VibeSquad points them and their completion reports at the successor and retires the old Lead.

**VibeSquad:** messages follow the handoff. If someone runs `vs send` to a Lead or Buddy that has been replaced, the message goes to the live successor and the sender is told it was redirected (`redirectedTo`). If there is no live successor, the send fails instead of vanishing. This only applies to Leads and Buddies: a message to a worker is never rerouted to its Lead.

The template is [LEAD_HANDOFF.md](../Setup/templates/LEAD_HANDOFF.md). The matching rule is in [LEAD_RULES.md](../Setup/templates/LEAD_RULES.md).

VibeSquad tracks worker, reviewer and digest context for reporting. The automatic compaction and size-based handoff rules here apply to Leads and Buddies.

In Claude Code you can also run `/context` to see how full a chat is (Claude Code only). When it is heavy, ask the Lead to write the handoff file, then open a new chat and paste it in.

Buddies compact at 150,000 tokens where supported and can retry a failed compaction after 10 minutes. At 250,000 tokens VibeSquad can restart a Buddy from its saved brief and summary. These token counts are defaults.

Used in [Step 2](../Guide/02-lead-and-workers.md).

> **Aub:** The work stayed great. Context windows and models are good enough now that quality wasn't the problem. Cost was. Heavy Leads were expensive as hell, and I kept hitting usage limits. So I asked how to be more efficient. That led to team roles and instructions, which led to the roster, which led to VibeSquad.
>
> This is why the old manual handoff advice used 100k-150k. Today, Leads can compact in place and carry on. VibeSquad can replace a Lead when it hits a context limit or its provider runs out of quota.
