# Cross-family review

A model shares its own blind spots. If one model writes the work and the same kind of model reviews it, the same mistake can pass twice.

Start with a reviewer from a different model family. The family follows the model, even when it runs through another provider.

How to use it:

- Pair them. If one family writes it, a different family reviews it.
- Give the reviewer one job: list problems, with the file, the line and the command that shows each one. It does not fix anything.
- The Lead checks at least one claim from any report against the real files.
- If you are running the team by hand with one family, use a fresh session on a different model line for routine work and record the fallback.

**VibeSquad:** choose the **Review** role. It takes the first eligible family in the Review order that did not write the change and skips routes that have hit their limits. Run `vs profiles --role review` to see the order.

Tier A security review needs a different family across the whole change unless the owner waives that requirement.

For other work, VibeSquad can use the writer’s family if every independent provider is capped or disabled. It first looks for an eligible model line that did not write the change. If none is free, it can use the same line. Either way, it queues a check by another family after merge.

If several known families wrote the change, one of them may review it. If no eligible reviewer is available, the review waits.

Used in [Step 3](../Guide/03-back-to-you.md). Part of [ROLO](../ROLO.md): Own.

> **Aub:** Gemini and Claude work great together, especially on art. Gemini is awesome at seeing what's in front of it: what's wrong and how it should be used. It's weaker at filling in the gaps. In my experience Claude is the opposite, so together they make great things. That's the pairing I use most.
