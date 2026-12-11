#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as arrangeUi from '../lib/arrange.ts';
import { addBlock, colours, configured, indicators, removeBlock, replaceRows } from '../lib/config.ts';
import { blank, draw, drawn, sidebarRows, statusMark, type Tokens } from '../lib/draw.ts';
import { call, subscribe, type Pane, type Tab, type Workspace } from '../lib/herdr.ts';
import { claudeTranscript, lastTimestamp, remember, tier, type Memory } from '../lib/idle.ts';
import { choices, filter, press, render, type Choice, type PickState } from '../lib/pick.ts';
import { plan, readConfig, type Project } from '../lib/plan.ts';
import { describe, missing } from '../lib/up.ts';
import { acquire, holder, lockFile, release, stateFile, unchanged, watch } from '../lib/watch.ts';

const USAGE = [
  'usage: marshal.ts configure | unconfigure | organize [--dry-run] | up <project> [--dry-run] | pick [--open]',
  '                  | arrange [--open] | watch',
  '                  | start [--if-drawn | --if-configured]',
  '                  | stop | restart | reset       (all but stop and reset take --config <file>)',
].join('\n');
// A plugin-owned view is cleared when the plugin is disabled or unlinked:
// https://github.com/herdrdev/herdr/blob/v0.9.5/docs/next/website/src/content/docs/socket-api.mdx?plain=1#L431
const PLUGIN = process.env.HERDR_PLUGIN_ID ?? 'asap.herdr-marshal';
const SOURCE = `plugin:${PLUGIN}`;
// https://github.com/herdrdev/herdr/blob/v0.9.5/docs/next/website/src/content/docs/configuration.mdx?plain=1#L596
const HERDR_CONFIG = process.env.HERDR_CONFIG_PATH ?? path.join(os.homedir(), '.config/herdr/config.toml');
const HERDR = process.env.HERDR_BIN_PATH ?? 'herdr';

interface Drawing {
  spaces: Map<string, Tokens>;
  agents: Map<string, Tokens>;
}
// Something can close between the snapshot and the write; that must not stop the other rows.
function ignoreClosed(error: Error) {
  if (!/not found/i.test(error.message)) throw error;
}

// Anything not drawn is cleared, including what an earlier run left behind. `seq` is when the snapshot was taken,
// so a slower, older run cannot overwrite a newer one. Returns how many reports were sent.
async function tag(seq: number, workspaces: Workspace[], panes: Pane[], drawing?: Drawing) {
  let writes = 0;
  for (const { workspace_id, tokens: current } of workspaces) {
    const tokens = drawing?.spaces.get(workspace_id) ?? blank();
    if (unchanged(current, tokens)) continue;
    await call('workspace.report_metadata', { workspace_id, source: SOURCE, seq, tokens }).catch(ignoreClosed);
    writes++;
  }
  for (const pane of panes) {
    const tokens = drawing?.agents.get(pane.pane_id) ?? blank();
    if (unchanged(pane.tokens, tokens)) continue;
    await call('pane.report_metadata', { pane_id: pane.pane_id, source: SOURCE, seq, tokens }).catch(ignoreClosed);
    writes++;
  }
  return writes;
}

async function snapshot() {
  const { workspaces } = await call<{ workspaces: Workspace[] }>('workspace.list');
  const { tabs } = await call<{ tabs: Tab[] }>('tab.list');
  const { panes } = await call<{ panes: Pane[] }>('pane.list');
  return { workspaces, tabs, panes };
}

function readHerdrConfig() {
  try {
    return fs.readFileSync(HERDR_CONFIG, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

// The edit is checked by Herdr before it replaces config.toml, so a bad edit never reaches the server.
async function writeHerdrConfig(next: string, current: string | null) {
  fs.mkdirSync(path.dirname(HERDR_CONFIG), { recursive: true });
  const draft = `${HERDR_CONFIG}.marshal-draft`;
  fs.writeFileSync(draft, next);
  try {
    execFileSync(HERDR, ['config', 'check'], { env: { ...process.env, HERDR_CONFIG_PATH: draft }, stdio: 'pipe' });
  } catch (error) {
    const { stdout = '', stderr = '' } = error as { stdout?: Buffer; stderr?: Buffer };
    throw new Error(`herdr config check failed, so config.toml was left alone:\n${stdout}${stderr}`);
  } finally {
    fs.rmSync(draft, { force: true });
  }
  if (current !== null) fs.writeFileSync(`${HERDR_CONFIG}.marshal-backup`, current);
  fs.writeFileSync(HERDR_CONFIG, next);
  const reload = await call<{ status: string; diagnostics: unknown[] }>('server.reload_config');
  if (reload.status !== 'applied') console.log(`herdr did not apply the new config: ${JSON.stringify(reload)}`);
}

// The Agents panel then follows the project order of the workspaces. Herdr refuses a plugin source whose plugin
// is not linked, which leaves everything else working.
function setView(report: (message: string) => void = console.log) {
  return call('agent.view.set', {
    source: SOURCE,
    label: 'projects',
    sort: ['workspace_order', 'tab_order', 'pane_order'].map((field) => ({ field })),
  }).catch((error: Error) => report(`agents view not set: ${error.message}`));
}

// agent.view.clear clears only the view it names and answers with the one in force, so naming a view nobody sets
// reads it without changing it: https://github.com/herdrdev/herdr/blob/v0.9.5/src/app/api/agent_view.rs#L43-L71
async function viewOwner() {
  const { source } = await call<{ source?: string | null }>('agent.view.clear', { source: `${PLUGIN}.probe` });
  return source ?? null;
}

const plugin = (source: string) => source.replace(/^plugin:/, '');

// Another plugin's Agents view replaces marshal's. Marshal says so once rather than fight over the panel, and takes
// it back only when nobody holds it.
let warned: string | null = null;
async function guardView() {
  const owner = await viewOwner();
  if (owner === null) return setView(log);
  if (owner === SOURCE || owner === warned) return;
  warned = owner;
  log(`the Agents panel is sorted by ${owner}`);
  await call('notification.show', {
    title: 'Marshal: Agents panel taken over',
    body: `${plugin(owner)} now sorts the Agents panel, so it no longer follows your projects. Turn its Agents view off, then run Marshal: restart.`,
    sound: 'none',
  });
}

// The Agents view stays in place until cleared, so this is the way out.
async function reset() {
  await stop();
  // A disabled or unlinked plugin's view is already gone, and Herdr refuses to clear it.
  await call('agent.view.clear', { source: SOURCE }).catch((error: Error) => console.log(error.message));
  const { workspaces, panes } = await snapshot();
  await tag(Date.now(), workspaces, panes);
  console.log('agents panel released and tags cleared; workspace order kept');
}

async function configure(file?: string) {
  const current = readHerdrConfig();
  const next = addBlock(current ?? '', sidebarRows(colours(current ?? '')));
  if (next !== current) await writeHerdrConfig(next, current);
  await organize(file ?? configFile());
  const owner = await viewOwner().catch(() => null);
  if (owner && owner !== SOURCE)
    console.log(`${plugin(owner)} was sorting the Agents panel. Marshal has taken it over, but if the panel stops following your projects, turn ${plugin(owner)}'s Agents view off.`);
  await setView();
  await start('always', file);
  console.log('marshal is drawing the sidebar; the unconfigure action removes it');
}

async function unconfigure() {
  const current = readHerdrConfig();
  const next = current === null ? null : removeBlock(current);
  if (next !== null && next !== current) await writeHerdrConfig(next, current);
  await reset();
  console.log(next !== current ? "marshal's rows removed; herdr's own are back" : 'config.toml had no marshal rows');
}

function configFile() {
  const dir =
    process.env.HERDR_PLUGIN_CONFIG_DIR ??
    execFileSync(HERDR, ['plugin', 'config-dir', 'asap.herdr-marshal'], { encoding: 'utf8' }).trim();
  return path.join(dir, 'marshal.json');
}

// Kept in a file so a restarted watcher still knows how long each agent has been idle.
function recall(panes: Pane[], now: number) {
  const file = stateFile('idle.json');
  let before: Memory;
  try {
    before = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    before = {};
  }
  const memory = remember(before, panes, now, (pane) => {
    const transcript = claudeTranscript(pane);
    return transcript ? lastTimestamp(transcript) : null;
  });
  if (JSON.stringify(memory) !== JSON.stringify(before)) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(`${file}.${process.pid}`, JSON.stringify(memory));
    fs.renameSync(`${file}.${process.pid}`, file);
  }
  return memory;
}

// Draws the sidebar and orders workspaces by project. Both configs are read on every pass, so edits apply on the next one.
async function organize(file: string, { dryRun = false, print = true } = {}) {
  const seq = Date.now();
  const config = readConfig(JSON.parse(fs.readFileSync(file, 'utf8')));
  const { workspaces, tabs, panes } = await snapshot();
  const { rows, moved } = plan(config.projects, workspaces, panes);
  if (print) {
    for (const row of rows) console.log(`${(row.project ?? '-').padEnd(20)} ${row.id.padEnd(6)} ${row.label}`);
    console.log(moved ? 'order: changes' : 'order: unchanged');
  }
  if (dryRun) return { panes, changes: 0 };

  const now = Date.now();
  const memory = recall(panes, now);
  const look = {
    indicators: indicators(readHerdrConfig() ?? ''),
    agents: config.agents,
    idle: (pane: Pane) => tier(memory, pane, now),
  };
  let changes = await tag(seq, workspaces, panes, draw(rows, workspaces, tabs, panes, look));
  if (moved) {
    await call('workspace.move_block', { workspace_ids: rows.map((row) => row.id) });
    changes++;
  }
  return { panes, changes };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// A shell still starting up drops what is typed, and a heavy shell setup can take many seconds to draw its prompt,
// so this waits until the screen shows something and holds still.
async function typeInto(pane: string, command: string) {
  let before = '';
  let steady = 0;
  for (const started = Date.now(); Date.now() - started < 60_000 && steady < 2; await sleep(250)) {
    const { text } = (await call<{ read: { text: string } }>('pane.read', { pane_id: pane, source: 'visible' })).read;
    steady = text.trim() && text === before ? steady + 1 : 0;
    before = text;
  }
  await call('pane.send_text', { pane_id: pane, text: `${command}\r` });
}

// Herdr's create calls take no command, so each one is typed into the new pane's shell.
async function up(project: Project, { dryRun = false } = {}) {
  if (!project.up?.length) throw new Error(`${project.name} has no "up" list in marshal.json`);
  const { workspaces, tabs, panes } = await snapshot();
  const list = missing(project, workspaces, tabs, panes);
  const todo = describe(list);
  if (!todo.length) return console.log(`${project.name}: all open`);
  for (const line of todo) console.log(line);
  if (dryRun) return console.log('dry run: nothing created');

  const typing: Promise<void>[] = [];
  for (const want of list) {
    let workspaceId = want.id;
    // A new workspace comes with one tab, which becomes the first tab listed.
    let spare: { tab: string; pane: string } | null = null;
    if (!workspaceId) {
      const made = await call<{ workspace: Workspace; tab: Tab; root_pane: Pane }>('workspace.create', {
        label: want.label,
        cwd: want.cwd,
        focus: false,
      });
      workspaceId = made.workspace.workspace_id;
      spare = { tab: made.tab.tab_id, pane: made.root_pane.pane_id };
    }
    for (const tab of want.tabs) {
      let target = panes.filter((p) => p.tab_id === tab.id).at(-1)?.pane_id;
      let fresh = false;
      if (!tab.id && spare) {
        await call('tab.rename', { tab_id: spare.tab, label: tab.label });
        [target, fresh, spare] = [spare.pane, true, null];
      } else if (!tab.id) {
        const made = await call<{ tab: Tab; root_pane: Pane }>('tab.create', {
          workspace_id: workspaceId,
          label: tab.label,
          cwd: want.cwd,
          focus: false,
        });
        [target, fresh] = [made.root_pane.pane_id, true];
      }
      for (let i = fresh ? 0 : tab.open; i < tab.commands.length; i++) {
        const pane =
          fresh && i === 0
            ? target!
            : (await call<{ pane: Pane }>('pane.split', { target_pane_id: target, direction: 'right', cwd: want.cwd, focus: false }))
                .pane.pane_id;
        if (tab.commands[i]) typing.push(typeInto(pane, tab.commands[i]));
        target = pane;
      }
    }
  }
  if (typing.length) console.log(`typing ${typing.length} command${typing.length === 1 ? '' : 's'} as each shell becomes ready`);
  await Promise.all(typing);
}

function findProject(file: string, name: string) {
  const config = readConfig(JSON.parse(fs.readFileSync(file, 'utf8')));
  const project = config.projects.find((p) => p.name.toLowerCase() === name.toLowerCase());
  if (!project) throw new Error(`no project named ${name} in ${file}`);
  return project;
}

// Runs inside the popup, which closes when this exits.
async function pick(file: string) {
  const { stdin, stdout } = process;
  if (!stdin.isTTY) throw new Error('pick draws in a terminal; the pick action opens it in a popup');
  const config = readConfig(JSON.parse(fs.readFileSync(file, 'utf8')));
  const { workspaces, panes } = await snapshot();
  const list = choices(plan(config.projects, workspaces, panes).rows, workspaces, config.projects);
  const look = indicators(readHerdrConfig() ?? '');
  let state: PickState = { query: '', index: 0 };
  const paint = () => stdout.write(render(list, state, (s) => statusMark(s, look), stdout.rows ?? 20, stdout.columns ?? 60));

  stdin.setRawMode(true);
  stdin.setEncoding('utf8');
  stdout.write('\x1b[?25l');
  paint();
  const choice = await new Promise<Choice | null>((resolve) => {
    stdin.on('data', (input: string) => {
      const shown = filter(list, state.query);
      const next = press(state, input, shown.length);
      if (next === 'cancel') return resolve(null);
      if (next === 'choose') return resolve(shown[state.index] ?? null);
      state = next;
      paint();
    });
  });
  stdin.setRawMode(false);
  stdin.pause();
  stdout.write('\x1b[?25h');
  if (!choice) return;
  let target: string | undefined = choice.workspaces[0]?.workspace_id;
  if (!target) {
    const project = config.projects.find((p) => p.name === choice.name)!;
    await up(project);
    const { workspaces: now } = await call<{ workspaces: Workspace[] }>('workspace.list');
    target = now.find((w) => w.label.toLowerCase() === project.up![0].label.toLowerCase())?.workspace_id;
  }
  if (target) await call('workspace.focus', { workspace_id: target });
}

// Runs inside the popup, which closes when this exits. The watcher redraws once marshal.json is saved.
async function arrange(file: string) {
  const { stdin, stdout } = process;
  if (!stdin.isTTY) throw new Error('arrange draws in a terminal; the arrange action opens it in a popup');
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const config = readConfig(raw);
  const { workspaces, panes } = await snapshot();
  let state = arrangeUi.start(arrangeUi.groupsFrom(config.projects, plan(config.projects, workspaces, panes).rows), workspaces, panes);
  const paint = () => stdout.write(arrangeUi.render(state, stdout.rows ?? 24, stdout.columns ?? 60));

  stdin.setRawMode(true);
  stdin.setEncoding('utf8');
  stdout.write('\x1b[?25l');
  paint();
  const saved = await new Promise<{ projects: Project[]; order: string[] } | null>((resolve) => {
    stdin.on('data', (input: string) => {
      for (const key of arrangeUi.splitKeys(input)) {
        const next = arrangeUi.press(state, key);
        if (next === 'cancel') return resolve(null);
        if (next === 'save') {
          const result = arrangeUi.save(state);
          if ('order' in result) return resolve(result);
          state = { ...state, message: result.error };
        } else state = next;
      }
      paint();
    });
  });
  stdin.setRawMode(false);
  stdin.pause();
  stdout.write('\x1b[?25h');
  if (!saved) return;
  await call('workspace.move_block', { workspace_ids: saved.order });
  const draft = `${file}.marshal-draft`;
  fs.writeFileSync(draft, `${JSON.stringify({ ...raw, projects: saved.projects }, null, 2)}\n`);
  fs.copyFileSync(file, `${file}.marshal-backup`);
  fs.renameSync(draft, file);
}

const log = (message: string) => console.log(`${new Date().toISOString()} ${message}`);

// Marshal's rows carry the theme's colours, so a theme change in config.toml rewrites them.
async function followTheme() {
  const current = readHerdrConfig();
  if (current === null || !configured(current)) return;
  const next = replaceRows(current, sidebarRows(colours(current)));
  if (next === current) return;
  await writeHerdrConfig(next, current);
  log('rows recoloured for the theme');
}

async function runWatch(file: string) {
  const lock = lockFile();
  if (!acquire(lock)) return;
  process.on('exit', () => release(lock));
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.on(signal, () => process.exit(0));
  log(`watching ${file}`);
  await setView(log);
  await watch({
    async refresh() {
      await followTheme().catch((error: Error) => log(`theme not followed: ${error.message}`));
      await guardView().catch((error: Error) => log(`agents view not checked: ${error.message}`));
      const { panes, changes } = await organize(file, { print: false });
      if (changes) log(`${changes} change${changes === 1 ? '' : 's'}`);
      return panes.map((pane) => pane.pane_id);
    },
    subscribe,
    log,
    files: [file, HERDR_CONFIG],
  });
  log('herdr server gone; exiting');
}

// Hooks fire often, so an already-running watcher makes this a no-op. Tags die with the server, so the startup hook
// asks only for marshal's rows in config.toml. Event hooks ask for drawn tags too, so they don't undo `reset`.
async function start(when: 'always' | 'configured' | 'drawn', file?: string) {
  const lock = lockFile();
  if (holder(lock) !== null) return;
  if (when !== 'always' && !configured(readHerdrConfig() ?? '')) return;
  if (when === 'drawn') {
    const { workspaces } = await call<{ workspaces: Workspace[] }>('workspace.list');
    if (!workspaces.some((w) => drawn(w.tokens))) return;
  }
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  const out = fs.openSync(lock.replace(/\.pid$/, '.log'), 'w');
  const script = fileURLToPath(import.meta.url);
  spawn(process.execPath, [...process.execArgv, script, 'watch', ...(file ? ['--config', file] : [])], {
    detached: true,
    stdio: ['ignore', out, out],
  }).unref();
}

async function stop() {
  const lock = lockFile();
  const pid = holder(lock);
  if (pid === null) return;
  process.kill(pid, 'SIGTERM');
  for (let i = 0; i < 40 && holder(lock) === pid; i++) await new Promise((resolve) => setTimeout(resolve, 50));
}

async function main(args: string[]) {
  // Strict parsing: a mistyped --dry-run must not fall through to a real run.
  const [command, ...rest] = args;
  let dryRun = false;
  let open = false;
  let name: string | undefined;
  let when: 'always' | 'configured' | 'drawn' = 'always';
  let file: string | undefined;
  while (rest.length) {
    const flag = rest.shift();
    if (flag === '--dry-run' && command === 'organize') dryRun = true;
    else if (flag === '--open' && (command === 'pick' || command === 'arrange')) open = true;
    else if (flag === '--dry-run' && command === 'up') dryRun = true;
    else if (command === 'up' && name === undefined && flag && !flag.startsWith('-')) name = flag;
    else if (flag === '--if-drawn' && command === 'start' && when === 'always') when = 'drawn';
    else if (flag === '--if-configured' && command === 'start' && when === 'always') when = 'configured';
    else if (flag === '--config' && rest.length && !['stop', 'reset', 'unconfigure'].includes(command)) file = rest.shift();
    else throw new Error(USAGE);
  }

  if (command === 'configure') return configure(file);
  if (command === 'pick' && open) return call('plugin.pane.open', { plugin_id: PLUGIN, entrypoint: 'picker', focus: true });
  if (command === 'pick') return pick(file ?? configFile());
  if (command === 'arrange' && open) return call('plugin.pane.open', { plugin_id: PLUGIN, entrypoint: 'arranger', focus: true });
  if (command === 'arrange') return arrange(file ?? configFile());
  if (command === 'up') {
    if (!name) throw new Error(USAGE);
    return up(findProject(file ?? configFile(), name), { dryRun });
  }
  if (command === 'unconfigure') return unconfigure();
  if (command === 'reset') {
    await reset();
    return console.log('the sidebar rows stay in config.toml and show no names; the unconfigure action removes them');
  }
  if (command === 'stop') return stop();
  if (command === 'start') return start(when, file);
  if (command === 'restart') {
    await stop();
    return start('always', file);
  }
  if (command === 'watch') return runWatch(file ?? configFile());
  if (command !== 'organize') throw new Error(USAGE);

  await organize(file ?? configFile(), { dryRun });
  if (dryRun) return console.log('dry run: nothing changed');
  await setView();
  await start('always', file);
  console.log('done');
}

main(process.argv.slice(2)).catch((error: Error) => {
  console.error(error.message);
  process.exitCode = 1;
});
