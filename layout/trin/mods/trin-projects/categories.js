const validCategoryID = id => typeof id === "string"
  && id.length >= 1 && id.length <= 64 && !/[^a-z0-9._-]/.test(id);
const customID = id => validCategoryID(id) && !["work", "background"].includes(id);

export const STORAGE_MACHINE_KEY = "trin.categories.machine";
export const CATEGORIES_KEY = "trin.categories.v1";
export const categoryMachine = (machines, preference) => preference === null || typeof preference === "string"
  ? preference : machines.find(m => m.name != null)?.name ?? null;
export const machineReady = (machines, machine) => machines.some(m => m.name === machine && m.layout === "ready");

export function categoryDocument(value) {
  if (value == null) return { version: 1, categories: [] };
  const ids = new Set();
  if (value.version !== 1 || !Array.isArray(value.categories) || value.categories.some(category => {
    if (!category || !customID(category.id) || ids.has(category.id) || typeof category.notify !== "boolean"
      || typeof category.name !== "string" || !category.name.trim()
      || (category.emoji !== undefined && typeof category.emoji !== "string")) return true;
    ids.add(category.id);
    return false;
  })) throw Error("Не удалось прочитать список категорий.");
  return value;
}

export function changeCategory(value, id, fields, creating = false) {
  const doc = categoryDocument(value);
  const exists = doc.categories.some(category => category.id === id);
  if (!customID(id)) throw Error("Встроенную категорию нельзя изменить.");
  if (!fields) return exists ? { ...doc, categories: doc.categories.filter(category => category.id !== id) } : value;
  if (creating === exists) throw Error(creating ? "Эта категория уже существует." : "Категория уже удалена.");
  const { name, emoji, notify } = fields;
  const category = { id, name, ...(emoji ? { emoji } : {}), notify };
  return categoryDocument({ ...doc, categories: creating
    ? [...doc.categories, category] : doc.categories.map(old => old.id === id ? category : old) });
}
