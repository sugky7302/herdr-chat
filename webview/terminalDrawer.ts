// 側邊欄內嵌 xterm 抽屜：全域複用單一 xterm 實例，顯示 framed attach 串流的 ANSI 畫面。
// - 唯讀鏡像（預設）與可打字模式可切換；打字透傳 terminalInput → host attach.write。
// - 尺寸套用遠端 PTY 的 cols/rows（reset frame），不送 resize 給遠端，避免破壞 herdr-app 版面。
// - 焦點模式：打字模式下 focus 才吃鍵，Esc 釋出焦點回 composer。

import '@xterm/xterm/css/xterm.css';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { t } from '../src/l10n.ts';
import type { FromWebview, ToWebview } from '../src/shared';

type TerminalFrame = Extract<ToWebview, { type: 'terminalFrame' }>;

export class TerminalDrawer {
  readonly root: HTMLElement;
  private readonly term: Terminal;
  private readonly fit: FitAddon;
  private readonly host: HTMLElement;
  private readonly modeButton: HTMLButtonElement;
  private readonly label: HTMLElement;
  private paneId: string | null = null;
  private opened = false;
  private lastSeq = 0;
  private interactive = false;
  private ready = false;

  constructor(
    private readonly send: (message: FromWebview) => void,
    private readonly onOpenChange: () => void,
  ) {
    this.root = document.createElement('section');
    this.root.className = 'terminal-drawer';
    this.root.hidden = true;
    this.root.setAttribute('aria-label', t("Terminal"));

    const header = document.createElement('div');
    header.className = 'terminal-drawer-header';
    this.label = document.createElement('span');
    this.label.className = 'terminal-drawer-label';
    this.label.textContent = t("Terminal (read-only mirror)");
    this.modeButton = document.createElement('button');
    this.modeButton.type = 'button';
    this.modeButton.className = 'secondary small';
    this.modeButton.textContent = t("Typing mode");
    this.modeButton.onclick = () => this.setInteractive(!this.interactive);
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'icon-button';
    close.title = t("Close terminal drawer");
    close.setAttribute('aria-label', t("Close terminal drawer"));
    close.onclick = () => this.close();
    header.append(this.label, this.modeButton, close);

    this.host = document.createElement('div');
    this.host.className = 'terminal-drawer-host';

    this.root.append(header, this.host);

    this.term = new Terminal({
      cursorBlink: true,
      scrollback: 5000,
      convertEol: false,
      disableStdin: true,
      fontSize: 12,
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, 'Liberation Mono', monospace",
    });
    this.fit = new FitAddon();
    this.term.loadAddon(this.fit);
    this.term.onData((data) => {
      if (!this.interactive || !this.paneId) return;
      this.send({ type: 'terminalInput', paneId: this.paneId, data });
    });
    this.term.attachCustomKeyEventHandler((event) => {
      if (event.type !== 'keydown') return true;
      // Esc 釋出焦點回 composer（只在打字模式下攔截）。
      if (event.key === 'Escape' && this.interactive) {
        this.releaseFocus();
        return false;
      }
      // 放行 VS Code 全域熱鍵（不交給終端機）：命令面板、設定、切換 VS Code 終端機。
      const mod = event.ctrlKey || event.metaKey;
      if (mod && event.shiftKey && event.key.length === 1) return false;
      if (mod && (event.key === ',' || event.key === '`')) return false;
      if (event.key === 'F1') return false;
      return true;
    });
    this.term.onResize(() => {
      // 不送 resize 給遠端 PTY；xterm 保持與遠端相同的邏輯格線。
    });
  }

  get isOpen(): boolean {
    return this.opened;
  }

  currentPaneId(): string | null {
    return this.paneId;
  }

  /** 開啟抽屜並訂閱某 pane 的串流。同 pane 重複呼叫無作用。 */
  open(paneId: string): void {
    if (this.opened && this.paneId === paneId) return;
    this.attachTo(paneId);
    this.opened = true;
    this.root.hidden = false;
    this.onOpenChange();
    requestAnimationFrame(() => {
      if (this.ready) this.term.focus();
    });
  }

  /** pane 切換時，若抽屜開著，改成訂閱新 pane（不觸發整頁重繪）。 */
  syncPane(paneId: string): void {
    if (!this.opened || this.paneId === paneId) return;
    this.attachTo(paneId);
  }

  private attachTo(paneId: string): void {
    if (!this.ready) {
      this.term.open(this.host);
      this.ready = true;
    }
    if (this.opened && this.paneId) this.unsubscribe(this.paneId);
    this.paneId = paneId;
    this.lastSeq = 0;
    // 唯讀模式要求 observe，避免拿到遠端尺寸控制；打字模式才允許輸入。
    this.send({ type: 'terminalSubscribe', paneId, observe: !this.interactive });
  }

  /** 關閉抽屜並釋放串流。silent 不觸發整頁重繪（呼叫端自己會 render）。 */
  close(silent = false): void {
    if (!this.opened) return;
    if (this.paneId) this.unsubscribe(this.paneId);
    this.opened = false;
    this.paneId = null;
    this.root.hidden = true;
    this.setInteractive(false, true);
    if (!silent) this.onOpenChange();
  }

  /** 切換抽屜：開著就關，否則開啟並訂閱該 pane。 */
  toggle(paneId: string): void {
    if (this.opened && this.paneId === paneId) this.close();
    else this.open(paneId);
  }

  /** 處理 host 送來的 terminalFrame。 */
  handleFrame(frame: TerminalFrame): void {
    if (frame.paneId !== this.paneId) return;
    if (frame.seq <= this.lastSeq && !frame.reset) return; // 略過晚到/重複
    this.lastSeq = frame.seq;
    if (frame.reset) {
      if (frame.cols && frame.rows) this.term.resize(frame.cols, frame.rows);
      else this.safeFit();
      this.term.reset();
    }
    if (frame.cols && frame.rows && !frame.reset) this.term.resize(frame.cols, frame.rows);
    if (frame.close !== undefined) {
      this.applyInteractive(false);
      this.label.textContent = frame.close ? t("Terminal disconnected: {0}", frame.close) : t("Terminal disconnected");
    }
    // 背壓：DATA 在 xterm 寫完後才 ACK，credit 才回報，避免高流量淹沒。
    if (frame.data) {
      this.term.write(frame.data, () => this.ack(frame));
    } else {
      this.ack(frame);
    }
  }

  private ack(frame: TerminalFrame): void {
    this.send({ type: 'terminalAck', paneId: frame.paneId, seq: frame.seq });
  }

  private unsubscribe(paneId: string): void {
    this.send({ type: 'terminalUnsubscribe', paneId });
  }

  private applyInteractive(interactive: boolean): void {
    this.interactive = interactive;
    this.term.options.disableStdin = !interactive;
    this.modeButton.textContent = interactive ? t("Read-only") : t("Typing mode");
    this.modeButton.classList.toggle('toggled', interactive);
    this.label.textContent = interactive ? t("Terminal (typing)") : t("Terminal (read-only mirror)");
  }

  private setInteractive(interactive: boolean, silent = false): void {
    if (this.interactive === interactive) return;
    this.applyInteractive(interactive);
    // observe 是 per-attach 旗標：切模式時重訂，讓唯讀真的 observe、打字真的可輸入。
    if (this.opened && this.paneId) {
      const paneId = this.paneId;
      this.unsubscribe(paneId);
      this.send({ type: 'terminalSubscribe', paneId, observe: !interactive });
    }
    if (interactive) {
      requestAnimationFrame(() => this.term.focus());
    } else if (!silent) {
      this.releaseFocus();
    }
  }

  private releaseFocus(): void {
    this.term.blur();
    this.host.blur();
    const input = document.querySelector<HTMLTextAreaElement>('.composer textarea');
    input?.focus();
  }

  private safeFit(): void {
    try {
      this.fit.fit();
    } catch {
      // 未連接 DOM 時忽略。
    }
  }
}
