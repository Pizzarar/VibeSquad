import { createElement } from "react";
import { SquadStationBody } from "./SquadStation";
import type { StationDescriptor } from "./types";

export const squadStation: StationDescriptor = {
  id: "squad",
  n: 14,
  label: "Squad",
  forLine: "See who is working on what across the squad.",
  Body({ project }) {
    return createElement(SquadStationBody, { project });
  },
};
