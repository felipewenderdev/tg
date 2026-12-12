# TG: a terminal manager for AI coding agents on Windows

> Tabs in a sidebar, inside your terminal. Built for Windows 11 users who see
> those Mac terminal setups and get jealous.

TG is a TUI. It runs *inside* Windows Terminal, cmd or PowerShell and manages
several terminals at once, IDE style. Every tab is a normal shell, so you start
whichever AI you like (`claude`, `codex`, `gemini`, `copilot`…) and TG works out
what is running in each tab:

- **Workspaces**: the sidebar is a tree of project folders, with the agents working in each one underneath. Collapse a workspace with a click.
- **Numbered tab strip** with the tabs of the current workspace, and a header showing the workspace, agent, model and status.
- **Agent icon per tab**: ✻ Claude Code, ⬡ Codex, ✦ Gemini, ◉ Copilot, ⬢ Cursor Agent, ◧ OpenCode, ✧ Qwen Code, ϟ Amp, ◆ Aider, ◭ Goose. Plain shells get their own icon.
- **Model and effort** of each agent (for example *Opus 5.5 · low* or *gpt-5-codex · high*).
- **Status**: ⠹ working, ● done (finished while you were in another tab). Idle tabs stay quiet.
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
| `Alt+B` | Toggle sidebar |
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
3. **Status**: Claude Code writes `busy` / `idle` to `~/.claude/sessions/<pid>.json`. For other agents TG looks for their "esc to interrupt" working indicator.

Want another agent? Add an entry to [`src/agents.js`](src/agents.js). It's one object with a name, an icon, a color and a match rule. PRs welcome!

## Config

Optional `~/.tg/config.json`:

```json
{
  "sidebarWidth": 32,
  "shell": "pwsh",
  "bell": false
}
```

## Development

```powershell
npm test                 # unit tests
node test/e2e.js -s cmd  # runs TG inside a pseudo-terminal and prints screen snapshots
```

| File | Role |
| --- | --- |
| `src/app.js` | layout, shortcuts, mouse, polling |
| `src/tab.js` | one tab = ConPTY (`@lydell/node-pty`) + headless xterm emulator |
| `src/agents.js` | known agents: icons, colors, matching |
| `src/procs.js` | background process watcher |
| `src/claude.js` | Claude Code session/transcript reader |
| `src/canvas.js` | cell grid; only changed rows are redrawn |
| `src/input.js` | keyboard / mouse / paste parser |
| `src/dialogs.js` | new tab, rename, confirm, help |

## License

MIT
