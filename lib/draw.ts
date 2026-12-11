// What marshal writes into the sidebar: one heading or one line per token, each state in a token of its own.

import type { Pane, Status, Tab, Workspace } from './herdr.ts';
import type { Tier } from './idle.ts';
import type { Row } from './plan.ts';
import type { Colours } from './themes.ts';

export type Indicators = 'dots' | 'symbols';
export type Tokens = Record<string, string | null>;

// Most urgent first: a workspace line takes the first of these that any of its agents is in. Idle agents are split
// into tiers by how long ago they last worked.
const STATES = ['blocked', 'working', 'done', 'idle', 'cool', 'cold', 'unknown'] as const;
type Shade = (typeof STATES)[number];

// Herdr's own marks: https://github.com/herdrdev/herdr/blob/v0.9.5/src/client/shell.rs#L178-L197
const MARKS: Record<Indicators, Record<Status, string>> = {
  dots: { blocked: '●', working: '●', done: '●', idle: '○', unknown: '·' },
  symbols: { blocked: '×', working: '◐', done: '✓', idle: '○', unknown: '·' },
};

// With a known theme, blocked and working take the colours Herdr gives them
// (https://github.com/herdrdev/herdr/blob/v0.9.5/src/client/shell.rs#L225-L237). Done takes the theme's green
// rather than Herdr's teal, and idle tiers step down from its secondary text colour, so only the states stand out
// against the headings. Most themes' two greys are close, so the last tier is dimmed as well. Without one, every colour reaches 3:1 contrast on both Catppuccin Latte (#eff1f5) and Mocha
// (#1e1e2e), and idle tiers keep the muted colour Herdr gives custom tokens, stepping down through bold, plain and
// dim. Fields are explicit because an omitted one keeps whatever Herdr styles that row with.
function styles(c: Colours | null): Record<Shade, string> {
  const fg = (colour: string) => `fg = "${colour}", bold = false, dim = false`;
  if (c)
    return {
      blocked: fg(c.red),
      working: fg(c.yellow),
      done: fg(c.green),
      idle: fg(c.subtext0),
      cool: fg(c.overlay1),
      cold: `fg = "${c.overlay0}", bold = false, dim = true`,
      unknown: fg(c.overlay0),
    };
  return {
    blocked: fg('#c04a4a'),
    working: fg('#b07a10'),
    done: fg('#4c9a5a'),
    idle: 'bold = true, dim = false',
    cool: 'bold = false, dim = false',
    cold: 'bold = false, dim = true',
    unknown: 'bold = false, dim = true',
  };
}

// Plain characters, so no icon font is needed. Keys are Herdr's agent ids (`herdr server agent-manifests`).
const AGENT_MARKS: Record<string, string> = {
  claude: '§',
  codex: 'Λ',
  pi: 'π',
  gemini: '✦',
  opencode: '◇',
  cursor: '▷',
  copilot: '⊙',
  amp: '&',
  kimi: 'κ',
  devin: 'δ',
};
const OTHER_AGENT = '*';

const lineKey = (shade: Shade) => `line_${shade}`;
// A project heading counts the agents in these states, each in its colour.
const COUNTED = ['blocked', 'working', 'done'] as const;
const countKey = (state: (typeof COUNTED)[number]) => `count_${state}`;
export const KEYS = ['project', 'project_head', ...COUNTED.map(countKey), 'space_head', ...STATES.map(lineKey)];

export const blank = (): Tokens => Object.fromEntries(KEYS.map((key) => [key, null]));
export const drawn = (tokens: Record<string, string> | undefined) => STATES.some((s) => tokens?.[lineKey(s)]);

export const statusMark = (value: Status, indicators: Indicators) => MARKS[indicators][value];
const status = (value: Status | undefined): Status => (value && value in MARKS.dots ? value : 'unknown');
const mark = (shade: Shade, look: Look) => MARKS[look.indicators][shade === 'cool' || shade === 'cold' ? 'idle' : shade];

// The rows marshal draws into. A row of line tokens shows the one that has a value, without separators, because
// Herdr drops missing values along with theirs.
export function sidebarRows(c: Colours | null) {
  const look = styles(c);
  const counts = COUNTED.map((s) => `{ token = "$${countKey(s)}", ${look[s]} }`);
  const head = [`{ token = "$project_head", ${c ? `fg = "${c.text}", ` : ''}bold = true }`, ...counts].join(', ');
  const space = c ? `{ token = "$space_head", fg = "${c.subtext0}", bold = false, dim = false }` : '"$space_head"';
  const line = STATES.map((s) => `{ token = "$${lineKey(s)}", ${look[s]} }`).join(', ');
  return [
    '[ui.sidebar.spaces]',
    `rows = [[${head}], [${line}], ["branch", "git_status"]]`,
    '',
    '[ui.sidebar.agents]',
    `rows = [[${head}], [${space}], [${line}]]`,
  ].join('\n');
}

// Herdr indents an entry's rows after its first by two columns
// (https://github.com/herdrdev/herdr/blob/v0.9.5/src/client/shell/agent_sidebar.rs#L357). A row that should sit
// deeper carries the rest itself, behind a zero-width space that stops Herdr trimming it.
const HERDR_INDENT = 2;
function indent(columns: number, firstRow: boolean) {
  const pad = columns - (firstRow ? 0 : HERDR_INDENT);
  return pad > 0 ? `​${' '.repeat(pad)}` : '';
}
// A project's agents start where its tree hangs, or past the tree when it has one.
const TREE = 2;
const PAST_TREE = TREE + 2;

// An unnamed tab is labelled with its place in the workspace, which isn't always its number. An agent that a
// plugin draws has no terminal title, only the title the plugin reports for it.
function name(pane: Pane, tab: Tab | undefined) {
  if (tab && !/^\d+$/.test(tab.label)) return tab.label;
  return pane.terminal_title_stripped || pane.title || pane.display_agent || pane.agent || pane.pane_id;
}

export interface Look {
  indicators: Indicators;
  agents: Record<string, string>;
  idle(pane: Pane): Tier;
}

const shade = (pane: Pane, look: Look): Shade => {
  const value = status(pane.agent_status);
  return value === 'idle' ? look.idle(pane) : value;
};

// `""` in the user's map hides the mark.
const agentMark = (agent: string, look: Look) => look.agents[agent] ?? AGENT_MARKS[agent] ?? OTHER_AGENT;

function counts(panes: Pane[], look: Look) {
  const tokens: Tokens = {};
  for (const s of COUNTED) {
    const n = panes.filter((p) => status(p.agent_status) === s).length;
    tokens[countKey(s)] = n ? `${MARKS[look.indicators][s]} ${n}` : null;
  }
  return tokens;
}

function line(shade: Shade, text: string, look: Look, prefix: string, agent = '') {
  const tokens: Tokens = {};
  for (const s of STATES) tokens[lineKey(s)] = null;
  tokens[lineKey(shade)] = `${prefix}${mark(shade, look)} ${agent ? `${agent} ` : ''}${text}`;
  return tokens;
}

// Tokens for every workspace and pane given. `rows` is the planned workspace order, grouped by project.
export function draw(rows: Row[], workspaces: Workspace[], tabs: Tab[], panes: Pane[], look: Look) {
  const workspace = new Map(workspaces.map((w) => [w.workspace_id, w]));
  const tab = new Map(tabs.map((t) => [t.tab_id, t]));
  const tabOrder = new Map(tabs.map((t, i) => [t.tab_id, i]));
  const agentsIn = (id: string) =>
    panes
      .filter((p) => p.workspace_id === id && p.agent)
      .sort((a, b) => (tabOrder.get(a.tab_id) ?? 0) - (tabOrder.get(b.tab_id) ?? 0));

  const spaces = new Map<string, Tokens>();
  const agents = new Map<string, Tokens>(panes.map((p) => [p.pane_id, blank()]));
  const project = new Map(rows.map((r) => [r.id, r.project]));
  for (const p of panes) agents.get(p.pane_id)!.project = project.get(p.workspace_id) ?? null;

  const groups: { project: string | null; rows: Row[] }[] = [];
  for (const row of rows) {
    const last = groups.at(-1);
    if (row.project && last?.project === row.project) last.rows.push(row);
    else groups.push({ project: row.project, rows: [row] });
  }

  for (const group of groups) {
    const tally = counts(group.rows.flatMap((row) => agentsIn(row.id)), look);
    group.rows.forEach((row, i) => {
      // A workspace with no agents has nothing to time, so its idle sits in the middle tier.
      const own = agentsIn(row.id).map((p) => shade(p, look));
      const herdr = status(workspace.get(row.id)?.agent_status);
      const worst = STATES.find((s) => own.includes(s)) ?? (herdr === 'idle' ? 'cool' : herdr);
      const head = group.project !== null && i === 0 ? group.project : null;
      const depth = group.project === null || row.nested ? 0 : 1;
      const text = line(worst, row.label, look, indent(depth * 2, !head));
      spaces.set(row.id, { ...blank(), project: row.project, project_head: head, ...(head ? tally : {}), ...text });
    });

    // A project spanning several workspaces hangs each one off its heading on a tree, the way Herdr draws worktrees.
    // The rail is part of each agent's line, so it takes that line's colour: Herdr puts " · " between separate tokens.
    // An unmatched workspace is its own group.
    const withAgents = group.rows.map((row) => ({ row, list: agentsIn(row.id) })).filter((g) => g.list.length);
    const nested = withAgents.length > 1;
    withAgents.forEach(({ row, list }, w) => {
      const last = w === withAgents.length - 1;
      list.forEach((pane, i) => {
        const projectHead = w === 0 && i === 0 ? (group.project ?? row.label) : null;
        const spaceHead = nested && i === 0 ? `${indent(TREE, !projectHead)}${last ? '└' : '├'} ${row.label}` : null;
        const firstRow = !projectHead && !spaceHead;
        const rail = nested && !last;
        const prefix = rail ? `${indent(TREE, firstRow)}│ ` : indent(nested ? PAST_TREE : TREE, firstRow);
        const agent = agentMark(pane.agent!, look);
        const text = line(shade(pane, look), name(pane, tab.get(pane.tab_id)), look, prefix, agent);
        Object.assign(agents.get(pane.pane_id)!, { project_head: projectHead, ...(projectHead ? tally : {}), space_head: spaceHead, ...text });
      });
    });
  }
  return { spaces, agents };
}
