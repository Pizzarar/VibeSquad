# Naming

Once you have more than two or three agents, names matter. A good name tells you who it is and what it does without opening it.

## The general form

- **Squad:** one project, such as "Lemonade Game".
- **Team (lane):** one feature inside the project, such as "Weather". Each Team has one main [Buddy](Buddy.md), one [Lead](Lead.md) and its [workers](Worker.md).
- **Code:** a short tag of 2 to 5 letters or digits for each lane, such as `Bug` or `ADE`.
- **Buddy:** `<Team name>`, or `<Team name> · <topic>` for a topic Brainstorm
- **Lead:** `★ <Code><ord> · <objective>`, such as `★ Bug1 · fix login`. The next Lead after a [handoff](Handoff.md) is `Bug2`.
- **Retired Lead:** `(old) <Code><ord> · <objective>`
- **Worker:** `<Code><ord> · <job>`. The number comes from its Lead.

Rules:

- Put the lane code first in feature Lead and worker titles. The Squad’s hub uses **RiffBot** for its Buddy and **Overlord** for its Lead.
- Do not put the model name in the title. It changes, and the tool already shows it.
- Only one live Lead and one live main Buddy per lane. A project can run many lanes at once.
- When naming chats by hand, mark a retired Lead with `(old)`. In VibeSquad, use `vs who lead` to find the active Lead.

**VibeSquad:** it builds titles from lane, role and other labels and flags titles that do not match. Titles are for display. Its naming standard is [NAMING.md](https://github.com/Pizzarar/VibeSquad/blob/HEAD/docs/NAMING.md).

In any other agent, rename each chat by hand. Use the same pattern.

> **Aub:** I kept replying in lanes I shouldn't have been in, like talking straight to a DeepSeek auditor or an art lead. Naming helped, but what actually fixed it was VibeSquad.
