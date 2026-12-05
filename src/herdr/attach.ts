// 獨立於 newline-JSON RpcConnection 的 framed 連線，用來跑 terminal.attach。
//
// 協定（herdr-core schema/README.md, v0.1.22）：
// - `hello { framed: true }` 的回覆以 plain（每行一個 JSON）送回，之後連線切換成 framed 模式。
// - framed 模式每個 frame = [channel u32 LE][kind u8][len u32 LE][payload]，payload ≤ 16 MiB。
// - channel 0 承載 JSON-RPC 雙向；其他 channel 是 attach 串流位元組。
// - kind：0 DATA（channel 0 = JSON-RPC 訊息，其他 = 串流位元組）、1 CREDIT（u32 LE 已消費位元組）、
//   2 CLOSE（channel 結束，core 送 JSON reason）、3 RESIZE（u16 LE cols + u16 LE rows）、
//   4 FOCUS（1 = 取得焦點, 0 = 失去）、5 FACTS（JSON display facts）、6 AUTOMATIC_INPUT（終端機自動回覆）。
// - 背壓：串流起始 256 KiB credit，viewer 送出 CREDIT 回報已寫出的位元組；落後 >4 MiB 會被重繪。

import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { t } from '../l10n.ts';
import { HerdrError, homePath, resolveExecutable, type CoreIdentity, type HerdrConnectionOptions } from './client.ts';

const READY_TIMEOUT_MS = 20_000;
const MAX_FRAME_PAYLOAD = 16 * 1024 * 1024;

export const FRAME_DATA = 0;
export const FRAME_CREDIT = 1;
export const FRAME_CLOSE = 2;
export const FRAME_RESIZE = 3;
export const FRAME_FOCUS = 4;
export const FRAME_FACTS = 5;
export const FRAME_AUTOMATIC_INPUT = 6;

const HEADER_LEN = 9; // u32 channel + u8 kind + u32 len

export interface AttachRequest {
  cols: number;
  rows: number;
  /** 只觀察，永不打字或改尺寸。 */
  observe?: boolean;
  /** 一開始顯示的 scrollback 行數（僅主畫面）。 */
  history?: number;
  /** 觀察者要求 core→viewer 的 RESIZE 通知。 */
  resizeNotifications?: boolean;
}

export interface AttachResult {
  channel: number;
  terminal: { address?: string; cols?: number; rows?: number; title?: string; [key: string]: unknown };
  resize_notifications: boolean;
  automatic_input: boolean;
}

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

/** 一條 attach 串流。資料以 DATA 送達，keys 以 DATA 寫回，RESIZE/FOCUS 控制畫面。 */
export class AttachStream {
  private dataCb: ((data: string) => void) | undefined;
  private resizeCb: ((cols: number, rows: number) => void) | undefined;
  private closeCb: ((reason?: string) => void) | undefined;
  private closed = false;
  private closeReason: string | undefined;
  /** 跨訊框 UTF-8 解碼器（多位元組字元可能被切成兩個 DATA frame）。 */
  private readonly decoder = new StringDecoder('utf8');
  /** 在 onData 註冊前收到的資料先緩衝，避免首屏被丟。 */
  private buffered = '';

  constructor(
    private readonly conn: FramedConnection,
    readonly channel: number,
    readonly result: AttachResult,
  ) {}

  write(data: Buffer | string): void {
    if (this.closed) return;
    this.conn.sendFrame(this.channel, FRAME_DATA, typeof data === 'string' ? Buffer.from(data, 'utf8') : data);
  }

  resize(cols: number, rows: number): void {
    if (this.closed) return;
    const payload = Buffer.alloc(4);
    payload.writeUInt16LE(Math.max(0, Math.min(65535, cols)), 0);
    payload.writeUInt16LE(Math.max(0, Math.min(65535, rows)), 2);
    this.conn.sendFrame(this.channel, FRAME_RESIZE, payload);
  }

  focus(gained: boolean): void {
    if (this.closed) return;
    this.conn.sendFrame(this.channel, FRAME_FOCUS, Buffer.from([gained ? 1 : 0]));
  }

  close(): void {
    if (this.closed) return;
    this.conn.sendFrame(this.channel, FRAME_CLOSE, Buffer.alloc(0));
  }

  /** 回報已消費（寫出）的位元組數，推進背壓 CREDIT。 */
  credit(bytes: number): void {
    if (this.closed || bytes <= 0) return;
    const payload = Buffer.alloc(4);
    payload.writeUInt32LE(Math.min(bytes, 0xffffffff), 0);
    this.conn.sendFrame(this.channel, FRAME_CREDIT, payload);
  }

  onData(cb: (data: string) => void): void {
    this.dataCb = cb;
    if (this.buffered) {
      const pending = this.buffered;
      this.buffered = '';
      cb(pending);
    }
  }

  onResize(cb: (cols: number, rows: number) => void): void { this.resizeCb = cb; }

  onClose(cb: (reason?: string) => void): void {
    this.closeCb = cb;
    if (this.closed) cb(this.closeReason);
  }

  // ---- 由 FramedConnection 呼叫 ----
  receiveData(payload: Buffer): void {
    const text = this.decoder.write(payload);
    if (this.dataCb) this.dataCb(text);
    else this.buffered += text;
  }

  receiveResize(cols: number, rows: number): void {
    this.resizeCb?.(cols, rows);
  }

  receiveClose(reason?: string): void {
    if (this.closed) return;
    this.closed = true;
    this.closeReason = reason;
    const tail = this.decoder.end();
    if (tail) {
      if (this.dataCb) this.dataCb(tail);
      else this.buffered += tail;
    }
    this.conn.detachStream(this.channel);
    this.closeCb?.(reason);
  }
}

/** 一條與 herdr-core 的 framed 連線。與 newline-JSON 的 RpcConnection 分開。 */
export class FramedConnection {
  private readonly child: ChildProcessWithoutNullStreams;
  private buf: Buffer = Buffer.alloc(0);
  private mode: 'plain' | 'framed' = 'plain';
  private pending = new Map<number, PendingCall>();
  private streams = new Map<number, AttachStream>();
  /** 串流尚未註冊（RPC 回覆與首屏 DATA 同 chunk 到達）時，先緩衝訊框。 */
  private pendingStreamFrames = new Map<number, { kind: number; payload: Buffer }[]>();
  private nextId = 1;
  private stderr = '';
  private started = false;
  private failure?: string;
  private readonly readyPromise: Promise<CoreIdentity>;
  private handshakeId = 0;
  /** 連線結束（失敗或 child 退出）時通知，讓持有者在下一次 attach 重建。 */
  onDisconnect?: () => void;

  constructor(private readonly options: Readonly<HerdrConnectionOptions>) {
    const executable = resolveExecutable(options.executable, 'hc');
    const args = options.session ? ['connect', '--session', options.session] : ['connect'];
    const env = options.socket ? { ...process.env, HC_SOCKET: homePath(options.socket) } : process.env;
    this.child = spawn(executable, args, { env, windowsHide: true });
    this.child.once('spawn', () => { this.started = true; });
    this.child.once('error', (error) => this.close(error.message));
    this.child.once('close', () => this.close(this.stderr.trim() || undefined));
    this.child.stdin.on('error', (error) => this.close(error.message));
    this.child.stdout.on('data', (chunk: Buffer) => this.receive(chunk));
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk: string) => { this.stderr = (this.stderr + chunk).slice(-2048); });
    this.readyPromise = this.handshake();
  }

  ready(): Promise<CoreIdentity> {
    return this.readyPromise;
  }

  /** 附接一台終端機，回傳其串流。失敗時錯誤同 RPC 語意。 */
  async attach(terminal: string, request: AttachRequest): Promise<AttachStream> {
    await this.readyPromise;
    const result = await this.call<AttachResult>('terminal.attach', {
      terminal,
      cols: request.cols,
      rows: request.rows,
      ...(request.observe ? { observe: true } : {}),
      ...(request.history ? { history: request.history } : {}),
      ...(request.resizeNotifications ? { resize_notifications: true } : {}),
    }, 10_000);
    if (typeof result?.channel !== 'number') {
      throw new HerdrError('protocol', t('herdr error'));
    }
    const stream = new AttachStream(this, result.channel, result);
    this.streams.set(result.channel, stream);
    // 首屏/RESIZE/CLOSE 可能在串流註冊前已抵達：依序重播。
    const buffered = this.pendingStreamFrames.get(result.channel);
    if (buffered) {
      this.pendingStreamFrames.delete(result.channel);
      for (const frame of buffered) this.deliverStreamFrame(stream, frame.kind, frame.payload);
    }
    return stream;
  }

  detachStream(channel: number): void {
    this.streams.delete(channel);
  }

  sendFrame(channel: number, kind: number, payload: Buffer): void {
    if (this.failure !== undefined || this.mode !== 'framed') return;
    const header = Buffer.alloc(HEADER_LEN);
    header.writeUInt32LE(channel, 0);
    header.writeUInt8(kind, 4);
    header.writeUInt32LE(payload.length, 5);
    this.child.stdin.write(Buffer.concat([header, payload]));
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
    this.pending.clear();
    for (const stream of [...this.streams.values()]) {
      stream.receiveClose(detail);
    }
    this.streams.clear();
    this.onDisconnect?.();
  }

  private handshake(): Promise<CoreIdentity> {
    return new Promise<CoreIdentity>((resolve, reject) => {
      const id = this.nextId++;
      this.handshakeId = id;
      const done = (error?: HerdrError) => {
        clearTimeout(timer);
        this.pending.delete(id);
        if (error) reject(error);
      };
      const timer = setTimeout(() => done(new HerdrError('timeout', t("herdr hello timed out"), this.started)), READY_TIMEOUT_MS);
      this.pending.set(id, {
        reject: (error) => done(error),
        complete: (message) => {
          const error = message.error;
          if (error) {
            const code = typeof error.data?.kind === 'string' ? error.data.kind : 'error';
            done(new HerdrError(code, typeof error.message === 'string' ? error.message : t('herdr error')));
            return;
          }
          const result = message.result as CoreIdentity | undefined;
          if (!result || result.generation !== 1 || typeof result.core?.id !== 'string' || !result.core.id ||
              typeof result.version !== 'string' || !Array.isArray(result.methods)) {
            done(new HerdrError('protocol', t('herdr error')));
            return;
          }
          done();
          this.mode = 'framed';
          resolve(result);
        },
      });
      const line = JSON.stringify({ jsonrpc: '2.0', id, method: 'hello', params: { generation: 1, framed: true } }) + '\n';
      this.child.stdin.write(line);
    });
  }

  private call<T>(method: string, params: object, timeoutMs: number): Promise<T> {
    if (this.failure !== undefined) {
      return Promise.reject(new HerdrError('connection', t("Could not connect to herdr: {0}", this.failure)));
    }
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params });
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const done = () => {
        clearTimeout(timer);
        this.pending.delete(id);
      };
      const fail = (error: HerdrError) => { if (settled) return; settled = true; done(); reject(error); };
      const timer = setTimeout(() => fail(new HerdrError('timeout', t("herdr {0} timed out ({1} ms)", method, timeoutMs), this.started)), timeoutMs);
      this.pending.set(id, {
        reject: fail,
        complete: (message) => {
          if (settled) return;
          settled = true;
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
      this.sendFrame(0, FRAME_DATA, Buffer.from(payload, 'utf8'));
    });
  }

  private receive(chunk: Buffer): void {
    if (this.failure !== undefined) return;
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : Buffer.from(chunk);
    if (this.mode === 'plain') this.receivePlain();
    this.receiveFramed();
  }

  private receivePlain(): void {
    for (;;) {
      const idx = this.buf.indexOf(0x0a);
      if (idx < 0) break;
      const line = this.buf.subarray(0, idx).toString('utf8').trim();
      this.buf = this.buf.subarray(idx + 1);
      if (!line) continue;
      let message: RpcMessage;
      try {
        message = JSON.parse(line) as RpcMessage;
      } catch {
        this.close();
        return;
      }
      if (typeof message.id === 'number') {
        this.pending.get(message.id)?.complete(message);
      }
      // 只處理 hello 回覆；之後就切 framed，不再有 plain 通知。
      if (this.mode === 'framed') return;
    }
    if (this.buf.length > 16 * 1024 * 1024) this.close();
  }

  private receiveFramed(): void {
    while (this.mode === 'framed' && this.buf.length >= HEADER_LEN) {
      const channel = this.buf.readUInt32LE(0);
      const kind = this.buf.readUInt8(4);
      const len = this.buf.readUInt32LE(5);
      if (len > MAX_FRAME_PAYLOAD) {
        this.close();
        return;
      }
      if (this.buf.length < HEADER_LEN + len) return;
      const payload = this.buf.subarray(HEADER_LEN, HEADER_LEN + len);
      this.buf = this.buf.subarray(HEADER_LEN + len);
      this.receiveFrame(channel, kind, payload);
    }
  }

  private receiveFrame(channel: number, kind: number, payload: Buffer): void {
    if (channel === 0 && kind === FRAME_DATA) {
      const line = payload.toString('utf8').trim();
      if (!line) return;
      let message: RpcMessage;
      try {
        message = JSON.parse(line) as RpcMessage;
      } catch {
        this.close();
        return;
      }
      if (typeof message.id === 'number') {
        this.pending.get(message.id)?.complete(message);
      }
      return;
    }
    if (channel === 0) return;
    const stream = this.streams.get(channel);
    if (!stream) {
      // 串流尚未註冊：緩衝，等 attach() 建立 AttachStream 後重播。
      const list = this.pendingStreamFrames.get(channel) ?? [];
      list.push({ kind, payload });
      this.pendingStreamFrames.set(channel, list);
      return;
    }
    this.deliverStreamFrame(stream, kind, payload);
  }

  private deliverStreamFrame(stream: AttachStream, kind: number, payload: Buffer): void {
    if (kind === FRAME_DATA) {
      stream.receiveData(payload);
    } else if (kind === FRAME_CLOSE) {
      stream.receiveClose(payload.length ? payload.toString('utf8') : undefined);
    } else if (kind === FRAME_RESIZE) {
      stream.receiveResize(payload.readUInt16LE(0), payload.readUInt16LE(2));
    }
  }
}
