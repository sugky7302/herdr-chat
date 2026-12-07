import type { AttachStream } from './herdr/attach';
import type { HerdrRuntime } from './herdr/runtime';
import type { ToWebview } from './shared';

type Frame = Extract<ToWebview, { type: 'terminalFrame' }>;

interface ActiveStream {
  paneId: string;
  stream: AttachStream;
  streamId: number;
  seq: number;
  ackedSeq: number;
  pendingBytes: Map<number, number>;
}

/** 每個 webview 有獨立的唯讀附接與背壓游標。 */
export class TerminalMirrorSession {
  private paneId: string | null = null;
  private stream: ActiveStream | null = null;
  private streamId = 0;
  private retryTimer: NodeJS.Timeout | undefined;

  constructor(
    private readonly client: Pick<HerdrRuntime, 'terminalSize' | 'attach'>,
    private readonly post: (frame: Frame) => void,
  ) {}

  async subscribe(paneId: string): Promise<void> {
    if (this.stream?.paneId === paneId) return;
    this.release();
    this.paneId = paneId;
    const streamId = this.streamId;
    const { cols, rows } = await this.client.terminalSize(paneId).catch(() => ({ cols: 80, rows: 24 }));
    if (streamId !== this.streamId) return;
    let stream: AttachStream;
    try {
      stream = await this.client.attach(paneId, { cols, rows, observe: true, resizeNotifications: true });
    } catch (error) {
      if (streamId === this.streamId) {
        this.post({ type: 'terminalFrame', paneId, streamId, seq: 1, close: error instanceof Error ? error.message : String(error) });
      }
      return;
    }
    if (streamId !== this.streamId) {
      stream.close();
      return;
    }
    const active: ActiveStream = { paneId, stream, streamId, seq: 0, ackedSeq: 0, pendingBytes: new Map() };
    this.stream = active;
    // onData 可能同步送出緩衝的畫面。先送出 reset，再註冊 onData。
    this.pushFrame(active, {
      reset: true, cols: stream.result.terminal?.cols ?? cols, rows: stream.result.terminal?.rows ?? rows,
    });
    stream.onData((data) => this.pushFrame(active, { data }));
    stream.onResize((cols, rows) => this.pushFrame(active, { cols, rows }));
    stream.onClose((reason) => {
      if (this.stream !== active) return;
      this.stream = null;
      this.post({ type: 'terminalFrame', paneId, streamId, seq: active.seq + 1, close: reason ?? '' });
      this.retry(paneId);
    });
  }

  unsubscribe(paneId: string): void {
    if (this.paneId === paneId) this.release();
  }

  release(): void {
    this.paneId = null;
    this.streamId++;
    clearTimeout(this.retryTimer);
    const active = this.stream;
    this.stream = null;
    active?.stream.close();
  }

  restart(paneId: string): void {
    if (this.paneId !== paneId) return;
    this.release();
    this.paneId = paneId;
    this.retry(paneId);
  }

  ack(paneId: string, streamId: number, seq: number): void {
    const active = this.stream;
    if (!active || active.paneId !== paneId || active.streamId !== streamId) return;
    let bytes = 0;
    for (let next = active.ackedSeq + 1; next <= seq; next++) {
      const size = active.pendingBytes.get(next);
      if (size === undefined) break;
      bytes += size;
      active.pendingBytes.delete(next);
      active.ackedSeq = next;
    }
    if (bytes > 0) active.stream.credit(bytes);
  }

  private pushFrame(active: ActiveStream, fields: Pick<Frame, 'reset' | 'cols' | 'rows' | 'data'>): void {
    if (this.stream !== active) return;
    const seq = ++active.seq;
    active.pendingBytes.set(seq, fields.data ? Buffer.byteLength(fields.data, 'utf8') : 0);
    this.post({ type: 'terminalFrame', paneId: active.paneId, streamId: active.streamId, seq, ...fields });
  }

  private retry(paneId: string): void {
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      if (this.paneId === paneId) void this.subscribe(paneId);
    }, 1500);
  }
}
