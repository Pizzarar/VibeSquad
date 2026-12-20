import { InboxStationBody } from "./InboxStation";
import type { StationDescriptor } from "./types";

export const inboxStation: StationDescriptor = {
  id: "inbox",
  n: 13,
  label: "Inbox",
  forLine: "Review parked ideas and proposals waiting across lanes.",
  Body: InboxStationBody,
};
