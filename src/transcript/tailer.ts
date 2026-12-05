import * as fs from 'node:fs/promises';
import type { ChatMessage, Usage } from '../shared';
import {
  createTranscriptParser,
  type IncrementalTranscriptParser,
  type NativeTranscriptSource,
  type ParsedMeta,
  type ParsedTranscript,
  type ParserDelta,
} from './parse';

interface TailerState {
  file: string;
  source: NativeTranscriptSource;
  offset: number;
  mtimeMs: number;
  parser: IncrementalTranscriptParser;
  lastSnapshot: ParsedTranscript;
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

function cloneSnapshot(snapshot: ParsedTranscript): ParsedTranscript {
  return {
    messages: snapshot.messages.map((item) => ({ ...item })),
    model: snapshot.model,
    effort: snapshot.effort,
    usage: snapshot.usage ? { ...snapshot.usage } : undefined,
  };
}

/**
 * 以「最後送達 webview 的基準快照（baseline）」與最新快照（next）計算精確差量。
 * 若前綴訊息變動、長度縮短或末則 id 不符，回傳 reset 要求重送完整快照。
 */
export function diffParsedTranscript(baseline: ParsedTranscript, next: ParsedTranscript): ParserDelta {
  const baseLen = baseline.messages.length;
  if (next.messages.length < baseLen) {
    return { kind: 'reset', transcript: cloneSnapshot(next) };
  }
  for (let i = 0; i < baseLen - 1; i++) {
    if (!sameMessage(baseline.messages[i], next.messages[i])) {
      return { kind: 'reset', transcript: cloneSnapshot(next) };
    }
  }
  let updateLast: ChatMessage | undefined;
  if (baseLen > 0) {
    const baseLast = baseline.messages[baseLen - 1];
    const nextAtBaseLast = next.messages[baseLen - 1];
    if (nextAtBaseLast.id !== baseLast.id) {
      return { kind: 'reset', transcript: cloneSnapshot(next) };
    }
    if (!sameMessage(baseLast, nextAtBaseLast)) {
      updateLast = { ...nextAtBaseLast };
    }
  }

  const append = next.messages.length > baseLen
    ? next.messages.slice(baseLen).map((item) => ({ ...item }))
    : undefined;

  const meta: ParsedMeta = {};
  let hasMeta = false;
  if (next.model !== baseline.model) {
    meta.model = next.model;
    hasMeta = true;
  }
  if (next.effort !== baseline.effort) {
    meta.effort = next.effort;
    hasMeta = true;
  }
  if (!sameUsage(next.usage, baseline.usage)) {
    meta.usage = next.usage ? { ...next.usage } : undefined;
    hasMeta = true;
  }

  if (!updateLast && !append?.length && !hasMeta) return { kind: 'noop' };
  return {
    kind: 'patch',
    ...(append?.length ? { append } : {}),
    ...(updateLast ? { updateLast } : {}),
    ...(hasMeta ? { meta } : {}),
  };
}

/** 從檔案指定 byte offset 讀出最多 length 個位元組，避免全檔重讀。 */
async function readBytesFrom(file: string, offset: number, length: number): Promise<Buffer> {
  if (length <= 0) return Buffer.alloc(0);
  const handle = await fs.open(file, 'r');
  try {
    const buffer = Buffer.allocUnsafe(length);
    let filled = 0;
    while (filled < length) {
      const { bytesRead } = await handle.read(buffer, filled, length - filled, offset + filled);
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    return filled === length ? buffer : buffer.subarray(0, filled);
  } finally {
    await handle.close();
  }
}

/**
 * 將新讀出的位元組餵給增量解析器，並回傳實際已安全消費的 byte 數。
 * 遇到沒有換行結尾且 JSON 尚未寫完的最後一行時，不推進該段 offset，留待下次補齊重讀，
 * 同時避免切斷多字節 UTF-8 字元。
 */
function feedCompleteBytes(parser: IncrementalTranscriptParser, chunk: Buffer): number {
  if (chunk.length === 0) return 0;
  const lastNewline = chunk.lastIndexOf(0x0a);
  if (lastNewline >= 0) {
    const complete = chunk.subarray(0, lastNewline + 1).toString('utf8');
    parser.feedText(complete);
  }
  const trailingStart = lastNewline + 1;
  if (trailingStart >= chunk.length) return chunk.length;

  const trailing = chunk.subarray(trailingStart).toString('utf8');
  if (!trailing.trim()) return chunk.length;

  try {
    JSON.parse(trailing.trim());
  } catch {
    // 最後一行尚未寫完（或 UTF-8 字元被切半），保留位元組待下次讀取。
    return trailingStart;
  }
  parser.feedLine(trailing);
  return chunk.length;
}

/**
 * 維護每個 pane 的原生 JSONL 檔案 byte offset 與增量解析器狀態（專供 webview 串流通道使用）。
 * - readFull()：pane 首次開啟或檔案截斷／更換時建立快照並初始化 offset。
 * - readDelta()：檔案追加時只以 fs.open/read 讀取新增區段；若提供 baseline（最後送達 webview 的快照），
 *   一律以 baseline 計算差量，避免任何旁路讀取或未送達狀態吞掉增量。
 */
export class TranscriptTailer {
  private readonly states = new Map<string, TailerState>();

  activeFile(paneId: string): string | undefined {
    return this.states.get(paneId)?.file;
  }

  clear(paneId?: string): void {
    if (paneId === undefined) this.states.clear();
    else this.states.delete(paneId);
  }

  async readFull(paneId: string, source: NativeTranscriptSource, file: string): Promise<ParsedTranscript> {
    const stat = await fs.stat(file);
    const existing = this.states.get(paneId);
    if (
      existing
      && existing.file === file
      && existing.source === source
      && existing.offset === stat.size
      && existing.mtimeMs === stat.mtimeMs
    ) {
      return cloneSnapshot(existing.lastSnapshot);
    }

    const parser = createTranscriptParser(source);
    const chunk = await readBytesFrom(file, 0, stat.size);
    const consumed = feedCompleteBytes(parser, chunk);
    const snapshot = parser.snapshot();
    this.states.set(paneId, {
      file,
      source,
      offset: consumed,
      mtimeMs: stat.mtimeMs,
      parser,
      lastSnapshot: snapshot,
    });
    return cloneSnapshot(snapshot);
  }

  async readDelta(
    paneId: string,
    source: NativeTranscriptSource,
    file: string,
    baseline?: ParsedTranscript,
  ): Promise<ParserDelta> {
    const stat = await fs.stat(file);
    const state = this.states.get(paneId);
    if (!state || state.file !== file || state.source !== source || stat.size < state.offset) {
      const transcript = await this.readFull(paneId, source, file);
      if (baseline && state?.file === file && state?.source === source && stat.size >= state.offset) {
        return diffParsedTranscript(baseline, transcript);
      }
      if (!state && baseline) {
        return diffParsedTranscript(baseline, transcript);
      }
      return { kind: 'reset', transcript };
    }

    if (stat.size === state.offset) {
      state.mtimeMs = stat.mtimeMs;
      return baseline ? diffParsedTranscript(baseline, state.lastSnapshot) : { kind: 'noop' };
    }

    const chunk = await readBytesFrom(file, state.offset, stat.size - state.offset);
    const consumed = feedCompleteBytes(state.parser, chunk);
    state.offset += consumed;
    state.mtimeMs = stat.mtimeMs;
    const delta = state.parser.drainDelta();
    if (delta.kind === 'reset') {
      state.lastSnapshot = delta.transcript;
      return baseline ? diffParsedTranscript(baseline, state.lastSnapshot) : delta;
    }
    if (delta.kind === 'patch') {
      const messages = state.lastSnapshot.messages.slice();
      if (delta.updateLast && messages.length > 0) {
        messages[messages.length - 1] = { ...delta.updateLast };
      }
      if (delta.append?.length) {
        messages.push(...delta.append.map((item) => ({ ...item })));
      }
      state.lastSnapshot = {
        messages,
        model: delta.meta && 'model' in delta.meta ? delta.meta.model : state.lastSnapshot.model,
        effort: delta.meta && 'effort' in delta.meta ? delta.meta.effort : state.lastSnapshot.effort,
        usage: delta.meta && 'usage' in delta.meta
          ? (delta.meta.usage ? { ...delta.meta.usage } : undefined)
          : state.lastSnapshot.usage,
      };
    }
    return baseline ? diffParsedTranscript(baseline, state.lastSnapshot) : delta;
  }
}
