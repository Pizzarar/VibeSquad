import { useSyncExternalStore } from "react";
import { derived, subscribeTree } from "../ui";

const readViews = () => derived().views;
export const useStationProjects = () => useSyncExternalStore(subscribeTree, readViews, readViews);
export const useStationProject = (project: string) =>
  useStationProjects().find(({ team }) => team.id.toLowerCase() === project.toLowerCase());
