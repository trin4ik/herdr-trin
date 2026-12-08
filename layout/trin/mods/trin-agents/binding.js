// Terminal identity comes only from the TUI label or an explicit resume flag.
export const sessionAddress = (machine, id) => `opencode-session:${encodeURIComponent(machine ?? "")}/${id}`;
export const validSessionID = id => typeof id === "string" && /^ses[A-Za-z0-9_-]+$/.test(id);

export function terminalBinding(terminal) {
  const argv = terminal.foreground?.argv ?? [];
  const program = (terminal.foreground?.name ?? "").split(/[\\/]/).at(-1);
  const executable = (argv[0] ?? "").split(/[\\/]/).at(-1);
  if (terminal.state !== "live" || !(program === "opencode" || executable === "opencode"
    || terminal.report?.app === "opencode" || terminal.status?.app === "opencode")) return null;
  const label = terminal.labels?.["opencode.session"];
  if (label != null) return validSessionID(label) ? { sessionID: label, labeled: true } : null;

  const ids = [];
  for (let i = 1; i < argv.length && argv[i] !== "--"; i++) {
    if (argv[i] === "--session" || argv[i] === "-s") ids.push(argv[++i]);
  }
  return ids.length === 1 && validSessionID(ids[0]) ? { sessionID: ids[0], labeled: false } : null;
}

export function bindTerminals(terminals, panes, spaces, focused) {
  const panesByTerminal = new Map(panes.filter(p => p.terminal).map(p => [p.terminal, p]));
  const tabs = new Map(spaces.flatMap(s => s.tabs.map(t => [t.id, { tab: t, space: s }])));
  const all = [], preferred = new Map();
  for (const terminal of terminals) {
    const binding = terminalBinding(terminal);
    if (!binding) continue;
    const { address } = terminal;
    const p = panesByTerminal.get(address), target = tabs.get(p?.tab);
    const machine = target ? (target.space.machine ?? null)
      : terminal.machine ?? (address.includes("/") ? address.split("/")[0] : null);
    const id = sessionAddress(machine, binding.sessionID);
    const isFocused = focused?.terminal === address || Boolean(p?.focused);
    const item = { ...binding, id, address, machine, focused: isFocused, pane: p?.pane, tab: target?.tab.id,
      space: target?.space.id, blocked: p?.status === "blocked",
      rank: isFocused ? 2 : target?.tab.active ? 1 : 0 };
    all.push(item);
    if (!preferred.has(id) || preferred.get(id).rank < item.rank) preferred.set(id, item);
  }
  return { all, preferred };
}
