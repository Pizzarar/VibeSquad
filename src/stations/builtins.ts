import { registerStation } from "./index";
import { blueprintStation } from "./blueprint";
import { conferenceStation } from "./conference";
import { darkroomStation } from "./darkroom";
import { galleryStation } from "./gallery";
import { inboxStation } from "./inbox";
import { squadStation } from "./squad";
import { storybookStation } from "./storybook";
import { usageStation } from "./usage";
import { wireframeStation } from "./wireframe";

[storybookStation, blueprintStation, darkroomStation, galleryStation, conferenceStation, usageStation, inboxStation, squadStation, wireframeStation]
  .forEach(registerStation);
