import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { t } from '../l10n.ts';
import { HerdrClient, HerdrError, resolveExecutable } from './client.ts';
import { HerdrDesktop, desktopMatches, readDesktopDocument, type DesktopSpace, type DesktopTerminal } from './desktop.ts';
import { readAgentSession, sessionRegistryPath } from './sessions.ts';
import type { AgentSession, AgentStatus, PaneInfo, Snapshot, TabInfo } from './types.ts';
import { addWorktree, listWorktrees } from './worktrees.ts';

interface RuntimeOptions {
  executable?: string;
  session?: string;
  socket?: string;
  appExecutable?: string;
}

interface CoreTerminal {
  address: string;
  name?: string | null;
  cwd: string;
  argv: string[];
  labels: Record<string, string>;
  created_ms?: number;
  pid?: number | null;
  foreground?: { pid: number; name: string; argv?: string[]; cwd: string } | null;
  status?: { app?: string; state: string; title?: string } | null;
  title?: string;
  state: string;
}

interface ExpectedAgent {
  expectedInstance?: string;
  expectedSession?: Pick<AgentSession, 'kind' | 'value'>;
}

interface SendOptions extends ExpectedAgent {
  wait?: boolean;
  timeoutMs?: number;
  idleOnly?: boolean;
}

interface LaunchOptions {
  cwd: string;
  label?: string;
  tabId?: string;
  args?: string[];
  line?: string;
  agent?: string;
}

interface DesktopTabTarget {
  id: string;
  spaceId: string;
}

const shellNames = new Set(['sh', 'bash', 'zsh', 'fish', 'dash', 'ksh', 'tcsh', 'nu', 'pwsh', 'powershell', 'cmd']);
const agentAliases = new Map([
  ['claude-code', 'claude'], ['codex-cli', 'codex'], ['antigravity', 'agy'],
  ['antigravity-cli', 'agy'], ['dsh', 'dsh-tui'],
]);
const reportedStates = new Set(['idle', 'working', 'blocked', 'done', 'error']);

function key(core: string, kind: 'terminal' | 'tab' | 'worktree', value: string): string {
  return `core:${encodeURIComponent(core)}:${kind}:${encodeURIComponent(value)}`;
}

function terminalTarget(paneId: string): { address: string; core: string } {
  const match = /^core:([^:]+):terminal:([^:]+)$/.exec(paneId);
  if (!match) throw new HerdrError('not_found', t('This terminal does not belong to the active Herdr Core.'));
  return { core: decodeURIComponent(match[1]), address: decodeURIComponent(match[2]) };
}

function checkoutFor(cwd: string, roots: string[]): string | undefined {
  return roots.find((root) => {
    const relative = path.relative(root, cwd);
    return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`);
  }) ?? (roots.length === 0 ? path.resolve(cwd) : undefined);
}

function terminalInstance(terminal: CoreTerminal): string | undefined {
  if (!terminal.pid || !terminal.foreground?.pid || terminal.created_ms === undefined) return undefined;
  return `${terminal.created_ms}:${terminal.pid}:${terminal.foreground.pid}`;
}

function isShellProgram(name: string | undefined): boolean {
  return Boolean(name && shellNames.has(path.basename(name).replace(/^-|\.exe$/gi, '').toLowerCase()));
}

function agentFor(terminal: CoreTerminal): string | undefined {
  const process = terminal.foreground?.name;
  if (terminal.status?.app) return agentAliases.get(terminal.status.app) ?? terminal.status.app;
  if (isShellProgram(process)) return undefined;
  const presetKind = terminal.labels['herdr-chat.agent'];
  if (presetKind) return agentAliases.get(presetKind) ?? presetKind;
  const name = process || terminal.argv[0];
  if (!name || isShellProgram(name)) return undefined;
  const command = path.basename(name).toLowerCase();
  return agentAliases.get(command) ?? (['claude', 'codex', 'agy', 'dsh-tui', 'gemini', 'pi', 'opencode'].includes(command) ? command : undefined);
}

function runtimeStatus(value: string | undefined): AgentStatus {
  return value && reportedStates.has(value) ? value as AgentStatus : 'unknown';
}

function statusOf(panes: PaneInfo[]): AgentStatus | undefined {
  return (['blocked', 'working', 'error', 'done', 'idle', 'unknown'] as const)
    .find((status) => panes.some((pane) => pane.agent_status === status && !pane.shell));
}

function findDesktopTerminal(terminals: DesktopTerminal[], address: string): DesktopTerminal | undefined {
  for (const terminal of terminals) {
    if (terminal?.terminal === address && typeof terminal.pane === 'string' && terminal.pane) return terminal;
    const child = Array.isArray(terminal?.sub_agents) ? findDesktopTerminal(terminal.sub_agents, address) : undefined;
    if (child) return child;
  }
}

/** Projects core terminals onto the extension's existing worktree and tab view. */
export class HerdrRuntime {
  private core: HerdrClient;
  private app: HerdrDesktop;
  private subscriptions = new Map<() => void, { dispose(): void }>();
  private roots: string[] = [];
  private coreReady = false;
  private coreVersion?: string;
  private desktopConnected = false;
  private desktopVerified = false;
  private spaces: DesktopSpace[] = [];
  private desktopTabs = new Map<string, DesktopTabTarget>();
  private desktopPanes = new Map<string, string>();
  private grouping = new Map<string, { space: string; tab: string }>();
  private tabs = new Map<string, TabInfo>();
  private panesByTab = new Map<string, PaneInfo[]>();

  constructor(private options: RuntimeOptions = {}) {
    this.core = new HerdrClient(options);
    this.app = new HerdrDesktop(options.appExecutable);
  }

  get diagnostics() {
    return {
      connected: this.coreReady, desktopConnected: this.desktopConnected, desktopVerified: this.desktopVerified,
      coreVersion: this.coreVersion, executable: resolveExecutable(this.options.executable, 'hc'),
      appExecutable: resolveExecutable(this.options.appExecutable, 'herdr-app'),
      session: this.options.session || process.env.HC_SESSION, socket: this.options.socket || process.env.HC_SOCKET,
    };
  }

  configure(options: RuntimeOptions): void {
    this.core.dispose();
    for (const subscription of this.subscriptions.values()) subscription.dispose();
    this.options = options;
    this.core = new HerdrClient(options);
    this.app = new HerdrDesktop(options.appExecutable);
    this.coreReady = this.desktopConnected = this.desktopVerified = false;
    this.coreVersion = undefined;
    this.spaces = [];
    this.desktopTabs.clear();
    this.desktopPanes.clear();
    this.grouping.clear();
    this.tabs.clear();
    this.panesByTab.clear();
    for (const callback of this.subscriptions.keys()) this.subscriptions.set(callback, this.core.events(callback));
  }

  events(callback: () => void): { dispose(): void } {
    this.subscriptions.set(callback, this.core.events(callback));
    return { dispose: () => { this.subscriptions.get(callback)?.dispose(); this.subscriptions.delete(callback); } };
  }

  dispose(): void {
    for (const subscription of this.subscriptions.values()) subscription.dispose();
    this.subscriptions.clear();
    this.core.dispose();
  }

  worktrees = listWorktrees;
  createWorktree = addWorktree;

  async snapshot(checkoutPaths?: string[]): Promise<Snapshot> {
    if (checkoutPaths) this.roots = [...new Set(checkoutPaths.map((cwd) => path.resolve(cwd)))].sort((a, b) => b.length - a.length);
    const roots = this.roots;
    const transport = this.core;
    const desktop = this.app;
    const layout = desktop.layout();
    try {
      const identity = await transport.identify();
      const core = identity.core.id;
      const [list, doc, visible] = await Promise.all([
        transport.request<{ terminals: CoreTerminal[] }>('terminal.list', {}, 6000, core),
        transport.request<{ value: unknown }>('doc.get', { name: 'herdr-app' }, 4000, core)
          .then((response) => readDesktopDocument(response.value)).catch(() => null),
        layout,
      ]);
      const verified = Boolean(visible && doc && desktopMatches(visible, doc));
      const spaces = verified ? visible! : doc ?? [];
      const result = await this.project(transport, core, list.terminals, roots, spaces, verified);
      if (transport !== this.core) throw new HerdrError('connection', t('The Herdr Core connection changed.'));
      this.coreReady = true;
      this.desktopConnected = visible !== null;
      this.desktopVerified = verified;
      this.coreVersion = identity.version;
      return result;
    } catch (error) {
      if (transport === this.core) this.coreReady = this.desktopVerified = false;
      throw error;
    }
  }

  private async project(transport: HerdrClient, core: string, terminals: CoreTerminal[], roots: string[], spaces: DesktopSpace[], verified: boolean): Promise<Snapshot> {
    const snapshot: Snapshot = { workspaces: [], tabs: [], panes: [], agents: [], desktop_authoritative: verified, desktop_tab_ids: [] };
    const workspaces = new Map<string, Snapshot['workspaces'][number]>();
    const tabs = new Map<string, TabInfo>();
    const desktopTabs = new Map<string, DesktopTabTarget>();
    const desktopPanes = new Map<string, string>();
    const grouping = new Map<string, { space: string; tab: string }>();
    const layoutTerminals = new Map<string, { space: DesktopSpace; tabId: string; display: DesktopTerminal }>();
    const panesByTab = new Map<string, PaneInfo[]>();

    const workspaceFor = (cwd: string, label = path.basename(cwd), focused = false) => {
      const id = key(core, 'worktree', cwd);
      if (!workspaces.has(id)) workspaces.set(id, { workspace_id: id, label, cwd, number: workspaces.size + 1, focused });
      return workspaces.get(id)!;
    };
    for (const space of [...spaces].sort((a, b) => Number(Boolean(b.active)) - Number(Boolean(a.active)))) {
      const root = checkoutFor(space.folder, roots);
      if (!root) continue;
      const workspace = workspaceFor(root, space.name || path.basename(root), Boolean(space.active));
      workspace.desktop = true;
      for (const tab of space.tabs) {
        if (typeof tab?.id !== 'string' || !Array.isArray(tab.terminals)) continue;
        const id = key(core, 'tab', tab.id);
        const focused = Boolean(tab.active && space.active);
        if (focused) workspace.active_tab_id = id;
        tabs.set(id, { tab_id: id, workspace_id: workspace.workspace_id, label: tab.name || path.basename(root), number: tabs.size + 1, focused });
        grouping.set(id, { space: space.id, tab: tab.id });
        if (verified) {
          desktopTabs.set(id, { id: tab.id, spaceId: space.id });
          snapshot.desktop_tab_ids!.push(id);
        }
        // Only visible leaf terminals are used as desktop pane targets.
        for (const terminal of tab.terminals) {
          if (typeof terminal?.terminal === 'string') layoutTerminals.set(terminal.terminal, { space, tabId: id, display: terminal });
        }
      }
    }
    for (const root of roots) workspaceFor(root);

    const candidates = await Promise.all(terminals.map(async (terminal) => {
      if (!/^t[0-9a-z]+$/i.test(terminal.address) || terminal.state !== 'live' || !terminal.cwd) return undefined;
      const placement = layoutTerminals.get(terminal.address);
      const labeledSpace = spaces.find((space) => space.id === terminal.labels['herdr.space']);
      const layoutFolder = placement?.space.folder ?? labeledSpace?.folder;
      const root = (layoutFolder && checkoutFor(layoutFolder, roots)) || checkoutFor(terminal.cwd, roots);
      if (!root) return undefined;
      const agent = agentFor(terminal);
      const session = await this.sessionFor(core, terminal, agent);
      return { terminal, placement, root, agent: agent ?? session?.agent, session };
    }));
    for (const candidate of candidates) {
      if (!candidate) continue;
      const { terminal, placement, root, agent, session } = candidate;
      const workspace = workspaceFor(root);
      const spaceLabel = terminal.labels['herdr.space'];
      const tabLabel = terminal.labels['herdr.tab'];
      const localTab = terminal.labels['herdr-chat.tab-id'] || `standalone:${terminal.address}`;
      const tabId = placement?.tabId ?? key(core, 'tab', spaceLabel && tabLabel ? tabLabel : localTab);
      if (spaceLabel && tabLabel && !grouping.has(tabId)) grouping.set(tabId, { space: spaceLabel, tab: tabLabel });
      if (!tabs.has(tabId)) {
        tabs.set(tabId, {
          tab_id: tabId, workspace_id: workspace.workspace_id,
          label: terminal.labels['herdr-chat.tab-name'] || terminal.name || terminal.title || terminal.address,
          focused: false, number: tabs.size + 1,
        });
      }
      const paneId = key(core, 'terminal', terminal.address);
      const tab = tabs.get(tabId)!;
      if (verified && placement?.display.pane) desktopPanes.set(paneId, placement.display.pane);
      const pane: PaneInfo = {
        pane_id: paneId, terminal_id: terminal.address, core_id: core, instance_id: terminalInstance(terminal),
        workspace_id: tab.workspace_id, tab_id: tabId, focused: false, cwd: terminal.cwd, foreground_cwd: terminal.foreground?.cwd,
        agent, agent_session: session, agent_status: runtimeStatus(terminal.status?.state),
        shell: !agent && !terminal.status && isShellProgram(terminal.foreground?.name),
        name: terminal.name || placement?.display.name, label: placement?.display.name || terminal.labels['herdr-chat.name'],
        title: terminal.status?.title || terminal.title,
      };
      snapshot.panes.push(pane);
      if (pane.agent) snapshot.agents.push(pane);
      if (!panesByTab.has(tabId)) panesByTab.set(tabId, []);
      panesByTab.get(tabId)!.push(pane);
    }
    snapshot.workspaces = [...workspaces.values()];
    snapshot.tabs = [...tabs.values()];
    for (const tab of snapshot.tabs) tab.agent_status = statusOf(panesByTab.get(tab.tab_id) ?? []);
    if (transport !== this.core) throw new HerdrError('connection', t('The Herdr Core connection changed.'));
    this.spaces = spaces;
    this.desktopTabs = desktopTabs;
    this.desktopPanes = desktopPanes;
    this.grouping = grouping;
    this.tabs = tabs;
    this.panesByTab = panesByTab;
    return snapshot;
  }

  async launch(options: LaunchOptions): Promise<string> {
    const transport = this.core;
    await this.snapshot();
    const core = (await transport.identify()).core.id;
    const cwd = path.resolve(options.cwd);
    const labels: Record<string, string> = {};
    const grouping = options.tabId ? this.grouping.get(options.tabId) : undefined;
    const space = options.tabId ? grouping?.space : this.spaces.find((candidate) => path.resolve(candidate.folder) === cwd)?.id;
    if (options.tabId) {
      const tab = this.tabs.get(options.tabId);
      if (!tab || tab.workspace_id !== key(core, 'worktree', cwd)) throw new HerdrError('not_found', t('The requested tab is outside this worktree.'));
    }
    if (space) {
      labels['herdr.space'] = space;
      labels['herdr.tab'] = grouping?.tab ?? `herdr-chat-${randomUUID()}`;
    } else {
      labels['herdr-chat.tab-id'] = options.tabId
        ? decodeURIComponent(options.tabId.slice(key(core, 'tab', '').length))
        : `herdr-chat-${randomUUID()}`;
    }
    if (options.agent) labels['herdr-chat.agent'] = options.agent;
    if (options.label) labels['herdr-chat.tab-name'] = options.label;
    const terminal = await transport.request<CoreTerminal>('terminal.run', {
      cwd, labels, wait: false, no_parent: true, keep: Boolean(space),
      ...(options.args ? { argv: options.args } : {}),
      ...(options.line ? { line: options.line } : {}),
    }, 45_000, core);
    return key(core, 'terminal', terminal.address);
  }

  async createWorkspace(cwd: string, label: string): Promise<void> {
    await this.app.command('space.new', { folder: cwd, machine: '', name: label, focus: false });
  }

  async focusTab(id: string): Promise<void> { await this.tabCommand(id, 'tab.select'); }
  async renameTab(id: string, name: string): Promise<void> {
    await this.snapshot();
    if (this.desktopTabs.has(id)) return this.tabCommand(id, 'tab.rename', { name }, false);
    const panes = this.panesByTab.get(id);
    if (!panes?.length || this.grouping.has(id)) throw this.noDesktopTarget();
    for (const pane of panes) {
      const target = terminalTarget(pane.pane_id);
      await this.core.request('terminal.label', { terminal: target.address, labels: { 'herdr-chat.tab-name': name } }, 8000, target.core);
    }
  }

  async closeTab(id: string): Promise<void> {
    await this.snapshot();
    if (this.desktopTabs.has(id)) return this.tabCommand(id, 'tab.close', { confirmed: true }, false);
    const panes = this.panesByTab.get(id);
    if (!panes?.length || this.grouping.has(id)) throw this.noDesktopTarget();
    const targets = panes.map((pane) => terminalTarget(pane.pane_id));
    for (const target of targets) {
      await this.core.request('terminal.kill', { terminal: target.address }, 8000, target.core);
    }
  }

  async focusPane(id: string): Promise<void> {
    await this.snapshot();
    const pane = this.desktopPanes.get(id);
    if (pane) { await this.app.command('pane.focus', { pane }); return; }
    const { address, core } = terminalTarget(id);
    if (core !== (await this.core.identify()).core.id) throw this.noDesktopTarget();
    const visible = this.desktopVerified && this.spaces.some((space) => space.tabs.some((tab) => findDesktopTerminal(tab.terminals, address)));
    if (!visible) throw this.noDesktopTarget();
    await this.app.command('agent.focus', { terminal: address });
  }

  async renamePane(id: string, name: string): Promise<void> {
    await this.snapshot();
    const pane = this.desktopPanes.get(id);
    if (pane) { await this.app.command('pane.rename', { pane, name }); return; }
    const target = terminalTarget(id);
    const terminal = await this.getTerminal(id);
    if (terminal.labels['herdr.space']) throw this.noDesktopTarget();
    await this.core.request('terminal.label', { terminal: target.address, labels: { 'herdr-chat.name': name } }, 8000, target.core);
  }

  async closePane(id: string): Promise<void> {
    await this.snapshot();
    const pane = this.desktopPanes.get(id);
    if (pane) { await this.app.command('pane.close', { pane }); return; }
    const target = terminalTarget(id);
    const terminal = await this.getTerminal(id);
    if (terminal.labels['herdr.space']) throw this.noDesktopTarget();
    await this.core.request('terminal.kill', { terminal: target.address }, 8000, target.core);
  }

  async foregroundPid(id: string): Promise<number | undefined> { return (await this.getTerminal(id)).foreground?.pid; }

  async readScreen(id: string, lines = 0): Promise<string> {
    const target = terminalTarget(id);
    const result = await this.core.request<{ text: string }>('terminal.read', { terminal: target.address, lines }, 8000, target.core);
    return result.text;
  }

  async send(id: string, text: string, options: SendOptions = {}): Promise<{ agent?: { agent_status?: string } }> {
    const target = terminalTarget(id);
    const transport = this.core;
    await this.verifyAgent(transport, target, options);
    // Core can defer delivery while the desktop terminal contains a draft.
    const waitTime = options.wait ? Math.max(1, (options.timeoutMs ?? 180_000) / 1000) : undefined;
    const sent = await transport.request<{ status?: string | null; wait?: { status?: string | null; reason: string } | null }>('terminal.send', {
      terminal: target.address, text,
      ...(options.idleOnly ? { if: 'idle' } : {}),
      ...(options.wait ? { wait: true, timeout: waitTime } : {}),
    }, (options.timeoutMs ?? (options.wait ? 180_000 : 0)) + 75_000, target.core);
    if (sent.wait?.reason === 'timeout' || sent.wait?.reason === 'not_started') {
      throw new HerdrError('timeout', t('Message delivery or completion could not be confirmed.'), true);
    }
    return { agent: { agent_status: runtimeStatus(sent.wait?.status ?? sent.status ?? undefined) } };
  }

  async keys(id: string, keys: string[], expected: ExpectedAgent = {}): Promise<void> {
    const target = terminalTarget(id);
    const transport = this.core;
    await this.verifyAgent(transport, target, expected);
    await transport.request('terminal.keys', { terminal: target.address, keys }, 8000, target.core);
  }

  async interrupt(id: string, expected: ExpectedAgent = {}): Promise<void> {
    const target = terminalTarget(id);
    const transport = this.core;
    await this.verifyAgent(transport, target, expected);
    await transport.request('terminal.interrupt', { terminal: target.address }, 12000, target.core);
  }

  private async getTerminal(id: string): Promise<CoreTerminal> {
    const target = terminalTarget(id);
    return this.core.request<CoreTerminal>('terminal.get', { terminal: target.address }, 8000, target.core);
  }

  private sessionFor(core: string, terminal: CoreTerminal, agent?: string): Promise<AgentSession | undefined> {
    return readAgentSession(sessionRegistryPath(), {
      coreId: core, address: terminal.address, createdMs: terminal.created_ms, foregroundPid: terminal.foreground?.pid, agent,
    });
  }

  private async verifyAgent(transport: HerdrClient, target: ReturnType<typeof terminalTarget>, expected: ExpectedAgent): Promise<void> {
    if (!expected.expectedInstance && !expected.expectedSession) return;
    const terminal = await transport.request<CoreTerminal>('terminal.get', { terminal: target.address }, 8000, target.core);
    const session = expected.expectedSession ? await this.sessionFor(target.core, terminal, agentFor(terminal)) : undefined;
    if (terminal.state !== 'live' || (expected.expectedInstance && terminalInstance(terminal) !== expected.expectedInstance)
      || (expected.expectedSession && (session?.kind !== expected.expectedSession.kind || session?.value !== expected.expectedSession.value))) {
      throw new HerdrError('session_changed', t('The terminal has changed. Select the current agent before sending.'));
    }
  }

  private async tabCommand(id: string, method: string, params = {}, refresh = true): Promise<void> {
    if (refresh) await this.snapshot();
    const target = this.desktopTabs.get(id);
    if (!target) throw this.noDesktopTarget();
    await this.app.command(method, { id: target.id, ...params });
  }

  private noDesktopTarget(): HerdrError {
    return new HerdrError('desktop_unavailable', t('Open the Herdr desktop window with the same Herdr Core session to use this action.'));
  }
}
