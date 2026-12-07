import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

async function fixture(t: TestContext, sessionIds = ['session-nine']) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'herdr-pane-source-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  const day = new Date();
  const directory = path.join(home, '.codex', 'sessions', String(day.getFullYear()), String(day.getMonth() + 1).padStart(2, '0'), String(day.getDate()).padStart(2, '0'));
  await fs.mkdir(directory, { recursive: true });
  const files: Record<string, string> = {};
  for (const id of sessionIds) {
    const file = path.join(directory, `rollout-${id}.jsonl`);
    await fs.writeFile(file, [
      { type: 'session_meta', payload: { id, cwd: '/same-checkout' } },
      { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `native:${id}` }] } },
    ].map((entry) => JSON.stringify(entry)).join('\n'));
    files[id] = file;
  }
  const bundle = await build({
    absWorkingDir: fileURLToPath(new URL('..', import.meta.url)), entryPoints: ['src/transcript/source.ts'],
    bundle: true, write: false, platform: 'node', format: 'esm', logLevel: 'silent',
    plugins: [{ name: 'pane-source-home', setup(builder) {
      builder.onResolve({ filter: /^node:os$/ }, () => ({ path: 'os', namespace: 'fixture' }));
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: `export const homedir = () => ${JSON.stringify(home)};` }));
    } }],
  });
  const { TranscriptSource } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);
  const calls: { paneId: string; lines: number }[] = [];
  const source = new TranscriptSource({
    readScreen: async (paneId: string, lines: number) => {
      calls.push({ paneId, lines });
      return `terminal:${paneId}`;
    },
    foregroundPid: async () => undefined,
  }, () => 30);
  const pane = (id: string, sessionId?: string) => ({
    pane_id: id, tab_id: 'wE:t1', workspace_id: 'wE', focused: false, agent: 'codex',
    cwd: '/same-checkout', foreground_cwd: '/same-checkout',
    ...(sessionId ? { agent_session: { agent: 'codex', kind: 'id', source: 'herdr:codex', value: sessionId } } : {}),
  });
  return { source, calls, files, pane };
}

test('Codex 沒有 session 識別資訊時，顯示自己的終端機，不依工作目錄猜對話', async (t) => {
  const f = await fixture(t);
  const result = await f.source.read(f.pane('wE:p2'));
  assert.equal(result.source, 'terminal');
  assert.equal(result.messages[0].text, 'terminal:wE:p2');
});

test('同目錄的已識別與未識別 pane 不會共用對話，讀取順序不影響結果', async (t) => {
  for (const unknownFirst of [false, true]) {
    const f = await fixture(t);
    const panes = [f.pane('wE:p9', 'session-nine'), f.pane('wE:p2')];
    if (unknownFirst) panes.reverse();
    const results = new Map<string, any>();
    for (const pane of panes) results.set(pane.pane_id, await f.source.read(pane));
    assert.equal(results.get('wE:p9').messages[0].text, 'native:session-nine');
    assert.equal(results.get('wE:p2').messages[0].text, 'terminal:wE:p2');
  }
});

test('並行讀取兩個沒有 session ID 的 pane，各自只讀自己的終端機', async (t) => {
  const f = await fixture(t, ['session-a', 'session-b']);
  const results = await Promise.all(['wE:p2', 'wE:p9'].map((id) => f.source.read(f.pane(id))));
  assert.equal(results[0].messages[0].text, 'terminal:wE:p2');
  assert.equal(results[1].messages[0].text, 'terminal:wE:p9');
});

test('Codex 有明確 session ID 時，只顯示該 session 的原生對話', async (t) => {
  const f = await fixture(t, ['session-a', 'session-b']);
  const results = await Promise.all([f.source.read(f.pane('wE:p2', 'session-a')), f.source.read(f.pane('wE:p9', 'session-b'))]);
  assert.equal(results[0].source, 'codex');
  assert.equal(results[0].messages[0].text, 'native:session-a');
  assert.equal(results[1].messages[0].text, 'native:session-b');
});

test('明確 session ID 找不到紀錄時，不退回同目錄的其他對話', async (t) => {
  const f = await fixture(t);
  const result = await f.source.read(f.pane('wE:p2', 'missing-session'));
  assert.equal(result.source, 'terminal');
  assert.equal(result.messages[0].text, 'terminal:wE:p2');
});

test('pane 失去 session 識別資訊後，不沿用之前快取的原生對話', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.source.read(f.pane('wE:p2', 'session-nine'))).source, 'codex');
  const result = await f.source.read(f.pane('wE:p2'));
  assert.equal(result.source, 'terminal');
  assert.equal(result.messages[0].text, 'terminal:wE:p2');
});

test('明確 session 檔案路徑仍可顯示原生對話', async (t) => {
  const f = await fixture(t);
  const pane: any = f.pane('wE:p9');
  pane.agent_session = { agent: 'codex', kind: 'path', source: 'herdr:codex', value: f.files['session-nine'] };
  const result = await f.source.read(pane);
  assert.equal(result.source, 'codex');
  assert.equal(result.messages[0].text, 'native:session-nine');
});

test('只有明確要求歷史時才讀取終端機捲動紀錄', async (t) => {
  const f = await fixture(t);
  const pane = f.pane('wE:p2');
  await f.source.read(pane);
  await f.source.read(pane, true);
  assert.deepEqual(f.calls, [{ paneId: 'wE:p2', lines: 0 }, { paneId: 'wE:p2', lines: 30 }]);
});

test('檔名後綴相符時仍要核對 Codex session ID', async (t) => {
  const f = await fixture(t, ['wrong-session-a']);
  const result = await f.source.read(f.pane('wE:p2', 'session-a'));
  assert.equal(result.source, 'terminal');
});

test('TranscriptSource.readDelta 僅增量讀取追加區段，並正確緩衝不完整的最後一行', async (t) => {
  const f = await fixture(t, ['session-inc']);
  const pane = f.pane('wE:p9', 'session-inc');
  const file = f.files['session-inc'];

  const initial = await f.source.readStreamSnapshot(pane);
  assert.equal(initial.source, 'codex');
  assert.equal(initial.messages.length, 1);
  assert.equal(f.source.activeFile('wE:p9'), file);

  // 未變更時應回傳 noop。
  const noop = await f.source.readDelta(pane, initial);
  assert.equal(noop.kind, 'noop');

  // 先追加一行完整助理回覆 + 一段未寫完的 JSON。
  const reply1 = JSON.stringify({
    type: 'response_item',
    payload: { type: 'message', role: 'assistant', id: 'msg-1', content: [{ type: 'output_text', text: '第一段回覆' }] },
  });
  const reply2 = JSON.stringify({
    type: 'response_item',
    payload: { type: 'message', role: 'assistant', id: 'msg-2', content: [{ type: 'output_text', text: '第二段回覆' }] },
  });
  const splitAt = Math.floor(reply2.length / 2);
  await fs.appendFile(file, '\n' + reply1 + '\n' + reply2.slice(0, splitAt));

  // 旁路 read()（如交接檢查點／模型切換／匯出）不應吞掉串流增量。
  const sideRead = await f.source.read(pane);
  assert.equal(sideRead.messages.length, 2);

  const delta1 = await f.source.readDelta(pane, initial);
  assert.equal(delta1.kind, 'patch');
  if (delta1.kind === 'patch') {
    assert.equal(delta1.append?.length, 1);
    assert.equal(delta1.append?.[0].text, '第一段回覆');
    assert.equal(delta1.updateLast, undefined);
  }
  const afterDelta1 = {
    ...initial,
    messages: [...initial.messages, ...(delta1.kind === 'patch' ? (delta1.append ?? []) : [])],
  };

  // 補完剩餘半行後，應合併為 updateLast，且保留第一段的穩定 id。
  await fs.appendFile(file, reply2.slice(splitAt) + '\n');
  const delta2 = await f.source.readDelta(pane, afterDelta1);
  assert.equal(delta2.kind, 'patch');
  if (delta2.kind === 'patch') {
    assert.equal(delta2.append, undefined);
    assert.equal(delta2.updateLast?.id, delta1.kind === 'patch' ? delta1.append?.[0].id : undefined);
    assert.equal(delta2.updateLast?.text, '第一段回覆\n\n第二段回覆');
  }

  // 檔案截斷時應回傳 reset。
  await fs.writeFile(file, [
    { type: 'session_meta', payload: { id: 'session-inc', cwd: '/same-checkout' } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '重置後' }] } },
  ].map((entry) => JSON.stringify(entry)).join('\n') + '\n');
  const reset = await f.source.readDelta(pane, afterDelta1);
  assert.equal(reset.kind, 'reset');
  if (reset.kind === 'reset') {
    assert.equal(reset.transcript.messages.length, 1);
    assert.equal(reset.transcript.messages[0].text, '重置後');
  }
});

test('Codex 沒有 SessionStart 紀錄但有建立時間時，用工作目錄與時間比對最近的 rollout', async (t) => {
  const f = await fixture(t, ['session-new']);
  const file = f.files['session-new'];
  const created = (await fs.stat(file)).mtimeMs - 1000;
  const pane = { ...f.pane('wE:p2'), created_ms: created };
  const result = await f.source.read(pane);
  assert.equal(result.source, 'codex');
  assert.equal(result.messages[0].text, 'native:session-new');
});

test('兩個同目錄的新 Codex pane 不會共用同一份 rollout', async (t) => {
  const f = await fixture(t, ['session-a', 'session-b']);
  const created = (await fs.stat(f.files['session-b'])).mtimeMs - 60_000;
  const first = await f.source.read({ ...f.pane('wE:p2'), created_ms: created });
  const second = await f.source.read({ ...f.pane('wE:p9'), created_ms: created });
  assert.equal(first.source, 'codex');
  assert.equal(second.source, 'codex');
  assert.notEqual(first.messages[0].text, second.messages[0].text);
});
