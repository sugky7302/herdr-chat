import '@xterm/xterm/css/xterm.css';
import { Terminal } from '@xterm/xterm';
import { t } from '../src/l10n.ts';
import type { FromWebview, ToWebview } from '../src/shared';

type TerminalFrame = Extract<ToWebview, { type: 'terminalFrame' }>;

export class TerminalMirror {
  readonly root = document.createElement('section');
  private readonly viewport = document.createElement('div');
  private readonly status = document.createElement('div');
  private paneId: string | null = null;
  private term: Terminal | null = null;
  private lastSeq = 0;
  private streamId = 0;
  private ackedSeq = 0;
  private writtenSeqs = new Set<number>();
  private followBottom = true;
  private open = false;

  constructor(private readonly send: (message: FromWebview) => void) {
    this.root.className = 'terminal-mirror';
    this.root.setAttribute('aria-label', t('Terminal (read-only mirror)'));
    this.status.className = 'terminal-mirror-status';
    this.status.setAttribute('role', 'status');
    this.viewport.className = 'terminal-mirror-viewport';
    this.viewport.tabIndex = 0;
    this.viewport.addEventListener('scroll', () => {
      this.followBottom = this.viewport.scrollHeight - this.viewport.clientHeight - this.viewport.scrollTop <= 2;
    });
    new ResizeObserver(() => this.scrollToBottom()).observe(this.viewport);
    this.root.append(this.status, this.viewport);
  }

  get isOpen(): boolean { return this.open; }
  get currentPaneId(): string | null { return this.paneId; }

  toggle(paneId: string): void {
    if (this.open && this.paneId === paneId) { this.close(); return; }
    this.subscribe(paneId);
  }

  subscribe(paneId: string): void {
    if (this.paneId === paneId) return;
    this.close();
    this.paneId = paneId;
    this.open = true;
    this.root.classList.add('open');
    this.followBottom = true;
    this.viewport.scrollLeft = 0;
    this.status.textContent = t('Connecting to terminal…');
    this.resubscribe();
  }

  resubscribe(): void {
    if (!this.paneId) return;
    this.send({ type: 'terminalSubscribe', paneId: this.paneId, observe: true });
  }

  close(): void {
    if (!this.paneId) return;
    this.send({ type: 'terminalUnsubscribe', paneId: this.paneId });
    this.paneId = null;
    this.open = false;
    this.root.classList.remove('open');
    this.term?.dispose();
    this.term = null;
    this.lastSeq = 0;
  }

  handleFrame(frame: TerminalFrame): void {
    if (frame.paneId !== this.paneId || frame.streamId < this.streamId) return;
    if (!frame.reset && frame.close === undefined && frame.streamId !== this.streamId) return;
    if (frame.seq <= this.lastSeq && !frame.reset && frame.close === undefined) return;
    this.lastSeq = frame.seq;
    if (frame.reset) {
      this.streamId = frame.streamId;
      this.term?.dispose();
      this.ackedSeq = 0;
      this.writtenSeqs.clear();
      this.status.textContent = '';
      // 保留遠端 PTY 格線。本機只能捲動，不變更遠端尺寸。
      this.term = new Terminal({
        cols: frame.cols,
        rows: frame.rows,
        disableStdin: true,
        scrollback: 5000,
        fontSize: 12,
        fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, 'Liberation Mono', monospace",
      });
      this.term.open(this.viewport);
      this.term.onRender(() => this.scrollToBottom());
    }
    if (frame.close !== undefined) {
      this.status.textContent = frame.close
        ? t('Terminal disconnected: {0}', frame.close)
        : t('Terminal disconnected');
      return;
    }
    const term = this.term;
    if (!term) return;
    if (!frame.reset && frame.cols && frame.rows) term.resize(frame.cols, frame.rows);
    // DATA 寫完才回報。後到的尺寸訊框必須等先前的 DATA 一起確認。
    if (frame.data) {
      term.write(frame.data, () => {
        if (this.term === term) this.markWritten(frame.paneId, frame.seq);
      });
    } else {
      this.markWritten(frame.paneId, frame.seq);
    }
  }

  private scrollToBottom(): void {
    if (this.followBottom) this.viewport.scrollTop = this.viewport.scrollHeight;
  }

  private markWritten(paneId: string, seq: number): void {
    this.writtenSeqs.add(seq);
    const previous = this.ackedSeq;
    while (this.writtenSeqs.delete(this.ackedSeq + 1)) this.ackedSeq++;
    if (this.ackedSeq !== previous) this.send({ type: 'terminalAck', paneId, streamId: this.streamId, seq: this.ackedSeq });
  }
}
