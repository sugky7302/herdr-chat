import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { readAgentSession, registerAgentSession } from '../src/herdr/sessions.ts';

const terminal = { coreId: 'core-a', address: 't1', createdMs: 1, foregroundPid: 123, processStart: 'start-a', agent: 'codex' };
const hook = (id: string) => ({ hook_event_name: 'SessionStart', session_id: id, transcript_path: `/tmp/rollout-${id}.jsonl` });

test('session 登錄只會匹配目前核心與終端機程序', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'herdr-sessions-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  await registerAgentSession(directory, terminal, 'codex', hook('session-a'));
  assert.deepEqual(await readAgentSession(directory, terminal), {
    agent: 'codex', kind: 'id', source: 'SessionStart', value: 'session-a', transcript_path: '/tmp/rollout-session-a.jsonl',
  });
  for (const change of [
    { coreId: 'core-b' }, { createdMs: 2 }, { foregroundPid: 124 }, { processStart: 'start-b' }, { agent: 'claude' },
  ]) {
    assert.equal(await readAgentSession(directory, { ...terminal, ...change }), undefined);
  }
  await registerAgentSession(directory, terminal, 'codex', hook('session-b'));
  assert.equal((await readAgentSession(directory, terminal))?.value, 'session-b');
});

test('拒絕錯誤的事件或 agent，並略過不相符的紀錄路徑', async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'herdr-sessions-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  await assert.rejects(registerAgentSession(directory, terminal, 'codex', { ...hook('a'), hook_event_name: 'Stop' }), /SessionStart/);
  await assert.rejects(registerAgentSession(directory, terminal, 'claude', hook('a')), /agent does not match/);
  await registerAgentSession(directory, terminal, 'codex', { ...hook('a'), transcript_path: '/tmp/others.jsonl' });
  assert.equal((await readAgentSession(directory, terminal))?.transcript_path, undefined);
});
