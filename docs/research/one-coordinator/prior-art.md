# VibeSquad "one chat per project": prior art

Tags: [sourced] = claim from a cited source (search-snippet level unless noted). [inference] = my reasoning. Dates are shown only where I saw them.

## 1. Single-agent vs multi-agent for coding

**Settled**
- Cognition, "Don't Build Multi-Agents" (cognition.ai/blog/dont-build-multi-agents, mid-2025): context sharing is the first principle. A subagent given only a subtask often misreads its job, because the parent's tool calls and implicit decisions are lost. [sourced]
- Anthropic, multi-agent research system (anthropic.com/engineering/multi-agent-research-system): agents use about 4x chat tokens, multi-agent systems about 15x. Token use explained about 80% of performance variance. Opus lead + Sonnet subagents beat single Opus by 90.2% on their internal research eval. Their own words: multi-agent needs tasks "where the value of the task is high enough to pay for the increased performance." They also say coding is less parallelizable. [sourced]
- MAST, "Why Do Multi-Agent LLM Systems Fail?" (arxiv.org/abs/2503.13657; NeurIPS 2025): 14 failure modes in 3 categories (system design, inter-agent misalignment, task verification) from about 150 traces; 1,600+ annotated traces across 7 frameworks. Most failures trace to system design, not only model limits. One fix that gave the CEO agent the final say in ChatDev raised success 9.4%. [sourced]

**Still open**
- Whether multi-agent beats single-agent on coding tasks specifically (Anthropic's win is research, not code).
- Cost curves on coding tasks; no comparable published multiplier found.

**Decide now**
- Default to one writer per unit with shared context. Split only when work is independent (separate lanes), and budget ~15x tokens for fan-out work. [inference]
- Give every subagent the parent's decisions, not just the task text. [inference, from Cognition]
- Give the lead a final-say / merge gate. [inference, from MAST's ChatDev result]

## 2. Long-running memory: compaction vs external durable state

**Settled**
- Anthropic, "Effective context engineering for AI agents" (anthropic.com/engineering/effective-context-engineering-for-ai-agents): context is a finite budget; compaction summarizes and restarts; structured note-taking keeps state outside the window. Detail here came from secondary summaries, so check the original wording. [sourced, partial]
- Letta/MemGPT (docs.letta.com): core memory is pushed into the prompt; recall and archival memory are pull surfaces the agent must search. Older messages are compacted to summaries while full history is kept. [sourced]
- Temporal, Durable AI (docs.temporal.io/ai): event-sourced replay resumes a workflow after crashes or multi-day human waits; completed activities are not re-run. Workflow code must be deterministic. [sourced]

**Still open**
- Which compaction details survive handoff in practice. No controlled benchmark found.
- Whether replay-based durable execution beats checkpoints for agent code. Sources are vendor-heavy.

**Decide now**
- Keep the ledger (events, decisions, verdicts) as the source of truth. Treat any lead's context as disposable and rebuildable from the ledger. Compaction is a cache, not the record. [inference, consistent with Letta's pull model and Temporal's event history]
- Don't build a Temporal-scale engine. A plain append-only event log plus idempotent side effects gets the same resume property. [inference]

## 3. Human-in-the-loop UX

**Settled**
- LangGraph interrupts (docs.langchain.com/oss/python/langgraph/interrupts): `interrupt()` saves state and waits; resume with `Command`; decision becomes the return value. Docs say to make it durable (database-backed). Community posts say in-memory checkpointers lose pending approvals on deploy. JS docs warn against interrupts inside non-deterministic loops. [sourced]

**Still open**
- Approvals bound to a specific revision (approve sha X, invalidate on change). I found no published study; LangGraph does not describe revision binding. [inference]
- One inbox vs many threads: no controlled evidence found. Linear, GitHub and SRE incident-command single-point-of-contact guidance were not searched in this pass; treat as open.

**Decide now**
- Bind every approval to a revision id and invalidate it if the artifact changes. [inference]
- Persist holds and interrupts in the ledger, not in process memory. [sourced LangGraph caveat, inference on application]

## 4. Independent / self review

**Settled**
- Self-preference bias: Wataoka, Takahashi, Ri, "Self-Preference Bias in LLM-as-a-Judge" (arxiv.org/abs/2410.21819, Oct 2024). Judges prefer text they find low-perplexity, i.e. familiar, including their own; GPT-4 showed significant bias. [sourced]
- Self-correction: Kamoi et al. (2024), cited in Song's paper (arxiv.org/abs/2603.12123), found no clear evidence that intrinsic self-correction succeeds from a model's own feedback alone. [sourced, secondhand]
- Fresh-session review: Song, "Cross-Context Review" (arxiv.org/abs/2603.12123): a fresh-session reviewer vs same-session self-review on 30 artifacts with 150 injected errors. Snippet only; I did not confirm the effect size. [sourced, partial]

**Still open**
- Cross-model review on real code, head-to-head. Candidates to read: arxiv.org/abs/2607.21656 and arxiv.org/abs/2610.01471 (results not seen). Stone (Zenodo, June 2026) is a multi-family case study, pre-print, single org. [sourced, unreviewed]

**Decide now**
- Keep the cross-family reviewer. Same-model self-review is supported as weaker by the bias literature. Exact gain for code is unproven; measure it on VibeSquad's own verdicts. [inference]

## 5. Do users need subagent transcript drill-downs?

**Settled**
- Claude Code docs (code.claude.com/docs/en/subagents): subagents run in their own context to keep the main conversation clean. Delegation shows as one tool-call row (name plus short task). [sourced]
- Third-party guides say subagent transcripts are stored separately for audit and debugging; not confirmed against official docs. [sourced, unverified]

**Still open**
- Whether shipping users open drill-downs. No usage data found. Anthropic's docs present isolation as the benefit, not visibility.

**Decide now**
- Show one row per delegation with status, verdict and a link to its ledger entry. Keep full transcripts one click deeper, for audit only. [inference]

## Gaps and next steps
- Not searched: Cursor background agents, Devin, Factory, Copilot coding agent, AutoGen/CrewAI findings, SRE incident-command practice. Run these before claiming "no one has answered" on UX or product questions.
- Several claims are search-snippet level; open the cited pages before quoting numbers in a decision doc.
