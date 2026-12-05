import { test } from 'node:test';
import assert from 'node:assert/strict';
import { claudeProjectDirName, createTranscriptParser, parseAgy, parseClaude, parseCodex, parsePi } from '../src/transcript/parse.ts';
import type { ChatMessage } from '../src/shared.ts';

const lines = (...items: unknown[]) => items.map((item) => JSON.stringify(item)).join('\n');

function stripIds(messages: ChatMessage[]) {
  for (const message of messages) {
    assert.equal(typeof message.id, 'string');
    assert.ok(message.id.length > 0, '每則訊息都必須有非空穩定 id');
  }
  return messages.map(({ id: _id, ...rest }) => rest);
}

test('Claude：保留使用者文字、助理文字與工具摘要，略過系統內容', () => {
  const text = lines(
    { type: 'user', message: { role: 'user', content: '幫我看 README' } },
    { type: 'user', isMeta: true, message: { role: 'user', content: '<system-reminder>x</system-reminder>' } },
    { type: 'user', message: { role: 'user', content: '<command-name>/model</command-name><command-args>opus</command-args>' } },
    {
      type: 'assistant',
      message: {
        role: 'assistant',
        model: 'claude-opus-5-5',
        content: [
          { type: 'thinking', thinking: '' },
          { type: 'tool_use', name: 'Bash', input: { command: 'cat README.md' } },
        ],
      },
    },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] } },
    { type: 'assistant', message: { role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: '第一段' }] } },
    { type: 'assistant', message: { role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: '第二段' }] } },
    '{"broken',
  );
  const parsed = parseClaude(text + '\n{"type":"user"');
  assert.equal(parsed.model, 'claude-opus-5-5');
  assert.deepEqual(stripIds(parsed.messages), [
    { role: 'user', text: '幫我看 README' },
    { role: 'notice', text: '/model opus' },
    { role: 'tool', tool: 'Bash', text: 'cat README.md', toolInput: '{\n  "command": "cat README.md"\n}' },
    { role: 'assistant', text: '第一段\n\n第二段' },
  ]);
});

test('Claude：從 /effort 指令記住 effort', () => {
  const parsed = parseClaude(lines({ type: 'user', message: { content: '<command-name>/effort</command-name><command-args>max</command-args>' } }));
  assert.equal(parsed.effort, 'max');
});

test('Codex：讀取模型、effort、訊息與工具呼叫，略過 AGENTS.md 指示', () => {
  const text = lines(
    { type: 'session_meta', payload: { cwd: '/repo' } },
    { type: 'response_item', payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'rules' }] } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '# AGENTS.md instructions for /repo' }] } },
    { type: 'turn_context', payload: { model: 'gpt-6.1-sol', effort: 'xhigh' } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '為什麼要 bun' }] } },
    { type: 'response_item', payload: { type: 'function_call', name: 'shell', arguments: '{"command":["ls","-la"]}' } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '因為…' }] } },
  );
  const parsed = parseCodex(text);
  assert.equal(parsed.model, 'gpt-6.1-sol');
  assert.equal(parsed.effort, 'xhigh');
  assert.deepEqual(stripIds(parsed.messages), [
    { role: 'user', text: '為什麼要 bun' },
    { role: 'tool', tool: 'shell', text: 'ls -la', toolInput: '{\n  "command": [\n    "ls",\n    "-la"\n  ]\n}' },
    { role: 'assistant', text: '因為…' },
  ]);
});

test('Claude 專案資料夾名稱把非英數字元換成 -', () => {
  assert.equal(
    claudeProjectDirName('/Users/user/Documents/1-Project/2209-iCloud-UMC/main'),
    '-Users-user-Documents-1-Project-2209-iCloud-UMC-main',
  );
});

test('移除 Claude Code 的貼上標籤', () => {
  const text = [
    JSON.stringify({ type: 'user', message: { content: '<pasted_content id="5883">\n回覆時可以拿掉嗎？\n</pasted_content id="5883">' } }),
    JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: '<pasted_content>\n第二則\n</pasted_content>' }] } }),
  ].join('\n');
  assert.deepEqual(stripIds(parseClaude(text).messages), [
    { role: 'user', text: '回覆時可以拿掉嗎？' },
    { role: 'user', text: '第二則' },
  ]);
});

test('Claude：工作中送出的訊息（queued_command）顯示一次', () => {
  const lines = [
    { type: 'user', message: { content: '可以了' } },
    { type: 'attachment', attachment: { type: 'queued_command', prompt: '可以了', commandMode: 'prompt' } },
    { type: 'attachment', attachment: { type: 'queued_command', prompt: '還需要佇列功能', commandMode: 'prompt' } },
  ].map((x) => JSON.stringify(x)).join('\n');
  assert.deepEqual(stripIds(parseClaude(lines).messages), [
    { role: 'user', text: '可以了' },
    { role: 'user', text: '還需要佇列功能' },
  ]);
});

test('Antigravity：解析 USER_REQUEST、工具呼叫、回覆、模型、effort 與 token 用量', () => {
  const text = lines(
    {
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      content: '<USER_REQUEST>\n請讀取 wE:p1 的最新輸出\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\ntime\n</ADDITIONAL_METADATA>',
    },
    {
      step_index: 1,
      source: 'SYSTEM_SDK',
      type: 'EPHEMERAL_MESSAGE',
      content: '[claude-mem] internal message',
    },
    {
      step_index: 2,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-argon-medium',
      input_tokens: 1000,
      cache_read_tokens: 2000,
      output_tokens: 50,
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'herdr --help' } }],
    },
    {
      step_index: 3,
      source: 'MODEL',
      type: 'GENERIC',
      content: 'Command exited with code 0.',
    },
    {
      step_index: 4,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-argon-medium',
      input_tokens: 1500,
      cache_read_tokens: 2000,
      output_tokens: 120,
      content: '已完成總結。',
    },
  );
  const parsed = parseAgy(text);
  assert.equal(parsed.model, 'gemini-4-argon-medium');
  assert.equal(parsed.effort, 'medium');
  assert.deepEqual(stripIds(parsed.messages), [
    { role: 'user', text: '請讀取 wE:p1 的最新輸出' },
    { role: 'tool', tool: 'run_command', text: 'herdr --help', toolInput: '{\n  "CommandLine": "herdr --help"\n}' },
    { role: 'assistant', text: '已完成總結。' },
  ]);
  assert.deepEqual(parsed.usage, {
    contextTokens: 3620,
    contextWindow: 1_000_000,
    totalTokens: 3050 + 3620,
    outputTokens: 170,
  });
});

test('Pi：只顯示目前分支，解析模型、thinking、工具呼叫與 token 用量', () => {
  const text = lines(
    { type: 'session', version: 3, id: 'abc', cwd: '/repo' },
    { type: 'model_change', id: 'm1', parentId: null, provider: 'deepseek', modelId: 'deepseek-flash' },
    { type: 'thinking_level_change', id: 'k1', parentId: 'm1', thinkingLevel: 'high' },
    { type: 'message', id: 's1', parentId: 'k1', message: { role: 'system', content: 'You are pi' } },
    { type: 'message', id: 'u1', parentId: 's1', message: { role: 'user', content: [{ type: 'text', text: '列出檔案' }] } },
    {
      type: 'message', id: 'a1', parentId: 'u1',
      message: {
        role: 'assistant', provider: 'deepseek', model: 'deepseek-v4-pro',
        content: [
          { type: 'thinking', thinking: '先執行 ls' },
          { type: 'text', text: '我先查看目錄。' },
          { type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'ls -la', timeout: 15 } },
        ],
        usage: { input: 1000, output: 50, cacheRead: 200, cacheWrite: 0, totalTokens: 1250 },
      },
    },
    { type: 'message', id: 'r1', parentId: 'a1', message: { role: 'toolResult', toolCallId: 'c1', toolName: 'bash', content: [{ type: 'text', text: 'a.txt' }] } },
    { type: 'message', id: 'a2', parentId: 'r1', message: { role: 'assistant', provider: 'deepseek', model: 'deepseek-v4-pro', content: [{ type: 'text', text: '舊分支的回覆' }] } },
    // /tree 回到 u1 之後的新分支：舊分支的 a2 不顯示。
    { type: 'message', id: 'u2', parentId: 'r1', message: { role: 'user', content: '只看 a.txt' } },
    {
      type: 'message', id: 'a3', parentId: 'u2',
      message: {
        role: 'assistant', provider: 'deepseek', model: 'deepseek-v4-pro',
        content: [{ type: 'text', text: 'a.txt 是空檔案。' }],
        usage: { input: 100, output: 20, cacheRead: 1200, cacheWrite: 0, totalTokens: 1320 },
      },
    },
  );
  const parsed = parsePi(text);
  assert.equal(parsed.model, 'deepseek/deepseek-v4-pro');
  assert.equal(parsed.effort, 'high');
  assert.deepEqual(stripIds(parsed.messages), [
    { role: 'user', text: '列出檔案' },
    { role: 'assistant', text: '我先查看目錄。' },
    { role: 'tool', tool: 'bash', text: 'ls -la', toolInput: '{\n  "command": "ls -la",\n  "timeout": 15\n}' },
    { role: 'user', text: '只看 a.txt' },
    { role: 'assistant', text: 'a.txt 是空檔案。' },
  ]);
  assert.deepEqual(parsed.usage, { contextTokens: 1320, totalTokens: 1250 + 1320, outputTokens: 70 });
});

test('訊息 id 跨重讀與增量解析保持穩定且唯一', () => {
  const first = lines(
    { type: 'user', message: { role: 'user', content: '開始測試' } },
    { type: 'assistant', message: { role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'tool_use', name: 'Bash', input: { command: 'npm test' } }] } },
    { type: 'assistant', message: { role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: '第一段' }] } },
  );
  const appended = lines(
    { type: 'assistant', message: { role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'text', text: '第二段' }] } },
    { type: 'assistant', message: { role: 'assistant', model: 'claude-opus-5-5', content: [{ type: 'tool_use', name: 'Bash', input: { command: 'npm test' } }] } },
  );
  const full1 = parseClaude(first + '\n' + appended);
  const full2 = parseClaude(first + '\n' + appended);
  assert.deepEqual(full1.messages.map((m) => m.id), full2.messages.map((m) => m.id));
  assert.equal(new Set(full1.messages.map((m) => m.id)).size, full1.messages.length, '重複工具呼叫應有不同 id');

  const inc = createTranscriptParser('claude');
  inc.feedText(first);
  const snap = inc.snapshot();
  assert.equal(snap.messages.length, 3);
  inc.feedText(appended);
  const delta = inc.drainDelta();
  assert.equal(delta.kind, 'patch');
  if (delta.kind === 'patch') {
    assert.equal(delta.updateLast?.id, snap.messages[2].id);
    assert.equal(delta.updateLast?.text, '第一段\n\n第二段');
    assert.equal(delta.append?.length, 1);
    assert.equal(delta.append?.[0].id, full1.messages[3].id);
  }
});
