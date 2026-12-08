export default {
  id: "antigravity",
  name: "Antigravity",
  label: "agy.conversation",
  modelLabel: "agy.model",
  programs: ["agy"],
  validID: id => typeof id === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id),
  argv: id => ["bash", "-ic", 'agy --conversation="$1"', "agy", id],
  // A window started before the hook plugin still names its conversation in argv.
  resumeID(argv) {
    const ids = [];
    for (let i = 1; i < argv.length && argv[i] !== "--"; i++) {
      const [flag, value] = argv[i].split(/=(.*)/s);
      if (!["--conversation", "--resume", "-r"].includes(flag)) continue;
      ids.push(value ?? argv[++i]);
    }
    return ids.length === 1 ? ids[0] : null;
  },
  bridge: "mods/trin-agents/providers/antigravity/bridge.py",
  logo: "mods/trin-agents/providers/antigravity/logo.svg",
  view: true,
};
