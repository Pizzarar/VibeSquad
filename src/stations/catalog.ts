import type { BustRole } from "../boringBusts.ts";

export const stationTabs = [
  { id: "try", n: 0, label: "Try", role: "bugs", forLine: "Run the preview and tell Bugs what looks wrong." },
  { id: "direction", n: 15, label: "Direction queue", role: "overlord", forLine: "Review open decisions and requests for your attention." },
  { id: "timeline", n: 16, label: "Timeline", role: "overlord", forLine: "Track waves, spaces, progress and blockers across the project." },
  { id: "storybook", n: 1, label: "Storybook", role: "lead", forLine: "Review story, scenes, cast and play order against agents’ changes." },
  { id: "blueprint", n: 2, label: "Blueprint", role: "lead", forLine: "A live map of screens and how they connect." },
  { id: "darkroom", n: 3, label: "Darkroom", role: "lead", forLine: "Look at images, sprites and mockups up close and mark them up." },
  { id: "gallery", n: 4, label: "Gallery", role: "riffbot", forLine: "The agent mascot cast, palettes and art rules." },
  { id: "wireframe", n: 5, label: "Wireframe", role: "lead", forLine: "Draw, render and riff on a UI mockup." },
  { id: "conference", n: 6, label: "Conference", role: "overlord", forLine: "Relay a pitch through multiple seats, then have a finalizer write the Slate." },
  { id: "release", n: 7, label: "Release", role: "lead", forLine: "Release info and recent release log lines. The Release Desk requests, verifies and publishes." },
  { id: "usage", n: 8, label: "Usage", role: "worker", forLine: "Check provider limits and see where the spend went." },
  { id: "playtest", n: 9, label: "Playtest", role: "lead", forLine: "Play the running Godot build and show Bugs where it goes wrong." },
  { id: "phone", n: 10, label: "Phone play", role: "lead", forLine: "Play the app on an emulator or a phone streamed into VibeSquad." },
  { id: "dials", n: 11, label: "Dial Room", role: "worker", forLine: "Tune knobs against target bands and catch balance drift." },
  { id: "sound", n: 12, label: "Soundboard", role: "worker", forLine: "Audition sounds, note time ranges and check loops and loudness." },
  { id: "inbox", n: 13, label: "Inbox", role: "riffbot", forLine: "Review parked ideas and proposals waiting across lanes." },
  { id: "squad", n: 14, label: "Squad", role: "buddy", forLine: "See who is working on what across the squad." },
] satisfies { id: string; n: number; label: string; role: BustRole; forLine: string }[];

export type StationTab = (typeof stationTabs)[number];
