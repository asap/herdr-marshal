// Herdr's socket API: one newline-delimited JSON request per connection, or one long-lived subscription.

import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

// Only the fields marshal reads.
export type Status = 'idle' | 'working' | 'blocked' | 'done' | 'unknown';

export interface Workspace {
  workspace_id: string;
  label: string;
  active_tab_id: string;
  agent_status?: Status;
  tokens?: Record<string, string>;
  worktree?: { repo_root: string; repo_key?: string; is_linked_worktree?: boolean } | null;
}

export interface Tab {
  tab_id: string;
  workspace_id: string;
  label: string;
  number: number;
}

export interface Pane {
  pane_id: string;
  terminal_id?: string;
  workspace_id: string;
  tab_id: string;
  cwd?: string | null;
  agent?: string | null;
  display_agent?: string | null;
  terminal_title_stripped?: string | null;
  title?: string | null;
  agent_status?: Status;
  agent_session?: { agent: string; kind: string; value: string } | null;
  tokens?: Record<string, string>;
}

export const socketPath = () => process.env.HERDR_SOCKET_PATH ?? path.join(os.homedir(), '.config/herdr/herdr.sock');

export function call<T = unknown>(method: string, params: object = {}): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const socket = net.connect(socketPath());
    let body = '';
    const fail = (why: string) => {
      socket.destroy();
      reject(new Error(`${method}: ${why}`));
    };
    socket.setEncoding('utf8');
    socket.setTimeout(5000, () => fail('timed out'));
    socket.on('error', (error) => fail(error.message));
    socket.on('close', () => fail('connection closed without a reply'));
    socket.on('connect', () => socket.write(`${JSON.stringify({ id: 'herdr-marshal', method, params })}\n`));
    socket.on('data', (chunk: string) => {
      body += chunk;
      const end = body.indexOf('\n');
      if (end < 0) return;
      try {
        const reply = JSON.parse(body.slice(0, end));
        if (reply.error) return fail(reply.error.message ?? JSON.stringify(reply.error));
        socket.destroy();
        resolve(reply.result);
      } catch (error) {
        fail((error as Error).message);
      }
    });
  });
}

export interface Subscription {
  close(): void;
}

// Every line after the acknowledgement is treated as a reason to look again; payloads are not read.
// The connection stays write-silent after the request, because Herdr reads any later byte as a disconnect.
export function subscribe(subscriptions: object[], onEvent: () => void, onEnd: (error: Error) => void): Subscription {
  const socket = net.connect(socketPath());
  let buffer = '';
  let ended = false;
  const end = (error: Error) => {
    if (ended) return;
    ended = true;
    socket.destroy();
    onEnd(error);
  };
  socket.setEncoding('utf8');
  socket.on('error', end);
  socket.on('close', () => end(new Error('events.subscribe: connection closed')));
  socket.on('connect', () =>
    socket.write(`${JSON.stringify({ id: 'herdr-marshal-watch', method: 'events.subscribe', params: { subscriptions } })}\n`),
  );
  socket.on('data', (chunk: string) => {
    buffer += chunk;
    for (let at = buffer.indexOf('\n'); at >= 0 && !ended; at = buffer.indexOf('\n')) {
      const text = buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
      let message;
      try {
        message = JSON.parse(text);
      } catch {
        continue;
      }
      if (message.error) end(new Error(`events.subscribe: ${message.error.code ?? ''} ${message.error.message ?? ''}`.trim()));
      else if (message.result?.type !== 'subscription_started') onEvent();
    }
  });
  return {
    close() {
      ended = true;
      socket.destroy();
    },
  };
}
