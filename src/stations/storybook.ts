import { createElement } from "react";
import { StorybookView } from "../StorybookView";
import { useStationProject } from "./project";
import type { StationDescriptor } from "./types";

export const storybookStation: StationDescriptor = {
  id: "storybook", n: 1, label: "Storybook",
  forLine: "Review story, scenes, cast and play order against agents’ changes.",
  Body({ project }) {
    const view = useStationProject(project);
    return createElement(StorybookView, { projectId: project, name: view?.team.name ?? project, onClose: () => {} });
  },
};
