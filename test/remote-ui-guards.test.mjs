// R2-4 remote UI & module-load guards: source-level asserts that isRemote() gates stay in place.
// Restored from 6e3a1e8:test/remote-hardening.test.mjs (deleted in 94107ee); asserts on deleted modules dropped.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
describe("R2-4 remote UI & module-load guards", () => {
  test("teams.ts, profiles.ts, notifications.tsx, userName.ts guard module-load and desktop fetches", () => {

    const teams = read("src/teams.ts");
    assert.match(teams, /typeof document !== "undefined" && !isRemote\(\)\) \{\s*void refreshTeams\(\);/);
    assert.match(teams, /if \(teamsRevision === "unknown"\) \{\s*await refreshTeams\(\);/);

    const profiles = read("src/profiles.ts");
    assert.match(profiles, /typeof window !== "undefined" && !isRemote\(\)\) \{\s*void fetchProfiles\(\);/);

    const notifications = read("src/notifications.tsx");
    assert.match(notifications, /function syncPushEvents\(\): void \{\s*if \(isRemote\(\)\) return;/);
    assert.match(notifications, /data-testid="push-remote-disabled"/);

    const userName = read("src/userName.ts");
    assert.match(userName, /export async function loadDesktopStatus\(\)[\s\S]*?if \(isRemote\(\)\) return desktopStatus;/);
    assert.match(userName, /export async function loadUpdaterStatus\(\)[\s\S]*?if \(isRemote\(\)\) return updaterStatus;/);
  });

  test("remote settings expose routing modes and unpair while local CLI settings stay host-only", () => {
    const app = read("src/App.tsx");
    assert.match(app, /useEffect\(\(\) => \{\s*if \(DEMO \|\| isRemote\(\) \|\| !ownerConfirmed \|\| deviceRole !== "owner" \|\| !emptyWorkspace \|\| localStorage\.getItem\(FIRST_RUN_DONE_KEY\)\) return;\s*let current = true;\s*void hasAnyArchived\(\)[\s\S]*?return fetchFirstRunStatus\(\)/);
    assert.match(app, /exposedIps\.length > 0 && !isRemote\(\)/);
    assert.match(app, /updaterStatus\.updateAvailable && \(!isRemote\(\) \|\| isAndroidUserAgent\(\)\)/);
    assert.match(app, /data-testid="sidebar-unpair-btn"/);

    const settings = read("src/SettingsHome.tsx");
    assert.doesNotMatch(settings, /!isRemote\(\) \|\| n\.id !== "runner"/);
    const modal = read("src/TeamSettingsModal.tsx");
    assert.match(modal, /const isHostMode = !isRemote\(\) && desktopStatus\.loaded && desktopStatus\.serverMode !== "remote";/);
    assert.match(modal, /\{show\("runner"\) && <ModelModesSection/);
    assert.match(modal, /\{show\("runner"\) && isHostMode && \(\s*<section[^>]*data-testid="runner-settings-section"/);
    assert.match(settings, /data-testid="settings-unpair-btn"/);
  });

  test("IdeaInbox.tsx and NewSquadModal.tsx align payloads with R2-5 remote body policies", () => {
    const inbox = read("src/IdeaInbox.tsx");
    assert.match(inbox, /const \{ source, \.\.\.rest \} = opts;/);
    assert.match(inbox, /laneId: opts\.laneId \|\| opts\.defaultLaneId/);
    assert.match(inbox, /action: "bounce", cardId, teamId: team\.id, laneId: newLane/);
    assert.match(inbox, /action: "merge",\s*targetId,\s*sourceIds,\s*teamId: team\.id,\s*laneId:/);
    assert.match(inbox, /action: "archive",\s*cardId,\s*teamId: team\.id,\s*laneId:/);
    assert.match(inbox, /\/__vibesquad\/inbox\/send/);
    assert.doesNotMatch(inbox, /open-topic|handoff-topic|park-topic/);

    const newSquad = read("src/NewSquadModal.tsx");
    assert.match(newSquad, /data-testid="new-squad-remote-note"/);
    // idea-343: the From GitHub tab is shown in remote mode (the host clones into its own projects folder and returns the
    // path), so the tab strip is not behind isRemote() and only the remote Local folder tab strips the typed paths.
    assert.match(newSquad, /const github = source === "github"/);
    assert.match(newSquad, /\{source === "path" && remote \? \(\s*<p className="muted small" data-testid="new-squad-remote-note"/);
    assert.match(newSquad, /if \(remote && !github\) \{\s*const \{ paths: _paths/);
    assert.doesNotMatch(newSquad, /\{remote \? \(\s*<p className="muted small" data-testid="new-squad-remote-note"/);
    assert.match(newSquad, /lastProfile: !remote && startBuddy \? selectedProfile : undefined/);
    assert.match(newSquad, /const \{ paths: _paths, path: _path, \.\.\.restTeam \} = builtTeam/);
    assert.match(newSquad, /paths: _lp, path: _lpath, lastProfile: _lastProfile, \.\.\.restLane/);
    // idea-1592: remote sessions may also start a Buddy via brainstorm-restart (profileName); stripped fields stay out of saved newTeam, while in-memory pin.lane gets selectedProfile.
    assert.match(newSquad, /const lane: PinLane = \{ \.\.\.\(newTeam\.lanes\[0\] as PinLane\), lastProfile: selectedProfile \}/);
    assert.match(newSquad, /onCreated\(newTeam\.id, pin\)/);
    assert.doesNotMatch(newSquad, /\{!remote && \(\s*<>\s*<label[^>]*>\s*<input\s+type="checkbox"\s+data-testid="new-squad-start-buddy"/);
    assert.match(newSquad, /data-testid="new-squad-start-buddy"/);
  });
});
