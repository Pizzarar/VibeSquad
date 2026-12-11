# Add your own agent

Any CLI that speaks the Agent Client Protocol (ACP) over stdio can run VibeSquad work. You register it as data in
`~/.vibesquad/profiles.json`; no code change.

## The `providers.custom` entry

```json
{
  "providers": {
    "custom": [
      { "id": "my-agent", "label": "My Agent", "command": "my-agent-acp", "args": ["--stdio"], "family": "my-agent" }
    ]
  }
}
```

| Field | Meaning |
| --- | --- |
| `id` | The provider name you pin in a spawn (`provider=my-agent`). Required. |
| `command` | The executable. It is looked up on `PATH`; the catalog shows the agent as unavailable (with a hint) when it is missing. |
| `args` | Optional array of arguments. Each element is passed as one argument: nothing runs through a shell. |
| `label` | Optional display name. |
| `family` | Optional, see below. Leave it out unless you know you need it. |

An entry with no `command` still registers (it gets a family and a name), but nothing launches.

## Name rules

Built-in names are refused: `claude`, `codex`, `opencode`, `antigravity-cli`, the pool ids (`agy-claude`, the Qwen and
Llama pools) and any alias the router already reads as one of them. A refused entry is dropped, never merged into the
built-in. Pick a distinctive id like `my-agent`.

## `providers.disabled`

```json
{ "providers": { "disabled": ["claude"] } }
```

A disabled provider is skipped by every role chain, like a capped one but permanently. Lead handoff, Buddy restart,
Implement, Review and Pre-check then take the next provider in their chain. Disabling `claude` covers its pool
too (`agy-claude`). Remove the id and the old order comes back. You can disable a custom provider the same way.

## How review routing treats a custom family

Review is about who trained the model, not which CLI runs it, and an independent family reviews the work.

- By default a custom provider is **its own family**, named after its `id`. Work it writes is never reviewed by the same
  family; Review goes to another uncapped family in the chain (Gemini, DeepSeek, ...).
- A custom provider is not itself a reviewer: it is not in the Review chain.
- If every other family is capped or disabled, Review **waits** and says what it is waiting on. It never reviews the work
  on the writer's own family, because a custom family has no second model line to fall back to.
- `family` is a claim, not an override. Declaring a built-in family (for example `"family": "llama"`) is not trusted:
  the work is treated as unresolved lineage and reviewed by every other family. Use it only to say "this CLI serves a
  model from family X" if you also want that wait-on-everyone behavior; otherwise omit it.

## Try it without spending anything

`test/mod-b7-claude-off-proof.test.mjs` runs the whole flow with `claude` disabled and a fake echo agent
(`test/fixtures/fake-echo-acp.mjs`) registered this way.
