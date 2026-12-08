export const KEY = "trin.projects.v1";
export const PALETTE = ["ansi6", "ansi3", "ansi4", "ansi5", "ansi2", "ansi1"];
export const MARK = { ansi6: "#22a99a", ansi3: "#e3814f", ansi4: "#5b8def", ansi5: "#8b7cf6", ansi2: "#3fae6a", ansi1: "#d9649a" };
export const emptyDocument = () => ({ version: 1, projects: [] });

export function documentOf(value) {
  if (value === null) return emptyDocument();
  const ids = new Set(), links = new Set();
  if (value?.version !== 1 || !Array.isArray(value.projects)) throw Error("Неизвестный формат документа Projects.");
  for (const p of value.projects) {
    if (!p?.id || typeof p.id !== "string" || ids.has(p.id) || typeof p.name !== "string" || !p.name.trim()
      || !validFolder(p.folder) || typeof p.color !== "string"
      || (p.space !== null && (typeof p.space !== "string" || !p.space || p.space.includes("/") || links.has(p.space)))) {
      throw Error("Повреждена запись в документе Projects.");
    }
    ids.add(p.id);
    if (p.space) links.add(p.space);
  }
  return value;
}

export const nativeID = id => id?.split("/").at(-1) ?? null;
export const uiID = (id, machine) => id && machine !== null ? `${machine}/${id}` : id;
export const liveSpace = (p, sp) => p && sp.find(s => s.id === p.space && s.machine === p.machine);
export const machineReady = (p, ms) => ms.some(m => m.name === p.machine && m.layout === "ready");
export const projectForSpace = (state, id) => id && state.projects.find(p => p.space === id);
export const selectedProject = state => state.projects.find(p => p.id === state.selected);
export const freshID = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

export function nextColor(projects) {
  const count = color => projects.filter(p => p.color === color).length;
  return PALETTE.reduce((best, color) => count(color) < count(best) ? color : best);
}

export function migrate(value, legacy, machine) {
  const document = documentOf(value);
  const projects = [...document.projects];
  for (const p of legacy) {
    if (p.machine !== machine || !validFolder(p.folder) || typeof p.id !== "string"
      || typeof p.name !== "string" || !p.name.trim()
      || projects.some(current => current.id === p.id || (value !== null && current.folder === p.folder))) continue;
    const space = nativeID(p.space ?? p.pending?.createdSpace);
    projects.push({
      id: p.id, name: p.name, folder: p.folder, color: p.color ?? nextColor(projects),
      space: projects.some(current => current.space === space) ? null : space,
    });
  }
  // A written empty registry is distinct from one that has never been migrated.
  return value && projects.length === value.projects.length ? value : { version: 1, projects };
}

export function updateProject(document, id, patch) {
  return { ...document, projects: document.projects.map(p => p.id === id ? { ...p, ...patch } : p) };
}

export function moveProject(document, source, target, after) {
  const p = document.projects.find(p => p.id === source);
  if (!p || source === target || !document.projects.some(p => p.id === target)) return document;
  const projects = document.projects.filter(p => p.id !== source);
  const to = projects.findIndex(p => p.id === target);
  projects.splice(to + Number(after), 0, p);
  return { ...document, projects };
}

export function validFolder(folder) {
  return typeof folder === "string" && !/[\x00\r\n]/.test(folder) && (/^\//.test(folder) || /^[A-Za-z]:[\\/]/.test(folder) || /^\\\\/.test(folder));
}

export function directoryName(folder) {
  const separator = folder.startsWith("/") ? /\// : /[\\/]/;
  const path = folder.startsWith("/") ? folder.replace(/\/+$/, "") : folder.replace(/[\\/]+$/, "");
  return path.split(separator).pop() || (folder.startsWith("/") ? "/" : folder);
}
