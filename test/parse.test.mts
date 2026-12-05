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
    { role: 'tool', tool: 'Bash', text: 'cat README.md', toolInput: '{\n  "command": "cat README.md"\n}', toolResult: 'ok' },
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
    { role: 'tool', tool: 'run_command', text: 'herdr --help', toolInput: '{\n  "CommandLine": "herdr --help"\n}', toolResult: 'Command exited with code 0.' },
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
    { role: 'tool', tool: 'bash', text: 'ls -la', toolInput: '{\n  "command": "ls -la",\n  "timeout": 15\n}', toolResult: 'a.txt' },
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

test('Claude：依 tool_use_id 配對 toolResult，並為 Edit/Write/MultiEdit 產出 diff', () => {
  const text = lines(
    {
      type: 'assistant',
      message: {
        id: 'm1',
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: 'tu-edit',
            name: 'Edit',
            input: { file_path: 'src/app.ts', old_string: 'const a = 1;\nconst b = 2;', new_string: 'const a = 1;\nconst b = 3;' },
          },
          {
            type: 'tool_use',
            id: 'tu-write',
            name: 'Write',
            input: { file_path: 'src/new.ts', content: 'export const x = 42;\n' },
          },
          {
            type: 'tool_use',
            id: 'tu-multi',
            name: 'MultiEdit',
            input: {
              file_path: 'src/multi.ts',
              edits: [
                { old_string: 'oldA', new_string: 'newA' },
                { old_string: 'oldB', new_string: 'newB' },
              ],
            },
          },
        ],
      },
    },
    {
      type: 'user',
      message: {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'tu-write', content: [{ type: 'text', text: 'Created src/new.ts' }] },
          { type: 'tool_result', tool_use_id: 'tu-edit', content: 'Updated src/app.ts' },
          { type: 'tool_result', tool_use_id: 'tu-multi', content: 'Applied 2 edits' },
        ],
      },
    },
  );
  const parsed = parseClaude(text);
  assert.equal(parsed.messages.length, 3);

  const [editMsg, writeMsg, multiMsg] = parsed.messages;
  assert.equal(editMsg.toolResult, 'Updated src/app.ts');
  assert.equal(editMsg.diff?.path, 'src/app.ts');
  assert.match(editMsg.diff?.hunks ?? '', /--- a\/src\/app\.ts\n\+\+\+ b\/src\/app\.ts/);
  assert.match(editMsg.diff?.hunks ?? '', /-const b = 2;\n\+const b = 3;/);

  assert.equal(writeMsg.toolResult, 'Created src/new.ts');
  assert.equal(writeMsg.diff?.path, 'src/new.ts');
  assert.match(writeMsg.diff?.hunks ?? '', /--- \/dev\/null\n\+\+\+ b\/src\/new\.ts\n@@ -0,0 \+1,1 @@\n\+export const x = 42;/);

  assert.equal(multiMsg.toolResult, 'Applied 2 edits');
  assert.equal(multiMsg.diff?.path, 'src/multi.ts');
  assert.match(multiMsg.diff?.hunks ?? '', /-oldA\n\+newA/);
  assert.match(multiMsg.diff?.hunks ?? '', /-oldB\n\+newB/);
});

test('Codex：依 call_id 配對 function_call_output 與 custom_tool_call_output，並解析 apply_patch diff', () => {
  const patch = [
    '*** Begin Patch',
    '*** Update File: src/index.ts',
    '@@',
    ' const keep = true;',
    '-const v = 1;',
    '+const v = 2;',
    '*** End Patch',
  ].join('\n');
  const text = lines(
    { type: 'response_item', payload: { type: 'function_call', call_id: 'call-1', name: 'shell', arguments: '{"command":["echo","hi"]}' } },
    { type: 'response_item', payload: { type: 'function_call_output', call_id: 'call-1', output: 'hi\n' } },
    { type: 'response_item', payload: { type: 'custom_tool_call', call_id: 'call-2', name: 'apply_patch', input: patch } },
    { type: 'response_item', payload: { type: 'custom_tool_call_output', call_id: 'call-2', output: 'Success. Updated 1 file.' } },
  );
  const parsed = parseCodex(text);
  assert.equal(parsed.messages.length, 2);

  const [shellMsg, patchMsg] = parsed.messages;
  assert.equal(shellMsg.toolResult, 'hi\n');
  assert.equal(shellMsg.diff, undefined, '一般 shell 指令不應產生 diff');

  assert.equal(patchMsg.toolResult, 'Success. Updated 1 file.');
  assert.equal(patchMsg.diff?.path, 'src/index.ts');
  assert.match(patchMsg.diff?.hunks ?? '', /--- a\/src\/index\.ts\n\+\+\+ b\/src\/index\.ts/);
  assert.match(patchMsg.diff?.hunks ?? '', /-const v = 1;\n\+const v = 2;/);
});

test('Antigravity：依 FIFO 配對多個 GENERIC 結果，並解析雙重編碼的 edit_file/write_file diff', () => {
  const text = lines(
    {
      step_index: 10,
      source: 'MODEL',
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        {
          name: 'edit_file',
          args: {
            Path: JSON.stringify('/repo/src/a.ts'),
            Target: JSON.stringify('const x = 1;'),
            Replacement: JSON.stringify('const x = 2;'),
          },
        },
        {
          name: 'write_file',
          args: {
            Path: JSON.stringify('/repo/src/b.ts'),
            Content: JSON.stringify('export const b = true;\n'),
          },
        },
      ],
    },
    { step_index: 11, source: 'MODEL', type: 'GENERIC', content: 'Made 1 replacement in /repo/src/a.ts' },
    { step_index: 12, source: 'MODEL', type: 'GENERIC', content: 'Created file.' },
  );
  const parsed = parseAgy(text);
  assert.equal(parsed.messages.length, 2);

  const [editMsg, writeMsg] = parsed.messages;
  assert.equal(editMsg.toolResult, 'Made 1 replacement in /repo/src/a.ts');
  assert.equal(editMsg.diff?.path, '/repo/src/a.ts');
  assert.match(editMsg.diff?.hunks ?? '', /-const x = 1;\n\+const x = 2;/);

  assert.equal(writeMsg.toolResult, 'Created file.');
  assert.equal(writeMsg.diff?.path, '/repo/src/b.ts');
  assert.match(writeMsg.diff?.hunks ?? '', /\+export const b = true;/);
});

test('Pi：依 toolCallId 配對 edit/write 結果與 diff', () => {
  const text = lines(
    { type: 'session', version: 3, id: 's1', cwd: '/repo' },
    {
      type: 'message', id: 'a1', parentId: null,
      message: {
        role: 'assistant',
        content: [
          { type: 'toolCall', id: 'p-edit', name: 'edit', arguments: { path: 'lib/util.ts', oldText: 'return 1;', newText: 'return 2;' } },
          { type: 'toolCall', id: 'p-write', name: 'write', arguments: { path: 'lib/new.ts', content: 'hello\n' } },
        ],
      },
    },
    { type: 'message', id: 'r1', parentId: 'a1', message: { role: 'toolResult', toolCallId: 'p-edit', toolName: 'edit', content: [{ type: 'text', text: 'Edited lib/util.ts' }] } },
    { type: 'message', id: 'r2', parentId: 'r1', message: { role: 'toolResult', toolCallId: 'p-write', toolName: 'write', content: [{ type: 'text', text: 'Wrote lib/new.ts' }] } },
  );
  const parsed = parsePi(text);
  assert.equal(parsed.messages.length, 2);

  const [editMsg, writeMsg] = parsed.messages;
  assert.equal(editMsg.toolResult, 'Edited lib/util.ts');
  assert.equal(editMsg.diff?.path, 'lib/util.ts');
  assert.match(editMsg.diff?.hunks ?? '', /-return 1;\n\+return 2;/);

  assert.equal(writeMsg.toolResult, 'Wrote lib/new.ts');
  assert.equal(writeMsg.diff?.path, 'lib/new.ts');
  assert.match(writeMsg.diff?.hunks ?? '', /\+hello/);
});

test('toolResult 超過 64KB 時截斷並標記 toolResultTruncated，且增量解析可正確發出 updateLast', () => {
  const bigOutput = 'x'.repeat(70 * 1024);
  const callLine = JSON.stringify({
    type: 'response_item',
    payload: { type: 'function_call', call_id: 'big-1', name: 'shell', arguments: '{"command":["cat","big.log"]}' },
  });
  const resultLine = JSON.stringify({
    type: 'response_item',
    payload: { type: 'function_call_output', call_id: 'big-1', output: bigOutput },
  });

  const inc = createTranscriptParser('codex');
  inc.feedLine(callLine);
  const snap = inc.snapshot();
  assert.equal(snap.messages.length, 1);
  assert.equal(snap.messages[0].toolResult, undefined);

  inc.feedLine(resultLine);
  const delta = inc.drainDelta();
  assert.equal(delta.kind, 'patch');
  if (delta.kind === 'patch') {
    assert.equal(delta.updateLast?.id, snap.messages[0].id);
    assert.equal(delta.updateLast?.toolResult?.length, 64 * 1024);
    assert.equal(delta.updateLast?.toolResultTruncated, true);
  }
});
