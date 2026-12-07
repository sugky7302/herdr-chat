import './style.css';
import { getIntlLocale, setLocale, t } from '../src/l10n.ts';
import type {
  AgentView,
  FromWebview,
  PresetView,
  ProjectState,
  SpaceView,
  TabView,
  ToWebview,
} from '../src/shared';
import { shortPaneId } from '../src/shared';
import { ChatView, type Draft } from './chat';
import { TaskView, type TaskUiState } from './task';
import { SettingsView } from './settings';
import { TerminalMirror } from './terminalMirror';

declare function acquireVsCodeApi(): {
  postMessage(message: FromWebview): void;
  getState(): any;
  setState(state: any): void;
};

// The extension host supplies VS Code's display language before this bundle is evaluated.
setLocale(document.documentElement.lang);
const vscode = acquireVsCodeApi();

type Route =
  | { view: 'history' }
  | { view: 'settings' }
  | { view: 'tab'; tabId: string }
  | { view: 'archivedTask'; tabId: string }
  | { view: 'pane'; paneId: string }
  | { view: 'newAgent'; tabId: string | null; spaceId?: string };

const saved = vscode.getState() ?? {};
const editorPaneId = document.body.dataset.editorPane ? decodeURIComponent(document.body.dataset.editorPane) : undefined;
let route: Route | null = editorPaneId ? { view: 'pane', paneId: editorPaneId } : saved.route ?? null;
let state: ProjectState | null = null;
let focusEditorInput = Boolean(editorPaneId);
let busyText: string | null = null;
let errorText: string | null = null;
let creatingWorktree = false;
let spaceScrollTop = 0;
const collapsedSpaces = new Set<string>(saved.collapsedSpaces ?? []);
const drafts: Record<string, Draft> = saved.drafts ?? {};
/** 每個 pane 送出過的訊息，供輸入框按 ↑ 叫回。 */
const inputHistory: Record<string, string[]> = saved.inputHistory ?? {};
const taskUi: TaskUiState = {
  pages: saved.taskUi?.pages ?? {},
  selectedPanes: saved.taskUi?.selectedPanes ?? {},
  memoryDrafts: saved.taskUi?.memoryDrafts ?? {},
};
let newAgentChoice: { presetId?: string; model?: string; effort?: string; saveAsDefault?: boolean } = {};

const app = document.getElementById('app')!;
let lastStateJson = '';

function send(message: FromWebview): void {
  vscode.postMessage(message);
}

function persist(): void {
  vscode.setState({ route, drafts, taskUi, inputHistory, collapsedSpaces: [...collapsedSpaces] });
}

function go(next: Route): void {
  if (route?.view === 'settings' && next.view !== 'settings') {
    settingsView.leave(() => changeRoute(next));
    return;
  }
  changeRoute(next);
}

function changeRoute(next: Route): void {
  route = next;
  errorText = null;
  persist();
  if (next.view !== 'pane' && next.view !== 'tab') send({ type: 'openPane', paneId: null });
  render();
}

window.addEventListener('message', (event: MessageEvent<ToWebview>) => {
  const message = event.data;
  switch (message.type) {
    case 'state': {
      const json = JSON.stringify(message.state);
      if (json === lastStateJson && route) break;
      lastStateJson = json;
      state = message.state;
      fixRoute();
      render();
      break;
    }
    case 'transcript':
      if (taskView.acceptsTranscript(message.transcript.paneId)) chat.setTranscript(message.transcript, message.revision);
      break;
    case 'transcriptPatch':
      if (taskView.acceptsTranscript(message.paneId)) chat.applyPatch(message);
      break;
    case 'collaborationState':
      taskView.setTasks(message.tasks);
      render();
      break;
    case 'taskOperation':
      taskView.finishOperation(message);
      break;
    case 'conversationDraft':
      chat.receiveDraft(message.paneId, message.draft);
      if (!editorPaneId && route?.view === 'history') render();
      break;
    case 'sendResult':
      chat.finishSend(message.paneId, message.requestId, message.error);
      break;
    case 'terminalFrame':
      terminalMirror.handleFrame(message);
      break;
    case 'webviewVisible':
      terminalMirror.resubscribe();
      break;
    case 'completions':
      chat.onCompletions(message.requestId, message.items);
      break;
    case 'attachments':
      chat.addAttachments(message.paneId, message.paths);
      break;
    case 'navigate':
      if (message.view === 'history') go({ view: 'history' });
      else if (message.view === 'settings') go({ view: 'settings' });
      else {
        const tabId = currentTabId();
        const tab = tabId ? findTab(tabId) : undefined;
        go({ view: 'newAgent', tabId: tab?.tabId ?? null, spaceId: tab?.spaceId });
      }
      break;
    case 'cycleAgent':
      cycleAgent(message.delta);
      break;
    case 'settingsState':
    case 'settingsOperation':
      settingsView.receive(message);
      break;
    case 'openedPane':
      chat.clearTranscript();
      go({ view: 'pane', paneId: message.paneId });
      break;
    case 'busy':
      busyText = message.busy ? (message.text ?? t("Processing…")) : null;
      render();
      break;
    case 'error':
      errorText = message.text;
      busyText = null;
      render();
      break;
  }
});

/** 路由指向的 tab 或 pane 已經不存在時，退回上一層。 */
function fixRoute(): void {
  if (!state || editorPaneId) return;
  if (!route) {
    route = { view: 'history' };
    send({ type: 'openPane', paneId: null });
    return;
  }
  if (route.view === 'tab' && !findTab(route.tabId)) route = { view: 'history' };
  if (route.view === 'pane' && !findAgent(route.paneId) && state.tabs.length) {
    // pane 剛建立時 snapshot 可能還沒更新，所以只在有 tab 資料時才退回。
    const stillLoading = busyText !== null;
    if (!stillLoading) route = { view: 'history' };
  }
  if (route.view === 'newAgent' && route.tabId && !findTab(route.tabId)) route = { ...route, tabId: null };
}

function findTab(tabId: string): TabView | undefined {
  return state?.tabs.find((tab) => tab.tabId === tabId);
}

function findAgent(paneId: string): { tab: TabView; agent: AgentView } | undefined {
  for (const tab of state?.tabs ?? []) {
    const agent = tab.agents.find((item) => item.paneId === paneId);
    if (agent) return { tab, agent };
  }
  return undefined;
}

/**
 * 切換到同一個 tab 中的下一個或上一個 agent，到底會繞回開頭。
 * 不在 pane 頁面時，下一個是第一個 agent，上一個是最後一個 agent。
 */
function cycleAgent(delta: 1 | -1): void {
  if (!state || route?.view === 'settings') return;
  const tabId = currentTabId() ?? (state.tabs.find((tab) => tab.focused) ?? state.tabs[0])?.tabId;
  const agents = (tabId ? findTab(tabId)?.agents : undefined) ?? [];
  if (!agents.length) return;
  const currentPane = route?.view === 'pane' ? route.paneId : null;
  const index = currentPane ? agents.findIndex((agent) => agent.paneId === currentPane) : -1;
  const next = index < 0 ? (delta > 0 ? 0 : agents.length - 1) : (index + delta + agents.length) % agents.length;
  const paneId = agents[next].paneId;
  if (currentPane === paneId) return;
  chat.clearTranscript();
  go({ view: 'pane', paneId });
}

function currentTabId(): string | null {
  if (route?.view === 'tab' || route?.view === 'archivedTask') return route.tabId;
  if (route?.view === 'pane') return findAgent(route.paneId)?.tab.tabId ?? null;
  return null;
}

function presetFor(agent: AgentView | undefined): PresetView | undefined {
  return state?.presets.find((preset) => preset.id === agent?.presetId);
}

// ---------- DOM 小工具 ----------

type Child = Node | string | null | undefined | false;

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Record<string, any> = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value == null || value === false) continue;
    if (key.startsWith('on') && typeof value === 'function') element.addEventListener(key.slice(2), value);
    else if (key === 'class') element.className = value;
    else if (key in element && key !== 'list') (element as any)[key] = value;
    else element.setAttribute(key, String(value));
  }
  for (const child of children) {
    if (child == null || child === false) continue;
    element.append(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return element;
}

function icon(name: string): HTMLElement {
  return h('span', { class: `icon icon-${name}`, 'aria-hidden': 'true' });
}

/** 輸入框裡有還沒送出的文字或附加檔案。 */
function hasDraft(paneId: string): boolean {
  const draft = drafts[paneId];
  return Boolean(draft && (draft.text?.trim() || draft.attachments?.length));
}

function draftMark(): HTMLElement {
  return h('span', { class: 'draft-mark', title: t("Unsent message in the input box"), role: 'img', 'aria-label': t("Unsent message in the input box") }, icon('edit'));
}

function statusDot(status: string): HTMLElement {
  const labels: Record<string, string> = {
    working: t("Running"),
    blocked: t("Awaiting your response"),
    done: t("Native turn ended"),
    idle: t("Idle"),
    error: t("Agent error"),
    unknown: t("Unknown state"),
    shell: t("Terminal"),
  };
  return h('span', { class: `status status-${status}`, title: labels[status] ?? status, role: 'img', 'aria-label': labels[status] ?? status });
}

/**
 * 下拉選單。placeholder 是值為空字串的第一個選項，例如「預設」。
 * extraCurrent 是 agent 回報、但不在選項清單中的目前值。
 */
function select(
  options: string[],
  value: string | undefined,
  label: string,
  onChange: (value: string) => void,
  extra: { current?: string; placeholder?: string } = {},
): HTMLSelectElement {
  const all = extra.current && !options.includes(extra.current) ? [extra.current, ...options] : options;
  return h(
    'select',
    { 'aria-label': label, title: label, onchange: (event: Event) => onChange((event.target as HTMLSelectElement).value) },
    extra.placeholder !== undefined ? h('option', { value: '', selected: !value }, extra.placeholder) : null,
    ...all.map((option) => h('option', { value: option, selected: option === value }, option)),
  );
}

// ---------- 畫面 ----------

function render(): void {
  const active = document.activeElement as HTMLInputElement | HTMLTextAreaElement | null;
  const focusedId = active?.id;
  const selection =
    active && 'selectionStart' in active && active.selectionStart != null ? [active.selectionStart, active.selectionEnd ?? 0] : null;
  const spaceList = app.querySelector<HTMLElement>('main.space-list');
  if (spaceList) spaceScrollTop = spaceList.scrollTop;
  const task = app.querySelector<HTMLElement>('main.task');
  const tabId = currentTabId();
  const tab = tabId ? findTab(tabId) ?? taskView.archivedTab(tabId) : undefined;
  if (route?.view === 'settings' && app.querySelector('main.settings')) {
    // Settings owns its editable draft and DOM; agent polling must not disturb typing.
    app.firstElementChild?.replaceWith(renderHeader());
    app.querySelector(':scope > .busy')?.remove();
    app.querySelector(':scope > .error')?.remove();
  } else if (tab && task?.dataset.tabId === tabId && (route?.view === 'pane' || route?.view === 'tab' || route?.view === 'archivedTask')) {
    app.firstElementChild?.replaceWith(renderHeader());
    taskView.refresh(tab, route.view === 'pane' ? route.paneId : undefined);
    app.querySelector(':scope > .busy')?.remove();
    app.querySelector(':scope > .error')?.remove();
  } else {
    app.replaceChildren(renderHeader(), renderMain());
    const nextSpaceList = app.querySelector<HTMLElement>('main.space-list');
    if (nextSpaceList) nextSpaceList.scrollTop = spaceScrollTop;
  }
  if (!terminalMirror.root.isConnected) terminalMirror.close();
  if (busyText) app.append(h('div', { class: 'busy', role: 'status' }, h('span', { class: 'spinner' }), busyText));
  if (errorText)
    app.append(
      h('div', { class: 'error', role: 'alert' }, errorText, h('button', { class: 'link', onclick: () => { errorText = null; render(); } }, t("Close"))),
    );
  if (focusedId) {
    const element = document.getElementById(focusedId) as HTMLInputElement | null;
    if (element && element !== active) {
      element.focus();
      if (selection) element.setSelectionRange(selection[0], selection[1]);
    }
  }
  if (focusEditorInput) {
    const input = app.querySelector<HTMLTextAreaElement>('.composer textarea');
    if (input) {
      focusEditorInput = false;
      if (!input.disabled) input.focus();
    }
  }
}

function renderHeader(): HTMLElement {
  if (editorPaneId) return h('header', { hidden: true });
  if (!state) return h('header', { class: 'header' }, h('span', { class: 'muted' }, t("Connecting to herdr…")));
  const worktreeSelect = state.worktrees.length
    ? h(
        'select',
        {
          class: 'worktree',
          'aria-label': t("Switch worktree"),
          title: t("Switch branch (worktree)"),
          onchange: (event: Event) => {
            const value = (event.target as HTMLSelectElement).value;
            const change = () => {
              if (value === '__new__') { creatingWorktree = true; render(); }
              else { send({ type: 'switchWorktree', path: value }); route = null; }
            };
            if (route?.view === 'settings') {
              (event.target as HTMLSelectElement).value = state!.worktrees.find((tree) => tree.current)?.path ?? '';
              settingsView.leave(change);
            } else change();
          },
        },
        ...state.worktrees.map((tree) =>
          h('option', { value: tree.path, selected: tree.current }, `${tree.branch}${tree.workspaceId ? '' : t(" (not open)")}`),
        ),
        h('option', { value: '__new__' }, t("＋ New worktree…")),
      )
    : null;
  const header = h(
    'header',
    { class: 'header' },
    h('div', { class: 'repo' },
      route?.view !== 'history' && state.connected
        ? h('button', {
          type: 'button', class: 'link space-home', onclick: () => go({ view: 'history' }),
        }, t("Herdr spaces"))
        : null,
      state.repoName ? icon('repo') : null,
      h('strong', {}, state.repoName ?? 'herdr'),
      worktreeSelect,
    ),
  );
  if (creatingWorktree) {
    const input = h('input', { id: 'branch-input', placeholder: t("New branch name"), 'aria-label': t("New branch name") });
    const submit = () => {
      const branch = input.value.trim();
      if (!branch) return;
      creatingWorktree = false;
      send({ type: 'createWorktree', branch });
      route = null;
    };
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') submit();
      if (event.key === 'Escape') {
        creatingWorktree = false;
        render();
      }
    });
    header.append(
      h(
        'div',
        { class: 'inline-form' },
        input,
        h('button', { onclick: submit }, t("Create")),
        h('button', { class: 'secondary', onclick: () => { creatingWorktree = false; render(); } }, t("Cancel")),
      ),
    );
    queueMicrotask(() => input.focus());
  }
  return header;
}

function renderMain(): HTMLElement {
  // Settings is also the repair/configuration entry point when Herdr is unavailable.
  if (route?.view === 'settings') return settingsView.mount();
  if (!state) return h('main', { class: 'empty' }, h('span', { class: 'spinner' }));
  if (route?.view === 'archivedTask') {
    const tab = taskView.archivedTab(route.tabId);
    return tab ? taskView.mount(tab) : h('main', {}, toolbar(t("Archived history"), { view: 'history' }), h('p', { class: 'muted pad' }, t("Loading this task’s records…")));
  }
  if (!state.connected) {
    if (route?.view === 'history' && taskView.archivedTasks().length) return renderHistory();
    return h(
      'main',
      { class: 'empty' },
      h('p', {}, state.error ?? t("Unable to connect to herdr.")),
      h('button', { onclick: () => send({ type: 'refresh' }) }, t("Reconnect")),
      taskView.archivedTasks().length
        ? h('button', { class: 'secondary', type: 'button', onclick: () => go({ view: 'history' }) }, t("Archived history"))
        : null,
    );
  }
  if (editorPaneId && !findAgent(editorPaneId)) {
    return h('main', { class: 'empty' }, h('p', {}, t("This pane is closed.")));
  }
  switch (route?.view) {
    case 'tab':
      return renderTab(route.tabId);
    case 'pane':
      return renderPane(route.paneId);
    case 'newAgent':
      return renderNewAgent(route.tabId, route.spaceId);
    default:
      return renderHistory();
  }
}

function toolbar(title: string | HTMLElement, back: Route | null, ...actions: Child[]): HTMLElement {
  return h(
    'div',
    { class: 'toolbar' },
    back ? h('button', { class: 'icon-button', title: t("Back"), 'aria-label': t("Back"), onclick: () => go(back) }, icon('back')) : null,
    h('h2', { title: typeof title === 'string' ? title : title.textContent }, title),
    h('div', { class: 'spacer' }),
    ...actions,
  );
}

/** 名稱後方保留 pane 位址，完整 ID 放在 title 方便指定其他 agent。 */
function agentTitle(agent: AgentView): HTMLElement {
  return h(
    'span',
    { class: 'agent-heading', title: agent.paneId },
    h('span', { class: 'agent-name' }, agent.label || agent.name || agent.kind || t("Terminal")),
    h('span', { class: 'agent-id' }, shortPaneId(agent.paneId)),
  );
}

/** 列表的一列：主要按鈕加上滑過時出現的操作按鈕。 */
function rowItem(main: HTMLElement, actions: { icon: string; label: string; run: () => void }[]): HTMLElement {
  return h(
    'li',
    { class: 'row-wrap' },
    main,
    h(
      'div',
      { class: 'row-actions' },
      ...actions.map((action) =>
        h('button', { class: 'icon-button', title: action.label, 'aria-label': action.label, onclick: action.run }, icon(action.icon)),
      ),
    ),
  );
}

function tabTitle(tab: TabView): string {
  const named = tab.agents.find((agent) => agent.title)?.title;
  return /^\d+$/.test(tab.label) && named ? named : tab.label;
}

function renderHistory(): HTMLElement {
  const { connected, tabs, spaces, canCreateDesktopSpace } = state!;
  const archives = taskView.archivedTasks();
  const tabsBySpace = new Map<string, TabView[]>();
  for (const tab of tabs) {
    if (!tab.spaceId) continue;
    const group = tabsBySpace.get(tab.spaceId) ?? [];
    group.push(tab);
    tabsBySpace.set(tab.spaceId, group);
  }
  return h(
    'main',
    { class: 'space-list' },
    toolbar(
      t("Herdr spaces"),
      null,
      canCreateDesktopSpace
        ? h('button', { class: 'secondary small', type: 'button', onclick: () => send({ type: 'createWorkspace' }) }, t("Create desktop space"))
        : null,
      !connected ? h('button', { class: 'secondary small', type: 'button', onclick: () => send({ type: 'refresh' }) }, t("Reconnect")) : null,
    ),
    ...spaces.map((space) => renderSpace(space, tabsBySpace.get(space.id) ?? [])),
    connected && !spaces.length ? h('p', { class: 'muted pad' }, t("No Herdr spaces are available.")) : null,
    archives.length ? h('h3', { class: 'task-section-label pad' }, t("Archived tasks")) : null,
    archives.length ? h('ul', { class: 'list task-archive-list' }, ...archives.map((task) => h('li', {}, h('button', {
      class: 'row', 'data-archive-tab': task.tabId, onclick: () => go({ view: 'archivedTask', tabId: task.tabId }),
    }, h('span', { class: 'row-text' }, h('span', { class: 'row-title' }, task.title), h('span', { class: 'row-sub' }, task.checkoutPath), h('span', { class: 'row-sub' }, t("Delegations: {0} · Memories: {1} · Read-only", task.requests.length, task.memoryReferences.length))))))) : null,
  );
}

function renderSpace(space: SpaceView, tabs: TabView[]): HTMLElement {
  return h(
    'details',
    {
      class: 'space-group',
      'data-space-id': space.id,
      open: !collapsedSpaces.has(space.id),
      ontoggle: (event: Event) => {
        const group = event.currentTarget as HTMLDetailsElement;
        if (!group.isConnected || group.open === !collapsedSpaces.has(space.id)) return;
        if (group.open) collapsedSpaces.delete(space.id);
        else collapsedSpaces.add(space.id);
        persist();
      },
    },
    h('summary', { id: `space-${space.id}`, title: space.cwd },
      h('span', { class: 'space-name' }, space.label),
      h('span', { class: 'space-path' }, space.cwd),
    ),
    tabs.length
      ? h('ul', { class: 'list space-tasks' }, ...tabs.map(renderTaskRow))
      : h('p', { class: 'muted space-empty' }, t("This space has no active tasks yet.")),
    h('div', { class: 'space-actions' },
      h('button', {
        type: 'button', class: 'secondary small', disabled: busyText !== null,
        onclick: () => send({ type: 'newTab', spaceId: space.id }),
      }, t("＋ New task")),
    ),
  );
}

/** 清單上的 agent 摘要：種類加上短 pane 位址（例如 t1y·pi）。 */
function agentSummary(agents: AgentView[]): string {
  const named = agents.filter((agent) => agent.kind);
  if (!named.length) return t("No agents");
  return named.map((agent) => `${shortPaneId(agent.paneId)}·${agent.kind}`).join(' · ');
}

function renderTaskRow(tab: TabView): HTMLElement {
  return rowItem(
    h('button',
      {
        id: `tab-${tab.tabId}`,
        class: `row ${tab.focused ? 'active' : ''}`,
        onclick: () => go({ view: 'tab', tabId: tab.tabId }),
      },
      statusDot(tab.status),
      h('span', { class: 'row-text' },
        h('span', { class: 'row-title' }, tabTitle(tab), tab.agents.some((agent) => hasDraft(agent.paneId)) ? draftMark() : null),
        h('span', { class: 'row-sub' },
          `#${tab.number} · ${agentSummary(tab.agents)}`,
        ),
      ),
    ),
    [
      { icon: 'edit', label: t("Rename"), run: () => send({ type: 'renameTab', tabId: tab.tabId }) },
      { icon: 'trash', label: t("Close conversation"), run: () => send({ type: 'closeTab', tabId: tab.tabId }) },
    ],
  );
}

function renderTab(tabId: string): HTMLElement {
  const tab = findTab(tabId)!;
  return taskView.mount(tab);
}

const SHELL_PRESET: PresetView = {
  id: '__shell__',
  label: "Terminal",
  models: [],
  efforts: [],
  canSwitchModel: false,
  canSwitchEffort: false,
};

function renderNewAgent(tabId: string | null, spaceId?: string): HTMLElement {
  const presets = [...state!.presets.filter((preset) => preset.enabled !== false), { ...SHELL_PRESET, label: t(SHELL_PRESET.label) }];
  const preset = presets.find((item) => item.id === newAgentChoice.presetId) ?? presets[0];
  if (preset && newAgentChoice.presetId !== preset.id) {
    newAgentChoice = { presetId: preset.id, model: preset.defaultModel, effort: preset.defaultEffort };
  }
  const tab = tabId ? findTab(tabId) : undefined;
  const spaces = state!.spaces;
  const selectedId = tab?.spaceId ?? spaceId;
  const projectCheckout = state!.worktrees.find((tree) => tree.current)?.path ?? state!.repoRoot;
  const space = selectedId ? spaces.find((entry) => entry.id === selectedId)
    : spaces.find((entry) => entry.cwd === projectCheckout && entry.focused)
      ?? spaces.find((entry) => entry.cwd === projectCheckout && entry.desktop)
      ?? spaces.find((entry) => entry.cwd === projectCheckout)
      ?? spaces.find((entry) => entry.focused) ?? spaces[0];
  const spaceSelect = h('select', {
    'aria-label': t("Space"),
    disabled: busyText !== null,
    onchange: (event: Event) => {
      const id = (event.target as HTMLSelectElement).value;
      go({ view: 'newAgent', tabId: null, spaceId: id });
    },
  },
    !space ? h('option', { value: '', selected: true, disabled: true }, t("Choose a space")) : null,
    ...spaces.map((entry) => h('option', { value: entry.id, selected: entry.id === space?.id },
      t("{0} · {1}", entry.label, entry.cwd))),
  );
  const targetSelect = h(
    'select',
    {
      'aria-label': t("Destination"),
      onchange: (event: Event) => {
        const value = (event.target as HTMLSelectElement).value;
        route = { view: 'newAgent', tabId: value || null, spaceId: space?.id };
        persist();
        render();
      },
    },
    h('option', { value: '', selected: !tab }, t("New conversation (new tab)")),
    ...state!.tabs.filter((item) => item.spaceId === space?.id).map((item) => h('option', { value: item.tabId, selected: item.tabId === tabId }, t("Join: {0}", tabTitle(item)))),
  );
  return h(
    'main',
    {},
    toolbar(t("Add agent or pane"), tab ? { view: 'tab', tabId: tab.tabId } : { view: 'history' }),
    h(
      'div',
      { class: 'form' },
      h(
        'label',
        {},
        t("Agent type"),
        h(
          'select',
          {
            class: 'preset-select',
            'aria-label': t("Agent type"),
            onchange: (event: Event) => {
              const item = presets.find((candidate) => candidate.id === (event.target as HTMLSelectElement).value);
              if (!item) return;
              newAgentChoice = { presetId: item.id, model: item.defaultModel, effort: item.defaultEffort };
              render();
            },
          },
          ...presets.map((item) => h('option', { value: item.id, selected: item.id === preset?.id }, item.label)),
        ),
      ),
      h('label', {}, t("Space"), spaceSelect),
      h('label', {}, t("Destination"), targetSelect),
      preset?.models.length
        ? h('label', {}, t("Model"), select(preset.models, newAgentChoice.model, t("Model"), (value) => (newAgentChoice.model = value || undefined), { placeholder: t("Default (agent settings)") }))
        : null,
      preset?.efforts.length
        ? h('label', {}, t('Effort'), select(preset.efforts, newAgentChoice.effort, t('Effort'), (value) => (newAgentChoice.effort = value || undefined), { placeholder: t("Default (agent settings)") }))
        : null,
      space?.projectWorktree && preset && (preset.models.length || preset.efforts.length)
        ? h(
            'label',
            { class: 'checkbox' },
            h('input', {
              type: 'checkbox',
              checked: Boolean(newAgentChoice.saveAsDefault),
              onchange: (event: Event) => (newAgentChoice.saveAsDefault = (event.target as HTMLInputElement).checked),
            }),
            t("Save as project default (writes .vscode/settings.json)"),
          )
        : null,
      h(
        'div',
        { class: 'actions' },
        h(
          'button',
          {
            disabled: !preset || !space || busyText !== null,
            onclick: () =>
              preset && space &&
              send({
                type: 'newAgent',
                presetId: preset.id,
                tabId,
                spaceId: space.id,
                model: newAgentChoice.model,
                effort: newAgentChoice.effort,
                saveAsDefault: space.projectWorktree && newAgentChoice.saveAsDefault,
              }),
          },
          t("Start"),
        ),
        h('button', { class: 'link', onclick: () => send({ type: 'openSettings' }) }, t("Edit presets…")),
      ),
    ),
  );
}

// ---------- 對話頁 ----------

const terminalMirror = new TerminalMirror(send);

const chat: ChatView = new ChatView({
  send,
  persist,
  history: inputHistory,
  persistDraft: (paneId) => {
    persist();
    send({ type: 'conversationDraft', paneId, draft: drafts[paneId] });
  },
  h,
  icon,
  agent: (paneId) => findAgent(paneId)?.agent,
  preset: presetFor,
  drafts,
  terminalMirror,
  saveMemory: (paneId, message, messageIndex, selectedText) => taskView.openMemory(paneId, message, messageIndex, selectedText),
  readOnly: (paneId) => taskView.readOnlyReason(paneId),
});

const taskView: TaskView = new TaskView({
  h, icon, send, persist, chat,
  pinned: Boolean(editorPaneId),
  state: () => state,
  title: tabTitle,
  paneToolbar: renderPaneToolbar,
  openAgent: (paneId) => {
    if (editorPaneId && paneId !== editorPaneId) {
      send({ type: 'openConversationEditor', paneId, draft: drafts[paneId] });
      return;
    }
    if (route?.view !== 'pane' || route.paneId !== paneId) chat.clearTranscript();
    go({ view: 'pane', paneId });
  },
  openTab: (tabId) => go({ view: 'tab', tabId }),
  draftMark: (paneId) => (hasDraft(paneId) ? draftMark() : null),
  history: () => go({ view: 'history' }),
  newAgent: (tabId) => go({ view: 'newAgent', tabId, spaceId: findTab(tabId)?.spaceId }),
}, taskUi);

const settingsView = new SettingsView({ h, icon, send, back: () => go({ view: 'history' }) });

function renderPaneToolbar(paneId: string): HTMLElement {
  const found = findAgent(paneId);
  const agent = found?.agent;
  const keysOpen = chat.terminalKeysOpen.has(paneId);
  return toolbar(
      agent ? agentTitle(agent) : paneId,
      null,
      agent ? statusDot(agent.status) : null,
      !editorPaneId ? h(
        'button',
        {
          type: 'button',
          class: 'icon-button conversation-editor-button',
          title: t("Open conversation in editor"),
          'aria-label': t("Open conversation in editor"),
          onclick: () => send({ type: 'openConversationEditor', paneId, draft: drafts[paneId] }),
        },
        icon('external'),
      ) : null,
      h(
        'button',
        {
          class: `icon-button ${terminalMirror.isOpen && terminalMirror.currentPaneId === paneId ? 'toggled' : ''}`,
          title: t("Toggle live terminal"),
          'aria-label': t("Toggle live terminal"),
          'aria-pressed': String(terminalMirror.isOpen && terminalMirror.currentPaneId === paneId),
          onclick: () => {
            terminalMirror.toggle(paneId);
            render();
          },
        },
        icon('monitor'),
      ),
      h(
        'button',
        {
          class: `icon-button ${keysOpen ? 'toggled' : ''}`,
          title: t("Terminal keys"),
          'aria-label': t("Terminal keys"),
          'aria-pressed': String(keysOpen),
          onclick: () => {
            if (keysOpen) chat.terminalKeysOpen.delete(paneId);
            else chat.terminalKeysOpen.add(paneId);
            render();
          },
        },
        icon('command'),
      ),
      h(
        'button',
        {
          class: 'icon-button',
          title: t("Open in VS Code terminal (hc attach)"),
          'aria-label': t("Open in VS Code terminal (hc attach)"),
          onclick: () => send({ type: 'openNativeTerminal', paneId }),
        },
        icon('terminal'),
      ),
      h('button', { class: 'icon-button', title: t("Rename"), 'aria-label': t("Rename"), onclick: () => send({ type: 'renamePane', paneId }) }, icon('edit')),
      h('button', { class: 'icon-button', title: t("Close pane"), 'aria-label': t("Close pane"), onclick: () => send({ type: 'closePane', paneId }) }, icon('trash')),
      h('button', { class: 'icon-button', title: t("Focus this pane in herdr"), 'aria-label': t("Focus this pane in herdr"), onclick: () => send({ type: 'focusPaneInHerdr', paneId }) }, icon('focus')),
  );
}

function renderPane(paneId: string): HTMLElement {
  const found = findAgent(paneId);
  if (found) return taskView.mount(found.tab, paneId);
  return h('main', { class: 'empty' }, h('span', { class: 'spinner' }), t("Loading agent…"));
}

document.addEventListener('click', (event) => {
  if (!(event.target as Element | null)?.closest?.('.task-page-picker')) taskView.closePageMenu();
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') taskView.closePageMenu();
});

render();
send({ type: 'ready' });
