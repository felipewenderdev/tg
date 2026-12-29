# TG: a terminal manager for AI coding agents on Windows

> Tabs in a sidebar, inside your terminal. Built for Windows 11 users who see
> those Mac terminal setups and get jealous.

TG is a TUI. It runs *inside* Windows Terminal, cmd or PowerShell and manages
several terminals at once, IDE style. Every tab is a normal shell, so you start
whichever AI you like (`claude`, `codex`, `gemini`, `copilot`…) and TG works out
what is running in each tab:

- **Workspaces**: the sidebar is a tree of project folders, with the agents working in each one underneath. Collapse a workspace with a click.
- **Split view**: up to 4 tabs at once, in any arrangement (four Claudes in a 2×2 grid, or Claude + Codex + Git Bash…). `Alt+S` adds a pane, `Alt+G` makes the grid, and you resize panes by dragging the dividers. The marks ① to ④ show which tab is in which pane.
- **IDE layout**: activity bar, sidebar, closable editor-style tabs, a header on each pane, and a status bar with the git branch, agents working or waiting, and cost.
- **Explorer**: the files of the current workspace (`Alt+E`). Click a file to type its path at the prompt of the active tab.
- **Command palette**: `Alt+Shift+P` searches every command and open tab.
- **Numbered tab strip** with the tabs of the current workspace, and pane headers showing the agent, status, model and folder.
- **Tab cards**: every tab is a small rounded card with the agent's logo, its name and model, a × to close it, and where it runs: `my-project` at the workspace root, `my-project/`**`src/api`** in a subfolder. The active card is highlighted, the others stay quiet.
- **Real agent logos**: the Claude Code crab, Codex, Gemini, Copilot, Cursor, OpenCode, Qwen, Amp, Grok, Antigravity and Goose, drawn as images in Windows Terminal 1.22+ (Sixel graphics). Other terminals get Unicode icons instead (✻ Claude Code, ⬡ Codex, ✦ Gemini…). Plain shells get their own icon.
- **Model and effort** of each agent (for example *Opus 5.5* and *high*, or *gpt-5-codex*).
- **Status**: ⠹ working, **?** needs your approval (the agent stopped to ask you something), ● done (finished while you were in another tab). Idle tabs stay quiet.
- **Notifications**: a Windows notification when an agent finishes or needs your approval while you're in another tab or another window. In Windows Terminal the taskbar icon also spins while agents work and turns yellow when one is waiting for you.
- **Cost and tokens** of Claude Code sessions: estimated cost per tab and in total, context size and tokens used.
- **Themes**: TG, Catppuccin Mocha, Dracula, Tokyo Night, Nord, Gruvbox Dark and Rosé Pine (`Alt+Shift+T`).
- **Real terminals**: every tab is a Windows ConPTY and keeps running in the background.
- **Restore**: `tg -r` reopens your last tabs and folders.
- Mouse support, scrollback, bracketed paste, focus events, truecolor.

## Install

Open **PowerShell** and run:

```powershell
irm https://raw.githubusercontent.com/felipewenderwq/tg/main/install.ps1 | iex
```

The installer checks for Node.js 20+ and installs it with `winget` if needed, then installs the `tg` command.
It doesn't need admin rights and doesn't change your execution policy.
Windows Terminal is recommended.

<details>
<summary>Manual install / uninstall</summary>

```powershell
git clone https://github.com/felipewenderwq/tg.git
cd tg
npm install
npm link            # makes the `tg` command available everywhere
```

Uninstall with `npm uninstall -g tg-terminal`.
</details>

## Usage

```powershell
tg                 # open TG with a shell tab in the current folder
tg C:\code\api     # start in another folder
tg -s cmd          # pick the shell (pwsh, powershell, cmd, bash, wsl)
tg -r              # restore the previous tabs
tg -t dracula      # pick a color theme
tg --help
```

| Shortcut | Action |
| --- | --- |
| `Alt+N` | New tab in the current workspace |
| `Alt+Shift+N` | New workspace (pick a folder) |
| `Alt+↑` / `Alt+↓` (or `Ctrl+PgUp/PgDn`) | Previous / next tab |
| `Alt+1` … `Alt+9` | Jump to tab N |
| `Alt+Shift+↑/↓` | Move tab |
| `Alt+R` | Rename tab |
| `Alt+W` | Close tab |
| `Alt+Shift+P` | Command palette: search commands and tabs |
| `Alt+S` | Split: add a pane with a new shell or an open tab (←→ side by side / stacked), pick a layout, or unsplit |
| `Alt+G` | Split in a 2×2 grid (uses the open tabs of the workspace, then new shells) |
| `Alt+O` | Focus the next pane (or click it) |
| `Alt+Z` | Maximize the focused pane / show all panes |
| Drag a divider | Resize the panes (stacked panes: drag the lower header) |
| `Alt+B` | Toggle sidebar |
| `Alt+E` | Switch the sidebar between Explorer and Workspaces |
| `Alt+Shift+T` | Pick a color theme (live preview) |
| `Shift+PgUp/PgDn`, mouse wheel | Scrollback |
| `Shift+drag` | Native text selection (Windows Terminal) |
| `F1` | Help |
| `Alt+Q` | Quit |

Shortcuts use `Alt` so they don't clash with the agents' own keys (`Ctrl+C`, `Ctrl+T`, `Shift+Tab`, `Alt+P`…).

## How detection works

TG only reads. It never changes any agent's settings.

1. **Which agent?** A small background watcher reads the Windows process table. When a known CLI runs under a tab's shell, TG matches it by executable name (`claude.exe`, `codex.exe`…) or, for Node/Python CLIs, by command line (`@openai/codex`, `@google/gemini-cli`…).
2. **Model and effort**, from the most precise source available:
   - Claude Code: the session transcript (`~/.claude/projects/…/<session>.jsonl`), the welcome banner, the live `/effort` hint, then `~/.claude/settings.json`.
   - Other agents: `--model` / `-m` flags, what the agent shows on screen, then its config (`~/.codex/config.toml`, `~/.gemini/settings.json`).
3. **Status**: an agent is *waiting for you* when its approval prompt is on screen ("Do you want to proceed?", "Would you like to run…", "Allow execution…", `[y/n]`…). Otherwise, Claude Code writes `busy` / `idle` to `~/.claude/sessions/<pid>.json`. For other agents TG looks for their "esc to interrupt" working indicator.

Want another agent? Add an entry to [`src/agents.js`](src/agents.js). It's one object with a name, an icon, a color and a match rule. For its logo, drop a PNG made for dark backgrounds at `assets/icons/<id>.png`. PRs welcome!

## Cost estimate

For Claude Code, TG adds up the `usage` of every response in the session transcript (subagents included) and prices it at Anthropic's API list prices, including cache reads, 5-minute and 1-hour cache writes, and fast mode. On a Pro or Max subscription you don't pay per token, so read it as *what this would cost on the API*. It shows in the header (`~$0.42 · 45k ctx · 1.2M tok`), on each tab's card, and as a total in the sidebar and the status bar.

## Config

Optional `~/.tg/config.json`:

```json
{
  "theme": "tg",
  "notifications": true,
  "taskbarProgress": true,
  "showCost": true,
  "sidebarWidth": 36,
  "icons": "auto",
  "shell": "pwsh",
  "bell": false
}
```

- `theme`: `tg`, `catppuccin`, `dracula`, `tokyonight`, `nord`, `gruvbox` or `rosepine`. `Alt+Shift+T` saves your pick here.
- `notifications`: Windows notification when an agent finishes or needs you while you aren't looking at it.
- `taskbarProgress`: Windows Terminal taskbar progress while agents work (yellow while one is waiting).
- `showCost`: estimated cost and tokens of Claude Code sessions.
- `icons`: `auto` shows the agents' logos as images when the terminal supports Sixel, `images` always, `text` never (Unicode icons). Logos: [LobeHub Icons](https://github.com/lobehub/lobe-icons), see `assets/icons`.
- `bell`: also beep on those events.

## Development

```powershell
npm test                 # unit tests
node test/e2e.js -s cmd  # runs TG inside a pseudo-terminal and prints screen snapshots
```

| File | Role |
| --- | --- |
| `src/app.js` | layout, shortcuts, mouse, polling |
| `src/split.js` | split layout: tree of up to 4 panes |
| `src/files.js` | Explorer file tree, git branch |
| `src/tab.js` | one tab = ConPTY (`@lydell/node-pty`) + headless xterm emulator |
| `src/agents.js` | known agents: icons, colors, matching |
| `src/procs.js` | background process watcher |
| `src/claude.js` | Claude Code session/transcript reader |
| `src/usage.js` | token usage and cost estimate from transcripts |
| `src/notify.js` | Windows toasts and taskbar progress |
| `src/theme.js` | color themes |
| `src/canvas.js` | cell grid; only changed rows are redrawn |
| `src/sixel.js` | agent logos: PNG decoding and Sixel images |
| `assets/icons/` | agent logos ([LobeHub Icons](https://github.com/lobehub/lobe-icons), MIT) |
| `src/input.js` | keyboard / mouse / paste parser |
| `src/dialogs.js` | new workspace, split, command palette, rename, confirm, help, theme picker |

## License

MIT
