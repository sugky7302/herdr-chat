import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { build } from 'esbuild';

const bundle = await build({
  absWorkingDir: fileURLToPath(new URL('..', import.meta.url)),
  entryPoints: ['src/extension.ts'], bundle: true, write: false, format: 'esm', platform: 'node', logLevel: 'silent',
  plugins: [{
    name: 'test-editor-host',
    setup(builder) {
      builder.onResolve({ filter: /^vscode$|^\.\/controller$/ }, ({ path }) => ({ path, namespace: 'test-editor-host' }));
      builder.onLoad({ filter: /.*/, namespace: 'test-editor-host' }, ({ path }) => ({
        contents: path === 'vscode'
          ? 'export const { env, workspace, window, commands, Uri, ViewColumn } = globalThis.__herdrEditorTest;'
          : 'export const { Controller, describe } = globalThis.__herdrEditorTest;',
        loader: 'js',
      }));
    },
  }],
});

function surface() {
  const posted: any[] = [];
  const changed = new Set<() => void>();
  const disposed = new Set<() => void>();
  let receive: (message: unknown) => void;
  const view = {
    visible: true,
    reveals: 0,
    reveal() { this.reveals++; },
    dispose() { for (const callback of disposed) callback(); },
    onDidDispose: (callback: () => void) => { disposed.add(callback); },
    onDidChangeVisibility: (callback: () => void) => { changed.add(callback); },
    onDidChangeViewState: (callback: () => void) => { changed.add(callback); },
    setVisible(visible: boolean) {
      this.visible = visible;
      for (const callback of changed) callback();
    },
    webview: {
      html: '',
      cspSource: 'vscode-resource:',
      asWebviewUri: (uri: string) => uri,
      onDidReceiveMessage: (handler: typeof receive) => { receive = handler; },
      postMessage: (message: unknown) => { posted.push(structuredClone(message)); },
    },
  };
  return {
    view, posted,
    send: async (message: unknown) => {
      receive(message);
      await new Promise<void>((resolve) => setImmediate(resolve));
    },
  };
}

test('編輯器重複開啟會聚焦同一分頁，並保留其他畫面的訂閱與回覆', async () => {
  const sidebar = surface();
  const panels: ReturnType<typeof surface>[] = [];
  const mirrors: { pane?: string; released: boolean }[] = [];
  const observers = new Set<string>();
  let provider: any;
  let sendFinished!: () => void;
  const state = { tabs: [{ agents: [{ paneId: 'pane-a', name: 'Claude' }, { paneId: 'pane-b', name: 'Codex' }] }] };
  (globalThis as any).__herdrEditorTest = {
    env: { language: 'zh-TW' }, workspace: {}, commands: { registerCommand() {} },
    Uri: { joinPath: (...segments: string[]) => segments.join('/') },
    ViewColumn: { Active: -1 },
    window: {
      registerWebviewViewProvider: (_: string, value: unknown) => { provider = value; },
      registerUriHandler: () => ({ dispose() {} }),
      createWebviewPanel: (type: string, title: string, column: number) => {
        assert.equal(type, 'herdr.conversation');
        assert.equal(title, 'Herdr · Claude');
        assert.equal(column, -1);
        const panel = surface();
        panels.push(panel);
        return panel.view;
      },
      showErrorMessage: (message: string) => assert.fail(message),
    },
    Controller: class {
      post: (message: unknown) => void;
      constructor(_: unknown, post: (message: unknown) => void) { this.post = post; }
      currentState() { return state; }
      async refresh() { this.post({ type: 'state', state }); }
      async dispose() {}
      createTerminalMirror(post: (message: unknown) => void) {
        const info: (typeof mirrors)[number] = { released: false };
        mirrors.push(info);
        return {
          session: {
            async subscribe(paneId: string) {
              info.pane = paneId;
              info.released = false;
              post({ type: 'terminalFrame', paneId });
            },
            release() { info.released = true; },
          },
          dispose() { info.released = true; },
        };
      }
      observeTranscript(paneId: string) {
        observers.add(paneId);
        return () => observers.delete(paneId);
      }
      async complete(paneId: string) { return [{ label: paneId }]; }
      send() { return new Promise<void>((resolve) => { sendFinished = resolve; }); }
    },
    describe: String,
  };
  const { activate, deactivate } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);
  activate({ subscriptions: [], extensionUri: '/extension', globalStorageUri: '/storage' });
  try {
    provider.resolveWebviewView(sidebar.view);
    await sidebar.send({ type: 'ready' });
    await sidebar.send({ type: 'openPane', paneId: 'pane-b' });
    await sidebar.send({ type: 'terminalSubscribe', paneId: 'pane-b', observe: true });
    await sidebar.send({ type: 'openConversationEditor', paneId: 'pane-a', draft: { text: '編輯器草稿' } });
    const editor = panels[0];
    assert.match(editor.view.webview.html, /data-editor-pane="pane-a"/);
    await editor.send({ type: 'ready' });
    await editor.send({ type: 'openPane', paneId: 'pane-a' });
    await editor.send({ type: 'terminalSubscribe', paneId: 'pane-a', observe: true });
    assert.deepEqual([...observers], ['pane-b', 'pane-a']);
    assert.equal(editor.posted.find((message) => message.type === 'conversationDraft')?.draft.text, '編輯器草稿');
    assert.equal(sidebar.posted.filter((message) => message.type === 'terminalFrame').at(-1).paneId, 'pane-b');
    assert.equal(editor.posted.filter((message) => message.type === 'terminalFrame').at(-1).paneId, 'pane-a');

    await sidebar.send({ type: 'openConversationEditor', paneId: 'pane-a' });
    assert.equal(panels.length, 1);
    assert.equal(editor.view.reveals, 1);
    await editor.send({ type: 'complete', paneId: 'pane-a', requestId: 4, trigger: '@', query: 'test' });
    assert.equal(editor.posted.at(-1).type, 'completions');
    assert.equal(sidebar.posted.some((message) => message.type === 'completions'), false);

    editor.view.setVisible(false);
    assert.deepEqual([...observers], ['pane-b']);
    assert.deepEqual(mirrors.map((mirror) => mirror.released), [false, true]);
    editor.view.setVisible(true);
    assert.equal(editor.posted.at(-1).type, 'webviewVisible');
    await editor.send({ type: 'terminalSubscribe', paneId: 'pane-a', observe: true });
    assert.deepEqual([...observers], ['pane-b', 'pane-a']);

    await editor.send({ type: 'send', requestId: 5, paneId: 'pane-a', text: '編輯器草稿', draft: { text: '編輯器草稿' } });
    editor.view.dispose();
    assert.deepEqual([...observers], ['pane-b']);
    assert.deepEqual(mirrors.map((mirror) => mirror.released), [false, true]);
    sendFinished();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(sidebar.posted.at(-1).draft.text, '');
    assert.equal(sidebar.posted.some((message) => message.type === 'sendResult'), false);
  } finally {
    await deactivate();
    delete (globalThis as any).__herdrEditorTest;
  }
});
