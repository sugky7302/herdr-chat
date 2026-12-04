import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const bundle = await build({
  absWorkingDir: fileURLToPath(new URL('..', import.meta.url)), entryPoints: ['src/herdr/client.ts'],
  bundle: true, write: false, platform: 'node', format: 'esm', logLevel: 'silent',
});
const { HerdrClient, HerdrError } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`) as typeof import('../src/herdr/client.ts');

const unsupported = process.platform === 'win32' && '測試程式使用 Unix shebang';

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'herdr-transport-'));
  const executable = join(dir, 'hc');
  await writeFile(executable, `#!${process.execPath}
const { appendFileSync, existsSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const { createInterface } = require('node:readline');

function send(message) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n');
}

createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method, params } = JSON.parse(line);
  switch (method) {
    case 'hello':
      send({ id, result: { core: { id: 'test-core' }, generation: 1, version: '0.1.22', methods: ['events.subscribe'] } });
      break;
    case 'events.subscribe': {
      const marker = join(__dirname, 'subscribed');
      const previous = existsSync(marker);
      const snapshot = { seq: 1, terminals: [] };
      send({ id, result: snapshot });
      send({ method: 'event', params: { seq: 2, type: 'status' } });
      send({ method: 'missed', params: { ...snapshot, seq: 4 } });
      if (!previous) {
        writeFileSync(marker, '');
        setTimeout(() => process.exit(0), 40);
      }
      break;
    }
    case 'blocked':
      send({ id, error: { code: -32000, message: 'awaiting action', data: { kind: 'blocked' } } });
      break;
    case 'timeout':
    case 'disconnect':
      appendFileSync(join(__dirname, 'attempts'), method + '\\n');
      if (method === 'disconnect') process.exit(0);
      break;
    default:
      setTimeout(() => send({ id, result: params }), params.delay ?? 0);
  }
});
`, { mode: 0o700 });
  return { dir, executable };
}

test('hc connect 同時處理請求、原生錯誤及核心身分檢查', { skip: unsupported }, async () => {
  const { dir, executable } = await fixture();
  const client = new HerdrClient({ executable });
  try {
    const identity = await client.identify();
    assert.equal(identity.core.id, 'test-core');
    const replies = await Promise.all([
      client.request('echo', { value: '中文', delay: 40 }),
      client.request('echo', { value: 'first reply' }),
    ]);
    assert.deepEqual(replies, [{ value: '中文', delay: 40 }, { value: 'first reply' }]);
    await assert.rejects(client.request('blocked'), { code: 'blocked', outcomeUnknown: false });
    await assert.rejects(client.request('disconnect', {}, 1_000, 'different-core'), { code: 'core_changed', outcomeUnknown: false });
    await assert.rejects(readFile(join(dir, 'attempts')), { code: 'ENOENT' });
  } finally {
    client.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test('傳輸結果不明時，重連不會重送請求', { skip: unsupported }, async () => {
  const { dir, executable } = await fixture();
  const client = new HerdrClient({ executable });
  try {
    await assert.rejects(client.request('timeout', {}, 250), { code: 'timeout', outcomeUnknown: true });
    await assert.rejects(client.request('disconnect'), { code: 'connection', outcomeUnknown: true });
    assert.deepEqual(await client.request('echo', { value: 'reconnected' }), { value: 'reconnected' });
    assert.equal(await readFile(join(dir, 'attempts'), 'utf8'), 'timeout\ndisconnect\n');
  } finally {
    client.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test('事件訂閱依序交付初始快照、事件和補發快照，斷線後重新訂閱', { skip: unsupported }, async () => {
  const { dir, executable } = await fixture();
  const client = new HerdrClient({ executable });
  try {
    const notices = await new Promise<string[]>((resolve, reject) => {
      const received: string[] = [];
      const timer = setTimeout(() => reject(new Error('事件訂閱逾時')), 5_000);
      client.events((notice) => {
        received.push(notice?.method ?? 'disconnected');
        if (received.length === 7) {
          clearTimeout(timer);
          resolve(received);
        }
      });
    });
    assert.deepEqual(notices, ['snapshot', 'event', 'missed', 'disconnected', 'snapshot', 'event', 'missed']);
  } finally {
    client.dispose();
    await rm(dir, { recursive: true, force: true });
  }
});

test('找不到 hc 時，請求尚未送出', async () => {
  const client = new HerdrClient({ executable: join(tmpdir(), 'missing-herdr-core-executable') });
  try {
    await assert.rejects(client.request('terminal.run'), (error) =>
      error instanceof HerdrError && error.code === 'connection' && !error.outcomeUnknown);
  } finally {
    client.dispose();
  }
});
