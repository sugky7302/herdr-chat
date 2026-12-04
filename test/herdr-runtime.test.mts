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
const data = JSON.parse(fs.readFileSync(path.join(__dirname, 'data')));
function send(id,result) { console.log(JSON.stringify({jsonrpc:'2.0',id,result})); }
require('node:readline').createInterface({input:process.stdin}).on('line', line => {
  const {id, method, params} = JSON.parse(line);
  if (method === 'hello') send(id,{generation:1,core:{id:'core-a'},version:'0.1.22',methods:[]});
  if (method === 'terminal.list') send(id,{terminals:data.terminals});
  if (method === 'doc.get') send(id,{version:1,value:data.document});
  if (method === 'terminal.get') send(id,data.terminals.find(t => t.address === params.terminal));
  if (method === 'terminal.run') {
    const terminal = { ...data.terminals[0], ...params, address:'t8' };
    data.terminals.push(terminal);
    send(id,terminal);
  }
  if (method === 'terminal.send') send(id,{turn:1,status:'done'});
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
  } finally {
    runtime.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});
