import { createElement } from "react";
import { DarkroomStationView } from "../DarkroomView";
import { useStationProject } from "./project";
import type { StationDescriptor } from "./types";

export const darkroomStation: StationDescriptor = {
  id: "darkroom", n: 3, label: "Darkroom",
  forLine: "Look at images, sprites and mockups up close and mark them up.",
  Body({ project }) {
    const view = useStationProject(project);
    return createElement(DarkroomStationView, { projectId: project, view });
  },
};
