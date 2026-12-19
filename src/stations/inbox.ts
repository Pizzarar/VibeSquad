import { createElement } from "react";
import { IdeaInbox } from "../IdeaInbox";
import { openPin } from "../PinGrid";
import { useStationProject } from "./project";
import type { StationDescriptor } from "./types";

export const inboxStation: StationDescriptor = {
  id: "inbox", n: 13, label: "Inbox",
  forLine: "Review parked ideas and proposals waiting across lanes.",
  Body({ project }) {
    const view = useStationProject(project);
    return view ? createElement(IdeaInbox, { team: view.team, view, onOpenLane: openPin }) : null;
  },
};
