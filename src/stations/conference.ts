import { createElement } from "react";
import { SquadRooms } from "../ConferenceRoom";
import type { StationDescriptor } from "./types";

export const conferenceStation: StationDescriptor = {
  id: "conference", n: 6, label: "Conference",
  forLine: "Relay a pitch through multiple seats, then have a finalizer write the Slate.",
  Body: ({ project }) => createElement("div", { className: "conference" }, createElement(SquadRooms, { squad: project })),
};
