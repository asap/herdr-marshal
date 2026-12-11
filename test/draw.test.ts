import assert from 'node:assert';
import fs from 'node:fs';
import test from 'node:test';

import { colours } from '../lib/config.ts';
import { blank, draw, drawn, sidebarRows } from '../lib/draw.ts';
import type { Pane, Status, Tab, Workspace } from '../lib/herdr.ts';
import type { Row } from '../lib/plan.ts';

const Z = '​';
const row = (id: string, project: string | null): Row => ({ id, label: id, project, rank: 0 });
const workspace = (id: string, agent_status?: Status): Workspace => ({ workspace_id: id, label: id, active_tab_id: `${id}:t1`, agent_status });
const tab = (id: string, number: number, label = String(number)): Tab => ({ tab_id: id, workspace_id: id.split(':')[0], number, label });
const pane = (id: string, tab_id: string, agent: string | null, agent_status?: Status, extra?: Partial<Pane>): Pane => ({
  pane_id: id,
  workspace_id: tab_id.split(':')[0],
  tab_id,
  agent,
  agent_status,
  ...extra,
});

const rows = [row('api', 'api'), row('api-docs', 'api'), row('web', 'web'), row('scratch', null)];
const workspaces = [workspace('api'), workspace('api-docs'), workspace('web'), workspace('scratch', 'idle')];
const tabs = [tab('api:t1', 1), tab('api:t2', 2, 'review'), tab('api-docs:t1', 1), tab('web:t1', 1), tab('scratch:t1', 1)];
const panes = [
  pane('p2', 'api:t2', 'codex', 'blocked'),
  pane('p1', 'api:t1', 'claude', 'working', { terminal_title_stripped: 'Fix login' }),
  pane('p3', 'api-docs:t1', 'pi', 'done'),
  pane('p4', 'web:t1', 'claude', 'idle', { display_agent: 'Claude Code' }),
  pane('p5', 'web:t1', 'newcomer', 'bogus' as Status),
  pane('shell', 'web:t1', null),
  pane('p6', 'scratch:t1', 'gemini', undefined),
];
const look = { indicators: 'symbols' as const, agents: { pi: '', gemini: 'G' }, idle: () => 'idle' as const };

const lines = (tokens: Map<string, Record<string, string | null>>) =>
  Object.fromEntries(
    [...tokens].map(([id, t]) => [
      id,
      Object.entries(t)
        .filter(([key, value]) => key !== 'project' && value !== null)
        .map(([key, value]) => `${key}=${value}`),
    ]),
  );

test('agents: one heading per project with its counts, its workspaces on a tree only when it spans several', () => {
  assert.deepStrictEqual(lines(draw(rows, workspaces, tabs, panes, look).agents), {
    p1: ['project_head=api', 'count_blocked=× 1', 'count_working=◐ 1', 'count_done=✓ 1', 'space_head=├ api', 'line_working=│ ◐ § Fix login'],
    p2: [`line_blocked=${Z}  │ × Λ review`],
    p3: [`space_head=${Z}  └ api-docs`, `line_done=${Z}  ✓ pi`],
    p4: ['project_head=web', 'line_idle=○ § Claude Code'],
    p5: [`line_unknown=${Z}  · * newcomer`],
    shell: [],
    p6: ['project_head=scratch', 'line_unknown=· G gemini'],
  });
});

test('spaces: projects get a bold heading, an unmatched workspace is a line at heading level', () => {
  assert.deepStrictEqual(lines(draw(rows, workspaces, tabs, panes, look).spaces), {
    api: ['project_head=api', 'count_blocked=× 1', 'count_working=◐ 1', 'count_done=✓ 1', 'line_blocked=× api'],
    'api-docs': [`line_done=${Z}  ✓ api-docs`],
    web: ['project_head=web', 'line_idle=○ web'],
    scratch: ['line_unknown=· scratch'],
  });
});

test('a workspace line follows its most urgent agent, or Herdr when it has none', () => {
  const status = (...states: Status[]) => {
    const own = states.map((s, i) => pane(`p${i}`, 'w:t1', 'claude', s));
    const { spaces } = draw([row('w', null)], [workspace('w', 'done')], [tab('w:t1', 1)], own, look);
    return Object.entries(spaces.get('w')!).find(([key, value]) => key.startsWith('line_') && value)?.[0];
  };
  assert.strictEqual(status('idle', 'done', 'working'), 'line_working');
  assert.strictEqual(status('done', 'blocked'), 'line_blocked');
  assert.strictEqual(status('idle', 'done'), 'line_done');
  assert.strictEqual(status(), 'line_done');
});

test('idle agents shade by tier, and a workspace takes its warmest', () => {
  const tiers = { a: 'cold', b: 'cool' } as const;
  const own = [pane('a', 'w:t1', 'claude', 'idle'), pane('b', 'w:t1', 'claude', 'idle')];
  const { agents, spaces } = draw([row('w', null)], [workspace('w')], [tab('w:t1', 1, 'x')], own, {
    ...look,
    idle: (p) => tiers[p.pane_id as 'a' | 'b'],
  });
  assert.deepStrictEqual(lines(agents).a, ['project_head=w', 'line_cold=○ § x']);
  assert.deepStrictEqual(lines(agents).b, [`line_cool=${Z}  ○ § x`]);
  assert.deepStrictEqual(lines(spaces).w, ['line_cool=○ w']);
});

test('an untitled tab shows its terminal title, else the title its plugin reports', () => {
  const own = [
    pane('a', 'w:t1', 'chat', 'blocked', { title: 'Thread', display_agent: 'Room' }),
    pane('b', 'w:t2', 'claude', 'working', { title: 'reported', terminal_title_stripped: 'Fix login' }),
  ];
  const { agents } = draw([row('w', null)], [workspace('w')], [tab('w:t1', 17, '1'), tab('w:t2', 18, '2')], own, look);
  assert.strictEqual(agents.get('a')!.line_blocked, '× * Thread');
  assert.strictEqual(agents.get('b')!.line_working, `${Z}  ◐ § Fix login`);
});

test('Herdr indents a nested worktree itself', () => {
  const { spaces } = draw([row('main', 'app'), { ...row('feature', 'app'), nested: true }], [workspace('main'), workspace('feature')], [], [], look);
  assert.deepStrictEqual(lines(spaces), { main: ['project_head=app', 'line_unknown=· main'], feature: ['line_unknown=· feature'] });
});

test('dots use one mark for working, blocked and done; the token carries the state', () => {
  const { agents } = draw([row('w', null)], [workspace('w')], [tab('w:t1', 1, 'x')], [pane('p', 'w:t1', 'claude', 'blocked')], {
    indicators: 'dots',
    agents: {},
    idle: () => 'idle',
  });
  assert.strictEqual(agents.get('p')!.line_blocked, '● § x');
});

test('project tags reach every pane, and blank clears every key', () => {
  const { agents } = draw(rows, workspaces, tabs, panes, look);
  assert.strictEqual(agents.get('shell')!.project, 'web');
  assert.ok(Object.values(blank()).every((v) => v === null));
  assert.deepStrictEqual(Object.keys(agents.get('p1')!).sort(), Object.keys(blank()).sort());
  assert.ok(drawn({ line_idle: 'x' }) && !drawn({ project: 'x' }) && !drawn(undefined));
});

test('the README shows the rows marshal draws into', () => {
  const readme = fs.readFileSync(new URL('../README.md', import.meta.url), 'utf8');
  assert.ok(readme.includes(sidebarRows(colours(""))));
});

test('with a theme, only the oldest idle tier is dimmed', () => {
  const rows = sidebarRows(colours(''));
  assert.match(rows, /"\$line_cold", fg = "#6c7086", bold = false, dim = true/);
  assert.match(rows, /"\$line_cool", fg = "#7f849c", bold = false, dim = false/);
});
