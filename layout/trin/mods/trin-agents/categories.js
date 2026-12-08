export const BUILTINS = Object.freeze([
  Object.freeze({ id: "work", name: "Рабочие", notify: true }),
  Object.freeze({ id: "background", name: "Фоновые", notify: false }),
]);

export const categoryLabel = ({ name, emoji }) => emoji ? `${emoji} ${name}` : name;

export const STORAGE_MACHINE_KEY = "trin.categories.machine";
export const CATEGORIES_KEY = "trin.categories.v1";

export function categoryStats(rows) {
  const counts = new Map(), running = new Set();
  let attention = 0;
  for (const row of rows) {
    counts.set(row.category, (counts.get(row.category) ?? 0) + 1);
    if (!row.notify && row.status === "working") running.add(row.category);
    if (row.attention) attention++;
  }
  return { counts, running, badge: attention ? String(attention) : null };
}

export const moveTargets = (row, categories) => categories.filter(category => category.id !== row.category);

export function categoryMove(row, target, categories) {
  return row && moveTargets(row, categories).some(category => category.id === target)
    ? { action: "move", sessionID: row.sessionID, category: target } : null;
}
