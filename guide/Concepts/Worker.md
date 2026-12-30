# Worker

A worker is an agent that does one small job for a [Lead](Lead.md). It has one goal, a clear out-of-scope list, and a report to write at the end.

Rules for a worker:

- Stay within the job. Fix small problems in the work you own and report unrelated ones.
- End with a report that has raw output. See [Proof, not prose](Proof-not-Prose.md).
- Do not edit planning docs. Put suggested changes in the report. The Lead files them.
- If something blocks the job, report what is blocked and what you could still finish.

**VibeSquad:** workers show as cards under their Lead, named after their job.

A worker’s final message is its report. VibeSquad forwards it to the Lead. To ask the Lead something mid-job, use `vs send`. Messages to a replaced Lead go to the live successor if there is one.

In any other agent, a worker is a sub-agent, or a fresh chat given one job and the project's rules file.

Used in [Step 2](../Guide/02-lead-and-workers.md).
