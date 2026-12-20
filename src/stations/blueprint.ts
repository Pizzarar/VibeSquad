import { createElement } from "react";
import { BlueprintView } from "../BlueprintView";
import { resolveBlueprintTargets } from "../blueprintDispatch";
import { useStationProject } from "./project";
import type { StationDescriptor } from "./types";

export const blueprintStation: StationDescriptor = {
  id: "blueprint", n: 2, label: "Blueprint",
  forLine: "A live map of screens and how they connect.",
  Body({ project }) {
    const view = useStationProject(project);
    const targets = resolveBlueprintTargets(
      view?.members.map(({ agent, team }) => ({ ...agent, teamId: team.id })) ?? [],
      { projectId: project },
    );
    return createElement(BlueprintView, { projectId: project, name: view?.team.name ?? project, onClose: () => {}, targets });
  },
};
