import opencode from "./opencode/index.js";
import antigravity from "./antigravity/index.js";

export const providers = [opencode, antigravity];
export const providerFor = id => providers.find(provider => provider.id === id);

export function openingArgv(provider, sessionID, overrides) {
  if (!provider?.validID(sessionID)) return null;
  const template = overrides?.[provider.id];
  if (Array.isArray(template) && template[0] && template[0] !== "{id}"
    && template.every(arg => typeof arg === "string" && !arg.includes("\0")) && template.includes("{id}")) {
    return template.map(arg => arg === "{id}" ? sessionID : arg);
  }
  return provider.argv(sessionID);
}
