import { registerStation } from "./index";
import { blueprintStation } from "./blueprint";
import { conferenceStation } from "./conference";
import { darkroomStation } from "./darkroom";
import { inboxStation } from "./inbox";
import { squadStation } from "./squad";
import { storybookStation } from "./storybook";
import { usageStation } from "./usage";

[storybookStation, blueprintStation, darkroomStation, conferenceStation, usageStation, inboxStation, squadStation]
  .forEach(registerStation);
