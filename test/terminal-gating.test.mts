import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
const bundle = await build({
  absWorkingDir: root, entryPoints: ['src/controller.ts'], bundle: true, write: false,
  platform: 'node', format: 'esm', logLevel: 'silent',
  plugins: [{
    name: 'gating-host',
    setup(builder) {
      builder.onResolve({ filter: /^vscode$/ }, () => ({ path: 'vscode', namespace: 'gating-host' }));
      builder.onLoad({ filter: /.*/, namespace: 'gating-host' }, () => ({ contents: 'module.exports = {};', loader: 'js' }));
    },
  }],
});
const { Controller } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);

const PANE = 'core:c1:terminal:t1';

function pane(instanceId = 'i1') {
  return {
    pane_id: PANE, tab_id: 't1', agent: 'claude', display_agent: 'claude',
    terminal_id: 't1', core_id: 'c1', instance_id: instanceId,
    agent_session: { kind: 'id', value: 's1', source: 'x' },
  };
}

function identityFor(instanceId = 'i1') {
  return {
    paneId: PANE, tabId: 't1', harness: 'claude', terminalId: 't1',
    coreId: 'c1', instanceId, session: { kind: 'id', value: 's1', source: 'x' },
  };
}

interface MakeOptions {
  delivering?: boolean;
  readOnly?: string;
  identity?: object;
  nativeActive?: boolean;
  mode?: 'readonly' | 'interactive';
  openPane?: string | null;
}

function makeController(opts: MakeOptions = {}) {
  const controller = Object.create(Controller.prototype) as any;
  controller.snapshot = { panes: [pane()], agents: [pane()] };
  controller.openPaneId = opts.openPane === undefined ? PANE : opts.openPane;
  controller.delivering = new Map<string, number>();
  if (opts.delivering) controller.delivering.set(PANE, 1);
  const wrote: string[] = [];
  const credited: number[] = [];
  let closed = false;
  controller.terminalStream = {
    paneId: PANE,
    stream: { write: (data: string) => wrote.push(data), close() { closed = true; }, credit: (n: number) => credited.push(n) },
    seq: 0,
    pendingBytes: new Map(),
    identity: opts.identity ?? identityFor(),
    generation: 1,
    mode: opts.mode ?? 'interactive',
    ackedSeq: 0,
  };
  let nativeOpened = '';
  controller.nativeTerminals = {
    hasActive: () => opts.nativeActive ?? false,
    open: (paneId: string) => { nativeOpened = paneId; },
    dispose() {},
  };
  controller.plannerReadOnly = () => opts.readOnly;
  controller.assertPlannerWritable = () => { if (opts.readOnly) throw new Error(opts.readOnly); };
  controller.terminalSubscribed = PANE;
  controller.queues = new Map();
  controller.nextQueueId = 1;
  controller.pushTranscript = async () => {};
  controller.refreshQueueCheckpoint = () => {};
  return { controller, wrote, credited, getClosed: () => closed, getNativeOpened: () => nativeOpened };
}

// ---- terminalInput 閘 ----

test('terminalInput 在無互斥時透傳給 attach 串流', async () => {
  const { controller, wrote } = makeController();
  await controller.terminalInput(PANE, 'hi');
  assert.deepEqual(wrote, ['hi']);
});

test('terminalInput 在投遞中暫停（避免雙 client）', async () => {
  const { controller, wrote } = makeController({ delivering: true });
  await controller.terminalInput(PANE, 'hi');
  assert.deepEqual(wrote, []);
});

test('terminalInput 在協作唯讀時拒收', async () => {
  const { controller, wrote } = makeController({ readOnly: 'planner read-only' });
  await controller.terminalInput(PANE, 'hi');
  assert.deepEqual(wrote, []);
});

test('terminalInput 在唯讀串流（observe）拒收', async () => {
  const { controller, wrote } = makeController({ mode: 'readonly' });
  await controller.terminalInput(PANE, 'hi');
  assert.deepEqual(wrote, []);
});

test('terminalInput 在目前 pane 非輸入 pane 時拒收', async () => {
  const { controller, wrote } = makeController({ openPane: 'core:c1:terminal:t2' });
  await controller.terminalInput(PANE, 'hi');
  assert.deepEqual(wrote, []);
});

test('terminalInput 在附接後 session 身分已變時拒收', async () => {
  const { controller, wrote } = makeController({ identity: identityFor('i-old') });
  await controller.terminalInput(PANE, 'hi');
  assert.deepEqual(wrote, []);
});

test('terminalInput 在原生終端機占用時暫停', async () => {
  const { controller, wrote } = makeController({ nativeActive: true });
  await controller.terminalInput(PANE, 'hi');
  assert.deepEqual(wrote, []);
});

// ---- F1 反向互斥 ----

test('native 佔用時 send 拒絕（反向互斥）', async () => {
  const { controller } = makeController({ nativeActive: true });
  await assert.rejects(() => controller.send(PANE, 'hi'), /VS Code terminal/);
});

test('native 佔用時 insertQueued 拒絕', async () => {
  const { controller } = makeController({ nativeActive: true });
  await assert.rejects(() => controller.insertQueued(PANE, 1), /VS Code terminal/);
});

test('native 佔用時 chooseOption 拒絕', async () => {
  const { controller } = makeController({ nativeActive: true });
  await assert.rejects(() => controller.chooseOption(PANE, 1), /VS Code terminal/);
});

test('native 佔用時 interrupt 拒絕', async () => {
  const { controller } = makeController({ nativeActive: true });
  await assert.rejects(() => controller.interrupt(PANE), /VS Code terminal/);
});

// ---- F4 連續 credit 清除 ----

test('terminalAck 只累計清除連續 seq（跳號不清）', async () => {
  const { controller, credited } = makeController();
  controller.terminalStream.pendingBytes = new Map([[1, 0], [2, 100], [3, 50]]);
  controller.terminalStream.ackedSeq = 0;
  controller.terminalAck(PANE, 2);
  assert.deepEqual(credited, [100]);
  assert.equal(controller.terminalStream.ackedSeq, 2);
  assert.deepEqual([...controller.terminalStream.pendingBytes.entries()], [[3, 50]]);
  controller.terminalAck(PANE, 3);
  assert.deepEqual(credited, [100, 50]);
});

test('terminalAck 遇到跳號不累計後續 seq', async () => {
  const { controller, credited } = makeController();
  controller.terminalStream.pendingBytes = new Map([[1, 0], [3, 50]]);
  controller.terminalStream.ackedSeq = 0;
  controller.terminalAck(PANE, 3);
  assert.deepEqual(credited, []);
  assert.equal(controller.terminalStream.ackedSeq, 1);
  assert.equal(controller.terminalStream.pendingBytes.has(3), true);
});

// ---- F3 釋放順序（走真實 releaseTerminal / unsubscribeTerminal）----

test('releaseTerminal 清空訂閱並關閉串流', () => {
  const { controller, getClosed } = makeController();
  controller.releaseTerminal();
  assert.equal(controller.terminalSubscribed, null);
  assert.equal(controller.terminalStream, null);
  assert.equal(getClosed(), true);
});

test('unsubscribeTerminal 只釋放對應 pane，其他 pane 保留', () => {
  const { controller, getClosed } = makeController();
  controller.unsubscribeTerminal('other-pane');
  assert.equal(controller.terminalSubscribed, PANE);
  assert.equal(getClosed(), false);
  controller.unsubscribeTerminal(PANE);
  assert.equal(controller.terminalSubscribed, null);
  assert.equal(getClosed(), true);
});

// ---- F2 同 pane 模式競態 ----

test('同 pane 模式競態：晚到的舊附接被丟棄並關閉', async () => {
  const controller = Object.create(Controller.prototype) as any;
  controller.snapshot = { panes: [pane()], agents: [pane()] };
  controller.terminalSubscribed = null;
  controller.terminalGeneration = 0;
  controller.terminalStream = null;
  controller.teardownTerminalStream = () => { controller.terminalStream = null; };
  controller.pushTerminalFrame = () => {};
  controller.post = () => {};
  const resolvers: Record<string, () => void> = {};
  const streams: Record<string, any> = {};
  controller.client = {
    terminalSize: async () => ({ cols: 80, rows: 24 }),
    attach: (_paneId: string, req: any) => new Promise((resolve) => {
      const key = req.observe ? 'ro' : 'rw';
      streams[key] = { closed: false, close() { this.closed = true; }, onData() {}, onResize() {}, onClose() {} };
      resolvers[key] = () => resolve(streams[key]);
    }),
  };
  const rw = controller.subscribeTerminal(PANE, false);
  const ro = controller.subscribeTerminal(PANE, true);
  await new Promise((r) => setImmediate(r)); // 讓 terminalSize await 恢復並呼叫 attach
  resolvers.ro(); // 唯讀先完成
  await ro;
  assert.equal(controller.terminalStream.mode, 'readonly');
  resolvers.rw(); // 打字後到
  await rw;
  assert.equal(streams.rw.closed, true, '晚到的舊打字串流被關閉');
  assert.equal(controller.terminalStream.stream, streams.ro, '唯讀串流仍是目前串流');
});
