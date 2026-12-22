# PLAN: One Chat fold (idea-3240; idea-3153/3154)

Owner principle 12-21 5:16 PM ET: only the right-side One Chat is a chat. Every other chat/send input folds into it or justifies itself. One Needs-you surface.
Base: origin/master `41f81153` (swap UI `14b00a93` is in). Census: `docs/lanes/bug-chaser/one-chat-input-census-1222.md` (@bug, MAIN checkout, untracked; read at 568d8f03, so lines below were re-checked at 41f81153).
Counts: **16 fold · 1 delete · 11 keep · 4 covered by W4** (BoringAgentHeader.tsx:370,:399; BoringDecisionDesk.tsx:2288,:2784 = out of scope here).
Keep (11, do not touch): Composer.tsx:723 (the engine), ConferenceRoom.tsx:427, ShellV2Timeline.tsx:834 "Ask about this", TesterCockpit.tsx:54, PhoneBugSheet.tsx:75, MockArtifactPane.tsx:31 (spec intake), PermissionCard.tsx:288 (plan editor), DrawerHeader.tsx:1060, StudioWorkspace.tsx:556, Timeline.tsx:2156, CommandPalette.tsx:735.
Plan style: build full-size and reversible. Each fold ships behind `localStorage vs.onechat.fold.<id>` default ON; old input stays in code for one wave (flag OFF = old input). Delete the old input in the Phase 3 cleanup, not here.

## Census corrections (checked in code)
- `StorybookMarks.tsx` is `src/StorybookMarks.tsx:165` (census said `src/storybook/`, which does not exist).
- `HandoffModal.tsx` lost ~109 lines in the swap (`14b00a93`); `Initial prompt` is now `:161` (`<Field label="Initial prompt">`). Verify what remains before F9.
- `ShellV2RightStack.tsx:167` is now the `Type your answer` textarea at `:168`. Other lines drift by 0-5; locate by the placeholder text, not the number.

## Primitives to reuse (checked, nothing parallel built)
- `src/prefillOverlordChat.ts`: `prefillOverlordChat(overlordId, text)` appends to the One Chat draft via `drafts.ts` and focuses `#shell-v2-overlord-chat`. Never sends. Already used by `ShellV2Timeline.tsx:652` and `ShellV2StationFrame.tsx`.
- `Composer.tsx`: slash menu (`slashToken`, `filterSlash`, `pickSlash`, `FALLBACK_COMMANDS = /btw /compact /clear /help /model /mode /rewind`, line 49); `/btw` queue (`composerQueue.ts`); `@mention`; ctx sources (`contextSources.ts`); attachments/images; draft store (`drafts.ts`).
- `src/oneChatSwap.ts` + `leadSuccessor.ts` (the swap UI): the lane recipient switch; HandoffModal is already thinned onto it.
- Server: `vs inbox add` / `POST` idea route (IdeaInbox intake), `vs log`, `council-ask` route, `sendMessage`, `server/owner-replies.mjs` receipts (W1), commitments plan `docs/PLAN_ONE_CHAT_CONTINUOUS.md` (K1-K5 server; one-chat ack UI `src/oneChatAck.ts`).
- `vs --help` has no verb for "send to One Chat"; folds are client-side. `vs inbox add`, `vs log <type>`, `vs pin new` exist and are the server targets of the verbs below.

## Mechanisms (the four things a fold can become)
- **V** slash verb in the One Chat composer: `/idea <text>`, `/log <type> <text>`, `/council <q>`, `/spawn <role> <prompt>`. Client intercepts the verb before send, calls the existing route, echoes a receipt line in the timeline. Not forwarded to the agent.
- **C** reply-to chip above the composer ("Answering: <ask>", "Denying: <tool>", "Riffing: <artifact>"). Send routes to that target; Esc or x clears. Chip does not change who One Chat is for after send.
- **P** prefilled draft via `prefillOverlordChat`-style helper (generalised in F0). Cursor lands in One Chat; owner edits and presses Send.
- **R** recipient retarget ("Message {lane}"): sets the One Chat target for the next send.

## Blocks
Common to every fold: new test `test/desk-onechat-fold-<id>.test.mjs` (the old input gone when flag ON, replacement present, send payload unchanged vs old route); `npm run typecheck`; flag-OFF path still renders old input.

### F0 Foundation (W0; blocks everything)
- Replace: nothing user-facing. Adds `src/oneChatPrefill.ts` (generalises `prefillOverlordChat(targetId, text, {chip?, verb?})`), chip slot in `Composer.tsx`, verb registry (`/idea /log /council /spawn`) appended to `FALLBACK_COMMANDS`, verb dispatch in the submit path, receipt line. Re-export `prefillOverlordChat` unchanged for existing callers.
- Touches: `src/Composer.tsx`, `src/prefillOverlordChat.ts`, new `src/oneChatPrefill.ts`, `src/oneChatVerbs.ts`, `src/shellV2Chat.css`.
- Tests: `test/desk-one-chat-ui.test.mjs`, `test/composer-slim.test.mjs`, `test/composer-queue-btw.test.mjs`, `test/composer-queue-store.test.mjs`, `test/bor-b16-composer.test.mjs`, `test/desk-phone-pwa-composer.test.mjs` (phone reuses the Composer), `test/desk-one-chat-swap.test.mjs` + new `test/desk-onechat-fold-f0.test.mjs`.
- UX gate: yes (Composer is Normal-mode UI).

### Folds (each: input -> replaced by)
| # | Input (file, label, sends to) | Replaced in One Chat by | Touches |
|---|---|---|---|
| F1 | `ShellV2RightStack.tsx:168` "Type your answer" (agent decision reply) | **C** chip "Answering: <ask>" on the decision pin; card keeps option buttons only; the send resolves the decision | `ShellV2RightStack.tsx`, `Composer.tsx` (chip arg) |
| F2 | `PermissionCard.tsx:307` "Your answer…" (permission answer) | **C** chip "Answering: <tool ask>"; card keeps Allow/Deny buttons | `PermissionCard.tsx` |
| F3 | `PermissionCard.tsx:576` "Tell the agent what to do instead…" (deny note) | **C** chip "Denying: <tool>"; Deny button arms the chip, next send is the deny note; plain Deny still one click | `PermissionCard.tsx` |
| F4 | `ContextAnswerForm.tsx:109` "Enter to send" (context answer) | **C** chip "Context question"; form keeps the 30s countdown + choices, free text goes through chip | `ContextAnswerForm.tsx` |
| F5 | `PinGrid.tsx:549` "Message {lane}…" QuickReply (Brainstorm agent) | **R** click the pin sets One Chat recipient to that lane's Buddy, focus composer | `PinGrid.tsx` |
| F6 | `InlineEdit.tsx:245` "What should change?" (edit-resend) | **P** draft "Edit <msg ref>: " with the original quoted as a ctx source; send re-sends as edit | `InlineEdit.tsx` |
| F7 | `MockArtifactPane.tsx:56` "Riff: what should change?" (riff agent) | **C** chip "Riffing: <artifact>" + **R** recipient = riff agent; line 31 spec intake stays | `MockArtifactPane.tsx` |
| F8 | `CouncilAskModal.tsx:115` "Question" (council second model) | **V** `/council <question>`; modal keeps only the model/chair picker, opened by the verb with the question prefilled | `CouncilAskModal.tsx` |
| F9 | `HandoffModal.tsx:161` "Initial prompt" (new agent first prompt) | **V** `/spawn <role> <prompt>`; modal keeps role/provider/model choice, no text box | `HandoffModal.tsx` |
| F10 | `TeamFeed.tsx:156` "Post as owner…" (vs log) | **V** `/log <type> <text>` (types as `vs log`); feed becomes read-only | `TeamFeed.tsx` |
| F11 | `IdeaInbox.tsx:731` "Type an idea or paste a dump" (Idea Inbox) | **V** `/idea <text>` (multi-line paste = one card per non-empty line (parity with the old box), as the box does now); inbox keeps list + triage | `IdeaInbox.tsx` |
| F12 | `PinIdeas.tsx:450` "I just thought of…" (Idea Inbox / new team) | **V** `/idea` (same verb); "new team" branch = `/idea --new-team <name>`, else **P** draft | `PinIdeas.tsx` |
| F13 | `CommandPalette.tsx:1284` palette send route (sendMessage) | **P** palette "Send…" row prefills One Chat instead of sending; palette search at `:735` stays | `CommandPalette.tsx` |
| F14 | `BriefEditor.tsx:102` auto "Brief updated" ping | Editor stays. Auto-ping to the agent is kept; it also shows as a one-line system note in the One Chat timeline (note-only; draft chip dropped, lead decision 12-22); lean below | `BriefEditor.tsx` |
| F15 | `ShellV2StationFrame.tsx:62` "Send to lane" menu | **R** menu item retargets One Chat + **P** the station context; menu no longer calls `sendMessage` | `ShellV2StationFrame.tsx` |
| F16 | `StorybookMarks.tsx:165` "What should change?" (Studio agent; census says unverified) | **C** chip "Redo mark: <mark>"; "Note"/"New text" edit modes at `:165` stay (they are not chat). Verify what `redo` sends first | `StorybookMarks.tsx`, `storybookMarksLogic.ts` |

### Per-block verification (run the listed tests + typecheck; full suite at merge only)
| # | Run (node --test unless noted) | Also |
|---|---|---|
| F1 | `test/desk-one-chat-ui.test.mjs`, `test/boring-mode.test.mjs`, `test/hub-pages.test.mjs`, `test/pins-focus.test.mjs` | Playwright e2e of a decision pin reply (a SKIP does not count) |
| F2, F3 | `test/boring-mode.test.mjs` + `grep -l PermissionCard test/*.mjs` (run all hits) + new test | UXR mandatory (`src/PermissionCard.tsx` is on the SPEC gate list); deny with and without note |
| F4 | `grep -l ContextAnswerForm test/*.mjs` + new test | countdown/readOnly unchanged |
| F5 | `test/pins-focus.test.mjs`, `test/pin-brief-home.test.mjs` | |
| F6 | `test/ade-inline-edit.test.mjs` | edit-resend payload identical |
| F7 | `test/mock-artifact-pane.test.mjs`, `test/mock-riff.test.mjs`, `test/mock-station.test.mjs` | spec intake `:31` unchanged |
| F8 | `test/council-ask.test.mjs`, `test/conf-b2-council-ask-ui-e2e.test.mjs`, `test/council-chair.test.mjs` | |
| F9 | `test/lead-handoff.test.mjs`, `test/desk-one-chat-swap.test.mjs` | spawned agent gets same first prompt |
| F10 | new test + `grep -l TeamFeed test/*.mjs` | `/log` types == `vs log` types |
| F11, F12 | `grep -l -E "IdeaInbox\|PinIdeas" test/*.mjs` + new test | one card per block; hub-pages contract |
| F13 | `test/crunch-palette.test.mjs`, `test/palette-window.test.mjs`, `test/desk-r1-object-palette.test.mjs` (+ `-playwright`) | |
| F14 | `test/bugs2-brief-ui-guard.test.mjs`, `test/bugs2-brief-wipe.test.mjs`, `test/brief-path.test.mjs` | |
| F15 | `test/desk-cockpit-d6-stations.test.mjs`, `test/desk-cockpit-d7-stations.test.mjs`, `test/desk-station-reorder.test.mjs` | |
| F16 | `test/storybook-marks-client.test.mjs`, `test/storybook-marks.test.mjs` | |
UX Review: run one `UX Reviewer` pass **per wave** over the wave range (base..tip, with screenshots at 290px sidebar + docked chat width). PASS = 0 critical, 0 major. Mandatory (Normal-mode gate): F0, F1, F2, F3, F4, F13 (and any block touching `src/Boring*`, `Timeline.tsx`, `PermissionCard.tsx`, `BoringContextPanel.tsx`). Others: UXR runs alongside, not a gate.

## D1 Delete (OWNER OK REQUIRED; do not start)
- `src/DrawerHeader.tsx:1023` duplicate idea-park `<textarea>`. IdeaInbox is the intake and `/idea` (F11) replaces typing there. Deleting a user-facing input is an owner gate.
- Touches: `src/DrawerHeader.tsx` only (keep `:1060` summary doc). Verify: `test/drawer-header-models.test.mjs`, typecheck, grep for any `data-testid` of the park box in `test/` and e2e.
- Order: after F11 lands and the owner has tried `/idea` (so the delete is not the only path). Reversible: one revert.

## Parallel table (waves; blocks inside a wave are file-disjoint)
| block | touches | clashes with |
|---|---|---|
| F0 | Composer.tsx, prefillOverlordChat.ts, new oneChat*.ts, shellV2Chat.css | everything (do first, alone) |
| F4 | ContextAnswerForm.tsx | none |
| F5 | PinGrid.tsx | none |
| F6 | InlineEdit.tsx | none |
| F7 | MockArtifactPane.tsx | none |
| F8 | CouncilAskModal.tsx | none |
| F9 | HandoffModal.tsx | none (swap merged) |
| F10 | TeamFeed.tsx | none |
| F16 | StorybookMarks.tsx, storybookMarksLogic.ts | none |
| F1 | ShellV2RightStack.tsx, Composer.tsx (chip arg only) | F15 (ShellV2 chrome), F0 |
| F2 + F3 | PermissionCard.tsx | each other (same file: one worker, serial) |
| F11 | IdeaInbox.tsx | F12, D1 (same `/idea` verb behaviour) |
| F12 | PinIdeas.tsx | F11 |
| F13 | CommandPalette.tsx | none |
| F14 | BriefEditor.tsx | none |
| F15 | ShellV2StationFrame.tsx | F1 |
| D1 | DrawerHeader.tsx | F11 (order only), owner OK |

| wave | blocks | gate to start | review |
|---|---|---|---|
| **W0** | F0 | none | UXR gate; cross-family Review of the verb dispatch (it sends to routes) |
| **W1** (8 parallel) | F4, F5, F6, F7, F8, F9, F10, F16 | W0 merged | one UXR over the wave |
| **W2** (4 parallel) | F1, F2+F3 (one worker), F11, F13 | W1 merged | UXR gate (F1, F2, F3, F13) |
| **W3** (3 parallel) | F12, F14, F15 | W2 merged (F12 needs F11's `/idea`; F15 needs F1) | one UXR |
| **W4** | D1 | owner OK + F11 tried by owner | none beyond test |
F13 and F14 have no dependency beyond F0 and may start in W1 if capacity is idle; they sit later only to keep waves reviewable.
Waves: **5** (W0-W4); 4 if D1 rides in W3 after owner OK.
Cross-lane: shared `src/Composer.tsx` is also touched by @mod/@bor; F0 is the only block that edits its structure, so rebase small and tell @bor before W0. @desk W4 items (BoringAgentHeader/BoringDecisionDesk) stay on their own plan; do not duplicate.

## One Needs-you surface (the second half of the principle)
Not a new block: F1-F4 remove the inline answer boxes so decision/permission/context asks answer only through the pin + One Chat chip. Remaining duplicate surfaces are a separate census (not in the 16); queue to @bug if found in UXR.

## Decided
- Reuse, do not rebuild: `prefillOverlordChat` + `drafts.ts` (P), Composer slash menu + `FALLBACK_COMMANDS` (V), swap UI recipient switch (R), existing server routes behind `vs inbox add`, `vs log`, council-ask, `sendMessage`. Checked `vs --help` for a send/chat verb: none; `vs pin new`, `vs inbox add`, `vs log` are the targets of `/idea` and `/log`.
- Verbs are client-side only (intercepted in One Chat's composer); they are never forwarded to the agent as text, so they do not collide with runner slash commands. Receipts echo in the timeline (reuses W1 receipt style).
- Flag per fold, old input kept one wave: reversible, per the swarm/R22 rule.
- Keep list stands as the census gave it; the 4 W4 items are out of scope.
- No new owner gates except D1 (delete of a user-facing input).

## Owner questions (each with lean)
1. **D1 delete** the DrawerHeader idea-park box? Lean: yes, after `/idea` has landed (W4).
2. **F14 BriefEditor ping**: keep auto-ping to the agent, or turn it into a draft the owner sends? Lean: keep the auto-ping (it is not an owner-typed chat input) and show it as a timeline note. Decided 12-22: note-only, auto-ping kept, draft chip dropped.
3. **F2/F3 permission answer through the One Chat chip** (the agent is blocked on it): fold, or keep the inline deny note as "justifies itself"? Lean: fold with the chip; plain Allow/Deny stay one click, so nothing gets slower.
4. **F11 IdeaInbox textarea**: it is the intake itself. Fold to `/idea` and keep list/triage only, or keep the box? Lean: fold, flag ON, and keep the old box behind the flag for a wave.
