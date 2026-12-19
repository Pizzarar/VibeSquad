import { createElement } from "react";
import { DarkroomView } from "../DarkroomView";
import { useStationProject } from "./project";
import type { StationDescriptor } from "./types";

export const darkroomStation: StationDescriptor = {
  id: "darkroom", n: 3, label: "Darkroom",
  forLine: "Look at images, sprites and mockups up close and mark them up.",
  Body({ project }) {
    const view = useStationProject(project);
    return createElement(DarkroomView, { projectId: project, name: view?.team.name ?? project, onClose: () => {} });
  },
};
