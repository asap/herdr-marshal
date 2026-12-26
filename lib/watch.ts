// The resident redraw loop: it sleeps until Herdr reports a change or a watched file is saved, and wakes once a
// minute regardless.

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { socketPath, type Subscription } from './herdr.ts';

// `pane.updated` is left out: it also fires for marshal's own token writes.
const LIFECYCLE = [
  'workspace.created',
  'workspace.closed',
  'workspace.renamed',
  'workspace.moved',
  'workspace.reordered',
  'tab.created',
  'tab.closed',
  'tab.renamed',
  'tab.moved',
  'tab.focused',
  'pane.created',
  'pane.closed',
  'pane.exited',
  'pane.moved',
  'pane.agent_detected',
];

// Herdr offers status changes only for a named pane.
export function subscriptions(paneIds: string[]) {
  return [
    ...LIFECYCLE.map((type) => ({ type })),
    ...paneIds.map((pane_id) => ({ type: 'pane.agent_status_changed', pane_id })),
  ];
}

// Herdr trims a token value and caps it at 80 characters; an empty value clears the key.
function stored(value: string | null) {
  return [...(value ?? '').trim()].slice(0, 80).join('') || undefined;
}

export function unchanged(current: Record<string, string> | undefined, wanted: Record<string, string | null>) {
  return Object.entries(wanted).every(([key, value]) => current?.[key] === stored(value));
}

// Named sessions share the plugin's state directory, so each server's files are keyed by its socket.
export function stateFile(name: string) {
  const dir =
    process.env.HERDR_PLUGIN_STATE_DIR ?? path.join(os.homedir(), '.local/state/herdr/plugins/asap.herdr-marshal');
  const server = createHash('sha256').update(socketPath()).digest('hex').slice(0, 12);
  const { name: base, ext } = path.parse(name);
  return path.join(dir, `${base}-${server}${ext}`);
}

// One watcher per Herdr server.
export const lockFile = () => stateFile('watch.pid');

// A live pid is not enough: after a crash or reboot it can belong to any other program.
export function holder(file: string) {
  let pid: number;
  try {
    pid = Number(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (pid === process.pid) return pid;
  const ps = spawnSync('ps', ['-ww', '-p', String(pid), '-o', 'command='], { encoding: 'utf8' });
  // Without a usable `ps`, trust the lock rather than risk a second watcher.
  if (ps.error) return pid;
  return /marshal\.ts watch\b/.test(ps.stdout) ? pid : null;
}

// The pid is written before the link, so no reader ever sees an empty lock file.
export function acquire(file: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const draft = `${file}.${process.pid}`;
  fs.writeFileSync(draft, String(process.pid));
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        fs.linkSync(draft, file);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || holder(file) !== null) return false;
        fs.rmSync(file, { force: true });
      }
    }
    return false;
  } finally {
    fs.rmSync(draft, { force: true });
  }
}

export function release(file: string) {
  if (holder(file) === process.pid) fs.rmSync(file, { force: true });
}

export interface WatchOptions {
  // Redraws and returns the ids of the panes whose status to follow.
  refresh(): Promise<string[]>;
  subscribe(subscriptions: object[], onEvent: () => void, onEnd: (error: Error) => void): Subscription;
  log(message: string): void;
  // Saving one of these redraws at once. Their folders are watched, because editors save by renaming over the file.
  files?: string[];
  debounceMs?: number;
  tickMs?: number;
  retryMs?: number;
}

const serverGone = (error: Error) => /ENOENT|ECONNREFUSED/.test(error.message);

// Resolves when the Herdr server goes away; the next server's startup hook starts a new watcher.
export function watch(options: WatchOptions): Promise<void> {
  const { debounceMs = 100, tickMs = 60_000, retryMs = 1000 } = options;
  return new Promise((done) => {
    let subscription: Subscription | undefined;
    let following = '';
    let failures = 0;
    let running = false;
    let again = false;
    let stopped = false;
    let pending: NodeJS.Timeout | undefined;

    const schedule = (ms = debounceMs) => {
      if (stopped) return;
      clearTimeout(pending);
      pending = setTimeout(run, ms);
    };
    const tick = setInterval(() => schedule(), tickMs);
    const watchers = (options.files ?? []).flatMap((file) => {
      try {
        return [
          fs.watch(path.dirname(file), (_, name) => {
            if (name === path.basename(file)) schedule();
          }),
        ];
      } catch (error) {
        options.log(`not watching ${file}: ${(error as Error).message}`);
        return [];
      }
    });
    const stop = () => {
      stopped = true;
      clearTimeout(pending);
      clearInterval(tick);
      for (const watcher of watchers) watcher.close();
      subscription?.close();
      done();
    };

    // Events that arrive during a redraw are folded into one more pass, never run alongside it.
    async function run() {
      if (running) {
        again = true;
        return;
      }
      running = true;
      try {
        do {
          again = false;
          follow(await options.refresh());
        } while (again && !stopped);
      } catch (error) {
        options.log((error as Error).message);
        if (serverGone(error as Error)) stop();
      } finally {
        running = false;
      }
    }

    // A subscription naming a pane that has closed is refused whole, so it is rebuilt from each fresh pane list.
    function follow(paneIds: string[]) {
      const key = [...paneIds].sort().join(' ');
      if (subscription && key === following) return;
      subscription?.close();
      following = key;
      const current = options.subscribe(
        subscriptions(paneIds),
        () => {
          failures = 0;
          schedule();
        },
        (error) => {
          if (stopped || subscription !== current) return;
          subscription = undefined;
          options.log(error.message);
          if (serverGone(error)) return stop();
          schedule(Math.min(tickMs, retryMs * 2 ** failures++));
        },
      );
      subscription = current;
    }

    run();
  });
}
