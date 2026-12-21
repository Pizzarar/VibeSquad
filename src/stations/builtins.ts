import { registerStation } from "./index";
import { blueprintStation } from "./blueprint";
import { conferenceStation } from "./conference";
import { darkroomStation } from "./darkroom";
import { dialsStation } from "./dials";
import { galleryStation } from "./gallery";
import { inboxStation } from "./inbox";
import { phoneStation } from "./phone";
import { playtestStation } from "./playtest";
import { releaseStation } from "./release";
import { soundStation } from "./sound";
import { squadStation } from "./squad";
import { storybookStation } from "./storybook";
import { timelineStation } from "./timeline";
import { usageStation } from "./usage";
import { wireframeStation } from "./wireframe";

[
  timelineStation,
  storybookStation,
  blueprintStation,
  darkroomStation,
  galleryStation,
  wireframeStation,
  conferenceStation,
  releaseStation,
  usageStation,
  playtestStation,
  phoneStation,
  dialsStation,
  soundStation,
  inboxStation,
  squadStation,
].forEach(registerStation);
