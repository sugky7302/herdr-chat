import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { zstdDecompressSync } from 'node:zlib';
import type { PaneInfo } from '../herdr/types';
import type { Transcript } from '../shared';
import { claudeProjectDirName, parseAgy, parseClaude, parseCodex, parseDsh, type ParsedTranscript } from './parse';
import { readStatus } from '../claudeUsage';

interface CacheEntry {
  file: string;
  mtimeMs: number;
  size: number;
  parsed: ParsedTranscript;
}

interface TranscriptTerminal {
  readScreen(paneId: string, lines?: number): Promise<string>;
  foregroundPid(paneId: string): Promise<number | undefined>;
}

/**
 * 依照 pane 的 agent 種類讀取對話紀錄。
 * Claude 與 Codex 讀原生 JSONL 紀錄；其他 agent 或找不到紀錄時讀終端機文字。
 */
export class TranscriptSource {
  private cache = new Map<string, CacheEntry>();

  constructor(
    private readonly terminal: TranscriptTerminal,
    private readonly terminalLines: () => number,
  ) {}

  async read(pane: PaneInfo, includeHistory = false): Promise<Transcript> {
    const kind = pane.agent ?? null;
    try {
      if (kind === 'claude') {
        const file = await this.findClaudeFile(pane);
        if (file) return this.withClaudeStatus(pane, await this.fromFile(pane.pane_id, 'claude', file, parseClaude));
      } else if (kind === 'codex') {
        const file = await this.findCodexFile(pane);
        if (file) return this.fromFile(pane.pane_id, 'codex', file, parseCodex);
      } else if (kind === 'agy') {
        const file = await this.findAgyFile(pane);
        if (file) return this.fromFile(pane.pane_id, 'agy', file, parseAgy);
      } else if (kind === 'dsh' || kind === 'dsh-tui') {
        const file = await this.findDshFile(pane);
        if (file) return this.withDshStatus(file, await this.fromFile(pane.pane_id, 'dsh', file, parseDsh));
      }
    } catch {
      // 讀不到原生紀錄時改用終端機文字。
    }
    return this.fromTerminal(pane, includeHistory);
  }

  /** 加上 statusline 腳本保存的方案用量（5 小時、7 天）與上下文上限。 */
  private async withClaudeStatus(pane: PaneInfo, transcript: Transcript): Promise<Transcript> {
    const sessionId = pane.agent_session?.kind === 'id' ? pane.agent_session.value : undefined;
    const status = sessionId ? await readStatus(sessionId) : null;
    if (!status) return transcript;
    const usage = { ...(transcript.usage ?? {}) };
    if (status.fiveHour) {
      usage.rateLimitPercent = status.fiveHour.usedPercent;
      usage.rateLimitWindowMinutes = 300;
      usage.rateLimitResetsAt = status.fiveHour.resetsAt;
    }
    if (status.sevenDay) {
      usage.secondaryPercent = status.sevenDay.usedPercent;
      usage.secondaryWindowMinutes = 10080;
      usage.secondaryResetsAt = status.sevenDay.resetsAt;
    }
    if (status.contextWindow) usage.contextWindow = status.contextWindow;
    return { ...transcript, usage };
  }

  private async fromFile(
    paneId: string,
    source: 'claude' | 'codex' | 'agy' | 'dsh',
    file: string,
    parse: (text: string) => ParsedTranscript,
  ): Promise<Transcript> {
    const stat = await fs.stat(file);
    let entry = this.cache.get(paneId);
    if (!entry || entry.file !== file || entry.mtimeMs !== stat.mtimeMs || entry.size !== stat.size) {
      const raw = file.endsWith('.zstd')
        ? zstdDecompressSync(await fs.readFile(file)).toString('utf8')
        : await fs.readFile(file, 'utf8');
      const parsed = parse(raw);
      entry = { file, mtimeMs: stat.mtimeMs, size: stat.size, parsed };
      this.cache.set(paneId, entry);
    }
    return { paneId, source, ...entry.parsed };
  }

  private async fromTerminal(pane: PaneInfo, includeHistory: boolean): Promise<Transcript> {
    const text = await this.terminal.readScreen(pane.pane_id, includeHistory ? this.terminalLines() : 0);
    return {
      paneId: pane.pane_id,
      source: 'terminal',
      messages: [{ role: 'terminal', text: text.replace(/\s+$/, '') }],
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
    // 同一個工作目錄可以有多個 agent；缺少身分時，只能讀取這個 pane 的終端機。
    if (session?.kind !== 'id' || !session.value) return null;
    if (session.transcript_path && await exists(session.transcript_path)) return session.transcript_path;
    const files = await recentCodexFiles();
    for (const file of files) {
      if (!path.basename(file).endsWith(`-${session.value}.jsonl`)) continue;
      if (await codexSessionId(file) === session.value) return file;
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

  /** 以明確的 session 或前景程序 PID 對應 DeepSeek 紀錄。 */
  private async findDshFile(pane: PaneInfo): Promise<string | null> {
    const session = pane.agent_session;
    if (session?.kind === 'path') return session.value;
    if (session?.kind === 'id') {
      const byId = await findDshSessionLogById(session.value);
      if (byId) return byId;
    }
    const mountedIds = await this.findMountedDshSessions(pane.pane_id);
    return mountedIds.length === 1 ? findDshSessionLogById(mountedIds[0]) : null;
  }

  private async findMountedDshSessions(paneId: string): Promise<string[]> {
    try {
      const [mountsText, pid] = await Promise.all([
        fs.readFile(path.join(os.homedir(), '.dsh-tui', 'session-mounts.json'), 'utf8'),
        this.terminal.foregroundPid(paneId),
      ]);
      const mounts = JSON.parse(mountsText);
      const owners: { pid: number; sessionIds?: string[] }[] = Array.isArray(mounts?.owners) ? mounts.owners : [];
      if (pid === undefined) return [];
      return [...new Set(owners.filter((owner) => owner.pid === pid).flatMap((owner) =>
        Array.isArray(owner.sessionIds) ? owner.sessionIds.filter((id) => typeof id === 'string') : [],
      ))];
    } catch {
      // 忽略讀取失敗。
    }
    return [];
  }

  /** 從 ~/.dsh/storages/session_projcache 與 ~/.dsh-tui 偏好檔補齊 dsh-tui 的模型、effort 與 token 用量。 */
  private async withDshStatus(file: string, transcript: Transcript): Promise<Transcript> {
    const sessionId = path.basename(path.dirname(file));
    const projFile = path.join(os.homedir(), '.dsh', 'storages', 'session_projcache', 'sessions', `${sessionId}.json`);
    const next = { ...transcript };
    try {
      const data = JSON.parse(await fs.readFile(projFile, 'utf8'));
      const rows = data?.record?.rows ?? {};
      const sel = rows.modelSelection?.val?.lastUsed;
      if (typeof sel?.model === 'string' && sel.model) next.model = sel.model;
      if (typeof sel?.reasoningEffort === 'string' && sel.reasoningEffort) next.effort = sel.reasoningEffort;
      const tu = rows.tokenUsage?.val;
      if (tu) {
        const sumBucket = (b: any) =>
          (b?.uncachedInputTokens ?? 0) + (b?.cacheReadTokens ?? 0) + (b?.cacheWriteTokens ?? 0) + (b?.outputTokens ?? 0);
        const contextTokens = tu.last?.buckets ? sumBucket(tu.last.buckets) : next.usage?.contextTokens;
        const totalTokens = tu.totals ? sumBucket(tu.totals) : next.usage?.totalTokens;
        const outputTokens = tu.totals?.outputTokens ?? next.usage?.outputTokens;
        next.usage = {
          ...(next.usage ?? {}),
          contextTokens,
          contextWindow: next.usage?.contextWindow ?? 1_048_576,
          totalTokens,
          outputTokens,
        };
      }
    } catch {
      // 快取不存在時維持從日誌解析出的結果。
    }
    const prefs = await readDshPrefs();
    next.model ??= prefs.model;
    next.effort ??= prefs.effort;
    return next;
  }
}

async function exists(file: string): Promise<boolean> {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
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

function dshSessionRoots(): string[] {
  const home = os.homedir();
  const roots: string[] = [];
  if (process.env.DSH_TUI_SESSION_ROOT?.trim()) roots.push(process.env.DSH_TUI_SESSION_ROOT.trim());
  const dshHome = process.env.DSH_HOME?.trim() || path.join(home, '.dsh');
  roots.push(path.join(dshHome, 'sessions'));
  roots.push(path.join(home, '.dsh-tui', 'sessions'));
  return [...new Set(roots)];
}

/** 找出單一 dsh session 資料夾內最新世代的紀錄檔（例如 session.v4.jsonl.zstd）。 */
async function selectDshGenerationLog(dir: string): Promise<string | null> {
  const entries = await fs.readdir(dir).catch(() => [] as string[]);
  let best: { name: string; version: number; compressed: boolean } | null = null;
  for (const name of entries) {
    const compressed = name.endsWith('.zstd');
    const base = compressed ? name.slice(0, -'.zstd'.length) : name;
    const match = /^session(?:\.v([1-9][0-9]*))?\.jsonl$/.exec(base);
    if (!match) continue;
    const version = match[1] ? Number(match[1]) : 0;
    if (!best || version > best.version || (version === best.version && compressed && !best.compressed)) {
      best = { name, version, compressed };
    }
  }
  return best ? path.join(dir, best.name) : null;
}

async function findDshSessionLogById(sessionId: string): Promise<string | null> {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(sessionId)) return null;
  for (const root of dshSessionRoots()) {
    const workspaces = await fs.readdir(root).catch(() => [] as string[]);
    for (const ws of workspaces) {
      for (const candidateId of [sessionId, `session-${sessionId}`]) {
        const found = await selectDshGenerationLog(path.join(root, ws, candidateId));
        if (found) return found;
      }
    }
  }
  return null;
}

async function readDshPrefs(): Promise<{ model?: string; effort?: string }> {
  const dir = path.join(os.homedir(), '.dsh-tui');
  let model: string | undefined;
  let effort: string | undefined;
  try {
    const m = JSON.parse(await fs.readFile(path.join(dir, 'model.json'), 'utf8'));
    if (typeof m?.model === 'string' && m.model) model = m.model;
  } catch {
    // 預設為 deepseek-flash
  }
  try {
    const e = JSON.parse(await fs.readFile(path.join(dir, 'effort.json'), 'utf8'));
    if (typeof e?.effort === 'string' && e.effort) effort = e.effort;
  } catch {
    // 預設為 max
  }
  return { model: model ?? 'deepseek-flash', effort: effort ?? 'max' };
}
