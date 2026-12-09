import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

// Exercise the real Controller methods without starting VS Code, Herdr, or a model.
const bundle = await build({
  absWorkingDir: fileURLToPath(new URL('..', import.meta.url)),
  stdin: { contents: 'export { Controller } from "./src/controller.ts"; export { HerdrError } from "./src/herdr/client.ts"; export { setLocale } from "./src/l10n.ts";', resolveDir: fileURLToPath(new URL('..', import.meta.url)), loader: 'ts' },
  bundle: true, write: false, platform: 'node', format: 'esm', logLevel: 'silent',
  plugins: [{
    name: 'vscode-test-host',
    setup(builder) {
      builder.onResolve({ filter: /^vscode$/ }, () => ({ path: 'vscode', namespace: 'test-host' }));
      builder.onLoad({ filter: /.*/, namespace: 'test-host' }, () => ({ contents: 'module.exports = {};', loader: 'js' }));
    },
  }],
});
const { Controller, HerdrError, setLocale } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);
setLocale('zh-tw');

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function pane(paneId = 'planner-a', tabId = 'tab-a', sessionValue = 'session-a') {
  return {
    pane_id: paneId, tab_id: tabId, workspace_id: 'workspace-a', focused: false,
    terminal_id: 't1', core_id: 'core-a', instance_id: 'instance-a',
    cwd: '/repo/a', agent: 'claude', agent_status: 'idle',
    agent_session: { agent: 'claude', kind: 'id', source: 'native', value: sessionValue },
  };
}

function task() {
  const planner = { paneId: 'planner-a', tabId: 'tab-a', harness: 'claude', terminalId: 't1', coreId: 'core-a', instanceId: 'instance-a', session: { kind: 'id', source: 'native', value: 'session-a' } };
  return {
    id: 'task-a', tabId: 'tab-a', title: 'Auth refactor', repositoryRoot: '/repo', checkoutPath: '/repo/a',
    createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    status: 'active', generation: 1, enabled: true, planner, participants: [planner],
    requests: [], events: [], handoffs: [], userMessages: [], memoryReferences: [],
  };
}

function controller() {
  const result = Object.create(Controller.prototype);
  Object.assign(result, {
    gitRoot: '/repo', collaborationReady: Promise.resolve(), delivering: new Set(),
    transcriptSnapshots: new Map(), transcriptViews: new Map(),
    memento: { get: (_key: string, fallback: unknown) => fallback },
    post: () => undefined, scheduleRefresh: () => undefined, claudeMemEnabled: () => true,
    readScreen: async () => '',
    state: {
      repoRoot: '/repo', workspaceId: 'workspace-a', worktrees: [{ path: '/repo/a', workspaceId: 'workspace-a', current: true }],
      tabs: [{ tabId: 'tab-a', label: 'Auth refactor', agents: [{ paneId: 'planner-a', kind: 'claude', presetId: 'claude', status: 'idle' }] }],
    },
    snapshot: { workspaces: [], tabs: [{ tab_id: 'tab-a', workspace_id: 'workspace-a' }], panes: [pane()], agents: [pane()] },
    worktrees: { worktrees: [{ path: '/repo/a', open_workspace_id: 'workspace-a' }, { path: '/repo/b', open_workspace_id: 'workspace-b' }] },
  });
  return result;
}

test('控制器的原生與自訂 Codex 啟動均停用背景服務', async () => {
  const c = controller() as any;
  const launches: any[] = [];
  c.client = { launch: async (options: unknown) => { launches.push(options); return 'codex-pane'; } };
  await c.launchPreset({ id: 'native', label: 'Codex', kind: 'codex', args: ['--search'] }, '/repo/a', 'tab-a');
  await c.launchPreset({ id: 'custom', label: 'Codex', command: 'codex', args: ['--search'] }, '/repo/a', 'tab-a');
  assert.equal(launches[0].agent, 'codex');
  assert.equal(launches[0].args.filter((arg: string) => arg === '--no-daemon').length, 1);
  assert.equal(launches[0].args.at(-1), '--search');
  assert.equal(launches[1].line, 'codex --no-daemon --search');
  assert.equal(launches[1].cwd, '/repo/a');
  assert.equal(launches[1].tabId, 'tab-a');
});

test('opening a task keeps its original checkout while collaboration initialization and a worktree switch overlap', async () => {
  const c = controller();
  const ready = deferred();
  let selectedCheckout = '/repo/a';
  let created: any;
  c.collaborationReady = ready.promise;
  c.selectedWorktreePath = () => selectedCheckout;
  c.collaboration = {
    getTaskForTab: () => undefined,
    getTasks: () => [],
    ensureTask: async (input: unknown) => { created = input; return task(); },
  };

  const opening = c.openTask('tab-a');
  // The selection is persisted before the old tab list is replaced by refresh().
  selectedCheckout = '/repo/b';
  ready.resolve();
  await opening;

  assert.equal(created.tabId, 'tab-a');
  assert.equal(created.checkoutPath, '/repo/a');
  assert.equal(created.repositoryRoot, '/repo');
});

test('an old tab still displayed during worktree refresh is bound to its own workspace checkout', async () => {
  const c = controller();
  let created: any;
  // switchWorktree persists the next selection before refresh replaces the visible tabs.
  c.selectedWorktreePath = () => '/repo/b';
  c.collaboration = {
    getTaskForTab: () => undefined, getTasks: () => [],
    ensureTask: async (input: unknown) => { created = input; return task(); },
  };

  await c.openTask('tab-a');

  assert.equal(created.tabId, 'tab-a');
  assert.equal(created.checkoutPath, '/repo/a');
});

test('opening and creating in another space bind actions to that space checkout', async () => {
  const c = controller();
  c.state.spaces = [{ id: 'space-b', cwd: '/outside/project', projectWorktree: false }];
  c.state.tabs[0].spaceId = 'space-b';
  c.snapshot.tabs[0].space_id = 'space-b';
  c.snapshot.workspaces.push({ workspace_id: 'workspace-a', cwd: '/outside/project' });
  const launched: unknown[] = [];
  c.client = {
    worktrees: async (cwd: string) => {
      assert.equal(cwd, '/outside/project');
      return { source: { repo_root: '/outside/project' } };
    },
    launch: async (options: unknown) => { launched.push(options); return 'new-pane'; },
  };
  c.refresh = async () => undefined;
  let created: any;
  c.collaboration = {
    getTaskForTab: () => undefined, getTasks: () => [],
    ensureTask: async (input: unknown) => { created = input; return task(); },
  };
  await c.openTask('tab-a');
  assert.equal(created.repositoryRoot, '/outside/project');
  assert.equal(created.checkoutPath, '/outside/project');
  assert.equal(c.paneCheckout('planner-a'), '/outside/project');
  await c.newTab('space-b');
  await c.newAgent('__shell__', 'tab-a', undefined, undefined, 'space-b');
  assert.deepEqual(launched.map(({ cwd, spaceId }: any) => [cwd, spaceId]), [
    ['/outside/project', 'space-b'], ['/outside/project', 'space-b'],
  ]);
  await assert.rejects(c.newTab('closed'), /Space/);
  await assert.rejects(c.saveProjectDefault('claude', 'different', undefined, 'tab-a', 'space-b'), /VS Code/);
});

test('memory save remains bound to the task and checkout that initiated it across a UI switch', async () => {
  const c = controller();
  const origin = task();
  const saving = deferred(), entered = deferred();
  let savedInput: any, linkedTaskId: string | undefined;
  c.openTask = async () => origin;
  c.memoryClient = { save: async (input: unknown) => { savedInput = input; entered.resolve(); await saving.promise; return { id: 17, title: 'Auth rule', text: 'Do not cache credentials' }; } };
  c.collaboration = { addMemoryReference: async (id: string) => { linkedTaskId = id; } };

  const operation = c.saveTaskMemory({ type: 'saveTaskMemory', provider: 'claude-mem', tabId: 'tab-a', operationId: 'save-a', title: 'Auth rule', text: 'Do not cache credentials' });
  await entered.promise;
  c.gitRoot = '/other-repo';
  c.state.tabs = [{ tabId: 'tab-b', agents: [] }];
  saving.resolve();

  assert.equal(await operation, 17);
  assert.equal(savedInput.cwd, '/repo/a');
  assert.equal(savedInput.metadata.herdr.taskId, 'task-a');
  assert.equal(savedInput.metadata.herdr.tabId, 'tab-a');
  assert.equal(linkedTaskId, 'task-a');
});

test('failed Claude-mem writes never create a local success reference', async () => {
  const c = controller();
  let references = 0;
  c.openTask = async () => task();
  c.memoryClient = { save: async () => { throw new Error('Worker unavailable'); } };
  c.collaboration = { addMemoryReference: async () => { references++; } };

  await assert.rejects(c.saveTaskMemory({ type: 'saveTaskMemory', provider: 'claude-mem', tabId: 'tab-a', operationId: 'save-failed', title: 'Title', text: 'Text' }), /Worker unavailable/);
  assert.equal(references, 0);
});

test('a task cannot save a conversation source from another tab', async () => {
  const c = controller();
  let writes = 0;
  c.openTask = async () => task();
  c.livePanes = async () => [pane(), pane('worker-b', 'tab-b', 'session-b')];
  c.memoryClient = { save: async () => { writes++; return { id: 18 }; } };
  c.collaboration = { addMemoryReference: async () => undefined };

  await assert.rejects(c.saveTaskMemory({
    type: 'saveTaskMemory', provider: 'claude-mem', tabId: 'tab-a', operationId: 'wrong-source', title: 'Title', text: 'Text',
    source: { paneId: 'worker-b', role: 'assistant', messageIndex: 0, text: 'From another task' },
  }));
  assert.equal(writes, 0);
});

test('a manually started agent in the same task tab can save a selected message before receiving a delegation', async () => {
  const c = controller();
  const worker = pane('manual-worker', 'tab-a', 'manual-session');
  c.snapshot.panes.push(worker);
  c.snapshot.agents.push(worker);
  c.livePanes = async () => [pane(), worker];
  c.transcripts = { read: async () => ({ paneId: worker.pane_id, source: 'claude', messages: [{ role: 'assistant', text: 'Keep 401 for expired tokens.' }] }) };
  c.observeTranscript(worker.pane_id, () => {});
  await c.transcriptViews.get(worker.pane_id).refreshing;
  c.openTask = async () => task();
  const registrations: unknown[] = [];
  let savedInput: any;
  c.collaboration = {
    registerParticipant: async (...args: unknown[]) => { registrations.push(args); },
    addMemoryReference: async () => undefined,
  };
  c.memoryClient = { save: async (input: unknown) => { savedInput = input; return { id: 19 }; } };

  const id = await c.saveTaskMemory({
    type: 'saveTaskMemory', provider: 'claude-mem', tabId: 'tab-a', operationId: 'manual-source', title: 'Expired token behavior', text: 'Keep 401 for expired tokens.',
    source: { paneId: worker.pane_id, role: 'assistant', messageIndex: 0, text: 'Keep 401 for expired tokens.' },
  });

  assert.equal(id, 19);
  assert.equal(savedInput.cwd, '/repo/a');
  assert.deepEqual(registrations, [['task-a', 'manual-worker']]);
});

test('memory source from a replaced native session is rejected before contacting Claude-mem', async () => {
  const c = controller();
  c.transcripts = { read: async () => ({ paneId: 'planner-a', source: 'claude', messages: [{ role: 'assistant', text: 'Original session message.' }] }) };
  c.observeTranscript('planner-a', () => {});
  await c.transcriptViews.get('planner-a').refreshing;
  c.openTask = async () => task();
  c.livePanes = async () => [pane('planner-a', 'tab-a', 'replacement-session')];
  let writes = 0;
  c.memoryClient = { save: async () => { writes++; return { id: 20 }; } };
  c.collaboration = { registerParticipant: async () => undefined, addMemoryReference: async () => undefined };

  await assert.rejects(c.saveTaskMemory({
    type: 'saveTaskMemory', provider: 'claude-mem', tabId: 'tab-a', operationId: 'old-session', title: 'Title', text: 'Original session message.',
    source: { paneId: 'planner-a', role: 'assistant', messageIndex: 0, text: 'Original session message.' },
  }), /session|來源/i);
  assert.equal(writes, 0);
});

test('sending to a retired planner is blocked before contacting Herdr', async () => {
  const c = controller();
  c.plannerReadOnly = () => '這個規劃者已交接';
  c.deliverNow = async () => assert.fail('retired planner received a prompt');
  await assert.rejects(c.send('planner-a', 'Continue planning'), /已交接/);
});

test('handoff occurring during model settings persistence prevents late delivery to the old planner', async () => {
  const c = controller();
  const remembering = deferred(), entered = deferred();
  let retired = false, sent = 0;
  c.openTask = async () => task();
  c.plannerReadOnly = () => retired ? '這個規劃者已交接' : undefined;
  c.presets = () => [{ id: 'claude', kind: 'claude' }];
  c.rememberPane = async () => { entered.resolve(); await remembering.promise; };
  c.client = { send: async () => { sent++; } };
  c.collaboration = { getTaskForTab: () => task(), recordUserMessage: async () => undefined };

  const sending = c.send('planner-a', 'Make the next plan');
  await entered.promise;
  retired = true;
  remembering.resolve();

  await assert.rejects(sending, /已交接/);
  assert.equal(sent, 0);
});

test('a working agent receives the message directly and collaboration records delivery', async () => {
  const c = controller();
  const live = pane();
  live.agent_status = 'working';
  c.snapshot.panes = [live];
  c.snapshot.agents = [live];
  c.openTask = async () => task();
  c.presets = () => [];
  const sent: unknown[][] = [], recorded: unknown[][] = [];
  c.client = { send: async (...args: unknown[]) => { sent.push(args); } };
  c.collaboration = { getTaskForTab: () => task(), recordUserMessage: async (...args: unknown[]) => { recorded.push(args); } };

  await c.send('planner-a', 'Continue', { attachments: ['/repo/a/input.md'] });

  assert.deepEqual(sent, [[
    'planner-a', 'Continue\n\n@input.md', { expectedInstance: 'instance-a', expectedSession: live.agent_session },
  ]]);
  assert.deepEqual(recorded, [['task-a', 'planner-a', 'Continue\n\n@input.md']]);
});

test('a direct send rejects a replaced session and releases the send lock', async () => {
  const c = controller();
  const opening = deferred();
  c.openTask = () => opening.promise;
  c.client = { send: async () => assert.fail('replacement session received a prompt') };
  const sending = c.send('planner-a', 'Original session only');
  await assert.rejects(c.send('planner-a', 'Concurrent send'), /正在向這個終端機送出訊息/);
  c.snapshot.panes = [pane('planner-a', 'tab-a', 'replacement-session')];
  c.snapshot.agents = c.snapshot.panes;
  opening.resolve();
  await assert.rejects(sending, /工作階段已變更/);
  assert.equal(c.delivering.size, 0);
});

test('an uncertain send is reported without retry or recording delivery', async () => {
  const c = controller();
  c.openTask = async () => task();
  c.presets = () => [];
  c.collaboration = { getTaskForTab: () => task(), recordUserMessage: async () => assert.fail('delivery was unconfirmed') };
  let sends = 0;
  c.client = { send: async () => {
    sends++;
    throw new HerdrError('timeout', 'Core response was lost', true);
  } };
  await assert.rejects(c.send('planner-a', 'Might have reached the agent'), /待確認/);
  assert.equal(sends, 1);
  assert.equal(c.delivering.size, 0);
});

test('handoff checkpoint never attributes the current pane session transcript to an older participant session', async () => {
  const c = controller();
  const currentPane = pane('planner-a', 'tab-a', 'session-b');
  c.snapshot.panes = [currentPane];
  c.snapshot.agents = [currentPane];
  c.livePanes = async () => [currentPane];
  c.transcripts = {
    read: async () => ({ paneId: 'planner-a', source: 'claude', messages: [{ role: 'assistant', text: 'OTHER_SESSION_PRIVATE_TRANSCRIPT' }] }),
  };
  c.observeTranscript('planner-a', () => {});
  await c.transcriptViews.get('planner-a').refreshing;

  const checkpoint = await c.captureCheckpoint(task());
  assert.doesNotMatch(checkpoint, /OTHER_SESSION_PRIVATE_TRANSCRIPT/);
});

test('a disabled preset blocks manual and automatic creation before any pane is changed', async () => {
  const c = controller();
  c.presets = () => [{ id: 'claude', label: 'Claude', kind: 'claude', enabled: false }];
  c.collaboration = { getTaskForTab: () => task() };
  let mutations = 0;
  c.client = { launch: async () => { mutations++; } };
  await assert.rejects(c.newAgent('claude', null), /停用|disabled/);
  await assert.rejects(c.createCollaborationAgent('claude', 'tab-a'), /停用|disabled/);
  assert.equal(mutations, 0);
});


test('memory defaults to local storage even when Claude-mem is available', async () => {
  const c = controller();
  let savedInput: any;
  c.openTask = async () => task();
  c.memoryClient = { save: async () => { throw new Error('Unexpected external write'); } };
  c.collaboration = { saveLocalMemory: async (taskId: string, input: unknown) => {
    savedInput = { taskId, input }; return { id: 'local:9cbfb4ce-659c-4230-aafb-944b20563b80' };
  } };
  const id = await c.saveTaskMemory({ type: 'saveTaskMemory', tabId: 'tab-a', operationId: 'local-a', title: 'Rule', text: 'Local content' });
  assert.match(id, /^local:/);
  assert.equal(savedInput.taskId, 'task-a');
  assert.equal(savedInput.input.text, 'Local content');
});

test('disabled Claude-mem rejects external saves before reading worker settings or creating a task', async () => {
  const c = controller();
  c.claudeMemEnabled = () => false;
  let touched = 0;
  c.openTask = async () => { touched++; return task(); };
  c.memoryClient = { save: async () => { touched++; throw new Error('Unexpected worker request'); } };
  await assert.rejects(c.saveTaskMemory({ type: 'saveTaskMemory', provider: 'claude-mem', tabId: 'tab-a', operationId: 'disabled', title: 'Rule', text: 'Content' }), /Claude-mem/);
  assert.equal(touched, 0);
});

test('disabling Claude-mem during source validation prevents the pending external write', async () => {
  const c = controller();
  let enabled = true;
  c.claudeMemEnabled = () => enabled;
  c.openTask = async () => { enabled = false; return task(); };
  c.memoryClient = { save: async () => { throw new Error('Unexpected worker request'); } };
  await assert.rejects(c.saveTaskMemory({ type: 'saveTaskMemory', provider: 'claude-mem', tabId: 'tab-a', operationId: 'disabled-later', title: 'Rule', text: 'Content' }), /Claude-mem/);
});
