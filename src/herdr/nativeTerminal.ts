// 原生 VS Code 終端機入口：用真正的 integrated terminal（真 PTY）跑 `hc attach <address>`。
// hc 0.1.23 的 attach 需要 TTY（pipe spawn 會 exit 2「attach needs a terminal」），
// 因此不用 Pseudoterminal + pipe，而是 createTerminal({ shellPath, shellArgs }) 讓 VS Code 給它真 PTY。
// - 依 pane 身分重用：同 pane 重複開啟不重複建立，切 pane 切換 attach 目標。
// - 附接前由呼叫端核對寫入權限；關閉/卸離後回報，讓 webview 恢復寫入。
// - Ctrl+\ 是 herdr 預設的 detach 快捷鍵，交給 hc 自己處理。

import * as vscode from 'vscode';
import type { HerdrRuntime } from './runtime.ts';

/** 管理多個 pane 的原生終端機（每個 pane 一個），並回報關閉事件。 */
export class NativeTerminalManager implements vscode.Disposable {
  private readonly terminals = new Map<string, vscode.Terminal>();
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly runtime: HerdrRuntime,
    private readonly onClosed: (paneId: string) => void,
  ) {
    this.disposables.push(
      vscode.window.onDidCloseTerminal((terminal) => {
        for (const [paneId, candidate] of this.terminals) {
          if (candidate === terminal) {
            this.terminals.delete(paneId);
            this.onClosed(paneId);
            return;
          }
        }
      }),
    );
  }

  /** 開啟（或聚焦）某個 pane 的原生 attach 終端機。 */
  open(paneId: string, label?: string): void {
    const existing = this.terminals.get(paneId);
    if (existing) {
      existing.show();
      return;
    }
    const spec = this.runtime.nativeAttachSpec(paneId);
    const terminal = vscode.window.createTerminal({
      name: label ? `${label} · hc attach` : 'hc attach',
      shellPath: spec.executable,
      shellArgs: spec.args,
      env: spec.env,
      location: vscode.TerminalLocation.Editor,
    });
    this.terminals.set(paneId, terminal);
    terminal.show();
  }

  /** 這個 pane 是否有一個仍在活動的原生終端機。 */
  hasActive(paneId: string): boolean {
    return this.terminals.has(paneId);
  }

  dispose(): void {
    for (const disposable of this.disposables) disposable.dispose();
    this.disposables.length = 0;
    for (const terminal of this.terminals.values()) terminal.dispose();
    this.terminals.clear();
  }
}
