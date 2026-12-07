# Herdr Chat

English | [繁體中文](README.zh-TW.md)

Chat with coding agents running in [Herdr](https://github.com/herdrdev/herdr-app) from the VS Code secondary sidebar. Browse your project's worktrees, switch between agent panes, read conversations and terminal output, and manage agent launch settings.

Herdr Core runs terminals. The Herdr desktop app arranges them in spaces, tabs, and panes. Herdr Chat provides a VS Code interface to those resources, with additional features for task collaboration and saving selected messages locally. Claude-mem is an optional integration.

## Features

- **Agent conversations:** view the agent’s live, read-only terminal mirror. Use the composer and confirmation options to interact with the agent.
- **Space navigation:** browse tasks by Herdr space and operate agents from different projects in the same sidebar.
- **Pane controls:** switch agents, inspect terminal output, focus a pane in Herdr, and rename or close tabs and panes.
- **Message composition:** attach files, drop files, paste images, use `@` file completion, and browse `/` commands and local skills.
- **Agent settings:** customize launch presets, model IDs, effort values, and startup arguments at user or workspace scope.
- **Agent session hooks:** optionally enable native transcripts and tracked collaboration for Claude Code and Codex.
- **Local skills:** browse supported local skill directories and open the original `SKILL.md` files.
- **Display language:** automatically follow VS Code's English or Traditional Chinese display language.

[Task collaboration](#task-collaboration) and [memory saving](#saving-memories) are additional workflows. Choosing a planner is only needed when enabling collaboration for a tab.

## Requirements

| Component | Requirement |
| --- | --- |
| VS Code | Version 1.105 or later within the supported VS Code engine range. |
| Herdr Core | Install `hc` on the machine running the VS Code extension host. Verified with `hc 0.1.22` on macOS. |
| Herdr desktop app | Use `herdr-app 0.1.18` for spaces, tabs, and pane controls. Terminal access also works while the app is closed. |
| Project | An open Git repository for worktree management and project settings. Existing Herdr spaces can open from any VS Code window. |
| Agent CLIs | Install and authenticate the agents you want to use separately. |
| Collaboration CLI | Node.js 20+ available in the agent's environment when using the extension's collaboration workflow. |
| Claude-mem (optional) | Only needed when explicitly saving to an external worker. Local memory needs no additional service. |

For development and tests, use **Node.js 24**, the version used to validate this repository. The test command uses `--experimental-strip-types`; Node.js 20 is sufficient for the bundled collaboration CLI, but not for the test suite.

## Installation

Download the `.vsix` from [GitHub Releases](https://github.com/sugky7302/herdr-chat/releases). In VS Code, run **Extensions: Install from VSIX…** and select the downloaded file. Installing a prebuilt VSIX does not require the development tools listed below. For building from source, see [Development](#development).

Then:

1. Install [Herdr Core](https://github.com/herdrdev/herdr-core). Open the [Herdr desktop app](https://github.com/herdrdev/herdr-app) if you want to arrange or focus desktop panes.
2. Open your Git repository in VS Code.
3. Open the **herdr** view in the secondary sidebar.
4. Open **Herdr spaces**. Expand a space to view its tasks or create a task there. Terminals outside a space appear under their checkout.
5. Open a task and select an existing agent pane or add one. Complete the agent's own authentication and initial prompts in its terminal.

Set `herdr.coreExecutable` or `herdr.appExecutable` if VS Code cannot find `hc` or `herdr-app`. For a custom Core endpoint, use `herdr.coreSession` or `herdr.coreSocketPath`.

## Working with Herdr

A desktop space contains tabs. A tab contains terminal panes. Core can also run terminals outside the desktop layout.

The Space list shows projects on the connected Herdr Core. Open a task from any space to use its **Chat**, **Collaboration**, and **Memory** views. The worktree menu still manages the Git project open in VS Code. The extension's task records group collaboration and memory references by tab.

### Chat controls

| Action | Control |
| --- | --- |
| Open a conversation in the editor | Select **Open conversation in editor** in the agent toolbar. Selecting it again reveals the same editor tab. |
| Send a message | Press Enter or select Send to submit directly to Herdr, including while the agent is working. Use Shift+Enter for a new line. |
| Interrupt a working agent | Esc when the completion menu is closed, or the interrupt control. |
| Find a project file | Type `@`. |
| Find an agent command or local skill | Type `/`. Codex skill selections insert their native `$skill-name` invocation. |
| Attach content | Use the attachment button, drop files, or paste an image. Hold Shift when dragging from the VS Code Explorer. |

Model and effort switching depends on the configured preset and the agent CLI. Presets can use slash-command templates or Codex's interactive model menu. Changes apply before the next message is delivered.

Context and usage information appears when the agent exposes data the extension can read. To enable the additional Claude usage display, run **herdr: Enable Claude Usage Display**. This explicitly installs a wrapper around Claude's existing `statusLine`, with a backup and a corresponding **herdr: Disable Claude Usage Display** restore command. The current wrapper requires a POSIX shell.

## Settings

Open the **gear button** in the view title or run **herdr: Settings**. The settings page remains available when Herdr is disconnected.

### Agents and models

Configure which presets appear when creating agents. Each preset uses either a native Herdr `kind` or a custom shell `command`.

You can edit:

- The preset ID, display name, and whether it is included in creation menus.
- Model IDs, effort values, and their defaults.
- Startup arguments and model/effort argument templates.
- Conversation-time switching commands and additional slash commands.

Disabling a preset removes it from new-agent and automatic-collaborator choices. Existing panes remain available. User and workspace settings are supported; in a multi-folder workspace, project settings use the current project's folder scope. `herdr.agentDefaults` takes precedence over the defaults within a preset.

**Review bundled presets for your operating system, CLI version, and account.** They include example model lists. The Pi example models use the DeepSeek provider; adjust them to match `pi --list-models`. Model IDs, effort levels, and custom commands are configurable, and their presence in a menu does not guarantee availability.

The catalog lists known CLI presets and links to their setup instructions. Install and authenticate the CLIs you plan to use.

### Agent session hooks

The optional `SessionStart` hook records an exact agent session and transcript path for Herdr Chat. See [session hook setup](docs/repository/herdr-core-migration/SESSION-HOOKS.md) for Codex and Claude Code.

### Local skills

The Skills page shows metadata, agent, scope, path, and invocation for skill files found in supported local directories. You can search, filter, refresh, and open a `SKILL.md` file.

| Agent | Project directories | User directories |
| --- | --- | --- |
| Claude Code | `.claude/skills` | `$CLAUDE_CONFIG_DIR/skills`, defaulting to `~/.claude/skills`. |
| Codex | `.agents/skills` | `~/.agents/skills` and the compatible `$CODEX_HOME/skills` location, defaulting to `~/.codex/skills`. |
| Antigravity CLI | `.agents/skills` and the legacy `.agent/skills` location | `~/.gemini/config/skills`, `~/.gemini/antigravity-cli/skills`, and `~/.gemini/skills`. |

Codex's `/etc/codex/skills` directory is also scanned. Project discovery uses the selected checkout's root. Plugins, managed configuration, account-synced skills, and extra directories may supply additional skills.

This is a local file inventory. Each agent's runtime decides which skills it loads and uses; the extension does not install, remove, or universally enable skills.

To display the operating skill bundled with your Core version, run the following command. [Herdr Core agent guide](https://github.com/herdrdev/herdr-core#agents-run-agents)

```sh
hc --skill
```

### Connection

Inspect the Herdr Core and desktop connections, core session and socket path, collaboration Node.js command, local memory storage, and workspace trust state. The Claude-mem URL appears only when its optional integration is enabled. Use **Open VS Code settings** for the complete configuration editor.

## Additional workflows

### Task collaboration

Herdr Chat includes its own task-tracking workflow on top of Herdr. Enable it for a tab by selecting an agent and choosing the planner action. The selected agent receives the tab-specific collaboration entry; you can also copy that entry from the Collaboration view.

The extension records delegation targets, prompts, request IDs, reports, questions, and events. Select a related pane to inspect its progress.

The entry uses the bundled `dist/herdr-collab.cjs` CLI:

| Command | Purpose |
| --- | --- |
| `status` | Inspect the current task, requests, and participating panes. |
| `spawn PRESET_ID` | Create an agent in the same task tab using an enabled native-kind preset. |
| `delegate PANE_ID "task" --wait --timeout 180000` | Send work and wait for its explicit report. |
| `wait REQUEST_ID --timeout 180000` | Continue waiting for an existing request. |
| `report REQUEST_ID --revision N --status completed --text "result"` | Report completion, a failure, or a need for input. |
| `answer REQUEST_ID "reply" --wait` | Answer a clarification request and continue the same work. |
| `accept HANDOFF_ID` | Confirm that the designated successor accepts a planner handoff. |

Use the **complete entry copied from the UI**, including its connection, task, and generation arguments. The table shows command suffixes, not standalone shell commands. `--timeout` is in milliseconds, from 1 to 180000.

Herdr Chat uses `HC_TERMINAL_ID` and a verified agent session to identify the caller. The worker submits an explicit `completed`, `needs_input`, or `failed` report. Core status describes the current turn. If sending times out, keep the request ID and check its status.

Automatic creation requires an enabled native `kind` preset. Custom shell agents can be started manually. Tracked collaboration requires a verified agent session. Previous TUI tasks and local memories remain available in history.

See the [collaboration CLI](src/collaboration/cli.ts) and [service](src/collaboration/service.ts) for the full command and lifecycle rules.

### Manual planner handoff

A handoff captures a checkpoint from the saved goal, messages, requests, reports, memory references, readable conversation excerpts, and Git state. It does not require the current planner to produce another summary.

The previous planner is paused, existing workers continue their requests, and the designated successor must explicitly `accept` before it becomes the active planner. Reports arriving during the handoff are retained for the successor.

Handoff is user-initiated. Automatic quota-triggered failover and conversion between different agents' native sessions are not implemented.

### Saving memories

Open the action menu with the **/** button and choose **Bookmarks** to use the latest available user or assistant message. Edit the title and content to save an excerpt. Choose **Save locally** to keep it with the current task. This works without enabling task collaboration or installing Claude-mem.

Local memory uses the existing task history file in VS Code's extension storage directory. It survives extension reloads and keeps its title, content, and original source. The Memory view labels these records **Local memory**. Archived tasks remain read-only.

### Optional Claude-mem integration

To use an existing worker, enable `herdr.claudeMemEnabled` in VS Code's **User** settings. This setting defaults to `false`; an existing worker URL or settings file does not enable it automatically. The extension does not install or start a worker.

After enabling the integration, the memory editor offers a **Save destination** choice. Each new draft still defaults to **Local storage**. Explicitly choose **Claude-mem**, then **Save to Claude-mem**, to send the edited content and source metadata to that worker. The extension does not ask an agent to summarize it.

Only a valid saved memory ID confirms success. Failed saves retain the draft. If external delivery times out, check the worker before retrying. Disabling the integration hides external save controls and prevents new worker requests. Existing external references retain their IDs and saved content. Removing an external reference only removes it from this task; it does not delete the worker's record.

The Memory view lists this task's saved content. It does not browse the entire Claude-mem database or automatically inject memories into agent sessions. Ordinary chat, task collaboration, and local memory do not require Claude-mem.

### History and execution scope

- Closed task tabs retain their stored collaboration records and memory references as read-only history. They do not become resumable native panes.
- One extension host owns a workspace's collaboration data at a time.
- The collaboration bridge uses local loopback. Agents must be able to access its connection file and endpoint; there is no cross-machine collaboration service.
- Native transcript files must be accessible to the extension host. If they cannot be read, the view falls back to terminal output.
- Restarting the extension preserves recorded requests and events, but does not restore old wait connections or replay uncertain work.

## Configuration reference

| Setting | Default | Purpose |
| --- | --- | --- |
| `herdr.coreExecutable` | Auto | Path to `hc`. |
| `herdr.appExecutable` | Auto | Path to `herdr-app`. |
| `herdr.coreSession` | Auto | Override the default Core session. |
| `herdr.coreSocketPath` | Auto | Override the Core socket or named pipe endpoint. |
| `herdr.transcriptLines` | `400` | Terminal history lines to include when exporting a terminal transcript. |
| `herdr.agentPresets` | Bundled presets | Complete list of launch presets and model/effort options. |
| `herdr.agentDefaults` | `{}` | Project defaults keyed by preset ID, overriding preset model/effort defaults. |
| `herdr.collaborationNodePath` | `node` | Node.js 20+ executable used by agents for the collaboration CLI. Reload the window after changing it. |
| `herdr.claudeMemEnabled` | `false` | Enable the optional external save destination in User settings. Local storage remains the default. |
| `herdr.claudeMemUrl` | Empty | Override the worker URL when the optional integration is enabled. |
| `herdr.claudeMemSettingsPath` | Empty | Override the Claude-mem settings file; defaults to `~/.claude-mem/settings.json`. |

Only when explicitly saving to an enabled Claude-mem integration, connection discovery reuses the existing worker's settings and environment variables, including `CLAUDE_MEM_WORKER_URL`, `CLAUDE_MEM_WORKER_HOST`, and `CLAUDE_MEM_WORKER_PORT`. The explicit extension URL takes priority. Remote workers require HTTPS, or access through local port forwarding. See the [Claude-mem client](src/memory/claudeMem.ts) for connection and authentication handling.

## Display language

The interface reads `vscode.env.language` when the extension starts:

| VS Code display language | Herdr Chat interface |
| --- | --- |
| English | English |
| Traditional Chinese (`zh-tw`) | Traditional Chinese |
| Other languages without a translation | English fallback |

Use **Configure Display Language** in VS Code and follow its restart instructions to change the interface language. User messages, agent output, custom names, and saved memory content retain their original text.

## Development

Use Node.js 24 and install dependencies with `npm ci`.

```sh
npm run typecheck
npm run build
npm test
npm run package
```

Run the build before packaging; the package script does not build automatically. Use `npm run watch` for continuous builds and `node dist/herdr-collab.cjs --help` for the collaboration CLI reference.

Automated checks cover configuration scopes, integration contracts, skill discovery, collaboration and handoff state, local transports, memory receipts, and webview behavior including drafts, direct delivery, IME input, and terminal subscriptions. Tests use fixtures and mock services; they do not establish end-to-end compatibility with every Herdr, agent, or VS Code installation.

Runtime translations live in [src/l10n.ts](src/l10n.ts) and [src/l10n/](src/l10n/). Static command and configuration text uses [package.nls.json](package.nls.json) and [package.nls.zh-tw.json](package.nls.zh-tw.json). Add translations and matching tests when introducing interface text.

## Further reading

- [繁體中文 README](README.zh-TW.md)
- [Changelog](CHANGELOG.md)
- [Herdr documentation](https://github.com/herdrdev/herdr-app)
- [Herdr Core protocol](https://github.com/herdrdev/herdr-core/blob/v0.1.22/schema/README.md)
- [License file](LICENSE)
