// 對話頁：終端機鏡像、確認選項與輸入框。

import { getIntlLocale, t } from '../src/l10n.ts';
import { shortModel } from '../src/modelName';
import type { AgentView, ChatMessage, CompletionItem, ConversationDraft, FromWebview, PresetView, Transcript, TranscriptPatch } from '../src/shared';
import type { TerminalMirror } from './terminalMirror';
import { renderCodeBlock, renderDiffBlock, renderMarkdown } from './markdown';

type Child = Node | string | null | undefined | false;

export interface ChatHost {
  send(message: FromWebview): void;
  persist(): void;
  persistDraft(paneId: string): void;
  h<K extends keyof HTMLElementTagNameMap>(tag: K, props?: Record<string, any>, ...children: Child[]): HTMLElementTagNameMap[K];
  icon(name: string): HTMLElement;
  agent(paneId: string): AgentView | undefined;
  preset(agent: AgentView | undefined): PresetView | undefined;
  drafts: Record<string, Draft>;
  /** 每個 pane 送出過的訊息，供輸入框按 ↑ 叫回。 */
  history: Record<string, string[]>;
  terminalMirror: TerminalMirror;
  saveMemory?(paneId: string, message: ChatMessage, messageIndex: number, selectedText?: string): void;
  readOnly?(paneId: string): string | undefined;
}

export type Draft = ConversationDraft;

interface CompletionState {
  trigger: '/' | '@' | '$';
  start: number;
  query: string;
  items: CompletionItem[];
  index: number;
  requestId: number;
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

/** 依工具名稱猜程式碼語言；猜不到回 undefined 讓 renderCodeBlock 自動偵測。 */
function toolLang(name: string | undefined): string | undefined {
  const n = name?.toLowerCase() ?? '';
  if (n.includes('bash') || n.includes('shell') || n === 'sh' || n.includes('exec') || n.includes('run') || n.includes('terminal')) return 'bash';
  if (n.includes('json')) return 'json';
  return undefined;
}

export class ChatView {
  transcript: Transcript | null = null;
  readonly terminalKeysOpen = new Set<string>();
  private readonly sending = new Map<string, number>();
  private readonly sendErrors = new Map<string, string>();
  private paneId: string | null = null;
  private composer: HTMLElement | null = null;
  private messages: HTMLElement | null = null;
  private messagesWrap: HTMLElement | null = null;
  private scrollButton: HTMLElement | null = null;
  /** 使用者是否停在最底端；捲動上去時顯示回到最新訊息的按鈕。 */
  private atBottom = true;
  private composerKey = '';
  private slotKeys = { dialog: '', chips: '', toolbar: '' };
  private lastRevision = -1;
  private resyncRequestedPane: string | null = null;
  /** 輸入框歷史回顧：index 為 null 表示正在編輯新訊息。 */
  private historyIndex: number | null = null;
  /** 上次重建时的訊息快照與簽章，用來跳過無變化的重繪。 */
  private renderSignature = '';
  private renderedMessages: { id: string; text: string }[] = [];
  /** 上次重建時 agent 是否在工作中；狀態改變時一定要完整重建（移除「工作中」提示）。 */
  private renderedWorking = false;
  private historyDraft = '';
  private input: HTMLTextAreaElement | null = null;
  private composingElement: HTMLTextAreaElement | null = null;
  private composerParts: { dialog: HTMLElement; error: HTMLElement; chips: HTMLElement; toolbar: HTMLElement; form: HTMLFormElement } | null = null;
  private completion: CompletionState | null = null;
  private completionTimer: number | undefined;
  private nextRequestId = 1;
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
    if (this.paneId !== paneId) {
      this.completion = null;
      this.actionMenuOpen = false;
      this.actionMenuQuery = '';
      this.openPicker = null;
      this.resyncRequestedPane = null;
    }
    this.paneId = paneId;
    this.composerKey = '';
    this.slotKeys = { dialog: '', chips: '', toolbar: '' };
    this.input = null;
    this.composingElement = null;
    this.composerParts = null;
    this.renderSignature = '';
    this.renderedMessages = [];
    this.renderedWorking = false;
    this.messages = this.host.h('div', { class: 'messages', role: 'log', 'aria-live': 'polite' });
    this.messages.addEventListener('scroll', () => this.onMessagesScroll());
    this.scrollButton = this.host.h(
      'button',
      {
        type: 'button',
        class: 'scroll-bottom',
        hidden: true,
        title: t("Scroll to latest message"),
        'aria-label': t("Scroll to latest message"),
        onclick: () => this.scrollToLatest(),
      },
      this.host.h('span', { class: 'scroll-bottom-arrow', 'aria-hidden': 'true' }),
      this.host.h('span', { class: 'scroll-bottom-dots', 'aria-hidden': 'true' },
        this.host.h('i'), this.host.h('i'), this.host.h('i')),
    );
    this.messagesWrap = this.host.h('div', { class: 'messages-wrap' }, this.messages, this.scrollButton);
    this.atBottom = true;
    this.composer = this.host.h('div', { class: 'composer' });
    this.renderMessages();
    this.renderComposer();
    // 抽屜若已開啟，切換 pane 時跟著重新訂閱新 pane；預設關閉則不訂閱。
    if (this.host.terminalMirror.isOpen) this.host.terminalMirror.subscribe(paneId);
    return [this.messagesWrap, this.host.terminalMirror.root, this.composer];
  }

  /** 捲到最底端，並恢復自動跟隨最新訊息。 */
  private scrollToLatest(): void {
    if (!this.messages) return;
    this.atBottom = true;
    this.messages.scrollTop = this.messages.scrollHeight;
    this.syncScrollButton();
    this.syncStickyTurns();
    this.syncClampable();
  }

  private scrollFrame: number | undefined;

  /** 捲動時同步「回到最新」按鈕與固定問題的收合狀態（一次畫格只算一次）。 */
  private onMessagesScroll(): void {
    this.syncScrollButton();
    if (this.scrollFrame !== undefined) return;
    this.scrollFrame = window.requestAnimationFrame(() => {
      this.scrollFrame = undefined;
      this.syncStickyTurns();
      this.syncClampable();
    });
  }

  /**
   * 問題固定在上方時只留 3 行，其餘用省略號，避免佔用閱讀空間。
   * 無法用 scroll-state 容器查詢時（舊版 Chromium）以幾何位置判斷。
   */
  private syncStickyTurns(): void {
    const messages = this.messages;
    if (!messages) return;
    const top = messages.getBoundingClientRect().top;
    const scrollTop = messages.scrollTop;
    for (const group of messages.querySelectorAll<HTMLElement>('.exchange')) {
      const turn = group.firstElementChild as HTMLElement | null;
      if (!turn || !turn.classList.contains('user')) continue;
      // 以內容座標判斷是否已貼齊頂端，避免子像素與 padding 造成的誤差。
      const contentTop = group.getBoundingClientRect().top - top + scrollTop;
      const rect = turn.getBoundingClientRect();
      const stuck = scrollTop >= contentTop - 2 && rect.bottom > top;
      turn.classList.toggle('stuck', stuck);
    }
  }

  /** 標記內容超過 3 行的問題，只有這些需要「顯示較多」。 */
  private syncClampable(): void {
    const messages = this.messages;
    if (!messages) return;
    for (const turn of messages.querySelectorAll<HTMLElement>('.exchange > .turn.user')) {
      const text = turn.querySelector<HTMLElement>('.bubble-text');
      if (!text) continue;
      const overflowing = text.scrollHeight - text.clientHeight > 2;
      turn.classList.toggle('clampable', overflowing || turn.classList.contains('expanded'));
    }
  }

  /** 同步「回到最新」按鈕：離開底端才顯示；工作中圖示改成跳舞的點點。 */
  private syncScrollButton(): void {
    const messages = this.messages;
    const button = this.scrollButton;
    if (!messages || !button) return;
    const distance = messages.scrollHeight - messages.scrollTop - messages.clientHeight;
    this.atBottom = distance <= 24;
    button.hidden = this.atBottom;
    const agent = this.paneId ? this.host.agent(this.paneId) : undefined;
    const working = agent?.status === 'working' || agent?.status === 'blocked';
    button.classList.toggle('working', working);
    button.title = working ? t("Jump to the latest output") : t("Scroll to latest message");
    button.setAttribute('aria-label', button.title);
  }

  refresh(): void {
    this.renderMessages();
    this.renderComposer();
  }

  // ---------- 訊息渲染 ----------

  private renderMessages(): void {
    if (!this.messages) return;
    const { h } = this.host;
    const transcript = this.transcript && this.transcript.paneId === this.paneId ? this.transcript : null;
    if (!transcript) {
      this.messages.replaceChildren(h('div', { class: 'muted pad' }, h('span', { class: 'spinner' }), t("Loading conversation…")));
      return;
    }
    const agent = this.host.agent(this.paneId!);
    const working = agent?.status === 'working' || agent?.status === 'blocked';
    const messages = transcript.messages;
    // 內容沒變就不重建；串流只更新最後一則時原地換掉那一段，
    // 避免整段 markdown 重新高亮造成閃爍。
    const signature = JSON.stringify([
      working,
      messages.map((message) => [message.id, message.text, message.tool ?? '', message.toolResult ?? '', message.diff?.hunks ?? '']),
      transcript.dialog ?? [],
      transcript.dialogTitle ?? '',
      transcript.dialogQuestion ?? '',
    ]);
    if (signature === this.renderSignature) {
      this.syncScrollButton();
      return;
    }
    const previous = this.renderedMessages;
    const onlyLastChanged = previous
      && this.renderedWorking === working
      && previous.length === messages.length
      && messages.length > 0
      && previous.slice(0, -1).every((message, index) => message.id === messages[index].id && message.text === messages[index].text)
      && messages[messages.length - 1].role === 'assistant'
      && this.patchAssistantNode(messages[messages.length - 1]);
    this.renderSignature = signature;
    this.renderedWorking = working;
    this.renderedMessages = messages.map((message) => ({ id: message.id, text: message.text }));
    if (onlyLastChanged) {
      if (this.atBottom) this.messages.scrollTop = this.messages.scrollHeight;
      this.syncScrollButton();
      return;
    }
    const nodes = this.renderTurns(messages, agent, working);
    if (working) nodes.push(h('div', { class: 'thinking' }, h('span', { class: 'spinner' }), t("Working…")));
    this.messages.replaceChildren(...nodes);
    // 原本就在底端（或第一次載入）才自動跟隨，使用者往上捲時不打斷閱讀。
    if (this.atBottom) this.messages.scrollTop = this.messages.scrollHeight;
    this.syncScrollButton();
    this.syncStickyTurns();
    // 版面完成後再量測一次，字型載入或換行改變時才不會漏掉「顯示較多」。
    window.requestAnimationFrame(() => this.syncClampable());
  }

  /** 依使用者訊息切回合。每回合的工具與中間回覆摺疊成「執行過程」，只保留最終回覆。 */
  private renderTurns(messages: ChatMessage[], agent: AgentView | undefined, working: boolean): HTMLElement[] {
    const { h } = this.host;
    const turns: ChatMessage[][] = [];
    for (const message of messages) {
      if (message.role === 'user' || turns.length === 0) turns.push([]);
      turns[turns.length - 1].push(message);
    }
    const out: HTMLElement[] = [];
    turns.forEach((turn, index) => {
      const active = index === turns.length - 1 && working;
      const nodes = this.renderTurn(turn, agent, active);
      // 每個使用者訊息與其回覆包成一組，讓問題在捲動時固定在上方。
      if (turn[0]?.role === 'user') out.push(h('div', { class: 'exchange' }, ...nodes));
      else out.push(...nodes);
    });
    return out;
  }

  private renderTurn(turn: ChatMessage[], agent: AgentView | undefined, active: boolean): HTMLElement[] {
    const { h } = this.host;
    const out: HTMLElement[] = [];
    const user = turn[0]?.role === 'user' ? turn[0] : undefined;
    if (user) out.push(this.renderUserMessage(user));
    const rest = user ? turn.slice(1) : turn;
    if (!rest.length) return out;

    const hasTools = rest.some((message) => message.role === 'tool');
    if (!hasTools) {
      for (const message of rest) {
        if (message.role === 'assistant') out.push(this.renderAssistantMessage(message, agent));
        else out.push(this.renderMessage(message, agent));
      }
      return out;
    }

    // 找出最後一則 assistant 當「最終結果」，其餘（工具 + 中間回覆）收進可摺疊的執行過程。
    let lastAssistant = -1;
    for (let i = rest.length - 1; i >= 0; i--) {
      if (rest[i].role === 'assistant') { lastAssistant = i; break; }
    }
    const process = rest.slice(0, lastAssistant >= 0 ? lastAssistant : rest.length);
    const result = lastAssistant >= 0 ? rest.slice(lastAssistant) : [];
    out.push(h(
      'details',
      {
        class: `tool-group${active ? ' active' : ''}`,
        open: active,
        title: t("Show the work that led to this reply"),
      },
      h('summary', {}, h('span', { class: 'tool-count' }, this.toolSummary(process))),
      h('div', { class: 'tool-group-body' }, ...process.map((message) => this.renderMessage(message, agent))),
    ));
    for (const message of result) {
      if (message.role === 'assistant') out.push(this.renderAssistantMessage(message, agent));
      else out.push(this.renderMessage(message, agent));
    }
    return out;
  }

  private toolSummary(messages: ChatMessage[]): string {
    const names = [...new Set(messages.filter((m) => m.role === 'tool' && m.tool).map((m) => m.tool!))];
    if (!names.length) return t("Execution steps");
    return names.length > 3 ? t("{0} steps", String(names.length)) : names.join(' · ');
  }

  private renderMessage(message: ChatMessage, agent: AgentView | undefined): HTMLElement {
    const { h } = this.host;
    switch (message.role) {
      case 'user': return this.renderUserMessage(message);
      case 'assistant': return this.renderAssistantMessage(message, agent);
      case 'tool': return this.renderToolMessage(message);
      case 'terminal': return h('pre', { class: 'terminal' }, message.text);
      default: return h('div', { class: 'notice' }, message.text);
    }
  }

  private renderUserMessage(message: ChatMessage): HTMLElement {
    const { h } = this.host;
    const turn = h('div', { class: 'turn user', 'aria-label': t("Your message") });
    const more = h('button', {
      type: 'button',
      class: 'bubble-more',
      onclick: (event: MouseEvent) => {
        // 展開／收合固定在頂端的長問題，不要觸發「捲回問題開頭」。
        event.stopPropagation();
        const expanded = turn.classList.toggle('expanded');
        more.textContent = expanded ? t("Show less") : t("Show more");
      },
    }, t("Show more"));
    turn.append(
      h('div', { class: 'bubble', title: message.text },
        h('div', { class: 'bubble-text' }, message.text),
        more,
      ),
    );
    return turn;
  }

  /** 原地更新最後一則回覆；找不到對應節點時回傳 false 交給完整重建。 */
  private patchAssistantNode(message: ChatMessage): boolean {
    if (!message.id) return false;
    const selector = `[data-message-id="${String(message.id).replace(/["\\]/g, '\\$&')}"]`;
    const node = this.messages?.querySelector<HTMLElement>(selector);
    if (!node) return false;
    node.innerHTML = renderMarkdown(message.text);
    return true;
  }

  private renderAssistantMessage(message: ChatMessage, agent: AgentView | undefined): HTMLElement {
    const { h } = this.host;
    const name = agent?.label || agent?.name || agent?.kind || 'agent';
    const body = h('div', { class: 'markdown', 'data-message-id': message.id });
    body.innerHTML = renderMarkdown(message.text);
    return h('div', { class: 'turn assistant', 'aria-label': t("Reply from {0}", name) },
      h('div', { class: 'content' }, body),
    );
  }

  private renderToolMessage(message: ChatMessage): HTMLElement {
    const { h } = this.host;
    const children: HTMLElement[] = [];
    if (message.tool) children.push(h('div', { class: 'tool-name' }, message.tool));
    if (message.diff) {
      const body = h('div', { class: 'tool-body' });
      body.innerHTML = renderDiffBlock(message.diff.hunks);
      children.push(body);
    } else if (message.toolInput) {
      const body = h('div', { class: 'tool-body' });
      body.innerHTML = renderCodeBlock(toolLang(message.tool), message.toolInput);
      children.push(body);
    }
    if (message.toolResult) {
      children.push(h('div', { class: 'tool-result-label' }, t("Result")));
      children.push(h('pre', { class: 'terminal tool-result' }, message.toolResult));
    }
    return h('div', { class: 'turn tool', 'aria-label': t("Tool call") }, ...children);
  }

  private requestTranscriptResync(paneId: string): void {
    if (this.resyncRequestedPane === paneId) return;
    this.resyncRequestedPane = paneId;
    this.host.send({ type: 'openPane', paneId });
  }

  setTranscript(next: Transcript, revision = 0): void {
    this.transcript = next;
    this.lastRevision = revision;
    this.resyncRequestedPane = null;
    this.renderMessages();
    this.renderComposer();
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

    if (patch.updateLast) {
      const lastIdx = this.transcript.messages.length - 1;
      this.transcript.messages[lastIdx] = { ...patch.updateLast };
    }
    if (patch.append?.length) {
      this.transcript.messages.push(...patch.append.map((item) => ({ ...item })));
    }
    const messagesChanged = Boolean(patch.updateLast || patch.append?.length);

    let metaChanged = false;
    let onlyUsageChanged = false;
    if (patch.meta) {
      const meta = patch.meta;
      const keys = Object.keys(meta) as (keyof typeof meta)[];
      onlyUsageChanged = keys.length === 1 && keys[0] === 'usage' && meta.usage != null;
      if ('model' in meta) this.transcript.model = meta.model ?? undefined;
      if ('effort' in meta) this.transcript.effort = meta.effort ?? undefined;
      if ('usage' in meta) this.transcript.usage = meta.usage ?? undefined;
      if ('dialog' in meta) this.transcript.dialog = meta.dialog && meta.dialog.length ? meta.dialog : undefined;
      if ('dialogTitle' in meta) this.transcript.dialogTitle = meta.dialogTitle ?? undefined;
      if ('dialogQuestion' in meta) this.transcript.dialogQuestion = meta.dialogQuestion ?? undefined;
      metaChanged = keys.length > 0;
    }

    if (this.paneId !== patch.paneId) return;
    if (messagesChanged) this.renderMessages();
    if (metaChanged && (!onlyUsageChanged || !this.patchUsageInPlace(this.transcript))) this.renderComposer();
    else if (patch.append?.length && this.host.readOnly?.(patch.paneId)) this.renderComposer();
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

  finishSend(paneId: string, requestId: number, error?: string): void {
    if (this.sending.get(paneId) !== requestId) return;
    this.sending.delete(paneId);
    if (error !== undefined) this.sendErrors.set(paneId, error);
    if (this.paneId === paneId) {
      this.composerKey = '';
      this.renderComposer();
    }
  }

  receiveDraft(paneId: string, draft: Draft): void {
    const current = this.draft(paneId);
    if (JSON.stringify(current) === JSON.stringify(draft)) return;
    const attachments = JSON.stringify(current.attachments ?? []) === JSON.stringify(draft.attachments ?? [])
      ? current.attachments : draft.attachments;
    Object.assign(current, {
      ...draft, attachments, model: draft.model, effort: draft.effort,
      modelDirty: draft.modelDirty, effortDirty: draft.effortDirty,
    });
    this.host.persist();
    if (this.paneId === paneId) {
      this.composerKey = '';
      this.renderComposer();
    }
  }

  private sendPrompt(paneId: string, text: string, draft?: Draft): void {
    if (this.sending.has(paneId) || this.host.readOnly?.(paneId) || !this.host.agent(paneId)) return;
    const requestId = this.nextRequestId++;
    this.sendErrors.delete(paneId);
    this.sending.set(paneId, requestId);
    this.host.send({
      type: 'send', requestId, paneId, text,
      attachments: draft?.attachments ?? [],
      model: draft?.modelDirty ? draft.model : undefined,
      effort: draft?.effortDirty ? draft.effort : undefined,
      draft: draft && { ...draft },
    });
    this.closeCompletion();
    this.renderComposer();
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
    this.host.persistDraft(paneId);
    if (this.paneId === paneId) {
      this.composerKey = '';
      this.renderComposer();
    }
  }

  private draft(paneId: string): Draft {
    return (this.host.drafts[paneId] ??= { text: '' });
  }

  // ---------- 捲動 ----------

  private renderComposer(): void {
    if (!this.paneId || !this.composer) return;
    // 組字完成前，延後輸入框與工具列的更新。
    if (this.composingElement?.isConnected) return;
    const paneId = this.paneId;
    const { h, icon, send } = this.host;
    const agent = this.host.agent(paneId);
    const preset = this.host.preset(agent);
    const transcript = this.transcript?.paneId === paneId ? this.transcript : null;
    const readOnly = this.host.readOnly?.(paneId);
    const sending = this.sending.has(paneId);
    const keysOpen = this.terminalKeysOpen.has(paneId);
    const canBookmark = Boolean(readOnly && this.host.saveMemory && transcript?.messages.some(isMessageForMemory));
    const key = JSON.stringify([
      paneId, readOnly, agent?.status, preset?.id, sending, keysOpen, canBookmark,
      transcript && [transcript.model, transcript.effort, transcript.dialog, transcript.dialogTitle, transcript.dialogQuestion, transcript.usage],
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
    const waiting = agent?.status === 'blocked' || Boolean(transcript?.dialog?.length);

    if (!this.input) {
      this.input = h('textarea', { id: `composer-${paneId}`, name: 'message', rows: 1, 'aria-label': t('Message') });
      this.trackComposition(this.input);
    }
    const textarea = this.input;
    if (textarea.value !== draft.text) textarea.value = draft.text;
    textarea.disabled = Boolean(readOnly);
    textarea.placeholder = waiting
      ? t('Choose an option above. After choosing “Type something”, enter your answer here.')
      : t('Message, / commands, @ files (Enter to send)');
    const autosize = () => {
      textarea.style.height = 'auto';
      textarea.style.height = `${Math.min(textarea.scrollHeight, 240)}px`;
    };
    textarea.oninput = () => {
      draft.text = textarea.value;
      this.host.persistDraft(paneId);
      autosize();
      this.updateCompletion(textarea, paneId);
    };
    textarea.onkeydown = (event) => this.onKeyDown(event, textarea, paneId, submit);
    textarea.onblur = () => setTimeout(() => {
      if (!this.actionMenuOpen) this.closeCompletion();
    }, 150);
    textarea.onpaste = (event) => {
      const files = Array.from(event.clipboardData?.files ?? []);
      if (!files.length) return;
      event.preventDefault();
      void this.uploadFiles(paneId, files);
    };

    const submit = () => {
      if (this.composingElement === textarea) return;
      const text = draft.text.trim();
      if (!text && !draft.attachments?.length) return;
      this.rememberHistory(paneId, text);
      this.sendPrompt(paneId, text, draft);
      textarea.focus();
    };

    // 附加檔案
    const chips = (draft.attachments ?? []).map((file) =>
      h(
        'span',
        { class: 'chip', title: file },
        icon('file'),
        h('span', { class: 'chip-text' }, file.split('/').pop() ?? file),
        h(
          'button',
          {
            class: 'chip-remove',
            type: 'button',
            title: t("Remove"),
            'aria-label': t("Remove {0}", file),
            onclick: () => {
              draft.attachments = (draft.attachments ?? []).filter((item) => item !== file);
              this.host.persistDraft(paneId);
              this.composerKey = '';
              this.renderComposer();
            },
          },
          '×',
        ),
      ),
    );

    const insertTrigger = (trigger: string) => {
      const start = textarea.selectionStart ?? textarea.value.length;
      const before = textarea.value.slice(0, start);
      const needsSpace = before && !/\s$/.test(before);
      const text = trigger === '/' ? '/' : `${needsSpace ? ' ' : ''}${trigger}`;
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
      h('button', { type: 'button', class: 'tool-button', title: t("Attach files"), 'aria-label': t("Attach files"), onclick: () => send({ type: 'pickFiles', paneId }) }, icon('attach')),
      h('button', { type: 'button', class: 'tool-button trigger', title: t("Mention a file (@)"), 'aria-label': t("Mention a file"), onclick: () => insertTrigger('@') }, '@'),
      h('button', { type: 'button', class: 'tool-button trigger', title: t("Mention an agent ($)"), 'aria-label': t("Mention an agent"), onclick: () => insertTrigger('$') }, '$'),
      h('button', { type: 'button', class: `tool-button trigger action-trigger ${this.actionMenuOpen ? 'open' : ''}`, title: t("Commands (/)"), 'aria-label': t("Commands"), 'aria-expanded': String(this.actionMenuOpen), onclick: (event: MouseEvent) => {
        event.stopPropagation();
        this.toggleActionMenu(paneId);
      } }, '/'),
    ];
    const pill: HTMLElement[] = [];
    if (preset?.models.length) {
      pill.push(
        this.chipPicker('model', preset.models, draft.model, t("Model"), currentModel, !preset.canSwitchModel, (value) => {
          draft.model = value || undefined;
          draft.modelDirty = Boolean(value) && value !== currentModel;
          this.host.persistDraft(paneId);
        }),
      );
    }
    if (preset?.efforts.length) {
      pill.push(
        this.chipPicker('effort', preset.efforts, draft.effort, t('Effort'), currentEffort, !preset.canSwitchEffort, (value) => {
          draft.effort = value || undefined;
          draft.effortDirty = Boolean(value) && value !== currentEffort;
          this.host.persistDraft(paneId);
        }),
      );
    }
    if (pill.length) toolbar.push(h('span', { class: 'model-pill' }, ...pill));
    toolbar.push(h('div', { class: 'spacer' }));
    if (transcript?.usage) toolbar.push(this.renderUsage(transcript));
    if (agent?.status === 'working') {
      toolbar.push(
        h('button', { type: 'button', class: 'tool-button', title: t("Interrupt (Esc)"), 'aria-label': t("Interrupt"), onclick: () => send({ type: 'interrupt', paneId }) }, icon('stop')),
      );
    }
    toolbar.push(
      h(
        'button',
        { type: 'submit', class: 'send-button', title: t('Send (Enter)'), 'aria-label': t('Send'), disabled: !agent || sending },
        icon('send'),
      ),
    );

    if (!this.composerParts) {
      const dialog = h('div', { class: 'dialog-slot' });
      const error = h('div', { class: 'composer-error', role: 'alert' });
      const chips = h('div', { class: 'chips', hidden: true });
      const toolbar = h('div', { class: 'input-toolbar' });
      const completion = h('div', { class: 'completion', role: 'listbox', hidden: true });
      const form = h('form', { class: 'chat-input', action: '#', method: 'post', noValidate: true, 'aria-label': t('Message') }, completion, chips, textarea, toolbar);
      this.composerParts = { dialog, error, chips, toolbar, form };
      this.composer.append(dialog, error, form);
    }
    const parts = this.composerParts;
    const error = this.sendErrors.get(paneId) ?? '';
    if (parts.error.textContent !== error) parts.error.textContent = error;
    parts.form.onsubmit = (event) => { event.preventDefault(); submit(); };
    parts.form.setAttribute('aria-busy', String(sending));

    const dialogKey = JSON.stringify([
      paneId,
      readOnly,
      agent?.status === 'blocked',
      keysOpen,
      canBookmark,
      transcript?.dialog,
      transcript?.dialogTitle,
      transcript?.dialogQuestion,
    ]);
    if (dialogKey !== this.slotKeys.dialog) {
      this.slotKeys.dialog = dialogKey;
      if (readOnly) {
        parts.dialog.replaceChildren(
          h('div', { class: 'task-readonly-notice', role: 'status' }, readOnly),
          ...(canBookmark ? [h('button', {
            type: 'button', class: 'link save-message-memory', onclick: () => this.saveLatestMemory(paneId),
          }, t('Save as memory'))] : []),
        );
      } else {
        parts.dialog.replaceChildren(...this.renderDialog(paneId, transcript, agent));
      }
    }

    const chipsKey = JSON.stringify([paneId, readOnly, draft.attachments]);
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
      sending,
    ]);
    if (toolbarKey !== this.slotKeys.toolbar) {
      this.slotKeys.toolbar = toolbarKey;
      parts.toolbar.replaceChildren(...toolbar);
    }

    if (readOnly) {
      for (const button of parts.form.querySelectorAll<HTMLButtonElement>('button')) button.disabled = true;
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
        this.renderComposer();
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

  private saveLatestMemory(paneId: string): void {
    const messages = this.transcript?.paneId === paneId ? this.transcript.messages : [];
    for (let index = messages.length - 1; index >= 0; index--) {
      if (isMessageForMemory(messages[index])) {
        this.host.saveMemory?.(paneId, messages[index], index);
        return;
      }
    }
  }

  private renderDialog(paneId: string, transcript: Transcript | null, agent: AgentView | undefined): HTMLElement[] {
    const { h, send } = this.host;
    const options = transcript?.dialog ?? [];
    const blocked = agent?.status === 'blocked' || options.length > 0;
    if (!blocked && !this.terminalKeysOpen.has(paneId)) return [];
    return [
      h(
        'section',
        { class: `dialog-card ${blocked ? 'blocked' : ''}`, 'aria-label': blocked ? t("Agent awaiting a response") : t("Terminal keys") },
        h(
          'div',
          { class: 'dialog-title' },
          blocked ? t("Agent is waiting for your response") : t("Terminal keys"),
          transcript?.dialogTitle ? h('span', { class: 'dialog-tag' }, transcript.dialogTitle.replace(/^[☐☒✔✓□■]\s*/, '')) : null,
        ),
        options.length && transcript?.dialogQuestion ? h('div', { class: 'dialog-question' }, transcript.dialogQuestion) : null,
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
   *
   * 注意：dragover 必須無條件 preventDefault，否則瀏覽器不會觸發 drop；
   * 也不能只用 dataTransfer.types 判斷——拖曳過程中 types 可能還沒公開。
   */
  private installDrop(): void {
    const { h } = this.host;
    const overlay = h(
      'div',
      { class: 'drop-overlay', 'aria-hidden': 'true' },
      h('div', { class: 'drop-plus' }, '+'),
      h('div', {}, t("Drop to attach files")),
      h('div', { class: 'drop-sub' }, t("From the VS Code Explorer, copy the file and paste it in the message box")),
      h('div', { class: 'drop-diagnostic' }),
    );
    document.body.append(overlay);
    let watchdog: number | undefined;
    const reset = () => {
      window.clearTimeout(watchdog);
      watchdog = undefined;
      document.body.classList.remove('dragging');
    };
    // VS Code 檔案總管的拖曳若沒有按 Shift，工作台會在 drop 前就取消，
    // 連 dragleave 都不會送出，所以靠計時器把覆蓋層收掉，避免卡住。
    const arm = () => {
      window.clearTimeout(watchdog);
      watchdog = window.setTimeout(reset, 2000);
    };
    const diagnostic = (text: string) => {
      const el = overlay.querySelector<HTMLElement>('.drop-diagnostic');
      if (el) el.textContent = text;
    };
    const active = () => this.paneId !== null && Boolean(this.messages?.isConnected);
    const looksLikeFiles = (event: DragEvent) => {
      const types = Array.from(event.dataTransfer?.types ?? []);
      // 沒有 types 時也視為可能是檔案（部分環境直到 drop 才公開）。
      return types.length === 0 || types.some((type) =>
        type === 'Files' || type.toLowerCase().includes('uri-list') || type === 'resourceurls'
        || type.toLowerCase() === 'codefiles' || type.toLowerCase() === 'codeeditors'
        || type === 'text/plain');
    };
    window.addEventListener('dragenter', (event) => {
      if (!active()) return;
      event.preventDefault();
      const types = Array.from(event.dataTransfer?.types ?? []);
      diagnostic(`types: ${types.join(', ') || '(empty)'}`);
      if (!looksLikeFiles(event)) return;
      document.body.classList.add('dragging');
      arm();
    });
    window.addEventListener('dragover', (event) => {
      if (!active()) return;
      // 必須無條件 preventDefault，否則 drop 不會觸發。
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
      const types = Array.from(event.dataTransfer?.types ?? []);
      diagnostic(`types: ${types.join(', ') || '(empty)'}`);
      if (looksLikeFiles(event)) document.body.classList.add('dragging');
      arm();
    });
    window.addEventListener('dragleave', (event) => {
      // 只有真的離開視窗（relatedTarget 為 null）才收起；子元素間移動由 watchdog 續命。
      if (!event.relatedTarget) reset();
    });
    window.addEventListener('dragend', reset);
    document.addEventListener('mouseup', reset, true);
    window.addEventListener('drop', (event) => {
      reset();
      if (!active()) return;
      event.preventDefault();
      const paneId = this.paneId!;
      const data = event.dataTransfer;
      if (!data) return;
      diagnostic(`drop: ${Array.from(data.types ?? []).join(', ') || '(empty)'}`);
      const uris = extractDroppedUris(data);
      if (uris.length) {
        this.host.send({ type: 'dropUris', paneId, uris });
        return;
      }
      const files = Array.from(data.files ?? []);
      if (files.length) {
        void this.uploadFiles(paneId, files);
        return;
      }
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
    const dollar = /(^|\s)\$([^\s$]*)$/.exec(before);
    let next: { trigger: '/' | '@' | '$'; start: number; query: string } | null = null;
    if (slash) next = { trigger: '/', start: 0, query: slash[1] };
    else if (at) next = { trigger: '@', start: caret - at[2].length - 1, query: at[2] };
    else if (dollar) next = { trigger: '$', start: caret - dollar[2].length - 1, query: dollar[2] };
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
    // 用固定類別找 `/` 按鈕，不要靠位置（中間新增按鈕會位移）。
    const slashBtn = this.composer?.querySelector<HTMLElement>('.tool-button.action-trigger');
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
        item.kind === 'file' ? this.host.icon('file') : item.kind === 'agent' ? this.host.icon('bot') : null,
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
      this.sendPrompt(paneId, cmd);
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
        this.host.persistDraft(paneId);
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
                  this.saveLatestMemory(paneId);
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
            this.host.persistDraft(paneId);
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

  /** 送出後把訊息記進歷史（去重相鄰、上限 100 筆）。 */
  private rememberHistory(paneId: string, text: string): void {
    this.historyIndex = null;
    this.historyDraft = '';
    if (!text) return;
    const list = (this.host.history[paneId] ??= []);
    if (list[list.length - 1] === text) return;
    list.push(text);
    if (list.length > 100) list.splice(0, list.length - 100);
    this.host.persist();
  }

  /**
   * ↑／↓ 叫回上一個訊息。只有在游標位於開頭（↑）或結尾（↓）時才接管，
   * 避免多行編輯時無法上下移動游標；叫回期間原本打的內容會先暫存。
   */
  private recallHistory(event: KeyboardEvent, textarea: HTMLTextAreaElement, paneId: string): boolean {
    const list = this.host.history[paneId] ?? [];
    if (!list.length) return false;
    const atStart = textarea.selectionStart === 0 && textarea.selectionEnd === 0;
    const atEnd = textarea.selectionStart === textarea.value.length && textarea.selectionEnd === textarea.value.length;
    const singleLine = !textarea.value.includes('\n');
    if (event.key === 'ArrowUp' && !(atStart || singleLine)) return false;
    if (event.key === 'ArrowDown' && !(atEnd || singleLine)) return false;

    event.preventDefault();
    if (event.key === 'ArrowUp') {
      const index = this.historyIndex === null ? list.length - 1 : Math.max(0, this.historyIndex - 1);
      if (this.historyIndex === null) this.historyDraft = textarea.value;
      this.historyIndex = index;
      this.setComposerText(textarea, paneId, list[index]);
    } else {
      if (this.historyIndex === null) return true;
      const next = this.historyIndex + 1;
      if (next >= list.length) {
        this.historyIndex = null;
        this.setComposerText(textarea, paneId, this.historyDraft);
      } else {
        this.historyIndex = next;
        this.setComposerText(textarea, paneId, list[next]);
      }
    }
    return true;
  }

  /** 把歷史訊息放回輸入框（含草稿同步與高度重算）。 */
  private setComposerText(textarea: HTMLTextAreaElement, paneId: string, text: string): void {
    textarea.value = text;
    const draft = this.draft(paneId);
    draft.text = text;
    this.host.persist();
    textarea.style.height = 'auto';
    textarea.style.height = `${Math.min(textarea.scrollHeight, 240)}px`;
    textarea.setSelectionRange(text.length, text.length);
    this.updateCompletion(textarea, paneId);
  }

  private onKeyDown(event: KeyboardEvent, textarea: HTMLTextAreaElement, paneId: string, submit: () => void): void {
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
    if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
      if (this.recallHistory(event, textarea, paneId)) return;
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      submit();
      return;
    }
    if (event.key === 'Escape' && this.host.agent(paneId)?.status === 'working') {
      event.preventDefault();
      this.host.send({ type: 'interrupt', paneId });
    }
  }
}

function isMessageForMemory(message: ChatMessage): boolean {
  return (message.role === 'assistant' || message.role === 'user') && Boolean(message.text.trim());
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

/** 看起來像檔案位置的字串（URI 或絕對路徑）。 */
function looksLikePath(value: string): boolean {
  const text = value.trim();
  if (!text) return false;
  return /^(file:|vscode-remote:|untitled:|\/|~\/|[A-Za-z]:[\\/]|\\\\)/.test(text);
}

/**
 * 從拖放資料取出檔案位置。瀏覽器與 VS Code 對同一件事有多種格式：
 * - `text/uri-list`、`application/vnd.code.uri-list`：換行分隔的 URI。
 * - `resourceurls`：JSON 字串陣列或 \0 分隔。
 * - `CodeFiles`：VS Code 檔案總管的 \0 分隔 fs 路徑。
 * - `CodeEditors`：JSON 陣列，元素含 resource／external。
 * - `text/plain`：純文字路徑。
 * 逐一嘗試，回傳去除重複後的清單。
 */
export function extractDroppedUris(data: DataTransfer): string[] {
  const found: string[] = [];
  const push = (value: unknown) => {
    if (typeof value !== 'string') return;
    for (const piece of value.split(/\r?\n|\0/)) {
      const text = piece.trim();
      if (looksLikePath(text)) found.push(text);
    }
  };

  const types = Array.from(data.types ?? []);
  const toTry = [...new Set([...types, 'text/uri-list', 'application/vnd.code.uri-list', 'resourceurls', 'CodeFiles', 'CodeEditors'])];
  for (const type of toTry) {
    let raw = '';
    try {
      raw = data.getData(type);
    } catch {
      continue;
    }
    if (!raw) continue;
    const trimmed = raw.trim();
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed);
        const items = Array.isArray(parsed) ? parsed : [parsed];
        for (const item of items) {
          if (typeof item === 'string') push(item);
          else if (item && typeof item === 'object') {
            push(item.resource);
            push(item.external);
            push(item.fsPath);
            push(item.path);
          }
        }
        continue;
      } catch { /* 不是 JSON，往下當純文字處理 */ }
    }
    push(raw);
  }
  return [...new Set(found)];
}
