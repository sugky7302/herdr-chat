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

/** 建一個與 controller.ts 的 paneIdentity() 相容的 pane。 */
function pane(instanceId = 'i1') {
  return {
    pane_id: 'core:c1:terminal:t1', tab_id: 't1', agent: 'claude', display_agent: 'claude',
    terminal_id: 't1', core_id: 'c1', instance_id: instanceId,
    agent_session: { kind: 'id', value: 's1', source: 'x' },
  };
}

function identityFor(instanceId = 'i1') {
  return {
    paneId: 'core:c1:terminal:t1', tabId: 't1', harness: 'claude', terminalId: 't1',
    coreId: 'c1', instanceId, session: { kind: 'id', value: 's1', source: 'x' },
  };
}

function makeController(opts: { delivering?: boolean; readOnly?: string; identity?: object; nativeActive?: boolean } = {}) {
  const controller = Object.create(Controller.prototype) as any;
  controller.snapshot = { panes: [pane()], agents: [pane()] };
  controller.delivering = new Map<string, number>();
  if (opts.delivering) controller.delivering.set('core:c1:terminal:t1', 1);
  const wrote: string[] = [];
  controller.terminalStream = {
    paneId: 'core:c1:terminal:t1',
    stream: { write: (data: string) => wrote.push(data), close() {}, credit() {} },
    seq: 0,
    pendingBytes: new Map(),
    identity: opts.identity ?? identityFor(),
  };
  let nativeOpened = '';
  controller.nativeTerminals = {
    hasActive: () => opts.nativeActive ?? false,
    open: (paneId: string) => { nativeOpened = paneId; },
    dispose() {},
  };
  controller.plannerReadOnly = () => opts.readOnly;
  controller.assertPlannerWritable = () => { if (opts.readOnly) throw new Error(opts.readOnly); };
  let unsubscribed = '';
  controller.unsubscribeTerminal = (paneId: string) => { unsubscribed = paneId; };
  return { controller, wrote, getNativeOpened: () => nativeOpened, getUnsubscribed: () => unsubscribed };
}

test('terminalInput 在無互斥時透傳給 attach 串流', async () => {
  const { controller, wrote } = makeController();
  await controller.terminalInput('core:c1:terminal:t1', 'hi');
  assert.deepEqual(wrote, ['hi']);
});

test('terminalInput 在投遞中暫停（避免雙 client）', async () => {
  const { controller, wrote } = makeController({ delivering: true });
  await controller.terminalInput('core:c1:terminal:t1', 'hi');
  assert.deepEqual(wrote, []);
});

test('terminalInput 在協作唯讀時拒收', async () => {
  const { controller, wrote } = makeController({ readOnly: 'planner read-only' });
  await controller.terminalInput('core:c1:terminal:t1', 'hi');
  assert.deepEqual(wrote, []);
});

test('terminalInput 在附接後 session 身分已變時拒收', async () => {
  const { controller, wrote } = makeController({ identity: identityFor('i-old') });
  await controller.terminalInput('core:c1:terminal:t1', 'hi');
  assert.deepEqual(wrote, []);
});

test('terminalInput 在原生終端機占用時暫停', async () => {
  const { controller, wrote } = makeController({ nativeActive: true });
  await controller.terminalInput('core:c1:terminal:t1', 'hi');
  assert.deepEqual(wrote, []);
});

test('openNativeTerminal 在協作唯讀時拒絕', async () => {
  const { controller, getNativeOpened } = makeController({ readOnly: 'planner read-only' });
  await assert.rejects(() => controller.openNativeTerminal('core:c1:terminal:t1'), /planner read-only/);
  assert.equal(getNativeOpened(), '');
});

test('openNativeTerminal 在投遞中拒絕', async () => {
  const { controller, getNativeOpened } = makeController({ delivering: true });
  await assert.rejects(() => controller.openNativeTerminal('core:c1:terminal:t1'));
  assert.equal(getNativeOpened(), '');
});

test('openNativeTerminal 允許時先釋放抽屜再開啟原生終端機', async () => {
  const { controller, getNativeOpened, getUnsubscribed } = makeController();
  await controller.openNativeTerminal('core:c1:terminal:t1');
  assert.equal(getUnsubscribed(), 'core:c1:terminal:t1');
  assert.equal(getNativeOpened(), 'core:c1:terminal:t1');
});
