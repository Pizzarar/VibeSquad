import type { StationDescriptor } from "./types.ts";

const stations = new Map<string, StationDescriptor>();

export function registerStation(station: StationDescriptor) {
  stations.set(station.id, station);
}

export function getStations(): StationDescriptor[] {
  return [...stations.values()].sort((a, b) => a.n - b.n);
}
