import { closeStorybook, openStorybook } from "./StorybookView";
import { closeDarkroom, openDarkroom } from "./darkroomNavigation";

export type ProjectTab = "code" | "darkroom" | "storybook";

export function ProjectTabs({ projectId, name, active, storybookPresent }: {
  projectId: string;
  name?: string;
  active: ProjectTab;
  storybookPresent?: boolean;
}) {
  const tabs = [
    { id: "code", label: "Code", open: () => active === "storybook" ? closeStorybook() : closeDarkroom() },
    { id: "darkroom", label: "Darkroom", open: () => openDarkroom(projectId, name) },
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
