import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
const bundle = await build({
  absWorkingDir: root,
  stdin: {
    contents: 'export { Controller } from "./src/controller.ts"; export { TranscriptSource } from "./src/transcript/source.ts";',
    resolveDir: root,
    loader: 'ts',
  },
  bundle: true,
  write: false,
  platform: 'node',
  format: 'esm',
  logLevel: 'silent',
  plugins: [{
    name: 'vscode-test-host',
    setup(builder) {
      builder.onResolve({ filter: /^vscode$/ }, () => ({ path: 'vscode', namespace: 'test-host' }));
      builder.onLoad({ filter: /.*/, namespace: 'test-host' }, () => ({ contents: 'module.exports = {};', loader: 'js' }));
    },
  }],
});
const { Controller, TranscriptSource } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);

test('Controller 首次開啟送全量 transcript，後續事件驅動送增量 transcriptPatch，無變動不送出', async (context) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'herdr-ctrl-patch-'));
  context.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'session.jsonl');
  await fs.writeFile(file, [
    JSON.stringify({ type: 'user', uuid: 'u-1', message: { role: 'user', content: '你好' } }),
    JSON.stringify({ type: 'assistant', uuid: 'a-1', message: { id: 'm-1', role: 'assistant', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: '第一段' }] } }),
  ].join('\n') + '\n');

  const posted: any[] = [];
  const paneId = 'core:c1:terminal:t1';
  const pane = {
    pane_id: paneId,
    terminal_id: 't1',
    core_id: 'c1',
    instance_id: '1:10:20',
    tab_id: 'tab-1',
    workspace_id: 'ws-1',
    focused: true,
    cwd: dir,
    agent: 'claude',
    agent_status: 'working',
    agent_session: { agent: 'claude', kind: 'path', source: 'hook', value: file },
  };

  const controller = Object.create(Controller.prototype);
  let screenText = '';
  Object.assign(controller, {
    snapshot: { workspaces: [], tabs: [{ tab_id: 'tab-1', workspace_id: 'ws-1' }], panes: [pane], agents: [pane] },
    transcriptSnapshots: new Map(),
    transcriptViews: new Map(),
    terminalMirrors: new Set(),
    memento: { get: (_k: string, fallback: unknown) => fallback },
    readScreen: async () => screenText,
    scheduleRefresh: () => undefined,
    post: (msg: unknown) => posted.push(JSON.parse(JSON.stringify(msg))),
    transcripts: new TranscriptSource({ readScreen: async () => screenText, foregroundPid: async () => undefined }, () => 30),
  });
  const stopSidebar = controller.observeTranscript(paneId, (msg: unknown) => posted.push(JSON.parse(JSON.stringify(msg))));
  context.after(stopSidebar);

  // 1. 首次開啟 pane：送出完整 transcript 快照。
  await controller.transcriptViews.get(paneId).refreshing;
  assert.equal(posted.length, 1);
  assert.equal(posted[0].type, 'transcript');
  assert.equal(posted[0].transcript.messages.length, 2);

  // 2. 無變更時再觸發增量 push：不應送出任何訊息。
  await controller.pushTranscript(paneId);
  assert.equal(posted.length, 1);

  // 3. 檔案追加內容後，先發生旁路 read()（如交接檢查點或模型檢查），不應吞掉 webview 的增量。
  await fs.appendFile(file, [
    JSON.stringify({ type: 'assistant', uuid: 'a-2', message: { id: 'm-1', role: 'assistant', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: '第二段' }] } }),
    JSON.stringify({ type: 'assistant', uuid: 'a-3', message: { id: 'm-2', role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'npm test' } }] } }),
  ].join('\n') + '\n');
  const sideRead = await controller.transcripts.read(pane);
  assert.equal(sideRead.messages.length, 3);

  await controller.pushTranscript(paneId);
  assert.equal(posted.length, 2);
  assert.equal(posted[1].type, 'transcriptPatch');
  assert.equal(posted[1].revision, 1);
  assert.equal(posted[1].updateLast?.id, posted[0].transcript.messages[1].id);
  assert.equal(posted[1].updateLast?.text, '第一段\n\n第二段');
  assert.equal(posted[1].append?.length, 1);
  assert.equal(posted[1].append?.[0].role, 'tool');
  assert.equal(posted[1].meta?.model, 'claude-opus-5-5');

  const editor: any[] = [];
  const stopEditor = controller.observeTranscript(paneId, (msg: unknown) => editor.push(JSON.parse(JSON.stringify(msg))));
  context.after(stopEditor);
  await controller.transcriptViews.get(paneId).refreshing;
  assert.equal(editor.length, 1);
  assert.equal(editor[0].type, 'transcript');
  assert.equal(editor[0].revision, 1);

  // 4. 確認畫面出現後再關閉：經 JSON 序列化仍保留 null 清除標記，避免舊 dialogTitle 殘留。
  screenText = '☐ 權限確認\n\n是否允許執行指令？\n❯ 1. Yes\n  2. No\n';
  await controller.pushTranscript(paneId);
  assert.equal(posted.length, 3);
  assert.equal(posted[2].type, 'transcriptPatch');
  assert.equal(posted[2].revision, 2);
  assert.equal(posted[2].meta?.dialog?.length, 2);
  assert.deepEqual(editor[1], posted[2]);
  stopEditor();

  screenText = '';
  await controller.pushTranscript(paneId);
  assert.equal(posted.length, 4);
  assert.equal(posted[3].type, 'transcriptPatch');
  assert.equal(posted[3].revision, 3);
  assert.equal(posted[3].meta?.dialog, null);
  assert.equal(posted[3].meta?.dialogTitle, null);
  assert.equal(posted[3].meta?.dialogQuestion, null);
  assert.equal(editor.length, 2);

  // 5. herdr-core 事件帶對應 terminal 位址時，應排程增量檢查。
  let deltaScheduled = 0;
  let refreshScheduled = 0;
  controller.scheduleTranscriptDelta = () => { deltaScheduled++; };
  controller.scheduleRefresh = () => { refreshScheduled++; };
  controller.onHerdrEvent({ method: 'event', params: { seq: 10, type: 'status', terminal: 't1' } });
  assert.equal(deltaScheduled, 1);
  assert.equal(refreshScheduled, 1);

  // 6. 事件未帶終端位址時走退路（只排程 refresh，不誤判）。
  controller.onHerdrEvent({ method: 'event', params: { seq: 11, type: 'doc' } });
  assert.equal(deltaScheduled, 1);
  assert.equal(refreshScheduled, 2);
});
