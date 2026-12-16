import { closeBlueprint, openBlueprint } from "./blueprintNavigation";
import { closeStorybook, openStorybook } from "./StorybookView";
import { closeDarkroom, openDarkroom } from "./darkroomNavigation";

export type ProjectTab = "code" | "darkroom" | "blueprint" | "storybook";

export function ProjectTabs({ projectId, name, active, storybookPresent }: {
  projectId: string;
  name?: string;
  active: ProjectTab;
  storybookPresent?: boolean;
}) {
  const tabs = [
    { id: "code", label: "Code", open: () => {
      if (active === "storybook") closeStorybook();
      if (active === "darkroom") closeDarkroom();
      if (active === "blueprint") closeBlueprint();
    } },
    { id: "darkroom", label: "Darkroom", open: () => openDarkroom(projectId, name) },
    { id: "blueprint", label: "Blueprint", open: () => openBlueprint(projectId, name) },
    ...(storybookPresent || active === "storybook"
      ? [{ id: "storybook", label: "Storybook", open: () => openStorybook(projectId, name) }]
      : []),
  ];
  return (
    <div className="project-tabs" role="group" aria-label="Workspace">
      {tabs.map(({ id, label, open }) => (
        <button key={id} type="button" className={`boring-switch-pill ${active === id ? "on" : ""}`}
          aria-pressed={active === id} data-testid={`project-tab-${id}`} onClick={() => { if (active !== id) open(); }}>
          {label}
        </button>
      ))}
    </div>
  );
}
