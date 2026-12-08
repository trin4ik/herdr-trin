export default {
  id: "opencode",
  name: "OpenCode",
  label: "opencode.session",
  programs: ["opencode"],
  appReports: true,
  validID: id => typeof id === "string" && /^ses[A-Za-z0-9_-]+$/.test(id),
  argv: id => ["opencode", "--session", id],
  resumeID(argv) {
    const ids = [];
    for (let i = 1; i < argv.length && argv[i] !== "--"; i++) {
      if (argv[i] === "--session" || argv[i] === "-s") ids.push(argv[++i]);
    }
    return ids.length === 1 ? ids[0] : null;
  },
  bridge: "mods/trin-agents/providers/opencode/bridge.py",
  metrics: true,
};
