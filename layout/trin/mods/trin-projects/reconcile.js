import { directoryName, nativeID, nextColor, validFolder } from "./data.js";

const markerPrefix = "trin.project:";
export const creationTab = id => `${markerPrefix}${id}`;
export const isCreationTab = name => name.startsWith(markerPrefix);
export const hasCreationTab = (space, id) => space.tabs?.some(tab => tab.name === creationTab(id));

// Durable IDs distinguish a layout that's still catching up from a closed
// Space. A command always uses Herdr's latest addressed IDs and indices.
export function nativeSpaces(persisted, live, machine, home) {
  const mine = live.filter(s => s.machine === machine);
  if (persisted.length !== mine.length || persisted.some((s, i) =>
    s.id !== nativeID(mine[i].id) || s.name !== (mine[i].named === false ? "" : mine[i].name))) return null;
  return persisted.map((s, i) => ({
    id: s.id, address: mine[i].id, index: mine[i].index,
    name: s.name || mine[i].name || directoryName(s.folder || home),
    folder: s.folder || home, named: Boolean(s.name),
    tabs: (s.tabs ?? []).map(tab => ({
      name: tab.name, address: mine[i].tabs.find(t => nativeID(t.id) === tab.id)?.id,
    })),
  }));
}

// One decision; command results and concurrent writes invalidate any later plan.
export function plan(projects, spaces, core, blocked = new Set()) {
  for (const s of spaces) {
    if (!validFolder(s.folder) || projects.some(p => p.space === s.id)) continue;
    // Exact marker set by our own space.new; needed only if the process
    // stopped before it could publish Herdr's acknowledged Space ID.
    const interrupted = projects.find(p => hasCreationTab(s, p.id) && !spaces.some(other => other.id === p.space));
    if (interrupted) return { kind: "bind", project: interrupted.id, space: s.id };
    return { kind: "import", project: {
      id: `space:${core}:${s.id}`, space: s.id, name: s.name, folder: s.folder, color: nextColor(projects),
    } };
  }
  for (const p of projects) {
    const s = spaces.find(s => s.id === p.space);
    if (s && validFolder(s.folder) && s.folder !== p.folder) return { kind: "folder", project: p.id, folder: s.folder };
    if (blocked.has(p.id)) continue;
    if (!s) return { kind: "create", project: p.id, name: p.name, folder: p.folder };
    const marker = s.tabs?.find(tab => tab.name === creationTab(p.id) && tab.address);
    if (marker) return { kind: "clear-tab", id: marker.address, marker: marker.name };
    if (!s.named || s.name !== p.name) return { kind: "rename", project: p.id, id: s.address, name: p.name };
  }
  const ordered = projects.map(p => spaces.find(s => s.id === p.space)).filter(Boolean);
  for (const [i, s] of ordered.entries()) {
    if (s.id !== spaces[i].id) return { kind: "move", id: s.address, index: spaces[i].index, position: i };
  }
  return null;
}
