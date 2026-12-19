import { createElement } from "react";
import { SquadFloor } from "../SquadFloor";
import { useStationProject } from "./project";
import type { StationDescriptor } from "./types";

export const squadStation: StationDescriptor = {
  id: "squad", n: 14, label: "Squad",
  forLine: "See who is working on what across the squad.",
  Body({ project }) {
    const view = useStationProject(project);
    return view ? createElement(SquadFloor, { view }) : null;
  },
};
