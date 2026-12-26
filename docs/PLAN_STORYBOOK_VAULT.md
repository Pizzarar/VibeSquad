# Plan: Storybook Obsidian Vault Round Trip

**Goal:** Write in Obsidian on a desktop PC, then return to Storybook or chat to see one short list of changes and put approved text into the game. Free tools only by default; nothing opens to the internet.

**Existing write paths we reuse (no second writer):**
Both paths write only inside a linked review worktree on `storybook/review-<YYYY-MM-DD>` (`server/storybook/marks.mjs:542-579`), serialized by `locked(repo)` (`marks.mjs:330-336`), never touching main checkout or pushing:
- **`marks.mjs`** (`marksFor`: `set`/`commit`/`previewApply`/`apply`, `marks.mjs:1395-1484`): writes `owner_rewrite` + `OWNER-OK` to `docs/review/text_review.csv` and runs `tools/review_pack.py --apply --yes` + `--write` (`marks.mjs:1311-1391`) to update existing strings in `data/*.json`.
- **`author.mjs`** (`authorFor.mutate`, `author.mjs:1898-1927`; owner-only HTTP route `server/storybook/api.mjs:520-551`): byte-preserving JSON edits (`json-span.mjs`) + `review_pack.py --write` + one-step `undo` (`author.mjs:1767-1891`). Supports `quest-step-add/remove/reorder/update`, `location-roster-fix`, `character-add`, `line-add`, `line-remove` (`author.mjs:96-106`), plus cast rename/move/remove operations.

---

## 1. Vault location, generation, and safe refresh

- **Live vault (default option):** One Obsidian vault root folder on a remote host (for example `<vault-root>\` accessed over SMB/LAN and read over SSH). It has `.obsidian\` at the root and one subfolder per project (`<vault-root>\<Project>\`). The server reads (read-only) **only inside its own `<Project>\` subfolder** — never `.obsidian\` and never sibling project folders.
- **Cross-project name clashes (single vault):** Because all projects can share one Obsidian vault, generic page names (`Start here`, `Quests - all in order`, common character/place names) clash in wikilinks and Quick Switcher. Exporters/formats should use path-qualified wikilinks (`[[<Project>/...|Label]]`) or project-distinct filenames for shared page types, and vault diff/ID resolution must stay strictly scoped to `<Project>\`.
- **First-run seeding:** When pointed at an existing live vault folder, seed `vault-state.json` from an untouched baseline export folder (configured via `baselinePath`, never passed from an HTTP request) rather than overwriting the live folder, so existing edits show up immediately as diffs.
- **State, cache, and history on the server:** Stored under `<vs-home>/storybook/<project>/` (via `dataHome()`, `server/storybook/git-read.mjs:433`, alongside `<project>-seen.json` in `changes.mjs:126-130` and `<project>/suggestions.json` in `suggestions.mjs:23-26`), never inside the game repo or `/tmp`:
  - `vault-state.json` — `{ baseSha, baseRef, exportedAt, files: { [relPath]: { sha256, blocks: { [id]: { sha256, text } } } } }` (kept off the share so Obsidian cannot edit it).
  - `vault-cache/` — last-read copy from the vault host (keeps Storybook readable if the host is asleep).
  - `vault-history/` — local git repo on the server; commits a snapshot on every changed read for free point-in-time recovery.
- **Generation:** Exporter reads `buildSnapshot(project, { ref })` (`api.mjs:184-186`), defaulting to the open `storybook/review-*` branch when one exists (`marks.mjs:542-560`), else `origin/<default>`.
- **Safe refresh (never overwrites unread writing):**
  - Unchanged file (`diskHash === state.sha256`): overwrite atomically (write temp file, re-check hash, replace) and advance `vault-state.json`.
  - Modified in the vault (`diskHash !== state.sha256`): **never overwrite**. Keep the writer's copy; if the game also changed that ID since `baseSha`, surface a conflict (Section 3).
  - User-created file (absent from `vault-state.json`): never touched or deleted by refresh.

---

## 2. Edit recognition, page contract, and mapping to game data

**What the round trip requires of the page format:**
1. Every writable game-backed item carries one stable machine ID (backtick ID or frontmatter key) mapping 1:1 to a `data_path` or entity ID.
2. Each writable ID lives in **one canonical page only**. Overview pages (e.g., all quests in order) must be read-only (`generated: true`) or Obsidian transclusions (`![[...]]`), not a second writable copy.
3. Explicit boundary between game-backed text fields and freeform notes (e.g., a `**My notes:**` section).
4. Mechanical fields (objectives, stats, item counts) are marked read-only so edits there route as proposals, not text overwrites.
5. Because multiple projects may share one vault, internal links should be path-qualified (`[[<Project>/...|Label]]`) or filenames project-distinct so page names do not clash across projects in wikilinks or Quick Switcher.

**Mapping vault diffs against `vault-state.json`:**

| Vault change | Path | How it applies |
|---|---|---|
| Changed existing text (data-backed ID: quest title/story, trader desc, relation line, squad bio/name, location long-haul) | **Direct** | `marksFor` batch `edit` + `commit` + `apply` (`marks.mjs:1422-1482`) -> `review_pack.py --apply` on `storybook/review-*`. |
| Changed code/UI line (system or script strings with no `data_path`) | **Mark + Proposal** | `marksFor` records `owner_rewrite` + `NEEDS-REWRITE` in `text_review.csv` (`marks.mjs:119-165`); an agent applies it to code. |
| New relation line or new quest step on a trader page | **Direct** | `author.mjs` `line-add` (`author.mjs:1447-1481`) or `quest-step-add` (`author.mjs:1132-1174`). |
| New character page (Trader or Squad folder, required fields present) | **Direct** | `author.mjs` `character-add` (`author.mjs:1402-1445`); extra lore/notes become a companion proposal. |
| New quest/location/enemy/item page or mechanical objective edit | **Proposal** | Bundled handoff to the narrative/game lane. |
| Renamed/copied page with edits | **Seen + Diff** | Shows the changed lines inline so edits are never hidden behind a generic page count. |
| Deleted character/quest/line | **Direct (confirm)** | `author.mjs` `character-remove` / `quest-step-remove` (`author.mjs:1176-1208`) / `line-remove` (`author.mjs:1483-1536`); existing ref + `scanCodeReferences` checks block with 409 if still referenced. |
| Free notes with no ID (`**My notes:**`, scratch pages) | **Proposal** | Routed as a single grouped handoff/inbox item for an agent; never silently dropped. |

---

## 3. Conflicts

1. **Game changed + vault changed (same ID):** Compare `baseHash` (`vault-state.json`) vs `liveHash` (current snapshot) vs `vaultHash` (vault file).
   - `liveHash === baseHash` -> clean apply. `vaultHash === liveHash` -> no-op.
   - All three differ -> **3-way conflict** row in the Coming-Back list (Mine / Game / Original) with 1-click **Keep mine** (passes live `seen` text so `marks.mjs:176-190` accepts the intentional overwrite), **Keep game** (leaves game text unchanged), or **Edit**.
2. **Same text on two pages:** Prevented by the one-canonical-page rule above (overview pages use transclusions or `generated: true`). **Safety net:** if two files still contain the same ID with different non-base edits, block apply for that ID and show a **Duplicate edit** picker; apply uses the winning copy.

---

## 4. Transport: server (Linux) <-> desktop PC (Windows)

### Lead option: Local folder on desktop host (SMB + SSH)
For a single-writer workflow, only the desktop PC opens Obsidian, and the server performs read-only reads over SSH using a base64-encoded PowerShell command (never touching `.obsidian/` or sibling project folders, never descending into junctions or reparse points, and skipping locked/unreadable files individually instead of failing the whole read).
- **Obsidian on SMB quirks:** (1) Windows SMB does not reliably push Win32 file-watch events, so external refreshes may not appear in an already-open Obsidian window until reload/reopen (or a polling plugin like *Shared Drive Refresh*). (2) Prefer a **mapped drive letter** over a raw UNC path to avoid Electron network-drive prompts on embedded assets and broken external links. (3) Never read, write, or delete `.obsidian/`.
- **Concurrent save / locked file:** If Obsidian holds an exclusive lock on a file during a read, that file is reported as "could not be read" and never treated as deleted; the rest of the vault still loads.
- **Host asleep or off:** Storybook falls back to `vault-cache/` read-only with a short "Can't reach <host>" notice (raw error details on click).
- **Backups / history:** The server snapshots `<vault-root>\<Project>\` into `<vs-home>/storybook/<project>/vault-history/` (local git) on changed reads so accidental deletes or corruption are recoverable.
- **Access hardening:** When exposing a vault folder over a LAN share, restrict the share and NTFS ACLs to the writer's account rather than granting broad LAN access.

### Fallbacks & other options

| Option | Headless Linux server | Cost | Privacy of unreleased text | Notes |
|---|---|---|---|---|
| **Google Drive** (fallback 1) | Yes, via `rclone` (one-time OAuth on a browser PC; custom free Client ID recommended to avoid rate limits). | Free tier (15 GB). | Leaves LAN to Google servers; Google indexes unencrypted files (`rclone crypt` hides files from Google Drive for Desktop). | Desktop edits a local folder via Google Drive for Desktop (fixes SMB file-watching & works offline). |
| **Obsidian Sync** (fallback 2) | Yes, via official `obsidian-headless` CLI (Node 22+, `ob sync --continuous`). | **Paid:** requires explicit approval. | Leaves LAN to Obsidian servers, but supports zero-knowledge **AES-256 E2EE** (`--encryption end-to-end`). | Best local-first UX + native file watching + built-in history; requires paid subscription. |

- **Small Obsidian plugin -> VS API:** Zero new ports/daemons using VS's owner Bearer token (`server/auth.mjs:25`), but adds plugin maintenance and requires desktop Node `https` + `ca.crt` pinning if VS uses self-signed HTTPS.
- **Syncthing over Tailscale:** Free local-first sync with discovery/relays disabled (`22000/tcp` on Tailscale only), but adds a Windows daemon and produces `.sync-conflict-*.md` files on offline collisions.
- **Private Git + Obsidian Git:** Free versioned offline sync, but needs Git for Windows + plugin setup and writes `<<<<<<<` conflict markers into prose (and private GitHub sends text off-LAN).

---

## 5. The coming-back moment (Storybook + chat)

- **Storybook default page:** When a project has a vault configured, land on **Vault / Incoming** first (`StorybookVault.tsx`), keeping the existing tabs one click behind **Checks & browse**.
- **What they see:** One short list with at most 3 collapsible groups (empty groups hidden):
  1. **Ready to apply** — `Entity · old -> new` (with word-level diff clamped to ~6 lines + **Show full** for long text; short text keeps before/after), pre-checked, with Select all / none when multiple rows exist.
  2. **Needs a pick** — conflicts only, with inline choices (`Keep yours` / `Keep game text` or page picker).
  3. **Seen, not applied yet** — notes, objectives, unreadable files, renamed/copied page edits, and unkeyed lines.
- **Sticky footer & Undo:** Keep the Apply bar sticky at the bottom with selection count (e.g. `Apply 38 of 40`) and how many conflicts still need a pick. After Apply, show inline **Undo** when safe, or explain in plain words why Undo is unavailable (e.g. someone else committed on the review branch). Keep the wording plain (`Saved for review, not in the main game yet`), with the branch name on hover.
- **In chat (planned):** `vs storybook vault diff <project> --json` (read-only) to post counts and link straight to Storybook's Apply button (writes remain owner-only per `api.mjs:520-551`).

---

## 6. What Storybook stops doing up front

- Stop landing on the 8-tab dashboard (`Home | Review | Quests | World | Cast | Items | Problems | Glossary`, `src/storybookLogic.ts:1062-1071`) with 4 attention buckets, `ChangesCard`, `ProgressBarRow`, `Flagged` suggestions, and the `StorybookGuide` modal (`src/StorybookHome.tsx:66-120`) when a vault is configured.
- Stop treating line-by-line `Review` (`StorybookText`) as the main writing UI (keep it under Checks & browse for bulk OK, contract previews, and AI suggestions).
- Stop putting adapter warnings and check badges in the top bar ahead of the calm vault landing view.

---

## Build blocks

| Block | Scope | Touches | Done check |
|---|---|---|---|
| **B1: Round trip via SSH / local vault** | Seed `vault-state.json` from a configured `baselinePath` (or configured local vault path), read the configured vault read-only (never descending into reparse points, never failing on one locked file), snapshot to `vault-history/`, parse the page format, Vault default view in Storybook, 1-click Apply/Undo via `marksFor`. | `server/storybook/vault.mjs`, `server/storybook/vault-dropoff.mjs`, `server/storybook/vault-format.mjs`, `server/storybook/vault-formats/export-v1.mjs`, `server/storybook/api.mjs`, `src/StorybookVault.tsx`, `src/StorybookVault.css`, `src/StorybookView.tsx` | Edit a quest line in the vault, open Storybook -> see 1 row, click Apply -> `storybook/review-*` commit updates only that quest + `text_review.csv`; Undo reverts cleanly. |
| **B2: Full vault + structural + conflicts** | All entity types + reference + read-only overview, structural apply via `author.mjs` (add/remove/rename/move), notes -> lane proposal. | `server/storybook/vault.mjs`, `server/storybook/vault-apply.mjs`, `src/StorybookVault.tsx` | Edit a line, add a line, rename a character, edit a conflicting line, and add a note -> direct items commit cleanly on `storybook/review-*`, conflict prompts, note queues one handoff. |
| **B3: Chat & CLI** | `vs storybook vault status\|diff\|export [--json]` so chat can summarize vault edits. | `cli/vs.mjs`, `server/storybook/vault.mjs` | CLI diff JSON matches Storybook UI counts. |
| **B4 (optional): Fallback sync adapter** | Swap transport module to `rclone` (Google Drive) or `obsidian-headless` (Obsidian Sync, if approved). | `server/storybook/vault-sync.mjs` | Vault diff/apply works identically over the chosen fallback transport. |

## Real risks

- **Format drift:** Exporter/parser disagreeing with the page format silently misses IDs. *Mitigation:* B1 tests strict export -> edit -> parse -> diff round-trip fixtures.
- **SMB stale view in Obsidian:** External refreshes may not show in an open Obsidian window until reload. *Mitigation:* Document mapped drive + reload (or polling plugin); keep B4 fallback ready.
- **Over-broad share permissions:** A LAN share with broad write permissions exposes unreleased story text. *Mitigation:* Restrict share/NTFS ACLs to the writer's account; local `vault-history/` snapshots protect against accidental deletes.
- **Unmerged `review-*` drift & dirty-file clobber:** Long-lived review branches multiply conflicts; hash bugs could clobber prose. *Mitigation:* 3-way conflict picker, dirty-file preservation tests, and safe Undo checks.
