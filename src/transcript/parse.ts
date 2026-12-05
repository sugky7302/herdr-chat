// 把 Claude Code、Codex、Antigravity 與 Pi 的原生對話紀錄轉成對話泡泡。
// 這個檔案只做純文字轉換，不讀檔，方便測試；同時支援全量解析與增量解析。

import type { ChatMessage, Usage } from '../shared';

export type NativeTranscriptSource = 'claude' | 'codex' | 'agy' | 'pi';

export interface ParsedTranscript {
  messages: ChatMessage[];
  model?: string;
  effort?: string;
  usage?: Usage;
}

export type ParsedMeta = Partial<Pick<ParsedTranscript, 'model' | 'effort' | 'usage'>>;

export type ParserDelta =
  | { kind: 'noop' }
  | { kind: 'reset'; transcript: ParsedTranscript }
  | { kind: 'patch'; append?: ChatMessage[]; updateLast?: ChatMessage; meta?: ParsedMeta };

const MAX_MESSAGES = 300;
const MAX_TOOL_SUMMARY = 160;
/** 完整工具輸入超過此大小才截斷（展開仍可看到大部分內容）。 */
const MAX_TOOL_INPUT = 64 * 1024;
/** 完整工具輸出超過此大小才截斷並標記 toolResultTruncated。 */
const MAX_TOOL_RESULT = 64 * 1024;
/** 結構化 diff hunks 的大小上限，避免超大寫檔撐爆訊息物件。 */
const MAX_DIFF_HUNKS = 64 * 1024;
const MAX_LCS_CELLS = 250_000;
const DIFF_CONTEXT_LINES = 3;
const HASH_PREFIX_LENGTH = 64;

/**
 * 產生跨重讀穩定的 FNV-1a 32-bit 雜湊（8 碼十六進位）。
 * 規則：
 * 1. 若來源紀錄帶有原生識別碼（如 Claude uuid/part.id、Codex call_id/id、Agy step_index、Pi entry.id），優先直接使用。
 * 2. 若來源無識別碼，改用 `source:role:tool:text前64字` 的 FNV-1a 雜湊加上同鍵序號，確保重複訊息仍可區分且跨重讀可重現。
 * 3. 連續合併的 assistant 訊息保留第一段產生的 id，避免增量更新時 id 變動。
 */
export function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

class MessageIdAllocator {
  private readonly occurrences = new Map<string, number>();

  reset(): void {
    this.occurrences.clear();
  }

  allocate(source: string, role: ChatMessage['role'], text: string, nativeKey?: string, tool?: string): string {
    const base = nativeKey
      ? `${source}:${nativeKey}`
      : `${source}:${role}:${fnv1aHex(`${role}\0${tool ?? ''}\0${text.slice(0, HASH_PREFIX_LENGTH)}`)}`;
    const count = this.occurrences.get(base) ?? 0;
    this.occurrences.set(base, count + 1);
    return count === 0 ? base : `${base}#${count}`;
  }
}

function cloneMessage(message: ChatMessage): ChatMessage {
  return {
    ...message,
    ...(message.diff ? { diff: { ...message.diff } } : {}),
  };
}

function sameMessage(a: ChatMessage | undefined, b: ChatMessage | undefined): boolean {
  if (!a || !b) return a === b;
  return a.id === b.id
    && a.role === b.role
    && a.text === b.text
    && a.tool === b.tool
    && a.toolInput === b.toolInput
    && a.toolInputTruncated === b.toolInputTruncated
    && a.toolResult === b.toolResult
    && a.toolResultTruncated === b.toolResultTruncated
    && a.diff?.path === b.diff?.path
    && a.diff?.hunks === b.diff?.hunks
    && a.timestamp === b.timestamp
    && a.endTimestamp === b.endTimestamp;
}

function sameUsage(a: Usage | undefined, b: Usage | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.contextTokens === b.contextTokens
    && a.contextWindow === b.contextWindow
    && a.totalTokens === b.totalTokens
    && a.outputTokens === b.outputTokens
    && a.rateLimitPercent === b.rateLimitPercent
    && a.rateLimitWindowMinutes === b.rateLimitWindowMinutes
    && a.rateLimitResetsAt === b.rateLimitResetsAt
    && a.secondaryPercent === b.secondaryPercent
    && a.secondaryWindowMinutes === b.secondaryWindowMinutes
    && a.secondaryResetsAt === b.secondaryResetsAt;
}

function clip(text: string, max: number): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length > max ? oneLine.slice(0, max - 1) + '…' : oneLine;
}

function summarizeToolInput(input: unknown): string {
  if (input == null) return '';
  if (typeof input === 'string') {
    try {
      return summarizeToolInput(JSON.parse(input));
    } catch {
      return clip(input, MAX_TOOL_SUMMARY);
    }
  }
  if (typeof input !== 'object') return clip(String(input), MAX_TOOL_SUMMARY);
  const value = input as Record<string, unknown>;
  for (const key of [
    'description',
    'command',
    'cmd',
    'CommandLine',
    'toolSummary',
    'file_path',
    'path',
    'Path',
    'TargetFile',
    'notebook_path',
    'pattern',
    'query',
    'url',
    'prompt',
    'Prompt',
  ]) {
    const field = value[key];
    if (typeof field === 'string' && field) return clip(field, MAX_TOOL_SUMMARY);
    if (Array.isArray(field) && field.length) return clip(field.join(' '), MAX_TOOL_SUMMARY);
  }
  return clip(JSON.stringify(value), MAX_TOOL_SUMMARY);
}

/** 把工具輸入完整序列化（字串先嘗試 pretty JSON），供 tool card 展開顯示。 */
function stringifyFull(value: unknown): string {
  if (value == null) return '';
  if (typeof value === 'string') {
    try {
      return JSON.stringify(JSON.parse(value), null, 2);
    } catch {
      return value;
    }
  }
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value, null, 2);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

/** 完整工具輸入；超過 MAX_TOOL_INPUT 才截斷並標記。 */
function fullToolInput(input: unknown): { text: string; truncated: boolean } {
  const full = stringifyFull(input);
  if (full.length <= MAX_TOOL_INPUT) return { text: full, truncated: false };
  return { text: full.slice(0, MAX_TOOL_INPUT), truncated: true };
}

/** 產生 addMessage 的 toolInput/toolInputTruncated 選項。 */
function toolInputFields(input: unknown): { toolInput: string; toolInputTruncated?: boolean } {
  const full = fullToolInput(input);
  return { toolInput: full.text, ...(full.truncated ? { toolInputTruncated: true } : {}) };
}

/** 將各家 tool result 內容轉為純文字，並套用 MAX_TOOL_RESULT 大小上限。 */
function extractToolResultText(value: unknown): string {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const item of value) {
      if (typeof item === 'string') {
        if (item) parts.push(item);
      } else if (item && typeof item === 'object') {
        const record = item as Record<string, unknown>;
        if (typeof record.text === 'string') parts.push(record.text);
        else if (typeof record.content === 'string') parts.push(record.content);
        else parts.push(stringifyFull(item));
      }
    }
    return parts.join('\n');
  }
  return stringifyFull(value);
}

function fullToolResult(value: unknown): { text: string; truncated: boolean } {
  const full = extractToolResultText(value);
  if (full.length <= MAX_TOOL_RESULT) return { text: full, truncated: false };
  return { text: full.slice(0, MAX_TOOL_RESULT), truncated: true };
}

/**
 * Antigravity 的 transcript.jsonl 會把 args 中的字串再 JSON.stringify 一層（例如 "\"/path\""）。
 * 此函式負責安全解包成一般字串，同時相容未雙重編碼的字串。
 */
function unwrapStringArg(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    try {
      const parsed = JSON.parse(value);
      if (typeof parsed === 'string') return parsed;
    } catch {
      // 不是 JSON 字串，保留原值。
    }
  }
  return value;
}

function parseInputObject(input: unknown): Record<string, unknown> | null {
  if (!input) return null;
  if (typeof input === 'string') {
    try {
      const parsed = JSON.parse(input);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch {
      return null;
    }
    return null;
  }
  if (typeof input === 'object' && !Array.isArray(input)) return input as Record<string, unknown>;
  return null;
}

function splitLines(text: string): string[] {
  if (!text) return [];
  const normalized = text.replace(/\r\n/g, '\n');
  const parts = normalized.split('\n');
  if (parts.length > 0 && parts[parts.length - 1] === '') parts.pop();
  return parts;
}

function capDiffHunks(hunks: string): string {
  if (hunks.length <= MAX_DIFF_HUNKS) return hunks;
  return hunks.slice(0, MAX_DIFF_HUNKS) + '\n… (diff truncated)';
}

type DiffOp = { kind: 'equal' | 'del' | 'add'; line: string };

/** 針對中小段編輯以 LCS 計算帶上下文的 unified diff hunk；過大時退回單一全段 hunk。 */
function buildEditHunks(oldText: string, newText: string): string {
  const oldLines = splitLines(oldText);
  const newLines = splitLines(newText);
  if (oldLines.length === 0 && newLines.length === 0) return '';

  if (oldLines.length === 0) {
    return `@@ -0,0 +1,${newLines.length} @@\n` + newLines.map((line) => `+${line}`).join('\n');
  }
  if (newLines.length === 0) {
    return `@@ -1,${oldLines.length} +0,0 @@\n` + oldLines.map((line) => `-${line}`).join('\n');
  }

  if (oldLines.length * newLines.length > MAX_LCS_CELLS) {
    return [
      `@@ -1,${oldLines.length} +1,${newLines.length} @@`,
      ...oldLines.map((line) => `-${line}`),
      ...newLines.map((line) => `+${line}`),
    ].join('\n');
  }

  const m = oldLines.length;
  const n = newLines.length;
  const cols = n + 1;
  const dp = new Int32Array((m + 1) * cols);
  for (let i = m - 1; i >= 0; i--) {
    const row = i * cols;
    const nextRow = (i + 1) * cols;
    for (let j = n - 1; j >= 0; j--) {
      if (oldLines[i] === newLines[j]) {
        dp[row + j] = dp[nextRow + j + 1] + 1;
      } else {
        const down = dp[nextRow + j];
        const right = dp[row + j + 1];
        dp[row + j] = down >= right ? down : right;
      }
    }
  }

  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (oldLines[i] === newLines[j]) {
      ops.push({ kind: 'equal', line: oldLines[i] });
      i++;
      j++;
    } else if (dp[(i + 1) * cols + j] >= dp[i * cols + (j + 1)]) {
      ops.push({ kind: 'del', line: oldLines[i] });
      i++;
    } else {
      ops.push({ kind: 'add', line: newLines[j] });
      j++;
    }
  }
  while (i < m) ops.push({ kind: 'del', line: oldLines[i++] });
  while (j < n) ops.push({ kind: 'add', line: newLines[j++] });

  const changedIndices: number[] = [];
  for (let idx = 0; idx < ops.length; idx++) {
    if (ops[idx].kind !== 'equal') changedIndices.push(idx);
  }
  if (!changedIndices.length) return '';

  // 將相近變更合併為帶 DIFF_CONTEXT_LINES 上下文的 hunk 區段。
  const ranges: { start: number; end: number }[] = [];
  for (const idx of changedIndices) {
    const start = Math.max(0, idx - DIFF_CONTEXT_LINES);
    const end = Math.min(ops.length - 1, idx + DIFF_CONTEXT_LINES);
    const prev = ranges[ranges.length - 1];
    if (prev && start <= prev.end + 1) prev.end = end;
    else ranges.push({ start, end });
  }

  // 預先計算每個 op 開始前的舊／新行號（1-based）。
  const oldLineBefore = new Int32Array(ops.length + 1);
  const newLineBefore = new Int32Array(ops.length + 1);
  let oldCursor = 1;
  let newCursor = 1;
  for (let idx = 0; idx < ops.length; idx++) {
    oldLineBefore[idx] = oldCursor;
    newLineBefore[idx] = newCursor;
    if (ops[idx].kind !== 'add') oldCursor++;
    if (ops[idx].kind !== 'del') newCursor++;
  }
  oldLineBefore[ops.length] = oldCursor;
  newLineBefore[ops.length] = newCursor;

  const hunks: string[] = [];
  for (const range of ranges) {
    let oldCount = 0;
    let newCount = 0;
    const body: string[] = [];
    for (let idx = range.start; idx <= range.end; idx++) {
      const op = ops[idx];
      if (op.kind === 'equal') {
        oldCount++;
        newCount++;
        body.push(` ${op.line}`);
      } else if (op.kind === 'del') {
        oldCount++;
        body.push(`-${op.line}`);
      } else {
        newCount++;
        body.push(`+${op.line}`);
      }
    }
    const oldStart = oldCount === 0 ? 0 : oldLineBefore[range.start];
    const newStart = newCount === 0 ? 0 : newLineBefore[range.start];
    hunks.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@\n${body.join('\n')}`);
  }
  return hunks.join('\n');
}

function buildFileDiff(filePath: string, oldText: string, newText: string, created = false): ChatMessage['diff'] | undefined {
  const hunks = buildEditHunks(oldText, newText);
  if (!hunks) return undefined;
  const header = created
    ? `--- /dev/null\n+++ b/${filePath}\n`
    : `--- a/${filePath}\n+++ b/${filePath}\n`;
  return { path: filePath, hunks: capDiffHunks(header + hunks) };
}

/** 解析 Codex `*** Begin Patch` 格式或標準 unified diff，轉為 `{ path, hunks }`。 */
function parseApplyPatchDiff(raw: string): ChatMessage['diff'] | undefined {
  const normalized = raw.replace(/\r\n/g, '\n');
  const beginIdx = normalized.indexOf('*** Begin Patch');
  if (beginIdx >= 0) {
    const endIdx = normalized.indexOf('*** End Patch', beginIdx);
    const body = (endIdx >= 0 ? normalized.slice(beginIdx, endIdx) : normalized.slice(beginIdx)).split('\n');
    let firstPath = '';
    const out: string[] = [];
    let currentOp: 'update' | 'add' | 'delete' | null = null;
    for (const line of body) {
      if (line.startsWith('*** Begin Patch') || line.startsWith('*** End Patch') || line.startsWith('*** End of File')) continue;
      const updateMatch = /^\*\*\* Update File:\s*(.+)$/.exec(line);
      if (updateMatch) {
        const filePath = updateMatch[1].trim();
        if (!firstPath) firstPath = filePath;
        currentOp = 'update';
        out.push(`--- a/${filePath}`, `+++ b/${filePath}`);
        continue;
      }
      const addMatch = /^\*\*\* Add File:\s*(.+)$/.exec(line);
      if (addMatch) {
        const filePath = addMatch[1].trim();
        if (!firstPath) firstPath = filePath;
        currentOp = 'add';
        out.push('--- /dev/null', `+++ b/${filePath}`, '@@ -0,0 +1 @@');
        continue;
      }
      const delMatch = /^\*\*\* Delete File:\s*(.+)$/.exec(line);
      if (delMatch) {
        const filePath = delMatch[1].trim();
        if (!firstPath) firstPath = filePath;
        currentOp = 'delete';
        out.push(`--- a/${filePath}`, '+++ /dev/null', '@@ -1 +0,0 @@');
        continue;
      }
      if (line.startsWith('*** Move to:')) continue;
      if (line.startsWith('@@')) {
        out.push(line === '@@' ? '@@ -1 +1 @@' : line);
      } else if (currentOp && (line.startsWith('+') || line.startsWith('-') || line.startsWith(' '))) {
        out.push(line);
      }
    }
    if (!firstPath || out.length === 0) return undefined;
    return { path: firstPath, hunks: capDiffHunks(out.join('\n')) };
  }

  // 若已經是標準 unified diff（---/+++/@@）
  if (/^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/m.test(normalized)) {
    const plusPath = /^\+\+\+\s+(?:b\/)?([^\t\n]+)/m.exec(normalized)?.[1]?.trim();
    const minusPath = /^---\s+(?:a\/)?([^\t\n]+)/m.exec(normalized)?.[1]?.trim();
    const filePath = (plusPath && plusPath !== '/dev/null' ? plusPath : minusPath) ?? '';
    if (filePath && filePath !== '/dev/null') {
      return { path: filePath, hunks: capDiffHunks(normalized.trim()) };
    }
  }
  return undefined;
}

/** 依工具名稱與輸入判定是否為檔案編輯工具，若是則產出結構化 unified diff。 */
function extractToolDiff(toolName: string, input: unknown): ChatMessage['diff'] | undefined {
  const lower = toolName.toLowerCase();

  // Codex apply_patch（原始字串或包在物件中的 patch/input）
  if (lower === 'apply_patch') {
    if (typeof input === 'string') return parseApplyPatchDiff(input);
    const obj = parseInputObject(input);
    const patchText = unwrapStringArg(obj?.patch ?? obj?.input ?? obj?.diff);
    return patchText ? parseApplyPatchDiff(patchText) : undefined;
  }

  // Codex shell / local_shell_call 內嵌 `*** Begin Patch`
  if (lower === 'shell' || lower === 'exec_command' || lower === 'local_shell_call') {
    const obj = parseInputObject(input);
    const rawCmd = typeof input === 'string'
      ? input
      : typeof obj?.cmd === 'string'
        ? obj.cmd
        : typeof obj?.command === 'string'
          ? obj.command
          : Array.isArray(obj?.command)
            ? obj.command.join(' ')
            : undefined;
    if (rawCmd && rawCmd.includes('*** Begin Patch')) return parseApplyPatchDiff(rawCmd);
    return undefined;
  }

  const obj = parseInputObject(input);
  if (!obj) return undefined;

  // Claude Edit / Pi edit / Antigravity edit_file / replace_file_content
  if (lower === 'edit' || lower === 'edit_file' || lower === 'replace_file_content') {
    const filePath = unwrapStringArg(obj.file_path ?? obj.path ?? obj.Path ?? obj.TargetFile);
    if (!filePath) return undefined;
    const oldText = unwrapStringArg(obj.old_string ?? obj.oldText ?? obj.Target ?? obj.TargetContent);
    const newText = unwrapStringArg(obj.new_string ?? obj.newText ?? obj.Replacement ?? obj.ReplacementContent);
    if (oldText !== undefined && newText !== undefined) {
      return buildFileDiff(filePath, oldText, newText, false);
    }
    return undefined;
  }

  // Claude MultiEdit / Antigravity multi_replace_file_content
  if (lower === 'multiedit' || lower === 'multi_edit' || lower === 'multi_replace_file_content') {
    const filePath = unwrapStringArg(obj.file_path ?? obj.path ?? obj.Path ?? obj.TargetFile);
    if (!filePath) return undefined;
    const rawEdits = Array.isArray(obj.edits)
      ? obj.edits
      : Array.isArray(obj.ReplacementChunks)
        ? obj.ReplacementChunks
        : undefined;
    if (!rawEdits?.length) return undefined;
    const hunks: string[] = [];
    for (const item of rawEdits) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const oldText = unwrapStringArg(rec.old_string ?? rec.oldText ?? rec.Target ?? rec.TargetContent);
      const newText = unwrapStringArg(rec.new_string ?? rec.newText ?? rec.Replacement ?? rec.ReplacementContent);
      if (oldText !== undefined && newText !== undefined) {
        const part = buildEditHunks(oldText, newText);
        if (part) hunks.push(part);
      }
    }
    if (!hunks.length) return undefined;
    return { path: filePath, hunks: capDiffHunks(`--- a/${filePath}\n+++ b/${filePath}\n${hunks.join('\n')}`) };
  }

  // Claude Write / Pi write / Antigravity write_file / write_to_file
  if (lower === 'write' || lower === 'write_file' || lower === 'write_to_file') {
    const filePath = unwrapStringArg(obj.file_path ?? obj.path ?? obj.Path ?? obj.TargetFile);
    const content = unwrapStringArg(obj.content ?? obj.Content ?? obj.CodeContent);
    if (filePath && content !== undefined) {
      return buildFileDiff(filePath, '', content, true);
    }
    return undefined;
  }

  // Claude NotebookEdit
  if (lower === 'notebookedit' || lower === 'notebook_edit') {
    const filePath = unwrapStringArg(obj.notebook_path ?? obj.file_path ?? obj.path);
    const newSource = unwrapStringArg(obj.new_source);
    if (filePath && newSource !== undefined) {
      return buildFileDiff(filePath, '', newSource, false);
    }
  }

  return undefined;
}

function parseTime(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value;
  if (typeof value === 'string' && value) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return undefined;
}

function withTime<T extends Omit<ChatMessage, 'id'> & { id: string }>(message: T, timestamp: number | undefined): ChatMessage {
  return timestamp !== undefined ? { ...message, timestamp } : message;
}

function pushMessage(messages: ChatMessage[], message: ChatMessage): ChatMessage | undefined {
  if (!message.text.trim() && message.role !== 'tool') return undefined;
  const last = messages[messages.length - 1];
  // 同一回合連續的文字區塊合併成一個泡泡，並保留原本的 id。
  if (last && last.role === message.role && message.role === 'assistant') {
    last.text += '\n\n' + message.text;
    const end = message.endTimestamp ?? message.timestamp;
    if (end !== undefined) {
      if (last.timestamp === undefined) last.timestamp = end;
      else if (end > last.timestamp) last.endTimestamp = end;
    }
    return last;
  }
  messages.push(message);
  return message;
}

/**
 * Claude Code 會把貼上的文字包在 <pasted_content id="…"> 標籤裡。
 * 擴充功能用貼上的方式送出訊息，所以顯示前移除這些標籤。
 */
export function stripPasteTags(text: string): string {
  return text.replace(/<\/?pasted_content(?:\s+id=(?:"[^"]*"|\S+))?\s*>/g, '').trim();
}

/** 判斷使用者訊息是不是系統自動加入的內容，而不是使用者輸入的文字。 */
function isInjectedUserText(text: string): boolean {
  const start = text.trimStart();
  return (
    start.startsWith('<command-') ||
    start.startsWith('<local-command-') ||
    start.startsWith('<system-reminder>') ||
    start.startsWith('<environment_context>') ||
    start.startsWith('<user_instructions>') ||
    start.startsWith('<turn_aborted>') ||
    start.startsWith('# AGENTS.md instructions') ||
    start.startsWith('Caveat: The messages below')
  );
}

/** 從 `<command-name>/model</command-name><command-args>opus</command-args>` 取出斜線指令。 */
function slashCommand(text: string): string | null {
  const name = /<command-name>([^<]*)<\/command-name>/.exec(text)?.[1]?.trim();
  if (!name) return null;
  const args = /<command-args>([^<]*)<\/command-args>/.exec(text)?.[1]?.trim();
  return args ? `${name} ${args}` : name;
}

/** Claude Code 把專案路徑中非英數字元換成 - 當作資料夾名稱。 */
export function claudeProjectDirName(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/g, '-');
}

/** 從 Antigravity 的 `<USER_REQUEST>…</USER_REQUEST>` 取出使用者輸入的文字。 */
function extractAgyUserRequest(raw: string): string {
  const match = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(raw);
  const body = match ? match[1] : raw;
  return stripPasteTags(body);
}

export interface IncrementalTranscriptParser {
  readonly source: NativeTranscriptSource;
  feedLine(line: string): void;
  feedText(text: string): void;
  snapshot(): ParsedTranscript;
  drainDelta(): ParserDelta;
}

abstract class BaseTranscriptParser implements IncrementalTranscriptParser {
  protected messages: ChatMessage[] = [];
  protected model: string | undefined;
  protected effort: string | undefined;
  protected usage: Usage | undefined;
  protected readonly ids = new MessageIdAllocator();
  protected needsReset = false;

  private checkpointCount = 0;
  private checkpointLast: ChatMessage | undefined;
  private checkpointModel: string | undefined;
  private checkpointEffort: string | undefined;
  private checkpointUsage: Usage | undefined;
  private hasCheckpoint = false;

  readonly source: NativeTranscriptSource;

  constructor(source: NativeTranscriptSource) {
    this.source = source;
  }

  feedLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let entry: any;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      // 檔案寫到一半時最後一行可能不完整，略過即可。
      return;
    }
    this.processEntry(entry);
    this.enforceLimit();
  }

  feedText(text: string): void {
    for (const line of text.split('\n')) this.feedLine(line);
  }

  protected abstract processEntry(entry: any): void;

  protected currentUsage(): Usage | undefined {
    return this.usage;
  }

  protected enforceLimit(): void {
    if (this.messages.length > MAX_MESSAGES) {
      this.messages = this.messages.slice(-MAX_MESSAGES);
      this.needsReset = true;
    }
  }

  protected addMessage(
    role: ChatMessage['role'],
    text: string,
    options?: {
      tool?: string;
      timestamp?: number;
      endTimestamp?: number;
      nativeKey?: string;
      toolInput?: string;
      toolInputTruncated?: boolean;
      toolResult?: string;
      toolResultTruncated?: boolean;
      diff?: ChatMessage['diff'];
    },
  ): ChatMessage | undefined {
    if (!text.trim() && role !== 'tool') return undefined;
    const last = this.messages[this.messages.length - 1];
    // 連續的 assistant 訊息會合併進上一則，不消耗新的雜湊序號，確保跨重讀 id 穩定。
    if (last && last.role === 'assistant' && role === 'assistant') {
      return pushMessage(this.messages, {
        id: last.id,
        role,
        text,
        ...(options?.timestamp !== undefined ? { timestamp: options.timestamp } : {}),
        ...(options?.endTimestamp !== undefined ? { endTimestamp: options.endTimestamp } : {}),
      });
    }
    const id = this.ids.allocate(this.source, role, text, options?.nativeKey, options?.tool);
    const message: ChatMessage = withTime(
      {
        id,
        role,
        text,
        ...(options?.tool !== undefined ? { tool: options.tool } : {}),
        ...(options?.toolInput !== undefined ? { toolInput: options.toolInput } : {}),
        ...(options?.toolInputTruncated ? { toolInputTruncated: true } : {}),
        ...(options?.toolResult !== undefined ? { toolResult: options.toolResult } : {}),
        ...(options?.toolResultTruncated ? { toolResultTruncated: true } : {}),
        ...(options?.diff !== undefined ? { diff: options.diff } : {}),
        ...(options?.endTimestamp !== undefined ? { endTimestamp: options.endTimestamp } : {}),
      },
      options?.timestamp,
    );
    return pushMessage(this.messages, message);
  }

  /**
   * 將配對到的工具輸出寫入目標 tool 訊息，並套用大小截斷保護。
   * 若目標訊息早於上一筆已送出的末則（例如並行多個工具呼叫先後回傳結果），
   * 標記 needsReset 以確保增量 delta 不會漏掉前綴訊息的更新。
   */
  protected attachToolResult(target: ChatMessage | undefined, rawResult: unknown, endTs?: number): void {
    if (!target) return;
    const { text, truncated } = fullToolResult(rawResult);
    if (!text) return;
    target.toolResult = text;
    if (truncated) target.toolResultTruncated = true;
    else delete target.toolResultTruncated;
    if (endTs !== undefined && target.timestamp !== undefined && endTs > target.timestamp) {
      target.endTimestamp = endTs;
    }
    if (this.hasCheckpoint) {
      const idx = this.messages.indexOf(target);
      if (idx >= 0 && idx < this.checkpointCount - 1) {
        this.needsReset = true;
      }
    }
  }

  private recordCheckpoint(usage: Usage | undefined): void {
    this.checkpointCount = this.messages.length;
    this.checkpointLast = this.messages.length ? cloneMessage(this.messages[this.messages.length - 1]) : undefined;
    this.checkpointModel = this.model;
    this.checkpointEffort = this.effort;
    this.checkpointUsage = usage ? { ...usage } : undefined;
    this.needsReset = false;
    this.hasCheckpoint = true;
  }

  snapshot(): ParsedTranscript {
    const usage = this.currentUsage();
    this.recordCheckpoint(usage);
    return {
      messages: this.messages.map(cloneMessage),
      model: this.model,
      effort: this.effort,
      usage: usage ? { ...usage } : undefined,
    };
  }

  drainDelta(): ParserDelta {
    const usage = this.currentUsage();
    if (!this.hasCheckpoint || this.needsReset || this.messages.length < this.checkpointCount) {
      return { kind: 'reset', transcript: this.snapshot() };
    }

    let updateLast: ChatMessage | undefined;
    if (this.checkpointCount > 0) {
      const currentAtPrevLast = this.messages[this.checkpointCount - 1];
      if (!sameMessage(currentAtPrevLast, this.checkpointLast)) {
        if (currentAtPrevLast.id !== this.checkpointLast?.id) {
          return { kind: 'reset', transcript: this.snapshot() };
        }
        updateLast = cloneMessage(currentAtPrevLast);
      }
    }

    const append = this.messages.length > this.checkpointCount
      ? this.messages.slice(this.checkpointCount).map(cloneMessage)
      : undefined;

    const meta: ParsedMeta = {};
    let hasMeta = false;
    if (this.model !== this.checkpointModel) {
      meta.model = this.model;
      hasMeta = true;
    }
    if (this.effort !== this.checkpointEffort) {
      meta.effort = this.effort;
      hasMeta = true;
    }
    if (!sameUsage(usage, this.checkpointUsage)) {
      meta.usage = usage ? { ...usage } : undefined;
      hasMeta = true;
    }

    this.recordCheckpoint(usage);
    if (!updateLast && !append?.length && !hasMeta) return { kind: 'noop' };
    return {
      kind: 'patch',
      ...(append?.length ? { append } : {}),
      ...(updateLast ? { updateLast } : {}),
      ...(hasMeta ? { meta } : {}),
    };
  }
}

class ClaudeParser extends BaseTranscriptParser {
  // Claude Code 會把同一則回覆拆成多行，每行帶相同的 usage，所以依訊息 id 只算一次。
  private readonly usageById = new Map<string, any>();
  private lastUsage: any;
  private readonly toolById = new Map<string, ChatMessage>();
  /** 缺少 tool_use.id 的精簡紀錄改採 FIFO 配對。 */
  private readonly unkeyedTools: ChatMessage[] = [];

  constructor() {
    super('claude');
  }

  private pushUser(raw: string, ts?: number, nativeKey?: string): void {
    const text = stripPasteTags(raw);
    if (!text) return;
    const recent = this.messages.slice(-12).some((item) => item.role === 'user' && item.text === text);
    if (!recent) this.addMessage('user', text, { timestamp: ts, nativeKey });
  }

  protected processEntry(entry: any): void {
    if (!entry || typeof entry !== 'object' || entry.isSidechain) return;
    const ts = parseTime(entry.timestamp);
    const entryUuid = typeof entry.uuid === 'string' && entry.uuid ? entry.uuid : undefined;
    // agent 工作中送出的訊息記成 queued_command 附件，而不是一般的使用者訊息。
    if (entry.type === 'attachment' && entry.attachment?.type === 'queued_command') {
      const prompt = entry.attachment.prompt;
      const body = typeof prompt === 'string' ? prompt : Array.isArray(prompt) ? prompt.map((p: any) => p?.text ?? '').join('\n') : '';
      if (entry.attachment.commandMode === 'prompt' || entry.attachment.commandMode === undefined) {
        this.pushUser(body, ts, entryUuid ? `u:${entryUuid}` : undefined);
      }
      return;
    }
    const message = entry.message;
    if (entry.type === 'user' && message) {
      if (entry.isMeta) return;
      const content = message.content;
      if (typeof content === 'string') {
        const command = slashCommand(content);
        if (command) {
          this.addMessage('notice', command, { timestamp: ts, nativeKey: entryUuid ? `n:${entryUuid}` : undefined });
          const effortMatch = /^\/effort\s+(\S+)/.exec(command);
          if (effortMatch) this.effort = effortMatch[1];
        } else if (!isInjectedUserText(content)) {
          this.pushUser(content, ts, entryUuid ? `u:${entryUuid}` : undefined);
        }
        return;
      }
      if (Array.isArray(content)) {
        for (const part of content) {
          if (part?.type !== 'tool_result') continue;
          const useId = typeof part.tool_use_id === 'string' && part.tool_use_id ? part.tool_use_id : undefined;
          const target = useId ? this.toolById.get(useId) : this.unkeyedTools.shift();
          this.attachToolResult(target, part.content, ts);
        }
        const texts = content
          .filter((part: any) => part?.type === 'text' && typeof part.text === 'string')
          .map((part: any) => part.text as string)
          .filter((part: string) => !isInjectedUserText(part));
        if (texts.length) this.pushUser(texts.join('\n\n'), ts, entryUuid ? `u:${entryUuid}` : undefined);
        else if (ts !== undefined && this.messages.length && this.messages[this.messages.length - 1].role !== 'user') {
          const prev = this.messages[this.messages.length - 1];
          if (prev.timestamp !== undefined && ts > prev.timestamp) prev.endTimestamp = ts;
        }
      }
      return;
    }
    if (entry.type === 'assistant' && message) {
      if (typeof message.model === 'string' && message.model !== '<synthetic>') this.model = message.model;
      if (message.usage && typeof message.usage === 'object') {
        this.usageById.set(String(message.id ?? entry.uuid ?? this.usageById.size), message.usage);
        this.lastUsage = message.usage;
      }
      const msgKey = typeof message.id === 'string' && message.id ? `m:${message.id}` : entryUuid ? `a:${entryUuid}` : undefined;
      const content = Array.isArray(message.content) ? message.content : [];
      content.forEach((part: any, partIndex: number) => {
        if (part?.type === 'text' && typeof part.text === 'string') {
          this.addMessage('assistant', part.text, { timestamp: ts, nativeKey: msgKey });
        } else if (part?.type === 'tool_use') {
          const toolName = String(part.name ?? 'tool');
          const partId = typeof part.id === 'string' && part.id ? part.id : undefined;
          const toolKey = partId
            ? `t:${partId}`
            : msgKey ? `${msgKey}:t:${partIndex}` : undefined;
          const diff = extractToolDiff(toolName, part.input);
          const created = this.addMessage('tool', summarizeToolInput(part.input), {
            tool: toolName,
            timestamp: ts,
            nativeKey: toolKey,
            ...toolInputFields(part.input),
            ...(diff ? { diff } : {}),
          });
          if (created) {
            if (partId) this.toolById.set(partId, created);
            else this.unkeyedTools.push(created);
          }
        }
      });
    }
  }

  protected override currentUsage(): Usage | undefined {
    if (!this.lastUsage) return undefined;
    const sum = (u: any) =>
      (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.output_tokens ?? 0);
    return {
      contextTokens: sum(this.lastUsage),
      totalTokens: [...this.usageById.values()].reduce((total, u) => total + sum(u), 0),
      outputTokens: [...this.usageById.values()].reduce((total, u) => total + (u.output_tokens ?? 0), 0),
    };
  }
}

function codexText(content: unknown): string {
  if (!Array.isArray(content)) return '';
  return content
    .filter((part: any) => typeof part?.text === 'string')
    .map((part: any) => part.text as string)
    .join('\n\n');
}

class CodexParser extends BaseTranscriptParser {
  private readonly toolByCallId = new Map<string, ChatMessage>();

  constructor() {
    super('codex');
  }

  protected processEntry(entry: any): void {
    if (!entry || typeof entry !== 'object') return;
    const payload = entry.payload ?? {};
    if (entry.type === 'event_msg' && payload.type === 'token_count') {
      const info = payload.info;
      const primary = payload.rate_limits?.primary;
      const resetsAt = typeof primary?.resets_at === 'number' ? primary.resets_at : this.usage?.rateLimitResetsAt;
      this.usage = {
        contextTokens: info?.last_token_usage?.total_tokens ?? this.usage?.contextTokens,
        contextWindow: info?.model_context_window ?? this.usage?.contextWindow,
        totalTokens: info?.total_token_usage?.total_tokens ?? this.usage?.totalTokens,
        outputTokens: info?.total_token_usage?.output_tokens ?? this.usage?.outputTokens,
        rateLimitPercent: typeof primary?.used_percent === 'number' ? primary.used_percent : this.usage?.rateLimitPercent,
        rateLimitWindowMinutes: primary?.window_minutes ?? this.usage?.rateLimitWindowMinutes,
        ...(resetsAt !== undefined ? { rateLimitResetsAt: resetsAt } : {}),
        ...(payload.rate_limits?.secondary?.used_percent !== undefined
          ? {
              secondaryPercent: payload.rate_limits.secondary.used_percent,
              secondaryWindowMinutes: payload.rate_limits.secondary.window_minutes,
              secondaryResetsAt: payload.rate_limits.secondary.resets_at,
            }
          : {}),
      };
      return;
    }
    if (entry.type === 'turn_context') {
      if (typeof payload.model === 'string') this.model = payload.model;
      const nextEffort = payload.effort ?? payload.collaboration_mode?.settings?.reasoning_effort;
      if (typeof nextEffort === 'string') this.effort = nextEffort;
      return;
    }
    if (entry.type !== 'response_item') return;
    const ts = parseTime(entry.timestamp);
    const callId = typeof payload.call_id === 'string' && payload.call_id ? payload.call_id : undefined;
    const nativeId = callId ?? (typeof payload.id === 'string' && payload.id ? payload.id : undefined);
    if (payload.type === 'message') {
      const body = codexText(payload.content);
      if (payload.role === 'user') {
        if (!isInjectedUserText(body)) this.addMessage('user', body, { timestamp: ts, nativeKey: nativeId ? `u:${nativeId}` : undefined });
      } else if (payload.role === 'assistant') {
        this.addMessage('assistant', body, { timestamp: ts, nativeKey: nativeId ? `a:${nativeId}` : undefined });
      }
      return;
    }
    if (payload.type === 'function_call' || payload.type === 'custom_tool_call' || payload.type === 'local_shell_call') {
      const toolName = String(payload.name ?? 'shell');
      const input = payload.arguments ?? payload.input ?? payload.action;
      const diff = extractToolDiff(toolName, input);
      const created = this.addMessage('tool', summarizeToolInput(input), {
        tool: toolName,
        timestamp: ts,
        nativeKey: nativeId ? `t:${nativeId}` : undefined,
        ...toolInputFields(input),
        ...(diff ? { diff } : {}),
      });
      if (created && callId) this.toolByCallId.set(callId, created);
      return;
    }
    if (
      payload.type === 'function_call_output'
      || payload.type === 'custom_tool_call_output'
      || payload.type === 'local_shell_call_output'
    ) {
      const target = callId ? this.toolByCallId.get(callId) : undefined;
      this.attachToolResult(target, payload.output, ts);
      if (ts !== undefined && this.messages.length && this.messages[this.messages.length - 1].role !== 'user') {
        const prev = this.messages[this.messages.length - 1];
        if (prev.timestamp !== undefined && ts > prev.timestamp) prev.endTimestamp = ts;
      }
      return;
    }
    if (ts !== undefined && this.messages.length && this.messages[this.messages.length - 1].role !== 'user') {
      const prev = this.messages[this.messages.length - 1];
      if (prev.timestamp !== undefined && ts > prev.timestamp) prev.endTimestamp = ts;
    }
  }
}

class AgyParser extends BaseTranscriptParser {
  private contextTokens = 0;
  private totalTokens = 0;
  private outputTokens = 0;
  private hasUsage = false;
  private readonly toolById = new Map<string, ChatMessage>();
  /** Antigravity 的 tool_calls 後續會依序產生對應的 MODEL/GENERIC 步驟，採 FIFO 配對。 */
  private readonly pendingTools: ChatMessage[] = [];

  constructor() {
    super('agy');
  }

  protected processEntry(entry: any): void {
    if (!entry || typeof entry !== 'object') return;
    const ts = parseTime(entry.created_at ?? entry.completed_at);
    const endTs = parseTime(entry.completed_at);
    const stepKey = typeof entry.step_index === 'number' && Number.isFinite(entry.step_index) ? `s${entry.step_index}` : undefined;
    if (entry.source === 'USER_EXPLICIT' && entry.type === 'USER_INPUT' && typeof entry.content === 'string') {
      this.pendingTools.length = 0;
      const body = extractAgyUserRequest(entry.content);
      if (body && !isInjectedUserText(body)) {
        this.addMessage('user', body, { timestamp: ts, nativeKey: stepKey ? `${stepKey}:u` : undefined });
      }
      return;
    }
    if (entry.source === 'MODEL' && entry.type === 'PLANNER_RESPONSE') {
      this.pendingTools.length = 0;
      if (typeof entry.model === 'string' && entry.model) {
        this.model = entry.model;
        const effortMatch = /-(low|medium|high|xhigh|max)$/i.exec(entry.model);
        if (effortMatch) this.effort = effortMatch[1].toLowerCase();
      }
      const inTok = typeof entry.input_tokens === 'number' ? entry.input_tokens : 0;
      const cacheTok = typeof entry.cache_read_tokens === 'number' ? entry.cache_read_tokens : 0;
      const outTok = typeof entry.output_tokens === 'number' ? entry.output_tokens : 0;
      if (inTok || cacheTok || outTok) {
        this.hasUsage = true;
        this.contextTokens = inTok + cacheTok + outTok;
        this.totalTokens += this.contextTokens;
        this.outputTokens += outTok;
      }
      if (Array.isArray(entry.tool_calls)) {
        entry.tool_calls.forEach((call: any, callIdx: number) => {
          if (!call || typeof call !== 'object') return;
          const toolName = String(call.name ?? 'tool');
          const callId = typeof call.id === 'string' && call.id ? call.id : undefined;
          const toolKey = callId
            ? `t:${callId}`
            : stepKey ? `${stepKey}:t:${callIdx}` : undefined;
          const rawInput = call.args ?? call.input;
          const diff = extractToolDiff(toolName, rawInput);
          const created = this.addMessage('tool', summarizeToolInput(rawInput), {
            tool: toolName,
            timestamp: ts,
            endTimestamp: endTs && ts && endTs > ts ? endTs : undefined,
            nativeKey: toolKey,
            ...toolInputFields(rawInput),
            ...(diff ? { diff } : {}),
          });
          if (created) {
            if (callId) this.toolById.set(callId, created);
            this.pendingTools.push(created);
          }
        });
      }
      if (typeof entry.content === 'string' && entry.content.trim()) {
        this.addMessage('assistant', entry.content, {
          timestamp: ts,
          endTimestamp: endTs && ts && endTs > ts ? endTs : undefined,
          nativeKey: stepKey ? `${stepKey}:a` : undefined,
        });
      }
      return;
    }
    if (entry.source === 'MODEL' && (entry.type === 'GENERIC' || entry.type === 'TOOL_RESULT') && entry.content != null) {
      const refId = typeof entry.tool_call_id === 'string' && entry.tool_call_id
        ? entry.tool_call_id
        : typeof entry.call_id === 'string' && entry.call_id ? entry.call_id : undefined;
      let target: ChatMessage | undefined;
      if (refId) {
        target = this.toolById.get(refId);
        if (target) {
          const idx = this.pendingTools.indexOf(target);
          if (idx >= 0) this.pendingTools.splice(idx, 1);
        }
      } else {
        target = this.pendingTools.shift();
      }
      this.attachToolResult(target, entry.content, endTs ?? ts);
    }
    if (ts !== undefined && this.messages.length && this.messages[this.messages.length - 1].role !== 'user') {
      const prev = this.messages[this.messages.length - 1];
      const latest = endTs ?? ts;
      if (prev.timestamp !== undefined && latest > prev.timestamp) prev.endTimestamp = latest;
    }
  }

  protected override currentUsage(): Usage | undefined {
    if (!this.hasUsage) return undefined;
    return {
      contextTokens: this.contextTokens,
      contextWindow: 1_000_000,
      totalTokens: this.totalTokens,
      outputTokens: this.outputTokens,
    };
  }
}

/**
 * Pi 的 session 是一棵樹（每筆紀錄有 parentId）。/tree 切換分支後，
 * 最後一筆紀錄是目前的葉節點，所以從葉節點往回走，只顯示目前分支。
 * 增量模式：若新紀錄沿用目前葉節點（parentId === leafId）直接增量附加；
 * 若偵測到分支切換，從已記錄的樹狀節點重建目前分支並標記 reset。
 */
class PiParser extends BaseTranscriptParser {
  private readonly entries: any[] = [];
  private readonly byId = new Map<string, any>();
  private readonly toolByCallId = new Map<string, ChatMessage>();
  private leafId: string | null = null;
  private totalTokens = 0;
  private outputTokens = 0;

  constructor() {
    super('pi');
  }

  protected processEntry(entry: any): void {
    if (!entry || typeof entry !== 'object' || entry.type === 'session') return;
    this.entries.push(entry);
    if (typeof entry.id === 'string') this.byId.set(entry.id, entry);

    const parentId = typeof entry.parentId === 'string' ? entry.parentId : null;
    const isLinearAppend = this.entries.length === 1 || (this.leafId !== null && parentId === this.leafId);
    this.leafId = typeof entry.id === 'string' ? entry.id : null;
    if (isLinearAppend) {
      this.applyBranchEntry(entry);
    } else {
      this.rebuildBranch();
    }
  }

  private rebuildBranch(): void {
    const branch: any[] = [];
    const visited = new Set<string>();
    for (
      let entry = this.entries[this.entries.length - 1];
      entry;
      entry = typeof entry.parentId === 'string' ? this.byId.get(entry.parentId) : undefined
    ) {
      if (typeof entry.id === 'string') {
        if (visited.has(entry.id)) break;
        visited.add(entry.id);
      }
      branch.push(entry);
    }
    branch.reverse();

    this.messages = [];
    this.model = undefined;
    this.effort = undefined;
    this.usage = undefined;
    this.totalTokens = 0;
    this.outputTokens = 0;
    this.toolByCallId.clear();
    this.ids.reset();
    for (const entry of branch) this.applyBranchEntry(entry);
    this.needsReset = true;
  }

  private applyBranchEntry(entry: any): void {
    const ts = parseTime(entry.timestamp);
    const entryId = typeof entry.id === 'string' && entry.id ? entry.id : undefined;
    if (entry.type === 'model_change') {
      if (typeof entry.modelId === 'string' && entry.modelId) {
        this.model = entry.provider ? `${entry.provider}/${entry.modelId}` : entry.modelId;
      }
      return;
    }
    if (entry.type === 'thinking_level_change') {
      if (typeof entry.thinkingLevel === 'string' && entry.thinkingLevel) this.effort = entry.thinkingLevel;
      return;
    }
    if (entry.type !== 'message') return;
    const message = entry.message ?? {};
    const content = typeof message.content === 'string'
      ? [{ type: 'text', text: message.content }]
      : Array.isArray(message.content) ? message.content : [];
    if (message.role === 'toolResult') {
      const callId = typeof message.toolCallId === 'string' && message.toolCallId ? message.toolCallId : undefined;
      const target = callId ? this.toolByCallId.get(callId) : undefined;
      this.attachToolResult(target, message.content, ts);
      return;
    }
    if (message.role === 'user') {
      const texts = content
        .filter((part: any) => part?.type === 'text' && typeof part.text === 'string')
        .map((part: any) => stripPasteTags(part.text as string))
        .filter((part: string) => part && !isInjectedUserText(part));
      if (texts.length) this.addMessage('user', texts.join('\n\n'), { timestamp: ts, nativeKey: entryId ? `u:${entryId}` : undefined });
      return;
    }
    if (message.role !== 'assistant') return;
    if (typeof message.model === 'string' && message.model) {
      this.model = message.provider ? `${message.provider}/${message.model}` : message.model;
    }
    const u = message.usage;
    if (u && typeof u === 'object') {
      const step = typeof u.totalTokens === 'number'
        ? u.totalTokens
        : (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0) + (u.output ?? 0);
      if (step > 0) {
        this.totalTokens += step;
        this.outputTokens += typeof u.output === 'number' ? u.output : 0;
        this.usage = { contextTokens: step, totalTokens: this.totalTokens, outputTokens: this.outputTokens };
      }
    }
    content.forEach((part: any, partIdx: number) => {
      if (part?.type === 'text' && typeof part.text === 'string') {
        this.addMessage('assistant', part.text.trim(), { timestamp: ts, nativeKey: entryId ? `a:${entryId}` : undefined });
      } else if (part?.type === 'toolCall') {
        const toolName = String(part.name ?? 'tool');
        const callId = typeof part.id === 'string' && part.id ? part.id : undefined;
        const toolKey = callId
          ? `t:${callId}`
          : entryId ? `t:${entryId}:${partIdx}` : undefined;
        const diff = extractToolDiff(toolName, part.arguments);
        const created = this.addMessage('tool', summarizeToolInput(part.arguments), {
          tool: toolName,
          timestamp: ts,
          nativeKey: toolKey,
          ...toolInputFields(part.arguments),
          ...(diff ? { diff } : {}),
        });
        if (created && callId) this.toolByCallId.set(callId, created);
      }
    });
  }
}

export function createTranscriptParser(source: NativeTranscriptSource): IncrementalTranscriptParser {
  switch (source) {
    case 'claude': return new ClaudeParser();
    case 'codex': return new CodexParser();
    case 'agy': return new AgyParser();
    case 'pi': return new PiParser();
  }
}

export function parseClaude(text: string): ParsedTranscript {
  const parser = new ClaudeParser();
  parser.feedText(text);
  return parser.snapshot();
}

export function parseCodex(text: string): ParsedTranscript {
  const parser = new CodexParser();
  parser.feedText(text);
  return parser.snapshot();
}

export function parseAgy(text: string): ParsedTranscript {
  const parser = new AgyParser();
  parser.feedText(text);
  return parser.snapshot();
}

export function parsePi(text: string): ParsedTranscript {
  const parser = new PiParser();
  parser.feedText(text);
  return parser.snapshot();
}
