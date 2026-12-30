---
id: gemini
group: providers
level: 1
method: npm
winget_id: n/a
verified: 2026-11-01 (install and login read from https://github.com/google-gemini/gemini-cli and https://geminicli.com/docs/get-started/installation; not run on this PC)
licence: own
size: small
---

# Google Antigravity and Gemini CLI

## When you want this
For Gemini models in VibeSquad, install the Antigravity CLI (`agy`). VibeSquad runs `agy acp` and calls
this provider **Antigravity (Gemini)**. The separate `gemini` CLI instructions below are for using that tool on its own.

**Read this first.** The official page says free individual access and Google AI Pro / Ultra (Google One) moved to
the **Antigravity CLI** on June 18, 2026, and that Gemini CLI is for Code Assist Standard / Enterprise licences.
If you have no paid Google licence or API key, pick [opencode](opencode.md) instead. The Antigravity CLI install
commands (verified: 2026-11-22, read from https://antigravity.google/docs/getting-started?tab=cli):
- Windows PowerShell: `irm https://antigravity.google/cli/install.ps1 | iex`
- macOS / Linux: `curl -fsSL https://antigravity.google/cli/install.sh | bash`
- Check with `agy --version`.

After signing in to Antigravity, check **Settings → Models & Providers** in VibeSquad. When starting a chat,
choose a role first. Use **Model override (optional)** if you want to select a Gemini route offered for that role.

## Install the standalone Gemini CLI (Windows)
Needs `node` (core module). The official page says Node.js 20.0.0 or newer, and Windows 11 24H2 or newer.
```powershell
npm.cmd install -g @google/gemini-cli
```
Official pages (fetched 2026-11-01): https://github.com/google-gemini/gemini-cli and
https://geminicli.com/docs/get-started/installation

Then run the PATH refresh (see `START_HERE.md`). If Verify still fails, restart your chat in VibeSquad
(or open a **new** terminal window if you are doing this by hand).

## macOS line
`macOS: brew install gemini-cli` (from the same official page; UNVERIFIED: not tested on a Mac).

## Verify
Run the PATH refresh first (see `START_HERE.md`, "PATH refresh").
```powershell
gemini --version
```
Expected: a version matching `^\d+\.\d+\.\d+`.

## First run (the human's steps)
1. Run `gemini` once. The official page lists three logins: **Sign in with Google** (for a Code Assist licence), a
   **Gemini API key**, or **Vertex AI**. Use your own account.
2. Never paste an API key into the chat or a file. Set it only as the official page describes, in your own terminal.

## Gotchas
- In PowerShell use `npm.cmd`, not `npm` (a fresh PC blocks scripts). If a command you installed says "running scripts is disabled", run its `.cmd` form, for example `gemini.cmd --version`.
- Free access has moved. Check what your Google account can use before you install.

### Antigravity / Gemini as a worker
Lessons from running Google's Antigravity (`agy`) and Gemini agents on a team:
- In VibeSquad the runner approves an Antigravity worker's permission requests automatically, so it does not stall
  waiting for you (VibeSquad also sets `approvalPolicy: skip` on these workers itself; you do not set it). Because nothing
  asks you first, run it only on its own task branch or worktree, never on one that can reach `main`.
- Run commands in the foreground, with a `timeout` on every one.
- Put multi-part commands in a script file, with no nested quotes.
- It can only read inside its workspace, so copy any input files in first.
- Keep worker tests and builds in the foreground. Leads can use `vs watch add <id>` to get a completion ping.
- It invents numbers and `file:line` citations in prose. Require every number and citation to be "printed by a
  command this session", and check one.
