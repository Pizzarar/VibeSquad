import { useLaneStages } from "./LaneStageBadges";
import { projectHasAuthorizedWork } from "./laneStage";
import { openBriefEditor } from "./pinActions";
import { ThinkingSpacePill } from "./ThinkingSpacePill";

export function ChatPromiseStatus({ active, teamId, laneId, thinkingSpace }: {
  active: boolean;
  teamId?: string;
  laneId: string;
  thinkingSpace: boolean;
}) {
  const stages = useLaneStages(active && !!teamId);
  const noAuthorizedWork = !!teamId && projectHasAuthorizedWork(stages?.[teamId]) === false;
  if (!thinkingSpace && !noAuthorizedWork) return null;

  const openPromises = teamId && laneId
    ? () => openBriefEditor({ squadId: teamId, laneId, initialView: "authorized" })
    : undefined;
  return (
    <div className="chat-promise-status">
      {thinkingSpace && <ThinkingSpacePill onOpenPromises={openPromises} />}
      {noAuthorizedWork && <span className="muted">No authorized work</span>}
    </div>
  );
}
