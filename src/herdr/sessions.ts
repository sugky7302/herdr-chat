import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { AgentSession } from './types.ts';

const exec = promisify(execFile);
const terminalAddress = /^t[0-9a-z]+$/;
const sessionId = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const processEnv = { ...process.env, LC_ALL: 'C', TZ: 'UTC' };

export type SessionAgent = 'claude' | 'codex';

interface SessionTerminal {
  coreId: string;
  address: string;
  createdMs?: number;
  foregroundPid?: number;
  agent?: string | null;
}

interface CallingTerminal extends SessionTerminal {
  createdMs: number;
  foregroundPid: number;
  processStart: string;
}

interface SessionRecord extends CallingTerminal {
  version: 1;
  agent: SessionAgent;
  sessionId: string;
  transcriptPath?: string;
}

interface SessionCore {
  identify(): Promise<{ core: { id: string } }>;
  request<T>(method: string, params: object): Promise<T>;
}

interface CoreTerminal {
  address: string;
  state: string;
  created_ms: number;
  foreground?: { pid: number; name: string };
  status?: { app?: string };
}

interface ProcessIdentity {
  parent: number;
  start: string;
}

export function sessionRegistryPath(): string {
  return process.env.HERDR_CHAT_SESSION_REGISTRY?.trim() || path.join(os.homedir(), '.herdr-chat', 'sessions');
}

function recordPath(directory: string, terminal: SessionTerminal): string {
  const key = createHash('sha256').update(JSON.stringify([terminal.coreId, terminal.address])).digest('hex');
  return path.join(directory, `${key}.json`);
}

function parseProcess(line: string): { pid: number; identity: ProcessIdentity } | undefined {
  const match = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
  if (!match) return undefined;
  return { pid: Number(match[1]), identity: { parent: Number(match[2]), start: match[3] } };
}

async function processStart(pid: number): Promise<string | undefined> {
  const result = await exec('/bin/ps', ['-p', String(pid), '-o', 'pid=', '-o', 'ppid=', '-o', 'lstart='], {
    env: processEnv, timeout: 3000,
  }).catch(() => undefined);
  const process = result ? parseProcess(result.stdout) : undefined;
  return process?.pid === pid ? process.identity.start : undefined;
}

function recognizedAgent(agent: string | null | undefined): SessionAgent | undefined {
  const key = agent?.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (key === 'claude' || key === 'claudecode') return 'claude';
  if (key === 'codex' || key === 'codexcli' || key === 'codextui' || key === 'openaicodex') return 'codex';
  return undefined;
}

/** Core v0.1.22 terminal.foreground reports the leader of the foreground process group. */
export async function inspectCallingTerminal(core: SessionCore, address: string): Promise<CallingTerminal> {
  if (!terminalAddress.test(address)) throw new Error('The collaboration CLI requires a local HC_TERMINAL_ID.');
  const [{ core: info }, processList] = await Promise.all([
    core.identify(),
    exec('/bin/ps', ['-ax', '-o', 'pid=', '-o', 'ppid=', '-o', 'lstart='], {
      env: processEnv, timeout: 3000, maxBuffer: 4 * 1024 * 1024,
    }),
  ]);
  const identities = new Map<number, ProcessIdentity>();
  for (const line of processList.stdout.split('\n')) {
    const entry = parseProcess(line);
    if (entry) identities.set(entry.pid, entry.identity);
  }
  let current = process.pid;
  const lineage = new Map<number, string>();
  while (!lineage.has(current)) {
    const identity = identities.get(current);
    if (!identity) break;
    lineage.set(current, identity.start);
    current = identity.parent;
  }
  // SessionStart can run before Core has sampled the new foreground program.
  for (let attempt = 0; attempt < 8; attempt++) {
    const terminal = await core.request<CoreTerminal>('terminal.get', { terminal: address });
    if (terminal.address !== address || terminal.state !== 'live' || !terminal.created_ms) {
      throw new Error('The calling Core terminal is unavailable.');
    }
    const foreground = terminal.foreground;
    const start = foreground ? lineage.get(foreground.pid) : undefined;
    const shell = foreground && /^-?(?:ba|da|fi|k|t?c|z)?sh$/i.test(path.basename(foreground.name));
    if (foreground && start && !shell) {
      return {
        coreId: info.id, address, createdMs: terminal.created_ms, foregroundPid: foreground.pid,
        processStart: start, agent: terminal.status?.app,
      };
    }
    await delay(200);
  }
  throw new Error('The CLI must run inside the foreground agent in its own Herdr terminal.');
}

function matchingTranscript(agent: SessionAgent, id: string, value: unknown): string | undefined {
  if (typeof value !== 'string' || value.includes('\0') || !path.isAbsolute(value)) return undefined;
  const name = path.basename(value);
  const matches = agent === 'claude' ? name === `${id}.jsonl` : name.startsWith('rollout-') && name.endsWith(`-${id}.jsonl`);
  return matches ? value : undefined;
}

/** Accept the documented SessionStart shape from Codex or Claude Code. */
export async function registerAgentSession(
  directory: string, terminal: CallingTerminal, agent: SessionAgent, payload: unknown,
): Promise<void> {
  const event = payload as { hook_event_name?: unknown; session_id?: unknown; transcript_path?: unknown } | null;
  const id = event?.session_id;
  if (event?.hook_event_name !== 'SessionStart' || typeof id !== 'string' || !sessionId.test(id)) {
    throw new Error('A SessionStart event with a valid session_id is required.');
  }
  const reported = recognizedAgent(terminal.agent);
  if (reported && reported !== agent) throw new Error('The hook agent does not match this Core terminal.');
  const record: SessionRecord = {
    ...terminal, version: 1, agent, sessionId: id, transcriptPath: matchingTranscript(agent, id, event?.transcript_path),
  };
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const file = recordPath(directory, terminal);
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(temporary, JSON.stringify(record), { mode: 0o600, flag: 'wx' });
    await fs.rename(temporary, file);
  } finally {
    await fs.unlink(temporary).catch(() => undefined);
  }
}

export async function readAgentSession(
  directory: string, terminal: SessionTerminal & { processStart?: string },
): Promise<AgentSession | undefined> {
  if (!terminalAddress.test(terminal.address) || !terminal.createdMs || !terminal.foregroundPid) return undefined;
  try {
    const record = JSON.parse(await fs.readFile(recordPath(directory, terminal), 'utf8')) as SessionRecord;
    const reported = recognizedAgent(terminal.agent);
    if (record.version !== 1 || record.coreId !== terminal.coreId || record.address !== terminal.address
      || record.createdMs !== terminal.createdMs || record.foregroundPid !== terminal.foregroundPid
      || (record.agent !== 'codex' && record.agent !== 'claude') || (reported && reported !== record.agent)
      || typeof record.sessionId !== 'string' || !sessionId.test(record.sessionId)
      || !record.processStart || record.processStart !== (terminal.processStart ?? await processStart(terminal.foregroundPid))) {
      return undefined;
    }
    return {
      agent: record.agent, kind: 'id', source: 'SessionStart', value: record.sessionId,
      transcript_path: matchingTranscript(record.agent, record.sessionId, record.transcriptPath),
    };
  } catch {
    return undefined;
  }
}
