# VibeSquad: the concept and its features (conference pre-read r2, 12-21)

Purpose: say what VibeSquad is as a product, what it promises the owner (capabilities), and what each thing the owner opens is for (features), so a conference can ask "what would it take for this to succeed?" This file says nothing about what is built or which parts a feature needs: deciding that is the conference's job. `VS_INVENTORY.md` maps what exists to the same lists (K1-K12, F1-F21, same order).

---

## 1. The concept

**VibeSquad is a studio of AI builders that one person can run.** You say what you want. A swarm of AI agents plans it, builds it, checks it and hands you something you can try. You are asked only the questions that really need you. When you walk away, it keeps going. When you come back, one glance tells you what happened, what you can play with, and what is waiting on you.

**The problem.** AI coding agents are now good enough to build real software, but using them is still a full-time job. Someone has to keep each agent's context alive, retell decisions when a chat resets, route work, read diffs to know whether anything is actually done, notice when a quota runs dry, and babysit every step. A solo owner with several products and a few hours a day ends up being the bottleneck: a human message bus between tools that each forget everything. The agents are fast; the owner's attention is what runs out.

**Who it is for.** A solo owner, not an engineering team: someone who thinks in outcomes and feel ("make the shop screen feel snappier", "this boss is too easy") rather than in files and functions; who builds several things at once (a game, a site, a tool); who has limited hours and limited model quota; who is often away from the desk, phone in hand. Later, the same experience should work for other people who install it.

**The promise: the core loop.** Everything in VibeSquad serves one loop:

1. **Say** what you want, in plain words, once. A rough idea, a bug, a feeling about a screen. You never have to retell it, and nothing you said is silently dropped.
2. **Build:** a swarm builds in place. Many agents work in parallel on the real project, each with one job, without stepping on each other. They act on their best judgment and report after, rather than asking permission for harmless steps.
3. **Try** it. The result arrives as something you can run, play, look at or click, on the device where it matters. You judge by using it, and your reaction ("this ain't right" with a box around it) goes straight back to the builders.
4. **Decide:** you are asked only real decisions. Each question says what it changes, what the builders would do, and the options in one line. Most questions never reach you because the system already knows your answer, or because the step is reversible and it just acts.
5. **Away:** it keeps going while you're away. Work continues within the budget and the leash you set, survives restarts and quota limits, and parks cleanly when it is truly blocked. Returning is a summary, not archaeology.
6. **Anywhere:** on any model, from any device. Claude, Gemini, GPT, Grok and others are interchangeable workers; losing or dropping one does not stall anything. The same cockpit runs on the desktop, in a browser and on the phone.

**What it should feel like.** Like having a small, fast, honest studio crew. You give direction and taste; they give you builds. You trust "done" without reading code because someone independent checked it and the proof is attached. You spend your time trying things and making calls, never relaying messages or re-explaining yourself.

**What it is not.** It is not an IDE, and not a chat window with a code tool bolted on. It is not a team-collaboration product for engineers. And it does not lock you into one AI vendor.

## 2. Philosophy

- **Swarm, building in place.** Work happens fast and in parallel on the real thing. Act, keep it reversible, try it live, fix forward. Build full-size, reversible attempts rather than timid pilots; the owner decides by trying.
- **Few hard gates, named.** Only secrets, publishing to the main line, deletes, spending money and the independence of security review are hard stops. Any other wait or refusal that blocks harmless work or leaves capacity idle is a bug to fix, not a rule to obey.
- **The owner's attention is the scarcest resource.** Agents act on their lean and report after. They ask only about scope changes, outward actions, money, deletes or irreversible steps. No status narration: tell the owner only what is needed from them or what to check.
- **Outcome, not mechanism.** The owner says what should be true; agents choose how. A plan is "what, why, done when, not now", and "done" covers the whole thing.
- **The project remembers, not the agent.** Decisions, constraints, work and receipts belong to the project. Replacing an agent costs the owner zero retelling. Talking never authorizes work by itself; only an explicit owner action does.
- **Proof, not prose.** A claim counts only with raw evidence. Anything unchecked is labeled unverified. The reviewer's own verdict on the exact version decides, never a summary.
- **Independent review.** The builder and the checker come from different model families; the checker lists problems and never fixes them. The riskiest work gets the strongest independent checker.
- **Cheapest capable model, any vendor.** Jobs are defined by role, not by model name. Rules that matter are enforced where every model must pass, not written as prompts only one model obeys.
- **Measure, then judge, then fix.** Doubts about a way of working become experiments; verdicts change defaults and configuration, not the pile of instructions.
- **Reversible by default.** Switches, holds and undo everywhere; isolated workspaces for every change; nothing published without the gate.
- **Judge by seeing.** Look is judged by pictures, motion by recordings, feel by playable builds. Compact by default, side by side, at the owner's real screen size, dark and light.
- **Respect the machine and the owner's privacy.** Keys never reach agents, owner controls stay local, conversations are not left lying on disk.

## 3. Shape of the product

**Surfaces the owner touches**
- **Desk:** home screen across every project: what to Decide, what to Try, what is moving. Click into any project for its work, its builds and its conversation.
- **One Chat:** one conversation per project, with the project itself. Whoever is behind it can change; the thread and what it knows do not.
- **Decide / Inbox:** the owner's queue. Ideas and bugs dropped in with one tap; decision cards answered with one tap (with undo); proposals and promises waiting for a go.
- **Conference Room:** for hard questions, several models from different families take turns on the owner's pitch and each other's replies; the owner leaves with a decision, not a transcript.
- **Phone:** the same cockpit in the owner's pocket, with push for the moments that need them.
- **Stations:** purpose-built workspaces beside the code: a darkroom for images and media, a live map of the app, a layout board, a story desk, a playtest overlay inside the game, a usage meter, a release desk.

**The cast (as concepts)**
- **The owner:** sets direction and taste, answers real decisions, judges what is tried.
- **The coordinator:** one per project. Keeps the project's memory, turns what the owner says into work, splits it across builders, unblocks, and speaks for the project in One Chat.
- **Thinking partners:** agents that riff and plan with the owner without executing anything until the owner says go.
- **Builders:** short-lived specialists, one task each: implement, plan, paint, scout.
- **Checkers:** independent reviewers (code, UX, security) whose verdict, with proof, decides whether work lands.
- **Specialist desks:** standing crews for jobs that must be done one way: bug fixing, releasing and signing, measuring and improving the studio itself.

---

## 4. Capabilities: what VibeSquad promises

Product promises in owner terms. Several features deliver each one; the engine room (section 6) underpins all of them. Loop steps: Say, Build, Try, Decide, Away, Anywhere.

### K1 · Tell it once, it remembers
**Intent:** The owner never retells context or re-confirms something already decided, however many agents come and go; standing preferences are learned once and applied everywhere.
**Success looks like:** the thread continues seamlessly when the agent behind it changes; "where are we on X?" is answered from what was decided and done; a question class stops being asked once answered; the owner can see and edit what the project remembers.
**Loop step:** Say.

### K2 · Nothing I say gets lost
**Intent:** Every idea, bug, request or reaction becomes tracked work with a visible state, routed to the right builders without the owner sorting it.
**Success looks like:** one tap to drop a thought from anywhere; each item later reads done, in progress, held, folded into another, or declined with a reason; multi-part dumps get split into parallel work.
**Loop step:** Say.

### K3 · Talk freely, build only on my go
**Intent:** The owner can riff and argue indefinitely without anything executing; turning talk into work is one explicit, undoable go against a clear promise of what will be built.
**Success looks like:** talking never spawns work or spends budget; the go sits beside actionable ideas; the promise states what, done-when and budget; assumptions and dissent are visible first.
**Loop step:** Say, Decide.

### K4 · A swarm builds in parallel
**Intent:** Many builders work on many features of many projects at once, on the real project, without trampling each other or the owner.
**Success looks like:** several features move in the same hour; nobody breaks work in progress; the owner never untangles a mess.
**Loop step:** Build.

### K5 · Trust "done" without reading code
**Intent:** "Done" means an independent checker from a different model family examined that exact version, with raw proof attached.
**Success looks like:** every landed change has an independent verdict; claims carry real output or say "unverified"; root causes get fixed, not papered over; screens are checked from real screenshots before the owner sees them; the main line stays working.
**Loop step:** Build.

### K6 · Try it, not read about it
**Intent:** From the first hour, finished work arrives as something to run, play or click on the device that matters.
**Success looks like:** every finished piece shows up as a try; the owner knows which version they are on and how far behind it is; upgrading over the last try just works.
**Loop step:** Try.

### K7 · Point at what's wrong
**Intent:** Feedback is given the way problems are noticed: a box on a picture, a pin on a screen, a report from inside the running game; builders get exactly what was meant.
**Success looks like:** marking "this ain't right" takes seconds; feedback arrives with the crop, build and state attached; the fix comes back as a new take to compare.
**Loop step:** Try.

### K8 · Only real decisions reach me
**Intent:** The owner is interrupted only when only they can resolve something, and every question arrives as a decision: what it changes, the lean, the options, one tap.
**Success looks like:** most "yes, do your lean" confirmations vanish; answering takes seconds with undo; related questions are batched; a stale card never applies to a changed question; hard calls can go to a room of models first.
**Loop step:** Decide.

### K9 · Builds while I'm away
**Intent:** The owner can leave for hours or a day; work continues within the leash and budget they set and parks cleanly when truly blocked.
**Success looks like:** one switch sets the leash (go end to end, hold, freeze scope, stop polish); blocked work raises one card and frees the builder; long unattended stretches pass with zero owner touches.
**Loop step:** Away.

### K10 · One glance when I'm back
**Intent:** Opening VibeSquad answers, across every project: what changed, what can I try, what needs me.
**Success looks like:** Decide / Try / Moving counts match reality; each project shows progress against what was asked; returning after a day takes a minute, not an hour.
**Loop step:** Away.

### K11 · Any model, no lock-in, quota spent well
**Intent:** Any capable provider can fill any job; the strongest model is used only where stakes are high; quota is never a surprise.
**Success looks like:** losing a provider never stalls a project; a new model is tried by configuration and placed where it measurably wins; a warning lands before a quota runs dry and work shifts instead of stalling; the owner sees where spend goes.
**Loop step:** Anywhere.

### K12 · Run it from anywhere
**Intent:** The same studio is steerable from the desktop, a browser or the phone, including when it runs on a machine the owner never sits at.
**Success looks like:** everything that needs the owner works on the phone; push arrives only for moments that need them; nothing is desk-only.
**Loop step:** Anywhere.

---

## 5. Features: the things the owner opens

Each feature is a place the owner goes to get something done. What parts each one needs is left to the conference.

### F1 · Desk (Home)
**What it's for:** seeing every project at once and getting to the one thing that needs attention.
**A great version lets me:** scan, jump into a project, pick up where I left off, switch light/dark and size to my screen.
**Success looks like:** the right next action is visible without scrolling; counts are trustworthy; compact at 4K and readable on a phone.
**Delivers capabilities:** One glance when I'm back; Only real decisions reach me.

### F2 · One Chat
**What it's for:** talking to a project as one continuous conversation, whoever is behind it.
**A great version lets me:** ask, riff, give direction, attach files and pictures, say go, see what my words turned into.
**Success looks like:** no retelling after an agent change; only the owner and the project's voice in the thread; answers cite what was decided.
**Delivers capabilities:** Tell it once, it remembers; Talk freely, build only on my go; Nothing I say gets lost.

### F3 · Inbox
**What it's for:** dropping ideas and bugs the moment they occur, and seeing what became of them.
**A great version lets me:** capture in one tap, send an idea on, park it, merge duplicates, follow it to done.
**Success looks like:** nothing lost; every card shows its state and where it went; parked ideas stay quiet.
**Delivers capabilities:** Nothing I say gets lost.

### F4 · Decide
**What it's for:** answering the questions only the owner can answer, and approving promises to build.
**A great version lets me:** read the lean, pick an option, batch yes/no, undo, ask "what if I wait?" before answering.
**Success looks like:** a typical card takes seconds; the queue empties in one sitting; nothing applies to a question that has since changed.
**Delivers capabilities:** Only real decisions reach me; Talk freely, build only on my go.

### F5 · Conference Room
**What it's for:** putting a hard question to several different models at once and leaving with a decision.
**A great version lets me:** pitch with context attached, pick the seats, watch the rounds, push back, take the result to Decide.
**Success looks like:** launches from any card with context intact; the seats really disagree when they should; a missing seat is shown; the outcome is a decision, not a transcript.
**Delivers capabilities:** Only real decisions reach me.

### F6 · Try
**What it's for:** running the latest build of a project and reacting to it.
**A great version lets me:** launch in one tap, see which version I'm on, compare with the last one, say what's wrong while it runs.
**Success looks like:** every finished piece of work is tryable within minutes; reactions land with the builders tied to that build.
**Delivers capabilities:** Try it, not read about it; Point at what's wrong.

### F7 · Timeline
**What it's for:** seeing a project's progress against what the owner asked for.
**A great version lets me:** see what is building, blocked or waiting, follow a promise to done, spot what stalled.
**Success looks like:** the owner can tell in seconds whether today's ask is on track; blockers name what would unblock them.
**Delivers capabilities:** One glance when I'm back; Builds while I'm away.

### F8 · Squad
**What it's for:** seeing who is working on what, without managing them.
**A great version lets me:** see the crew per project, see what each is doing, pause or stop anything, hand over a direction.
**Success looks like:** no mystery agents; stopping work is instant and needs no model; the owner rarely needs to open it.
**Delivers capabilities:** A swarm builds in parallel; Builds while I'm away.

### F9 · Darkroom
**What it's for:** making and managing art and media for a project.
**A great version lets me:** browse, compare takes, mark up, hand an image to an agent with notes, keep the one I like, clean out the rest.
**Success looks like:** the owner goes from "this ain't right" to a new take without leaving; kept art stays kept; finding an asset is quick.
**Delivers capabilities:** Point at what's wrong; Try it, not read about it.

### F10 · Gallery
**What it's for:** keeping a project's look deliberate: its cast, palettes and art rules.
**A great version lets me:** see the canon, approve or retire a look, compare new art against the rules.
**Success looks like:** new art matches the canon without the owner policing it; the studio has character, not random AI output.
**Delivers capabilities:** Tell it once, it remembers.

### F11 · Blueprint
**What it's for:** seeing an app's screens and flows as a live map.
**A great version lets me:** explore the map, spot dead screens and unwired buttons, point at a change, send it to a builder.
**Success looks like:** the map matches the real app; its warnings are right; pointing starts the right scoped work.
**Delivers capabilities:** Point at what's wrong; Try it, not read about it.

### F12 · Wireframe
**What it's for:** drawing a layout once so builders build to it.
**A great version lets me:** sketch or trace, riff on variants, mark a layout as the target, see where the build drifted.
**Success looks like:** builds match the drawn layout; drift is flagged before the owner notices it.
**Delivers capabilities:** Tell it once, it remembers; Point at what's wrong.

### F13 · Storybook
**What it's for:** reviewing and authoring a game's story: scenes, cast, dialogue and play order.
**A great version lets me:** read, edit, simulate a path, see what agents changed, catch story bugs before play.
**Success looks like:** narrative breaks are found here, not in a playthrough; edits show up in seconds.
**Delivers capabilities:** Point at what's wrong; Try it, not read about it.

### F14 · Playtest
**What it's for:** playing the running game and reporting from inside it.
**A great version lets me:** play, capture a bug in one key, ask a question about what I see, let agents drive the game to reproduce.
**Success looks like:** reports arrive with screenshot, state and build attached; reproduced bugs come back fixed.
**Delivers capabilities:** Point at what's wrong; Try it, not read about it.

### F15 · Dial Room
**What it's for:** tuning a game's numbers (balance, pacing, difficulty) against targets.
**A great version lets me:** turn a knob, see the effect, set a target band, catch drift after a change.
**Success looks like:** balance problems surface as numbers before they surface as feel.
**Delivers capabilities:** Try it, not read about it; Point at what's wrong.

### F16 · Soundboard
**What it's for:** judging and directing a project's sound.
**A great version lets me:** audition, note a time range, check loops and loudness, send a fix request.
**Success looks like:** sound feedback is as precise as image feedback.
**Delivers capabilities:** Point at what's wrong.

### F17 · Phone
**What it's for:** running the studio from the pocket, and playing the app on a real or emulated phone.
**A great version lets me:** pair in a scan, chat, decide, stop, file a bug, play the mobile build.
**Success looks like:** a day away needs no desk visit; push is rare and always worth it; a lost phone is revocable.
**Delivers capabilities:** Run it from anywhere; Builds while I'm away.

### F18 · Usage
**What it's for:** knowing how much model quota and money is left and where it went.
**A great version lets me:** see limit windows first, see spend by project and job, get warned in time, set a cap.
**Success looks like:** no surprise empty quota; resets are used, not wasted; the numbers match the providers'.
**Delivers capabilities:** Any model, no lock-in, quota spent well.

### F19 · Release
**What it's for:** shipping a version people can install.
**A great version lets me:** say "release beta", hold or freeze a release, read the report, roll forward.
**Success looks like:** one request, one report; only checked builds are signed; nothing private ships.
**Delivers capabilities:** Trust "done" without reading code; Builds while I'm away.

### F20 · Code
**What it's for:** looking under the hood when the owner wants to: the project's files, changes and agent work.
**A great version lets me:** browse files, see what changed and why, read an agent's work as it happens, jump from a card to the change.
**Success looks like:** the owner can always look, but never has to.
**Delivers capabilities:** Trust "done" without reading code.

### F21 · Setup and Guide
**What it's for:** installing VibeSquad and learning it.
**A great version lets me:** install from one file, sign in to my providers, pair my phone, learn the ideas in plain words, start a first project.
**Success looks like:** a newcomer is building within minutes; updates arrive safely; no screenshot shows real personal data.
**Delivers capabilities:** Run it from anywhere; Any model, no lock-in, quota spent well.

---

## 6. Engine room: what it must guarantee

Behind every feature, the studio must guarantee:
- **The project remembers.** Decisions, commitments and receipts live with the project, so any agent can be replaced mid-stream with no retelling and no lost item.
- **Isolation.** Every change is built in its own workspace; no agent touches the owner's or another agent's work in progress; nothing lands until checked.
- **Independent checking.** A checker from another model family gives its own verdict on the exact version; the riskiest work gets the strongest checker; proof is attached, never summarized.
- **Few hard gates, enforced for every model.** Secrets, publishing to the main line, deletes, money and security-review independence always stop for the owner; the rules hold for every provider, not just the ones that follow prompts well. Everything else proceeds.
- **Right model per job.** Jobs are routed by role and stakes, cheapest capable first, with automatic shift to another provider before a quota or outage stalls work.
- **Budget and leash respected.** Spend caps, deadlines and hold/freeze switches are obeyed without a model call; the owner's own messages go ahead of background work.
- **Survives restarts.** Updates and crashes drain and resume work instead of killing it.
- **Talk is inert.** Conversation never authorizes work; only an explicit, revision-bound owner go does, and it can be undone.
- **Keys and privacy stay safe.** Signing keys never reach agents; owner controls stay local; private content does not leak into shipped material or onto disk.
- **It improves itself.** Ways of working are measured; experiments end in changed defaults, not more instructions.
