const EFFORT = /[\s-]+(low|medium|high|xhigh|max)$/i;
const FAMILIES = { neon: "Neon", hydrogen: "Hydrogen", opus: "Opus", sonnet: "Sonnet", haiku: "Haiku", gpt: "GPT" };

function model(label) {
  if (typeof label !== "string" || !label.trim()) return null;
  const raw = label.trim();
  const effort = raw.match(EFFORT);
  const base = effort ? raw.slice(0, effort.index) : raw;
  const match = base.match(/^(?:gemini[\s-]+)?\d+(?:\.\d+)?[\s-]+(neon|hydrogen)$/i)
    ?? base.match(/^(?:claude[\s-]+)?(opus|sonnet|haiku)(?:[\s-]|$)/i)
    ?? base.match(/^(gpt)(?:[\s-]|$)/i);
  return {
    name: FAMILIES[match?.[1].toLowerCase()] ?? base.slice(0, 128),
    variant: effort?.[1].toLowerCase(),
    description: raw,
  };
}

export default {
  id: "antigravity",
  name: "Antigravity",
  label: "agy.conversation",
  modelLabel: "agy.model",
  model,
  contextLabel: "agy.context",
  contextLimitLabel: "agy.context_size",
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
  metrics: true,
  view: true,
};
