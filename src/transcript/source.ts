import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { PaneInfo } from '../herdr/types';
import type { ChatMessage, Transcript, Usage } from '../shared';
import {
  claudeProjectDirName,
  parseAgy,
  parseClaude,
  parseCodex,
  parsePi,
  type NativeTranscriptSource,
  type ParsedMeta,
  type ParsedTranscript,
} from './parse';
import { TranscriptTailer } from './tailer';
import { readStatus } from '../claudeUsage';

interface ReadCacheEntry {
  file: string;
  source: NativeTranscriptSource;
  mtimeMs: number;
  size: number;
  parsed: ParsedTranscript;
}

function parseBySource(source: NativeTranscriptSource, raw: string): ParsedTranscript {
  switch (source) {
    case 'claude': return parseClaude(raw);
    case 'codex': return parseCodex(raw);
    case 'agy': return parseAgy(raw);
    case 'pi': return parsePi(raw);
  }
}

export type SourceDelta =
  | { kind: 'noop' }
  | { kind: 'reset'; transcript: Transcript }
  | { kind: 'patch'; paneId: string; append?: ChatMessage[]; updateLast?: ChatMessage; meta?: ParsedMeta };

interface TranscriptTerminal {
  readScreen(paneId: string, lines?: number): Promise<string>;
  foregroundPid(paneId: string): Promise<number | undefined>;
}

/**
 * 依照 pane 的 agent 種類讀取對話紀錄。
 * - read()：旁路／一次性讀取（交接檢查點、模型切換、匯出等），使用獨立快取，不推進 webview 串流游標。
 * - readStreamSnapshot() / readDelta()：專供 webview 對話串流使用，以最後送達的基準快照計算增量。
 */
export class TranscriptSource {
  private readonly tailer = new TranscriptTailer();
  /** 已綁定到某個 pane 的原生檔案，避免兩個同目錄的 pane 共用同一份對話。 */
  private readonly boundFiles = new Map<string, string>();
  private readonly readCache = new Map<string, ReadCacheEntry>();
  private readonly terminalCache = new Map<string, string>();
  private readonly claudeStatusKey = new Map<string, string>();
  private readonly terminal: TranscriptTerminal;
  private readonly terminalLines: () => number;

  constructor(
    terminal: TranscriptTerminal,
    terminalLines: () => number,
  ) {
    this.terminal = terminal;
    this.terminalLines = terminalLines;
  }

  activeFile(paneId: string): string | undefined {
    return this.tailer.activeFile(paneId);
  }

  clear(paneId?: string): void {
    this.tailer.clear(paneId);
    if (paneId === undefined) {
      this.readCache.clear();
      this.terminalCache.clear();
      this.claudeStatusKey.clear();
    } else {
      this.readCache.delete(paneId);
      this.terminalCache.delete(paneId);
      this.claudeStatusKey.delete(paneId);
    }
  }

  /**
   * 旁路全量讀取（不推進 webview 串流 tailer 游標）。
   * 供交接檢查點、模型／effort 切換檢查、匯出對話等非串流路徑使用。
   */
  async read(pane: PaneInfo, includeHistory = false): Promise<Transcript> {
    try {
      const target = await this.resolveNativeFile(pane);
      if (target) {
        const parsed = await this.readCachedFile(pane.pane_id, target.source, target.file);
        const transcript: Transcript = { paneId: pane.pane_id, source: target.source, ...parsed };
        return target.source === 'claude' ? this.withClaudeStatus(pane, transcript, false) : transcript;
      }
    } catch {
      // 讀不到原生紀錄時改用終端機文字。
    }
    this.readCache.delete(pane.pane_id);
    return this.fromTerminal(pane, includeHistory, false);
  }

  /**
   * Webview 串流初始化／重置快照：同步初始化 tailer byte offset 並回傳完整 Transcript。
   */
  async readStreamSnapshot(pane: PaneInfo): Promise<Transcript> {
    try {
      const target = await this.resolveNativeFile(pane);
      if (target) {
        this.terminalCache.delete(pane.pane_id);
        const parsed = await this.tailer.readFull(pane.pane_id, target.source, target.file);
        const transcript: Transcript = { paneId: pane.pane_id, source: target.source, ...parsed };
        return target.source === 'claude' ? this.withClaudeStatus(pane, transcript, true) : transcript;
      }
    } catch {
      // 讀不到原生紀錄時改用終端機文字。
    }
    this.tailer.clear(pane.pane_id);
    this.claudeStatusKey.delete(pane.pane_id);
    return this.fromTerminal(pane, false, true);
  }

  /**
   * 增量讀取：僅從上次 offset 讀取原生 JSONL 追加的區段，並以 baseline（最後送達 webview 的快照）為準計算差量。
   * 檔案更換、截斷、Pi 切換分支或原生/終端來源切換時回傳 reset，由呼叫端重送全量快照。
   */
  async readDelta(pane: PaneInfo, baseline?: Transcript): Promise<SourceDelta> {
    try {
      const target = await this.resolveNativeFile(pane);
      if (target) {
        const wasTerminal = baseline ? baseline.source === 'terminal' : this.terminalCache.has(pane.pane_id);
        this.terminalCache.delete(pane.pane_id);
        const parsedBaseline: ParsedTranscript | undefined = baseline && baseline.source === target.source
          ? { messages: baseline.messages, model: baseline.model, effort: baseline.effort, usage: baseline.usage }
          : undefined;
        const delta = await this.tailer.readDelta(pane.pane_id, target.source, target.file, parsedBaseline);
        if (wasTerminal || delta.kind === 'reset') {
          const parsed = delta.kind === 'reset'
            ? delta.transcript
            : await this.tailer.readFull(pane.pane_id, target.source, target.file);
          const base: Transcript = { paneId: pane.pane_id, source: target.source, ...parsed };
          const transcript = target.source === 'claude' ? await this.withClaudeStatus(pane, base, true) : base;
          return { kind: 'reset', transcript };
        }

        let meta: ParsedMeta | undefined = delta.kind === 'patch' && delta.meta ? { ...delta.meta } : undefined;
        if (target.source === 'claude') {
          const statusUsage = await this.readClaudeStatusOverlay(pane);
          const nextStatusKey = statusUsage ? JSON.stringify(statusUsage) : '';
          const statusChanged = nextStatusKey !== (this.claudeStatusKey.get(pane.pane_id) ?? '');
          if (statusChanged) this.claudeStatusKey.set(pane.pane_id, nextStatusKey);
          if (statusUsage && (statusChanged || meta?.usage)) {
            const baseUsage = meta?.usage ?? (await this.tailer.readFull(pane.pane_id, target.source, target.file)).usage;
            meta = { ...(meta ?? {}), usage: { ...(baseUsage ?? {}), ...statusUsage } };
          }
        }

        if (delta.kind === 'noop' && !meta) return { kind: 'noop' };
        return {
          kind: 'patch',
          paneId: pane.pane_id,
          ...(delta.kind === 'patch' && delta.append?.length ? { append: delta.append } : {}),
          ...(delta.kind === 'patch' && delta.updateLast ? { updateLast: delta.updateLast } : {}),
          ...(meta ? { meta } : {}),
        };
      }
    } catch {
      // 讀不到原生紀錄時改用終端機文字。
    }

    const hadNative = baseline ? baseline.source !== 'terminal' : Boolean(this.tailer.activeFile(pane.pane_id));
    this.tailer.clear(pane.pane_id);
    this.claudeStatusKey.delete(pane.pane_id);
    const transcript = await this.fromTerminal(pane, false, true);
    const text = transcript.messages[0]?.text ?? '';
    const prevText = baseline?.source === 'terminal' ? (baseline.messages[0]?.text ?? '') : this.terminalCache.get(pane.pane_id);
    if (!hadNative && prevText === text) return { kind: 'noop' };
    this.terminalCache.set(pane.pane_id, text);
    return { kind: 'reset', transcript };
  }

  private async readCachedFile(paneId: string, source: NativeTranscriptSource, file: string): Promise<ParsedTranscript> {
    const stat = await fs.stat(file);
    let entry = this.readCache.get(paneId);
    if (!entry || entry.file !== file || entry.source !== source || entry.mtimeMs !== stat.mtimeMs || entry.size !== stat.size) {
      const raw = await fs.readFile(file, 'utf8');
      const parsed = parseBySource(source, raw);
      entry = { file, source, mtimeMs: stat.mtimeMs, size: stat.size, parsed };
      this.readCache.set(paneId, entry);
    }
    return {
      messages: entry.parsed.messages.map((item) => ({ ...item })),
      model: entry.parsed.model,
      effort: entry.parsed.effort,
      usage: entry.parsed.usage ? { ...entry.parsed.usage } : undefined,
    };
  }

  private async resolveNativeFile(pane: PaneInfo): Promise<{ source: NativeTranscriptSource; file: string } | null> {
    const kind = pane.agent ?? null;
    if (kind === 'claude') {
      const file = await this.findClaudeFile(pane);
      return file ? { source: 'claude', file } : null;
    }
    if (kind === 'codex') {
      const file = await this.findCodexFile(pane);
      return file ? { source: 'codex', file } : null;
    }
    if (kind === 'agy') {
      const file = await this.findAgyFile(pane);
      return file ? { source: 'agy', file } : null;
    }
    if (kind === 'pi') {
      const file = await this.findPiFile(pane);
      return file ? { source: 'pi', file } : null;
    }
    return null;
  }

  private async readClaudeStatusOverlay(pane: PaneInfo): Promise<Partial<Usage> | null> {
    const sessionId = pane.agent_session?.kind === 'id' ? pane.agent_session.value : undefined;
    const status = sessionId ? await readStatus(sessionId) : null;
    if (!status) return null;
    const overlay: Partial<Usage> = {};
    if (status.fiveHour) {
      overlay.rateLimitPercent = status.fiveHour.usedPercent;
      overlay.rateLimitWindowMinutes = 300;
      overlay.rateLimitResetsAt = status.fiveHour.resetsAt;
    }
    if (status.sevenDay) {
      overlay.secondaryPercent = status.sevenDay.usedPercent;
      overlay.secondaryWindowMinutes = 10080;
      overlay.secondaryResetsAt = status.sevenDay.resetsAt;
    }
    if (status.contextWindow) overlay.contextWindow = status.contextWindow;
    return overlay;
  }

  /** 加上 statusline 腳本保存的方案用量（5 小時、7 天）與上下文上限。 */
  private async withClaudeStatus(pane: PaneInfo, transcript: Transcript, updateStreamKey: boolean): Promise<Transcript> {
    const overlay = await this.readClaudeStatusOverlay(pane);
    if (updateStreamKey) this.claudeStatusKey.set(pane.pane_id, overlay ? JSON.stringify(overlay) : '');
    if (!overlay) return transcript;
    return { ...transcript, usage: { ...(transcript.usage ?? {}), ...overlay } };
  }

  private async fromTerminal(pane: PaneInfo, includeHistory: boolean, updateStreamCache: boolean): Promise<Transcript> {
    const text = (await this.terminal.readScreen(pane.pane_id, includeHistory ? this.terminalLines() : 0)).replace(/\s+$/, '');
    if (updateStreamCache) this.terminalCache.set(pane.pane_id, text);
    return {
      paneId: pane.pane_id,
      source: 'terminal',
      messages: [{ id: `terminal:${pane.pane_id}`, role: 'terminal', text }],
    };
  }

  private async findClaudeFile(pane: PaneInfo): Promise<string | null> {
    const session = pane.agent_session;
    if (!session) return null;
    if (session.kind === 'path') return session.value;
    if (session.transcript_path && await exists(session.transcript_path)) return session.transcript_path;
    const root = path.join(os.homedir(), '.claude', 'projects');
    const name = `${session.value}.jsonl`;
    for (const cwd of [pane.cwd, pane.foreground_cwd]) {
      if (!cwd) continue;
      const candidate = path.join(root, claudeProjectDirName(cwd), name);
      if (await exists(candidate)) return candidate;
    }
    // 對話途中切換過目錄時，紀錄可能放在別的專案資料夾。
    for (const dir of await fs.readdir(root).catch(() => [] as string[])) {
      const candidate = path.join(root, dir, name);
      if (await exists(candidate)) return candidate;
    }
    return null;
  }

  private async findCodexFile(pane: PaneInfo): Promise<string | null> {
    const session = pane.agent_session;
    if (session?.kind === 'path') return session.value;
    const files = await recentCodexFiles();
    if (session?.kind === 'id' && session.value) {
      if (session.transcript_path && await exists(session.transcript_path)) return session.transcript_path;
      for (const file of files) {
        if (!path.basename(file).endsWith(`-${session.value}.jsonl`)) continue;
        if (await codexSessionId(file) === session.value) return file;
      }
      return null;
    }
    // 沒有 SessionStart 紀錄時（例如剛開的新 session），用工作目錄與建立時間比對
    // 最近的 rollout，才不會退回終端機畫面。oldestFirst 由新到舊掃描，取第一個符合的。
    const cwds = [pane.cwd, pane.foreground_cwd].filter((cwd): cwd is string => Boolean(cwd));
    // 沒有建立時間就無法判斷哪一份 rollout 屬於這個 pane，寧可顯示終端機也不要猜錯。
    const created = pane.created_ms;
    if (!cwds.length || !created) return null;
    const taken = new Set([...this.boundFiles].filter(([paneId]) => paneId !== pane.pane_id).map(([, file]) => file));
    for (const file of files) {
      if (taken.has(file)) continue;
      const meta = await codexSessionMeta(file);
      if (!meta) continue;
      if (!cwds.some((cwd) => samePath(cwd, meta.cwd))) continue;
      // rollout 必須在這個 pane 建立之後才寫入（容許 10 秒時鐘誤差）。
      if (meta.mtimeMs + 10_000 < created) continue;
      this.boundFiles.set(pane.pane_id, file);
      return file;
    }
    return null;
  }

  private async findAgyFile(pane: PaneInfo): Promise<string | null> {
    const session = pane.agent_session;
    if (!session) return null;
    if (session.kind === 'path') return session.value;
    const logsDir = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'brain', session.value, '.system_generated', 'logs');
    for (const name of ['transcript_full.jsonl', 'transcript.jsonl']) {
      const candidate = path.join(logsDir, name);
      if (await exists(candidate)) return candidate;
    }
    return null;
  }

  /** 以啟動時指定的 session ID 找 Pi 紀錄：<session 資料夾>/--<cwd>--/<時間>_<ID>.jsonl。 */
  private async findPiFile(pane: PaneInfo): Promise<string | null> {
    const session = pane.agent_session;
    if (session?.kind === 'path') return session.value;
    if (session?.kind !== 'id' || !/^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(session.value)) return null;
    const suffix = `_${session.value}.jsonl`;
    const root = piSessionRoot();
    const preferred = [pane.cwd, pane.foreground_cwd].filter((cwd): cwd is string => Boolean(cwd)).map(piSessionDirName);
    const dirs = [...new Set([...preferred, ...await fs.readdir(root).catch(() => [] as string[])])];
    for (const dir of dirs) {
      const names = await fs.readdir(path.join(root, dir)).catch(() => [] as string[]);
      const name = names.filter((item) => item.endsWith(suffix)).sort().pop();
      if (name) return path.join(root, dir, name);
    }
    return null;
  }
}

/** Pi 的 session 根目錄。PI_CODING_AGENT_SESSION_DIR 優先於預設位置。 */
function piSessionRoot(): string {
  const custom = process.env.PI_CODING_AGENT_SESSION_DIR?.trim();
  if (custom) return custom;
  const agentDir = process.env.PI_CODING_AGENT_DIR?.trim() || path.join(os.homedir(), '.pi', 'agent');
  return path.join(agentDir, 'sessions');
}

/** 將工作目錄轉成 Pi 的資料夾名稱（例如 /Users/a/b → --Users-a-b--）。 */
export function piSessionDirName(cwd: string): string {
  return `--${path.resolve(cwd).replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`;
}

async function exists(file: string): Promise<boolean> {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

/** 路徑比較：忽略結尾斜線與大小寫（macOS 預設不分大小寫）。 */
function samePath(a: string, b: string): boolean {
  const normalize = (value: string) => path.resolve(value).replace(/[/\\]+$/, '');
  return normalize(a) === normalize(b);
}

/** 讀取 Codex rollout 的 session_meta：id、cwd 與檔案修改時間。 */
async function codexSessionMeta(file: string): Promise<{ id: string; cwd: string; mtimeMs: number } | undefined> {
  const stat = await fs.stat(file).catch(() => null);
  if (!stat) return undefined;
  const handle = await fs.open(file, 'r').catch(() => undefined);
  if (!handle) return undefined;
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(64 * 1024), 0, 64 * 1024, 0);
    const header = JSON.parse(buffer.subarray(0, bytesRead).toString('utf8').split('\n', 1)[0]);
    if (header?.type === 'session_meta' && typeof header.payload?.id === 'string' && typeof header.payload?.cwd === 'string') {
      return { id: header.payload.id, cwd: header.payload.cwd, mtimeMs: stat.mtimeMs };
    }
  } catch {
    return undefined;
  } finally {
    await handle.close();
  }
  return undefined;
}

async function codexSessionId(file: string): Promise<string | undefined> {
  const handle = await fs.open(file, 'r').catch(() => undefined);
  if (!handle) return undefined;
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(64 * 1024), 0, 64 * 1024, 0);
    const header = JSON.parse(buffer.subarray(0, bytesRead).toString('utf8').split('\n', 1)[0]);
    if (header?.type === 'session_meta' && typeof header.payload?.id === 'string') return header.payload.id;
  } catch {
    return undefined;
  } finally {
    await handle.close();
  }
}

/** 列出最近三天的 Codex 紀錄，最新的在前面。 */
async function recentCodexFiles(): Promise<string[]> {
  const root = path.join(os.homedir(), '.codex', 'sessions');
  const files: { file: string; mtime: number }[] = [];
  const now = new Date();
  for (let offset = 0; offset < 3; offset++) {
    const day = new Date(now.getTime() - offset * 86400000);
    const dir = path.join(
      root,
      String(day.getFullYear()),
      String(day.getMonth() + 1).padStart(2, '0'),
      String(day.getDate()).padStart(2, '0'),
    );
    for (const name of await fs.readdir(dir).catch(() => [] as string[])) {
      if (!name.endsWith('.jsonl')) continue;
      const file = path.join(dir, name);
      const stat = await fs.stat(file).catch(() => null);
      if (stat) files.push({ file, mtime: stat.mtimeMs });
    }
  }
  return files.sort((a, b) => b.mtime - a.mtime).map((entry) => entry.file);
}
