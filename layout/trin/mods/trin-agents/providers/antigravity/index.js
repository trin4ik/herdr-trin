const EFFORT = /[\s-]+(low|medium|high|xhigh|max)$/i;
const FAMILIES = { opus: "Opus", sonnet: "Sonnet", haiku: "Haiku", gpt: "GPT" };
const title = word => word[0].toUpperCase() + word.slice(1).toLowerCase();

function model(label) {
  if (typeof label !== "string" || !label.trim()) return null;
  const raw = label.trim();
  // Status line names look like "Gemini 4 Neon (High)"; hooks send "gemini-4-neon-high".
  const plain = raw.replace(/[()]/g, " ").replace(/\s+/g, " ").trim();
  const effort = plain.match(EFFORT);
  const base = effort ? plain.slice(0, effort.index) : plain;
  const gemini = base.match(/^(?:gemini[\s-]+)?\d+(?:\.\d+)?[\s-]+([a-z]+)$/i);
  if (gemini) return { name: title(gemini[1]), variant: effort?.[1].toLowerCase(), description: raw };
  const match = base.match(/^(?:claude[\s-]+)?(opus|sonnet|haiku)(?:[\s-]|$)/i)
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
  // agy's conversation index lags behind the TUI; Herdr-core reads the terminal directly.
  terminalStatus: true,
  view: true,
};
