# Settings

What each area of VibeSquad's Settings window does, when to touch it, and the safe default. If a setting isn't listed here, you don't need it yet.

Open it from the **⚙ SETTINGS** button in a Squad's header in VibeSquad. It opens a **Settings** page with a list of tabs down the left (App, Chat, Notifications, New Agent defaults, Keybindings, Team, Remote Control, Runner & Providers, Profiles, About) and a search box. Section names below are the labels you will see on screen; if one is not where you expect, click through the tabs or search for it. Where things live: **YOUR NAME**, **Crunch mode**, and **ALLOW OTHER DEVICES** are on the **Team** tab (the **Remote Control** tab has the full pairing flow, below), **DISPLAY & 4K UI SCALE** is on **App**, and **UPDATE CHANNEL** and **Legacy: Psycho mode** (off = Normal, the default; see [Normal and Psycho](../Concepts/Modes.md)) are on **About**. The screenshot below is the **App** tab, which opens first.

![The Settings window on its App tab: the tab list on the left, then UI density, Theme, Accent color, Open in IDE and Display & 4K UI scale](../assets/screenshots/07a-settings-top.png)

## Your name

The **YOUR NAME** box. This is the name VibeSquad shows on NEEDS badges, in the owner feed and in push notifications. It saves as you type (40 characters max).

- **Change it when:** you want the squad to address you by name instead of the placeholder `you`.
- **Safe default:** a first name or a nickname. Anything works.

## Display

**DISPLAY & 4K UI SCALE** makes the whole interface bigger or smaller, from 80% to 200%. It is per device, so your laptop and your phone can differ. Use the slider, one of the preset buttons, or **Reset (100%)**. The keyboard does the same thing: `Ctrl` + `=` bigger, `Ctrl` + `-` smaller, `Ctrl` + `0` back to normal.

- **Change it when:** text is tiny on a 4K screen, or you want more on screen at once.
- **Safe default:** 100%.

## LAN access

**ALLOW OTHER DEVICES (HOME LAN / MESHNET)** has one checkbox. It reads **Off (loopback only)** when only this PC can reach VibeSquad, and **Enabled** when other devices on your home network (or a meshnet like Tailscale) can too. When it is on, the section lists the addresses it is active on. Your choice is saved in `~/.vibesquad/settings.json`, so restarts keep it. Another device still has to pair with a 6-digit code.

- **Change it when:** you want to open VibeSquad from your phone or a second PC at home.
- **Safe default:** off. Turn it on only on a network you trust.

## Update channel

On the **About** tab, a **Legacy: Psycho mode** toggle switches to the old pixel-art layout (off by default). **UPDATE CHANNEL** shows your version and two buttons:

- **Stable**: new releases ask before VibeSquad restarts.
- **Beta**: rolling pre-releases install on their own, when no agent is in the middle of a turn.

How you update on Stable: a bar across the top of the window says **Update available (v…) — restart?** with **Restart & Update** and **Later**. **Restart & Update** installs it and restarts VibeSquad. **Later** hides the bar for now. You can also open **About** and click **Check for updates** there. It shows **Checking…**, then **✓ Up to date (v…)**, or **⬇ Update to v…** when a newer version is found (click that to install). The first-launch and "Server Unreachable" screens have a **Check for Updates** button too. (Read from the v0.2.6 source, not run on a real update. On the Android app the same bar reads **Update available (v…) — download APK?** with a **Download Update** button, which opens the new APK download instead.)

- **Change it when:** you want the newest fixes early and can live with the odd rough edge. Switch back to Stable if it gets annoying.
- **Safe default:** Stable.

### Unstick VibeSquad and Restart runner

Both are on the **About** tab, on the host PC only (they don't show on a remotely connected device).

- **Unstick VibeSquad**: for when sends stall. The first press closes nothing. It shows what could be closed, in two groups: programs **left over from VibeSquad**, closed together with one button, and **other programs on this computer**, which may belong to your other projects. Those are never ticked for you; tick each one you want closed, then press **Close ticked**. VibeSquad's own server, the runner, MCP servers and live agents are never listed. A program that ended or changed since the list was made is left alone. If the runner is down, it starts again without closing anything. If the runner isn't responding, it asks before restarting it ("Running agents stop; Spin Up resumes them in place.") and offers a **Restart runner** button.
- **Restart runner**: for when runner fixes aren't going live. It restarts the runner so the latest runner code loads. Pressing it asks first: "Restart runner? Nothing is cancelled: it restarts now if no agent is busy, else once they finish." Choose **Restart now** or **Cancel**. If no agent is mid-turn or holding background work, it says "Runner restarted". Otherwise it never cancels anything: it says "Runner restarts once N busy agent(s) finish", and the runner restarts by itself as soon as they are done.

Four kinds of restart behave differently:

- **`vs restart`** (the command): waits for agents to go idle, and for background work an idle agent started (like a test run). If background work is still going when the wait runs out, it puts the restart off and stops nothing. Otherwise it restarts, then resumes the agents the restart lost and checks each one woke, with one retry. One that still won't wake is marked lost: it shows as closed in the UI, and your next message to it can resume it.
- **`vs restart request`** (owner/Overlord only): a non-urgent request is queued for the next fixed UTC restart window (`13:00Z` or `21:00Z`; `VS_RESTART_WINDOWS` overrides). Nothing is asked or held before then, and further requests fold into the queued one. `--urgent` drains immediately.
- **Automatic runner restart** (the server restarting the runner when new runner code is installed): waits until no turns are running and no agent holds background work, then restarts. It does not resume agents for you.
- **Desktop Restart & Update**: installs and restarts straight away. It does neither of the above.

If the server itself restarted, an agent turn that finished while it was down is replayed once, so you still get the ping. The **Restart runner** button in Settings never cancels running turns: it waits until no agent is busy.

- **Change it when:** a send hangs (try **Unstick VibeSquad** first), or after an update the runner still behaves like the old version (**Restart runner**).
- **Safe default:** **Restart runner** is safe mid-turn (it waits for busy agents). **Unstick**'s restart of a runner that is not responding still stops running agents, so use it only when sends are stuck.

## Profiles

![The Profiles tab in Settings: the ROLES editor with role chips and tier badges (Lead, Brainstorm, Implement, Planner, Review, UX Review, Pre-check, Art Director, Art Painter) and the Lead role's tier, shared prompt, tools, and provider failover order below](../assets/screenshots/07e-settings-profiles.png)

The **Profiles** tab configures how agents are dispatched across roles and provider models. It has three sections:

1. **ROLES**: The Role Editor. Agents are dispatched by role (Lead, Brainstorm, Implement, Planner, Review, Pre-check, Art Director, Art Painter) rather than rigid profile names. The Planner role creates precise work orders; internal helper roles like Work Order are hidden. Each role defines its tier (`top`, `mid`, `cheap`), provider preference order, per-provider modes and thinking effort, prompt layers, and tool permissions.
2. **TIER LADDER**: The Tier Ladder Editor. Maps tiers (`top`, `mid`, `cheap`) to specific models and thinking effort per provider family (Claude, Gemini, OpenCode).
3. **LEGACY AGENT PROFILES**: Shows existing profiles from `~/.vibesquad/profiles.json`. Pickers across the app (New Agent, Buddy start) list roles with tier-ladder routing and optional model overrides (`<provider> · ladder model` or `<provider> · <model>`). Spawns requesting an old profile name still work, but saving a role makes legacy profiles read-only.

The legacy profile fields:

- **PROVIDER**: which tool runs the agent, for example Claude Code or Codex.
- **MODEL**: which model that provider uses. See [Cheapest capable model](../Concepts/Cheapest-Capable-Model.md).
- **MODE ID**: how freely the agent may act, for example `auto`, `accept-edits`, `build`, `plan` or `default`. Leave it empty for the provider's own default.
- **THINKING**: how hard the model thinks: `low`, `medium`, `high` or `default`. More thinking is slower and costs more.
- **FEATURE VALUES (JSON)**: extra provider options as JSON. Leave it alone unless a guide tells you what to put there.
- **NOTES (PROJECT-NEUTRAL SYSTEM PROMPT LAYER)**: standing instructions added to every agent that uses this profile. Keep them general, not about one project. If a note looks project-specific, a warning appears under the box.

- **Change it when:** you want to adjust tier-ladder model assignments or customize role prompts and thinking effort.
- **Safe default:** keep the default roles and tier ladder, and change one field at a time.

## Crunch mode

On the **Team** tab, each Squad editor includes a **Crunch mode** checkbox. When enabled, lanes in that Squad act on their leans end-to-end until there is a tryable build, stopping only for deletes, releases, money, and outward actions. Quality gates (review, test suite, UX review) still apply in full.

Crunch mode can also be toggled from the top bar in Normal mode, the Host drawer on paired phones, or via the Command Palette (`Ctrl` + `K`).

- **Change it when:** you want the Squad to run fast without stopping to ask for approval on each routine step.
- **Safe default:** off. Turn on during active build sprints.

**Per-lane Crunch.** A single lane can override the Squad toggle. Open the lane's menu in the Command Palette (`Ctrl` + `K`) and pick **Crunch: …**, then choose one of three values: **Inherit (Squad on)** or **Inherit (Squad off)** (follow the Squad, the default), **On**, or **Off**. When a lane's effective Crunch differs from the Squad setting, its lane header shows a small **Crunch on** or **Crunch off** badge. No badge means the lane simply follows the Squad.

## Token thresholds (squad editor)

On the **Team** tab, each Squad has its own editor: ID, NAME, COLOR, then five token fields. They decide when VibeSquad warns you about a long chat and when it steps in. The defaults come from VibeSquad's source:

| Field | Default | What happens |
| --- | --- | --- |
| **BRAINSTORM WARN TOKENS (AMBER)** | 80000 | Display-only legacy setting (no 80k Buddy warning is sent). |
| **BRAINSTORM AUTO-RESTART TOKENS (RED)** | 250000 | The Buddy compacts in place at 150k where supported and restarts from its summary only at 250k. |
| **LEAD SOFT FLAG TOKENS (AMBER · COMPACT)** | 150000 | VibeSquad compacts the Lead in place where supported; if compaction fails or is unsupported, the Lead keeps working (no 150k wrap-up nudge). |
| **LEAD AUTO-HANDOFF TOKENS (RED · VS AUTO)** | 250000 | VibeSquad starts the coordinator handoff by itself. |
| **LEAD HARD CEILING TOKENS (FORCED)** | 300000 | Forced stop. |

Workers, reviewers, and digest workers are never nudged to wrap up or stopped for context size; they compact via their provider and carry on (size marks are logged as metrics only). Change one field at a time and press **Save**. The reasons are in [Handoff](../Concepts/Handoff.md).

- **Change it when:** your Leads or Buddies get slow and vague before the default warnings appear.
- **Safe default:** the values above, until you have seen a handoff work.

## Config warnings

An amber **⚠ CONFIG WARNING** box appears at the top only when a config file can't be read, usually because of a typo in the JSON. The box says which file and what went wrong. Nothing shows when all is well.

- **Change it when:** it appears. Fix the file it names, or restore a backup, then reopen Settings. It appears on the **Team** tab (read from the source; UNVERIFIED on a real broken config).
- **Safe default:** nothing to set. No box means no problem.

## Runner & Providers

![The Runner & Providers tab: one card per provider with a status pill, its version, an Enabled checkbox, its Offered models list, and the Extra models, Extra modes and Default model fields](../assets/screenshots/07g-settings-runner.png)

The runner is the background program that actually runs your agents. This tab lists the providers it can start (Claude Code, Codex and so on). VibeSquad finds them by probing the command-line tools installed on this PC. Each provider has a status pill, its version when known, and an **Enabled** checkbox. Under each provider, **OFFERED MODELS (N)** lists the models the pickers will show, with a small source note: **from CLI** (read live from the provider's command), **last good list** (the last successful read, used when the CLI can't be asked) or **built-in list** (the fallback). A failed read adds "probe failed" with the reason. **Refresh** asks the CLI again. Three fields let you add to what the pickers offer:

- **EXTRA MODELS (comma-separated)**: model names to add to the list.
- **EXTRA MODES (comma-separated)**: modes to add to the list.
- **DEFAULT MODEL**: the model used when none is chosen.

**Save runner settings** writes these to `~/.vibesquad/settings.json` and keeps every other key there. **Reload** re-reads them. Below that, **RUNNER USAGE** totals agent logs, turns and cost, with a chip per model and per lane. This tab only shows on the host PC. On a device connected remotely it is hidden, and runner settings live on the host.

- **Change it when:** a provider you installed isn't offered, or you want a model that isn't in the list.
- **Safe default:** leave everything as found. Untick **Enabled** only for a provider you never want offered.

**Never route here.** Each provider card also has a **Never route here** checkbox. Ticking it writes the provider to `providers.disabled` in `profiles.json`. A disabled provider is skipped everywhere a provider is chosen (chain walks, role picks, Lead handoff and Buddy restart), as if it were under a permanent cap. Clear the box to restore the usual order. Use it for a CLI you have installed but do not want agents to start.

**Custom ACP providers.** Beyond the built-in pools (Claude, Gemini / Antigravity, Codex, OpenCode Go, OpenCode Qwen and OpenCode Llama), you can add your own ACP provider in `profiles.json` under `providers.custom` as a list of entries with `id`, and optionally `family`, `label` and `models`. Built-in pools stay as they are; custom entries are added alongside them.

### Quota alert banner and 70% soft quota line

When a provider's usage window is nearly used up, a red, dismissible banner appears across the app, for example "Claude 5h: 8% left. Resets in 1h 20m. Spend a reset now?". **Open Usage** jumps to the Usage dashboard; **✕** dismisses that alert.

VibeSquad enforces a **70% per-family soft quota line**. At or above 70% family quota usage (>= 70%), only interruptible work (`docs`, `audit`, `spike`, `pre-check`, and `mechanical` stakes) routes to that family, while non-interruptible work routes to the next family under its soft limit. If all candidate families exceed soft limits, routing falls back to the first family under hard quota limits (95% general, 85% for Claude via Antigravity).

## Remote Control

The **Remote Control** tab lets paired phones, tablets and laptops open VibeSquad over your home network or a meshnet VPN. It has three parts:

- **REMOTE CONTROL & REMOTE ACCESS**: the master switch, **Enabled** or **Off**. If a device reports that remote access is off on the PC, this is the one to turn on.
- **DIRECT HOME LAN / NORDVPN MESHNET**: **Enabled** or **Off (loopback only)**. When on, VibeSquad serves HTTPS on port 4180 to your home network or meshnet and lists the addresses it is active on.
- **LINK / PAIR A DEVICE**: the button **📱 Link / Pair a Device (QR & 6-Digit Code)** opens a window with a QR code and a 6-digit pairing code that expires after 5 minutes. Scan the QR or type the code on the other device, and generate a new one when it expires. The window also shows the server addresses to type into the other device. A phone or browser may first need a one-time certificate step, which the same window explains.

The window scrolls, so on a small screen you can reach everything; the header and **Close** stay put. From top to bottom it shows:

1. **CONNECTION MODE**: pick Home LAN or Meshnet. The 6-digit code works for both.
2. **ANDROID APP (SIDELOAD APK)**: download the app (**⬇ Download VibeSquad.apk (Android)**), then use the app's own scan, not the phone camera.
3. **PHONE — SCAN QR TO PAIR**: the QR code, a countdown, and a **DIRECT PAIRING LINK**. Also holds the certificate step and the **CA SHA-256 FINGERPRINT**.
4. **WINDOWS DESKTOP APP — ZERO-CERT PAIRING (RECOMMENDED)**: for another PC. This is where the 6-digit code is, with **Copy Code** and **↻ New Code**.
5. **ACTIVE SERVER ADDRESSES**: the addresses to type into the other device.
6. **PAIRED DEVICES**: every phone or PC that has paired, with when it was last seen.

**Pairing on the phone.** In the Android app, **Pair with your PC** has a **Scan QR code** button. Scanning fills in the address, the pairing details and the fingerprint; you then press **Pair** after checking the address is your PC. If you type things in by hand instead, you also have to type the **CA fingerprint** (the first 8 pairs of characters at least).

**Checking the fingerprint.** The window shows a short fingerprint under **CA SHA-256 FINGERPRINT** (**Full hex** shows all of it). It identifies your PC's private certificate. When you install the certificate on a phone, compare the fingerprint the phone shows with the one on your PC screen. If the first characters match, it's your PC's certificate. If they don't, stop and don't install it. Never post or screenshot a real fingerprint.

**Revoking a device.** If a phone is lost or you no longer trust it, open **PAIRED DEVICES** and press **Revoke** next to its name. That device is signed out right away, including any live connection it had open, and has to pair again with a new code to come back. **↻ Refresh** reloads the list.

**Phone Cockpit.** On a paired phone, the Cockpit tabs are the **Trinity** (**Overlord**, **RiffBot**, **Bugs**) plus any opened **Buddy** chat (`@<lane>`). **Bugs** connects directly to the Squad's Bugs lane (never opening as a duplicate `@<lane>` Buddy tab), offers **Start Bugs** when idle, or shows `No Bugs lane in this Squad yet.` when no Bugs lane is configured. Opening the Host drawer shows a health line, the per-Squad **Crunch mode** toggle, a **PROVIDER** switch (**✶ Claude** / **◆ Gemini**) for the default provider, the pinned **TEAMS** list (tap to open or start a Buddy), and **⚙ Settings**.

**Browser relay.** A paired browser can also connect through a zero-knowledge WebSocket relay (for example a Tailscale Funnel address), using the same `/pair` link. The relay forwards encrypted traffic and cannot read it. Terminal streams resume cleanly after a dropped connection (the browser re-subscribes from its last output position) and stay open through idle periods, since the server sends a keepalive ping.

**Remote hosts (`vs remote`).** From a terminal on this PC, `vs remote <host> -- <cmd>` runs one command on a remote machine over SSH. `vs remote <host> --gui -- <program>` starts a program on that machine's desktop and waits for approval on the remote side first. VibeSquad ships with no built-in hosts. Add yours in `~/.vibesquad/remote-hosts.json`, mapping a name to its SSH target; set `"diskAlarm": true` on a host to include it in the disk-space alarm.

**Relay pairing link.** Only if an opt-in `wss://` `relay.endpoint` has been hand-edited into `~/.vibesquad/settings.json` (off by default; no hosted relay ships), the window also shows **RELAY PAIRING LINK (AWAY FROM LAN & MESHNET · END-TO-END ENCRYPTED)**. It carries the one-time code in the link's `#fragment`, and the phone pins the PC's relay key on first use. `vs host-key show` prints the key id and fingerprint; `vs host-key rotate` replaces it and revokes every paired device unless you add `--keep-devices`. `vs devices list` and `vs devices revoke` manage devices either way.

**Approving a new device.** A code made on an already paired phone is not enough on its own: that phone is asked to **Approve** the new device within 60 seconds. Browser writes made with a device cookie must also come from the app's own origin. These are server checks.

Pairing is always required, even with the network switch on. Treat the code like a password: don't post it, or a screenshot of it, anywhere.

- **Change it when:** you want to use VibeSquad from your phone or a second PC.
- **Safe default:** off. Turn it on only on a network you trust.
