# VibeSquad — Community Accolades & Credits

VibeSquad builds on the Paseo ecosystem and honors the community plugin and project authors whose ideas and tools shaped VibeSquad features.

Attribution format used across plans, commits, `CREDITS.md`, and release notes:
`"Implemented <feature> — Thanks to <Plugin/Project> by <Author>"`

## Community Accolades (v0.2.0)

- Implemented ability to render Mermaid diagrams in Chat & Briefs — Thanks to **Mermaid** by `dutchakdev`
- Implemented ability to preview images, PDFs, HTML, audio, and video in Briefs & Files — Thanks to **File preview** by `gil-pingping`, **PDF viewer (PDF.js)** by `bendavid`, and **PDF and Office viewer** by `nkwib`
- Implemented Sealed Secret Input (`0600` temp file injection without logging secrets in chat) — Thanks to **Secure Input** by `dutchakdev`
- Implemented Workspace Listening Ports auto-detection & clickable pills — Thanks to **Ports** by `zedobaia` and **Server Browser** by `zhjiang22`
- Implemented Provider Quota Failover & 1-Click Provider Switch (`Claude ↔ Gemini`) — Thanks to **Continuity** by `Chechulin Serhii`, **Switch provider** by `anh-chu`, **Usage Auto Resume** by `babo-jeonguk`, and **Zerosub** by `Kapybara`
- Implemented `CLAUDE_CODE_ENTRYPOINT=Paseo` spawn environment tag — Thanks to **Claude Code entrypoint** by `getpaseo`
- Implemented Session Janitor to auto-archive closed worker sessions — Thanks to **session-janitor** by `sm1ee`
- Implemented Keep Host Awake while agents are running — Thanks to **Keep Awake** by `Hicham Boushaba`
- Implemented Per-hunk Diff Review, Line Quote & Code Annotations — Thanks to **Annotations** by `neunzig-zehn`, **Quote** by `Chechulin Serhii`, and **Codex Style Annotations** by `xzthemeofsss`
- Implemented Turn Recap & Digest Summaries — Thanks to **Recap** by `Kingsley`
- Implemented VS agent runner adapters — Thanks to **Paseo** by `getpaseo`
- Implemented VS MCP Paseo-name aliases — Thanks to **Paseo** by `getpaseo`
- Implemented ACP adapters — Thanks to **Agent Client Protocol** by `Zed Industries`
- Implemented VS native schedules & heartbeats — Thanks to **Paseo** by `getpaseo`
- Originally built on Paseo by `getpaseo` — runner-era agent orchestration
- Implemented runner-agent terminals (PTY shells) — Thanks to **node-pty** by `Microsoft` and **xterm.js** by `the xterm.js authors`
- Implemented hand-pixelled office art pipeline (indexed palettes, batch scripts) — Thanks to **Aseprite** by `Igara Studio`
- Implemented Aseprite pixel pipeline — Thanks to **aseprite-mcp** by `diivi`
- Implemented QR pairing scan — Thanks to **jsQR** by `cozmo`

## Community Accolades (v0.3)

- Implemented phone pane device host — Thanks to scrcpy by Genymobile (Romain Vimont)
- Implemented phone pane device stream bridge — Thanks to scrcpy by Genymobile (Romain Vimont)
- Implemented phone pane browser decode and input bridge protocol (protocol reference only, nothing vendored) — Thanks to ws-scrcpy by NetrisTV
- Implemented README refresh — Thanks to **Paseo** by `getpaseo` (credit retained)
- Implemented Boring Mode B1 (app.vibe + standalone boring.css) — Thanks to **Claude Code** by `Anthropic` and **Antigravity** by `Google DeepMind`
- Implemented Boring Mode B2 (whole-app Antigravity ADE shell + card-grid dashboards) — Thanks to **Antigravity** by `Google DeepMind` and **Claude Code** by `Anthropic`
- Implemented Boring Mode B3 (Perfection compact corporate header) — Thanks to **Claude Code** by `Anthropic` and **Antigravity** by `Google DeepMind`
- Implemented Boring Mode B2r layout/readability refine (idea-125) — Thanks to **Antigravity** by `Google DeepMind` and **Claude Code** by `Anthropic`
- Implemented Boring Mode B2r live 4K refine round 1 (idea-125) — Thanks to **Antigravity** by `Google DeepMind` and **Claude Code** by `Anthropic`
- Implemented Boring Mode B4 (Normal/Psycho first-launch picker, label rename & B2r2 4K polish) — Thanks to **Antigravity** by `Google DeepMind` and **Claude Code** by `Anthropic`
- Implemented Normal Mode UX redesign (desk D1–D2: tokens, measure, NEEDS YOU attention spine) — Thanks to **Antigravity** by `Google DeepMind`
- Implemented outbound E2EE relay hardening — Thanks to **@noble/curves** by `Paul Miller (paulmillr)`
- Implemented runtime debug bridge — Thanks to **godot-mcp-runtime** by `Erodenn`
- Implemented Normal-mode self-hosted typography — Thanks to **Plus Jakarta Sans** by `Tokotype` (SIL OFL 1.1) and **IBM Plex Mono** by `IBM` (SIL OFL 1.1); woff2 + licences in `public/fonts/`
- Implemented Grok Build (grok-sub) ACP subscription pool and usage meter — Thanks to **Paseo** by `getpaseo`
- Implemented Grok guest seat — Thanks to Paseo by Mohamed Boudra (ACP spawn pattern)
- Implemented Shell v2 interface redesign — Thanks to **Carbon** (redesign conference with Fable + Astra) by `VibeSquad`
- Implemented slide-to-confirm and diff sheet — Thanks to Carbon (redesign conference with Fable + Astra) by VibeSquad
- Implemented xAI row research — Thanks to Artificial Analysis (benchmarks) by `Artificial Analysis`

## Darkroom

- Implemented the Darkroom media bin — Thanks to **Sony Vegas** by `Sony Creative Software`
- Implemented Darkroom workspace chrome — Thanks to **Hypnospace Outlaw** by `No More Robots`

## Third-party runtime dependencies (v0.2.9)

- **@noble/curves 2.4.0** by `Paul Miller` (MIT) — runtime dependency: X25519 key agreement for the E2E relay tunnel (pure-JS fallback where WebCrypto lacks it)
- **godot-mcp-runtime** by `Erodenn` (Owen Sterling) (MIT, commit `3b8a4f31`, v4.0.1) — external dev tool: MCP server + `McpBridge` autoload used for Godot playtest debugging. Not vendored or copied into this repo. Copyright (c) 2025-2026 Owen Sterling.

- Implemented Codex ACP adapter (probe, pricing, plan-limit placeholder) — Thanks to **codex-acp** by `Zed Industries`

## Storybook Studio dependencies

- **Ajv 8.20.0** by `Evgeny Poberezkin` and contributors (MIT) — Storybook Studio JSON Schema validation for the server, CLI, and fixture tests.
- **yaml 2.9.1** by `eemeli` (ISC) — Storybook Studio YAML parsing for the server and CLI.
- **React Flow 13.1.0** by `xyflow` (MIT) — lazy desktop Studio graph navigation.
- **Dagre 3.1.5** by `Chris Pettitt` (MIT) — stable Studio graph layout.

- Implemented Studio graph navigation — Thanks to React Flow by xyflow
- Implemented Studio graph layout — Thanks to Dagre by Chris Pettitt

- Implemented E4 mechanical worker prefix arm — Thanks to the harness-efficiency conference slate by Carbon (Gemini app pass)

- Implemented collapsible project rail folders — Thanks to **Discord** by `Discord Inc.`
