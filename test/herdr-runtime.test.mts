import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const bundle = await build({
  absWorkingDir: fileURLToPath(new URL('..', import.meta.url)), entryPoints: ['src/herdr/runtime.ts'],
  bundle: true, write: false, platform: 'node', format: 'esm', logLevel: 'silent',
});
const { HerdrRuntime } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`) as typeof import('../src/herdr/runtime.ts');

test('桌面關閉時維持原 tab，並拒絕指向其他核心的桌面操作', { skip: process.platform === 'win32' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'herdr-runtime-'));
  const worktree = join(dir, 'project');
  const executable = join(dir, 'hc');
  const appExecutable = join(dir, 'herdr-app');
  const active = { id: 's1', folder: worktree, name: 'Project', active: true };
  const visible = { ...active, tabs: [{
    id: 'b1', name: 'Discussion', active: true, terminals: [{ pane: 'p1', terminal: 't1' }],
  }] };
  const document = { spaces: [{ ...active, tabs: [{
    id: 'b1', name: 'Discussion', root: { id: 'p1', type: 'block', content: { terminal: 't1' } },
  }] }] };
  const terminal = {
    address: 't1', cwd: worktree, argv: ['codex'], labels: { 'herdr.space': 's1', 'herdr.tab': 'b1' },
    created_ms: 100, pid: 111, foreground: { pid: 111, name: 'codex', cwd: worktree },
    status: { state: 'done', app: 'codex' }, state: 'live',
  };
  await writeFile(join(dir, 'data'), JSON.stringify({
    document, terminals: [terminal, { ...terminal, address: 'remote/t1' }], visible: { spaces: [visible] },
  }));
  await writeFile(executable, `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const file = path.join(__dirname, 'data');
function send(id,result) { console.log(JSON.stringify({jsonrpc:'2.0',id,result})); }
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const {id, method, params} = JSON.parse(line);
  const data = JSON.parse(fs.readFileSync(file));
  const save = () => fs.writeFileSync(file, JSON.stringify(data));
  if (method === 'hello') send(id,{generation:1,core:{id:'core-a'},version:'0.1.22',methods:[]});
  if (method === 'terminal.list') send(id,{terminals:data.terminals});
  if (method === 'doc.get') send(id,{version:1,value:data.document});
  if (method === 'terminal.get') send(id,data.terminals.find(t => t.address === params.terminal));
  if (method === 'terminal.run') {
    const agent = params.labels && params.labels['herdr-chat.agent'];
    const terminal = { ...data.terminals[0], ...params, address:'t' + (data.terminals.length + 7) };
    if (agent) { terminal.status = null; terminal.foreground = { ...terminal.foreground, name: 'node' }; }
    data.terminals.push(terminal);
    save();
    send(id,terminal);
  }
  if (method === 'terminal.send') send(id,{turn:1,status:'done'});
  if (method === 'terminal.kill') {
    fs.appendFileSync(path.join(__dirname, 'kills'), params.terminal + '\\n');
    const killed = data.terminals.find(t => t.address === params.terminal);
    if (killed) killed.state = 'finished';
    save();
    send(id,{});
  }
});
`, { mode: 0o700 });
  await writeFile(appExecutable, `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const marker = path.join(__dirname, 'app');
if (process.argv[2] === 'ls') {
  const mode = fs.readFileSync(marker, 'utf8');
  if (mode === 'closed') process.exit(1);
  const { visible } = JSON.parse(fs.readFileSync(path.join(__dirname, 'data')));
  if (mode === 'mismatch') visible.spaces[0].tabs[0].terminals[0].pane = 'wrong-pane';
  console.log(JSON.stringify(visible));
} else {
  fs.appendFileSync(path.join(__dirname, 'calls'), process.argv.slice(3).join(' ') + '\\n');
  console.log('{}');
}
`, { mode: 0o700 });
  const appMarker = join(dir, 'app');
  const runtime = new HerdrRuntime({ executable, appExecutable });
  try {
    await writeFile(appMarker, 'open');
    const connected = await runtime.snapshot([worktree]);
    assert.equal(runtime.diagnostics.desktopVerified, true);
    assert.equal(connected.panes.length, 1);
    const [pane] = connected.panes;
    await runtime.focusPane(pane.pane_id);
    assert.match(await readFile(join(dir, 'calls'), 'utf8'), /^pane.focus {"pane":"p1"}/);

    // 擴充功能建立的 tab 被桌面接手後只有編號名稱：同步一次 VS Code 的名稱，之後不再覆蓋。
    const data = JSON.parse(await readFile(join(dir, 'data'), 'utf8'));
    const adopted = { ...terminal, address: 't5', labels: { 'herdr.space': 's1', 'herdr.tab': 'herdr-chat-abc', 'herdr-chat.tab-name': 'Pi' } };
    data.terminals.push(adopted);
    data.visible.spaces[0].tabs.push({ id: 'b2', name: '2', active: false, terminals: [{ pane: 'p5', terminal: 't5' }] });
    data.document.spaces[0].tabs.push({ id: 'b2', name: '2', root: { id: 'p5', type: 'block', content: { terminal: 't5' } } });
    await writeFile(join(dir, 'data'), JSON.stringify(data));
    const named = await runtime.snapshot([worktree]);
    assert.equal(named.tabs.find((tab) => tab.tab_id.endsWith(':tab:b2'))?.label, 'Pi');
    assert.equal(named.tabs.find((tab) => tab.tab_id.endsWith(':tab:b1'))?.label, 'Discussion');
    await runtime.snapshot([worktree]);
    const renames = (await readFile(join(dir, 'calls'), 'utf8')).split('\n').filter((line) => line.startsWith('tab.rename'));
    assert.deepEqual(renames, ['tab.rename {"id":"b2","name":"Pi"}']);

    // 空間還有其他終端機時用 pane.close；最後一個終端機改由 Core 結束，避免 herdr-app 要求確認關閉空間。
    assert.equal(runtime.isLastInSpace(pane.pane_id), false);
    const adoptedPane = named.panes.find((candidate) => candidate.terminal_id === 't5')!;
    await runtime.closePane(adoptedPane.pane_id);
    assert.match(await readFile(join(dir, 'calls'), 'utf8'), /pane\.close {"pane":"p5"}/);
    data.terminals.pop(); data.visible.spaces[0].tabs.pop(); data.document.spaces[0].tabs.pop();
    await writeFile(join(dir, 'data'), JSON.stringify(data));
    await runtime.snapshot([worktree]);
    assert.equal(runtime.isLastInSpace(pane.pane_id), true);

    await writeFile(appMarker, 'mismatch');
    await assert.rejects(runtime.focusPane(pane.pane_id), { code: 'desktop_unavailable' });
    assert.equal(runtime.diagnostics.desktopVerified, false);

    await writeFile(appMarker, 'closed');
    const headless = await runtime.snapshot([worktree]);
    assert.equal(runtime.diagnostics.desktopConnected, false);
    assert.equal(headless.panes[0].tab_id, pane.tab_id);
    assert.equal(headless.tabs[0].label, 'Discussion');
    const created = await runtime.launch({ cwd: worktree, tabId: pane.tab_id, args: ['codex'] });
    assert.equal((await runtime.snapshot()).panes.find((candidate) => candidate.pane_id === created)?.tab_id, pane.tab_id);
    await assert.rejects(runtime.send(pane.pane_id, 'test', { expectedInstance: 'replaced:123' }), { code: 'session_changed' });

    // Pi 以 --session-id 啟動時，session ID 存在終端機標籤，對話紀錄靠它對應。
    const pi = await runtime.launch({ cwd: worktree, tabId: pane.tab_id, agent: 'pi', session: 'pi-session-1', args: ['pi', '--session-id', 'pi-session-1'] });
    const piPane = (await runtime.snapshot()).panes.find((candidate) => candidate.pane_id === pi);
    assert.equal(piPane?.agent, 'pi');
    assert.deepEqual(piPane?.agent_session, { agent: 'pi', kind: 'id', source: 'label', value: 'pi-session-1' });
    // 送出前的核對也要認得同一個 Pi session，否則會誤判為「終端機已變更」。
    await runtime.send(pi, 'hello', { expectedInstance: piPane!.instance_id, expectedSession: piPane!.agent_session });
    await assert.rejects(runtime.send(pi, 'hello', { expectedSession: { kind: 'id', value: 'other-session' } }), { code: 'session_changed' });

    // 桌面視窗未開啟時，帶有桌面空間標籤的 agent 仍可由 Core 結束。
    await runtime.closePane(pi);
    assert.equal((await readFile(join(dir, 'kills'), 'utf8')).trim(), piPane?.terminal_id);
    assert.equal((await runtime.snapshot()).panes.some((candidate) => candidate.pane_id === pi), false);

    const expanded = JSON.parse(await readFile(join(dir, 'data'), 'utf8'));
    const otherPath = join(dir, 'another-project');
    expanded.document.spaces.push(
      { id: 's2', folder: worktree, name: 'Same checkout', tabs: [] },
      {
        id: 's3', folder: otherPath, name: 'Another project',
        tabs: [{ id: 'b3', name: 'External task', root: { id: 'p3', content: { terminal: 't30' } } }],
      },
    );
    expanded.terminals.push({
      ...terminal, cwd: otherPath, address: 't30', labels: { 'herdr.space': 's3', 'herdr.tab': 'b3' },
    });
    await writeFile(join(dir, 'data'), JSON.stringify(expanded));
    const multiSpace = await runtime.snapshot([worktree]);
    assert.deepEqual(multiSpace.spaces.map((space) => space.label), ['Project', 'Same checkout', 'Another project']);
    assert.equal(multiSpace.tabs.find((tab) => tab.label === 'External task')?.space_id, 'core:core-a:space:s3');
    assert.ok(multiSpace.panes.some((item) => item.terminal_id === 't30'));
    const newPane = await runtime.launch({ cwd: worktree, spaceId: 'core:core-a:space:s2' });
    const updated = await runtime.snapshot();
    const newTab = updated.panes.find((item) => item.pane_id === newPane)?.tab_id;
    assert.equal(updated.tabs.find((item) => item.tab_id === newTab)?.space_id, 'core:core-a:space:s2');
    await assert.rejects(runtime.launch({ cwd: worktree, spaceId: 'core:core-a:space:s3' }), { code: 'not_found' });
  } finally {
    runtime.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});
