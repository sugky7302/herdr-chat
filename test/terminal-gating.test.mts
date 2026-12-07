import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
const bundle = await build({
  absWorkingDir: root,
  stdin: {
    contents: 'export { Controller } from "./src/controller.ts"; export { TerminalMirrorSession } from "./src/terminalMirrorSession.ts";',
    resolveDir: root, loader: 'ts',
  },
  bundle: true, write: false,
  platform: 'node', format: 'esm', logLevel: 'silent',
  plugins: [{
    name: 'gating-host',
    setup(builder) {
      builder.onResolve({ filter: /^vscode$/ }, () => ({ path: 'vscode', namespace: 'gating-host' }));
      builder.onLoad({ filter: /.*/, namespace: 'gating-host' }, () => ({ contents: 'module.exports = {};', loader: 'js' }));
    },
  }],
});
const { Controller, TerminalMirrorSession } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);

const PANE = 'core:c1:terminal:t1';

function pane(instanceId = 'i1') {
  return {
    pane_id: PANE, tab_id: 't1', agent: 'claude', display_agent: 'claude',
    terminal_id: 't1', core_id: 'c1', instance_id: instanceId,
    agent_session: { kind: 'id', value: 's1', source: 'x' },
  };
}

interface MakeOptions {
  delivering?: boolean;
  readOnly?: string;
  nativeActive?: boolean;
}

function makeController(opts: MakeOptions = {}) {
  const controller = Object.create(Controller.prototype) as any;
  controller.snapshot = { panes: [pane()], agents: [pane()] };
  controller.delivering = new Set(opts.delivering ? [PANE] : []);
  let nativeOpened = '';
  controller.nativeTerminals = {
    hasActive: () => opts.nativeActive ?? false,
    open: (paneId: string) => { nativeOpened = paneId; },
    dispose() {},
  };
  controller.plannerReadOnly = () => opts.readOnly;
  controller.assertPlannerWritable = () => { if (opts.readOnly) throw new Error(opts.readOnly); };
  return { controller, getNativeOpened: () => nativeOpened };
}

test('native 佔用時 send 拒絕（反向互斥）', async () => {
  const { controller } = makeController({ nativeActive: true });
  await assert.rejects(() => controller.send(PANE, 'hi'), /VS Code terminal/);
});

test('native 佔用時選項框的終端機按鍵遭拒絕', async () => {
  const { controller } = makeController({ nativeActive: true });
  await assert.rejects(() => controller.sendKeys(PANE, ['enter']), /VS Code terminal/);
});

test('native 佔用時 chooseOption 拒絕', async () => {
  const { controller } = makeController({ nativeActive: true });
  await assert.rejects(() => controller.chooseOption(PANE, 1), /VS Code terminal/);
});

test('native 佔用時 interrupt 拒絕', async () => {
  const { controller } = makeController({ nativeActive: true });
  await assert.rejects(() => controller.interrupt(PANE), /VS Code terminal/);
});

function fakeStream(initialData = '初始畫面') {
  const credited: number[] = [];
  let closed = false;
  let write!: (data: string) => void;
  return {
    result: { terminal: { cols: 92, rows: 32 } },
    credited,
    credit: (size: number) => credited.push(size),
    close: () => { closed = true; },
    isClosed: () => closed,
    onData: (callback: typeof write) => { write = callback; write(initialData); },
    onResize() {}, onClose() {},
    write: (data: string) => write(data),
  };
}

test('唯讀訂閱在 DATA 之前送出 reset，並只釋放對應的 pane', async () => {
  const frames: any[] = [];
  const stream = fakeStream();
  const mirror = new TerminalMirrorSession({
    terminalSize: async () => ({ cols: 80, rows: 24 }),
    attach: async (paneId: string, request: unknown) => {
      assert.equal(paneId, PANE);
      assert.deepEqual(request, { cols: 80, rows: 24, observe: true, resizeNotifications: true });
      return stream;
    },
  }, (frame: unknown) => frames.push(frame));
  await mirror.subscribe(PANE);
  assert.deepEqual(frames, [
    { type: 'terminalFrame', paneId: PANE, streamId: 1, seq: 1, reset: true, cols: 92, rows: 32 },
    { type: 'terminalFrame', paneId: PANE, streamId: 1, seq: 2, data: '初始畫面' },
  ]);
  mirror.unsubscribe('other-pane');
  assert.equal(stream.isClosed(), false);
  mirror.unsubscribe(PANE);
  assert.equal(stream.isClosed(), true);
});

test('側邊欄和編輯器獨立提供背壓，關閉編輯器保留側邊欄串流', async () => {
  const streams = [fakeStream('sidebar'), fakeStream('editor')];
  let attached = 0;
  const client = {
    terminalSize: async () => ({ cols: 80, rows: 24 }),
    attach: async () => streams[attached++],
  };
  const sidebarFrames: any[] = [], editorFrames: any[] = [];
  const sidebar = new TerminalMirrorSession(client, (frame: unknown) => sidebarFrames.push(frame));
  const editor = new TerminalMirrorSession(client, (frame: unknown) => editorFrames.push(frame));
  await sidebar.subscribe(PANE);
  await editor.subscribe(PANE);
  assert.equal(sidebarFrames.at(-1).data, 'sidebar');
  assert.equal(editorFrames.at(-1).data, 'editor');
  editor.ack(PANE, editorFrames[0].streamId, 2);
  assert.deepEqual(streams[0].credited, []);
  assert.deepEqual(streams[1].credited, [6]);
  editor.release();
  assert.equal(streams[1].isClosed(), true);
  assert.equal(streams[0].isClosed(), false);
  streams[0].write('still live');
  sidebar.ack(PANE, sidebarFrames[0].streamId, 3);
  assert.equal(sidebarFrames.at(-1).data, 'still live');
  assert.deepEqual(streams[0].credited, [17]);
  sidebar.release();
});

test('訂閱過程切換 pane，晚到的附接會關閉', async () => {
  let finishAttach!: (stream: ReturnType<typeof fakeStream>) => void;
  const stream = fakeStream();
  const mirror = new TerminalMirrorSession({
    terminalSize: async () => ({ cols: 80, rows: 24 }),
    attach: () => new Promise((resolve) => { finishAttach = resolve; }),
  }, () => assert.fail('released mirror received a frame'));
  const attaching = mirror.subscribe(PANE);
  await new Promise<void>((resolve) => setImmediate(resolve));
  mirror.unsubscribe(PANE);
  finishAttach(stream);
  await attaching;
  assert.equal(stream.isClosed(), true);
});

test('重訂同一個 pane 後忽略舊串流的 ACK', async () => {
  const first = fakeStream('first'), second = fakeStream('second');
  const streams = [first, second];
  const frames: any[] = [];
  const mirror = new TerminalMirrorSession({
    terminalSize: async () => ({ cols: 80, rows: 24 }),
    attach: async () => streams.shift(),
  }, (frame: unknown) => frames.push(frame));
  await mirror.subscribe(PANE);
  mirror.release();
  await mirror.subscribe(PANE);
  mirror.ack(PANE, frames[0].streamId, 2);
  assert.deepEqual(second.credited, []);
  mirror.ack(PANE, frames[2].streamId, 2);
  assert.deepEqual(second.credited, [6]);
  mirror.release();
});

test('開啟原生終端機時保留唯讀鏡像', async () => {
  const { controller, getNativeOpened } = makeController();
  const stream = fakeStream();
  controller.terminalMirrors = new Set();
  controller.client = { terminalSize: async () => ({ cols: 80, rows: 24 }), attach: async () => stream };
  const mirror = controller.createTerminalMirror(() => {});
  await mirror.session.subscribe(PANE);
  await controller.openNativeTerminal(PANE);
  assert.equal(getNativeOpened(), PANE);
  assert.equal(stream.isClosed(), false);
  mirror.dispose();
});
