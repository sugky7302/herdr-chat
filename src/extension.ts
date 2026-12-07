import * as vscode from 'vscode';
import { getIntlLocale, setLocale, t } from './l10n.ts';
import { Controller, describe } from './controller';
import type { ConversationDraft, FromWebview, ToWebview } from './shared';
import * as claudeUsage from './claudeUsage';
import { createHash } from 'node:crypto';
import { SettingsService } from './settings/service';
import { createSettingsHost } from './settings/vscodeHost';
import type { SettingsSnapshot } from './settings/types';
import type { MemoryId } from './memory/types';

let activeProvider: HerdrViewProvider | undefined;

export function activate(context: vscode.ExtensionContext): void {
  setLocale(vscode.env.language);
  const provider = new HerdrViewProvider(context);
  activeProvider = provider;
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider('herdr.chat', provider, {
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.commands.registerCommand('herdr.refresh', () => provider.controller.refresh()),
    vscode.commands.registerCommand('herdr.history', () => provider.post({ type: 'navigate', view: 'history' })),
    vscode.commands.registerCommand('herdr.newAgent', () => provider.post({ type: 'navigate', view: 'newAgent' })),
    vscode.commands.registerCommand('herdr.nextAgent', () => provider.post({ type: 'cycleAgent', delta: 1 })),
    vscode.commands.registerCommand('herdr.previousAgent', () => provider.post({ type: 'cycleAgent', delta: -1 })),
    vscode.commands.registerCommand('herdr.settings', () => provider.openSettings()),
    vscode.commands.registerCommand('herdr.enableClaudeUsage', async () => {
      const choice = await vscode.window.showInformationMessage(
        t("Enable Claude usage display?"),
        {
          modal: true,
          detail:
            t("This changes statusLine in ~/.claude/settings.json to save usage data from Claude Code before forwarding it to your existing statusline command. The terminal status line stays the same. Your original settings are backed up and can be restored with \"herdr: Disable Claude Usage Display\"."),
        },
        t("Enable"),
      );
      if (choice !== t("Enable")) return;
      await claudeUsage.install();
      void vscode.window.showInformationMessage(t("Enabled. Five-hour usage will appear after Claude next updates its status line."));
    }),
    vscode.commands.registerCommand('herdr.disableClaudeUsage', async () => {
      await claudeUsage.uninstall();
      void vscode.window.showInformationMessage(t("The original Claude statusLine settings have been restored."));
    }),
    // 開發用：`open "vscode://arvin.herdr-vscode/reload"` 會重新載入視窗，
    // 讓 scripts/install.mjs 不必透過鍵盤自動化（需要輔助使用權限）就能套用新的 vsix。
    vscode.window.registerUriHandler({
      handleUri: async (uri) => {
        if (uri.path.replace(/^\/+/, '') !== 'reload') return;
        await vscode.commands.executeCommand('workbench.action.reloadWindow');
      },
    }),
    provider,
  );
}

export async function deactivate(): Promise<void> {
  const provider = activeProvider;
  try {
    await provider?.dispose();
  } finally {
    if (activeProvider === provider) activeProvider = undefined;
  }
}

interface ConversationSurface {
  readonly webview: vscode.Webview;
  readonly visible: () => boolean;
  readonly mirror: ReturnType<Controller['createTerminalMirror']>;
  readonly editorPaneId?: string;
  paneId: string | null;
  stopTranscript?: () => void;
  ready: boolean;
  disposed: boolean;
}

class HerdrViewProvider implements vscode.WebviewViewProvider, vscode.Disposable {
  readonly controller: Controller;
  private readonly settings: SettingsService;
  private sidebar?: ConversationSurface;
  private readonly editors = new Map<string, vscode.WebviewPanel>();
  private readonly surfaces = new Set<ConversationSurface>();
  private readonly drafts = new Map<string, ConversationDraft>();
  private collaborationState?: Extract<ToWebview, { type: 'collaborationState' }>;
  private settingsRequested = false;
  private disposal?: Promise<void>;

  constructor(private readonly context: vscode.ExtensionContext) {
    const workspaceKey = createHash('sha256').update(
      context.storageUri?.toString() ?? vscode.workspace.workspaceFile?.toString()
        ?? ((vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.toString()).sort().join('\n') || 'empty'),
    ).digest('hex').slice(0, 24);
    this.controller = new Controller(context.workspaceState, (message) => this.post(message), context.globalState, {
      storageDir: vscode.Uri.joinPath(context.globalStorageUri, 'collaboration', workspaceKey).fsPath,
      cliPath: vscode.Uri.joinPath(context.extensionUri, 'dist', 'herdr-collab.cjs').fsPath,
    });
    this.settings = new SettingsService(createSettingsHost(this.controller));
  }

  dispose(): Promise<void> {
    if (this.disposal) return this.disposal;
    for (const panel of this.editors.values()) panel.dispose();
    for (const surface of this.surfaces) this.disposeSurface(surface);
    this.disposal = this.controller.dispose();
    return this.disposal;
  }

  post(message: ToWebview): void {
    if (message.type === 'error') {
      void vscode.window.showErrorMessage(`herdr: ${message.text}`);
      return;
    }
    if (message.type === 'state' || message.type === 'collaborationState') {
      if (message.type === 'collaborationState') this.collaborationState = message;
      for (const surface of this.surfaces) this.postTo(surface, message);
    } else if (this.sidebar) {
      this.postTo(this.sidebar, message);
    }
  }

  private postTo(surface: ConversationSurface, message: ToWebview): void {
    if (surface.ready && !surface.disposed) void surface.webview.postMessage(message);
  }

  async openSettings(): Promise<void> {
    this.settingsRequested = true;
    await vscode.commands.executeCommand('herdr.chat.focus');
    if (this.sidebar?.ready && this.settingsRequested) {
      this.settingsRequested = false;
      this.post({ type: 'navigate', view: 'settings' });
    }
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    if (this.sidebar) this.disposeSurface(this.sidebar);
    const surface = this.createSurface(view.webview, () => view.visible);
    this.sidebar = surface;
    view.onDidChangeVisibility(() => this.updateVisibility(surface));
    view.onDidDispose(() => {
      if (this.sidebar === surface) this.sidebar = undefined;
      this.disposeSurface(surface);
    });
  }

  private openConversationEditor(paneId: string, draft?: ConversationDraft): void {
    const existing = this.editors.get(paneId);
    if (existing) {
      existing.reveal();
      return;
    }
    const agent = this.controller.currentState()?.tabs.flatMap((tab) => tab.agents).find((agent) => agent.paneId === paneId);
    if (!agent) throw new Error(t("This pane is closed."));
    if (draft && !this.drafts.has(paneId)) this.drafts.set(paneId, draft);
    const name = agent.label || agent.name || agent.kind || agent.title || t("Terminal");
    const panel = vscode.window.createWebviewPanel('herdr.conversation', `Herdr · ${name}`, vscode.ViewColumn.Active);
    this.editors.set(paneId, panel);
    const surface = this.createSurface(panel.webview, () => panel.visible, paneId);
    panel.onDidChangeViewState(() => this.updateVisibility(surface));
    panel.onDidDispose(() => {
      this.editors.delete(paneId);
      this.disposeSurface(surface);
    });
  }

  private createSurface(webview: vscode.Webview, visible: () => boolean, editorPaneId?: string): ConversationSurface {
    const mirror = this.controller.createTerminalMirror((message) => this.postTo(surface, message));
    const surface: ConversationSurface = { webview, visible, mirror, editorPaneId, paneId: null, ready: false, disposed: false };
    this.surfaces.add(surface);
    const dist = vscode.Uri.joinPath(this.context.extensionUri, 'dist');
    webview.options = { enableScripts: true, localResourceRoots: [dist] };
    webview.onDidReceiveMessage((message: FromWebview) => {
      if (!surface.disposed) void this.handle(surface, message);
    });
    webview.html = this.html(webview, dist, editorPaneId);
    return surface;
  }

  private disposeSurface(surface: ConversationSurface): void {
    if (surface.disposed) return;
    surface.disposed = true;
    surface.stopTranscript?.();
    surface.mirror.dispose();
    this.surfaces.delete(surface);
  }

  private updateVisibility(surface: ConversationSurface): void {
    if (surface.disposed) return;
    this.observePane(surface);
    if (surface.visible()) this.postTo(surface, { type: 'webviewVisible' });
    else surface.mirror.session.release();
  }

  private observePane(surface: ConversationSurface): void {
    const previous = surface.stopTranscript;
    surface.stopTranscript = surface.visible() && surface.ready && surface.paneId
      ? this.controller.observeTranscript(surface.paneId, (message) => this.postTo(surface, message))
      : undefined;
    previous?.();
  }

  private updateDraft(paneId: string, draft: ConversationDraft, source?: ConversationSurface): void {
    this.drafts.set(paneId, draft);
    for (const peer of this.surfaces) {
      if (peer !== source && (!peer.editorPaneId || peer.editorPaneId === paneId)) {
        this.postTo(peer, { type: 'conversationDraft', paneId, draft });
      }
    }
  }

  private clearSentDraft(paneId: string, submitted: ConversationDraft): void {
    const draft = { ...(this.drafts.get(paneId) ?? submitted) };
    if (draft.text === submitted.text) draft.text = '';
    if (JSON.stringify(draft.attachments ?? []) === JSON.stringify(submitted.attachments ?? [])) draft.attachments = [];
    if (draft.model === submitted.model) draft.modelDirty = false;
    if (draft.effort === submitted.effort) draft.effortDirty = false;
    this.updateDraft(paneId, draft);
  }

  private async handle(surface: ConversationSurface, message: FromWebview): Promise<void> {
    const post = (message: ToWebview) => this.postTo(surface, message);
    const c = this.controller;
    try {
      switch (message.type) {
        case 'ready':
          surface.ready = true;
          surface.paneId = null;
          this.observePane(surface);
          surface.mirror.session.release();
          for (const [paneId, draft] of this.drafts) {
            if (!surface.editorPaneId || paneId === surface.editorPaneId) post({ type: 'conversationDraft', paneId, draft });
          }
          if (this.collaborationState) post(this.collaborationState);
          if (surface === this.sidebar && this.settingsRequested) {
            this.settingsRequested = false;
            post({ type: 'navigate', view: 'settings' });
          }
          const state = c.currentState();
          if (state) post({ type: 'state', state });
          await c.refresh();
          break;
        case 'refresh':
          await c.refresh();
          break;
        case 'openPane':
          surface.paneId = message.paneId;
          this.observePane(surface);
          break;
        case 'openConversationEditor':
          this.openConversationEditor(message.paneId, message.draft);
          break;
        case 'conversationDraft':
          this.updateDraft(message.paneId, message.draft, surface);
          break;
        case 'openTask':
          await c.openTask(message.tabId);
          break;
        case 'saveTaskMemory':
          await this.taskOperation(post, message, 'memory', async () => ({ memoryId: await c.saveTaskMemory(message) }));
          break;
        case 'deleteTaskMemory':
          await this.taskOperation(post, message, 'memory', async () => { await c.deleteTaskMemory(message.tabId, message.memoryId); return { memoryId: message.memoryId }; });
          break;
        case 'prepareHandoff':
          await this.taskOperation(post, message, 'checkpoint', async () => ({ checkpoint: await c.prepareHandoff(message.tabId) }));
          break;
        case 'requestHandoff':
          await this.taskOperation(post, message, 'handoff', async () => { await c.requestHandoff(message.tabId, message.target); return {}; });
          break;
        case 'delegateTask':
          await this.taskOperation(post, message, 'delegate', async () => { await c.delegateTask(message.tabId, message.target, message.text); return {}; });
          break;
        case 'assignPlanner':
          await this.taskOperation(post, message, 'planner', async () => { await c.assignPlanner(message.tabId, message.paneId); return {}; });
          break;
        case 'disableCollaboration':
          await this.taskOperation(post, message, 'planner', async () => { await c.disableCollaboration(message.tabId); return {}; });
          break;
        case 'copyCollaborationPrompt':
          await c.copyCollaborationPrompt(message.tabId);
          break;
        case 'answerTaskRequest':
          await this.taskOperation(post, message, 'answer', async () => { await c.answerTaskRequest(message.tabId, message.requestId, message.text); return {}; });
          break;
        case 'focusPaneInHerdr':
          await c.focusPane(message.paneId);
          break;
        case 'newTab':
          await this.busy(post, t("Creating a new conversation…"), () => c.newTab(message.spaceId));
          break;
        case 'newAgent': {
          if (message.saveAsDefault) await c.saveProjectDefault(message.presetId, message.model, message.effort, message.tabId, message.spaceId);
          const paneId = await this.busy(post, t("Starting agent…"), () =>
            c.newAgent(message.presetId, message.tabId, message.model, message.effort, message.spaceId),
          );
          post({ type: 'state', state: c.currentState()! });
          post({ type: 'openedPane', paneId });
          break;
        }
        case 'send':
          await c.send(message.paneId, message.text, {
            model: message.model,
            effort: message.effort,
            attachments: message.attachments,
          });
          if (message.draft) this.clearSentDraft(message.paneId, message.draft);
          post({ type: 'sendResult', paneId: message.paneId, requestId: message.requestId });
          break;
        case 'chooseOption':
          await c.chooseOption(message.paneId, message.number);
          break;
        case 'renameTab':
          await c.renameTab(message.tabId);
          break;
        case 'closeTab':
          await c.closeTab(message.tabId);
          break;
        case 'renamePane':
          await c.renamePane(message.paneId);
          break;
        case 'closePane':
          await c.closePane(message.paneId);
          break;
        case 'complete':
          post({
            type: 'completions',
            requestId: message.requestId,
            items: await c.complete(message.paneId, message.trigger, message.query),
          });
          break;
        case 'pickFiles':
          post({ type: 'attachments', paneId: message.paneId, paths: await c.pickFiles(message.paneId) });
          break;
        case 'attachClipboardFiles': {
          const paths = await c.clipboardFiles();
          if (paths.length) post({ type: 'attachments', paneId: message.paneId, paths });
          else void vscode.window.showInformationMessage(t("No file was found on the clipboard."));
          break;
        }
        case 'dropUris': {
          const paths = message.uris
            .map((value) => {
              try {
                return vscode.Uri.parse(value.trim()).fsPath;
              } catch {
                return '';
              }
            })
            .filter(Boolean);
          post({ type: 'attachments', paneId: message.paneId, paths });
          break;
        }
        case 'dropFiles':
          post({ type: 'attachments', paneId: message.paneId, paths: await c.saveDroppedFiles(message.files) });
          break;
        case 'refreshCommands': {
          const count = await this.busy(post, t("Reading commands from the agent…"), () => c.refreshCommands(message.paneId));
          void vscode.window.showInformationMessage(t("Updated {0} / commands.", count));
          break;
        }
        case 'keys':
          await c.sendKeys(message.paneId, message.keys);
          break;
        case 'terminalSubscribe':
          if (surface.visible()) await surface.mirror.session.subscribe(message.paneId);
          break;
        case 'terminalUnsubscribe':
          surface.mirror.session.unsubscribe(message.paneId);
          break;
        case 'terminalAck':
          surface.mirror.session.ack(message.paneId, message.streamId, message.seq);
          break;
        case 'openNativeTerminal':
          await c.openNativeTerminal(message.paneId);
          break;
        case 'interrupt':
          await c.interrupt(message.paneId);
          break;
        case 'switchWorktree':
          await c.switchWorktree(message.path);
          break;
        case 'createWorktree':
          await this.busy(post, t("Creating worktree…"), () => c.createWorktree(message.branch));
          break;
        case 'createWorkspace':
          await this.busy(post, t("Creating workspace…"), () => c.createWorkspace());
          break;
        case 'openSettings':
          if (surface.editorPaneId) await this.openSettings();
          else post({ type: 'navigate', view: 'settings' });
          break;
        case 'openVSCodeSettings':
          await vscode.commands.executeCommand('workbench.action.openSettings', '@ext:arvin.herdr-vscode');
          break;
        case 'loadSettings':
          try {
            post({ type: 'settingsState', requestId: message.requestId, snapshot: await this.settings.load(message.scope) });
          } catch (error) {
            post({ type: 'settingsState', requestId: message.requestId, error: describe(error) });
          }
          break;
        case 'saveAgentSettings':
          await this.settingsOperation(post, message.operationId, async () => ({ snapshot: await this.settings.save(message.scope, message.revision, message.presets) }));
          break;
        case 'resetAgentSettings':
          await this.settingsOperation(post, message.operationId, async () => ({ snapshot: await this.settings.reset(message.scope, message.revision) }));
          break;
        case 'runIntegration':
          await this.settingsOperation(post, message.operationId, () => this.settings.runIntegration(message.scope, message.target, message.action));
          break;
        case 'openAgentDocs':
          await vscode.env.openExternal(vscode.Uri.parse(this.settings.docsUrl(message.catalogId)));
          break;
        case 'openSkillFile':
          await vscode.window.showTextDocument(vscode.Uri.file(await this.settings.skillPath(message.skillId)), { preview: false });
          break;
        case 'exportConversation':
          await c.exportConversation(message.paneId);
          break;
        case 'openFile':
          await c.openFile(message.paneId, message.path, message.line);
          break;
      }
    } catch (error) {
      if (message.type === 'send') {
        post({ type: 'sendResult', paneId: message.paneId, requestId: message.requestId, error: describe(error) });
      } else {
        this.post({ type: 'error', text: describe(error) });
      }
    }
  }

  private async settingsOperation(post: (message: ToWebview) => void, operationId: string, work: () => Promise<{ snapshot: SettingsSnapshot; output?: string }>): Promise<void> {
    try {
      post({ type: 'settingsOperation', operationId, ...await work() });
      this.controller.scheduleRefresh(0);
    } catch (error) {
      post({ type: 'settingsOperation', operationId, error: describe(error) });
    }
  }

  /** Correlated replies keep an async result attached to its original problem and draft. */
  private async taskOperation(
    post: (message: ToWebview) => void,
    message: { tabId: string; operationId: string },
    kind: Extract<ToWebview, { type: 'taskOperation' }>['kind'],
    work: () => Promise<{ memoryId?: MemoryId; checkpoint?: string }>,
  ): Promise<void> {
    try {
      const result = await work();
      post({ type: 'taskOperation', tabId: message.tabId, operationId: message.operationId, kind, ...result });
    } catch (error) {
      post({ type: 'taskOperation', tabId: message.tabId, operationId: message.operationId, kind, error: describe(error) });
    }
  }

  private async busy<T>(post: (message: ToWebview) => void, text: string, work: () => Promise<T>): Promise<T> {
    post({ type: 'busy', busy: true, text });
    try {
      return await work();
    } finally {
      post({ type: 'busy', busy: false });
    }
  }

  private html(webview: vscode.Webview, dist: vscode.Uri, paneId?: string): string {
    const script = webview.asWebviewUri(vscode.Uri.joinPath(dist, 'webview.js'));
    const style = webview.asWebviewUri(vscode.Uri.joinPath(dist, 'webview.css'));
    const nonce = Array.from({ length: 32 }, () => Math.floor(Math.random() * 36).toString(36)).join('');
    return `<!doctype html>
<html lang="${getIntlLocale()}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<link rel="stylesheet" href="${style}">
</head>
<body${paneId ? ` data-editor-pane="${encodeURIComponent(paneId)}"` : ''}>
<div id="app"></div>
<script nonce="${nonce}" src="${script}"></script>
</body>
</html>`;
  }
}
