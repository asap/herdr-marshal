# herdr-marshal

Brings order to your herdr

A terminal plugin for [Herdr](https://herdr.dev) that organizes workspaces and panes by project.

Status: early. `organize`, project headings and a background redraw work; see [issue #1](https://github.com/asap/herdr-marshal/issues/1) for known gaps.

## Plan

1. `organize` (with `--dry-run`): match workspaces to projects, then reorder, tag and draw them. Never closes or creates anything.
2. `up <project>` (with `--dry-run`): create only the missing workspaces, tabs and panes.
3. A popup project picker: the `pick` action.

Projects are defined by `name`, `root` (longest match wins) and optional `labels` (which beat `root`).

## Use

Needs Herdr 0.9.3+ and Node 22.6+ (it runs the TypeScript directly, with no build step).

```sh
herdr plugin link .
cp examples/marshal.json "$(herdr plugin config-dir asap.herdr-marshal)/marshal.json"   # then edit it
node --experimental-strip-types bin/marshal.ts organize --dry-run
node --experimental-strip-types bin/marshal.ts configure
```

The same two commands are the `preview` and `configure` plugin actions. Marshal reads `marshal.json` from the plugin config directory, or from `--config <file>`.

`configure` adds marshal's rows to Herdr's `config.toml` as one marked block, after saving the previous file as `config.toml.marshal-backup`. Herdr checks the edited file before it replaces the old one, and the server reloads it. Then marshal draws the sidebar and keeps it current. If `config.toml` already sets sidebar rows, for example from another sidebar plugin, `configure` stops and says where; remove them first, or run that plugin's own unconfigure.

- Projects are listed in config order; unmatched workspaces go last.
- A label match beats a folder match. `*` is the only wildcard, and case is ignored.
- A worktree workspace is matched by its repository's folder, others by the active tab's first pane.
- `organize` never creates or closes anything.
- `organize` also sorts the Agents panel by that order. This replaces Herdr's own Agents sort until you run `unconfigure`, or disable or unlink the plugin.
- Only one plugin sorts the Agents panel at a time. If another takes it over, marshal says so once in a Herdr notification and leaves it be; turn that plugin's Agents view off, then run `restart`. `configure` names a plugin that was sorting it before. If the panel's sort is cleared, marshal takes it back.

These are the rows `configure` adds with Herdr's default theme, Catppuccin Mocha:

```toml
[ui.sidebar.spaces]
rows = [[{ token = "$project_head", fg = "#cdd6f4", bold = true }, { token = "$count_blocked", fg = "#f38ba8", bold = false, dim = false }, { token = "$count_working", fg = "#f9e2af", bold = false, dim = false }, { token = "$count_done", fg = "#a6e3a1", bold = false, dim = false }], [{ token = "$line_blocked", fg = "#f38ba8", bold = false, dim = false }, { token = "$line_working", fg = "#f9e2af", bold = false, dim = false }, { token = "$line_done", fg = "#a6e3a1", bold = false, dim = false }, { token = "$line_idle", fg = "#a6adc8", bold = false, dim = false }, { token = "$line_cool", fg = "#7f849c", bold = false, dim = false }, { token = "$line_cold", fg = "#6c7086", bold = false, dim = true }, { token = "$line_unknown", fg = "#6c7086", bold = false, dim = false }], ["branch", "git_status"]]

[ui.sidebar.agents]
rows = [[{ token = "$project_head", fg = "#cdd6f4", bold = true }, { token = "$count_blocked", fg = "#f38ba8", bold = false, dim = false }, { token = "$count_working", fg = "#f9e2af", bold = false, dim = false }, { token = "$count_done", fg = "#a6e3a1", bold = false, dim = false }], [{ token = "$space_head", fg = "#a6adc8", bold = false, dim = false }], [{ token = "$line_blocked", fg = "#f38ba8", bold = false, dim = false }, { token = "$line_working", fg = "#f9e2af", bold = false, dim = false }, { token = "$line_done", fg = "#a6e3a1", bold = false, dim = false }, { token = "$line_idle", fg = "#a6adc8", bold = false, dim = false }, { token = "$line_cool", fg = "#7f849c", bold = false, dim = false }, { token = "$line_cold", fg = "#6c7086", bold = false, dim = true }, { token = "$line_unknown", fg = "#6c7086", bold = false, dim = false }]]
```

Each agent is one line: status mark, agent mark, name.

- The status marks are Herdr's own, and follow its `status_indicators` setting (`dots` or `symbols`).
- The name is the tab's name, or, when the tab has only a number, the agent's terminal title, the title its plugin reports, or the agent's name.
- Each state is drawn into a token of its own, so the whole line takes that state's colour. The colours are your Herdr theme's own: red for blocked and yellow for working, as Herdr draws them, green for done, and its muted grey for unknown. Colours you set under `[theme.custom]` (as `#rrggbb`) win.
- When you change `theme.name`, marshal rewrites its rows with the new theme's colours on its next redraw. With `auto_switch` on, or the `terminal` theme, marshal can't know the colours, so it uses fixed ones that reach 3:1 contrast on both light and dark backgrounds.
- Idle lines fade in three steps by how long ago the agent last worked: the theme's secondary text colour under 15 minutes, then its greys, and after 2 hours a dimmed grey. With the fixed colours they step through bold, plain and dimmed instead. Herdr doesn't report when an agent went idle, so marshal notes it, in a file in the plugin state directory so it survives a restart. An agent that was already idle when marshal started is placed from its Claude Code transcript, or shown plain until marshal sees it work.
- A project spanning several workspaces hangs each one off its heading on a tree, the way Herdr draws worktrees. The rail beside an agent takes that agent's colour, because Herdr separates two tokens on one row with ` · `. A workspace that matches no project is its own group.

```
api · × 1 · ◐ 1 · ✓ 1
  ├ api
  │ ◐ § Fix login
  │ × Λ review
  └ api-docs
    ✓ π Pi
web
  ○ § Claude Code
```
- Each project heading counts its blocked, working and done agents, each count in that state's colour and left out when it is zero. Herdr puts ` · ` between them.
- In the Spaces panel each workspace line takes the colour of its most urgent agent (blocked, working, done, then the most recently active idle one).

Agent marks are plain characters, so no icon font is needed: `§` Claude Code, `Λ` Codex, `π` Pi, `✦` Gemini, `◇` OpenCode, `▷` Cursor, `⊙` Copilot, `&` Amp, `κ` Kimi, `δ` Devin, and `*` for any other agent. Override one, or hide it with `""`, in `marshal.json`, keyed by Herdr's agent id (`herdr server agent-manifests` lists them):

```json
{ "agents": { "claude": "C", "codex": "" }, "projects": [] }
```

`up <project>` opens what a project's `up` list describes and isn't open yet. Workspaces and tabs are found by name, ignoring case; a tab with fewer panes than listed gets the rest, split to the right. It never closes or renames anything open. Each pane's command is typed into its shell once the shell has drawn its prompt, and `""` leaves a plain shell. A workspace's `cwd` is relative to the project's `root`.

```json
{
  "name": "api",
  "root": "~/code/api",
  "up": [
    { "label": "api", "tabs": [{ "label": "agent", "panes": ["claude"] }, { "label": "dev", "panes": ["npm run dev", ""] }] },
    { "label": "api docs", "cwd": "docs" }
  ]
}
```

```sh
node --experimental-strip-types bin/marshal.ts up api --dry-run
node --experimental-strip-types bin/marshal.ts up api
```

The `pick` action (`Marshal: go to a project`) opens a popup listing your projects in sidebar order, each with the mark of its most urgent agent. Type to filter by project or workspace name, move with ↑↓, press enter to focus the project's first workspace, or esc to close. Projects with an `up` list and nothing open are listed last; choosing one runs `up` and then focuses it. To open it with a key, add this to `config.toml` (any free key will do):

```toml
[[keys.command]]
key = "prefix+alt+p"
type = "plugin_action"
command = "asap.herdr-marshal.pick"
description = "go to a project"
```

The `arrange` action (`Marshal: arrange projects`) opens a popup for changing the order and grouping without editing `marshal.json` by hand:

- ↑↓ (or j/k) selects a project or a workspace inside one.
- Shift+↑↓ (or J/K) moves the selected project, or the workspace within its project.
- `g` joins the selection to the project above: a whole project when its name is selected, or one workspace.
- `u` splits a workspace out of its project, just below it.
- `n` adds a project above the selection; join workspaces to it with `g`.
- `d` deletes the selected project. Its workspaces stay where they were, each on its own.
- `r` renames the selected project.
- `l` edits the project's labels, comma-separated, where `*` matches any text. `f` sets its folder (`root`), or clears it when left empty. Workspaces move in and out as soon as either changes, and a project's patterns and folder show dimmed after its name.
- Enter saves, esc cancels; with unsaved changes, esc asks twice.

Saving moves the workspaces in Herdr and rewrites the `projects` in `marshal.json`, keeping everything else in the file. The previous file is kept as `marshal.json.marshal-backup`. A workspace that joins a project is added to it by name. One that leaves takes its name out of the project's `labels`; if the project still matches it by a `*` pattern or its `root`, saving stops and says so; change that with `l` or `f`. A project with a `root` or an `up` list can't be joined to another from here, and a workspace that matches nothing stays out of `marshal.json` as long as only other such workspaces come after it. To open it with a key, bind `asap.herdr-marshal.arrange` the same way.

With the plugin linked, a background process (`marshal.ts watch`) keeps the lines current. `configure` and `organize` start it, so does the startup hook while marshal's rows are in `config.toml`, and the `restart` action restarts it after an update. It sleeps until Herdr reports a change to a workspace, tab, pane or agent status, wakes once a minute regardless (which is when a changed terminal title shows), and writes only the tokens whose values changed. It rereads `marshal.json` on every pass and exits when the Herdr server stops. One runs per Herdr server; its log is next to its lock file in the plugin state directory.

Measured on macOS with Node 24: 0.03% CPU and 51 MB of memory while idle. A redraw reads the workspace, tab and pane lists; reading the workspace and pane lists took about 0.2 s on a 47-pane session with other plugins attached.

**Run `unconfigure` before you disable or uninstall marshal.** Its rows show no names unless marshal draws them. `unconfigure` stops the background process, releases the Agents panel, clears marshal's tags and removes its block from `config.toml`, so Herdr's own rows come back. Workspace order is kept. Disabling or unlinking alone restores Herdr's Agents sort but leaves the rows blank.

Develop: `npm install`, then `npm test` and `npm run typecheck`.
