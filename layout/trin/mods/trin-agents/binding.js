import { providers } from "./providers/index.js";

export const sessionAddress = (machine, provider, id) =>
  `${provider}-session:${encodeURIComponent(machine ?? "")}/${encodeURIComponent(id)}`;
const basename = name => (name ?? "").split(/[\\/]/).at(-1);

function tokenCount(value) {
  if (typeof value !== "string" || !/^\d+$/.test(value)) return undefined;
  const count = Number(value);
  return Number.isSafeInteger(count) ? count : undefined;
}

export function terminalBinding(terminal) {
  if (terminal.state !== "live") return null;
  const argv = terminal.foreground?.argv ?? [];
  const foreground = [terminal.foreground?.name, argv[0]];
  const reports = [terminal.report?.app, terminal.status?.app];
  const provider = providers.find(p => foreground.some(name => p.programs.includes(basename(name))))
    ?? providers.find(p => p.appReports && reports.some(name => p.programs.includes(name)));
  if (!provider) return null;
  const label = terminal.labels?.[provider.label];
  const sessionID = label ?? provider.resumeID?.(argv);
  if (!provider.validID(sessionID)) return null;
  const model = terminal.labels?.[provider.modelLabel];
  const proof = label == null ? null : { label: provider.label, program: JSON.stringify([...foreground, ...reports]) };
  return { provider: provider.id, sessionID, labeled: label != null, proof,
    model: typeof model === "string" ? model.slice(0, 128) : null,
    contextTokens: proof && provider.contextLabel ? tokenCount(terminal.labels?.[provider.contextLabel]) : undefined,
    contextLimit: proof && provider.contextLimitLabel ? tokenCount(terminal.labels?.[provider.contextLimitLabel]) : undefined };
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
    const id = sessionAddress(machine, binding.provider, binding.sessionID);
    const isFocused = focused?.terminal === address || Boolean(p?.focused);
    const item = { ...binding, id, address, machine, focused: isFocused, pane: p?.pane, tab: target?.tab.id,
      visible: Boolean(target?.space.active && (target.tab.active || isFocused)),
      space: target?.space.id, blocked: p?.status === "blocked",
      // Herdr-core's own reading of the program in this terminal: working, blocked or idle.
      // The app reports it on the pane; herdr-core snapshots on the terminal.
      state: [p?.status, terminal.status?.state, terminal.status].find(value => typeof value === "string") ?? null,
      rank: isFocused ? 2 : target?.tab.active ? 1 : 0 };
    all.push(item);
    if (!preferred.has(id) || preferred.get(id).rank < item.rank) preferred.set(id, item);
  }
  return { all, preferred };
}
