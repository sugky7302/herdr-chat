// extension 與 webview 共用的訊息格式。
import type { CollaborationTask } from './collaboration/types';
import type { AgentPreset } from './presets';
import type { SettingsScope, SettingsSnapshot } from './settings/types';
import type { MemoryId, MemoryProvider } from './memory/types';

import type { AgentStatus } from './herdr/types';
export type { AgentStatus } from './herdr/types';

export interface PresetView {
  id: string;
  label: string;
  models: string[];
  efforts: string[];
  defaultModel?: string;
  defaultEffort?: string;
  canSwitchModel: boolean;
  canSwitchEffort: boolean;
  /** 自動啟動與等待需要 Herdr 能識別的 agent kind。 */
  canAutomate?: boolean;
  enabled?: boolean;
}

export interface WorktreeView {
  path: string;
  branch: string;
  workspaceId: string | null;
  current: boolean;
}

export interface AgentView {
  paneId: string;
  /** pane 標籤（使用者自訂名稱）。 */
  label: string | null;
  name: string | null;
  kind: string | null;
  presetId: string | null;
  status: AgentStatus | 'shell';
  title: string;
  focused: boolean;
}

export interface SpaceView {
  id: string;
  label: string;
  cwd: string;
  focused: boolean;
  projectWorktree: boolean;
  desktop: boolean;
}

export interface TabView {
  tabId: string;
  spaceId?: string;
  label: string;
  number: number;
  focused: boolean;
  status: AgentStatus | 'shell';
  agents: AgentView[];
}

export interface ProjectState {
  connected: boolean;
  claudeMemEnabled?: boolean;
  error?: string;
  /** VS Code 目前沒有開啟 git 專案時為 null。 */
  repoName: string | null;
  repoRoot: string | null;
  worktrees: WorktreeView[];
  /** 目前 worktree 對應的 herdr workspace。尚未建立時為 null。 */
  workspaceId: string | null;
  workspaceLabel: string | null;
  canCreateDesktopSpace?: boolean;
  spaces: SpaceView[];
  tabs: TabView[];
  presets: PresetView[];
}

export type ChatRole = 'user' | 'assistant' | 'tool' | 'terminal' | 'notice';

export interface ChatMessage {
  /** 跨重讀穩定的訊息識別碼（優先使用來源 ID，無則依 role+前綴雜湊+序號產生）。 */
  id: string;
  role: ChatRole;
  text: string;
  /** 工具呼叫的名稱，例如 Bash。 */
  tool?: string;
  /** 訊息開始時間（Unix 毫秒）。 */
  timestamp?: number;
  /** 訊息結束時間（Unix 毫秒，合併多筆訊息時使用）。 */
  endTimestamp?: number;
  /** 完整工具輸入（tool card 展開時顯示；text 仍為摺疊用的摘要行）。 */
  toolInput?: string;
  /** toolInput 過大被截斷時為 true。 */
  toolInputTruncated?: boolean;
  /** 工具輸出（tool result，預設摺疊、可展開）。 */
  toolResult?: string;
  /** toolResult 過大被截斷時為 true。 */
  toolResultTruncated?: boolean;
  /** 結構化 unified diff。 */
  diff?: { path: string; hunks: string };
}

export interface Usage {
  /** 目前上下文使用的 token 數（最後一次請求）。 */
  contextTokens?: number;
  /** 模型的上下文上限。紀錄中沒有時為 undefined。 */
  contextWindow?: number;
  /** 整段對話累計的 token 數（輸入含快取 + 輸出）。 */
  totalTokens?: number;
  outputTokens?: number;
  /** 方案額度已使用的百分比（Codex 才有）。 */
  rateLimitPercent?: number;
  rateLimitWindowMinutes?: number;
  /** 方案額度的重設時間（Unix 秒）。 */
  rateLimitResetsAt?: number;
  /** 第二個額度視窗（例如 Claude 的 7 天用量）。 */
  secondaryPercent?: number;
  secondaryWindowMinutes?: number;
  secondaryResetsAt?: number;
}

export interface ConversationDraft {
  text: string;
  model?: string;
  effort?: string;
  modelDirty?: boolean;
  effortDirty?: boolean;
  attachments?: string[];
}

export interface CompletionItem {
  label: string;
  insert: string;
  description?: string;
  kind: 'command' | 'file';
}

export interface Transcript {
  paneId: string;
  source: 'claude' | 'codex' | 'agy' | 'pi' | 'terminal';
  messages: ChatMessage[];
  model?: string;
  effort?: string;
  usage?: Usage;
  /** agent 跳出的確認畫面中的選項。 */
  dialog?: { number: number; text: string; highlighted: boolean; description?: string }[];
  dialogTitle?: string;
  dialogQuestion?: string;
}

/**
 * transcriptPatch 的中繼資料差量。
 * 明確清除欄位時使用 null（避免 undefined 在 JSON 序列化時被省略導致舊值殘留）。
 */
export interface TranscriptPatchMeta {
  model?: string | null;
  effort?: string | null;
  usage?: Usage | null;
  dialog?: Transcript['dialog'] | null;
  dialogTitle?: string | null;
  dialogQuestion?: string | null;
}

export interface TranscriptPatch {
  type: 'transcriptPatch';
  paneId: string;
  revision: number;
  append?: ChatMessage[];
  updateLast?: ChatMessage;
  meta?: TranscriptPatchMeta;
}

export type ToWebview =
  | { type: 'state'; state: ProjectState }
  | { type: 'collaborationState'; tasks: CollaborationTask[] }
  | { type: 'taskOperation'; tabId: string; operationId: string; kind: 'memory' | 'handoff' | 'delegate' | 'planner' | 'checkpoint' | 'answer'; error?: string; memoryId?: MemoryId; checkpoint?: string }
  | { type: 'transcript'; transcript: Transcript; revision?: number }
  | TranscriptPatch
  | { type: 'navigate'; view: 'history' | 'newAgent' | 'settings' }
  | { type: 'cycleAgent'; delta: 1 | -1 }
  | { type: 'settingsState'; requestId: string; snapshot?: SettingsSnapshot; error?: string }
  | { type: 'settingsOperation'; operationId: string; snapshot?: SettingsSnapshot; error?: string; output?: string }
  | { type: 'openedPane'; paneId: string }
  | { type: 'webviewVisible' }
  | { type: 'conversationDraft'; paneId: string; draft: ConversationDraft }
  | { type: 'completions'; requestId: number; items: CompletionItem[] }
  | { type: 'attachments'; paneId: string; paths: string[] }
  | { type: 'sendResult'; paneId: string; requestId: number; error?: string }
  | { type: 'busy'; busy: boolean; text?: string }
  | { type: 'error'; text: string }
  | {
      type: 'terminalFrame';
      paneId: string;
      streamId: number;
      /** 每次推送到 webview 的串流序號（由 host 遞增）。 */
      seq: number;
      /** 重置畫面並套用 cols/rows（新訂閱或重連時）。 */
      reset?: boolean;
      cols?: number;
      rows?: number;
      /** VT 位元組（含 ANSI）。 */
      data?: string;
      /** 串流結束原因（JSON 字串或人可讀文字）。 */
      close?: string;
    };

export type FromWebview =
  | { type: 'ready' }
  | { type: 'refresh' }
  | { type: 'openPane'; paneId: string | null }
  | { type: 'openConversationEditor'; paneId: string; draft?: ConversationDraft }
  | { type: 'conversationDraft'; paneId: string; draft: ConversationDraft }
  | { type: 'openTask'; tabId: string }
  | { type: 'saveTaskMemory'; tabId: string; operationId: string; title: string; text: string; provider?: MemoryProvider; source?: { paneId: string; messageIndex: number; role: ChatRole; text: string } }
  | { type: 'deleteTaskMemory'; tabId: string; operationId: string; memoryId: MemoryId }
  | { type: 'prepareHandoff'; tabId: string; operationId: string }
  | { type: 'requestHandoff'; tabId: string; operationId: string; target: { paneId: string } | { presetId: string }; reason?: string }
  | { type: 'delegateTask'; tabId: string; operationId: string; target: { paneId: string } | { presetId: string }; text: string }
  | { type: 'assignPlanner'; tabId: string; paneId: string; operationId: string }
  | { type: 'disableCollaboration'; tabId: string; operationId: string }
  | { type: 'copyCollaborationPrompt'; tabId: string }
  | { type: 'answerTaskRequest'; tabId: string; requestId: string; operationId: string; text: string }
  | { type: 'focusPaneInHerdr'; paneId: string }
  | { type: 'newTab'; spaceId: string }
  | { type: 'newAgent'; presetId: string; tabId: string | null; spaceId?: string; model?: string; effort?: string; saveAsDefault?: boolean }
  | {
      type: 'send';
      requestId: number;
      paneId: string;
      text: string;
      model?: string;
      effort?: string;
      attachments?: string[];
      draft?: ConversationDraft;
    }
  | { type: 'chooseOption'; paneId: string; number: number }
  | { type: 'renameTab'; tabId: string }
  | { type: 'closeTab'; tabId: string }
  | { type: 'renamePane'; paneId: string }
  | { type: 'closePane'; paneId: string }
  | { type: 'complete'; requestId: number; paneId: string; trigger: '/' | '@'; query: string }
  | { type: 'pickFiles'; paneId: string }
  | { type: 'attachClipboardFiles'; paneId: string }
  | { type: 'dropUris'; paneId: string; uris: string[] }
  | { type: 'dropFiles'; paneId: string; files: { name: string; base64: string }[] }
  | { type: 'refreshCommands'; paneId: string }
  | { type: 'interrupt'; paneId: string }
  | { type: 'keys'; paneId: string; keys: string[] }
  | { type: 'terminalSubscribe'; paneId: string; observe: true }
  | { type: 'terminalUnsubscribe'; paneId: string }
  | { type: 'terminalAck'; paneId: string; streamId: number; seq: number }
  | { type: 'openNativeTerminal'; paneId: string }
  | { type: 'switchWorktree'; path: string }
  | { type: 'createWorktree'; branch: string }
  | { type: 'createWorkspace' }
  | { type: 'loadSettings'; requestId: string; scope: SettingsScope }
  | { type: 'saveAgentSettings'; operationId: string; scope: SettingsScope; revision: string; presets: AgentPreset[] }
  | { type: 'resetAgentSettings'; operationId: string; scope: SettingsScope; revision: string }
  | { type: 'runIntegration'; operationId: string; scope: SettingsScope; target: string; action: 'install' | 'uninstall' }
  | { type: 'openAgentDocs'; catalogId: string }
  | { type: 'openSkillFile'; skillId: string }
  | { type: 'openVSCodeSettings' }
  | { type: 'openSettings' }
  | { type: 'exportConversation'; paneId: string }
  | { type: 'openFile'; paneId: string; path: string; line?: number };

/**
 * pane ID 可能是 `core:<hash>:terminal:t1y`。UI 只顯示短地址（t1y），完整 ID 留在 title。
 * 不是這種格式時原樣回傳。
 */
export function shortPaneId(paneId: string): string {
  const match = /(?:^|:)terminal:([^:]+)$/.exec(paneId);
  if (!match) return paneId;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}
