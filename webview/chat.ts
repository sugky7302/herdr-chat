// 對話頁：Copilot 樣式的訊息列表與輸入框。

import { getIntlLocale, t } from '../src/l10n.ts';
import { shortModel } from '../src/modelName';
import type { AgentView, ChatMessage, CompletionItem, FromWebview, PresetView, Transcript, TranscriptPatch } from '../src/shared';
import { isUnifiedDiff, renderCodeBlock, renderDiffBlock, renderMarkdown } from './markdown';
import type { TerminalDrawer } from './terminalDrawer';

type Child = Node | string | null | undefined | false;

export interface ChatHost {
  send(message: FromWebview): void;
  persist(): void;
  h<K extends keyof HTMLElementTagNameMap>(tag: K, props?: Record<string, any>, ...children: Child[]): HTMLElementTagNameMap[K];
  icon(name: string): HTMLElement;
  agent(paneId: string): AgentView | undefined;
  preset(agent: AgentView | undefined): PresetView | undefined;
  drafts: Record<string, Draft>;
  terminalDrawer: TerminalDrawer;
  saveMemory?(paneId: string, message: ChatMessage, messageIndex: number, selectedText?: string): void;
  readOnly?(paneId: string): string | undefined;
}

export interface Draft {
  text: string;
  model?: string;
  effort?: string;
  modelDirty?: boolean;
  effortDirty?: boolean;
  attachments?: string[];
}

interface CompletionState {
  trigger: '/' | '@';
  start: number;
  query: string;
  items: CompletionItem[];
  index: number;
  requestId: number;
}

interface QueueEdit {
  id: number;
  text: string;
  attachments: string[];
  saving: boolean;
  error?: string;
}

const SCREEN_KEYS: { label: string; keys: string[]; title: string }[] = [
  { label: '↑', keys: ['up'], title: "Up" },
  { label: '↓', keys: ['down'], title: "Down" },
  { label: 'Enter', keys: ['enter'], title: "Confirm" },
  { label: 'Esc', keys: ['esc'], title: "Cancel" },
  { label: 'Tab', keys: ['tab'], title: 'Tab' },
  { label: 'Ctrl+C', keys: ['ctrl+c'], title: "Interrupt" },
];

const MAX_DROP_BYTES = 25 * 1024 * 1024;
/** 「傳送中」訊息最多顯示的時間。 */
const PENDING_MS = 15000;

interface TurnItem {
  message: ChatMessage;
  index: number;
}

interface RenderedPlainMessage {
  kind: 'assistant' | 'terminal';
  body: HTMLElement;
  actions?: HTMLElement;
  messageRef: { message: ChatMessage; index: number };
  text: string;
}

interface RenderedCommandGroup {
  el: HTMLDetailsElement;
  summary: HTMLElement;
  summarySig: string;
  listSig: string;
}

interface RenderedAssistantTurn {
  kind: 'assistantTurn';
  el: HTMLElement;
  content: HTMLElement;
  sig: string;
  hasTools: boolean;
  plainMsgs: Map<string, RenderedPlainMessage>;
  outerDetails?: HTMLDetailsElement;
  outerSummary?: HTMLElement;
  outerSummarySig?: string;
  logBody?: HTMLElement;
  logBodySig?: string;
  cmdGroups?: Map<string, RenderedCommandGroup>;
}

interface RenderedSimpleNode {
  kind: 'notice' | 'pending' | 'thinking';
  el: HTMLElement;
  sig: string;
}

type RenderedChildNode = RenderedAssistantTurn | RenderedSimpleNode;

interface RenderedExchange {
  kind: 'exchange';
  el: HTMLElement;
  userEl: HTMLElement;
  userSig: string;
  userMsgRef: { message: ChatMessage; index: number };
  children: Map<string, RenderedChildNode>;
}

type RenderedTopNode = RenderedExchange | RenderedChildNode;

type DesiredChildBlock =
  | { kind: 'notice'; key: string; message: ChatMessage; index: number }
  | { kind: 'assistantTurn'; key: string; items: TurnItem[]; userText: string; userTs?: number; turnStart: number };

type DesiredTopBlock =
  | { kind: 'exchange'; key: string; user: TurnItem; children: DesiredChildBlock[] }
  | DesiredChildBlock
  | { kind: 'pending'; key: string; item: { text: string; attachments?: string[]; at: number } }
  | { kind: 'thinking'; key: 'thinking' };

function messageKey(message: ChatMessage, index: number): string {
  return message.id ? message.id : `idx:${index}:${message.role}`;
}

export class ChatView {
  transcript: Transcript | null = null;
  readonly screenOpen = new Set<string>();
  /** 已送出、還沒出現在紀錄中的訊息。 */
  private pending: Record<string, { text: string; attachments?: string[]; at: number }[]> = {};
  private queueEdits: Record<string, QueueEdit> = {};
  private paneId: string | null = null;
  private messages: HTMLElement | null = null;
  private composer: HTMLElement | null = null;
  private scrollButton: HTMLElement | null = null;
  private composerKey = '';
  private slotKeys = { mode: '', dialog: '', queue: '', chips: '', toolbar: '' };
  private lastRevision = -1;
  private resyncRequestedPane: string | null = null;
  private topNodes = new Map<string, RenderedTopNode>();
  private loadingEl: HTMLElement | null = null;
  private input: HTMLTextAreaElement | null = null;
  private composingElement: HTMLTextAreaElement | null = null;
  private composerParts: { dialog: HTMLElement; queue: HTMLElement; mode: HTMLElement; chips: HTMLElement; toolbar: HTMLElement; form: HTMLFormElement } | null = null;
  private completion: CompletionState | null = null;
  private completionTimer: number | undefined;
  private nextRequestId = 1;
  private stickToBottom = true;
  /** 保留手動開關狀態；目前回合完成時自動摺疊。 */
  private readonly toolGroups = new Map<string, { open: boolean; active: boolean }>();
  /** 進行中回合的即時秒數計時器與起始時間。 */
  private thinkingTimer: number | undefined;
  private activeTurnStart = new Map<string, number>();
  /** 目前開啟的標籤選單。 */
  private openPicker: 'model' | 'effort' | null = null;
  /** 點擊 `/` 按鈕開啟的 Claude 樣式動作選單。 */
  private actionMenuOpen = false;
  private actionMenuQuery = '';
  private actionMenuIndex = 0;
  private actionMenuSlashItems: CompletionItem[] = [];
  private actionMenuRequestId = 0;
  private actionMenuFlaggedSwitch = true;
  private actionMenuThinking = true;

  constructor(private readonly host: ChatHost) {
    this.installDrop();
  }

  /** 建立對話頁的主體。工具列由呼叫端負責。 */
  mount(paneId: string): HTMLElement[] {
    const { h } = this.host;
    this.rememberToolGroups();
    if (this.paneId !== paneId) {
      this.stickToBottom = true;
      this.completion = null;
      this.actionMenuOpen = false;
      this.actionMenuQuery = '';
      this.resyncRequestedPane = null;
    }
    this.paneId = paneId;
    this.composerKey = '';
    this.slotKeys = { mode: '', dialog: '', queue: '', chips: '', toolbar: '' };
    this.topNodes.clear();
    this.loadingEl = null;
    this.input = null;
    this.composingElement = null;
    this.composerParts = null;
    const previous = this.messages;
    const keepScroll = previous && !this.stickToBottom ? previous.scrollTop : null;
    this.messages = h('div', { class: 'messages', role: 'log', 'aria-live': 'polite' });
    this.messages.addEventListener('scroll', () => this.onScroll());
    this.messages.addEventListener('click', (event) => this.onFileLinkClick(event));
    this.scrollButton = h(
      'button',
      {
        class: 'scroll-bottom',
        title: t("Scroll to latest message"),
        'aria-label': t("Scroll to latest message"),
        onclick: () => this.scrollToBottom(true),
      },
      this.host.icon('down'),
    );
    this.composer = h('div', { class: 'composer' });
    const wrap = h('div', { class: 'messages-wrap' }, this.messages, this.scrollButton);
    this.renderBody();
    const messages = this.messages;
    requestAnimationFrame(() => {
      if (this.messages !== messages || !messages.isConnected) return;
      if (this.stickToBottom) this.scrollToBottom();
      else if (keepScroll !== null) messages.scrollTop = keepScroll;
    });
    return [wrap, this.host.terminalDrawer.root, this.composer];
  }

  /** 更新目前窗格的內容，不重建聊天區。 */
  refresh(): void {
    this.renderBody();
  }

  private prunePending(paneId: string, transcript: Transcript): boolean {
    const list = this.pending[paneId];
    if (!list?.length) return false;
    const seen = transcript.messages.filter((m) => m.role === 'user').map((m) => m.text);
    const queued = (transcript.queue ?? []).map((item) => item.text);
    const now = Date.now();
    // 紀錄中出現、已進入佇列，或超過 15 秒的「傳送中」訊息都移除，避免同一則訊息顯示兩次。
    const next = list.filter(
      (item) =>
        now - item.at < PENDING_MS &&
        !queued.includes(item.text) &&
        !seen.some((existing) => existing.includes(item.text.trim())),
    );
    this.pending[paneId] = next;
    return next.length !== list.length;
  }

  private requestTranscriptResync(paneId: string): void {
    if (this.resyncRequestedPane === paneId) return;
    this.resyncRequestedPane = paneId;
    this.host.send({ type: 'openPane', paneId });
  }

  setTranscript(next: Transcript): void {
    this.prunePending(next.paneId, next);
    this.transcript = next;
    this.lastRevision = 0;
    this.resyncRequestedPane = null;
    this.renderBody();
  }

  /**
   * 增量套用 transcriptPatch：
   * - 嚴格驗證 revision 連續性（必須等於 lastRevision + 1）與 updateLast 目標 id；
   * - 任何缺號或目標失配都不覆蓋現有訊息，改向 host 要求新的完整快照；
   * - 支援以 null 明確清除 meta 欄位（避免 JSON 序列化省略 undefined 造成舊值殘留）。
   */
  applyPatch(patch: TranscriptPatch): void {
    if (!this.transcript || this.transcript.paneId !== patch.paneId) {
      if (this.paneId === patch.paneId) this.requestTranscriptResync(patch.paneId);
      return;
    }
    if (patch.revision <= this.lastRevision) return;
    if (patch.revision !== this.lastRevision + 1) {
      this.requestTranscriptResync(patch.paneId);
      return;
    }
    if (patch.updateLast) {
      const lastIdx = this.transcript.messages.length - 1;
      if (lastIdx < 0 || !patch.updateLast.id || this.transcript.messages[lastIdx].id !== patch.updateLast.id) {
        this.requestTranscriptResync(patch.paneId);
        return;
      }
    }
    this.lastRevision = patch.revision;

    let messagesChanged = false;
    if (patch.updateLast) {
      const lastIdx = this.transcript.messages.length - 1;
      this.transcript.messages[lastIdx] = { ...patch.updateLast };
      messagesChanged = true;
    }
    if (patch.append?.length) {
      this.transcript.messages.push(...patch.append.map((item) => ({ ...item })));
      messagesChanged = true;
    }

    let metaChanged = false;
    let onlyUsageChanged = false;
    if (patch.meta) {
      const meta = patch.meta;
      const keys = Object.keys(meta) as (keyof typeof meta)[];
      onlyUsageChanged = keys.length === 1 && keys[0] === 'usage' && meta.usage != null;
      if ('model' in meta) this.transcript.model = meta.model ?? undefined;
      if ('effort' in meta) this.transcript.effort = meta.effort ?? undefined;
      if ('usage' in meta) this.transcript.usage = meta.usage ?? undefined;
      if ('queue' in meta) this.transcript.queue = meta.queue;
      if ('dialog' in meta) this.transcript.dialog = meta.dialog && meta.dialog.length ? meta.dialog : undefined;
      if ('dialogTitle' in meta) this.transcript.dialogTitle = meta.dialogTitle ?? undefined;
      if ('dialogQuestion' in meta) this.transcript.dialogQuestion = meta.dialogQuestion ?? undefined;
      if ('screen' in meta) this.transcript.screen = meta.screen ?? undefined;
      metaChanged = keys.length > 0;
    }

    const pendingChanged = this.prunePending(patch.paneId, this.transcript);
    if (this.paneId !== patch.paneId || !this.messages) return;

    const stick = this.stickToBottom;
    const scrollTop = this.messages.scrollTop;
    if (messagesChanged || pendingChanged) this.reconcileMessages();
    if (metaChanged) {
      if (onlyUsageChanged && this.patchUsageInPlace(this.transcript)) {
        // 僅用量變動時原地更新 .usage 徽章，不動工具列與已開啟的下拉選單。
      } else {
        this.renderComposer();
      }
    }
    if (this.messages.isConnected) {
      if (stick) this.scrollToBottom();
      else this.messages.scrollTop = scrollTop;
    }
    this.scrollButton?.classList.toggle('visible', !stick);
  }

  private patchUsageInPlace(transcript: Transcript): boolean {
    if (!this.composerParts || !transcript.usage) return false;
    const existing = this.composerParts.toolbar.querySelector<HTMLElement>('.usage');
    if (!existing) return false;
    existing.replaceWith(this.renderUsage(transcript));
    return true;
  }

  clearTranscript(): void {
    this.transcript = null;
    this.lastRevision = -1;
    this.resyncRequestedPane = null;
  }

  finishQueueEdit(paneId: string, id: number, error?: string): void {
    const edit = this.queueEdits[paneId];
    if (!edit || edit.id !== id) return;
    if (error) {
      edit.saving = false;
      edit.error = error;
    } else {
      delete this.queueEdits[paneId];
    }
    if (this.paneId !== paneId) return;
    this.composerKey = '';
    this.renderComposer();
    document.getElementById(`composer-${paneId}`)?.focus();
  }

  private cancelQueueEdit(paneId: string): void {
    if (this.queueEdits[paneId]?.saving) return;
    delete this.queueEdits[paneId];
    this.closeCompletion();
    this.composerKey = '';
    this.renderComposer();
    document.getElementById(`composer-${paneId}`)?.focus();
  }

  onCompletions(requestId: number, items: CompletionItem[]): void {
    if (this.actionMenuOpen && requestId === this.actionMenuRequestId) {
      this.actionMenuSlashItems = items;
      this.actionMenuIndex = 0;
      this.renderCompletion();
      return;
    }
    if (!this.completion || this.completion.requestId !== requestId) return;
    this.completion.items = items;
    this.completion.index = 0;
    this.renderCompletion();
  }

  addAttachments(paneId: string, paths: string[]): void {
    if (paths.length) this.flash(t("Files attached: {0}", paths.length));
    const draft = this.draft(paneId);
    draft.attachments = [...new Set([...(draft.attachments ?? []), ...paths])];
    this.host.persist();
    if (this.paneId === paneId) {
      this.composerKey = '';
      this.renderComposer();
    }
  }

  private draft(paneId: string): Draft {
    return (this.host.drafts[paneId] ??= { text: '' });
  }

  // ---------- 捲動 ----------

  private atBottom(): boolean {
    const m = this.messages;
    return !m || m.scrollHeight - m.scrollTop - m.clientHeight < 32;
  }

  private onScroll(): void {
    this.stickToBottom = this.atBottom();
    this.scrollButton?.classList.toggle('visible', !this.stickToBottom);
  }

  private scrollToBottom(smooth = false): void {
    if (!this.messages) return;
    this.messages.scrollTo({ top: this.messages.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
    this.stickToBottom = true;
    this.scrollButton?.classList.remove('visible');
  }

  /** 點擊 markdown 或 tool card 中的檔案路徑連結，請 host 開啟並跳行。 */
  private onFileLinkClick(event: Event): void {
    const target = (event.target as Element | null)?.closest?.('.file-link');
    if (!target || !this.paneId) return;
    const path = target.getAttribute('data-path');
    if (!path) return;
    const lineText = target.getAttribute('data-line');
    const line = lineText ? Number(lineText) : undefined;
    this.host.send({
      type: 'openFile',
      paneId: this.paneId,
      path,
      ...(line !== undefined && Number.isFinite(line) ? { line } : {}),
    });
  }

  // ---------- 訊息 ----------

  /** 在重建訊息前保存原生 details 狀態，不依賴非同步的 toggle 事件。 */
  private rememberToolGroups(): string | undefined {
    let focused: string | undefined;
    for (const group of this.messages?.querySelectorAll<HTMLDetailsElement>('.tool-group') ?? []) {
      const key = group.dataset.toolKey!;
      const state = this.toolGroups.get(key);
      if (state) state.open = group.open;
      if (group.contains(document.activeElement)) focused = key;
    }
    return focused;
  }

  private renderBody(): void {
    if (!this.paneId || !this.messages) return;
    const stick = this.stickToBottom;
    const scrollTop = this.messages.scrollTop;
    this.reconcileMessages();
    this.renderComposer();
    if (this.messages.isConnected) {
      if (stick) this.scrollToBottom();
      else this.messages.scrollTop = scrollTop;
    }
    this.scrollButton?.classList.toggle('visible', !stick);
  }

  /**
   * 增量比對並更新 .messages DOM：
   * - 僅在尚未載入 transcript（loading）時顯示佔位節點；
   * - 已有訊息時依穩定 block key / message.id 原地新增或修補，不整棵 replaceChildren。
   */
  private reconcileMessages(): void {
    if (!this.paneId || !this.messages) return;
    const paneId = this.paneId;
    const { h } = this.host;
    const transcript = this.transcript?.paneId === paneId ? this.transcript : null;
    const agent = this.host.agent(paneId);

    if (!transcript) {
      if (!this.loadingEl || !this.loadingEl.isConnected) {
        this.topNodes.clear();
        this.loadingEl = h('div', { class: 'muted pad' }, h('span', { class: 'spinner' }), t("Loading conversation…"));
        this.messages.replaceChildren(this.loadingEl);
      }
      this.syncThinkingTimer();
      return;
    }

    if (this.loadingEl) {
      this.loadingEl.remove();
      this.loadingEl = null;
    }

    const focusedTool = this.rememberToolGroups();
    const desired = this.buildLogicalBlocks(transcript, agent, paneId);
    const messages = transcript.messages;
    const lastUser = messages.reduce((last, message, index) => (message.role === 'user' ? index : last), -1);
    const lastIndex = messages.length - 1;
    const agentName = agent?.label || agent?.name || agent?.kind || 'agent';
    const working = agent?.status === 'working';
    const finished = agent?.status === 'idle' || agent?.status === 'done' || agent?.status === 'shell';
    const occurrences = new Map<string, number>();

    const nextKey = (identity: string) => {
      const occurrence = occurrences.get(identity) ?? 0;
      occurrences.set(identity, occurrence + 1);
      return JSON.stringify([identity, occurrence]);
    };

    const desiredKeys = new Set<string>();
    const orderedEls: HTMLElement[] = [];

    for (const block of desired) {
      desiredKeys.add(block.key);
      if (block.kind === 'exchange') {
        const node = this.reconcileExchange(block, {
          agent, agentName, working, finished, lastUser, lastIndex, nextKey,
        });
        this.topNodes.set(block.key, node);
        orderedEls.push(node.el);
      } else if (block.kind === 'assistantTurn' || block.kind === 'notice') {
        const prev = this.topNodes.get(block.key);
        const node = this.reconcileChildBlock(
          block,
          prev && prev.kind !== 'exchange' ? prev : undefined,
          { agent, agentName, working, finished, lastUser, lastIndex, nextKey },
        );
        if (prev && prev.el !== node.el) prev.el.replaceWith(node.el);
        this.topNodes.set(block.key, node);
        orderedEls.push(node.el);
      } else if (block.kind === 'pending') {
        const sig = JSON.stringify([block.item.text, block.item.attachments]);
        const prev = this.topNodes.get(block.key);
        if (prev && prev.kind === 'pending' && prev.sig === sig) {
          orderedEls.push(prev.el);
        } else {
          const userEl = this.renderUser(block.item.text, true, block.item.attachments);
          const wrap = this.wrapExchangeElement(userEl);
          if (prev) prev.el.replaceWith(wrap);
          const node: RenderedSimpleNode = { kind: 'pending', el: wrap, sig };
          this.topNodes.set(block.key, node);
          orderedEls.push(wrap);
        }
      } else if (block.kind === 'thinking') {
        const sig = t("Working…");
        const prev = this.topNodes.get(block.key);
        if (prev && prev.kind === 'thinking' && prev.sig === sig) {
          orderedEls.push(prev.el);
        } else {
          const el = h('div', { class: 'thinking' }, h('span', { class: 'spinner' }), sig);
          if (prev) prev.el.replaceWith(el);
          const node: RenderedSimpleNode = { kind: 'thinking', el, sig };
          this.topNodes.set(block.key, node);
          orderedEls.push(el);
        }
      }
    }

    for (const [key, rendered] of this.topNodes) {
      if (!desiredKeys.has(key)) {
        rendered.el.remove();
        this.topNodes.delete(key);
      }
    }

    this.syncChildOrder(this.messages, orderedEls);

    if (focusedTool) {
      for (const group of this.messages.querySelectorAll<HTMLElement>('.tool-group')) {
        if (group.dataset.toolKey === focusedTool) group.querySelector('summary')?.focus({ preventScroll: true });
      }
    }
    this.syncThinkingTimer();
  }

  /** 將目標元素陣列以最小 DOM 異動對齊到 parent 的子節點順序（不呼叫 replaceChildren）。 */
  private syncChildOrder(parent: HTMLElement, ordered: HTMLElement[], startAfter?: Node | null): void {
    let cursor: ChildNode | null = startAfter ? startAfter.nextSibling : parent.firstChild;
    for (const el of ordered) {
      if (el === cursor) {
        cursor = cursor.nextSibling;
      } else {
        parent.insertBefore(el, cursor);
      }
    }
  }

  private wrapExchangeElement(userEl: HTMLElement): HTMLElement {
    const exchange = this.host.h('div', { class: 'exchange' }, userEl);
    const bubble = userEl.querySelector<HTMLElement>('.bubble');
    // 問題固定在上方時，點一下會捲回這個問題的開頭。
    bubble?.addEventListener('click', () => {
      if (!this.messages || window.getSelection()?.toString()) return;
      const offset = exchange.getBoundingClientRect().top - this.messages.getBoundingClientRect().top;
      if (offset >= -1) return;
      this.messages.scrollTo({ top: this.messages.scrollTop + offset, behavior: 'smooth' });
    });
    return exchange;
  }

  private buildLogicalBlocks(transcript: Transcript, agent: AgentView | undefined, paneId: string): DesiredTopBlock[] {
    const blocks: DesiredTopBlock[] = [];
    let currentExchange: Extract<DesiredTopBlock, { kind: 'exchange' }> | null = null;
    let userText = '';
    let userTimestamp: number | undefined;
    let turnItems: TurnItem[] = [];
    let turnStart = -1;
    let turnUserText = '';
    let turnUserTs: number | undefined;
    const keyCounts = new Map<string, number>();

    const uniqueKey = (raw: string) => {
      const count = keyCounts.get(raw) ?? 0;
      keyCounts.set(raw, count + 1);
      return count === 0 ? raw : `${raw}#${count}`;
    };

    const pushChild = (child: DesiredChildBlock) => {
      if (currentExchange) currentExchange.children.push(child);
      else blocks.push(child);
    };

    const flushTurn = () => {
      if (!turnItems.length) return;
      const first = turnItems[0];
      pushChild({
        kind: 'assistantTurn',
        key: uniqueKey(`turn:${messageKey(first.message, first.index)}`),
        items: turnItems,
        userText: turnUserText,
        userTs: turnUserTs,
        turnStart,
      });
      turnItems = [];
      turnStart = -1;
    };

    transcript.messages.forEach((message, index) => {
      // 略過後備終端機文字，保留可讀訊息的原始索引。
      if (message.role === 'terminal' && transcript.source === 'terminal') return;
      if (message.role === 'user') {
        flushTurn();
        userText = message.text;
        userTimestamp = message.endTimestamp ?? message.timestamp;
        currentExchange = {
          kind: 'exchange',
          key: uniqueKey(`ex:${messageKey(message, index)}`),
          user: { message, index },
          children: [],
        };
        blocks.push(currentExchange);
        return;
      }
      if (message.role === 'notice') {
        flushTurn();
        pushChild({
          kind: 'notice',
          key: uniqueKey(`notice:${messageKey(message, index)}`),
          message,
          index,
        });
        return;
      }
      if (!turnItems.length) {
        turnStart = index;
        turnUserText = userText;
        turnUserTs = userTimestamp;
      }
      turnItems.push({ message, index });
    });
    flushTurn();

    for (const item of this.pending[paneId] ?? []) {
      blocks.push({
        kind: 'pending',
        key: uniqueKey(`pending:${item.at}:${item.text.slice(0, 32)}`),
        item,
      });
    }

    const lastIndex = transcript.messages.length - 1;
    const hasActiveToolTurn = agent?.status === 'working' && blocks.some((block) => {
      const checkTurn = (turn: DesiredChildBlock) =>
        turn.kind === 'assistantTurn'
        && turn.items.some((item) => item.message.role === 'tool')
        && turn.items[turn.items.length - 1].index === lastIndex;
      if (block.kind === 'exchange') return block.children.some(checkTurn);
      if (block.kind === 'assistantTurn') return checkTurn(block);
      return false;
    });
    if (agent?.status === 'working' && blocks.length > 0 && !hasActiveToolTurn) {
      blocks.push({ kind: 'thinking', key: 'thinking' });
    }
    return blocks;
  }

  private reconcileExchange(
    block: Extract<DesiredTopBlock, { kind: 'exchange' }>,
    ctx: {
      agent: AgentView | undefined;
      agentName: string;
      working: boolean;
      finished: boolean;
      lastUser: number;
      lastIndex: number;
      nextKey: (identity: string) => string;
    },
  ): RenderedExchange {
    const prev = this.topNodes.get(block.key);
    const userSig = JSON.stringify([block.user.message.text, block.user.index]);
    let exchange: RenderedExchange;
    if (prev && prev.kind === 'exchange') {
      exchange = prev;
      exchange.userMsgRef.message = block.user.message;
      exchange.userMsgRef.index = block.user.index;
      if (exchange.userSig !== userSig) {
        const nextUserEl = this.renderUser(block.user.message.text);
        this.appendMemoryActionRef(nextUserEl, exchange.userMsgRef, nextUserEl.querySelector('.bubble')!);
        exchange.userEl.replaceWith(nextUserEl);
        exchange.userEl = nextUserEl;
        exchange.userSig = userSig;
      }
    } else {
      const userMsgRef = { message: block.user.message, index: block.user.index };
      const userEl = this.renderUser(block.user.message.text);
      this.appendMemoryActionRef(userEl, userMsgRef, userEl.querySelector('.bubble')!);
      const el = this.wrapExchangeElement(userEl);
      exchange = { kind: 'exchange', el, userEl, userSig, userMsgRef, children: new Map() };
    }

    const childKeys = new Set<string>();
    const orderedChildren: HTMLElement[] = [];
    for (const child of block.children) {
      childKeys.add(child.key);
      const prevChild = exchange.children.get(child.key);
      const rendered = this.reconcileChildBlock(child, prevChild, ctx);
      if (prevChild && prevChild.el !== rendered.el) prevChild.el.replaceWith(rendered.el);
      exchange.children.set(child.key, rendered);
      orderedChildren.push(rendered.el);
    }
    for (const [key, rendered] of exchange.children) {
      if (!childKeys.has(key)) {
        rendered.el.remove();
        exchange.children.delete(key);
      }
    }
    this.syncChildOrder(exchange.el, orderedChildren, exchange.userEl);
    return exchange;
  }

  private reconcileChildBlock(
    block: DesiredChildBlock,
    prev: RenderedChildNode | undefined,
    ctx: {
      agent: AgentView | undefined;
      agentName: string;
      working: boolean;
      finished: boolean;
      lastUser: number;
      lastIndex: number;
      nextKey: (identity: string) => string;
    },
  ): RenderedChildNode {
    const { h } = this.host;
    if (block.kind === 'notice') {
      const sig = block.message.text;
      if (prev && prev.kind === 'notice' && prev.sig === sig) return prev;
      return { kind: 'notice', el: h('div', { class: 'notice' }, block.message.text), sig };
    }

    const items = block.items;
    const hasTools = items.some((item) => item.message.role === 'tool');

    if (!hasTools) {
      const sig = JSON.stringify([
        ctx.agentName,
        items.map((item) => [messageKey(item.message, item.index), item.message.role, item.message.text, item.index]),
      ]);
      if (prev && prev.kind === 'assistantTurn' && !prev.hasTools) {
        if (prev.sig === sig) return prev;
        // 純文字／終端機回覆：保留外層 .turn.assistant，逐則依 message.id 原地更新或追加。
        prev.el.setAttribute('aria-label', t("Reply from {0}", ctx.agentName));
        this.reconcilePlainTurnMessages(prev, items);
        prev.sig = sig;
        return prev;
      }
      const content = h('div', { class: 'content' });
      const el = h('div', { class: 'turn assistant', 'aria-label': t("Reply from {0}", ctx.agentName) }, content);
      const node: RenderedAssistantTurn = { kind: 'assistantTurn', el, content, sig, hasTools: false, plainMsgs: new Map() };
      this.reconcilePlainTurnMessages(node, items);
      return node;
    }

    // 含工具呼叫的回合：先依順序分配外層與內層 details key，維持既有開合與焦點語意。
    const firstTool = items.find((item) => item.message.role === 'tool')!;
    const outerIdentity = JSON.stringify([this.paneId, this.transcript?.source, block.userText, firstTool.message.tool, firstTool.message.text]);
    const outerGroupKey = ctx.nextKey(outerIdentity);
    const outerPrevious = this.toolGroups.get(outerGroupKey);
    const outerActive = block.turnStart > ctx.lastUser && !ctx.finished
      && (outerPrevious ? outerPrevious.active : ctx.working || ctx.agent?.status === 'blocked');
    const outerOpen = outerPrevious ? Boolean(outerPrevious.open && !(outerPrevious.active && !outerActive)) : false;
    this.toolGroups.set(outerGroupKey, { open: outerOpen, active: outerActive });

    let lastToolIdx = -1;
    for (let i = items.length - 1; i >= 0; i--) {
      if (items[i].message.role === 'tool') { lastToolIdx = i; break; }
    }
    const batches: { tools: TurnItem[]; isTurnLast: boolean; groupKey: string; open: boolean }[] = [];
    let toolBatch: TurnItem[] = [];
    const flushBatchMeta = (endIdx: number) => {
      if (!toolBatch.length) return;
      const first = toolBatch[0];
      const identity = JSON.stringify([this.paneId, this.transcript?.source, 'cmd', block.userText, first.message.tool, first.message.text]);
      const groupKey = ctx.nextKey(identity);
      const previous = this.toolGroups.get(groupKey);
      const active = first.index > ctx.lastUser && !ctx.finished
        && (previous ? previous.active : ctx.working || ctx.agent?.status === 'blocked');
      const open = previous ? Boolean(previous.open && !(previous.active && !active)) : false;
      this.toolGroups.set(groupKey, { open, active });
      batches.push({ tools: toolBatch, isTurnLast: items[endIdx].index === ctx.lastIndex, groupKey, open });
      toolBatch = [];
    };
    for (let i = 0; i <= lastToolIdx; i++) {
      if (items[i].message.role === 'tool') toolBatch.push(items[i]);
      else flushBatchMeta(i - 1);
    }
    flushBatchMeta(lastToolIdx);

    const isTurnActive = ctx.working && items[items.length - 1].index === ctx.lastIndex;
    const sig = JSON.stringify([
      ctx.agentName,
      outerGroupKey,
      outerOpen,
      outerActive,
      isTurnActive,
      ctx.working,
      block.userTs,
      batches.map((b) => [b.groupKey, b.open, b.isTurnLast]),
      items.map((item) => [
        messageKey(item.message, item.index),
        item.message.role,
        item.message.tool,
        item.message.text,
        item.message.toolInput,
        item.message.toolInputTruncated,
        item.message.toolResult,
        item.message.toolResultTruncated,
        item.message.diff?.path,
        item.message.diff?.hunks,
        item.message.timestamp,
        item.message.endTimestamp,
        item.index,
      ]),
    ]);
    if (prev && prev.kind === 'assistantTurn' && prev.hasTools && prev.sig === sig) {
      return prev;
    }

    const toolSteps = items.slice(0, lastToolIdx + 1).filter((item) => item.message.role === 'tool').length;
    const recordedMs = turnDurationMs(block.userTs, items);
    const explicitStart = turnStartTime(block.userTs, items);
    let activeStart = explicitStart;
    if (isTurnActive) {
      if (activeStart !== undefined) {
        this.activeTurnStart.set(outerGroupKey, activeStart);
      } else {
        activeStart = this.activeTurnStart.get(outerGroupKey);
      }
    } else {
      this.activeTurnStart.delete(outerGroupKey);
    }
    const now = Date.now();
    const isLiveStart = activeStart !== undefined && activeStart <= now && now - activeStart < 3_600_000;
    const activeMs = isLiveStart ? Math.max(recordedMs ?? 1000, now - activeStart!) : recordedMs;
    const durationText = (isTurnActive ? activeMs : recordedMs) !== undefined
      ? formatDurationMs((isTurnActive ? activeMs : recordedMs)!)
      : undefined;
    const headerLabel = isTurnActive
      ? durationText ? t('Thinking… {0}', durationText) : t('Thinking…')
      : durationText
        ? toolSteps === 1 ? t('Processed in {0} · {1} step', durationText, toolSteps) : t('Processed in {0} · {1} steps', durationText, toolSteps)
        : toolSteps === 1 ? t('Thought · {0} step', toolSteps) : t('Thought · {0} steps', toolSteps);

    const logBodySig = JSON.stringify([
      ctx.working,
      batches.map((b) => [b.groupKey, b.open, b.isTurnLast]),
      items.slice(0, lastToolIdx + 1)
        .filter((item) => item.message.role !== 'terminal')
        .map((item) => [
          messageKey(item.message, item.index),
          item.message.role,
          item.message.tool,
          item.message.text,
          item.message.toolInput,
          item.message.toolInputTruncated,
          item.message.toolResult,
          item.message.toolResultTruncated,
          item.message.diff?.path,
          item.message.diff?.hunks,
          item.index,
        ]),
    ]);
    const outerSummarySig = JSON.stringify([isTurnActive, headerLabel]);
    const outerItems: TurnItem[] = [
      ...items.slice(0, lastToolIdx + 1).filter((item) => item.message.role === 'terminal'),
      ...items.slice(lastToolIdx + 1),
    ];

    const cmdGroups = prev?.kind === 'assistantTurn' && prev.cmdGroups
      ? prev.cmdGroups
      : new Map<string, RenderedCommandGroup>();
    const usedCmdKeys = new Set<string>();
    const renderLogBodyChildren = (): HTMLElement[] => {
      const children: HTMLElement[] = [];
      let batchCursor = 0;
      const pushBatchDom = () => {
        const batch = batches[batchCursor++];
        if (!batch) return;
        usedCmdKeys.add(batch.groupKey);
        const active = ctx.working && batch.isTurnLast;
        const label = commandGroupLabel(batch.tools.map((item) => item.message));
        const listSig = JSON.stringify(batch.tools.map((item) => [
          item.message.tool,
          item.message.text,
          item.message.toolInput,
          item.message.toolInputTruncated,
          item.message.toolResult,
          item.message.toolResultTruncated,
          item.message.diff?.path,
          item.message.diff?.hunks,
        ]));
        const summarySig = JSON.stringify([active, label, groupIconName(batch.tools.map((item) => item.message.tool))]);
        const existingGroup = cmdGroups.get(batch.groupKey);
        if (existingGroup && existingGroup.listSig === listSig) {
          existingGroup.el.className = `tool-group tool-command-group${active ? ' active' : ''}`;
          existingGroup.el.open = batch.open;
          if (existingGroup.summarySig !== summarySig) {
            const summaryIcon = this.host.icon(groupIconName(batch.tools.map((item) => item.message.tool)));
            const count = h(
              'span',
              { class: 'tool-count' },
              ...(active ? [h('span', { class: 'spinner' }), label] : [summaryIcon, label]),
            );
            existingGroup.summary.replaceChildren(count);
            existingGroup.summarySig = summarySig;
          }
          children.push(existingGroup.el);
          return;
        }
        const list = h('div', { class: 'tool-list' });
        for (const item of batch.tools) {
          const iconName = toolIconName(item.message.tool);
          const tool = h(
            'div',
            { class: 'tool', title: item.message.text },
            this.host.icon(iconName),
            h('span', { class: 'tool-name' }, item.message.tool ?? 'tool'),
            h('span', { class: 'tool-text' }, toolSummary(item.message.tool, item.message.text)),
          );
          if (item.message.diff?.hunks) {
            const body = h('div', { class: 'tool-body' });
            body.innerHTML = renderDiffBlock(item.message.diff.hunks);
            tool.append(body);
          }
          if (item.message.toolInput) {
            const body = h('div', { class: 'tool-body' });
            body.innerHTML = isUnifiedDiff(item.message.toolInput)
              ? renderDiffBlock(item.message.toolInput)
              : renderCodeBlock(toolInputLang(item.message.tool), item.message.toolInput);
            tool.append(body);
          }
          if (item.message.toolInputTruncated) {
            tool.append(h('div', { class: 'tool-truncated' }, t("Truncated — open the terminal to see the full input")));
          }
          if (item.message.toolResult) {
            const body = h('div', { class: 'tool-body' });
            body.innerHTML = renderCodeBlock(toolInputLang(item.message.tool), item.message.toolResult);
            tool.append(
              h('div', { class: 'tool-result' },
                h('div', { class: 'tool-result-label' }, t("Result")),
                body,
                item.message.toolResultTruncated
                  ? h('div', { class: 'tool-truncated' }, t("Truncated — open the terminal to see the full output"))
                  : null,
              ),
            );
          }
          list.append(tool);
        }
        const summaryIcon = this.host.icon(groupIconName(batch.tools.map((item) => item.message.tool)));
        const count = h(
          'span',
          { class: 'tool-count' },
          ...(active ? [h('span', { class: 'spinner' }), label] : [summaryIcon, label]),
        );
        const summary = h('summary', {}, count);
        const detailsEl = h(
          'details',
          { class: `tool-group tool-command-group${active ? ' active' : ''}`, open: batch.open, 'data-tool-key': batch.groupKey },
          summary,
          list,
        );
        cmdGroups.set(batch.groupKey, { el: detailsEl, summary, summarySig, listSig });
        children.push(detailsEl);
      };

      let inBatch = false;
      for (let i = 0; i <= lastToolIdx; i++) {
        const item = items[i];
        if (item.message.role === 'tool') {
          inBatch = true;
        } else {
          if (inBatch) { pushBatchDom(); inBatch = false; }
          if (item.message.role === 'assistant') {
            const body = h('div', { class: 'markdown' });
            body.innerHTML = renderMarkdown(item.message.text);
            children.push(body);
            const actions = this.createMemoryActionRef({ message: item.message, index: item.index }, body);
            if (actions) children.push(actions);
          }
        }
      }
      if (inBatch) pushBatchDom();
      for (const key of cmdGroups.keys()) {
        if (!usedCmdKeys.has(key)) cmdGroups.delete(key);
      }
      return children;
    };

    // 既有工具回合原地更新：保留 .turn.assistant、外層 <details class="turn-log"> 與內層 .tool-command-group，
    // 追加或串流工具後的助理回覆時不再替換既有工具節點。
    if (prev && prev.kind === 'assistantTurn' && prev.hasTools && prev.outerDetails && prev.outerSummary && prev.logBody) {
      prev.el.setAttribute('aria-label', t("Reply from {0}", ctx.agentName));
      prev.outerDetails.className = `tool-group turn-log${isTurnActive ? ' active' : ''}`;
      prev.outerDetails.open = outerOpen;
      prev.outerDetails.dataset.toolKey = outerGroupKey;
      if (isTurnActive) {
        prev.outerDetails.dataset.turnStart = String(isLiveStart ? activeStart! : now - (recordedMs ?? 0));
      } else {
        delete prev.outerDetails.dataset.turnStart;
      }
      if (prev.outerSummarySig !== outerSummarySig) {
        const count = h(
          'span',
          { class: 'tool-count' },
          ...(isTurnActive ? [h('span', { class: 'spinner' }), headerLabel] : [headerLabel]),
        );
        prev.outerSummary.replaceChildren(count);
        prev.outerSummarySig = outerSummarySig;
      }
      if (prev.logBodySig !== logBodySig) {
        const nextChildren = renderLogBodyChildren();
        const nextSet = new Set<Node>(nextChildren);
        for (const child of Array.from(prev.logBody.childNodes)) {
          if (!nextSet.has(child)) child.remove();
        }
        this.syncChildOrder(prev.logBody, nextChildren);
        prev.logBodySig = logBodySig;
      }
      prev.cmdGroups = cmdGroups;
      this.reconcilePlainTurnMessages(prev, outerItems, prev.outerDetails);
      prev.sig = sig;
      return prev;
    }

    const reply = h('div', { class: 'content' });
    const el = h('div', { class: 'turn assistant', 'aria-label': t("Reply from {0}", ctx.agentName) }, reply);
    const logBody = h('div', { class: 'turn-log-body' }, ...renderLogBodyChildren());
    const count = h(
      'span',
      { class: 'tool-count' },
      ...(isTurnActive ? [h('span', { class: 'spinner' }), headerLabel] : [headerLabel]),
    );
    const outerSummary = h('summary', {}, count);
    const outerDetails = h(
      'details',
      {
        class: `tool-group turn-log${isTurnActive ? ' active' : ''}`,
        open: outerOpen,
        'data-tool-key': outerGroupKey,
        ...(isTurnActive ? { 'data-turn-start': String(isLiveStart ? activeStart! : now - (recordedMs ?? 0)) } : {}),
      },
      outerSummary,
      logBody,
    );
    reply.append(outerDetails);

    const node: RenderedAssistantTurn = {
      kind: 'assistantTurn',
      el,
      content: reply,
      sig,
      hasTools: true,
      plainMsgs: new Map(),
      outerDetails,
      outerSummary,
      outerSummarySig,
      logBody,
      logBodySig,
      cmdGroups,
    };
    this.reconcilePlainTurnMessages(node, outerItems, outerDetails);
    return node;
  }

  private reconcilePlainTurnMessages(node: RenderedAssistantTurn, items: TurnItem[], startAfter?: Node | null): void {
    const { h } = this.host;
    const desiredKeys = new Set<string>();
    const ordered: HTMLElement[] = [];
    const seenKeys = new Map<string, number>();

    for (const item of items) {
      if (item.message.role !== 'assistant' && item.message.role !== 'terminal') continue;
      const baseKey = messageKey(item.message, item.index);
      const occ = seenKeys.get(baseKey) ?? 0;
      seenKeys.set(baseKey, occ + 1);
      const key = occ === 0 ? baseKey : `${baseKey}#${occ}`;
      desiredKeys.add(key);

      const existing = node.plainMsgs.get(key);
      if (existing && existing.kind === item.message.role) {
        existing.messageRef.message = item.message;
        existing.messageRef.index = item.index;
        if (existing.text !== item.message.text) {
          existing.text = item.message.text;
          if (item.message.role === 'assistant') existing.body.innerHTML = renderMarkdown(item.message.text);
          else existing.body.textContent = item.message.text;
        }
        ordered.push(existing.body);
        if (existing.actions) ordered.push(existing.actions);
      } else {
        if (existing) {
          existing.body.remove();
          existing.actions?.remove();
        }
        const messageRef = { message: item.message, index: item.index };
        if (item.message.role === 'assistant') {
          const body = h('div', { class: 'markdown', 'data-message-id': key });
          body.innerHTML = renderMarkdown(item.message.text);
          const actions = this.createMemoryActionRef(messageRef, body);
          node.plainMsgs.set(key, { kind: 'assistant', body, actions, messageRef, text: item.message.text });
          ordered.push(body);
          if (actions) ordered.push(actions);
        } else {
          const body = h('pre', { class: 'terminal', 'data-message-id': key }, item.message.text);
          node.plainMsgs.set(key, { kind: 'terminal', body, messageRef, text: item.message.text });
          ordered.push(body);
        }
      }
    }

    for (const [key, rendered] of node.plainMsgs) {
      if (!desiredKeys.has(key)) {
        rendered.body.remove();
        rendered.actions?.remove();
        node.plainMsgs.delete(key);
      }
    }
    this.syncChildOrder(node.content, ordered, startAfter);
  }

  private createMemoryActionRef(ref: { message: ChatMessage; index: number }, body: Element): HTMLElement | undefined {
    if (!this.host.saveMemory || !this.paneId || !ref.message.text.trim()) return undefined;
    const paneId = this.paneId;
    const { h } = this.host;
    return h('div', { class: 'message-actions' }, h('button', {
      class: 'link save-message-memory', title: t("Save this message or the selected text"),
      onclick: () => {
        const selection = window.getSelection();
        const selectedText = selection?.rangeCount && body.contains(selection.getRangeAt(0).commonAncestorContainer) ? selection.toString() : undefined;
        this.host.saveMemory?.(paneId, ref.message, ref.index, selectedText);
      },
    }, t("Save as memory")));
  }

  private appendMemoryActionRef(parent: HTMLElement, ref: { message: ChatMessage; index: number }, body: Element): void {
    const el = this.createMemoryActionRef(ref, body);
    if (el) parent.append(el);
  }

  private syncThinkingTimer(): void {
    window.clearInterval(this.thinkingTimer);
    this.thinkingTimer = undefined;
    const activeLog = this.messages?.querySelector<HTMLElement>('.turn-log.active[data-turn-start]');
    if (!activeLog) return;
    const key = activeLog.dataset.toolKey;
    let start = Number(activeLog.dataset.turnStart);
    if (!Number.isFinite(start) || start <= 0) start = Date.now();
    if (key && !this.activeTurnStart.has(key)) this.activeTurnStart.set(key, start);
    this.thinkingTimer = window.setInterval(() => {
      const node = this.messages?.querySelector<HTMLElement>('.turn-log.active[data-turn-start]');
      if (!node || !node.isConnected) {
        window.clearInterval(this.thinkingTimer);
        this.thinkingTimer = undefined;
        return;
      }
      const count = node.querySelector<HTMLElement>(':scope > summary > .tool-count');
      if (!count) return;
      const label = t('Thinking… {0}', formatDurationMs(Math.max(1000, Date.now() - start)));
      const spinner = count.querySelector('.spinner') ?? this.host.h('span', { class: 'spinner' });
      count.replaceChildren(spinner, label);
    }, 1000);
  }

  private appendMemoryAction(parent: HTMLElement, message: ChatMessage, messageIndex: number, body: Element): void {
    if (!this.host.saveMemory || !this.paneId || !message.text.trim()) return;
    const paneId = this.paneId;
    const { h } = this.host;
    parent.append(h('div', { class: 'message-actions' }, h('button', {
      class: 'link save-message-memory', title: t("Save this message or the selected text"),
      onclick: () => {
        const selection = window.getSelection();
        const selectedText = selection?.rangeCount && body.contains(selection.getRangeAt(0).commonAncestorContainer) ? selection.toString() : undefined;
        this.host.saveMemory?.(paneId, message, messageIndex, selectedText);
      },
    }, t("Save as memory"))));
  }

  private renderUser(text: string, pending = false, extraAttachments?: string[]): HTMLElement {
    const { h, icon } = this.host;
    const parsed = splitUserAttachments(text);
    const files = [...parsed.attachments, ...(extraAttachments ?? []).filter((f) => !parsed.attachments.includes(f))];
    const chips = files.map((file) =>
      h(
        'span',
        { class: 'chip', title: file },
        icon('file'),
        h('span', { class: 'chip-text' }, file.split('/').pop() ?? file),
      ),
    );
    return h(
      'div',
      { class: `turn user ${pending ? 'pending' : ''}`, 'aria-label': pending ? t("Your message (sending)") : t("Your message") },
      h(
        'div',
        { class: 'bubble', title: pending ? t("Sending") : undefined },
        chips.length ? h('div', { class: 'bubble-chips' }, ...chips) : null,
        parsed.body ? h('div', { class: 'bubble-text' }, parsed.body) : null,
      ),
    );
  }

  // ---------- 輸入區 ----------

  private renderComposer(): void {
    if (!this.paneId || !this.composer) return;
    // 組字完成前，延後編輯模式與工具列的更新。
    if (this.composingElement?.isConnected) return;
    const paneId = this.paneId;
    const { h, icon, send } = this.host;
    const agent = this.host.agent(paneId);
    const preset = this.host.preset(agent);
    const transcript = this.transcript?.paneId === paneId ? this.transcript : null;
    const readOnly = this.host.readOnly?.(paneId);
    const edit = this.queueEdits[paneId];
    const available = transcript ? Boolean(edit && transcript.queue?.some((item) => item.id === edit.id)) : null;
    const key = JSON.stringify([
      paneId,
      readOnly,
      agent?.status,
      preset?.id,
      transcript && [transcript.model, transcript.effort, transcript.screen, transcript.dialog, transcript.queue, transcript.usage],
      this.screenOpen.has(paneId),
      this.queueEdits[paneId] && [this.queueEdits[paneId].id, this.queueEdits[paneId].saving, this.queueEdits[paneId].error],
    ]);
    if (key === this.composerKey && this.composer.childElementCount) return;
    this.composerKey = key;

    const draft = this.draft(paneId);
    const currentModel = transcript?.model;
    const currentEffort = transcript?.effort;
    if (!draft.modelDirty) draft.model = currentModel;
    if (!draft.effortDirty) draft.effort = currentEffort;

    const focused = document.activeElement;
    const old = focused instanceof HTMLTextAreaElement && this.composer.contains(focused) ? focused : null;
    const focusedId = old?.id;
    const selection = old ? [old.selectionStart, old.selectionEnd] : null;
    const working = agent?.status === 'working' || agent?.status === 'blocked';
    const waiting = agent?.status === 'blocked' || Boolean(transcript?.dialog?.length);

    if (!this.input) {
      this.input = h('textarea', { id: `composer-${paneId}`, name: 'message', rows: 1, 'aria-label': t('Message') });
      this.trackComposition(this.input);
    }
    const textarea = this.input;
    const text = edit ? edit.text : draft.text;
    if (textarea.value !== text) textarea.value = text;
    textarea.disabled = Boolean(readOnly);
    textarea.readOnly = Boolean(edit?.saving);
    textarea.required = Boolean(edit && !edit.attachments.length);
    if (edit) {
      textarea.removeAttribute('aria-label');
      textarea.setAttribute('aria-labelledby', `queue-edit-${paneId}-label`);
      textarea.setAttribute('aria-describedby', `queue-edit-${paneId}-help queue-edit-${paneId}-error`);
    } else {
      textarea.setAttribute('aria-label', t('Message'));
      textarea.removeAttribute('aria-labelledby');
      textarea.removeAttribute('aria-describedby');
    }
    if (edit?.error) textarea.setAttribute('aria-invalid', 'true');
    else textarea.removeAttribute('aria-invalid');
    textarea.placeholder = edit ? t('Edit queued message (Enter to save, Shift+Enter for a new line)') : waiting
        ? t('Choose an option above. After choosing “Type something”, enter your answer here.')
        : working
          ? t("Working: Enter to queue, ⌘/Ctrl+Enter to send immediately")
          : t("Message, / commands, @ files (Enter to send)");
    const autosize = () => {
      textarea.style.height = 'auto';
      textarea.style.height = `${Math.min(textarea.scrollHeight, 240)}px`;
    };
    textarea.oninput = () => {
      if (edit) {
        edit.text = textarea.value;
        edit.error = undefined;
        textarea.removeAttribute('aria-invalid');
        const error = document.getElementById(`queue-edit-${paneId}-error`);
        if (error) { error.hidden = true; error.textContent = ''; }
      } else {
        draft.text = textarea.value;
        this.host.persist();
      }
      autosize();
      this.updateCompletion(textarea, paneId);
    };
    textarea.onkeydown = (event) => this.onKeyDown(event, textarea, paneId, submit);
    textarea.onblur = () => setTimeout(() => {
      if (!this.actionMenuOpen) this.closeCompletion();
    }, 150);
    textarea.onpaste = (event) => {
      const files = Array.from(event.clipboardData?.files ?? []);
      if (files.length) {
        event.preventDefault();
        if (edit) this.flash(t('Attachments are preserved while editing queued messages.'));
        else void this.uploadFiles(paneId, files);
      }
    };

    const submit = (mode: 'queue' | 'now') => {
      if (this.composingElement === textarea || this.host.readOnly?.(paneId)) return;
      if (edit) {
        if (edit.saving || !available || !agent) return;
        if (!edit.text.trim() && !edit.attachments.length) {
          edit.error = t('Enter a message.');
          this.composerKey = '';
          this.renderComposer();
          textarea.focus();
          return;
        }
        edit.saving = true;
        edit.error = undefined;
        this.closeCompletion();
        this.composerKey = '';
        this.renderComposer();
        textarea.focus();
        send({ type: 'updateQueued', paneId, id: edit.id, text: edit.text });
        return;
      }
      const text = draft.text.trim();
      const attachments = draft.attachments ?? [];
      if (!text && !attachments.length) return;
      send({
        type: 'send',
        paneId,
        text,
        attachments,
        mode,
        model: draft.modelDirty ? draft.model : undefined,
        effort: draft.effortDirty ? draft.effort : undefined,
      });
      if (!working || mode === 'now') (this.pending[paneId] ??= []).push({ text, attachments: [...attachments], at: Date.now() });
      draft.text = '';
      draft.attachments = [];
      draft.modelDirty = false;
      draft.effortDirty = false;
      this.host.persist();
      this.closeCompletion();
      this.stickToBottom = true;
      this.composerKey = '';
      this.renderBody();
      document.getElementById(`composer-${paneId}`)?.focus();
    };

    // 附加檔案
    const chips = (edit?.attachments ?? draft.attachments ?? []).map((file) =>
      h(
        'span',
        { class: 'chip', title: file },
        icon('file'),
        h('span', { class: 'chip-text' }, file.split('/').pop() ?? file),
        !edit ? h(
          'button',
          {
            class: 'chip-remove',
            type: 'button',
            title: t("Remove"),
            'aria-label': t("Remove {0}", file),
            onclick: () => {
              draft.attachments = (draft.attachments ?? []).filter((item) => item !== file);
              this.host.persist();
              this.composerKey = '';
              this.renderComposer();
            },
          },
          '×',
        ) : null,
      ),
    );

    const insertTrigger = (trigger: string) => {
      const start = textarea.selectionStart ?? textarea.value.length;
      const before = textarea.value.slice(0, start);
      const needsSpace = before && !/\s$/.test(before);
      const text = trigger === '/' ? '/' : `${needsSpace ? ' ' : ''}@`;
      if (trigger === '/' && textarea.value.trim()) {
        textarea.value = '/' + textarea.value.replace(/^\//, '');
        textarea.setSelectionRange(1, 1);
      } else {
        textarea.setRangeText(text, start, textarea.selectionEnd ?? start, 'end');
      }
      textarea.dispatchEvent(new Event('input'));
      textarea.focus();
    };

    const toolbar: HTMLElement[] = [
      h('button', { type: 'button', class: 'tool-button', title: edit ? t('Keep attachments while editing') : t("Attach files"), 'aria-label': t("Attach files"), disabled: Boolean(edit), onclick: () => send({ type: 'pickFiles', paneId }) }, icon('attach')),
      h('button', { type: 'button', class: 'tool-button trigger', title: t("Mention a file (@)"), 'aria-label': t("Mention a file"), disabled: Boolean(edit?.saving), onclick: () => insertTrigger('@') }, '@'),
      h('button', { type: 'button', class: `tool-button trigger ${this.actionMenuOpen ? 'open' : ''}`, title: t("Commands (/)"), 'aria-label': t("Commands"), 'aria-expanded': String(this.actionMenuOpen), disabled: Boolean(edit?.saving), onclick: (event: MouseEvent) => {
        event.stopPropagation();
        this.toggleActionMenu(paneId);
      } }, '/'),
    ];
    const pill: HTMLElement[] = [];
    if (!edit && preset?.models.length) {
      pill.push(
        this.chipPicker('model', preset.models, draft.model, t("Model"), currentModel, !preset.canSwitchModel, (value) => {
          draft.model = value || undefined;
          draft.modelDirty = Boolean(value) && value !== currentModel;
          this.host.persist();
        }),
      );
    }
    if (!edit && preset?.efforts.length) {
      pill.push(
        this.chipPicker('effort', preset.efforts, draft.effort, t('Effort'), currentEffort, !preset.canSwitchEffort, (value) => {
          draft.effort = value || undefined;
          draft.effortDirty = Boolean(value) && value !== currentEffort;
          this.host.persist();
        }),
      );
    }
    if (pill.length) toolbar.push(h('span', { class: 'model-pill' }, ...pill));
    toolbar.push(h('div', { class: 'spacer' }));
    if (transcript?.usage) toolbar.push(this.renderUsage(transcript));
    if (agent?.status === 'working') {
      toolbar.push(
        h('button', { type: 'button', class: 'tool-button', title: edit ? t('Interrupt agent') : t("Interrupt (Esc)"), 'aria-label': t("Interrupt"), onclick: () => send({ type: 'interrupt', paneId }) }, icon('stop')),
        ...(!edit ? [h('button', { type: 'button', class: 'tool-button', title: t("Send immediately (⌘/Ctrl+Enter)"), 'aria-label': t("Send immediately"), disabled: !agent, onclick: () => submit('now') }, icon('bolt'))] : []),
      );
    }
    toolbar.push(
      h(
        'button',
        { type: 'submit', class: 'send-button', title: edit ? (edit.saving ? t("Saving changes…") : t("Save changes (Enter)")) : working ? t("Queue message (Enter)") : t("Send (Enter)"), 'aria-label': edit ? t("Save changes") : working ? t("Queue message") : t("Send"), disabled: !agent || Boolean(edit && (edit.saving || !available)) },
        icon(edit ? 'edit' : 'send'),
      ),
    );

    if (!this.composerParts) {
      const dialog = h('div', { class: 'dialog-slot' });
      const queue = h('div', { class: 'queue-slot' });
      const mode = h('div', { class: 'composer-mode', hidden: true });
      const chips = h('div', { class: 'chips', hidden: true });
      const toolbar = h('div', { class: 'input-toolbar' });
      const completion = h('div', { class: 'completion', role: 'listbox', hidden: true });
      const form = h('form', { class: 'chat-input', action: '#', method: 'post', noValidate: true, 'aria-label': t('Message') }, completion, mode, chips, textarea, toolbar);
      this.composerParts = { dialog, queue, mode, chips, toolbar, form };
      this.composer.append(dialog, queue, form);
    }
    const parts = this.composerParts;
    parts.form.onsubmit = (event) => { event.preventDefault(); submit('queue'); };
    parts.form.setAttribute('aria-busy', String(Boolean(edit?.saving)));

    const queueIndex = edit ? (transcript?.queue?.findIndex((item) => item.id === edit.id) ?? -1) : -1;
    const modeKey = JSON.stringify([paneId, readOnly, edit && [edit.id, edit.saving, edit.error], available, queueIndex]);
    if (modeKey !== this.slotKeys.mode) {
      this.slotKeys.mode = modeKey;
      parts.mode.hidden = !edit;
      parts.mode.replaceChildren(...(edit ? this.renderQueueEditMode(paneId, edit, available, queueIndex) : []));
    }

    const dialogKey = JSON.stringify([
      paneId,
      readOnly,
      agent?.status === 'blocked',
      this.screenOpen.has(paneId),
      transcript?.dialog,
      transcript?.dialogTitle,
      transcript?.dialogQuestion,
      transcript?.screen,
    ]);
    if (dialogKey !== this.slotKeys.dialog) {
      this.slotKeys.dialog = dialogKey;
      if (readOnly) {
        parts.dialog.replaceChildren(h('div', { class: 'task-readonly-notice', role: 'status' }, readOnly));
      } else {
        parts.dialog.replaceChildren(...this.renderDialog(paneId, transcript, agent));
      }
    }

    const queueKey = JSON.stringify([paneId, readOnly, transcript?.queue, edit && [edit.id, edit.saving]]);
    if (queueKey !== this.slotKeys.queue) {
      this.slotKeys.queue = queueKey;
      parts.queue.replaceChildren(...this.renderQueue(paneId, transcript));
    }

    const attachmentList = edit?.attachments ?? draft.attachments ?? [];
    const chipsKey = JSON.stringify([paneId, readOnly, Boolean(edit), attachmentList]);
    if (chipsKey !== this.slotKeys.chips) {
      this.slotKeys.chips = chipsKey;
      parts.chips.hidden = !chips.length;
      parts.chips.replaceChildren(...chips);
    }

    const toolbarKey = JSON.stringify([
      paneId,
      readOnly,
      agent?.status,
      preset?.id,
      preset?.models,
      preset?.efforts,
      preset?.canSwitchModel,
      preset?.canSwitchEffort,
      currentModel,
      currentEffort,
      draft.model,
      draft.effort,
      transcript?.usage,
      this.openPicker,
      this.actionMenuOpen,
      edit && [edit.id, edit.saving],
      available,
    ]);
    if (toolbarKey !== this.slotKeys.toolbar) {
      this.slotKeys.toolbar = toolbarKey;
      parts.toolbar.replaceChildren(...toolbar);
    }

    if (readOnly) {
      for (const button of this.composer.querySelectorAll<HTMLButtonElement>('button')) button.disabled = true;
    }
    autosize();
    const restoreFocus = focusedId ? document.getElementById(focusedId) : null;
    if (restoreFocus instanceof HTMLTextAreaElement && restoreFocus !== old) {
      restoreFocus.focus();
      if (selection) restoreFocus.setSelectionRange(selection[0] ?? 0, selection[1] ?? 0);
    }
    this.renderCompletion();
  }

  private trackComposition(textarea: HTMLTextAreaElement): void {
    textarea.addEventListener('compositionstart', () => {
      this.composingElement = textarea;
      window.clearTimeout(this.completionTimer);
      this.closeCompletion();
    });
    textarea.addEventListener('compositionend', () => {
      if (this.composingElement === textarea) this.composingElement = null;
      const paneId = this.paneId;
      // 等候最後一個 input 事件保存完整文字，再套用背景更新。
      window.setTimeout(() => {
        if (this.paneId !== paneId) return;
        this.composerKey = '';
        this.renderBody();
        if (textarea === this.input) this.updateCompletion(textarea, paneId!);
      }, 0);
    });
  }

  /**
   * Copilot 樣式的標籤選單：顯示目前的值，點選後在上方開啟選項清單。
   * 模型顯示短名稱（claude-opus-5-5 → opus-5.5）；effort 只顯示值。
   */
  private chipPicker(
    id: 'model' | 'effort',
    options: string[],
    value: string | undefined,
    label: string,
    current: string | undefined,
    disabled: boolean,
    onChange: (value: string) => void,
  ): HTMLElement {
    const { h } = this.host;
    const all = current && !options.includes(current) ? [current, ...options] : options;
    const show = (option: string | undefined) => (option ? (id === 'model' ? shortModel(option) : option) : t("Default"));
    const button = h(
      'button',
      {
        type: 'button',
        class: `chip-picker ${this.openPicker === id ? 'open' : ''}`,
        'aria-label': t("{0}: {1}", label, value ?? t("Current setting")),
        'aria-haspopup': 'listbox',
        'aria-expanded': String(this.openPicker === id),
        title: disabled ? t("This agent does not support changing {0} during a conversation", label) : t("{0}: {1} (applies to the next message)", label, value ?? t("Current setting")),
        disabled,
      },
      h('span', { class: 'chip-picker-text' }, show(value)),
      h('span', { class: 'chip-picker-caret', 'aria-hidden': 'true' }, '▾'),
    );
    const wrap = h('span', { class: 'chip-picker-wrap' }, button);
    const close = () => {
      // 選單因重新繪製被取代時，舊 wrap 的 focusout 會在 focus 移到新選單後才延遲執行；
      // 若舊 wrap 已不在文件內，直接忽略，避免把新選單的 openPicker 清掉，
      // 導致下一次繪製時選單被移除（點開約 3 秒後自動收回）。
      if (!wrap.isConnected) return;
      this.openPicker = null;
      wrap.querySelector('.picker-menu')?.remove();
      button.classList.remove('open');
      button.setAttribute('aria-expanded', 'false');
    };
    const open = () => {
      this.openPicker = id;
      button.classList.add('open');
      button.setAttribute('aria-expanded', 'true');
      const menu = h(
        'div',
        { class: 'picker-menu', role: 'listbox', 'aria-label': label },
        h('div', { class: 'picker-menu-title' }, label),
        ...all.map((option) =>
          h(
            'button',
            {
              type: 'button', class: `picker-option ${option === value ? 'selected' : ''}`,
              role: 'option',
              'aria-selected': String(option === value),
              title: option,
              onclick: (event: MouseEvent) => {
                event.stopPropagation();
                value = option;
                onChange(option);
                (button.querySelector('.chip-picker-text') as HTMLElement).textContent = show(option);
                close();
              },
            },
            h('span', { class: 'picker-check', 'aria-hidden': 'true' }, option === value ? '✓' : ''),
            h('span', { class: 'picker-option-text' }, show(option)),
            option === current ? h('span', { class: 'picker-option-full' }, t("Current")) : null,
          ),
        ),
      );
      wrap.append(menu);
      // 選單超出側邊欄右側時往左移。
      const overflow = menu.getBoundingClientRect().right - (document.documentElement.clientWidth - 6);
      if (overflow > 0) menu.style.left = `${-overflow}px`;
      (menu.querySelector('.selected') as HTMLElement | null ?? menu.querySelector('.picker-option') as HTMLElement | null)?.focus();
      menu.addEventListener('keydown', (event) => {
        const items = [...menu.querySelectorAll<HTMLElement>('.picker-option')];
        const index = items.indexOf(document.activeElement as HTMLElement);
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
          event.preventDefault();
          items[(index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus();
        } else if (event.key === 'Escape') {
          event.preventDefault();
          close();
          button.focus();
        }
      });
    };
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      if (this.openPicker === id && wrap.querySelector('.picker-menu')) close();
      else {
        this.composer?.querySelectorAll('.picker-menu').forEach((menu) => menu.remove());
        open();
      }
    });
    wrap.addEventListener('focusout', (event) => {
      if (!wrap.contains(event.relatedTarget as Node | null)) setTimeout(() => {
        if (!wrap.contains(document.activeElement)) close();
      }, 0);
    });
    // 重新繪製輸入區時保持選單開啟。
    if (this.openPicker === id && !disabled) queueMicrotask(open);
    return wrap;
  }

  /**
   * 用量圓圈。兩種模式依序：方案額度（Claude 5 小時、Codex 一週）、上下文用量。
   */
  private renderUsage(transcript: Transcript): HTMLElement {
    const usage = transcript.usage!;
    const { h } = this.host;
    const context = usage.contextTokens ?? 0;
    const contextPercent = usage.contextWindow ? Math.min(100, (context / usage.contextWindow) * 100) : null;
    const plan = usage.rateLimitPercent !== undefined;
    const planPercent = plan ? Math.max(0, 100 - usage.rateLimitPercent!) : null;
    const windowLabel = usage.rateLimitWindowMinutes ? formatWindow(usage.rateLimitWindowMinutes) : t("Plan");
    const lines = [
      plan
        ? t("{0} usage: {1}% remaining ({2}% used){3}", windowLabel, formatNumber(planPercent!), formatNumber(usage.rateLimitPercent!), resetText(usage.rateLimitResetsAt))
        : '',
      usage.secondaryPercent !== undefined
        ? t("{0} usage: {1}% remaining{2}", usage.secondaryWindowMinutes ? formatWindow(usage.secondaryWindowMinutes) : t("Other"), formatNumber(Math.max(0, 100 - usage.secondaryPercent)), resetText(usage.secondaryResetsAt))
        : '',
      usage.contextWindow ? t("Context: {0} / {1} ({2}%)", formatTokens(context), formatTokens(usage.contextWindow), formatNumber(contextPercent!)) : t("Context: {0}", formatTokens(context)),
      usage.totalTokens !== undefined ? t("Conversation total: {0} (including cached reads)", formatTokens(usage.totalTokens)) : '',
      plan ? '' : t("Plan usage is unavailable. For Claude, run “herdr: Enable Claude usage display”."),
    ].filter(Boolean);
    const shownPercent = plan ? planPercent : contextPercent;
    const level = plan
      ? planPercent! <= 15 ? 'high' : planPercent! <= 40 ? 'mid' : ''
      : contextPercent === null ? '' : contextPercent >= 85 ? 'high' : contextPercent >= 60 ? 'mid' : '';
    const text = plan
      ? t("{0} {1}% left", shortWindow(usage.rateLimitWindowMinutes), formatNumber(planPercent!))
      : contextPercent !== null ? `${formatNumber(contextPercent)}%` : formatTokens(context);
    return h(
      'span',
      { class: `usage ${level}`, title: lines.join('\n'), 'aria-label': lines.join('; '), tabindex: 0 },
      shownPercent !== null ? ring(h('span', { class: 'usage-ring' }), shownPercent) : null,
      h('span', { class: 'usage-text' }, text),
    );
  }

  private renderQueue(paneId: string, transcript: Transcript | null): HTMLElement[] {
    const queue = transcript?.queue ?? [];
    const edit = this.queueEdits[paneId];
    if (!queue.length) return [];
    const { h, icon, send } = this.host;
    return [
      h(
        'section',
        { class: 'queue', 'aria-label': t("Message queue") },
        h('div', { class: 'queue-title' }, t("Queue ({0}): sent in order when the agent is idle", queue.length)),
        ...queue.map((item, index) =>
          h(
            'div',
            { class: 'queue-item' },
            h('span', { class: 'queue-index' }, String(index + 1)),
            h('span', { class: 'queue-text', title: item.text }, item.text || item.attachments.join(' ')),
            ...(item.delivery ? [h('span', { id: `queue-state-${paneId}-${item.id}`, class: 'muted' },
              item.delivery === 'uncertain' ? t('Delivery unconfirmed') : t('Paused: verify the agent session'))] : []),
            h(
              'button',
              {
                class: 'tool-button', type: 'button', title: t("Edit message"), 'aria-label': t("Edit queued message {0}", index + 1), disabled: Boolean(edit) || item.delivery === 'uncertain',
                onclick: () => {
                  this.queueEdits[paneId] = { id: item.id, text: item.text, attachments: [...item.attachments], saving: false };
                  this.closeCompletion();
                  this.openPicker = null;
                  this.composerKey = '';
                  this.renderComposer();
                  this.input?.focus();
                  if (!this.composingElement) this.input?.setSelectionRange(item.text.length, item.text.length);
                },
              },
              icon('edit'),
            ),
            h(
              'button',
              {
                class: 'tool-button', type: 'button', title: t("Send immediately into the current turn"),
                'aria-label': t("Send immediately"), disabled: edit?.id === item.id,
                ...(item.delivery ? { 'aria-disabled': 'true', 'aria-describedby': `queue-state-${paneId}-${item.id}` } : {}),
                onclick: () => { if (!item.delivery) send({ type: 'insertQueued', paneId, id: item.id }); },
              },
              icon('bolt'),
            ),
            h(
              'button',
              { class: 'tool-button', title: t("Remove"), 'aria-label': t("Remove"), disabled: edit?.id === item.id, onclick: () => send({ type: 'removeQueued', paneId, id: item.id }) },
              icon('close'),
            ),
          ),
        ),
      ),
    ];
  }

  private renderQueueEditMode(paneId: string, edit: QueueEdit, available: boolean | null, index: number): HTMLElement[] {
    const { h } = this.host;
    const id = `queue-edit-${paneId}`;
    return [
      h('div', { class: 'queue-edit-heading' },
        h('label', { id: `${id}-label`, for: `composer-${paneId}` }, available ? t('Edit queued message {0}', index + 1) : t('Edit queued message')),
        h('button', { type: 'button', class: 'tool-button', title: t('Cancel edit (Esc)'), 'aria-label': t('Cancel edit'), disabled: edit.saving, onclick: () => this.cancelQueueEdit(paneId) }, t('Cancel')),
      ),
      h('div', { id: `${id}-help`, class: 'queue-edit-help' }, available === null ? t('Loading queue…') : available
        ? t('Enter to save, Shift+Enter for a new line, Esc to cancel.')
        : t('This message has been sent or removed. Your edits are still in the composer.')),
      h('div', { id: `${id}-error`, class: 'queue-edit-error', role: 'alert', hidden: !edit.error }, edit.error),
      ...(available === false ? [h('button', {
        type: 'button', class: 'secondary', 'aria-label': t('Keep as new message'), disabled: edit.saving,
        onclick: () => {
          const draft = this.draft(paneId);
          draft.text = [draft.text, edit.text].filter(Boolean).join('\n\n');
          draft.attachments = [...new Set([...(draft.attachments ?? []), ...edit.attachments])];
          this.host.persist();
          this.cancelQueueEdit(paneId);
        },
      }, t('Keep as new message'))] : []),
    ];
  }

  /** 確認畫面：把選項顯示成按鈕。沒有偵測到選項時顯示終端機畫面與按鍵。 */
  private renderDialog(paneId: string, transcript: Transcript | null, agent: AgentView | undefined): HTMLElement[] {
    const { h, send } = this.host;
    const options = transcript?.dialog ?? [];
    const blocked = agent?.status === 'blocked' || options.length > 0;
    const screen = transcript?.screen;
    if (!blocked && !this.screenOpen.has(paneId)) return [];
    if (screen === undefined && !options.length) return [];
    const lines = (screen ?? '').split('\n');
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
    const preview = h('pre', { class: 'terminal' }, lines.slice(-18).join('\n'));
    return [
      h(
        'section',
        { class: `dialog-card ${blocked ? 'blocked' : ''}`, 'aria-label': blocked ? t("Agent awaiting a response") : t("Terminal output") },
        h(
          'div',
          { class: 'dialog-title' },
          blocked ? t("Agent is waiting for your response") : t("Terminal output"),
          transcript?.dialogTitle ? h('span', { class: 'dialog-tag' }, transcript.dialogTitle.replace(/^[☐☒✔✓□■]\s*/, '')) : null,
        ),
        options.length && transcript?.dialogQuestion ? h('div', { class: 'dialog-question' }, transcript.dialogQuestion) : null,
        options.length ? h('details', {}, h('summary', {}, t("Show terminal output")), preview) : preview,
        options.length
          ? h(
              'div',
              { class: 'dialog-options' },
              ...options.map((option) =>
                h(
                  'button',
                  {
                    class: `option ${option.highlighted ? 'highlighted' : ''}`,
                    onclick: () => send({ type: 'chooseOption', paneId, number: option.number }),
                  },
                  h('span', { class: 'option-number' }, String(option.number)),
                  h(
                    'span',
                    { class: 'option-body' },
                    h('span', { class: 'option-text' }, option.text),
                    option.description ? h('span', { class: 'option-desc' }, option.description) : null,
                  ),
                ),
              ),
            )
          : null,
        h(
          'div',
          { class: 'screen-keys' },
          ...SCREEN_KEYS.map((item) =>
            h('button', { class: 'secondary small', title: t(item.title), onclick: () => send({ type: 'keys', paneId, keys: item.keys }) }, item.label),
          ),
        ),
      ),
    ];
  }

  // ---------- 拖曳檔案 ----------

  /**
   * 整個側邊欄都可以拖放檔案。拖曳時顯示覆蓋畫面，並把游標設成「複製」（+）。
   * 從 VS Code 檔案總管拖曳時，VS Code 要求按住 Shift 才會把檔案交給 webview。
   */
  private installDrop(): void {
    const { h } = this.host;
    const overlay = h(
      'div',
      { class: 'drop-overlay', 'aria-hidden': 'true' },
      h('div', { class: 'drop-plus' }, '+'),
      h('div', {}, t("Drop to attach files")),
      h('div', { class: 'drop-sub' }, t("Hold Shift when dragging from the VS Code Explorer")),
    );
    document.body.append(overlay);
    let depth = 0;
    const active = () => this.paneId !== null && document.querySelector('main.pane') !== null;
    const hasFiles = (event: DragEvent) => {
      const types = Array.from(event.dataTransfer?.types ?? []);
      return types.some((type) => type === 'Files' || type.includes('uri-list') || type === 'resourceurls' || type === 'codefiles');
    };
    window.addEventListener('dragenter', (event) => {
      if (!active() || !hasFiles(event)) return;
      event.preventDefault();
      depth++;
      document.body.classList.add('dragging');
    });
    window.addEventListener('dragover', (event) => {
      if (!active() || !hasFiles(event)) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    });
    window.addEventListener('dragleave', () => {
      depth = Math.max(0, depth - 1);
      if (!depth) document.body.classList.remove('dragging');
    });
    window.addEventListener('drop', (event) => {
      depth = 0;
      document.body.classList.remove('dragging');
      if (!active()) return;
      event.preventDefault();
      const paneId = this.paneId!;
      if (this.queueEdits[paneId]) {
        this.flash(t('Attachments are preserved while editing queued messages.'));
        return;
      }
      const data = event.dataTransfer;
      if (!data) return;
      const uriList = data.getData('application/vnd.code.uri-list') || data.getData('text/uri-list');
      const resources = data.getData('resourceurls');
      let uris: string[] = [];
      if (uriList) uris = uriList.split(/\r?\n/).filter((line) => line && !line.startsWith('#'));
      else if (resources) {
        try {
          uris = JSON.parse(resources);
        } catch {
          uris = [];
        }
      }
      if (uris.length) {
        this.host.send({ type: 'dropUris', paneId, uris });
        return;
      }
      const files = Array.from(data.files);
      if (files.length) void this.uploadFiles(paneId, files);
    });
  }

  /** 附加成功後短暫顯示提示。 */
  private flash(text: string): void {
    const { h } = this.host;
    const toast = h('div', { class: 'toast', role: 'status' }, text);
    document.body.append(toast);
    setTimeout(() => toast.classList.add('hide'), 1600);
    setTimeout(() => toast.remove(), 2000);
  }

  private async uploadFiles(paneId: string, files: File[]): Promise<void> {
    const payload: { name: string; base64: string }[] = [];
    for (const file of files) {
      if (file.size > MAX_DROP_BYTES) continue;
      const buffer = new Uint8Array(await file.arrayBuffer());
      let binary = '';
      for (let i = 0; i < buffer.length; i += 0x8000) binary += String.fromCharCode(...buffer.subarray(i, i + 0x8000));
      payload.push({ name: file.name || `pasted-${Date.now()}.png`, base64: btoa(binary) });
    }
    if (payload.length) this.host.send({ type: 'dropFiles', paneId, files: payload });
  }

  // ---------- @ 與 / 補全 ----------

  private toggleActionMenu(paneId: string): void {
    if (this.actionMenuOpen) {
      this.closeActionMenu();
      this.input?.focus();
      return;
    }
    this.completion = null;
    this.openPicker = null;
    this.composer?.querySelectorAll('.picker-menu').forEach((menu) => menu.remove());
    this.actionMenuOpen = true;
    this.actionMenuQuery = '';
    this.actionMenuIndex = 0;
    this.requestActionMenuCommands(paneId, '');
    this.renderCompletion();
    this.composer?.querySelector<HTMLInputElement>('.action-filter-input')?.focus();
  }

  private closeActionMenu(): void {
    if (!this.actionMenuOpen) return;
    this.actionMenuOpen = false;
    this.actionMenuQuery = '';
    this.renderCompletion();
  }

  private requestActionMenuCommands(paneId: string, query: string): void {
    const requestId = this.nextRequestId++;
    this.actionMenuRequestId = requestId;
    const slashQuery = query.startsWith('/') ? query.slice(1) : query;
    this.host.send({ type: 'complete', requestId, paneId, trigger: '/', query: slashQuery });
  }

  private updateCompletion(textarea: HTMLTextAreaElement, paneId: string): void {
    if (this.composingElement === textarea) return;
    if (this.actionMenuOpen) this.closeActionMenu();
    const caret = textarea.selectionStart ?? 0;
    const before = textarea.value.slice(0, caret);
    const slash = /^\/([^\s]*)$/.exec(before);
    const at = /(^|\s)@([^\s@]*)$/.exec(before);
    let next: { trigger: '/' | '@'; start: number; query: string } | null = null;
    if (slash) next = { trigger: '/', start: 0, query: slash[1] };
    else if (at) next = { trigger: '@', start: caret - at[2].length - 1, query: at[2] };
    if (!next) {
      this.closeCompletion();
      return;
    }
    const requestId = this.nextRequestId++;
    this.completion = { ...next, items: this.completion?.trigger === next.trigger ? this.completion.items : [], index: 0, requestId };
    window.clearTimeout(this.completionTimer);
    this.completionTimer = window.setTimeout(
      () => this.host.send({ type: 'complete', requestId, paneId, trigger: next!.trigger, query: next!.query }),
      next.trigger === '@' ? 120 : 30,
    );
    this.renderCompletion();
  }

  private closeCompletion(): void {
    if (!this.completion && !this.actionMenuOpen) return;
    this.completion = null;
    this.actionMenuOpen = false;
    this.actionMenuQuery = '';
    this.renderCompletion();
  }

  private renderCompletion(): void {
    const popup = this.composer?.querySelector<HTMLElement>('.completion');
    if (!popup) return;
    const slashBtn = this.composer?.querySelector<HTMLElement>('.tool-button.trigger:nth-of-type(3)');
    if (slashBtn) {
      slashBtn.classList.toggle('open', this.actionMenuOpen);
      slashBtn.setAttribute('aria-expanded', String(this.actionMenuOpen));
    }
    if (this.actionMenuOpen && this.paneId) {
      this.renderActionMenu(popup, this.paneId);
      return;
    }
    popup.classList.remove('action-menu-popup');
    const state = this.completion;
    if (!state || !state.items.length) {
      popup.hidden = true;
      popup.replaceChildren();
      return;
    }
    const { h } = this.host;
    popup.hidden = false;
    const paneId = this.paneId!;
    const rows = state.items.map((item, index) =>
      h(
        'div',
        {
          class: `completion-item ${index === state.index ? 'selected' : ''}`,
          role: 'option',
          'aria-selected': String(index === state.index),
          onmousedown: (event: MouseEvent) => {
            event.preventDefault();
            this.accept(item);
          },
        },
        item.kind === 'file' ? this.host.icon('file') : null,
        h('span', { class: 'completion-label' }, item.label),
        item.description ? h('span', { class: 'completion-desc' }, item.description) : null,
      ),
    );
    const footer =
      state.trigger === '/'
        ? h(
            'div',
            { class: 'completion-footer' },
            t("↑↓ to select · Enter to insert"),
            h(
              'button',
              {
                class: 'link',
                title: t("Open the agent’s / menu and read the complete list"),
                onmousedown: (event: MouseEvent) => {
                  event.preventDefault();
                  this.host.send({ type: 'refreshCommands', paneId });
                },
              },
              t("Refresh list"),
            ),
          )
        : h('div', { class: 'completion-footer' }, t("↑↓ to select · Enter to insert"));
    popup.replaceChildren(...rows, footer);
    popup.querySelector('.selected')?.scrollIntoView({ block: 'nearest' });
  }

  private renderActionMenu(popup: HTMLElement, paneId: string): void {
    const { h, send } = this.host;
    const agent = this.host.agent(paneId);
    const preset = this.host.preset(agent);
    const transcript = this.transcript?.paneId === paneId ? this.transcript : null;
    const draft = this.draft(paneId);
    const getModel = () => draft.model ?? transcript?.model ?? preset?.defaultModel;
    const getEffort = () => draft.effort ?? transcript?.effort ?? preset?.defaultEffort ?? 'medium';
    const isClaude = (agent?.kind ?? preset?.id) === 'claude';
    const isCodex = (agent?.kind ?? preset?.id) === 'codex';

    interface ActionItem {
      id: string;
      section: string;
      label: string;
      labelSuffix?: HTMLElement | string;
      description?: string;
      trailing?: HTMLElement;
      keepOpen?: boolean;
      run: () => void;
    }

    const sendSlash = (cmd: string) => {
      this.closeActionMenu();
      send({ type: 'send', paneId, text: cmd, mode: 'queue' });
    };

    const insertText = (value: string) => {
      this.closeActionMenu();
      const textarea = this.input;
      if (!textarea) return;
      textarea.value = value;
      textarea.setSelectionRange(value.length, value.length);
      textarea.dispatchEvent(new Event('input'));
      textarea.focus();
    };

    const renderToggle = (isOn: boolean) =>
      h(
        'div',
        { class: 'action-toggle' },
        h('div', { class: `action-toggle-track ${isOn ? 'on' : ''}` }, h('div', { class: `action-toggle-thumb ${isOn ? 'on' : ''}` })),
      );

    const efforts = preset?.efforts.length ? preset.efforts : ['low', 'medium', 'high', 'max'];
    const effortLabels: Record<string, string> = {
      low: 'Low',
      medium: 'Medium',
      high: 'High',
      xhigh: 'Extra high',
      max: 'Max',
      ultra: 'Ultra',
    };
    const renderEffortSlider = (): HTMLElement => {
      const count = efforts.length;
      const currentEffort = getEffort();
      const idx = Math.max(0, efforts.indexOf(currentEffort));
      const ratio = count > 1 ? idx / (count - 1) : 0;
      const fill = h('div', { class: 'effort-slider-fill' });
      fill.style.setProperty('--r', ratio.toFixed(4));
      const thumb = h('div', { class: 'effort-slider-thumb' });
      thumb.style.setProperty('--r', ratio.toFixed(4));
      const notches = efforts.map((level, i) => {
        const nr = count > 1 ? i / (count - 1) : 0;
        const notch = h('div', { class: 'effort-slider-notch', 'data-level': level });
        notch.style.setProperty('--r', nr.toFixed(4));
        return notch;
      });
      const selectLevel = (nextLevel: string) => {
        draft.effort = nextLevel;
        draft.effortDirty = nextLevel !== transcript?.effort;
        this.host.persist();
        const effortBtn = this.composer?.querySelectorAll<HTMLElement>('.model-pill .chip-picker-text')[1];
        if (effortBtn) effortBtn.textContent = nextLevel;
        this.renderActionMenuList(popup, paneId);
      };
      const slider = h(
        'button',
        {
          type: 'button',
          class: 'effort-slider',
          title: t('Effort'),
          onmousedown: (event: MouseEvent) => event.preventDefault(),
          onclick: (event: MouseEvent) => {
            event.stopPropagation();
            const activeIdx = Math.max(0, efforts.indexOf(getEffort()));
            const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
            if (rect.width > 0 && event.clientX > 0) {
              const x = Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width));
              const picked = efforts[Math.round(x * (count - 1))] ?? efforts[(activeIdx + 1) % count];
              selectLevel(picked);
            } else {
              selectLevel(efforts[(activeIdx + 1) % count]);
            }
          },
        },
        fill,
        ...notches,
        thumb,
      );
      return slider;
    };

    const buildItems = (): ActionItem[] => {
      const actions: ActionItem[] = [
        {
          id: 'attach-file',
          section: t('Context'),
          label: t('Attach file…'),
          description: t('Attach files'),
          run: () => {
            this.closeActionMenu();
            send({ type: 'pickFiles', paneId });
          },
        },
        {
          id: 'mention-file',
          section: t('Context'),
          label: t('Mention file from this project…'),
          description: t('Mention a file (@)'),
          run: () => {
            this.closeActionMenu();
            const textarea = this.input;
            if (!textarea) return;
            const start = textarea.selectionStart ?? textarea.value.length;
            const before = textarea.value.slice(0, start);
            const prefix = before && !/\s$/.test(before) ? ' @' : '@';
            textarea.setRangeText(prefix, start, textarea.selectionEnd ?? start, 'end');
            textarea.dispatchEvent(new Event('input'));
            textarea.focus();
          },
        },
        {
          id: 'clear-conversation',
          section: t('Context'),
          label: t('Clear conversation'),
          run: () => sendSlash('/clear'),
        },
        ...(isClaude
          ? [
              {
                id: 'rewind',
                section: t('Context'),
                label: t('Rewind'),
                run: () => sendSlash('/rewind'),
              },
            ]
          : []),
        ...(this.host.saveMemory
          ? [
              {
                id: 'bookmarks',
                section: t('Context'),
                label: t('Bookmarks'),
                run: () => {
                  this.closeActionMenu();
                  const msgs = transcript?.messages ?? [];
                  for (let i = msgs.length - 1; i >= 0; i--) {
                    if (msgs[i].role === 'assistant' || msgs[i].role === 'user') {
                      this.host.saveMemory?.(paneId, msgs[i], i);
                      return;
                    }
                  }
                },
              },
            ]
          : []),
        {
          id: 'export-conversation',
          section: t('Context'),
          label: t('Export conversation'),
          run: () => {
            this.closeActionMenu();
            send({ type: 'exportConversation', paneId });
          },
        },
      ];

      if (preset?.models.length) {
        const currentModel = getModel();
        actions.push({
          id: 'switch-model',
          section: t('Model'),
          label: t('Switch model…'),
          trailing: currentModel ? h('span', { class: 'action-model-indicator' }, shortModel(currentModel)) : undefined,
          run: () => {
            this.closeActionMenu();
            const modelBtn = this.composer?.querySelector<HTMLButtonElement>('.model-pill .chip-picker');
            modelBtn?.click();
          },
        });
      }

      if (preset?.efforts.length) {
        const currentEffort = getEffort();
        const effortTitle = effortLabels[currentEffort.toLowerCase()] ?? currentEffort;
        actions.push({
          id: 'effort-level',
          section: t('Model'),
          label: t('Effort'),
          labelSuffix: h('span', { class: 'action-label-suffix' }, `(${effortTitle})`),
          trailing: renderEffortSlider(),
          keepOpen: true,
          run: () => {
            const idx = efforts.indexOf(getEffort());
            const next = efforts[(idx + 1) % efforts.length];
            draft.effort = next;
            draft.effortDirty = next !== transcript?.effort;
            this.host.persist();
            const effortBtn = this.composer?.querySelectorAll<HTMLElement>('.model-pill .chip-picker-text')[1];
            if (effortBtn) effortBtn.textContent = next;
            this.renderActionMenuList(popup, paneId);
          },
        });
      }

      if (isClaude) {
        actions.push(
          {
            id: 'toggle-thinking',
            section: t('Model'),
            label: t('Toggle extended thinking'),
            trailing: renderToggle(this.actionMenuThinking),
            keepOpen: true,
            run: () => {
              this.actionMenuThinking = !this.actionMenuThinking;
              this.renderActionMenuList(popup, paneId);
            },
          },
          {
            id: 'switch-models-on-flag',
            section: t('Model'),
            label: t('Switch models when a message is flagged'),
            trailing: renderToggle(this.actionMenuFlaggedSwitch),
            keepOpen: true,
            run: () => {
              this.actionMenuFlaggedSwitch = !this.actionMenuFlaggedSwitch;
              this.renderActionMenuList(popup, paneId);
            },
          },
          {
            id: 'toggle-fast',
            section: t('Model'),
            label: t('Toggle fast mode'),
            run: () => sendSlash('/fast'),
          },
        );
      }

      actions.push({
        id: 'account-usage',
        section: t('Model'),
        label: t('Account & usage…'),
        run: () => sendSlash(isCodex ? '/status' : '/usage'),
      });

      if (isClaude) {
        actions.push(
          {
            id: 'mcp-servers',
            section: t('Customize'),
            label: t('MCP servers'),
            run: () => sendSlash('/mcp'),
          },
          {
            id: 'permissions',
            section: t('Customize'),
            label: t('Permissions'),
            run: () => sendSlash('/permissions'),
          },
        );
      }

      actions.push(
        {
          id: 'status',
          section: t('Customize'),
          label: t('Status'),
          run: () => sendSlash('/status'),
        },
        {
          id: 'browse-slash-commands',
          section: t('Customize'),
          label: t('Slash commands'),
          keepOpen: true,
          run: () => {
            const filter = popup.querySelector<HTMLInputElement>('.action-filter-input');
            if (filter) {
              filter.value = '/';
              this.actionMenuQuery = '/';
              this.actionMenuIndex = 0;
              this.requestActionMenuCommands(paneId, '/');
              this.renderActionMenuList(popup, paneId);
              filter.focus();
            }
          },
        },
        {
          id: 'open-in-herdr',
          section: t('Customize'),
          label: t('Open in Herdr terminal'),
          run: () => {
            this.closeActionMenu();
            send({ type: 'focusPaneInHerdr', paneId });
          },
        },
        {
          id: 'general-config',
          section: t('Settings'),
          label: t('General config…'),
          run: () => {
            this.closeActionMenu();
            send({ type: 'openSettings' });
          },
        },
      );

      for (const item of this.actionMenuSlashItems) {
        actions.push({
          id: `slash-${item.label}`,
          section: t('Slash Commands'),
          label: item.label,
          description: item.description,
          run: () => insertText(item.insert),
        });
      }
      return actions;
    };

    (popup as any).__buildItems = buildItems;
    popup.hidden = false;
    popup.classList.add('action-menu-popup');

    let filterInput = popup.querySelector<HTMLInputElement>('.action-filter-input');
    let listContainer = popup.querySelector<HTMLElement>('.action-command-list');
    if (!filterInput || !listContainer) {
      filterInput = h('input', {
        type: 'text',
        class: 'action-filter-input',
        placeholder: t('Filter actions…'),
        'aria-label': t('Filter actions…'),
        value: this.actionMenuQuery,
        oninput: (event: Event) => {
          this.actionMenuQuery = (event.target as HTMLInputElement).value;
          this.actionMenuIndex = 0;
          this.requestActionMenuCommands(paneId, this.actionMenuQuery.trim());
          this.renderActionMenuList(popup, paneId);
        },
        onkeydown: (event: KeyboardEvent) => this.onActionMenuKeyDown(event, popup, paneId),
      });
      listContainer = h('div', { class: 'action-command-list', role: 'listbox', 'aria-label': t('Commands') });
      popup.replaceChildren(filterInput, listContainer);
    } else if (filterInput.value !== this.actionMenuQuery) {
      filterInput.value = this.actionMenuQuery;
    }

    this.renderActionMenuList(popup, paneId);
  }

  private renderActionMenuList(popup: HTMLElement, paneId: string): void {
    const { h } = this.host;
    const listContainer = popup.querySelector<HTMLElement>('.action-command-list');
    const buildItems = (popup as any).__buildItems as (() => {
      id: string;
      section: string;
      label: string;
      labelSuffix?: HTMLElement | string;
      description?: string;
      trailing?: HTMLElement;
      keepOpen?: boolean;
      run: () => void;
    }[]) | undefined;
    if (!listContainer || !buildItems) return;

    const all = buildItems();
    const rawQuery = this.actionMenuQuery.trim().toLowerCase();
    const slashOnly = rawQuery.startsWith('/');
    const needle = slashOnly ? rawQuery.slice(1) : rawQuery;

    const filtered = all.filter((item) => {
      if (!rawQuery) {
        // 與 Claude Code 相同：未輸入搜尋字時，先顯示 Context / Model / Customize / Settings，輸入文字或 `/` 時才展開 Slash Commands
        return item.section !== t('Slash Commands');
      }
      if (slashOnly && item.section !== t('Slash Commands')) return false;
      if (!needle) return true;
      return (
        item.label.toLowerCase().includes(needle) ||
        (item.description?.toLowerCase().includes(needle) ?? false) ||
        item.section.toLowerCase().includes(needle)
      );
    });

    (popup as any).__filteredItems = filtered;
    if (this.actionMenuIndex >= filtered.length) this.actionMenuIndex = Math.max(0, filtered.length - 1);

    if (!filtered.length) {
      listContainer.replaceChildren(h('div', { class: 'action-empty-state', role: 'option', 'aria-disabled': 'true' }, t('No matching commands')));
      return;
    }

    const sections = new Map<string, typeof filtered>();
    for (const item of filtered) {
      const group = sections.get(item.section) ?? [];
      group.push(item);
      sections.set(item.section, group);
    }

    const nodes: HTMLElement[] = [];
    let flatIdx = 0;
    let sectionIdx = 0;
    for (const [sectionName, items] of sections) {
      if (sectionIdx > 0) nodes.push(h('div', { class: 'action-section-divider', 'aria-hidden': 'true' }));
      nodes.push(h('div', { class: 'action-section-header', role: 'presentation' }, sectionName));
      for (const item of items) {
        const myIdx = flatIdx++;
        const active = myIdx === this.actionMenuIndex;
        const row = h(
          'div',
          {
            class: `action-command-item ${active ? 'selected' : ''}`,
            role: 'option',
            'aria-selected': String(active),
            title: item.description,
            onmousemove: () => {
              if (this.actionMenuIndex !== myIdx) {
                this.actionMenuIndex = myIdx;
                listContainer.querySelectorAll('.action-command-item').forEach((el, idx) => {
                  el.classList.toggle('selected', idx === myIdx);
                  el.setAttribute('aria-selected', String(idx === myIdx));
                });
              }
            },
            onmousedown: (event: MouseEvent) => {
              event.preventDefault();
              item.run();
            },
          },
          h(
            'div',
            { class: 'action-command-content' },
            h('span', { class: 'action-command-label' }, item.label, item.labelSuffix ?? null),
            item.description && item.section === t('Slash Commands')
              ? h('div', { class: 'action-command-desc' }, item.description)
              : null,
          ),
          item.trailing ?? null,
        );
        nodes.push(row);
      }
      sectionIdx++;
    }

    if (slashOnly) {
      nodes.push(
        h(
          'div',
          { class: 'completion-footer' },
          t("↑↓ to select · Enter to insert"),
          h(
            'button',
            {
              class: 'link',
              title: t("Open the agent’s / menu and read the complete list"),
              onmousedown: (event: MouseEvent) => {
                event.preventDefault();
                this.host.send({ type: 'refreshCommands', paneId });
              },
            },
            t("Refresh list"),
          ),
        ),
      );
    }

    listContainer.replaceChildren(...nodes);
    listContainer.querySelector('.selected')?.scrollIntoView({ block: 'nearest' });
  }

  private onActionMenuKeyDown(event: KeyboardEvent, popup: HTMLElement, paneId: string): void {
    const filtered = ((popup as any).__filteredItems ?? []) as { run: () => void }[];
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      this.closeActionMenu();
      this.input?.focus();
      return;
    }
    if (event.key === 'ArrowDown' && filtered.length) {
      event.preventDefault();
      this.actionMenuIndex = (this.actionMenuIndex + 1) % filtered.length;
      this.renderActionMenuList(popup, paneId);
      return;
    }
    if (event.key === 'ArrowUp' && filtered.length) {
      event.preventDefault();
      this.actionMenuIndex = (this.actionMenuIndex - 1 + filtered.length) % filtered.length;
      this.renderActionMenuList(popup, paneId);
      return;
    }
    if ((event.key === 'Enter' || event.key === 'Tab') && filtered.length) {
      event.preventDefault();
      filtered[this.actionMenuIndex]?.run();
    }
  }

  private accept(item: CompletionItem): void {
    const state = this.completion;
    const textarea = this.composer?.querySelector<HTMLTextAreaElement>('.chat-input > textarea');
    if (!state || !textarea) return;
    const caret = textarea.selectionStart ?? textarea.value.length;
    textarea.setRangeText(item.insert, state.start, caret, 'end');
    this.completion = null;
    textarea.dispatchEvent(new Event('input'));
    textarea.focus();
    this.renderCompletion();
  }

  private onKeyDown(event: KeyboardEvent, textarea: HTMLTextAreaElement, paneId: string, submit: (mode: 'queue' | 'now') => void): void {
    if (event.isComposing || event.keyCode === 229 || this.composingElement === textarea || this.host.readOnly?.(paneId)) return;
    const state = this.completion;
    if (state && state.items.length) {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const delta = event.key === 'ArrowDown' ? 1 : -1;
        state.index = (state.index + delta + state.items.length) % state.items.length;
        this.renderCompletion();
        return;
      }
      if ((event.key === 'Enter' || event.key === 'Tab') && !event.isComposing) {
        event.preventDefault();
        this.accept(state.items[state.index]);
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        this.closeCompletion();
        return;
      }
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      const waiting = Boolean(this.transcript?.paneId === paneId && this.transcript.dialog?.length);
      submit(event.metaKey || event.ctrlKey || waiting ? 'now' : 'queue');
      return;
    }
    if (event.key === 'Escape' && this.queueEdits[paneId]) {
      event.preventDefault();
      this.cancelQueueEdit(paneId);
      return;
    }
    if (event.key === 'Escape' && this.host.agent(paneId)?.status === 'working') {
      event.preventDefault();
      this.host.send({ type: 'interrupt', paneId });
    }
    void textarea;
  }
}

function formatTokens(value: number): string {
  if (value >= 1_000_000) return `${formatNumber(value / 1_000_000, value >= 10_000_000 ? 0 : 1)}M`;
  if (value >= 1000) return `${formatNumber(value / 1000, value >= 100_000 ? 0 : 1)}k`;
  return formatNumber(value);
}

function formatNumber(value: number, fractionDigits = 0): string {
  return new Intl.NumberFormat(getIntlLocale(), { maximumFractionDigits: fractionDigits }).format(value);
}

function formatWindow(minutes: number): string {
  const [value, unit] = minutes % 10080 === 0 ? [minutes / 10080, 'week']
    : minutes % 1440 === 0 ? [minutes / 1440, 'day']
      : minutes % 60 === 0 ? [minutes / 60, 'hour'] : [minutes, 'minute'];
  return new Intl.NumberFormat(getIntlLocale(), { style: 'unit', unit: String(unit), unitDisplay: 'long' }).format(Number(value));
}

/** 金額顯示：USD 用 US$、CNY 用 ¥，其他幣別保留代號。 */

function ring(element: HTMLElement, percent: number): HTMLElement {
  // CSP 不允許 style 屬性，所以用 CSSOM 設定變數。
  element.style.setProperty('--p', percent.toFixed(1));
  return element;
}


function shortWindow(minutes: number | undefined): string {
  if (!minutes) return '';
  if (minutes === 10080) return t("week");
  if (minutes % 60 === 0 && minutes < 1440) return `${minutes / 60}h`;
  if (minutes % 1440 === 0) return `${minutes / 1440}d`;
  return `${minutes}m`;
}

function resetText(resetsAt: number | undefined): string {
  if (!resetsAt) return '';
  const date = new Date(resetsAt * 1000);
  const sameDay = date.toDateString() === new Date().toDateString();
  const time = date.toLocaleTimeString(getIntlLocale(), { hour: '2-digit', minute: '2-digit' });
  const day = sameDay ? '' : `${date.toLocaleDateString(getIntlLocale(), { month: 'numeric', day: 'numeric' })} `;
  return t(', resets {0}', `${day}${time}`);
}

/**
 * 將使用者訊息尾端或行內的 `@"path/to/file"` 與 `@path/to/file` 附加檔案拆成附件清單與純文字，
 * 讓對話泡泡顯示與輸入框相同的檔案標籤（chip）。
 */
export function splitUserAttachments(text: string): { body: string; attachments: string[] } {
  const attachments: string[] = [];
  const tokenPattern = /@"([^"\n]+)"|@((?:\/|\.\.?\/|~\/)[^\s]+|[^\s@]+\.[A-Za-z0-9]{1,10})(?=\s|$)/g;
  const body = text
    .replace(tokenPattern, (_full, quoted: string | undefined, unquoted: string | undefined) => {
      const file = (quoted ?? unquoted ?? '').trim();
      if (file && !attachments.includes(file)) attachments.push(file);
      return '';
    })
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { body, attachments };
}

/** 工具呼叫的一行摘要。提問工具只顯示問題文字，不顯示 JSON。 */
function toolSummary(tool: string | undefined, text: string): string {
  if (tool === 'AskUserQuestion' || /^\{"questions"/.test(text)) {
    const questions = [...text.matchAll(/"question":"((?:[^"\\]|\\.)*)"/g)].map((match) => {
      try {
        return JSON.parse(`"${match[1]}"`) as string;
      } catch {
        return match[1];
      }
    });
    if (questions.length) return questions.join(getIntlLocale() === 'zh-TW' ? '；' : '; ');
  }
  return text;
}

/** 依工具名稱猜完整輸入的高亮語言（shell 類用 bash，其餘交給 auto-detect）。 */
function toolInputLang(tool: string | undefined): string | undefined {
  if (!tool) return undefined;
  if (/(bash|shell|terminal|cmd|command|exec|run)/i.test(tool)) return 'bash';
  return undefined;
}

type ToolCategory = 'command' | 'search' | 'read' | 'edit' | 'other';

function classifyTool(tool: string | undefined): ToolCategory {
  const name = (tool ?? '').toLowerCase();
  if (!name) return 'other';
  if (
    name === 'bash' ||
    name === 'shell' ||
    name === 'exec_command' ||
    name === 'run_command' ||
    name === 'local_shell_call' ||
    name === 'write_stdin'
  ) {
    return 'command';
  }
  if (
    name.includes('search') ||
    name.includes('grep') ||
    name.includes('glob') ||
    name.includes('find') ||
    name.includes('web') ||
    name.includes('fetch')
  ) {
    return 'search';
  }
  if (name.includes('read') || name.includes('view') || name.includes('cat') || name.includes('list')) {
    return 'read';
  }
  if (
    name.includes('edit') ||
    name.includes('write') ||
    name.includes('patch') ||
    name.includes('replace') ||
    name.includes('create')
  ) {
    return 'edit';
  }
  return 'other';
}

function toolIconName(tool: string | undefined): string {
  switch (classifyTool(tool)) {
    case 'command':
      return 'terminal';
    case 'search':
      return 'search';
    case 'read':
      return 'file';
    case 'edit':
      return 'edit';
    default:
      return 'tool';
  }
}

function groupIconName(tools: (string | undefined)[]): string {
  const cats = new Set(tools.map(classifyTool));
  if (cats.has('command')) return 'terminal';
  if (cats.has('search')) return 'search';
  if (cats.has('edit')) return 'edit';
  if (cats.has('read')) return 'file';
  return 'terminal';
}

function categoryActionLabel(cat: ToolCategory): string {
  switch (cat) {
    case 'command':
      return t('Ran commands');
    case 'search':
      return t('Searched');
    case 'read':
      return t('Read files');
    case 'edit':
      return t('Edited files');
    default:
      return t('Used tools');
  }
}

function commandGroupLabel(messages: ChatMessage[]): string {
  const labels: string[] = [];
  for (const msg of messages) {
    const label = categoryActionLabel(classifyTool(msg.tool));
    if (!labels.includes(label)) labels.push(label);
  }
  const summary = labels.join(' ') || t('Ran commands');
  if (messages.length === 1) {
    const detail = toolSummary(messages[0].tool, messages[0].text);
    return detail ? t('{0} “{1}”', summary, detail) : t('{0} · {1} step', summary, 1);
  }
  return t('{0} · {1} steps', summary, messages.length);
}

export function formatDurationMs(ms: number): string {
  const totalSeconds = Math.max(1, Math.round(ms / 1000));
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  return remMinutes > 0 ? `${hours}h ${remMinutes}m` : `${hours}h`;
}

function turnStartTime(userTimestamp: number | undefined, items: { message: ChatMessage }[]): number | undefined {
  let start = userTimestamp;
  for (const { message } of items) {
    const t0 = message.timestamp;
    if (t0 !== undefined && (start === undefined || t0 < start)) start = t0;
  }
  return start;
}

function turnDurationMs(userTimestamp: number | undefined, items: { message: ChatMessage }[]): number | undefined {
  const start = turnStartTime(userTimestamp, items);
  let end: number | undefined;
  for (const { message } of items) {
    const t1 = message.endTimestamp ?? message.timestamp;
    if (t1 !== undefined && (end === undefined || t1 > end)) end = t1;
  }
  if (start === undefined || end === undefined || end < start) return undefined;
  return end - start;
}
