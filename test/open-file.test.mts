import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = fileURLToPath(new URL('..', import.meta.url));
const bundle = await build({
  absWorkingDir: root, entryPoints: ['src/controller.ts'], bundle: true, write: false,
  platform: 'node', format: 'esm', logLevel: 'silent',
  plugins: [{
    name: 'open-file-host',
    setup(builder) {
      builder.onResolve({ filter: /^vscode$/ }, () => ({ path: 'vscode', namespace: 'open-file-host' }));
      builder.onLoad({ filter: /.*/, namespace: 'open-file-host' }, () => ({
        contents: `
          globalThis.__openFileCalls = [];
          module.exports = {
            Uri: { file: (p) => ({ fsPath: p }) },
            Range: class Range { constructor(a, b, c, d) { this.start = { line: a, character: b }; this.end = { line: c, character: d }; } },
            window: { showTextDocument: async (uri, opts) => { globalThis.__openFileCalls.push({ fsPath: uri.fsPath, opts }); } },
            TerminalLocation: {},
            EventEmitter: class { constructor() { this.event = () => ({ dispose() {} }); } fire() {} },
          };
        `,
        loader: 'js',
      }));
    },
  }],
});
const { Controller } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);

function makeController(cwd: string, foregroundCwd: string, gitRoot: string, rootPath: string) {
  const controller = Object.create(Controller.prototype) as any;
  controller.pane = () => ({ pane_id: 'p1', cwd, foreground_cwd: foregroundCwd });
  controller.gitRoot = gitRoot;
  controller.selectedWorktreePath = () => rootPath;
  return controller;
}

test('openFile 相對路徑優先以 pane cwd 解析，並可跳行', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'herdr-open-'));
  const cwd = join(dir, 'cwd');
  const other = join(dir, 'other');
  const rootPath = join(dir, 'root');
  for (const d of [cwd, other, rootPath]) { /* 建立資料夾 */ }
  const { mkdirSync } = await import('node:fs');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(other, { recursive: true });
  mkdirSync(rootPath, { recursive: true });
  writeFileSync(join(cwd, 'a.ts'), 'x');
  writeFileSync(join(other, 'b.ts'), 'y');
  writeFileSync(join(rootPath, 'c.ts'), 'z');

  const controller = makeController(cwd, other, rootPath, rootPath);
  (globalThis as any).__openFileCalls = [];
  await controller.openFile('p1', 'a.ts', 12);
  assert.equal((globalThis as any).__openFileCalls[0].fsPath, join(cwd, 'a.ts'));
  const sel = (globalThis as any).__openFileCalls[0].opts.selection;
  assert.equal(sel.start.line, 11);
  assert.equal(sel.start.character, 0);
  assert.equal(sel.end.line, 11);

  // cwd 找不到時退到 worktree root。
  await controller.openFile('p1', 'c.ts');
  assert.equal((globalThis as any).__openFileCalls[1].fsPath, join(rootPath, 'c.ts'));

  rmSync(dir, { recursive: true, force: true });
});

test('openFile 絕對路徑直接使用', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'herdr-abs-'));
  const file = join(dir, 'abs.ts');
  writeFileSync(file, 'x');
  const controller = makeController(dir, dir, dir, dir);
  (globalThis as any).__openFileCalls = [];
  await controller.openFile('p1', file);
  assert.equal((globalThis as any).__openFileCalls[0].fsPath, file);
  rmSync(dir, { recursive: true, force: true });
});
