import { PhonePane } from "../PhonePane";
import type { StationDescriptor } from "./types";

export const phoneStation: StationDescriptor = {
  id: "phone",
  n: 10,
  label: "Phone play",
  forLine: "Play the app on an emulator or a phone streamed into VibeSquad.",
  Body: PhonePane,
};
