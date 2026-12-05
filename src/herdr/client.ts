import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { t } from '../l10n.ts';

export class HerdrError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly outcomeUnknown = false,
  ) {
    super(message);
  }
}

export interface HerdrConnectionOptions {
  executable?: string;
  session?: string;
  socket?: string;
}

export interface CoreIdentity {
  core: { id: string };
  version: string;
  generation: number;
  methods: string[];
}

export interface HerdrNotice {
  method: string;
  params?: unknown;
}

export function homePath(value: string): string {
  return value.replace(/^~(?=$|[\\/])/, os.homedir());
}

export function resolveExecutable(configured: string | undefined, name: string): string {
  const executable = configured?.trim();
  if (executable) return homePath(executable);
  const filename = process.platform === 'win32' ? name + '.exe' : name;
  const locations = [
    ...(process.env.PATH ?? '').split(path.delimiter).filter((directory) => path.isAbsolute(directory)),
    path.join(os.homedir(), '.local', 'bin'),
  ];
  for (const directory of locations) {
    const candidate = path.join(directory, filename);
    try {
      if (!statSync(candidate).isFile()) continue;
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      continue;
    }
  }
  return filename;
}

const READY_TIMEOUT_MS = 20_000;
const HEARTBEAT_TIMEOUT_MS = 45_000;
const MAX_LINE_CHARS = 32 * 1024 * 1024;

type RpcMessage = {
  jsonrpc?: unknown;
  id?: unknown;
  result?: unknown;
  error?: { data?: { kind?: unknown }; code?: unknown; message?: unknown };
  method?: unknown;
  params?: unknown;
};

interface PendingCall {
  reject: (error: HerdrError) => void;
  complete: (message: RpcMessage) => void;
}

/** One plain JSON-RPC stream. The command stream and subscription stream have separate lifetimes. */
// https://github.com/herdrdev/herdr-core/blob/v0.1.22/schema/README.md#connecting
class RpcConnection {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, PendingCall>();
  private nextId = 1;
  private buffer = '';
  private stderr = '';
  private started = false;
  private failure?: string;
  private handshake?: Promise<CoreIdentity>;
  onNotice?: (notice: HerdrNotice) => void;

  constructor(options: Readonly<HerdrConnectionOptions>, private readonly onClose: () => void) {
    const executable = resolveExecutable(options.executable, 'hc');
    const args = options.session ? ['connect', '--session', options.session] : ['connect'];
    const env = options.socket ? { ...process.env, HC_SOCKET: homePath(options.socket) } : process.env;
    this.child = spawn(executable, args, { env, windowsHide: true });
    this.child.once('spawn', () => { this.started = true; });
    this.child.once('error', (error) => this.close(error.message));
    this.child.once('close', () => this.close(this.stderr.trim() || undefined));
    this.child.stdin.on('error', (error) => this.close(error.message));
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk: string) => this.receive(chunk));
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk: string) => { this.stderr = (this.stderr + chunk).slice(-2048); });
  }

  identify(): Promise<CoreIdentity> {
    this.handshake ??= this.call<CoreIdentity>('hello', { generation: 1 }, READY_TIMEOUT_MS).then((value) => {
      if (value?.generation !== 1 || typeof value.core?.id !== 'string' || !value.core.id ||
          typeof value.version !== 'string' || !Array.isArray(value.methods) ||
          value.methods.some((method) => typeof method !== 'string')) {
        throw new HerdrError('protocol', t('herdr error'));
      }
      return value;
    });
    return this.handshake;
  }

  call<T>(method: string, params: object, timeoutMs: number): Promise<T> {
    if (this.failure !== undefined) {
      return Promise.reject(new HerdrError('connection', t("Could not connect to herdr: {0}", this.failure)));
    }
    const id = this.nextId++;
    const line = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';
    return new Promise<T>((resolve, reject) => {
      const done = () => {
        clearTimeout(timer);
        this.pending.delete(id);
      };
      const fail = (error: HerdrError) => { done(); reject(error); };
      const timer = setTimeout(
        () => fail(new HerdrError('timeout', t("herdr {0} timed out ({1} ms)", method, timeoutMs), this.started)),
        timeoutMs,
      );
      this.pending.set(id, {
        reject: fail,
        complete: (message) => {
          done();
          const error = message.error;
          if (error) {
            const code = typeof error.data?.kind === 'string' ? error.data.kind : 'error';
            const detail = typeof error.message === 'string' ? error.message : t('herdr error');
            reject(new HerdrError(code, detail));
          } else if (Object.hasOwn(message, 'result')) {
            resolve(message.result as T);
          } else {
            reject(new HerdrError('protocol', t('herdr error'), this.started));
          }
        },
      });
      this.child.stdin.write(line);
    });
  }

  close(detail?: string): void {
    if (this.failure !== undefined) return;
    this.failure = detail ?? t('herdr error');
    this.child.stdin.destroy();
    this.child.kill();
    const message = t("Could not connect to herdr: {0}", this.failure);
    for (const call of this.pending.values()) {
      call.reject(new HerdrError('connection', message, this.started));
    }
    this.onClose();
  }

  private receive(chunk: string): void {
    if (this.failure !== undefined) return;
    this.buffer += chunk;
    let end = this.buffer.indexOf('\n');
    while (end >= 0 && this.failure === undefined) {
      if (end > MAX_LINE_CHARS) { this.close(); return; }
      const line = this.buffer.slice(0, end).trim();
      this.buffer = this.buffer.slice(end + 1);
      if (line) this.receiveLine(line);
      end = this.buffer.indexOf('\n');
    }
    if (this.buffer.length > MAX_LINE_CHARS) this.close();
  }

  private receiveLine(line: string): void {
    let message: RpcMessage;
    try {
      message = JSON.parse(line) as RpcMessage;
    } catch {
      this.close();
      return;
    }
    if (message?.jsonrpc !== '2.0') {
      this.close(typeof message?.error?.message === 'string' ? message.error.message : undefined);
      return;
    }
    if (typeof message.id === 'number') {
      this.pending.get(message.id)?.complete(message);
    } else if (typeof message.method === 'string') {
      this.onNotice?.({ method: message.method, params: message.params });
    }
  }
}

export class HerdrClient {
  private connection?: RpcConnection;
  private readonly subscriptions = new Set<{ dispose(): void }>();
  private disposed = false;

  constructor(public readonly options: Readonly<HerdrConnectionOptions> = {}) {}

  async identify(): Promise<CoreIdentity> {
    return this.getIdentity(this.commandConnection());
  }

  async request<T = unknown>(
    method: string,
    params: object = {},
    timeoutMs = 15_000,
    expectedCoreId?: string,
  ): Promise<T> {
    const connection = this.commandConnection();
    const identity = await this.getIdentity(connection);
    if (expectedCoreId !== undefined && identity.core.id !== expectedCoreId) {
      throw new HerdrError('core_changed', t('herdr error'));
    }
    return connection.call<T>(method, params, timeoutMs);
  }

  events(onChange: (notice?: HerdrNotice) => void): { dispose(): void } {
    let current: RpcConnection | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let watchdog: ReturnType<typeof setTimeout> | undefined;
    let delay = 1_000;
    let stopped = this.disposed;

    const reconnect = () => {
      clearTimeout(watchdog);
      current = undefined;
      if (stopped) return;
      retry = setTimeout(connect, delay);
      delay = Math.min(delay * 2, 15_000);
      onChange();
    };

    const connect = () => {
      let connection: RpcConnection;
      try {
        connection = new RpcConnection(this.options, reconnect);
      } catch {
        reconnect();
        return;
      }
      current = connection;
      const armWatchdog = () => {
        clearTimeout(watchdog);
        watchdog = setTimeout(() => connection.close(), HEARTBEAT_TIMEOUT_MS);
      };
      const queued: HerdrNotice[] = [];
      let subscribed = false;
      connection.onNotice = (notice) => {
        armWatchdog();
        if (notice.method !== 'event' && notice.method !== 'missed') return;
        if (subscribed) onChange(notice);
        else if (queued.length < 4096) queued.push(notice);
        else connection.close();
      };
      void connection.identify().then(async (identity) => {
        const snapshot = await connection.call<object>('events.subscribe', {}, READY_TIMEOUT_MS);
        if (current !== connection || stopped) return;
        subscribed = true;
        delay = 1_000;
        armWatchdog();
        onChange({ method: 'snapshot', params: { ...snapshot, coreId: identity.core.id } });
        for (const notice of queued) {
          if (current !== connection || stopped) break;
          onChange(notice);
        }
        queued.length = 0;
      }).catch(() => connection.close());
    };

    const subscription = {
      dispose: () => {
        stopped = true;
        clearTimeout(retry);
        clearTimeout(watchdog);
        current?.close();
        this.subscriptions.delete(subscription);
      },
    };
    if (!stopped) {
      this.subscriptions.add(subscription);
      connect();
    }
    return subscription;
  }

  dispose(): void {
    this.disposed = true;
    this.connection?.close();
    for (const subscription of this.subscriptions) subscription.dispose();
  }

  private commandConnection(): RpcConnection {
    if (this.disposed) throw new HerdrError('connection', t('herdr error'));
    this.connection ??= new RpcConnection(this.options, () => { this.connection = undefined; });
    return this.connection;
  }

  private async getIdentity(connection: RpcConnection): Promise<CoreIdentity> {
    try {
      return await connection.identify();
    } catch (error) {
      connection.close();
      if (error instanceof HerdrError) throw new HerdrError(error.code, error.message);
      throw error;
    }
  }
}
