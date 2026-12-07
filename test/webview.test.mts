import { parsePrompt } from '../src/codexMenu.ts';
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { Window, type HTMLButtonElement as DOMButton, type HTMLElement as DOMElement, type HTMLInputElement as DOMInput, type HTMLTextAreaElement as DOMTextArea } from 'happy-dom';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const bundle = await build({
  absWorkingDir: fileURLToPath(new URL('..', import.meta.url)), entryPoints: ['webview/main.ts'],
  bundle: true, write: false, format: 'iife', loader: { '.css': 'empty' }, logLevel: 'silent',
  plugins: [{
    name: 'mock-xterm',
    setup(builder) {
      builder.onResolve({ filter: /^@xterm\/xterm$/ }, () => ({ path: 'xterm', namespace: 'mock-xterm' }));
      builder.onLoad({ filter: /.*/, namespace: 'mock-xterm' }, () => ({
        loader: 'js',
        contents: `export class Terminal {
          constructor(options) {
            this.element = document.createElement('div');
            this.element.className = 'xterm';
            this.element.dataset.disableStdin = String(options.disableStdin);
            this.resize(options.cols, options.rows);
          }
          open(viewport) { viewport.append(this.element); }
          resize(cols, rows) { this.element.dataset.size = cols + 'x' + rows; }
          onRender() {}
          write(data, done) { this.element.append(data); queueMicrotask(done); }
          dispose() { this.element.remove(); }
        }`,
      }));
    },
  }],
});

function fixture(language = 'zh-TW', browserLanguage = 'en-US', editorPane?: string, paneIdOverride?: string, savedPages: Record<string, string> = {}) {
  const window = new Window({ url: 'http://localhost', settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true } });
  const document = window.document;
  document.documentElement.lang = language;
  Object.defineProperty(window.navigator, 'language', { configurable: true, value: browserLanguage });
  document.body.innerHTML = '<div id="app"></div>';
  if (editorPane) document.body.dataset.editorPane = encodeURIComponent(editorPane);
  // DOM 測試不計算版面；以屬性模擬訊息區的可捲動範圍，驗證「回到最新」按鈕。
  Object.defineProperty(window.HTMLElement.prototype, 'scrollHeight', {
    configurable: true,
    get() { return this.classList?.contains('messages') ? (this.__scrollHeight ?? 1000) : 0; },
  });
  Object.defineProperty(window.HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get() { return this.classList?.contains('messages') ? (this.__clientHeight ?? 400) : 0; },
  });
  Object.defineProperty(window.HTMLElement.prototype, 'scrollTop', {
    configurable: true,
    get() { return this.__scrollTop ?? 0; },
    set(value) { this.__scrollTop = value; },
  });
  const sent: any[] = [];
  const paneId = paneIdOverride ?? 'wE:p1';
  const state: any = {
    connected: true, repoName: 'test', repoRoot: '/tmp/test', worktrees: [], workspaceId: 'wE', workspaceLabel: 'test', presets: [],
    spaces: [{ id: 's1', label: 'test', cwd: '/tmp/test', focused: true, desktop: true, projectWorktree: true }],
    tabs: [{ tabId: 'wE:t1', spaceId: 's1', label: 'test', number: 1, focused: true, status: 'working', agents: [
      { paneId, name: 'claude', kind: 'claude', label: null, presetId: null, status: 'working', title: 'Claude', focused: true },
      { paneId: 'wE:p2', name: 'codex', kind: 'codex', label: null, presetId: null, status: 'working', title: 'Codex', focused: false },
    ] }],
  };
  const transcript: any = { paneId, source: 'claude', messages: [{ role: 'assistant', text: '工作進行中。' }], usage: { contextTokens: 1 } };
  (window as any).acquireVsCodeApi = () => ({ getState: () => ({ route: { view: 'pane', paneId }, drafts: {}, taskUi: { pages: savedPages, selectedPanes: {} } }), setState() {}, postMessage(message: any) { sent.push(message); } });
  const emit = (data: unknown) => window.dispatchEvent(new window.MessageEvent('message', { data }));
  window.eval(bundle.outputFiles[0].text);
  emit({ type: 'state', state: structuredClone(state) });
  emit({ type: 'transcript', transcript: structuredClone(transcript) });
  const input = () => document.querySelector<DOMTextArea>('.chat-input > textarea')!;
  const updateState = () => { state.tabs[0].agents[1].title += '.'; emit({ type: 'state', state: structuredClone(state) }); };
  const updateTranscript = () => emit({ type: 'transcript', transcript: structuredClone(transcript) });
  return { window, document, sent, paneId, state, transcript, emit, input, updateState, updateTranscript };
}

test('同一個 Space 清單可開啟其他專案的問題，並將新問題送到指定 Space', async () => {
  const f = fixture();
  try {
    f.state.spaces.push({
      id: 's2', label: '其他專案', cwd: '/tmp/other', focused: false, desktop: true, projectWorktree: false,
    });
    f.state.tabs.push({
      tabId: 'wB:t1', spaceId: 's2', label: '其他問題', number: 2, focused: false, status: 'working',
      agents: [{ paneId: 'wB:p1', name: 'claude', kind: 'claude', label: null, title: 'Claude', status: 'working' }],
    });
    f.updateState();
    f.document.querySelector<DOMButton>('.space-home')!.click();
    const other = f.document.querySelector('[data-space-id="s2"]')!;
    assert.match(other.textContent, /其他專案/);
    assert.match(other.textContent, /其他問題/);
    assert.doesNotMatch(f.document.querySelector('[data-space-id="s1"]')!.textContent, /其他問題/);
    other.querySelector<DOMButton>('.space-actions button')!.click();
    assert.deepEqual(structuredClone(f.sent.find(({ type }) => type === 'newTab')), { type: 'newTab', spaceId: 's2' });
    other.querySelector<DOMButton>('.row')!.click();
    f.document.querySelector<DOMButton>('[data-agent-pane="wB:p1"]')!.click();
    assert.equal(f.sent.filter(({ type }) => type === 'openPane').at(-1).paneId, 'wB:p1');
    assert.equal(f.sent.some(({ type }) => type === 'switchWorktree' || type === 'focusTab'), false);
    f.document.querySelector<DOMButton>('.space-home')!.click();
    assert.equal(f.document.querySelectorAll('main.space-list details[open]').length, 2);
  } finally { await f.window.happyDOM.close(); }
});

test('新增 agent 選擇其他 Space 後限制目的地，並傳送該 Space 的 ID', async () => {
  const f = fixture();
  try {
    f.state.spaces.push({ id: 's2', label: 'Other', cwd: '/tmp/other', desktop: true, projectWorktree: false });
    f.state.tabs.push({ tabId: 'other-tab', spaceId: 's2', label: 'Other task', agents: [] });
    f.updateState();
    f.emit({ type: 'navigate', view: 'newAgent' });
    const space = f.document.querySelector<any>('select[aria-label="Space"]')!;
    assert.equal(space.value, 's1');
    space.value = 's2';
    space.dispatchEvent(new f.window.Event('change'));
    const destination = f.document.querySelector<any>('.form label:nth-child(3) select')!;
    assert.equal(destination.options.length, 2);
    assert.equal(destination.options[1].value, 'other-tab');
    const start = Array.from(f.document.querySelectorAll<DOMButton>('main button'))
      .find((button) => button.textContent.trim() === '啟動');
    assert.ok(start);
    start.click();
    const message = f.sent.find(({ type }) => type === 'newAgent');
    assert.equal(message.spaceId, 's2');
    assert.equal(message.tabId, null);
  } finally { await f.window.happyDOM.close(); }
});

test('工具列開啟目前 agent 的編輯器對話，帶入草稿', async () => {
  const f = fixture();
  try {
    f.input().value = '帶到編輯器';
    f.input().dispatchEvent(new f.window.Event('input'));
    const button = f.document.querySelector<DOMButton>('.conversation-editor-button')!;
    assert.equal(button.getAttribute('aria-label'), '在編輯器開啟對話');
    button.click();
    const request = f.sent.find(({ type }) => type === 'openConversationEditor');
    assert.equal(request.paneId, f.paneId);
    assert.equal(request.draft.text, '帶到編輯器');
  } finally { await f.window.happyDOM.close(); }
});

test('編輯器載入指定 agent 的對話、草稿及確認選項', async () => {
  const f = fixture('zh-TW', 'en-US', 'wE:p2');
  try {
    assert.equal(f.document.querySelector('main.task')?.getAttribute('data-pane-id'), 'wE:p2');
    assert.equal(f.document.querySelector('.conversation-editor-button'), null);
    assert.equal(f.document.activeElement, f.input());
    f.emit({ type: 'conversationDraft', paneId: 'wE:p2', draft: { text: '共用草稿' } });
    assert.equal(f.input().value, '共用草稿');
    const option = { number: 1, text: '允許', highlighted: true };
    f.emit({ type: 'transcript', revision: 9, transcript: { ...f.transcript, paneId: 'wE:p2', dialog: [option] } });
    f.document.querySelector<DOMButton>('.dialog-options button')!.click();
    assert.deepEqual(structuredClone(f.sent.find(({ type }) => type === 'chooseOption')),
      { type: 'chooseOption', paneId: 'wE:p2', number: 1 });
    f.emit({ type: 'transcriptPatch', paneId: 'wE:p2', revision: 10, meta: { dialog: null } });
    assert.equal(f.document.querySelector('.dialog-options'), null);
    f.document.querySelector<DOMButton>('[data-task-page="memory"]')!.click();
    f.document.querySelector<DOMButton>('[data-task-page="chat"]')!.click();
    assert.equal(f.document.querySelector('main.task')?.getAttribute('data-pane-id'), 'wE:p2');
    assert.equal(f.input().value, '共用草稿');
  } finally { await f.window.happyDOM.close(); }
});

test('對話主畫面顯示訊息泡泡，終端機抽屜預設關閉，點擊按鈕才訂閱並顯示訊框', async () => {
  const f = fixture();
  try {
    const messages = f.document.querySelector<DOMElement>('.messages')!;
    assert.ok(messages, '有對話訊息區');
    const mirror = f.document.querySelector<DOMElement>('.terminal-mirror')!;
    assert.equal(mirror.getAttribute('aria-label'), '終端機（唯讀鏡像）');
    assert.equal(mirror.classList.contains('open'), false, '預設抽屜關閉');
    assert.equal(f.sent.filter((message) => message.type === 'terminalSubscribe').length, 0, '預設不訂閱');

    f.document.querySelector<DOMButton>('[aria-label="切換即時終端機"]')!.click();
    assert.deepEqual(structuredClone(f.sent.find((message) => message.type === 'terminalSubscribe')),
      { type: 'terminalSubscribe', paneId: f.paneId, observe: true });
    assert.equal(mirror.classList.contains('open'), true, '點擊後展開');

    f.emit({ type: 'terminalFrame', streamId: 1, paneId: f.paneId, seq: 1, reset: true, cols: 100, rows: 30 });
    f.emit({ type: 'terminalFrame', streamId: 1, paneId: f.paneId, seq: 2, data: '即時輸出' });
    f.emit({ type: 'terminalFrame', streamId: 1, paneId: f.paneId, seq: 3, cols: 90, rows: 28 });
    const terminal = mirror.querySelector<DOMElement>('.xterm')!;
    assert.equal(terminal.dataset.disableStdin, 'true');
    assert.equal(terminal.dataset.size, '90x28');
    assert.match(mirror.textContent!, /即時輸出/);
    assert.equal(f.sent.filter((message) => message.type === 'terminalAck').at(-1).seq, 1);
    await Promise.resolve();
    assert.equal(f.sent.filter((message) => message.type === 'terminalAck').at(-1).seq, 3);
  } finally { await f.window.happyDOM.close(); }
});

test('開啟抽屜後切換 agent 會重新訂閱，關閉抽屜釋放鏡像', async () => {
  const f = fixture();
  try {
    f.document.querySelector<DOMButton>('[aria-label="切換即時終端機"]')!.click();
    f.emit({ type: 'terminalFrame', streamId: 1, paneId: f.paneId, seq: 1, reset: true, cols: 100, rows: 30 });
    f.emit({ type: 'terminalFrame', streamId: 1, paneId: f.paneId, seq: 2, data: '第一個 agent' });
    f.emit({ type: 'openedPane', paneId: 'wE:p2' });
    f.emit({ type: 'terminalFrame', streamId: 1, paneId: 'wE:p2', seq: 1, reset: true, cols: 80, rows: 24 });
    f.emit({ type: 'terminalFrame', streamId: 1, paneId: 'wE:p2', seq: 2, data: '第二個 agent' });
    assert.match(f.document.querySelector('.xterm')?.textContent ?? '', /第二個 agent/);
    assert.deepEqual(
      f.sent.filter((m) => m.type === 'terminalSubscribe' || m.type === 'terminalUnsubscribe').map(({ type, paneId }) => [type, paneId]),
      [['terminalSubscribe', f.paneId], ['terminalUnsubscribe', f.paneId], ['terminalSubscribe', 'wE:p2']],
    );
    f.document.querySelector<DOMButton>('[aria-label="切換即時終端機"]')!.click();
    assert.deepEqual(structuredClone(f.sent.at(-1)), { type: 'terminalUnsubscribe', paneId: 'wE:p2' });
    assert.equal(f.document.querySelector<DOMElement>('.terminal-mirror')!.classList.contains('open'), false);
  } finally { await f.window.happyDOM.close(); }
});

test('分頁式 Allow 顯示目前選項與操作說明，點擊後才送出選擇', async () => {
  const f = fixture();
  try {
    const screen = readFileSync(new URL('./fixtures-paged-allow-screen.txt', import.meta.url), 'utf8');
    const prompt = parsePrompt(screen);
    f.state.tabs[0].agents[0].status = 'idle'; f.updateState();
    f.transcript.dialog = prompt.options;
    f.transcript.dialogTitle = prompt.title;
    f.transcript.dialogQuestion = prompt.question;
    f.updateTranscript();
    const options = f.document.querySelectorAll<DOMButton>('.dialog-options > .option');
    assert.equal(options.length, 1, '只顯示目前可見的選項');
    assert.equal(options[0].querySelector('.option-text')!.textContent, 'Allow');
    assert.equal(options[0].querySelector('.option-desc')!.textContent, 'Run the tool and continue');
    assert.equal(f.document.querySelector('.dialog-question')!.textContent, 'Allow the mcp-search MCP server to run tool');
    assert.equal(f.document.querySelector('.dialog-card details'), null);
    assert.equal(f.sent.filter((message) => message.type === 'chooseOption').length, 0);
    options[0].click();
    assert.deepEqual(structuredClone(f.sent.find((message) => message.type === 'chooseOption')), { type: 'chooseOption', paneId: f.paneId, number: 1 });
  } finally { await f.window.happyDOM.close(); }
});

test('共用送出表單後，附加檔案與模型選單不會誤送訊息', async () => {
  const f = fixture();
  try {
    f.state.presets = [{ id: 'claude', label: 'Claude', models: ['opus', 'sonnet'], efforts: [], canSwitchModel: true, canSwitchEffort: false }];
    f.state.tabs[0].agents[0].presetId = 'claude'; f.updateState();
    const input = f.input(); input.value = '尚未送出的草稿'; input.dispatchEvent(new f.window.Event('input'));
    f.document.querySelector<DOMButton>('button[aria-label="附加檔案"]')!.click();
    assert.equal(f.sent.filter((message) => message.type === 'pickFiles').length, 1);
    f.document.querySelector<DOMButton>('.chip-picker')!.click();
    f.document.querySelectorAll<DOMButton>('.picker-option')[1].click();
    assert.equal(f.sent.filter((message) => message.type === 'send').length, 0);
    assert.equal(input.value, '尚未送出的草稿');
  } finally { await f.window.happyDOM.close(); }
});

test('模型/effort 選單在背景用量更新重新繪製後保持開啟，不會約 3 秒後自動收回', async () => {
  const f = fixture();
  try {
    f.state.presets = [{ id: 'claude', label: 'Claude', models: ['opus', 'sonnet'], efforts: [], canSwitchModel: true, canSwitchEffort: false }];
    f.state.tabs[0].agents[0].presetId = 'claude'; f.updateState();
    f.document.querySelector<DOMButton>('.chip-picker')!.click();
    assert.ok(f.document.querySelector('.picker-menu'), '選單已開啟');

    // 背景用量更新（如同 agent 工作時的 1.5 秒輪詢）觸發重新繪製。
    f.transcript.usage.contextTokens++; f.updateTranscript();
    await new Promise((resolve) => f.window.queueMicrotask(resolve));
    assert.ok(f.document.querySelector('.picker-menu'), '重新繪製後選單保持開啟');
    assert.equal(f.document.querySelector<DOMButton>('.chip-picker')!.getAttribute('aria-expanded'), 'true');

    // 模擬瀏覽器在舊元素被移除時送出的 focusout：舊 wrap 的延遲 close() 不得誤清 openPicker。
    const stale = f.document.querySelector<DOMElement>('.chip-picker-wrap')!;
    f.transcript.usage.contextTokens++; f.updateTranscript();
    await new Promise((resolve) => f.window.queueMicrotask(resolve));
    stale.dispatchEvent(new f.window.FocusEvent('focusout', { relatedTarget: null, bubbles: true }));
    await new Promise((resolve) => f.window.setTimeout(resolve, 0));

    // 再一次背景更新：若 openPicker 被誤清掉，這次就會把選單移除。
    f.transcript.usage.contextTokens++; f.updateTranscript();
    await new Promise((resolve) => f.window.queueMicrotask(resolve));
    assert.ok(f.document.querySelector('.picker-menu'), '多次重新繪製後選單仍保持開啟');
  } finally { await f.window.happyDOM.close(); }
});

test('中文組字期間，背景用量更新不會更換輸入框或中斷焦點', async () => {
  const f = fixture();
  try {
    const input = f.input(); input.focus();
    input.dispatchEvent(new f.window.CompositionEvent('compositionstart'));
    input.value = '正在輸入中文'; input.dispatchEvent(new f.window.InputEvent('input', { isComposing: true }));
    f.transcript.usage.contextTokens++;
    f.updateTranscript();
    assert.ok(f.input() === input, '背景更新不可更換中文組字中的輸入框');
    assert.ok(f.document.activeElement === input);
    assert.equal(input.value, '正在輸入中文');
  } finally { await f.window.happyDOM.close(); }
});

test('其他 agent 更新時，保留目前輸入框、草稿、選取位置與焦點', async () => {
  const f = fixture();
  try {
    const input = f.input(); input.value = '尚未送出的草稿'; input.dispatchEvent(new f.window.Event('input')); input.focus(); input.setSelectionRange(2, 4);
    f.updateState();
    assert.ok(f.input() === input, '其他 agent 更新不可重建目前的聊天框');
    assert.ok(f.document.activeElement === input);
    assert.equal(input.selectionStart, 2); assert.equal(input.selectionEnd, 4);
  } finally { await f.window.happyDOM.close(); }
});

test('輸入法的 Enter 與 Tab 不會送出訊息或接受補全', async () => {
  const f = fixture();
  try {
    const input = f.input(); input.value = '中文'; input.dispatchEvent(new f.window.Event('input')); input.focus();
    input.dispatchEvent(new f.window.KeyboardEvent('keydown', { key: 'Enter', keyCode: 229, bubbles: true, cancelable: true }));
    assert.equal(f.sent.filter((message) => message.type === 'send').length, 0);
    input.dispatchEvent(new f.window.CompositionEvent('compositionstart'));
    input.dispatchEvent(new f.window.KeyboardEvent('keydown', { key: 'Tab', keyCode: 229, bubbles: true, cancelable: true }));
    assert.equal(input.value, '中文');
  } finally { await f.window.happyDOM.close(); }
});

test('agent 工作時可用 Enter 直接送出，失敗保留草稿與附件', async () => {
  const f = fixture();
  try {
    f.emit({ type: 'attachments', paneId: f.paneId, paths: ['/tmp/test/input.md'] });
    const input = f.input();
    input.value = '下一則';
    input.dispatchEvent(new f.window.Event('input'));
    const enter = () => input.dispatchEvent(new f.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    enter();
    enter();
    const sends = () => f.sent.filter((message) => message.type === 'send');
    assert.equal(sends().length, 1);
    assert.equal(sends()[0].text, '下一則');
    assert.deepEqual(structuredClone(sends()[0].attachments), ['/tmp/test/input.md']);
    assert.equal('mode' in sends()[0], false);
    assert.equal(f.document.querySelector('.queue-slot, .turn.pending'), null);

    f.emit({ type: 'sendResult', paneId: f.paneId, requestId: sends()[0].requestId, error: '暫時無法送出' });
    assert.equal(input.value, '下一則');
    assert.match(f.document.querySelector('.chips')!.textContent, /input.md/);
    assert.match(f.document.querySelector('.composer-error')!.textContent, /暫時無法送出/);
    const button = f.document.querySelector<DOMButton>('button.send-button')!;
    assert.equal(button.getAttribute('aria-label'), '送出');
    assert.ok(button.querySelector('.icon-send'));
    button.click();
    assert.equal(sends().length, 2);
    f.emit({ type: 'conversationDraft', paneId: f.paneId, draft: { text: '', attachments: [] } });
    f.emit({ type: 'sendResult', paneId: f.paneId, requestId: sends()[1].requestId });
    assert.equal(input.value, '');
    assert.equal(f.document.querySelector('.chips')!.textContent, '');
  } finally { await f.window.happyDOM.close(); }
});

function collaborationFixture(language = 'zh-TW') {
  const f = fixture(language);
  f.state.presets = [
    { id: 'codex', label: 'Codex', models: [], efforts: [], canSwitchModel: false, canSwitchEffort: false, canAutomate: true },
    { id: 'custom', label: 'Custom shell', models: [], efforts: [], canSwitchModel: false, canSwitchEffort: false, canAutomate: false },
  ];
  f.state.tabs[0].agents.push({ paneId: 'wE:p3', name: 'reviewer', kind: 'codex', label: 'Reviewer', presetId: 'codex', status: 'idle', title: 'Review', focused: false });
  f.updateState();
  const planner = { paneId: f.paneId, tabId: 'wE:t1', harness: 'claude', name: 'Claude' };
  const worker = { paneId: 'wE:p2', tabId: 'wE:t1', harness: 'codex', name: 'Codex-impl' };
  const reviewer = { paneId: 'wE:p3', tabId: 'wE:t1', harness: 'codex', name: 'Reviewer' };
  const task: any = {
    id: 'task-1', tabId: 'wE:t1', title: 'test', repositoryRoot: '/tmp/test', checkoutPath: '/tmp/test',
    createdAt: '2026-01-01T10:00:00Z', updatedAt: '2026-01-01T10:01:00Z', status: 'active', generation: 1, enabled: true,
    planner, participants: [planner, worker, reviewer], handoffs: [], userMessages: [],
    requests: [{ id: 'R-01', taskId: 'task-1', requestedBy: planner, target: worker, generation: 1, revision: 1,
      prompt: '重構 auth 並回報測試結果', status: 'running', createdAt: '2026-01-01T10:00:00Z', updatedAt: '2026-01-01T10:01:00Z', reports: [], replies: [] }],
    events: [{ id: 'event-1', at: '2026-01-01T10:01:00Z', type: 'delegated', text: 'Claude 委派實作', requestId: 'R-01', paneId: worker.paneId }],
    memoryReferences: [{ id: 42, title: '保留 401 格式', text: '不變更對外 API', project: 'test', source: { paneId: planner.paneId, messageIndex: 0 }, savedAt: '2026-01-01T10:01:00Z' }],
  };
  const emitTasks = (tasks = [task]) => f.emit({ type: 'collaborationState', tasks: structuredClone(tasks) });
  emitTasks();
  const click = (selector: string) => {
    const button = f.document.querySelector<DOMButton>(selector);
    assert.ok(button, `找不到 ${selector}`); button.click();
  };
  const button = (text: string) => {
    const result = Array.from(f.document.querySelectorAll<DOMButton>('button')).find((item) => item.textContent.trim() === text);
    assert.ok(result, `找不到按鈕 ${text}`); return result;
  };
  const edit = (selector: string, text: string) => {
    const element = f.document.querySelector<DOMTextArea>(selector)!;
    assert.ok(element); element.value = text; element.dispatchEvent(new f.window.Event('input')); return element;
  };
  const bookmark = () => {
    click('.tool-button.trigger[aria-expanded]');
    const item = Array.from(f.document.querySelectorAll('.action-command-item'))
      .find((element) => /Bookmarks|書籤/.test(element.textContent));
    assert.ok(item, '找不到書籤動作');
    item.dispatchEvent(new f.window.MouseEvent('mousedown', { bubbles: true, cancelable: true }));
  };
  return { ...f, task, planner, worker, reviewer, emitTasks, click, button, edit, bookmark };
}

test('問題導覽維持同一範圍，agent 切換器只出現在對話', async () => {
  const f = collaborationFixture();
  try {
    f.click('[data-task-page="collaboration"]');
    assert.equal(f.document.querySelector('.task-agents'), null);
    assert.match(f.document.querySelector('.task-title')!.textContent, /test/);
    assert.match(f.document.querySelector('.task-planner')!.textContent, /Claude/);
    assert.match(f.document.querySelector('.task-content')!.textContent, /R-01/);
    f.click('[data-task-page="memory"]');
    assert.equal(f.document.querySelector('.task-agents'), null);
    assert.match(f.document.querySelector('.task-content')!.textContent, /不變更對外 API/);
    f.task.events.push({ id: 'event-2', at: '2026-01-01T10:02:00Z', type: 'state_changed', text: 'worker 更新', requestId: 'R-01' });
    f.emitTasks(); f.updateState();
    assert.equal(f.document.querySelector('main.task')!.getAttribute('data-page'), 'memory');
    f.click('[data-task-page="chat"]');
    f.click('[data-agent-pane="wE:p2"]');
    assert.equal(f.sent.filter((msg) => msg.type === 'openPane').at(-1).paneId, 'wE:p2');
    f.click('[data-task-page="memory"]');
    assert.match(f.document.querySelector('.task-content')!.textContent, /Claude-mem #42/);
    assert.equal(f.document.querySelector('main.task')!.getAttribute('data-tab-id'), 'wE:t1');

    const other = { ...structuredClone(f.task), id: 'task-2', tabId: 'wE:t2', title: '另一個問題', requests: [], events: [], memoryReferences: [{ id: 99, title: '另一個問題的記憶', savedAt: '2026-01-01T10:03:00Z' }] };
    f.state.tabs.push({ tabId: 'wE:t2', spaceId: 's1', label: '另一個問題', number: 2, focused: false, status: 'idle', agents: [{ ...f.state.tabs[0].agents[2], paneId: 'wE:p4' }] });
    f.updateState(); f.emitTasks([f.task, other]);
    f.emit({ type: 'navigate', view: 'history' });
    const row = Array.from(f.document.querySelectorAll<DOMButton>('.list .row')).find((item) => item.textContent.includes('另一個問題'))!;
    row.click(); f.click('[data-task-page="memory"]');
    assert.match(f.document.querySelector('.task-content')!.textContent, /Claude-mem #99/);
    assert.doesNotMatch(f.document.querySelector('.task-content')!.textContent, /Claude-mem #42/);
  } finally { await f.window.happyDOM.close(); }
});

test('記憶草稿保留來源與編輯內容，只有真正回傳 memory ID 才成功', async () => {
  const f = collaborationFixture();
  try {
    f.bookmark();
    f.edit('#task-memory-title', '保留錯誤契約');
    const text = f.edit('#task-memory-text', '整理後的決策，不是原文。'); text.focus(); text.setSelectionRange(2, 5);
    f.updateState(); f.emitTasks();
    assert.ok(f.document.querySelector('#task-memory-text') === text, '背景更新不能重建記憶編輯框');
    assert.equal(text.value, '整理後的決策，不是原文。');
    f.click('[data-task-page="chat"]');
    f.click('[data-agent-pane="wE:p2"]');
    assert.equal(f.document.querySelector<DOMTextArea>('#task-memory-text')!.value, text.value);
    assert.match(f.document.querySelector('.task-provenance')!.textContent, /claude/);
    assert.match(f.document.querySelector('.task-provenance')!.textContent, /\/tmp\/test/);
    f.click('.task-save-memory');
    const first = f.sent.filter((message) => message.type === 'saveTaskMemory').at(-1);
    assert.equal(first.tabId, 'wE:t1');
    assert.equal(first.title, '保留錯誤契約'); assert.equal(first.text, text.value);
    assert.deepEqual(structuredClone(first.source), { paneId: f.paneId, messageIndex: 0, role: 'assistant', text: '工作進行中。' });
    assert.doesNotMatch(f.document.querySelector('.task-feedback')!.textContent, /已保存/);
    f.emit({ type: 'taskOperation', kind: 'memory', tabId: 'wE:t1', operationId: 'wrong-operation', memoryId: 1 });
    assert.ok(f.document.querySelector('.task-memory-editor'), '無關的回應不能清掉草稿');
    f.emit({ type: 'taskOperation', kind: 'memory', tabId: 'wE:t1', operationId: first.operationId, error: 'Claude-mem 暫時無法連線' });
    assert.equal(f.document.querySelector<DOMTextArea>('#task-memory-text')!.value, '整理後的決策，不是原文。');
    assert.match(f.document.querySelector('.task-inline-error')!.textContent, /無法連線/);
    f.click('.task-save-memory');
    const second = f.sent.filter((message) => message.type === 'saveTaskMemory').at(-1);
    f.emit({ type: 'taskOperation', kind: 'memory', tabId: 'wE:t1', operationId: second.operationId });
    assert.match(f.document.querySelector('.task-inline-error')!.textContent, /尚未收到/);
    assert.ok(f.document.querySelector('.task-memory-editor'));
    f.click('.task-save-memory');
    const third = f.sent.filter((message) => message.type === 'saveTaskMemory').at(-1);
    f.emit({ type: 'taskOperation', kind: 'memory', tabId: 'wE:t1', operationId: third.operationId, memoryId: 341 });
    assert.equal(f.document.querySelector('.task-memory-editor'), null);
    assert.match(f.document.querySelector('.task-feedback')!.textContent, /記憶 #341/);
  } finally { await f.window.happyDOM.close(); }
});

test('交接等待真正接手事件，暫存回覆且保留原始派工歷史', async () => {
  const f = collaborationFixture();
  try {
    f.button('交接規劃者').click();
    const preparation = f.sent.find((message) => message.type === 'prepareHandoff');
    assert.ok(preparation);
    f.emit({ type: 'taskOperation', kind: 'checkpoint', tabId: 'wE:t1', operationId: preparation.operationId, checkpoint: '目標：重構 auth\n限制：保留 401\n已完成：分工\n待完成：R-01\n來源：10:01 的工作回報' });
    const select = f.document.querySelector('[aria-label="交接接手者"]') as any;
    assert.doesNotMatch(select.textContent, /Custom shell/);
    assert.doesNotMatch(select.textContent, /Codex-impl.*閒置/);
    select.value = 'pane:wE:p3'; select.dispatchEvent(new f.window.Event('change'));
    f.click('.task-submit-handoff');
    const request = f.sent.find((message) => message.type === 'requestHandoff');
    assert.deepEqual(structuredClone(request.target), { paneId: 'wE:p3' });
    f.emit({ type: 'taskOperation', kind: 'handoff', tabId: 'wE:t1', operationId: request.operationId });
    assert.match(f.document.querySelector('.task-planner')!.textContent, /Claude/);
    assert.equal(f.document.querySelector('.task-confirmed'), null, '送達不是接手確認');
    f.task.status = 'handoff_pending';
    f.task.handoffs.push({ id: 'H-01', generation: 2, from: f.planner, target: f.reviewer, status: 'awaiting_accept', createdAt: '2026-01-01T10:03:00Z', checkpoint: '待處理：R-01，保留原 request' });
    f.emitTasks();
    assert.match(f.document.querySelector('.task-planner')!.textContent, /原規劃者：Claude · 交接暫停/);
    assert.equal(f.input().disabled, true);
    assert.equal(f.document.querySelector<DOMButton>('.save-message-memory')!.disabled, false, '唯讀歷史仍能保存記憶');
    f.click('[data-task-page="collaboration"]');
    assert.match(f.document.querySelector('.task-reply-route')!.textContent, /暫存於本問題/);
    assert.match(f.document.querySelector('.task-request-heading')!.textContent, /Claude.*Codex-impl/);
    f.task.status = 'active'; f.task.planner = f.reviewer; f.task.generation = 2;
    f.task.handoffs[0].status = 'accepted'; f.task.handoffs[0].acceptedAt = '2026-01-01T10:04:00Z';
    f.task.events.push({ id: 'event-accepted', at: '2026-01-01T10:04:00Z', type: 'handoff_accepted', text: 'Reviewer 確認接手規劃', paneId: 'wE:p3' });
    f.emitTasks();
    assert.match(f.document.querySelector('.task-planner')!.textContent, /規劃者：Reviewer/);
    assert.match(f.document.querySelector('.task-confirmed')!.textContent, /已回報接手/);
    assert.match(f.document.querySelector('.task-reply-route')!.textContent, /Reviewer/);
    assert.match(f.document.querySelector('.task-request-heading')!.textContent, /Claude.*Codex-impl/);
    assert.equal(f.document.querySelector('[data-request-id="R-01"]') !== null, true);
    f.click('[data-task-page="chat"]');
    f.click('[data-agent-pane="wE:p1"]');
    assert.equal(f.input().disabled, true, '舊規劃者接手後保留唯讀');
    f.click('[data-task-page="chat"]');
    f.click('[data-agent-pane="wE:p3"]');
    assert.equal(f.input().disabled, false, '新規劃者可以繼續對話');
  } finally { await f.window.happyDOM.close(); }
});

test('原生 done、等待逾時與 needs_input 均不被當成完成', async () => {
  const f = collaborationFixture();
  try {
    f.task.requests[0].status = 'awaiting_report'; f.task.requests[0].runtimeStatus = 'done'; f.emitTasks();
    f.click('[data-task-page="collaboration"]');
    assert.equal(f.document.querySelector('.task-request-status')!.textContent, '等待明確回報');
    assert.match(f.document.querySelector('.task-runtime-status')!.textContent, /done/);
    f.task.requests[0].status = 'wait_expired'; f.emitTasks();
    assert.equal(f.document.querySelector('.task-request-status')!.textContent, '等待逾時 · 結果未知');
    f.task.requests[0].status = 'needs_input';
    f.task.requests[0].report = { status: 'needs_input', text: '是否保留舊 API？', at: '2026-01-01T10:05:00Z', reportId: 'report-1' };
    f.emitTasks();
    assert.equal(f.document.querySelector('.task-request-status')!.textContent, '等待規劃者回應');
    f.edit('.task-answer-text', '保留舊 API').focus();
    f.task.events.push({ id: 'unrelated-update', type: 'state_changed', text: '背景狀態更新', at: '2026-01-01T10:05:01Z' }); f.emitTasks();
    f.button('送出補充').click();
    const answer = f.sent.find((message) => message.type === 'answerTaskRequest');
    assert.equal(answer.requestId, 'R-01'); assert.equal(answer.text, '保留舊 API');
    assert.doesNotMatch(f.document.querySelector('.task-request-status')!.textContent, /完成/);
    f.document.querySelector<DOMButton>('.task-request .task-pane-link')!.click();
    assert.equal(f.document.querySelector('main.task')!.getAttribute('data-page'), 'chat');
    assert.equal(f.document.querySelector('main.task')!.getAttribute('data-pane-id'), f.paneId);
  } finally { await f.window.happyDOM.close(); }
});

test('尚未啟用規劃的問題也能保存記憶，協作入口要明確啟用', async () => {
  const f = collaborationFixture();
  try {
    f.task.enabled = false; f.task.requests = []; f.emitTasks();
    assert.match(f.document.querySelector('.task-planner')!.textContent, /尚未啟用/);
    f.bookmark();
    assert.ok(f.document.querySelector('.task-memory-editor'));
    f.click('[data-task-page="collaboration"]');
    assert.equal(f.document.querySelector('.task-dispatch-form'), null);
    f.button('以 claude 規劃').click();
    const enable = f.sent.find((message) => message.type === 'assignPlanner');
    assert.equal(enable.tabId, 'wE:t1'); assert.equal(enable.paneId, f.paneId);
  } finally { await f.window.happyDOM.close(); }
});

test('派工只提供可自動協作的 preset，失敗時保留工作內容', async () => {
  const f = collaborationFixture();
  try {
    f.click('[data-task-page="collaboration"]');
    const select = f.document.querySelector('[aria-label="派工執行者"]') as any;
    assert.match(select.textContent, /新建 Codex/);
    assert.doesNotMatch(select.textContent, /Custom shell/);
    select.value = 'preset:codex'; select.dispatchEvent(new f.window.Event('change'));
    f.edit('#task-dispatch-text', '重構 auth，不修改公開 API，跑完測試再回報。');
    f.click('.task-submit-dispatch');
    const operation = f.sent.find((message) => message.type === 'delegateTask');
    assert.deepEqual(structuredClone(operation.target), { presetId: 'codex' });
    assert.equal(operation.tabId, 'wE:t1');
    f.emit({ type: 'taskOperation', kind: 'delegate', tabId: 'wE:t1', operationId: operation.operationId, error: 'agent 啟動失敗' });
    assert.equal(f.document.querySelector<DOMTextArea>('#task-dispatch-text')!.value, operation.text);
    assert.match(f.document.querySelector('.task-dispatch-form')!.textContent, /啟動失敗/);
    assert.equal((f.document.querySelector('.task-dispatch-form') as any).open, true);
    f.button('複製協作入口').click();
    assert.equal(f.sent.filter((message) => message.type === 'copyCollaborationPrompt').at(-1).tabId, 'wE:t1');
  } finally { await f.window.happyDOM.close(); }
});

test('停用的 preset 不提供新建協作 agent，但仍可選擇已存在的閒置 agent', async () => {
  const f = collaborationFixture();
  try {
    f.state.presets[0].enabled = false; f.updateState();
    f.click('[data-task-page="collaboration"]');
    const select = f.document.querySelector('[aria-label="派工執行者"]')!;
    assert.doesNotMatch(select.textContent, /新建 Codex/);
    assert.match(select.textContent, /Reviewer/);
    assert.equal(select.querySelector('option[value="preset:codex"]'), null);
    assert.ok(select.querySelector('option[value="pane:wE:p3"]'));
  } finally { await f.window.happyDOM.close(); }
});

test('已關閉問題的歷史仍能讀取協作與記憶，沒有執行操作', async () => {
  const f = collaborationFixture();
  try {
    const archived = { ...structuredClone(f.task), id: 'old-task', tabId: 'wE:t-old', title: '已結束的登入問題', status: 'archived' };
    const otherCheckout = { ...structuredClone(archived), id: 'other-checkout', tabId: 'wE:t-other', checkoutPath: '/tmp/other-worktree', title: '其他 worktree 的問題' };
    f.emitTasks([f.task, archived, otherCheckout]);
    f.emit({ type: 'navigate', view: 'history' });
    assert.match(f.document.querySelector('.task-archive-list')!.textContent, /已結束的登入問題/);
    assert.match(f.document.querySelector('.task-archive-list')!.textContent, /其他 worktree/);
    f.click('[data-archive-tab="wE:t-old"]');
    assert.match(f.document.querySelector('.task-planner')!.textContent, /已封存.*唯讀紀錄/);
    assert.equal(f.document.querySelector('.task-agents'), null);
    assert.equal(f.document.querySelector('.task-dispatch-form'), null);
    assert.equal(f.document.querySelector<DOMButton>('[data-task-page="chat"]')!.disabled, true);
    assert.match(f.document.querySelector('.task-records')!.textContent, /R-01/);
    f.click('[data-task-page="memory"]');
    assert.match(f.document.querySelector('.task-content')!.textContent, /Claude-mem #42/);
    assert.equal(f.document.querySelector('.task-submit-handoff'), null);
  } finally { await f.window.happyDOM.close(); }
});

test('送出期間切換 agent，舊 agent 的成功回應保留目前草稿', async () => {
  const f = collaborationFixture();
  try {
    const oldInput = f.input();
    oldInput.value = '送至第一個 agent';
    oldInput.dispatchEvent(new f.window.Event('input'));
    f.click('.send-button');
    const message = f.sent.find(({ type }) => type === 'send');
    f.emit({ type: 'openedPane', paneId: 'wE:p2' });
    const nextInput = f.input();
    nextInput.value = '第二個 agent 的草稿';
    nextInput.dispatchEvent(new f.window.Event('input'));
    nextInput.focus();
    f.emitTasks();
    f.emit({ type: 'conversationDraft', paneId: f.paneId, draft: { text: '' } });
    f.emit({ type: 'sendResult', paneId: f.paneId, requestId: message.requestId });
    assert.equal(f.input(), nextInput);
    assert.equal(f.document.activeElement, nextInput);
    assert.equal(nextInput.value, '第二個 agent 的草稿');
    f.emit({ type: 'openedPane', paneId: f.paneId });
    assert.equal(f.input().value, '');
  } finally { await f.window.happyDOM.close(); }
});

test('規劃者入口傳送未確認時提供複製恢復，不宣告成功或自動重送', async () => {
  const f = collaborationFixture();
  try {
    f.task.plannerDelivery = { status: 'sending', at: '2026-01-01T10:01:00Z' }; f.emitTasks();
    assert.equal(f.document.querySelector('.task-planner-delivery')!.textContent, '協作入口傳送中');
    assert.equal(f.button('交接規劃者').disabled, true);
    f.task.plannerDelivery = { status: 'uncertain', at: '2026-01-01T10:02:00Z', error: 'Socket timeout' }; f.emitTasks();
    assert.match(f.document.querySelector('.task-planner-delivery')!.textContent, /結果未確認/);
    assert.match(f.document.querySelector('.task-delivery-uncertain')!.textContent, /status/);
    assert.match(f.document.querySelector('.task-delivery-uncertain')!.textContent, /Socket timeout/);
    assert.equal(f.document.querySelector('.task-confirmed'), null);
    assert.equal(f.sent.filter((message) => message.type === 'assignPlanner').length, 0);
    f.button('複製協作入口').click();
    assert.equal(f.sent.filter((message) => message.type === 'copyCollaborationPrompt').length, 1);
    assert.equal(f.sent.filter((message) => message.type === 'assignPlanner').length, 0);
    assert.equal(Array.from(f.document.querySelectorAll('button')).some((button) => /重送|重新傳送/.test(button.textContent)), false);
    f.task.plannerDelivery = { status: 'sent', at: '2026-01-01T10:03:00Z' }; f.emitTasks();
    assert.equal(f.document.querySelector('.task-planner-delivery')!.textContent, '協作入口已送出');
    assert.equal(f.document.querySelector('.task-delivery-uncertain'), null);
  } finally { await f.window.happyDOM.close(); }
});

test('交接失敗且舊規劃凍結時，可重新取得快照並選擇接手者', async () => {
  const f = collaborationFixture();
  try {
    f.task.status = 'handoff_pending';
    f.task.handoffs = [{ id: 'H-failed', generation: 2, from: f.planner, status: 'failed', createdAt: '2026-01-01T10:03:00Z', checkpoint: '', error: '新 agent 尚未就緒' }];
    f.emitTasks();
    assert.equal(f.input().disabled, true);
    assert.match(f.document.querySelector('.task-notice')!.textContent, /交接失敗.*重新選擇接手者/);
    f.button('查看交接').click();
    const preparation = f.sent.filter((message) => message.type === 'prepareHandoff').at(-1);
    assert.ok(preparation, '失敗時仍可以取得可讀快照');
    f.emit({ type: 'taskOperation', kind: 'checkpoint', tabId: 'wE:t1', operationId: preparation.operationId, checkpoint: '重新擷取：原 R-01 仍在執行，原規劃已暫停。' });
    assert.match(f.document.querySelector('.task-checkpoint')!.textContent, /重新擷取/);
    const select = f.document.querySelector('[aria-label="交接接手者"]') as any;
    assert.ok(select, '交接失敗不能把接手者選單鎖住');
    select.value = 'pane:wE:p3'; select.dispatchEvent(new f.window.Event('change'));
    assert.equal(f.document.querySelector<DOMButton>('.task-submit-handoff')!.disabled, false);
    f.click('.task-submit-handoff');
    const retry = f.sent.filter((message) => message.type === 'requestHandoff');
    assert.equal(retry.length, 1); assert.deepEqual(structuredClone(retry[0].target), { paneId: 'wE:p3' });
    assert.equal(f.document.querySelector('.task-submit-handoff'), null, '送出下一次交接後不能重複提交');
    assert.equal(f.input().disabled, true, '重試不恢復舊規劃權');
    assert.match(f.document.querySelector('.task-planner')!.textContent, /原規劃者：Claude/);
    assert.equal(f.document.querySelector('.task-confirmed'), null);
    assert.equal(f.task.requests[0].id, 'R-01');
    f.emit({ type: 'taskOperation', kind: 'handoff', tabId: 'wE:t1', operationId: retry[0].operationId, error: '尚未建立新交接，請重試' });
    assert.ok(f.document.querySelector('[aria-label="交接接手者"]'), '新交接尚未建立就失敗時仍可恢復選擇');
    assert.equal(f.input().disabled, true);
  } finally { await f.window.happyDOM.close(); }
});

test('原生權限等待不提供 answer，派送失敗與 worker 失敗回報有不同標示', async () => {
  const f = collaborationFixture();
  try {
    const request = f.task.requests[0];
    request.status = 'needs_input'; request.runtimeStatus = 'blocked'; request.error = '原生 agent 等待權限或選單';
    delete request.report; f.emitTasks();
    f.click('[data-task-page="chat"]');
    assert.match(f.document.querySelector('[data-agent-pane="wE:p2"]')!.textContent, /等待原生權限或選單/);
    f.click('[data-task-page="collaboration"]');
    assert.equal(f.document.querySelector('.task-answer-text'), null);
    assert.equal(f.document.querySelector('.task-request-status')!.textContent, '等待原生權限或選單');
    f.button('前往 pane 處理').click();
    assert.equal(f.document.querySelector('main.task')!.getAttribute('data-pane-id'), 'wE:p2');
    assert.equal(f.sent.filter((message) => message.type === 'answerTaskRequest').length, 0);

    request.status = 'failed'; request.error = '送出前原 session 已不存在'; f.emitTasks();
    f.click('[data-task-page="chat"]');
    assert.match(f.document.querySelector('[data-agent-pane="wE:p2"]')!.textContent, /派送失敗/);
    assert.doesNotMatch(f.document.querySelector('[data-agent-pane="wE:p2"]')!.textContent, /已回報失敗/);
    f.click('[data-task-page="collaboration"]');
    assert.equal(f.document.querySelector('.task-request-status')!.textContent, '派送失敗');
    request.report = { status: 'failed', text: '測試環境無法啟動，未完成驗證。', at: '2026-01-01T10:05:00Z', reportId: 'failed-report' }; f.emitTasks();
    assert.equal(f.document.querySelector('.task-request-status')!.textContent, '已回報失敗');
    f.click('[data-task-page="chat"]');
    assert.match(f.document.querySelector('[data-agent-pane="wE:p2"]')!.textContent, /已回報失敗/);
  } finally { await f.window.happyDOM.close(); }
});

test('English display language localizes navigation, accessibility and memory controls while preserving user content', async () => {
  const f = collaborationFixture('en-US');
  try {
    assert.deepEqual(Array.from(f.document.querySelectorAll('.task-page-item')).map((item) => item.textContent), ['Chat', 'Collaboration', 'Memory']);
    assert.equal(f.input().getAttribute('aria-label'), 'Message');
    assert.match(f.input().placeholder, /Enter to send/);
    assert.equal(f.document.querySelector('.send-button')!.getAttribute('aria-label'), 'Send');
    assert.match(f.document.querySelector('.task-planner')!.textContent, /Planner: Claude/);
    f.click('[data-task-page="chat"]');
    assert.match(f.document.querySelector('[data-agent-pane="wE:p2"]')!.textContent, /Running/);
    f.click('[data-agent-pane="wE:p1"]');

    const original = '取消 / Save as memory / {0} / /專案/auth.ts';
    f.transcript.messages = [{ role: 'assistant', text: original }]; f.updateTranscript();
    f.bookmark();
    assert.equal(f.document.querySelector('#task-memory-title')!.getAttribute('aria-label'), 'Memory title');
    assert.equal(f.document.querySelector<DOMTextArea>('#task-memory-text')!.value, original);
    f.state.claudeMemEnabled = true; f.updateState();
    f.click('#task-memory-claude-mem');
    f.button('Save to Claude-mem').click();
    const saved = f.sent.filter((message) => message.type === 'saveTaskMemory').at(-1);
    assert.equal(saved.text, original);
    assert.equal(saved.source.text, original);
    f.emit({ type: 'taskOperation', kind: 'memory', tabId: f.task.tabId, operationId: saved.operationId, memoryId: 100 });
    assert.equal(f.document.querySelector('.task-feedback')!.textContent, 'Saved to Claude-mem · memory #100');

    f.task.requests[0].report = { status: 'needs_input', text: '請保留「取消」原文', at: '2026-01-01T10:01:00Z', reportId: 'report-1' };
    f.task.requests[0].status = 'needs_input'; f.emitTasks();
    f.click('[data-task-page="collaboration"]');
    assert.equal(f.document.querySelector('.task-request-status')!.textContent, 'Awaiting planner response');
    assert.equal(f.document.querySelector('.task-request-prompt')!.textContent, '重構 auth 並回報測試結果');
    assert.match(f.document.querySelector('.task-request-report')!.textContent, /Clarification needed請保留「取消」原文/);
    assert.equal(f.document.querySelector('.task-answer-text')!.getAttribute('aria-label'), 'Reply to R-01');
    f.click('[data-task-page="memory"]');
    assert.equal(f.document.querySelector('.task-memory-reference strong')!.textContent, '保留 401 格式');
    assert.equal(f.document.querySelector('.task-memory-text')!.textContent, '不變更對外 API');
    assert.equal(f.document.querySelector('.task-memory-reference time')!.textContent, new Date('2026-01-01T10:01:00Z').toLocaleString('en'));
  } finally { await f.window.happyDOM.close(); }
});

test('webview uses the host language rather than navigator language and falls back to English', async () => {
  for (const language of ['fr-FR', 'zh-CN', '']) {
    const f = fixture(language, 'zh-TW');
    try {
      assert.equal(f.document.querySelector('[data-task-page="chat"]')!.textContent, 'Chat', `fallback for ${language}`);
      assert.equal(f.input().getAttribute('aria-label'), 'Message');
      assert.ok(f.document.querySelector('[aria-label="Terminal (read-only mirror)"]'));
    } finally { await f.window.happyDOM.close(); }
  }
  for (const language of ['zh-Hant', 'zh-HK']) {
    const f = fixture(language, 'en-US');
    try {
      assert.equal(f.document.querySelector('[data-task-page="chat"]')!.textContent, '對話');
      assert.equal(f.input().getAttribute('aria-label'), '訊息');
    } finally { await f.window.happyDOM.close(); }
  }
});

test('persisted system messages render in the current language without translating historical user reports', async () => {
  for (const language of ['en', 'zh-TW']) {
    const f = collaborationFixture(language);
    try {
      const agentName = '自訂 agent {0}';
      f.task.events.push({ id: 'localized-event', type: 'state_changed', at: '2026-01-01T10:02:00Z', text: '舊語言文字', localization: { message: 'Planner: {0}', args: [agentName] } });
      f.task.events.push({ id: 'original-event', type: 'reported', at: '2026-01-01T10:02:00Z', text: 'Cancel / 取消 / {0}' });
      f.task.requests[0].error = '保存於舊語言的錯誤';
      f.task.requests[0].errorLocalization = { message: 'No checkpoint available yet' };
      f.emitTasks(); f.click('[data-task-page="collaboration"]');
      assert.equal(f.document.querySelector('[data-event-id="localized-event"] p')!.textContent, `${language === 'en' ? 'Planner: ' : '規劃者：'}${agentName}`);
      assert.equal(f.document.querySelector('[data-event-id="original-event"] p')!.textContent, 'Cancel / 取消 / {0}');
      assert.equal(f.document.querySelector('.task-request .task-inline-error')!.textContent, language === 'en' ? 'No checkpoint available yet' : '尚未取得快照');
      assert.equal(f.task.events.at(-2).text, '舊語言文字', 'rendering must not rewrite stored history');
      assert.equal(f.task.requests[0].error, '保存於舊語言的錯誤');
    } finally { await f.window.happyDOM.close(); }
  }
});
test('問題內容改為下拉選單：點按鈕展開，點外面關閉；對話回到 agent 清單', async () => {
  const f = collaborationFixture();
  try {
    const menu = () => f.document.querySelector<DOMElement>('.task-page-menu')!;
    assert.equal(menu().hidden, true);
    f.click('.task-page-button');
    assert.equal(menu().hidden, false);
    assert.equal(f.document.querySelector('.task-page-button')!.getAttribute('aria-expanded'), 'true');
    f.document.body.click();
    assert.equal(menu().hidden, true);
    f.click('.task-page-button'); f.click('[data-task-page="memory"]');
    assert.equal(menu().hidden, true);
    assert.equal(f.document.querySelector('main.task')!.getAttribute('data-page'), 'memory');
    f.click('.task-back');
    assert.equal(f.document.querySelector('main.task')!.getAttribute('data-pane-id'), 'wE:p1', '從記憶返回原本的對話');
    f.click('.task-back');
    assert.ok(f.document.querySelector('.task-agent-list'), '從對話返回 agent 清單');
    assert.equal(f.input(), null);
    f.click('[data-agent-pane="wE:p2"]');
    assert.equal(f.document.querySelector('main.task')!.getAttribute('data-pane-id'), 'wE:p2');
  } finally { await f.window.happyDOM.close(); }
});

test('點擊 / 按鈕開啟 Claude 樣式動作選單：包含篩選框、Context、Model 滑桿與 Toggle 開關', async () => {
  const f = fixture('en-US');
  try {
    f.state.presets = [{
      id: 'claude',
      label: 'Claude',
      models: ['claude-sonnet-5-5', 'claude-opus-5-5'],
      efforts: ['low', 'medium', 'high', 'max'],
      defaultModel: 'claude-sonnet-5-5',
      defaultEffort: 'medium',
      canSwitchModel: true,
      canSwitchEffort: true,
    }];
    f.state.tabs[0].agents[0].presetId = 'claude';
    f.transcript.model = 'claude-sonnet-5-5';
    f.transcript.effort = 'medium';
    f.updateState();
    f.updateTranscript();

    const slashButton = f.document.querySelector<DOMButton>('button[aria-label="Commands"]')!;
    slashButton.click();

    const popup = f.document.querySelector<DOMElement>('.completion.action-menu-popup')!;
    assert.ok(popup && !popup.hidden, '開啟 Claude 樣式動作選單');
    const filter = popup.querySelector<DOMElement>('.action-filter-input')!;
    assert.equal(filter.getAttribute('placeholder'), 'Filter actions…');

    const headers = Array.from(popup.querySelectorAll('.action-section-header')).map((el) => el.textContent);
    assert.deepEqual(headers, ['Context', 'Model', 'Customize', 'Settings']);

    const labels = Array.from(popup.querySelectorAll('.action-command-label')).map((el) => el.textContent);
    assert.ok(labels.includes('Attach file…'));
    assert.ok(labels.includes('Mention file from this project…'));
    assert.ok(labels.includes('Clear conversation'));
    assert.ok(labels.includes('Rewind'));
    assert.ok(labels.includes('Export conversation'));
    assert.ok(labels.includes('Switch model…'));
    assert.ok(labels.some((text) => text?.includes('Effort(Medium)')));
    assert.ok(labels.includes('Switch models when a message is flagged'));

    const slider = popup.querySelector<DOMButton>('.effort-slider')!;
    assert.ok(slider, '顯示多段式 Effort 滑桿');
    slider.click();
    assert.ok(
      Array.from(popup.querySelectorAll('.action-command-label')).some((el) => el.textContent?.includes('Effort(High)')),
      '點擊 Effort 滑桿切換至下一段 High',
    );
  } finally { await f.window.happyDOM.close(); }
});

test('已啟用協作時可點擊「取消協作」停用規劃者並解除唯讀鎖定', async () => {
  const f = collaborationFixture();
  try {
    assert.match(f.document.querySelector('.task-planner-label')!.textContent!, /規劃者：Claude/);
    f.click('.task-disable-collaboration');
    const msg = f.sent.filter((item) => item.type === 'disableCollaboration').at(-1);
    assert.ok(msg, '送出 disableCollaboration 訊息');
    f.task.enabled = false;
    f.task.status = 'active';
    delete f.task.plannerDelivery;
    f.emitTasks();
    f.emit({ type: 'taskOperation', tabId: f.task.tabId, operationId: msg.operationId, kind: 'planner' });
    assert.match(f.document.querySelector('.task-planner-label')!.textContent!, /尚未啟用協作規劃/);
  } finally { await f.window.happyDOM.close(); }
});

test('輸入框有還沒送出的訊息時，tab 與 agent 清單顯示編輯圖示', async () => {
  const f = collaborationFixture();
  try {
    const editor = f.input();
    editor.value = '還沒送出'; editor.dispatchEvent(new f.window.Event('input'));
    f.click('[data-task-page="chat"]');
    assert.ok(f.document.querySelector('[data-agent-pane="wE:p1"] .draft-mark'), '有草稿的 agent 顯示圖示');
    assert.equal(f.document.querySelector('[data-agent-pane="wE:p2"] .draft-mark'), null, '沒有草稿的 agent 不顯示');
    f.emit({ type: 'navigate', view: 'history' });
    assert.ok(f.document.querySelector('.list .row .draft-mark'), '有草稿的 tab 顯示圖示');
    f.click('.list .row'); f.click('[data-agent-pane="wE:p1"]');
    f.input().value = ''; f.input().dispatchEvent(new f.window.Event('input'));
    f.click('[data-task-page="chat"]');
    assert.equal(f.document.querySelector('[data-agent-pane="wE:p1"] .draft-mark'), null, '清空後圖示消失');
  } finally { await f.window.happyDOM.close(); }
});

test('記憶以全寬卡片顯示，並可點擊垃圾桶按鈕刪除', async () => {
  const f = collaborationFixture();
  try {
    f.click('.task-page-button');
    f.click('[data-task-page="memory"]');
    const list = f.document.querySelector('.task-memory-list')!;
    assert.ok(list, '記憶清單以卡片容器渲染');
    const card = list.querySelector('.task-memory-reference')!;
    assert.ok(card.querySelector('.task-memory-heading'));
    assert.ok(card.querySelector('.task-memory-meta'));
    const delBtn = card.querySelector<DOMButton>('.task-delete-memory')!;
    assert.ok(delBtn, '記憶卡片右上角有刪除按鈕');
    delBtn.click();
    const sentDel = f.sent.filter((item) => item.type === 'deleteTaskMemory').at(-1);
    assert.ok(sentDel);
    assert.equal(sentDel.memoryId, 42);
    f.task.memoryReferences = [];
    f.emitTasks();
    assert.equal(f.document.querySelectorAll('.task-memory-reference').length, 0);
  } finally { await f.window.happyDOM.close(); }
});

test('未啟用外部整合時可保存本機記憶，失敗保留草稿，成功後以完整 ID 刪除', async () => {
  for (const language of ['zh-TW', 'en']) {
    const f = collaborationFixture(language);
    try {
      f.task.enabled = false; f.emitTasks();
      f.bookmark();
      assert.equal(f.document.querySelector('.task-memory-destination'), null);
      assert.doesNotMatch(f.document.querySelector('.task-memory-editor')!.textContent, /Claude-mem/);
      assert.equal(f.document.querySelector('.task-save-memory')!.textContent, language === 'en' ? 'Save locally' : '保存至本機');
      f.edit('#task-memory-text', '保留 {0} 與 /repo/原文');
      f.click('.task-save-memory');
      const request = f.sent.filter((message) => message.type === 'saveTaskMemory').at(-1);
      assert.equal(request.provider, 'local');
      assert.equal(request.text, '保留 {0} 與 /repo/原文');
      f.emit({ type: 'taskOperation', kind: 'memory', tabId: f.task.tabId, operationId: request.operationId, error: 'Disk is full' });
      assert.equal(f.document.querySelector<DOMTextArea>('#task-memory-text')!.value, request.text);
      f.click('.task-save-memory');
      const retry = f.sent.filter((message) => message.type === 'saveTaskMemory').at(-1);
      const id = 'local:9cbfb4ce-659c-4230-aafb-944b20563b80';
      f.emit({ type: 'taskOperation', kind: 'memory', tabId: f.task.tabId, operationId: retry.operationId, memoryId: id });
      assert.equal(f.document.querySelector('.task-memory-editor'), null);
      assert.equal(f.document.querySelector('.task-feedback')!.textContent, language === 'en' ? 'Saved locally' : '已保存至本機');
      f.task.memoryReferences.push({ id, provider: 'local', title: '本機內容', text: request.text, savedAt: '2026-11-26T00:00:00Z' });
      f.emitTasks(); f.click('[data-task-page="memory"]');
      const local = f.document.querySelector(`[data-memory-id="${id}"]`)!;
      assert.equal(local.querySelector('.task-memory-id')!.textContent, language === 'en' ? 'Local memory' : '本機記憶');
      assert.match(f.document.querySelector('[data-memory-id="42"]')!.textContent, /Claude-mem #42/);
      (local.querySelector('.task-delete-memory') as DOMButton).click();
      const removal = f.sent.filter((message) => message.type === 'deleteTaskMemory').at(-1);
      assert.equal(removal.memoryId, id);
      f.emit({ type: 'taskOperation', kind: 'memory', tabId: f.task.tabId, operationId: removal.operationId, error: 'Disk is full' });
      assert.equal(f.document.querySelector('.task-feedback')!.textContent, 'Disk is full');
      assert.ok(f.document.querySelector(`[data-memory-id="${id}"]`), '刪除失敗保留紀錄');
    } finally { await f.window.happyDOM.close(); }
  }
});

test('啟用外部整合後仍預設本機，只有明確選擇目的地才送出外部保存', async () => {
  const f = collaborationFixture('en');
  try {
    f.state.claudeMemEnabled = true; f.updateState();
    f.bookmark();
    const local = f.document.querySelector<DOMInput>('#task-memory-local')!;
    const external = f.document.querySelector<DOMInput>('#task-memory-claude-mem')!;
    assert.ok(local.checked);
    assert.equal(external.checked, false);
    assert.ok(f.document.querySelector('label[for="task-memory-claude-mem"]'));
    assert.equal(f.document.querySelector('fieldset legend')!.textContent, 'Save destination');
    f.edit('#task-memory-text', 'Explicit external content');
    f.click('#task-memory-claude-mem');
    assert.equal(f.sent.filter((message) => message.type === 'saveTaskMemory').length, 0, '選擇目的地不可自動保存');
    f.updateState();
    assert.equal(f.document.querySelector<DOMInput>('#task-memory-claude-mem')!.checked, true);
    assert.equal(f.document.querySelector<DOMTextArea>('#task-memory-text')!.value, 'Explicit external content');
    f.button('Save to Claude-mem').click();
    const request = f.sent.filter((message) => message.type === 'saveTaskMemory').at(-1);
    assert.equal(request.provider, 'claude-mem');
    f.emit({ type: 'taskOperation', kind: 'memory', tabId: f.task.tabId, operationId: request.operationId, error: 'Worker unavailable' });
    assert.equal(f.document.querySelector<DOMTextArea>('#task-memory-text')!.value, request.text);
    f.state.claudeMemEnabled = false; f.updateState();
    assert.equal(f.document.querySelector('.task-memory-destination'), null);
    assert.equal(f.document.querySelector('.task-save-memory')!.textContent, 'Save locally');
    f.click('.task-save-memory');
    assert.equal(f.sent.filter((message) => message.type === 'saveTaskMemory').at(-1).provider, 'local');
  } finally { await f.window.happyDOM.close(); }
});

test('本機與舊外部記憶在封存歷史中保留內容且不可刪除', async () => {
  const f = collaborationFixture();
  try {
    f.task.status = 'archived';
    f.task.memoryReferences.push({ id: 'local:9cbfb4ce-659c-4230-aafb-944b20563b80', provider: 'local', title: '本機歷史', text: '保留內容', savedAt: '2026-11-26T00:00:00Z' });
    f.emitTasks(); f.click('[data-task-page="memory"]');
    assert.equal(f.document.querySelectorAll('.task-memory-reference').length, 2);
    assert.match(f.document.querySelector('.task-memory-list')!.textContent, /本機歷史/);
    assert.match(f.document.querySelector('.task-memory-list')!.textContent, /Claude-mem #42/);
    assert.equal(f.document.querySelector('.task-delete-memory'), null);
  } finally { await f.window.happyDOM.close(); }
});

test('transcriptPatch 更新書籤來源並在缺號時要求完整快照', async () => {
  const f = collaborationFixture();
  try {
    f.transcript.messages = [{ id: 'a1', role: 'assistant', text: '原本的回覆' }];
    f.updateTranscript();
    const input = f.input();
    f.emit({ type: 'transcriptPatch', paneId: f.paneId, revision: 1,
      updateLast: { id: 'a1', role: 'assistant', text: '完成的回覆' } });
    f.emit({ type: 'transcriptPatch', paneId: f.paneId, revision: 3,
      append: [{ id: 'a2', role: 'assistant', text: '缺號的回覆' }] });
    assert.equal(f.sent.filter(({ type }) => type === 'openPane').length, 2);
    assert.equal(f.input(), input);
    f.bookmark();
    assert.equal(f.document.querySelector<DOMTextArea>('#task-memory-text')!.value, '完成的回覆');
  } finally { await f.window.happyDOM.close(); }
});

test('transcriptPatch 以 null 清除確認選項，鏡像仍保持訂閱', async () => {
  const f = fixture();
  try {
    f.state.tabs[0].agents[0].status = 'idle';
    f.updateState();
    f.transcript.dialog = [{ number: 1, text: 'Yes', highlighted: true }];
    f.transcript.dialogTitle = '權限確認';
    f.transcript.dialogQuestion = '允許執行嗎？';
    f.updateTranscript();
    assert.ok(f.document.querySelector('.dialog-card'), '先顯示確認卡片');

    const serialized = JSON.parse(JSON.stringify({
      type: 'transcriptPatch',
      paneId: f.paneId,
      revision: 1,
      meta: { dialog: null, dialogTitle: null, dialogQuestion: null },
    }));
    f.emit(serialized);
    assert.equal(f.document.querySelector('.dialog-card'), null, 'null 清除後應移除確認卡片');
  } finally { await f.window.happyDOM.close(); }
});

test('拖曳檔案到對話頁：dragover 一律 preventDefault，drop 解析 VS Code 與作業系統格式', async () => {
  const f = fixture();
  try {
    const over = new f.window.Event('dragover', { bubbles: true, cancelable: true }) as any;
    over.dataTransfer = { types: [], dropEffect: '' };
    f.window.dispatchEvent(over);
    assert.equal(over.defaultPrevented, true, 'dragover 必須 preventDefault 才會觸發 drop');
    assert.equal(over.dataTransfer.dropEffect, 'copy');

    const dropWith = (payload: Record<string, string>) => {
      const event = new f.window.Event('drop', { bubbles: true, cancelable: true }) as any;
      event.dataTransfer = { types: Object.keys(payload), files: [], getData: (type: string) => payload[type] ?? '' };
      f.window.dispatchEvent(event);
      return f.sent.filter((message) => message.type === 'dropUris').at(-1);
    };

    // VS Code 檔案總管（Shift 拖曳）
    assert.deepEqual(structuredClone(dropWith({ resourceurls: JSON.stringify(['file:///tmp/a.ts']) })),
      { type: 'dropUris', paneId: f.paneId, uris: ['file:///tmp/a.ts'] });
    // URI 清單
    assert.deepEqual(structuredClone(dropWith({ 'text/uri-list': 'file:///tmp/b.ts\r\nfile:///tmp/c.ts' })).uris,
      ['file:///tmp/b.ts', 'file:///tmp/c.ts']);
    // 編輯器分頁拖曳
    assert.deepEqual(structuredClone(dropWith({ CodeEditors: JSON.stringify([{ resource: 'file:///tmp/d.ts' }]) })).uris,
      ['file:///tmp/d.ts']);
    // 純文字路徑
    assert.deepEqual(structuredClone(dropWith({ 'text/plain': '/tmp/e.ts' })).uris, ['/tmp/e.ts']);
    // 一般文字不當成檔案
    const before = f.sent.filter((message) => message.type === 'dropUris').length;
    dropWith({ 'text/plain': 'hello world' });
    assert.equal(f.sent.filter((message) => message.type === 'dropUris').length, before);
  } finally { await f.window.happyDOM.close(); }
});

test('工具列只顯示短 pane 位址，完整 ID 留在 title', async () => {
  const full = 'core:d7604ec0b36dcb15c692f65be95deaeb:terminal:t1y';
  const f = fixture('zh-TW', 'en-US', undefined, full);
  try {
    const heading = f.document.querySelector('.agent-heading')!;
    assert.equal(heading.getAttribute('title'), full);
    assert.equal(heading.querySelector('.agent-id')!.textContent, 't1y');
  } finally { await f.window.happyDOM.close(); }
});

test('訊息區離開底端時顯示回到最底端按鈕；工作時圖示換成跳舞的點點', async () => {
  const f = fixture();
  try {
    const messages = f.document.querySelector<DOMElement>('.messages')!;
    const button = f.document.querySelector<DOMElement>('.scroll-bottom')!;
    assert.ok(button, '有回到最底端按鈕');
    assert.equal(button.hidden, true, '在底端時隱藏');

    (messages as any).__scrollTop = 200;
    messages.dispatchEvent(new f.window.Event('scroll'));
    assert.equal(button.hidden, false, '往上捲時顯示');

    f.state.tabs[0].agents[0].status = 'working';
    f.emit({ type: 'state', state: structuredClone(f.state) });
    assert.equal(button.classList.contains('working'), true, '工作中顯示跳舞點點');

    f.state.tabs[0].agents[0].status = 'idle';
    f.emit({ type: 'state', state: structuredClone(f.state) });
    assert.equal(button.classList.contains('working'), false, '結束後恢復箭頭');

    (messages as any).__scrollTop = 200;
    messages.dispatchEvent(new f.window.Event('scroll'));
    button.click();
    assert.equal((messages as any).__scrollTop, 1000, '點擊後捲到最底端');
    assert.equal(button.hidden, true, '回到最底端後隱藏');
  } finally { await f.window.happyDOM.close(); }
});

test('開啟指定 agent 的對話時一律顯示對話頁，不受先前儲存的協作頁影響', async () => {
  const f = fixture('zh-TW', 'en-US', undefined, undefined, { 'wE:t1': 'collaboration' });
  try {
    assert.ok(f.document.querySelector('.messages'), '顯示對話訊息區');
    assert.ok(f.input(), '顯示輸入框');
    assert.equal(f.document.querySelector('main.task')!.getAttribute('data-page'), 'chat');
    assert.equal(f.sent.filter((message) => message.type === 'openPane').at(-1).paneId, f.paneId);
    assert.doesNotMatch(f.document.querySelector('.task-content')!.textContent ?? '', /啟用規劃者後/);
  } finally { await f.window.happyDOM.close(); }
});

test('拖放解析 VS Code 檔案總管的 CodeFiles（\0 分隔）與 resourceurls', async () => {
  const f = fixture();
  try {
    const drop = (payload: Record<string, string>) => {
      const event = new f.window.Event('drop', { bubbles: true, cancelable: true }) as any;
      event.dataTransfer = {
        types: Object.keys(payload), files: [],
        getData: (type: string) => payload[type] ?? '',
      };
      f.window.dispatchEvent(event);
      return [...(f.sent.filter((message) => message.type === 'dropUris').at(-1)?.uris ?? [])];
    };
    assert.deepEqual(drop({ CodeFiles: '\0/tmp/a.ts\0/tmp/b.ts' }), ['/tmp/a.ts', '/tmp/b.ts']);
    assert.deepEqual(drop({ resourceurls: JSON.stringify(['file:///tmp/c.ts']) }), ['file:///tmp/c.ts']);
    assert.deepEqual(drop({ 'text/uri-list': 'file:///tmp/d.ts' }), ['file:///tmp/d.ts']);
    assert.deepEqual(drop({ CodeEditors: JSON.stringify([{ resource: 'file:///tmp/e.ts' }]) }), ['file:///tmp/e.ts']);
  } finally { await f.window.happyDOM.close(); }
});

test('一般文字貼上仍照常貼成文字', async () => {
  const f = fixture();
  try {
    const input = f.input();
    const event = new f.window.Event('paste', { bubbles: true, cancelable: true }) as any;
    event.clipboardData = { types: ['text/plain'], files: [], getData: () => 'hello' };
    input.dispatchEvent(event);
    assert.equal(event.defaultPrevented, false);
    assert.equal(f.sent.filter((m) => m.type === 'dropUris').length, 0);
  } finally { await f.window.happyDOM.close(); }
});

test('拖曳被 VS Code 取消時，覆蓋層會在逾時後自動收起', async () => {
  const f = fixture();
  try {
    const enter = new f.window.Event('dragenter', { bubbles: true, cancelable: true }) as any;
    enter.dataTransfer = { types: ['CodeFiles'], dropEffect: '' };
    f.window.dispatchEvent(enter);
    assert.equal(f.document.body.classList.contains('dragging'), true);
    // 沒有 drop / dragleave 時靠 watchdog 收起。
    await new Promise((resolve) => f.window.setTimeout(resolve, 2200));
    assert.equal(f.document.body.classList.contains('dragging'), false);
  } finally { await f.window.happyDOM.close(); }
});

test('輸入框按 ↑ 叫回上一則送出的訊息，↓ 回到原本草稿', async () => {
  const f = fixture();
  try {
    const input = f.input();
    input.value = '第一則'; input.dispatchEvent(new f.window.Event('input'));
    input.dispatchEvent(new f.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await new Promise((resolve) => f.window.setTimeout(resolve, 0));

    input.value = '打了但還沒送'; input.dispatchEvent(new f.window.Event('input'));
    input.dispatchEvent(new f.window.KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
    assert.equal(f.input().value, '第一則', '↑ 叫回上一則訊息');

    f.input().dispatchEvent(new f.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    assert.equal(f.input().value, '打了但還沒送', '↓ 回到未送出的草稿');
  } finally { await f.window.happyDOM.close(); }
});

test('多行編輯時 ↑ 不搶游標，除非游標在開頭', async () => {
  const f = fixture();
  try {
    const input = f.input();
    input.value = '第一則'; input.dispatchEvent(new f.window.Event('input'));
    input.dispatchEvent(new f.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await new Promise((resolve) => f.window.setTimeout(resolve, 0));

    input.value = '第一行\n第二行'; input.dispatchEvent(new f.window.Event('input'));
    input.setSelectionRange(4, 4);
    input.dispatchEvent(new f.window.KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
    assert.equal(f.input().value, '第一行\n第二行', '游標在中間時不叫回歷史');

    input.setSelectionRange(0, 0);
    input.dispatchEvent(new f.window.KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
    assert.equal(f.input().value, '第一則');
  } finally { await f.window.happyDOM.close(); }
});

test('問題貼齊頂端時加上 stuck 以便收合行數', async () => {
  const f = fixture();
  try {
    f.transcript.messages = [
      { id: 'u1', role: 'user', text: '很長的第一個問題' },
      { id: 'a1', role: 'assistant', text: '回覆一' },
      { id: 'u2', role: 'user', text: '第二個問題' },
      { id: 'a2', role: 'assistant', text: '回覆二' },
    ];
    f.updateTranscript();
    const messages = f.document.querySelector<DOMElement>('.messages')!;
    // 模擬版面：訊息區在 y=0，第一個 exchange 已經捲出上方，第二個還沒到。
    (messages as any).getBoundingClientRect = () => ({ top: 0, bottom: 400, left: 0, right: 300, height: 400, width: 300 });
    const groups = Array.from(f.document.querySelectorAll<DOMElement>('.exchange'));
    (groups[0] as any).getBoundingClientRect = () => ({ top: -120, bottom: 60, left: 0, right: 300, height: 180, width: 300 });
    (groups[1] as any).getBoundingClientRect = () => ({ top: 60, bottom: 240, left: 0, right: 300, height: 180, width: 300 });
    (groups[0].firstElementChild as any).getBoundingClientRect = () => ({ top: 0, bottom: 40, left: 0, right: 300, height: 40, width: 300 });
    (groups[1].firstElementChild as any).getBoundingClientRect = () => ({ top: 60, bottom: 100, left: 0, right: 300, height: 40, width: 300 });

    messages.scrollTop = 200;
    messages.dispatchEvent(new f.window.Event('scroll'));
    await new Promise((resolve) => f.window.requestAnimationFrame(() => resolve(null)));
    assert.equal(groups[0].firstElementChild!.classList.contains('stuck'), true, '第一個問題已貼齊頂端');
    assert.equal(groups[1].firstElementChild!.classList.contains('stuck'), false, '第二個問題還沒貼齊');
  } finally { await f.window.happyDOM.close(); }
});

test('固定在頂端時提供「顯示較多」展開長問題', async () => {
  const f = fixture();
  try {
    f.transcript.messages = [
      { id: 'u1', role: 'user', text: '很長的問題' },
      { id: 'a1', role: 'assistant', text: '回覆' },
    ];
    f.updateTranscript();
    const turn = f.document.querySelector<DOMElement>('.exchange > .turn.user')!;
    const more = turn.querySelector<DOMElement>('.bubble-more')!;
    assert.ok(more, '有顯示較多按鈕');
    assert.equal(more.textContent, '顯示較多');

    turn.classList.add('stuck');
    more.click();
    assert.equal(turn.classList.contains('expanded'), true, '點擊後展開');
    assert.equal(more.textContent, '顯示較少');
    more.click();
    assert.equal(turn.classList.contains('expanded'), false, '再點擊收合');
    assert.equal(more.textContent, '顯示較多');
  } finally { await f.window.happyDOM.close(); }
});

test('輸入 $ 會向 host 要求 agent 清單，選取後插入短 pane 位址', async () => {
  const f = fixture();
  try {
    const input = f.input();
    input.focus();
    input.value = '$'; input.setSelectionRange(1, 1); input.dispatchEvent(new f.window.Event('input'));
    await new Promise((resolve) => f.window.setTimeout(resolve, 60));
    const request = f.sent.filter((message) => message.type === 'complete').at(-1);
    assert.equal(request.trigger, '$');
    assert.equal(request.query, '');

    f.emit({ type: 'completions', requestId: request.requestId, items: [
      { label: 't1y', insert: 't1y ', description: 'pi · herdr-vscode', kind: 'agent' },
      { label: 't21', insert: 't21 ', description: 'codex · herdr-vscode', kind: 'agent' },
    ] });
    assert.equal(f.document.querySelectorAll('.completion-item').length, 2);
    assert.match(f.document.querySelector('.completion-item')!.textContent!, /t1y/);

    const first = f.document.querySelector<DOMElement>('.completion-item')!;
    first.dispatchEvent(new f.window.MouseEvent('mousedown', { bubbles: true, cancelable: true }));
    assert.equal(f.input().value, 't1y ', '$ 被取代成短位址');
  } finally { await f.window.happyDOM.close(); }
});

test('分頁內的 agent 清單顯示短位址', async () => {
  const f = fixture('zh-TW', 'en-US', undefined, 'core:abc123:terminal:t1y');
  try {
    f.emit({ type: 'navigate', view: 'history' });
    f.document.querySelector<DOMButton>('.row')!.click();
    const row = f.document.querySelector('.task-agent .task-agent-name')!;
    assert.ok(row, '有 agent 列');
    assert.equal(row.querySelector('.task-agent-id')!.textContent, 't1y');
  } finally { await f.window.happyDOM.close(); }
});

test('agent 結束工作後移除底部的「工作中」提示', async () => {
  const f = fixture();
  try {
    f.state.tabs[0].agents[0].status = 'working';
    f.emit({ type: 'state', state: structuredClone(f.state) });
    f.transcript.messages = [{ id: 'a1', role: 'assistant', text: '開始' }];
    f.updateTranscript();
    assert.ok(f.document.querySelector('.thinking'), '工作中顯示提示');

    // 收尾：狀態轉 idle，最後一則回覆補上完整內容。
    f.state.tabs[0].agents[0].status = 'idle';
    f.emit({ type: 'state', state: structuredClone(f.state) });
    f.transcript.messages = [{ id: 'a1', role: 'assistant', text: '開始\n完成' }];
    f.updateTranscript();
    assert.equal(f.document.querySelector('.thinking'), null, '結束後移除「工作中」');
    assert.match(f.document.querySelector('.messages')!.textContent!, /完成/);
  } finally { await f.window.happyDOM.close(); }
});
