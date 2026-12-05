import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { watch as watchFile, type FSWatcher } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import * as vscode from 'vscode';
import { effortLabel, menuKind, nextKey, normalizeLabel, parseDialog, parseMenu, parsePrompt, type MenuKind } from './codexMenu';
import { CollaborationService } from './collaboration/service';
import type { AgentIdentity, CollaborationTask, LivePane } from './collaboration/types';
import { Commands } from './commands';
import { HerdrError, type HerdrNotice } from './herdr/client';
import { HerdrRuntime } from './herdr/runtime';
import { NativeTerminalManager } from './herdr/nativeTerminal';
import type { AttachStream } from './herdr/attach';
import { loginShellArgv } from './herdr/executable';
import type { PaneInfo, Snapshot, WorktreeList } from './herdr/types';
import { t } from './l10n.ts';
import { ClaudeMemClient, memoryFingerprint } from './memory/claudeMem';
import { isLocalMemoryId, isMemoryId, MemoryProvider, type MemoryId } from './memory/types';
import {
  buildShellCommand,
  buildStartArgs,
  normalizePresets,
  presetForKind,
  switchCommand,
  toPresetView,
  type AgentPreset,
} from './presets';
import type { AgentView, CompletionItem, FromWebview, ProjectState, QueuedView, TabView, ToWebview, Transcript, TranscriptPatchMeta, WorktreeView } from './shared';
import { TranscriptSource } from './transcript/source';
import { AGENT_CATALOG } from './settings/catalog';

const run = promisify(execFile);

/** 每個 pane 由擴充功能記住的設定。herdr 不保存這些資料。 */
interface QueuedMessage extends QueuedView {
  model?: string;
  effort?: string;
  target?: QueueTarget;
  uncertain?: boolean;
  autoPaused?: boolean;
}

interface QueueTarget {
  expectedInstance: string;
  expectedSession?: PaneInfo['agent_session'];
}

interface PaneMemory {
  presetId: string;
  model?: string;
  effort?: string;
}

interface TranscriptSnapshot {
  identity: AgentIdentity;
  transcript: Transcript;
}

function paneIdentity(pane: LivePane): AgentIdentity {
  return {
    paneId: pane.pane_id, tabId: pane.tab_id, harness: pane.agent ?? pane.display_agent ?? 'terminal',
    terminalId: pane.terminal_id, coreId: pane.core_id, instanceId: pane.instance_id,
    session: pane.agent_session ? { kind: pane.agent_session.kind, value: pane.agent_session.value, source: pane.agent_session.source } : undefined,
  };
}

function sameIdentity(a: AgentIdentity, b: AgentIdentity): boolean {
  return a.paneId === b.paneId && a.tabId === b.tabId && a.harness === b.harness
    && a.terminalId === b.terminalId && a.coreId === b.coreId && a.instanceId === b.instanceId
    && a.session?.kind === b.session?.kind && a.session?.value === b.session?.value;
}

function queueTarget(pane: PaneInfo | undefined): QueueTarget | undefined {
  if (!pane?.instance_id) return undefined;
  return { expectedInstance: pane.instance_id, expectedSession: pane.agent_session ? { ...pane.agent_session } : undefined };
}

function sameQueueTarget(a: QueueTarget | undefined, b: QueueTarget | undefined): boolean {
  return Boolean(a && b && a.expectedInstance === b.expectedInstance
    && a.expectedSession?.kind === b.expectedSession?.kind && a.expectedSession?.value === b.expectedSession?.value);
}

const PANE_MEMORY_KEY = 'herdr.paneMemory';
/** 新增空白終端機 pane 的特殊選項代號。 */
export const SHELL_PRESET = '__shell__';
const SELECTED_WORKTREE_KEY = 'herdr.selectedWorktree';
/** 慢速兜底心跳（毫秒）：取代 1.5 秒全量輪詢，僅供桌面版面與漏事件校正。 */
const HEARTBEAT_MS = 15_000;
const WATCH_DEBOUNCE_MS = 80;

/** 從 herdr-core event notice 取出可能對應的終端機位址（無則回傳 undefined 走事件觸發退路）。 */
function noticeTerminalAddress(notice: HerdrNotice | undefined): string | undefined {
  if (!notice || notice.method !== 'event' || !notice.params || typeof notice.params !== 'object') return undefined;
  const params = notice.params as Record<string, unknown>;
  if (typeof params.terminal === 'string' && params.terminal) return params.terminal;
  if (typeof params.address === 'string' && params.address) return params.address;
  return undefined;
}

/** 從 herdr-core event notice 取出事件類型。 */
function noticeEventType(notice: HerdrNotice | undefined): string | undefined {
  if (!notice || notice.method !== 'event' || !notice.params || typeof notice.params !== 'object') return undefined;
  const type = (notice.params as Record<string, unknown>).type;
  return typeof type === 'string' ? type : undefined;
}

function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

export class Controller implements vscode.Disposable {
  readonly client: HerdrRuntime;
  private readonly events: { dispose(): void };
  private readonly transcripts: TranscriptSource;
  private snapshot: Snapshot | null = null;
  private worktrees: WorktreeList | null = null;
  private gitRoot: string | null = null;
  private state: ProjectState | null = null;
  private openPaneId: string | null = null;
  /** 使用者開啟「終端機畫面」的 pane。 */
  private screenPanes = new Set<string>();
  /** 每個 pane 的訊息佇列。agent 回到空閒後依序送出。 */
  private queues = new Map<string, QueuedMessage[]>();
  private delivering = new Map<string, number>();
  private nextQueueId = 1;
  private readonly commands: Commands;
  private refreshTimer: NodeJS.Timeout | undefined;
  private pollTimer: NodeJS.Timeout | undefined;
  private refreshing: Promise<void> | null = null;
  private refreshAgain = false;
  private readonly disposables: vscode.Disposable[] = [];
  private disposal?: Promise<void>;
  readonly collaboration: CollaborationService;
  private readonly collaborationReady: Promise<void>;
  private collaborationError: string | undefined;
  private readonly memoryClient: ClaudeMemClient;
  private readonly transcriptSnapshots = new Map<string, TranscriptSnapshot>();
  /** 最後實際送達 webview 的 transcript 快照，作為後續 transcriptPatch 的唯一基準。 */
  private readonly deliveredTranscripts = new Map<string, Transcript>();
  private readonly transcriptInitialized = new Set<string>();
  private readonly transcriptRevision = new Map<string, number>();
  private transcriptWatcher: FSWatcher | null = null;
  private watchedFile: string | null = null;
  private watchTimer: NodeJS.Timeout | undefined;
  private pushingTranscript: Promise<void> | null = null;
  private pushTranscriptAgain = false;
  private pushTranscriptForceFull = false;
  private readonly checkpointTimes = new Map<string, number>();
  private readonly checkpointing = new Set<string>();
  private readonly nativeTerminals: NativeTerminalManager;
  /** webview 目前想顯示的 pane 終端機（抽屜開啟時非 null）。 */
  private terminalSubscribed: string | null = null;
  /** 目前活著的 attach 串流（單一 xterm 抽屜全域複用）。 */
  private terminalStream: {
    paneId: string;
    stream: AttachStream;
    seq: number;
    pendingBytes: Map<number, number>;
    identity: AgentIdentity;
    /** 每次 subscribe/模式切換 +1；晚到舊附接的 generation 不符會被丟棄。 */
    generation: number;
    mode: 'readonly' | 'interactive';
    /** 已連續 ack 到的 seq（背壓連續清除）。 */
    ackedSeq: number;
  } | null = null;
  private terminalGeneration = 0;
  private terminalReattachTimer: NodeJS.Timeout | undefined;

  constructor(
    private readonly memento: vscode.Memento,
    private readonly post: (message: ToWebview) => void,
    globalMemento?: vscode.Memento,
    integration?: { storageDir: string; cliPath: string },
  ) {
    this.client = new HerdrRuntime(runtimeOptions());
    this.transcripts = new TranscriptSource(this.client, () => config().get<number>('transcriptLines') ?? 400);
    this.commands = new Commands(globalMemento ?? memento);
    this.memoryClient = new ClaudeMemClient(() => ({
      baseUrl: config().get<string>('claudeMemUrl'),
      settingsPath: config().get<string>('claudeMemSettingsPath'),
    }));
    this.collaboration = new CollaborationService({
      storageDir: integration?.storageDir ?? path.join(os.homedir(), '.herdr-chat', 'collaboration'),
      cliPath: integration?.cliPath ?? path.join(__dirname, 'herdr-collab.cjs'),
      nodeCommand: config().get<string>('collaborationNodePath') || 'node',
      host: {
        listPanes: () => this.livePanes(),
        listPresets: () => this.presets().filter((preset) => supportsCollaboration(preset.kind) && preset.enabled !== false).map((preset) => ({
          id: preset.id, label: preset.label, kind: preset.kind!, models: preset.models, efforts: preset.efforts,
        })),
        prompt: async (paneId, text, options) => {
          const pane = (await this.livePanes()).find((item) => item.pane_id === paneId);
          if (!pane?.agent_session || !pane.instance_id || (options?.expected && !sameIdentity(options.expected, paneIdentity(pane)))) {
            throw new Error(t("The agent session could not be verified."));
          }
          return this.client.send(paneId, text, {
            wait: options?.wait, timeoutMs: options?.timeoutMs,
            expectedInstance: pane.instance_id, expectedSession: pane.agent_session,
          });
        },
        createAgent: (presetId, tabId, model, effort) => this.createCollaborationAgent(presetId, tabId, model, effort),
        pausePlanner: async (paneId, expected) => {
          const pane = (await this.livePanes()).find((item) => item.pane_id === paneId);
          if (!pane?.agent_session || !pane.instance_id || (expected && !sameIdentity(expected, paneIdentity(pane)))) {
            throw new Error(t("The agent session could not be verified."));
          }
          await this.client.interrupt(paneId, queueTarget(pane));
        },
        captureCheckpoint: (task) => this.captureCheckpoint(task),
        publish: (tasks) => this.publishCollaboration(tasks),
      },
    });
    this.collaborationReady = this.collaboration.initialize().catch((error) => {
      this.collaborationError = describe(error);
    });
    /**
     * 事件驅動更新：
     * - herdr-core 的 events.subscribe 只送出終端事實事件（created/status/turn/title/labels/doc/missed），
     *   不包含 JSONL 對話檔寫入通知。因此事件用來觸發狀態更新與（若對應開啟中 pane）即時增量檢查，
     *   並搭配 TranscriptTailer + fs.watch 監看開啟中的原生 JSONL 檔案以提供即時增量 patch。
     * - 若 notice payload 沒有帶終端機位址，退路為事件觸發 scheduleRefresh() + tailer 差量讀取。
     * - 保留 15 秒慢速心跳做桌面版面與漏事件的兜底校正，不再每 1.5 秒全量重讀。
     */
    this.events = this.client.events((notice) => this.onHerdrEvent(notice));
    this.nativeTerminals = new NativeTerminalManager(this.client, () => {
      // 原生終端機關閉/卸離後，重新核對 pane 身分再恢復 webview 寫入。
      this.scheduleRefresh(0);
    });
    this.pollTimer = setInterval(() => {
      this.scheduleRefresh(0);
    }, HEARTBEAT_MS);
    this.disposables.push(
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        this.gitRoot = null;
        this.scheduleRefresh(0);
      }),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (['coreExecutable', 'coreSession', 'coreSocketPath', 'appExecutable'].some((key) => event.affectsConfiguration(`herdr.${key}`))) {
          this.snapshot = null;
          this.client.configure(runtimeOptions());
        }
        if (event.affectsConfiguration('herdr')) this.scheduleRefresh(0);
      }),
    );
  }

  dispose(): Promise<void> {
    if (this.disposal) return this.disposal;
    clearTimeout(this.refreshTimer);
    clearTimeout(this.watchTimer);
    clearTimeout(this.terminalReattachTimer);
    clearInterval(this.pollTimer);
    this.stopTranscriptWatcher();
    this.transcripts?.clear?.();
    this.teardownTerminalStream();
    this.nativeTerminals?.dispose();
    this.events.dispose();
    this.client.dispose();
    this.disposal = this.collaboration.dispose().catch(() => undefined);
    this.disposables.forEach((item) => item.dispose());
    return this.disposal;
  }

  /** 選項清單。專案設定 herdr.agentDefaults 會覆蓋選項的預設模型與 effort。 */
  presets(): AgentPreset[] {
    const defaults = this.projectConfig().get<Record<string, { model?: string; effort?: string }>>('agentDefaults') ?? {};
    return normalizePresets(this.projectConfig().get('agentPresets')).map((preset) => {
      const local = defaults[preset.id];
      if (!local) return preset;
      return { ...preset, defaultModel: local.model || preset.defaultModel, defaultEffort: local.effort || preset.defaultEffort };
    });
  }

  /** 讀取目前專案資料夾範圍的設定，讓 .vscode/settings.json 生效。 */
  private projectConfig(): vscode.WorkspaceConfiguration {
    return vscode.workspace.getConfiguration('herdr', this.settingsWorkspace().resource);
  }

  /** Settings follow VS Code's folder scope; Skills follow the checkout where new agents start. */
  settingsWorkspace(): { resource?: vscode.Uri; root?: string } {
    const root = this.gitRoot ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    const folder = (root ? vscode.workspace.getWorkspaceFolder(vscode.Uri.file(root)) : undefined)
      ?? vscode.workspace.workspaceFolders?.[0];
    return { resource: folder?.uri, root: this.gitRoot ? this.selectedWorktreePath() : root };
  }

  clearCommandCache(): void { this.commands.clearDiskCache(); }

  /** 把模型與 effort 存成這個專案的預設值（寫入工作區設定）。 */
  async saveProjectDefault(presetId: string, model?: string, effort?: string): Promise<void> {
    const settings = this.projectConfig();
    const current = { ...(settings.get<Record<string, { model?: string; effort?: string }>>('agentDefaults') ?? {}) };
    const entry: { model?: string; effort?: string } = {};
    if (model) entry.model = model;
    if (effort) entry.effort = effort;
    if (Object.keys(entry).length) current[presetId] = entry;
    else delete current[presetId];
    const folder = this.gitRoot ? vscode.workspace.getWorkspaceFolder(vscode.Uri.file(this.gitRoot)) : undefined;
    const target = folder && (vscode.workspace.workspaceFolders?.length ?? 0) > 1
      ? vscode.ConfigurationTarget.WorkspaceFolder
      : vscode.ConfigurationTarget.Workspace;
    await settings.update('agentDefaults', current, target);
  }

  setOpenPane(paneId: string | null): void {
    const changed = this.openPaneId !== paneId;
    this.openPaneId = paneId;
    if (!paneId) {
      this.stopTranscriptWatcher();
      return;
    }
    if (changed) {
      this.stopTranscriptWatcher();
      this.transcriptInitialized?.delete(paneId);
      this.deliveredTranscripts?.delete(paneId);
    }
    void this.pushTranscript(true);
  }

  private onHerdrEvent(notice?: HerdrNotice): void {
    const openPane = this.openPaneId ? this.pane(this.openPaneId) : undefined;
    const address = noticeTerminalAddress(notice);
    if (openPane && address && address === openPane.terminal_id && this.transcriptInitialized?.has(openPane.pane_id)) {
      this.scheduleTranscriptDelta(WATCH_DEBOUNCE_MS);
    }
    // 終端機 restarted（keep 後新 shell）：若抽屜訂閱的是它，重開 attach 串流。
    if (notice?.method === 'event' && noticeEventType(notice) === 'restarted' && address) {
      const subscribedPane = this.terminalSubscribed ? this.pane(this.terminalSubscribed) : undefined;
      if (subscribedPane && address === subscribedPane.terminal_id) {
        this.teardownTerminalStream();
        this.scheduleTerminalReattach(subscribedPane.pane_id);
      }
    }
    this.scheduleRefresh(150);
  }

  private scheduleTranscriptDelta(delay: number): void {
    clearTimeout(this.watchTimer);
    this.watchTimer = setTimeout(() => {
      if (this.openPaneId) void this.pushTranscript(false).catch(() => undefined);
    }, delay);
  }

  private stopTranscriptWatcher(): void {
    clearTimeout(this.watchTimer);
    this.watchTimer = undefined;
    if (this.transcriptWatcher) {
      try { this.transcriptWatcher.close(); } catch { /* ignore */ }
      this.transcriptWatcher = null;
    }
    this.watchedFile = null;
  }

  private syncTranscriptWatcher(paneId: string): void {
    const file = this.transcripts?.activeFile?.(paneId);
    if (!file || this.openPaneId !== paneId) {
      this.stopTranscriptWatcher();
      return;
    }
    if (file === this.watchedFile && this.transcriptWatcher) return;
    this.stopTranscriptWatcher();
    try {
      const watcher = watchFile(file, { persistent: false }, (eventType) => {
        if (this.openPaneId !== paneId) {
          this.stopTranscriptWatcher();
          return;
        }
        if (eventType === 'rename') this.stopTranscriptWatcher();
        this.scheduleTranscriptDelta(WATCH_DEBOUNCE_MS);
      });
      watcher.on('error', () => this.stopTranscriptWatcher());
      this.transcriptWatcher = watcher;
      this.watchedFile = file;
    } catch {
      this.stopTranscriptWatcher();
    }
  }

  scheduleRefresh(delay: number): void {
    clearTimeout(this.refreshTimer);
    this.refreshTimer = setTimeout(() => void this.refresh(), delay);
  }

  /** 重新讀取 herdr 狀態。同時只執行一次，期間的新請求合併成下一次。 */
  async refresh(): Promise<void> {
    if (this.refreshing) {
      this.refreshAgain = true;
      return this.refreshing.then(() => this.refreshing ?? undefined);
    }
    this.refreshing = this.doRefresh().finally(() => {
      this.refreshing = null;
      if (this.refreshAgain) {
        this.refreshAgain = false;
        void this.refresh();
      }
    });
    return this.refreshing;
  }

  private async doRefresh(): Promise<void> {
    const presets = this.presets();
    const base: ProjectState = {
      connected: false,
      repoName: null,
      repoRoot: null,
      worktrees: [],
      workspaceId: null,
      workspaceLabel: null,
      tabs: [],
      presets: presets.map((preset) => ({ ...toPresetView(preset), canAutomate: supportsCollaboration(preset.kind) })),
      claudeMemEnabled: this.claudeMemEnabled(),
    };
    try {
      this.gitRoot ??= await findGitRoot();
      this.worktrees = this.gitRoot ? await this.client.worktrees(this.gitRoot).catch(() => null) : null;
      if (!this.gitRoot) {
        this.snapshot = await this.client.snapshot([]);
        this.publish({ ...base, connected: true, error: t("No Git project is open in this VS Code window.") });
        return;
      }
      base.repoName = this.worktrees?.source.repo_name ?? path.basename(this.gitRoot);
      base.repoRoot = this.worktrees?.source.repo_root ?? this.gitRoot;
      const selected = this.selectedWorktreePath();
      const worktrees: WorktreeView[] = (this.worktrees?.worktrees ?? [])
        .filter((tree) => !tree.is_bare && !tree.is_prunable)
        .map((tree) => ({
          path: tree.path,
          branch: tree.branch ?? (tree.is_detached ? t("(detached) {0}", shortPath(tree.path)) : path.basename(tree.path)),
          workspaceId: null,
          current: samePath(tree.path, selected),
        }));
      base.worktrees = worktrees;
      this.snapshot = await this.client.snapshot(this.checkoutPaths());
      base.connected = true;
      for (const tree of worktrees) {
        const desktopWorkspace = this.snapshot.workspaces.find((workspace) => workspace.desktop && workspace.cwd && samePath(workspace.cwd, tree.path));
        tree.workspaceId = desktopWorkspace?.workspace_id ?? null;
      }
      const workspaceId = this.workspaceByCwd(selected);
      const workspace = this.snapshot.workspaces.find((item) => item.workspace_id === workspaceId);
      const state: ProjectState = {
        ...base,
        workspaceId: workspace ? workspace.workspace_id : null,
        workspaceLabel: workspace?.label ?? null,
        canCreateDesktopSpace: this.client.diagnostics.desktopVerified && !workspace?.desktop,
        tabs: workspace ? this.buildTabs(workspace.workspace_id, presets) : [],
      };
      this.publish(state);
      await this.collaborationReady;
      if (!this.collaborationError && this.snapshot) {
        const liveTabs = new Map(this.snapshot.tabs.map((tab) => [tab.tab_id, tab]));
        for (const task of this.collaboration.getTasks().filter((item) => samePath(item.repositoryRoot, this.gitRoot!))) {
          const label = liveTabs.get(task.tabId)?.label;
          if (task.status !== 'archived' && label && label !== task.title) {
            await this.collaboration.updateTaskTitle(task.id, label).catch(() => undefined);
          }
        }
        this.publishCollaboration();
        this.scheduleCheckpoints();
      }
      this.drainQueues();
      if (this.openPaneId) await this.pushTranscript().catch(() => undefined);
    } catch (error) {
      this.snapshot = null;
      this.publish({ ...base, connected: false, error: describe(error) });
      await this.collaborationReady;
      if (!this.collaborationError) this.publishCollaboration();
    }
  }

  private publish(state: ProjectState): void {
    this.state = state;
    this.post({ type: 'state', state });
  }

  private publishCollaboration(tasks = this.collaboration.getTasks()): void {
    this.post({
      type: 'collaborationState',
      tasks: tasks.filter((task) => this.gitRoot && samePath(task.repositoryRoot, this.gitRoot)).map((task) => this.historyView(task)),
    });
  }

  private historyView(task: CollaborationTask): CollaborationTask {
    const live = this.snapshot?.tabs.some((tab) => tab.tab_id === task.tabId);
    return task.status === 'archived' || live ? task : { ...task, status: 'archived' };
  }

  private async livePanes(): Promise<LivePane[]> {
    const snapshot = await this.client.snapshot(this.checkoutPaths());
    const agents = new Map(snapshot.agents.map((agent) => [agent.pane_id, agent]));
    return snapshot.panes.map((pane) => ({ ...pane, ...agents.get(pane.pane_id) }));
  }

  /** Bind every action before its first await; selecting another worktree cannot retarget it. */
  async openTask(tabId: string): Promise<CollaborationTask> {
    const tab = this.state?.tabs.find((item) => item.tabId === tabId);
    const repositoryRoot = this.gitRoot;
    const workspaceId = this.snapshot?.tabs.find((item) => item.tab_id === tabId)?.workspace_id ?? (tab ? this.state?.workspaceId : undefined);
    const checkoutPath = repositoryRoot ? (
      this.snapshot?.workspaces.find((workspace) => workspace.workspace_id === workspaceId)?.cwd
      ?? this.worktrees?.worktrees.find((tree) => workspaceId && tree.open_workspace_id === workspaceId)?.path
      ?? this.state?.worktrees.find((tree) => workspaceId && tree.workspaceId === workspaceId)?.path
      ?? this.state?.worktrees.find((tree) => tree.current)?.path
      ?? this.selectedWorktreePath()
    ) : undefined;
    await this.collaborationReady;
    if (this.collaborationError) throw new Error(t("Collaboration history could not be started: {0}", this.collaborationError));
    const existing = this.collaboration.getTaskForTab(tabId)
      ?? this.collaboration.getTasks().find((task) => task.tabId === tabId && task.status === 'archived');
    if (existing) {
      if (!repositoryRoot || !samePath(existing.repositoryRoot, repositoryRoot)) throw new Error(t("This task does not belong to the current project."));
      this.publishCollaboration();
      if (tab && existing.status !== 'archived' && existing.title !== tab.label) return this.collaboration.updateTaskTitle(existing.id, tab.label);
      return this.historyView(existing);
    }
    if (!tab || !repositoryRoot || !checkoutPath) throw new Error(t("The current task could not be found. Refresh and try again."));
    const agents = tab.agents.filter((agent) => agent.status !== 'shell' && agent.kind);
    const planner = agents.find((agent) => agent.presetId === 'claude') ?? agents[0];
    if (!planner) throw new Error(t("Start an agent in this task first."));
    return this.collaboration.ensureTask({ tabId, title: tab.label, repositoryRoot, checkoutPath, plannerPaneId: planner.paneId });
  }

  async prepareHandoff(tabId: string): Promise<string> {
    const task = await this.openTask(tabId);
    const prepared = await this.collaboration.prepareCheckpoint(task.id);
    return prepared.checkpoint?.text ?? '';
  }

  async requestHandoff(tabId: string, target: { paneId: string } | { presetId: string }): Promise<void> {
    const task = await this.openTask(tabId);
    if (task.status === 'archived') throw new Error(t("This task is archived. Open an active task in Herdr first."));
    await this.collaboration.beginHandoff(task.id, 'paneId' in target ? { targetPaneId: target.paneId } : { presetId: target.presetId });
  }

  async assignPlanner(tabId: string, paneId: string): Promise<void> {
    const task = await this.openTask(tabId);
    await this.collaboration.setPlannerFromUser(task.id, paneId);
    await this.collaboration.enablePlanner(task.id);
  }

  async disableCollaboration(tabId: string): Promise<void> {
    const task = await this.openTask(tabId);
    await this.collaboration.disablePlanner(task.id);
  }

  async copyCollaborationPrompt(tabId: string): Promise<void> {
    const task = await this.openTask(tabId);
    await vscode.env.clipboard.writeText(this.collaboration.getCollaborationPrompt(task.id));
    void vscode.window.showInformationMessage(t("The collaboration instructions for this task have been copied. Paste them into the planner."));
  }

  async delegateTask(tabId: string, target: { paneId: string } | { presetId: string }, text: string): Promise<void> {
    if (!text.trim()) throw new Error(t("Enter the work to delegate."));
    const task = await this.openTask(tabId);
    const paneId = 'paneId' in target ? target.paneId : await this.createCollaborationAgent(target.presetId, task.tabId);
    await this.collaboration.delegateFromUser(task.id, paneId, text.trim());
  }

  async answerTaskRequest(tabId: string, requestId: string, text: string): Promise<void> {
    const task = await this.openTask(tabId);
    await this.collaboration.answerFromUser(task.id, requestId, text);
  }

  private claudeMemEnabled(): boolean {
    return config().get<boolean>('claudeMemEnabled') === true;
  }

  async saveTaskMemory(message: Extract<FromWebview, { type: 'saveTaskMemory' }>): Promise<MemoryId> {
    const provider = message.provider ?? MemoryProvider.Local;
    if (provider !== MemoryProvider.Local && provider !== MemoryProvider.ClaudeMem) throw new Error(t('The memory storage destination is invalid.'));
    if (provider === MemoryProvider.ClaudeMem && !this.claudeMemEnabled()) throw new Error(t('Claude-mem is disabled. Enable the optional integration in VS Code settings before saving there.'));
    const task = await this.openTask(message.tabId);
    if (task.status === 'archived') throw new Error(t("This task is archived. Its memories are read-only."));
    if (!message.title.trim()) throw new Error(t('Enter a memory title.'));
    if (!message.text.trim()) throw new Error(t('Enter the memory content to save.'));
    if (message.text.length > 200_000 || message.title.length > 500) throw new Error(t("The memory is too long. Select the passages you want to keep."));
    if (message.source) {
      const source = message.source;
      const cached = this.transcriptSnapshots.get(source.paneId);
      const live = (await this.livePanes()).find((pane) => pane.pane_id === source.paneId && pane.tab_id === task.tabId);
      if (!live || !cached || !sameIdentity(cached.identity, paneIdentity(live))) throw new Error(t("The memory source agent or session has changed. Select the source again; your draft is preserved."));
      if (!cached.transcript.messages.some((item) => item.role === source.role && item.text === source.text)) {
        throw new Error(t("The source message has changed. Select it again; your memory draft is preserved."));
      }
      await this.collaboration.registerParticipant(task.id, source.paneId);
    }
    if (provider === MemoryProvider.Local) {
      const saved = await this.collaboration.saveLocalMemory(task.id, { title: message.title, text: message.text, source: message.source });
      return saved.id;
    }
    // Recheck after source validation, before reading any external settings or sending content.
    if (!this.claudeMemEnabled()) throw new Error(t('Claude-mem is disabled. Enable the optional integration in VS Code settings before saving there.'));
    const saved = await this.memoryClient.save({
      title: message.title, text: message.text, cwd: task.checkoutPath,
      metadata: {
        platformSource: 'herdr',
        sourceFingerprint: memoryFingerprint(task.id, message.operationId, message.title, message.text),
        herdr: { taskId: task.id, tabId: task.tabId, source: message.source },
      },
    });
    await this.collaboration.addMemoryReference(task.id, { ...saved, provider: MemoryProvider.ClaudeMem, source: message.source });
    return saved.id;
  }

  async deleteTaskMemory(tabId: string, memoryId: MemoryId): Promise<void> {
    if (!isMemoryId(memoryId)) throw new Error(t('The memory ID is invalid.'));
    const task = await this.openTask(tabId);
    if (task.status === 'archived') throw new Error(t("This task is archived. Its memories are read-only."));
    await this.collaboration.removeMemoryReference(task.id, memoryId);
  }

  private plannerReadOnly(paneId: string): string | undefined {
    const pane = this.pane(paneId);
    if (!pane) return undefined;
    const task = this.collaboration?.getTaskForTab(pane.tab_id);
    if (!task?.enabled) return undefined;
    if (task.status === 'handoff_pending' && task.planner.paneId === paneId) return t("A planner handoff is in progress. The previous planning turn is paused.");
    if (task.status === 'handoff_pending' && task.handoffs.some((handoff) => handoff.status === 'awaiting_accept' && handoff.target?.paneId === paneId)) {
      return t("Waiting for the new planner to explicitly accept the handoff. Complete the handoff first.");
    }
    if (task.planner.paneId !== paneId && task.handoffs.some((handoff) => handoff.status === 'accepted' && handoff.from.paneId === paneId)) {
      return t("This planner has handed off the task. Continue in the current planner's conversation.");
    }
    return undefined;
  }

  private assertPlannerWritable(paneId: string): void {
    const reason = this.plannerReadOnly(paneId);
    if (reason) throw Object.assign(new Error(reason), { code: 'planner_read_only' });
  }

  /**
   * 共用寫入閘：協作唯讀 + 原生終端機反向互斥。
   * 原生終端機佔用該 pane 時，側邊欄的 send/queue/確認/中斷一律拒絕，
   * 避免兩個 client 同時操作同一回合。
   */
  private assertWritable(paneId: string, options: { requireNoNative?: boolean } = {}): void {
    this.assertPlannerWritable(paneId);
    if (options.requireNoNative !== false && this.nativeTerminals?.hasActive(paneId)) {
      throw Object.assign(
        new Error(t("This pane is open in a VS Code terminal. Close or detach it before sending from the sidebar.")),
        { code: 'native_occupied' },
      );
    }
  }

  private refreshQueueCheckpoint(paneId: string): void {
    const pane = this.pane(paneId);
    const task = pane && this.collaboration?.getTaskForTab?.(pane.tab_id);
    if (task && this.collaboration.prepareCheckpoint) void this.collaboration.prepareCheckpoint(task.id).catch(() => undefined);
  }

  private async recordDeliveredMessage(taskId: string | undefined, paneId: string, text: string): Promise<void> {
    if (!taskId || !text.trim()) return;
    try { await this.collaboration.recordUserMessage(taskId, paneId, text); }
    catch (error) { this.post({ type: 'error', text: t("The message was sent, but the collaboration record could not be saved. Do not send the same message again. {0}", describe(error)) }); }
  }

  /** Independent from selected pane: keep usable evidence before the old planner becomes unavailable. */
  private scheduleCheckpoints(): void {
    const now = Date.now();
    for (const task of this.collaboration.getTasks()) {
      if (!this.gitRoot || !samePath(task.repositoryRoot, this.gitRoot) || task.status !== 'active') continue;
      if (!this.snapshot?.tabs.some((tab) => tab.tab_id === task.tabId)) continue;
      if (this.checkpointing.has(task.id) || now - (this.checkpointTimes.get(task.id) ?? 0) < 30_000) continue;
      this.checkpointTimes.set(task.id, now);
      this.checkpointing.add(task.id);
      void this.collaboration.prepareCheckpoint(task.id).catch(() => undefined).finally(() => this.checkpointing.delete(task.id));
    }
  }

  private async captureCheckpoint(task: CollaborationTask): Promise<string> {
    const lines = [`Working directory: ${task.checkoutPath}`, `Captured at: ${new Date().toISOString()}`];
    try {
      const [branch, commit, status] = await Promise.all([
        run('git', ['-C', task.checkoutPath, 'branch', '--show-current'], { timeout: 5000 }),
        run('git', ['-C', task.checkoutPath, 'rev-parse', 'HEAD'], { timeout: 5000 }),
        run('git', ['-C', task.checkoutPath, 'status', '--short'], { timeout: 5000 }),
      ]);
      lines.push(`Branch: ${branch.stdout.trim() || '(detached)'}`, `Commit: ${commit.stdout.trim()}`, `Current file status (workers may still be editing):\n${status.stdout.trim() || 'clean'}`);
    } catch { lines.push('Git status is currently unavailable. Verify the working directory after accepting the handoff.'); }
    const live = await this.livePanes().catch(() => []);
    for (const participant of task.participants) {
      const pane = live.find((item) => item.pane_id === participant.paneId);
      const sameSession = pane && sameIdentity(participant, paneIdentity(pane));
      const cached = this.transcriptSnapshots.get(participant.paneId);
      let transcript = cached && sameIdentity(participant, cached.identity) ? cached.transcript : undefined;
      if (pane && sameSession) {
        transcript = await this.transcripts.read(pane).catch(() => transcript);
        if (transcript) this.transcriptSnapshots.set(participant.paneId, { identity: paneIdentity(pane), transcript });
      }
      lines.push(`\n## ${participant.name ?? participant.harness} (${participant.paneId})`,
        `Session: ${participant.session?.value ?? 'unavailable'}; status: ${sameSession ? pane?.agent_status ?? 'unknown' : 'original session is offline'}`);
      if (transcript) {
        const firstUser = transcript.messages.find((message) => message.role === 'user');
        if (firstUser) lines.push(`Earliest available user request: ${firstUser.text.slice(0, 8000)}`);
        for (const message of transcript.messages.slice(-24)) lines.push(`[${message.role}${message.tool ? `:${message.tool}` : ''}] ${message.text.slice(0, 4000)}`);
      } else lines.push('The native conversation is unavailable. Refer to the saved goal, delegations, and reports.');
      const queue = sameSession ? this.queues.get(participant.paneId) ?? [] : [];
      if (queue.length) lines.push('Queued user requests (not sent yet):', ...queue.map((item) => item.text));
    }
    if (task.memoryReferences.length) lines.push('\n## Memories saved for this task', ...task.memoryReferences.map((memory) => `${isLocalMemoryId(memory.id) ? 'Local memory' : 'Claude-mem'} #${memory.id} ${memory.title ?? ''}\n${memory.text ?? '(saved content unavailable)'}`));
    const text = lines.join('\n');
    return text.length > 100_000 ? `${text.slice(0, 100_000)}\n[Checkpoint text was truncated. Check the original pane or native transcript for earlier content.]` : text;
  }

  /** Spawn against the captured tab, never the worktree currently selected in the UI. */
  private async createCollaborationAgent(presetId: string, tabId: string, model?: string, effort?: string): Promise<string> {
    const task = this.collaboration.getTaskForTab(tabId);
    if (!task || task.status === 'archived') throw new Error(t("No active task is available for creating a collaborator."));
    const preset = this.presets().find((item) => item.id === presetId);
    if (!preset?.kind) throw new Error(t("Automatic collaboration requires an agent kind recognized by Herdr. Start custom shell agents manually and confirm that Herdr recognizes them."));
    if (preset.enabled === false) throw new Error(t('Agent preset {0} is disabled. Enable it in Settings before starting a new agent.', preset.label));
    if (!supportsCollaboration(preset.kind)) throw new Error(t("Agent preset {0} does not provide a verifiable session for collaboration.", preset.label));
    const live = await this.livePanes();
    const anchor = live.find((pane) => pane.tab_id === tabId && pane.pane_id === task.planner.paneId)
      ?? live.find((pane) => pane.tab_id === tabId);
    if (!anchor) throw new Error(t("The original task tab is closed. A collaborator cannot be created in a different tab."));
    const chosenModel = model || preset.defaultModel, chosenEffort = effort || preset.defaultEffort;
    const paneId = await this.launchPreset(preset, task.checkoutPath, tabId, chosenModel, chosenEffort);
    await this.rememberPane(paneId, { presetId, model: chosenModel, effort: chosenEffort });
    this.scheduleRefresh(0);
    return paneId;
  }

  private selectedWorktreePath(): string {
    const stored = this.memento.get<Record<string, string>>(SELECTED_WORKTREE_KEY, {});
    const choice = this.gitRoot ? stored[this.gitRoot] : undefined;
    const exists = choice && this.worktrees?.worktrees.some((tree) => samePath(tree.path, choice));
    return exists ? choice! : this.gitRoot!;
  }

  private checkoutPaths(): string[] {
    return this.worktrees?.worktrees.filter((tree) => !tree.is_bare && !tree.is_prunable).map((tree) => tree.path)
      ?? (this.gitRoot ? [this.gitRoot] : []);
  }

  private workspaceByCwd(root: string): string | null {
    return this.snapshot?.workspaces.find((workspace) => workspace.cwd && samePath(workspace.cwd, root))?.workspace_id ?? null;
  }

  private buildTabs(workspaceId: string, presets: AgentPreset[]): TabView[] {
    const snapshot = this.snapshot!;
    const memory = this.paneMemory();
    const agentsByPane = new Map(snapshot.agents.map((agent) => [agent.pane_id, agent]));
    return snapshot.tabs
      .filter((tab) => tab.workspace_id === workspaceId)
      .sort((a, b) => a.number - b.number)
      .map((tab) => {
        const agents: AgentView[] = snapshot.panes
          .filter((pane) => pane.tab_id === tab.tab_id)
          .map((pane) => {
            const agent = agentsByPane.get(pane.pane_id) ?? pane;
            const remembered = memory[pane.pane_id];
            const preset = presets.find((item) => item.id === remembered?.presetId) ?? presetForKind(presets, agent.agent ?? null);
            const kind = pane.shell ? null : (agent.agent ?? preset?.kind ?? null);
            const presetId = remembered?.presetId ?? preset?.id ?? null;
            return {
              paneId: pane.pane_id,
              label: pane.label || null,
              name: agent.name ?? null,
              kind: agent.display_agent ?? kind,
              presetId,
              status: pane.shell ? 'shell' : (agent.agent_status ?? 'unknown'),
              title: agent.terminal_title_stripped || agent.title || pane.label || '',
              focused: pane.focused,
            };
          });
        return {
          tabId: tab.tab_id,
          label: tab.label,
          number: tab.number,
          focused: tab.focused,
          status: tab.agent_status ?? (agents.length ? 'unknown' : 'shell'),
          agents,
        };
      });
  }

  private paneMemory(): Record<string, PaneMemory> {
    return this.memento.get<Record<string, PaneMemory>>(PANE_MEMORY_KEY, {});
  }

  private async rememberPane(paneId: string, value: PaneMemory): Promise<void> {
    const memory = { ...this.paneMemory(), [paneId]: value };
    // 只保留目前還存在的 pane，避免資料一直累積。
    const live = new Set(this.snapshot?.panes.map((pane) => pane.pane_id) ?? []);
    for (const key of Object.keys(memory)) if (key !== paneId && live.size && !live.has(key)) delete memory[key];
    await this.memento.update(PANE_MEMORY_KEY, memory);
  }

  private pane(paneId: string): PaneInfo | undefined {
    const agent = this.snapshot?.agents.find((item) => item.pane_id === paneId);
    const pane = this.snapshot?.panes.find((item) => item.pane_id === paneId);
    return pane ? { ...pane, ...agent } : agent;
  }

  private async pushTranscript(forceFull = false): Promise<void> {
    if (this.pushingTranscript) {
      this.pushTranscriptAgain = true;
      if (forceFull) this.pushTranscriptForceFull = true;
      return this.pushingTranscript.then(() => this.pushingTranscript ?? undefined);
    }
    this.pushingTranscript = this.doPushTranscript(forceFull).finally(() => {
      this.pushingTranscript = null;
      if (this.pushTranscriptAgain) {
        const nextFull = this.pushTranscriptForceFull;
        this.pushTranscriptAgain = false;
        this.pushTranscriptForceFull = false;
        void this.pushTranscript(nextFull);
      }
    });
    return this.pushingTranscript;
  }

  private async readScreenMeta(pane: PaneInfo): Promise<Pick<Transcript, 'dialog' | 'dialogTitle' | 'dialogQuestion' | 'screen'>> {
    const paneId = pane.pane_id;
    // herdr 不一定把確認畫面回報為 blocked（例如信任資料夾畫面是 unknown 或 idle），
    // 所以只要 pane 有 agent 就讀取畫面，偵測到選項時顯示按鈕。
    if (!pane.agent && !this.screenPanes.has(paneId)) return {};
    const screen = await this.readScreen(paneId).catch(() => undefined);
    const prompt = screen && pane.agent ? parsePrompt(screen) : { options: [] };
    const dialog = prompt.options;
    const result: Pick<Transcript, 'dialog' | 'dialogTitle' | 'dialogQuestion' | 'screen'> = {};
    if (dialog.length) {
      result.dialog = dialog;
      result.dialogTitle = prompt.title;
      result.dialogQuestion = prompt.question;
    }
    if (this.screenPanes.has(paneId) || dialog.length || pane.agent_status === 'blocked') {
      result.screen = screen;
    }
    return result;
  }

  private buildQueueView(pane: PaneInfo): QueuedView[] {
    const target = queueTarget(pane);
    return (this.queues.get(pane.pane_id) ?? []).map((item) => ({
      id: item.id, text: item.text, attachments: item.attachments,
      delivery: item.uncertain ? 'uncertain' : item.autoPaused || !sameQueueTarget(item.target, target) ? 'paused' : undefined,
    }));
  }

  private registerTranscriptParticipant(pane: PaneInfo): void {
    const task = this.collaboration?.getTaskForTab?.(pane.tab_id);
    if (task && pane.agent_session?.value && !task.participants.some((participant) => sameIdentity(participant, paneIdentity(pane)))) {
      void this.collaboration.registerParticipant(task.id, pane.pane_id).catch(() => undefined);
    }
  }

  private async doPushTranscript(forceFull: boolean): Promise<void> {
    const paneId = this.openPaneId;
    if (!paneId) return;
    const pane = this.pane(paneId);
    if (!pane) {
      this.transcriptInitialized?.delete(paneId);
      this.deliveredTranscripts?.delete(paneId);
      this.stopTranscriptWatcher();
      this.post({
        type: 'transcript',
        transcript: { paneId, source: 'terminal', messages: [{ id: `notice:${paneId}:closed`, role: 'notice', text: t("This pane is closed.") }] },
      });
      return;
    }

    const delivered = this.deliveredTranscripts?.get(paneId) ?? this.transcriptSnapshots.get(paneId)?.transcript;
    const canDelta = !forceFull
      && Boolean(this.transcriptInitialized?.has(paneId))
      && Boolean(delivered)
      && typeof this.transcripts?.readDelta === 'function';

    if (!canDelta) {
      let transcript: Transcript;
      try {
        transcript = typeof this.transcripts.readStreamSnapshot === 'function'
          ? await this.transcripts.readStreamSnapshot(pane)
          : await this.transcripts.read(pane);
      } catch (error) {
        transcript = { paneId, source: 'terminal', messages: [{ id: `notice:${paneId}:error`, role: 'notice', text: describe(error) }] };
      }
      await this.publishFullTranscript(pane, transcript);
      return;
    }

    const prev = delivered!;
    let delta;
    try {
      delta = await this.transcripts.readDelta(pane, prev);
    } catch (error) {
      await this.publishFullTranscript(pane, {
        paneId,
        source: 'terminal',
        messages: [{ id: `notice:${paneId}:error`, role: 'notice', text: describe(error) }],
      });
      return;
    }

    if (delta.kind === 'reset') {
      await this.publishFullTranscript(pane, delta.transcript);
      return;
    }

    const memory = this.paneMemory()[paneId];
    const screenMeta = await this.readScreenMeta(pane);
    const queue = this.buildQueueView(pane);

    const nextModel = (delta.kind === 'patch' && delta.meta && 'model' in delta.meta ? delta.meta.model : prev.model) ?? memory?.model;
    const nextEffort = (delta.kind === 'patch' && delta.meta && 'effort' in delta.meta ? delta.meta.effort : prev.effort) ?? memory?.effort;
    const nextUsage = delta.kind === 'patch' && delta.meta && 'usage' in delta.meta ? delta.meta.usage : prev.usage;

    const meta: TranscriptPatchMeta = {};
    let hasMeta = false;
    if (nextModel !== prev.model) { meta.model = nextModel ?? null; hasMeta = true; }
    if (nextEffort !== prev.effort) { meta.effort = nextEffort ?? null; hasMeta = true; }
    if (!sameJson(nextUsage, prev.usage)) { meta.usage = nextUsage ?? null; hasMeta = true; }
    if (!sameJson(queue, prev.queue)) { meta.queue = queue; hasMeta = true; }
    if (!sameJson(screenMeta.dialog ?? [], prev.dialog ?? [])) {
      meta.dialog = screenMeta.dialog?.length ? screenMeta.dialog : null;
      meta.dialogTitle = screenMeta.dialogTitle ?? null;
      meta.dialogQuestion = screenMeta.dialogQuestion ?? null;
      hasMeta = true;
    } else if (screenMeta.dialogTitle !== prev.dialogTitle || screenMeta.dialogQuestion !== prev.dialogQuestion) {
      meta.dialogTitle = screenMeta.dialogTitle ?? null;
      meta.dialogQuestion = screenMeta.dialogQuestion ?? null;
      hasMeta = true;
    }
    if (screenMeta.screen !== prev.screen) {
      meta.screen = screenMeta.screen ?? null;
      hasMeta = true;
    }

    const append = delta.kind === 'patch' ? delta.append : undefined;
    const updateLast = delta.kind === 'patch' ? delta.updateLast : undefined;

    const nextMessages = prev.messages.slice();
    if (updateLast && nextMessages.length > 0) {
      nextMessages[nextMessages.length - 1] = { ...updateLast };
    }
    if (append?.length) {
      nextMessages.push(...append.map((item) => ({ ...item })));
    }
    const nextTranscript: Transcript = {
      ...prev,
      messages: nextMessages,
      model: nextModel,
      effort: nextEffort,
      usage: nextUsage,
      queue,
      dialog: screenMeta.dialog,
      dialogTitle: screenMeta.dialogTitle,
      dialogQuestion: screenMeta.dialogQuestion,
      screen: screenMeta.screen,
    };
    this.transcriptSnapshots.set(paneId, { identity: paneIdentity(pane), transcript: nextTranscript });
    this.registerTranscriptParticipant(pane);
    this.syncTranscriptWatcher(paneId);

    if (!append?.length && !updateLast && !hasMeta) return;
    if (this.openPaneId !== paneId) return;
    const revision = (this.transcriptRevision?.get(paneId) ?? 0) + 1;
    this.transcriptRevision?.set(paneId, revision);
    this.deliveredTranscripts?.set(paneId, nextTranscript);
    this.post({
      type: 'transcriptPatch',
      paneId,
      revision,
      ...(append?.length ? { append } : {}),
      ...(updateLast ? { updateLast } : {}),
      ...(hasMeta ? { meta } : {}),
    });
  }

  private async publishFullTranscript(pane: PaneInfo, transcript: Transcript): Promise<void> {
    const paneId = pane.pane_id;
    const memory = this.paneMemory()[paneId];
    transcript.model ??= memory?.model;
    transcript.effort ??= memory?.effort;
    const screenMeta = await this.readScreenMeta(pane);
    if (screenMeta.dialog?.length) {
      transcript.dialog = screenMeta.dialog;
      transcript.dialogTitle = screenMeta.dialogTitle;
      transcript.dialogQuestion = screenMeta.dialogQuestion;
    }
    if (screenMeta.screen !== undefined) transcript.screen = screenMeta.screen;
    transcript.queue = this.buildQueueView(pane);
    this.transcriptSnapshots.set(paneId, { identity: paneIdentity(pane), transcript });
    this.registerTranscriptParticipant(pane);
    this.syncTranscriptWatcher(paneId);
    if (this.openPaneId === paneId) {
      this.transcriptInitialized?.add(paneId);
      this.transcriptRevision?.set(paneId, 0);
      this.deliveredTranscripts?.set(paneId, transcript);
      this.post({ type: 'transcript', transcript });
    }
  }

  // ---------- 使用者動作 ----------

  async focusTab(tabId: string): Promise<void> {
    if (this.snapshot?.desktop_tab_ids?.includes(tabId)) await this.client.focusTab(tabId);
  }

  async focusPane(paneId: string): Promise<void> {
    await this.client.focusPane(paneId);
  }

  async switchWorktree(worktreePath: string): Promise<void> {
    if (!this.gitRoot) return;
    const stored = { ...this.memento.get<Record<string, string>>(SELECTED_WORKTREE_KEY, {}) };
    stored[this.gitRoot] = worktreePath;
    await this.memento.update(SELECTED_WORKTREE_KEY, stored);
    await this.refresh();
  }

  async createWorktree(branch: string): Promise<void> {
    if (!this.gitRoot) throw new Error(t("No Git project is open."));
    const createdPath = await this.client.createWorktree(this.gitRoot, branch);
    await this.switchWorktree(createdPath);
  }

  /** 為目前選擇的 worktree 建立 herdr workspace。 */
  async createWorkspace(): Promise<void> {
    if (!this.gitRoot) throw new Error(t("No Git project is open."));
    const cwd = this.selectedWorktreePath();
    await this.client.createWorkspace(cwd, this.worktrees?.source.repo_name ?? path.basename(cwd));
    await this.refresh();
  }

  async newTab(): Promise<void> {
    await this.client.launch({ cwd: this.launchCheckout(), label: t("New conversation") });
    await this.refresh();
  }

  /**
   * 新增 agent。
   * 有 tabId 時，在該 tab 新增終端機。否則建立新 tab。
   * 回傳新 agent 所在的 pane。
   */
  async newAgent(presetId: string, tabId: string | null, model?: string, effort?: string): Promise<string> {
    if (presetId === SHELL_PRESET) {
      const paneId = await this.client.launch({ cwd: this.launchCheckout(tabId), tabId: tabId ?? undefined, label: t("Terminal") });
      await this.refresh();
      return paneId;
    }
    const preset = this.presets().find((item) => item.id === presetId);
    if (!preset) throw new Error(t("Preset {0} could not be found.", presetId));
    if (preset.enabled === false) throw new Error(t('Agent preset {0} is disabled. Enable it in Settings before starting a new agent.', preset.label));
    model ||= preset.defaultModel;
    effort ||= preset.defaultEffort;
    const paneId = await this.launchPreset(preset, this.launchCheckout(tabId), tabId, model, effort);
    await this.rememberPane(paneId, { presetId: preset.id, model, effort });
    await this.refresh();
    return paneId;
  }

  private async launchPreset(preset: AgentPreset, cwd: string, tabId: string | null, model?: string, effort?: string): Promise<string> {
    const location = { cwd, tabId: tabId ?? undefined, label: preset.label };
    if (preset.command) {
      return this.client.launch({ ...location, line: buildShellCommand(preset, model, effort) });
    }
    const command = executableForKind(preset.kind);
    if (!command) throw new Error(t("Set an executable command for the agent preset {0}.", preset.label));
    const args = buildStartArgs(preset, model, effort);
    // hc --skill 要求 Codex 保留終端機環境，讓協作與 SessionStart 能識別目前終端機。
    if (preset.kind === 'codex' && !args.includes('--no-daemon')) args.unshift('--no-daemon');
    // Pi 以擴充功能產生的 session ID 啟動，聊天畫面才能找到這個 pane 的對話紀錄。
    if (preset.kind === 'pi' && !args.some((arg) => /^--(session|session-id|continue|resume|fork|no-session)$|^-[cr]$/.test(arg))) {
      const session = randomUUID();
      return this.client.launch({ ...location, agent: preset.kind, session, args: await loginShellArgv([command, '--session-id', session, ...args]) });
    }
    // Herdr Core 不載入使用者的 shell 設定，所以經由登入 shell 啟動，取得相同的 PATH 與 API 金鑰。
    return this.client.launch({ ...location, agent: preset.kind, args: await loginShellArgv([command, ...args]) });
  }

  /**
   * 送出訊息。模型或 effort 與上次不同時，先送 agent 自己的切換指令。
   * 這與 Claude 及 Codex 的 VS Code 擴充功能相同：選單的設定在下一則訊息生效。
   */
  async send(
    paneId: string,
    text: string,
    options: { model?: string; effort?: string; attachments?: string[]; mode?: 'queue' | 'now' } = {},
  ): Promise<void> {
    const pane = this.pane(paneId);
    if (!pane) throw new Error(t("This pane is closed."));
    this.assertWritable(paneId);
    // Pending/edited/cancelled messages remain queue state; only delivered text becomes a user request.
    await this.openTask(pane.tab_id).catch(() => undefined);
    this.assertWritable(paneId);
    const message: QueuedMessage = {
      id: this.nextQueueId++,
      text,
      attachments: options.attachments ?? [],
      model: options.model,
      effort: options.effort,
      target: queueTarget(pane),
    };
    const queue = this.queues.get(paneId) ?? [];
    const mustWait = queue.length > 0 || (!pane.shell && pane.agent_status !== 'idle') || !message.target;
    this.queues.set(paneId, [...queue, message]);
    if (this.delivering.has(paneId) || (options.mode !== 'now' && mustWait)) {
      this.refreshQueueCheckpoint(paneId);
      await this.pushTranscript();
      return;
    }
    if (options.mode === 'now' && (message.model || message.effort) && !['idle', 'done'].includes(pane.agent_status ?? '')) {
      await this.pushTranscript();
      throw new Error(t("The model or effort cannot be changed while the agent is working. Wait for it to finish, or queue the message."));
    }
    await this.deliverQueued(paneId, message, options.mode !== 'now' && !pane.shell);
  }

  /** 修改尚未送出的訊息，保留原本的順序、附件與模型設定。 */
  async updateQueued(paneId: string, id: number, text: string): Promise<void> {
    if (this.delivering.get(paneId) === id) throw new Error(t("A message is already being sent to this terminal."));
    const item = this.queues.get(paneId)?.find((entry) => entry.id === id);
    if (!item) throw new Error(t("This message has already been sent or removed and cannot be edited."));
    if (item.uncertain) throw new Error(t("Delivery is unconfirmed. Inspect the terminal before sending the message again."));
    const next = text.trim();
    if (!next && !item.attachments.length) throw new Error(t("Enter a message or keep at least one attachment."));
    item.text = next;
    this.refreshQueueCheckpoint(paneId);
    await this.pushTranscript();
  }

  removeQueued(paneId: string, id: number): void {
    if (this.delivering.get(paneId) === id) throw new Error(t("A message is already being sent to this terminal."));
    const queue = this.queues.get(paneId) ?? [];
    this.queues.set(paneId, queue.filter((item) => item.id !== id));
    this.refreshQueueCheckpoint(paneId);
    void this.pushTranscript();
  }

  /** 把佇列中的訊息立刻送出（插入正在進行的回合）。 */
  async insertQueued(paneId: string, id: number): Promise<void> {
    this.assertWritable(paneId);
    const item = this.queues.get(paneId)?.find((entry) => entry.id === id);
    if (!item) return;
    await this.deliverQueued(paneId, item, false, true);
  }

  /** agent 回到空閒時送出佇列的第一則。 */
  private drainQueues(): void {
    for (const [paneId, queue] of this.queues) {
      if (!queue.length || this.delivering.has(paneId)) continue;
      const pane = this.pane(paneId);
      if (this.plannerReadOnly(paneId) || this.nativeTerminals?.hasActive(paneId)) continue;
      const item = queue[0];
      if (pane?.shell || pane?.agent_status !== 'idle' || item.uncertain || item.autoPaused || !sameQueueTarget(item.target, queueTarget(pane))) continue;
      void this.deliverQueued(paneId, item, true).catch((error) => {
        if (!['status_mismatch', 'blocked', 'planner_read_only', 'native_occupied'].includes((error as { code?: string }).code ?? '')) this.post({ type: 'error', text: describe(error) });
      });
    }
  }

  /** 把附加檔案轉成 agent 認得的引用：專案內用相對路徑，前面加 @。 */
  private withAttachments(text: string, attachments: string[], root = this.selectedWorktreePath()): string {
    if (!attachments.length) return text;
    const refs = attachments.map((file) => {
      const relative = path.relative(root, file);
      const shown = relative && !relative.startsWith('..') && !path.isAbsolute(relative) ? relative : file;
      return /\s/.test(shown) ? `@"${shown}"` : `@${shown}`;
    });
    return `${text}\n\n${refs.join(' ')}`.trim();
  }

  private async deliverQueued(paneId: string, item: QueuedMessage, idleOnly: boolean, omitModel = false): Promise<void> {
    this.assertWritable(paneId);
    if (item.uncertain) throw new Error(t("Delivery is unconfirmed. Inspect the terminal before sending the message again."));
    const pane = this.pane(paneId);
    if (!sameQueueTarget(item.target, queueTarget(pane))) throw new Error(t("The terminal session has changed. Copy the message into the current session if you still want to send it."));
    if (this.delivering.has(paneId)) throw new Error(t("A message is already being sent to this terminal."));
    const root = pane && this.collaboration?.getTaskForTab(pane.tab_id)?.checkoutPath;
    this.delivering.set(paneId, item.id);
    try {
      await this.deliverNow(
        paneId, this.withAttachments(item.text, item.attachments, root ?? pane?.foreground_cwd ?? pane?.cwd),
        omitModel ? undefined : item.model, omitModel ? undefined : item.effort, { ...item.target, idleOnly },
      );
      const queue = this.queues.get(paneId) ?? [];
      this.queues.set(paneId, queue.filter((queued) => queued.id !== item.id));
    } catch (error) {
      const code = (error as { code?: string }).code ?? '';
      if (error instanceof HerdrError && error.outcomeUnknown) {
        item.uncertain = true;
        throw new Error(t("Delivery is unconfirmed. Inspect the terminal before sending the message again."));
      }
      if (!['status_mismatch', 'blocked', 'planner_read_only'].includes(code)) item.autoPaused = true;
      throw error;
    } finally {
      this.delivering.delete(paneId);
      this.scheduleRefresh(300);
      this.refreshQueueCheckpoint(paneId);
      void this.pushTranscript().catch(() => undefined);
    }
  }

  private async deliverNow(
    paneId: string, text: string, model?: string, effort?: string,
    options: Partial<QueueTarget> & { idleOnly?: boolean } = {},
  ): Promise<void> {
    this.assertWritable(paneId);
    const pane = this.pane(paneId);
    if (!pane) throw new Error(t("This pane is closed."));
    const task = this.collaboration?.getTaskForTab(pane.tab_id);
    const confirmation = pane.agent ? parseDialog(await this.readScreen(paneId).catch(() => '')) : [];
    if (confirmation.length) {
      throw Object.assign(new Error(t("Use the confirmation options or open this terminal in Herdr to respond.")), { code: 'blocked' });
    }
    const memory = this.paneMemory()[paneId];
    const preset =
      this.presets().find((item) => item.id === memory?.presetId) ?? presetForKind(this.presets(), pane.agent);
    const next: PaneMemory = { presetId: preset?.id ?? memory?.presetId ?? '', model: memory?.model, effort: memory?.effort };

    if (pane.agent && preset?.switchStyle === 'codex-menu' && ((model && model !== memory?.model) || (effort && effort !== memory?.effort))) {
      const current = await this.transcripts.read(pane).catch(() => null);
      const nextModel = model ?? current?.model ?? memory?.model;
      const nextEffort = effort ?? current?.effort ?? memory?.effort;
      if (!nextModel || !nextEffort) throw new Error(t("The current Codex model or effort could not be determined. Select both before sending."));
      await this.codexSwitch(paneId, nextModel, nextEffort, options);
      next.model = nextModel;
      next.effort = nextEffort;
      model = effort = undefined;
    }
    if (pane.agent && preset && model && model !== memory?.model) {
      const command = switchCommand(preset.switchModel, 'model', model);
      if (command) {
        await this.prompt(paneId, command, options);
        next.model = model;
      }
    }
    if (pane.agent && preset && effort && effort !== memory?.effort) {
      const command = switchCommand(preset.switchEffort, 'effort', effort);
      if (command) {
        await this.prompt(paneId, command, options);
        next.effort = effort;
      }
    }
    if (next.presetId) await this.rememberPane(paneId, next);
    this.assertPlannerWritable(paneId);
    await this.client.send(paneId, text, options);
    await this.recordDeliveredMessage(task?.id, paneId, text);
    this.scheduleRefresh(300);
  }

  private async prompt(paneId: string, text: string, options: Partial<QueueTarget> & { idleOnly?: boolean }): Promise<void> {
    this.assertPlannerWritable(paneId);
    await this.client.send(paneId, text, options);
    await sleep(300);
  }

  async showScreen(paneId: string, show: boolean): Promise<void> {
    if (show) this.screenPanes.add(paneId);
    else this.screenPanes.delete(paneId);
    await this.pushTranscript();
  }

  async sendKeys(paneId: string, keys: string[]): Promise<void> {
    await this.client.keys(paneId, keys, queueTarget(this.pane(paneId)));
    await sleep(250);
    await this.pushTranscript();
  }

  // ---------- 終端機抽屜（xterm attach） ----------

  /** webview 訂閱某 pane 的 framed attach 串流（抽屜開啟時）。observe=true 為唯讀鏡像。 */
  async subscribeTerminal(paneId: string, observe = true): Promise<void> {
    const pane = this.pane(paneId);
    if (!pane) throw new Error(t("This pane is closed."));
    this.terminalSubscribed = paneId;
    const generation = ++this.terminalGeneration;
    const mode: 'readonly' | 'interactive' = observe ? 'readonly' : 'interactive';
    // 同一 pane 同模式已有活串流 → 不重複附接。
    if (this.terminalStream?.paneId === paneId && this.terminalStream.mode === mode) return;
    this.teardownTerminalStream();
    const { cols, rows } = await this.client.terminalSize(paneId).catch(() => ({ cols: 80, rows: 24 }));
    let stream: AttachStream;
    try {
      stream = await this.client.attach(paneId, { cols, rows, observe });
    } catch (error) {
      if (this.terminalGeneration === generation) this.terminalSubscribed = null;
      this.post({ type: 'terminalFrame', paneId, seq: 1, close: describe(error) });
      throw error;
    }
    // 晚到的舊附接（同 pane 競態或已切走）：直接丟棄並關閉，不覆蓋新串流。
    if (this.terminalSubscribed !== paneId || this.terminalGeneration !== generation) {
      stream.close();
      return;
    }
    this.terminalStream = {
      paneId, stream, seq: 0, pendingBytes: new Map(),
      identity: paneIdentity(pane), generation, mode, ackedSeq: 0,
    };
    stream.onData((data) => this.forwardTerminalData(paneId, generation, data));
    stream.onResize((c, r) => this.forwardTerminalResize(paneId, generation, c, r));
    stream.onClose((reason) => this.handleTerminalStreamClose(paneId, generation, reason));
    // 先套尺寸（reset），後續 DATA（first paint）依序到達。
    this.pushTerminalFrame(paneId, generation, { reset: true, cols, rows });
  }

  /** webview 關閉抽屜或切走 pane 時釋放串流。 */
  unsubscribeTerminal(paneId: string): void {
    if (this.terminalSubscribed === paneId) this.terminalSubscribed = null;
    if (this.terminalStream?.paneId === paneId) this.teardownTerminalStream();
  }

  /** WebviewView 被銷毀/隱藏時，釋放所有終端機訂閱。 */
  releaseTerminal(): void {
    this.terminalSubscribed = null;
    this.teardownTerminalStream();
  }

  /** 已連續寫入 xterm 的 seq 回報：只累計清除連續 seq（跳號不清），推進背壓 CREDIT。 */
  terminalAck(paneId: string, seq: number): void {
    const ts = this.terminalStream;
    if (!ts || ts.paneId !== paneId || seq <= ts.ackedSeq) return;
    let bytes = 0;
    for (let s = ts.ackedSeq + 1; s <= seq; s++) {
      const n = ts.pendingBytes.get(s);
      if (n === undefined) break; // 跳號：停止，不清後續
      bytes += n;
      ts.pendingBytes.delete(s);
      ts.ackedSeq = s;
    }
    if (bytes > 0) ts.stream.credit(bytes);
  }

  /**
   * xterm 打字透傳。共用寫入權限與互斥：
   * - 只接受「目前 pane + 訂閱代次 + 串流實例」吻合的輸入；
   * - 投遞中或原生終端機占用時暫停；協作唯讀拒收；唯讀串流拒收；
   * - 附接後 session 身分已變（restarted）時拒收，等重連。
   */
  async terminalInput(paneId: string, data: string): Promise<void> {
    const ts = this.terminalStream;
    if (!ts || ts.paneId !== paneId || this.openPaneId !== paneId) return;
    if (ts.mode !== 'interactive') return;
    const pane = this.pane(paneId);
    if (!pane) return;
    if (this.delivering.has(paneId) || this.nativeTerminals.hasActive(paneId)) return;
    if (this.plannerReadOnly(paneId)) return;
    if (ts.identity && !sameIdentity(ts.identity, paneIdentity(pane))) return;
    ts.stream.write(data);
  }

  /** 在 VS Code Editor 開啟原生 `hc attach` 終端機（全互動逃生艙）。 */
  async openNativeTerminal(paneId: string): Promise<void> {
    const pane = this.pane(paneId);
    if (!pane) throw new Error(t("This pane is closed."));
    // 共用寫入權限：協作唯讀不給打字入口。
    this.assertPlannerWritable(paneId);
    // 投遞中不開第二個 client，避免同時操作同一回合。
    if (this.delivering.has(paneId)) {
      throw new Error(t("A message is already being sent to this terminal. Wait for it to finish before opening the terminal."));
    }
    // 原生終端機與 webview 同時寫入會搶同一回合；先把 webview 抽屜的寫入讓給原生。
    this.unsubscribeTerminal(paneId);
    this.nativeTerminals.open(paneId, pane.label ?? pane.name ?? pane.agent ?? undefined);
  }

  /** 統一推送 terminalFrame：每個 seq 都登記 pendingBytes（非 data 為 0），供連續 credit 清除。 */
  private pushTerminalFrame(
    paneId: string,
    generation: number,
    fields: { reset?: boolean; cols?: number; rows?: number; data?: string; close?: string },
  ): void {
    const ts = this.terminalStream;
    if (!ts || ts.paneId !== paneId || ts.generation !== generation) return;
    const seq = ts.seq + 1;
    ts.seq = seq;
    ts.pendingBytes.set(seq, fields.data ? Buffer.byteLength(fields.data, 'utf8') : 0);
    this.post({ type: 'terminalFrame', paneId, seq, ...fields });
  }

  private forwardTerminalData(paneId: string, generation: number, data: string): void {
    this.pushTerminalFrame(paneId, generation, { data });
  }

  private forwardTerminalResize(paneId: string, generation: number, cols: number, rows: number): void {
    this.pushTerminalFrame(paneId, generation, { cols, rows });
  }

  private handleTerminalStreamClose(paneId: string, generation: number, reason?: string): void {
    const ts = this.terminalStream;
    if (!ts || ts.paneId !== paneId || ts.generation !== generation) return; // 舊串流關閉：忽略
    this.terminalStream = null;
    this.post({ type: 'terminalFrame', paneId, seq: ts.seq + 1, close: reason ?? '' });
    // 串流因 loss/restarted 結束：若 webview 仍訂閱此 pane，自動重連。
    if (this.terminalSubscribed === paneId) this.scheduleTerminalReattach(paneId);
  }

  private scheduleTerminalReattach(paneId: string): void {
    clearTimeout(this.terminalReattachTimer);
    this.terminalReattachTimer = setTimeout(() => {
      if (this.terminalSubscribed === paneId && !this.terminalStream) {
        void this.subscribeTerminal(paneId).catch(() => undefined);
      }
    }, 1500);
  }

  private teardownTerminalStream(): void {
    clearTimeout(this.terminalReattachTimer);
    const ts = this.terminalStream;
    this.terminalStream = null;
    if (ts) ts.stream.close();
  }

  private async readScreen(paneId: string): Promise<string> {
    return (await this.client.readScreen(paneId)).trimEnd();
  }

  /** 等待畫面切換到指定的選單。 */
  private async waitForMenu(paneId: string, kinds: MenuKind[], timeoutMs = 4000): Promise<{ kind: MenuKind; screen: string }> {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const screen = await this.readScreen(paneId);
      const kind = menuKind(screen);
      if (kinds.includes(kind) || Date.now() > end) return { kind, screen };
      await sleep(150);
    }
  }

  /** 用方向鍵把反白移到目標選項。只用方向鍵，因為數字鍵會直接選擇並寫入全域預設值。 */
  private async highlight(paneId: string, kind: MenuKind, target: string, identity: Partial<QueueTarget>): Promise<boolean> {
    for (let step = 0; step < 30; step++) {
      const { kind: now, screen } = await this.waitForMenu(paneId, [kind], 1500);
      if (now !== kind) return false;
      const key = nextKey(parseMenu(screen), target);
      if (key === 'found') return true;
      if (key === null) return false;
      this.assertPlannerWritable(paneId);
      await this.client.keys(paneId, [key], identity);
      await sleep(80);
    }
    return false;
  }

  /**
   * 在 Codex 的 /model 選單中選擇模型與 effort。最後按 s，只套用到目前 session。
   * 找不到選項時按 Esc 離開選單並回報錯誤。
   */
  private async codexSwitch(paneId: string, model: string, effort: string, options: Partial<QueueTarget> & { idleOnly?: boolean }): Promise<void> {
    const keys = (keys: string[]) => {
      this.assertPlannerWritable(paneId);
      return this.client.keys(paneId, keys, options);
    };
    const fail = async (reason: string): Promise<never> => {
      for (let i = 0; i < 3; i++) {
        if (menuKind(await this.readScreen(paneId)) === 'none') break;
        await keys(['esc']);
        await sleep(200);
      }
      throw new Error(t("Could not change Codex settings: {0}", reason));
    };
    await this.client.send(paneId, '/model', options);
    const opened = await this.waitForMenu(paneId, ['model']);
    if (opened.kind !== 'model') return fail(t("The model menu did not appear."));
    if (!(await this.highlight(paneId, 'model', normalizeLabel(model), options))) return fail(t("Model {0} was not found in the menu.", model));
    await keys(['enter']);
    if ((await this.waitForMenu(paneId, ['effort'])).kind !== 'effort') return fail(t("The effort menu did not appear."));
    const label = effortLabel(effort);
    let menu: MenuKind = 'effort';
    if (!parseMenu(await this.readScreen(paneId)).some((option) => option.name === label)) {
      // Max 與 Ultra 在「More reasoning…」子選單內。
      if (!(await this.highlight(paneId, 'effort', 'more-reasoning', options))) return fail(t("Effort {0} was not found in the menu.", effort));
      await keys(['enter']);
      if ((await this.waitForMenu(paneId, ['advanced'])).kind !== 'advanced') return fail(t("The advanced effort menu did not appear."));
      menu = 'advanced';
    }
    if (!(await this.highlight(paneId, menu, label, options))) return fail(t("Effort {0} was not found in the menu.", effort));
    await keys(['s']);
    const closed = await this.waitForMenu(paneId, ['none'], 3000);
    if (closed.kind !== 'none') return fail(t("The menu did not close."));
  }

  // ---------- tab 與 pane 管理 ----------

  async renameTab(tabId: string): Promise<void> {
    const tab = this.snapshot?.tabs.find((item) => item.tab_id === tabId);
    const label = await vscode.window.showInputBox({ title: t("Rename conversation (tab)"), value: tab?.label ?? '', prompt: t("Enter a new name") });
    if (label === undefined || !label.trim()) return;
    await this.client.renameTab(tabId, label.trim());
    await this.refresh();
  }

  async closeTab(tabId: string): Promise<void> {
    const tab = this.snapshot?.tabs.find((item) => item.tab_id === tabId);
    const agents = (this.snapshot?.panes ?? []).filter((pane) => pane.tab_id === tabId && pane.agent).length;
    const detail = agents ? t("Closing this tab will also stop its agents ({0}).", agents) : t("The terminals in this tab will also close.");
    const choice = await vscode.window.showWarningMessage(t("Close conversation \"{0}\"?", tab?.label ?? tabId), { modal: true, detail }, t("Close"));
    if (choice !== t("Close")) return;
    await this.client.closeTab(tabId);
    await this.collaborationReady;
    if (!this.collaborationError) await this.collaboration.archiveTask(tabId);
    await this.refresh();
  }

  async renamePane(paneId: string): Promise<void> {
    const pane = this.pane(paneId);
    const label = await vscode.window.showInputBox({
      title: t("Rename pane"),
      value: pane?.label ?? pane?.name ?? '',
      prompt: t("Enter a new name. Leave it empty to clear the name."),
    });
    if (label === undefined) return;
    await this.client.renamePane(paneId, label.trim());
    await this.refresh();
  }

  async closePane(paneId: string): Promise<void> {
    const pane = this.pane(paneId);
    const name = pane?.label || pane?.name || pane?.agent || paneId;
    const lastInSpace = this.client.isLastInSpace(paneId) ? ` ${t("This is the last terminal in its Herdr space, so herdr-app will also close the space.")}` : '';
    const detail = (pane?.agent ? t("The agent in this pane will stop.") : t("This terminal will close.")) + lastInSpace;
    const choice = await vscode.window.showWarningMessage(t("Close \"{0}\"?", name), { modal: true, detail }, t("Close"));
    if (choice !== t("Close")) return;
    await this.client.closePane(paneId);
    this.queues.delete(paneId);
    await this.refresh();
  }

  /** 在確認畫面選擇第 number 個選項：用方向鍵移動再按 Enter。 */
  async chooseOption(paneId: string, number: number): Promise<void> {
    this.assertWritable(paneId);
    const identity = queueTarget(this.pane(paneId));
    if (!identity) throw new Error(t("The agent session could not be verified."));
    for (let step = 0; step < 20; step++) {
      const options = parseDialog(await this.readScreen(paneId));
      const current = options.find((option) => option.highlighted);
      if (!current) throw new Error(t("The confirmation screen has already closed."));
      if (!options.some((option) => option.number === number)) throw new Error(t("The selected option is no longer available."));
      if (current.number === number) {
        await this.client.keys(paneId, ['enter'], identity);
        await sleep(300);
        await this.refresh();
        return;
      }
      await this.client.keys(paneId, [number > current.number ? 'down' : 'up'], identity);
      await sleep(80);
    }
    throw new Error(t("The selected option is no longer available."));
  }

  // ---------- @ 與 / 補全 ----------

  async complete(paneId: string, trigger: '/' | '@', query: string): Promise<CompletionItem[]> {
    if (trigger === '@') return this.completeFiles(query);
    const pane = this.pane(paneId);
    const preset = this.presetOf(paneId);
    return this.commands.list(pane?.agent ?? preset?.kind ?? null, this.selectedWorktreePath(), preset?.slashCommands ?? [], query);
  }

  private async completeFiles(query: string): Promise<CompletionItem[]> {
    const root = this.selectedWorktreePath();
    const cleaned = query.replace(/[\[\]{}*?!]/g, '');
    const glob = cleaned ? `**/*${cleaned}*` : '**/*';
    const exclude = '{**/node_modules/**,**/.git/**,**/dist/**,**/out/**,**/.venv/**,**/vendor/**}';
    const uris = await vscode.workspace.findFiles(new vscode.RelativePattern(vscode.Uri.file(root), glob), exclude, 200);
    const lower = cleaned.toLowerCase();
    return uris
      .map((uri) => path.relative(root, uri.fsPath))
      .sort((a, b) => score(a, lower) - score(b, lower) || a.length - b.length)
      .slice(0, 40)
      .map((relative) => ({
        label: path.basename(relative),
        description: path.dirname(relative) === '.' ? '' : path.dirname(relative),
        insert: /\s/.test(relative) ? `@"${relative}" ` : `@${relative} `,
        kind: 'file' as const,
      }));
  }

  /** 從執行中的 agent 讀取完整的 / 指令清單（會在 pane 中打開選單再關閉）。 */
  async refreshCommands(paneId: string): Promise<number> {
    const pane = this.pane(paneId);
    if (!pane?.agent) throw new Error(t("There is no agent in this pane."));
    if (pane.agent_status !== 'idle' && pane.agent_status !== 'done') throw new Error(t("Wait until the agent is idle before refreshing its command list."));
    const identity = queueTarget(pane);
    return this.commands.harvest(pane.agent, {
      type: (text) => this.client.keys(paneId, [text], identity),
      keys: (keys) => this.client.keys(paneId, keys, identity),
      read: () => this.readScreen(paneId),
    });
  }

  // ---------- 附加檔案 ----------

  async pickFiles(): Promise<string[]> {
    const uris = await vscode.window.showOpenDialog({
      canSelectMany: true,
      canSelectFiles: true,
      canSelectFolders: true,
      defaultUri: vscode.Uri.file(this.selectedWorktreePath()),
      openLabel: t("Attach"),
    });
    return (uris ?? []).map((uri) => uri.fsPath);
  }

  /** 拖曳進來的檔案沒有路徑（例如從 Finder 或剪貼簿），先存到暫存資料夾。 */
  async saveDroppedFiles(files: { name: string; base64: string }[]): Promise<string[]> {
    const dir = path.join(os.tmpdir(), 'herdr-vscode', String(Date.now()));
    await fs.mkdir(dir, { recursive: true });
    const saved: string[] = [];
    for (const file of files) {
      const name = path.basename(file.name || 'file').replace(/[^\w.\-\u4e00-\u9fff]/g, '_') || 'file';
      const target = path.join(dir, name);
      await fs.writeFile(target, Buffer.from(file.base64, 'base64'));
      saved.push(target);
    }
    return saved;
  }

  private presetOf(paneId: string): AgentPreset | undefined {
    const memory = this.paneMemory()[paneId];
    return this.presets().find((item) => item.id === memory?.presetId) ?? presetForKind(this.presets(), this.pane(paneId)?.agent);
  }

  async interrupt(paneId: string): Promise<void> {
    this.assertWritable(paneId);
    await this.client.interrupt(paneId, queueTarget(this.pane(paneId)));
  }

  currentState(): ProjectState | null {
    return this.state;
  }

  async exportConversation(paneId: string): Promise<void> {
    const pane = this.pane(paneId);
    if (!pane) throw new Error(t("This pane is closed."));
    const transcript = await this.transcripts.read(pane, true);
    const lines = transcript.messages
      .filter((m) => m.role === 'user' || m.role === 'assistant' || m.role === 'tool')
      .map((m) => {
        if (m.role === 'user') return `## User\n\n${m.text}`;
        if (m.role === 'tool') return `- [${m.tool ?? 'tool'}] ${m.text}`;
        return `## Assistant\n\n${m.text}`;
      });
    if (transcript.source === 'terminal') lines.push(...transcript.messages.map((message) => message.text));
    const doc = await vscode.workspace.openTextDocument({
      language: 'markdown',
      content: lines.join('\n\n') || '# Conversation\n',
    });
    await vscode.window.showTextDocument(doc, { preview: false });
  }

  /**
   * 開啟檔案（可選跳行）。
   * 路徑解析順序：絕對路徑 → pane 的 cwd → foreground_cwd → worktree root。
   * 檔案不存在也開啟（讓 VS Code 建立新檔），但優先選第一個存在者。
   */
  async openFile(paneId: string, filePath: string, line?: number): Promise<void> {
    const pane = this.pane(paneId);
    const candidates: string[] = [];
    if (path.isAbsolute(filePath)) {
      candidates.push(filePath);
    } else {
      const root = this.gitRoot ? this.selectedWorktreePath() : undefined;
      for (const cwd of [pane?.cwd, pane?.foreground_cwd, root]) {
        if (cwd) candidates.push(path.resolve(cwd, filePath));
      }
      if (!candidates.length) candidates.push(path.resolve(filePath));
    }
    let resolved = candidates[0];
    for (const candidate of candidates) {
      try {
        if ((await fs.stat(candidate)).isFile()) { resolved = candidate; break; }
      } catch {
        // 不存在，試下一個基底。
      }
    }
    const selection = line && line > 0 ? new vscode.Range(line - 1, 0, line - 1, 0) : undefined;
    await vscode.window.showTextDocument(vscode.Uri.file(resolved), {
      preview: false,
      ...(selection ? { selection } : {}),
    });
  }

  private launchCheckout(tabId?: string | null): string {
    if (!this.gitRoot) throw new Error(t("No Git project is open."));
    if (!tabId) return this.selectedWorktreePath();
    const tab = this.snapshot?.tabs.find((candidate) => candidate.tab_id === tabId);
    const checkout = this.snapshot?.workspaces.find((workspace) => workspace.workspace_id === tab?.workspace_id)?.cwd;
    if (!checkout) throw new Error(t("The current task could not be found. Refresh and try again."));
    return checkout;
  }
}

function config(): vscode.WorkspaceConfiguration {
  return vscode.workspace.getConfiguration('herdr');
}

function runtimeOptions() {
  const settings = config();
  const userValue = (name: string) => {
    const value = settings.inspect<string>(name);
    return value?.globalValue ?? value?.defaultValue;
  };
  return {
    executable: userValue('coreExecutable'),
    session: userValue('coreSession'),
    socket: userValue('coreSocketPath'),
    appExecutable: userValue('appExecutable'),
  };
}

function executableForKind(kind: string | undefined): string | undefined {
  return AGENT_CATALOG.find((entry) => entry.kind === kind)?.command;
}

function supportsCollaboration(kind: string | undefined): boolean {
  return kind === 'claude' || kind === 'codex';
}

async function findGitRoot(): Promise<string | null> {
  const folders = vscode.workspace.workspaceFolders ?? [];
  const active = vscode.window.activeTextEditor?.document.uri;
  const preferred = active ? vscode.workspace.getWorkspaceFolder(active) : undefined;
  const ordered = preferred ? [preferred, ...folders.filter((folder) => folder !== preferred)] : folders;
  for (const folder of ordered) {
    if (folder.uri.scheme !== 'file') continue;
    try {
      const { stdout } = await run('git', ['-C', folder.uri.fsPath, 'rev-parse', '--show-toplevel']);
      const root = stdout.trim();
      if (root) return root;
    } catch {
      // 不是 git 專案，試下一個資料夾。
    }
  }
  return null;
}

/** 顯示路徑最後兩層，例如 9d81/main。 */
function shortPath(value: string): string {
  return value.split(path.sep).slice(-2).join('/');
}

/** 檔名符合度：檔名開頭相同最好，其次檔名包含，最後路徑包含。 */
function score(relative: string, query: string): number {
  if (!query) return 0;
  const base = path.basename(relative).toLowerCase();
  if (base.startsWith(query)) return 0;
  if (base.includes(query)) return 1;
  return 2;
}

function samePath(a: string, b: string): boolean {
  return path.resolve(a) === path.resolve(b);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function describe(error: unknown): string {
  if (error instanceof HerdrError && error.code === 'connection') {
    return t("{0}. Check herdr-core with hc server status.", error.message);
  }
  return error instanceof Error ? error.message : String(error);
}
