export default {
  id: "antigravity",
  name: "Antigravity",
  label: "agy.conversation",
  modelLabel: "agy.model",
  programs: ["agy"],
  validID: id => typeof id === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id),
  argv: id => ["bash", "-ic", 'agy --conversation="$1"', "agy", id],
  bridge: "mods/trin-agents/providers/antigravity/bridge.py",
  logo: "mods/trin-agents/providers/antigravity/logo.svg",
  view: true,
};
