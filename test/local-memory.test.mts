import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { CollaborationService } from '../src/collaboration/service.ts';
import type { CollaborationHost } from '../src/collaboration/types.ts';
import { setLocale } from '../src/l10n.ts';

setLocale('en');

async function fixture(t: TestContext) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'herdr-local-memory-'));
  const host: CollaborationHost = {
    listPanes: async () => [{ pane_id: 'p1', tab_id: 't1', workspace_id: 'w1', focused: true, agent: 'codex' }],
    prompt: async () => { throw new Error('Local memory must not prompt an agent'); },
    createAgent: async () => { throw new Error('Local memory must not create an agent'); },
    captureCheckpoint: async () => '', publish() {},
  };
  const options = { storageDir: directory, cliPath: '/unused/cli.cjs', host };
  const service = new CollaborationService(options);
  await service.initialize();
  const task = await service.ensureTask({ tabId: 't1', title: 'Notes', repositoryRoot: '/repo', checkoutPath: '/repo/work', plannerPaneId: 'p1' });
  t.after(async () => { await service.dispose(); await fs.rm(directory, { recursive: true, force: true }); });
  return { directory, options, service, task, latest: () => service.getTasks()[0] };
}

test('local memory persists with its source across restart without enabling collaboration or an external service', async (t) => {
  const f = await fixture(t);
  assert.equal(f.task.enabled, false);
  const source = { paneId: 'p1', role: 'assistant', messageIndex: 2, text: 'Original message' };
  const saved = await f.service.saveLocalMemory(f.task.id, { title: '  Important rule  ', text: '  Keep this content.  ', source });
  assert.match(saved.id, /^local:[0-9a-f-]{36}$/);
  assert.equal(saved.provider, 'local');
  assert.equal(saved.title, 'Important rule');
  assert.equal(saved.text, 'Keep this content.');
  assert.deepEqual(saved.source, source);
  assert.equal(f.latest().enabled, false);
  const persisted = JSON.parse(await fs.readFile(path.join(f.directory, 'tasks.json'), 'utf8'));
  assert.deepEqual(persisted.tasks[0].memoryReferences[0], f.latest().memoryReferences[0]);
  await f.service.dispose();
  const restarted = new CollaborationService(f.options);
  await restarted.initialize();
  try {
    assert.deepEqual(restarted.getTasks()[0].memoryReferences, f.latest().memoryReferences);
    await restarted.removeMemoryReference(f.task.id, saved.id);
    assert.deepEqual(restarted.getTasks()[0].memoryReferences, []);
  } finally { await restarted.dispose(); }
});

test('removing a local memory preserves legacy external references and uses exact IDs', async (t) => {
  const f = await fixture(t);
  await f.service.addMemoryReference(f.task.id, { id: '42', title: 'Legacy external', text: 'Keep remote reference' });
  const first = await f.service.saveLocalMemory(f.task.id, { title: 'First', text: 'Local one' });
  const second = await f.service.saveLocalMemory(f.task.id, { title: 'Second', text: 'Local two' });
  await f.service.removeMemoryReference(f.task.id, first.id);
  assert.deepEqual(f.latest().memoryReferences.map((memory) => memory.id), ['42', second.id]);
  await f.service.removeMemoryReference(f.task.id, 42);
  assert.deepEqual(f.latest().memoryReferences.map((memory) => memory.id), [second.id]);
});

test('failed local persistence never publishes a saved memory and leaves the previous history intact', async (t) => {
  const f = await fixture(t);
  const first = await f.service.saveLocalMemory(f.task.id, { title: 'Existing', text: 'Keep me' });
  const before = await fs.readFile(path.join(f.directory, 'tasks.json'), 'utf8');
  const store = (f.service as any).store;
  const original = store.save;
  store.save = async () => { throw new Error('Disk is full'); };
  try {
    await assert.rejects(f.service.saveLocalMemory(f.task.id, { title: 'New', text: 'Not saved' }), /Disk is full/);
    assert.deepEqual(f.latest().memoryReferences.map((memory) => memory.id), [first.id]);
    assert.equal(await fs.readFile(path.join(f.directory, 'tasks.json'), 'utf8'), before);
  } finally { store.save = original; }
});

test('local memory rejects empty content and keeps archived memories read-only', async (t) => {
  const f = await fixture(t);
  await assert.rejects(f.service.saveLocalMemory(f.task.id, { title: ' ', text: 'Content' }));
  await assert.rejects(f.service.saveLocalMemory(f.task.id, { title: 'Title', text: ' ' }));
  const saved = await f.service.saveLocalMemory(f.task.id, { title: 'Existing', text: 'Read-only history' });
  await f.service.archiveTask('t1');
  await assert.rejects(f.service.saveLocalMemory(f.task.id, { title: 'New', text: 'Blocked' }), /archived/);
  await assert.rejects(f.service.removeMemoryReference(f.task.id, saved.id), /archived/);
  assert.deepEqual(f.latest().memoryReferences.map((memory) => memory.id), [saved.id]);
});
