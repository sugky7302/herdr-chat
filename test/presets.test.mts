import { test } from 'node:test';
import assert from 'node:assert/strict';
import { agentName, buildShellCommand, buildStartArgs, normalizePresets, presetForKind, switchCommand } from '../src/presets.ts';

test('啟動參數依序放入固定參數、模型與 effort', () => {
  const preset = { id: 'claude', label: 'Claude', kind: 'claude', args: ['--search'], modelArgs: ['-m', '{model}'], effortArgs: ['-c', 'model_reasoning_effort="{effort}"'] };
  assert.deepEqual(buildStartArgs(preset, 'gpt-6.1-sol', 'high'), ['--search', '-m', 'gpt-6.1-sol', '-c', 'model_reasoning_effort="high"']);
  assert.deepEqual(buildStartArgs(preset), ['--search']);
});

test('原生與自訂 Codex 指令停用背景服務，並保留模型與推理參數', () => {
  for (const source of [{ kind: 'codex' }, { command: 'codex' }]) {
    const preset = { id: 'coding', label: 'Codex', ...source, args: ['--search'], modelArgs: ['-m', '{model}'], effortArgs: ['-c', 'model_reasoning_effort="{effort}"'] };
    assert.deepEqual(buildStartArgs(preset, 'gpt-6.1-sol', 'high'), [
      '--no-daemon', '--search', '-m', 'gpt-6.1-sol', '-c', 'model_reasoning_effort="high"',
    ]);
    assert.deepEqual(preset.args, ['--search']);
  }
  assert.deepEqual(buildStartArgs({ id: 'codex', label: 'Codex', kind: 'codex' }), ['--no-daemon']);
  assert.equal(buildShellCommand({ id: 'custom', label: 'Codex', command: 'codex' }), 'codex --no-daemon');
});

test('Codex 不重複加入停用旗標，也不改寫其他或複合指令', () => {
  const args = ['--search', '--no-daemon'];
  assert.deepEqual(buildStartArgs({ id: 'codex', label: 'Codex', kind: 'codex', args }), args);
  assert.equal(buildShellCommand({ id: 'custom', label: 'Codex', command: 'codex', args }), 'codex --search --no-daemon');
  for (const command of ['claude', 'echo codex', 'codex | tee output']) {
    assert.equal(buildShellCommand({ id: 'custom', label: '自訂', command }), command);
  }
  assert.deepEqual(buildStartArgs({ id: 'codex', label: '自訂', command: 'other-agent' }), []);
});

test('自訂指令會正確加上 shell 引號', () => {
  const preset = { id: 'custom', label: 'Custom', command: "'/Applications/My Agent.app/bin/agent'", modelArgs: ['--model', '{model}'] };
  assert.equal(buildShellCommand(preset, "it's"), `'/Applications/My Agent.app/bin/agent' --model 'it'\\''s'`);
});

test('agent 名稱符合 herdr 規則且不重複', () => {
  assert.equal(agentName('claude', ['claude-1']), 'claude-2');
  assert.equal(agentName('1st Agent', []), 'st-agent-1');
  assert.match(agentName('', []), /^[a-z][a-z0-9_-]{0,31}$/);
});

test('切換指令與選項檢查', () => {
  assert.equal(switchCommand('/model {model}', 'model', 'opus'), '/model opus');
  assert.equal(switchCommand(undefined, 'model', 'opus'), null);
  assert.deepEqual(
    normalizePresets([{ id: 'a', label: 'A', kind: 'claude' }, { id: 'a', label: 'dup', kind: 'codex' }, { id: 'b', label: 'B' }, null]).map((p) => p.label),
    ['A'],
  );
});

import { shortModel } from '../src/modelName.ts';

test('模型短名稱', () => {
  assert.equal(shortModel('claude-opus-5-5'), 'opus-5.5');
  assert.equal(shortModel('claude-sonnet-4-5-20250929'), 'sonnet-4.5');
  assert.equal(shortModel('opus'), 'opus');
  assert.equal(shortModel('gpt-6.1-sol'), 'gpt-6.1-sol');
  assert.equal(shortModel('gemini-4-argon-medium'), 'gemini-4-argon');
  assert.equal(shortModel('deepseek/deepseek-v4-pro'), 'deepseek-v4-pro');
});

test('Pi 預設選項以原生 kind 啟動，並用 /model 與 /thinking 切換', async () => {
  const manifest = JSON.parse(await (await import('node:fs/promises')).readFile(new URL('../package.json', import.meta.url), 'utf8'));
  const presets = normalizePresets(manifest.contributes.configuration.properties['herdr.agentPresets'].default);
  assert.equal(presets.some((preset) => preset.id === 'deepseek'), false);
  const pi = presetForKind(presets, 'pi');
  assert.equal(pi?.id, 'pi');
  assert.deepEqual(buildStartArgs(pi!, 'deepseek/deepseek-flash', 'high'), ['--model', 'deepseek/deepseek-flash', '--thinking', 'high']);
  assert.equal(switchCommand(pi!.switchModel, 'model', 'deepseek/deepseek-flash'), '/model deepseek/deepseek-flash');
  assert.equal(switchCommand(pi!.switchEffort, 'effort', 'max'), '/thinking max');
});
