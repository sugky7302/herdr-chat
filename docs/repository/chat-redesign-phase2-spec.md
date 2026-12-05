# Phase 2 實作規格：兩種終端機入口（原生 attach + xterm 抽屜）

> 目標：讓使用者能看到並操作真正的 TUI。兩個入口：(1) 側邊欄內嵌 xterm 抽屜（唯讀鏡像 + 可打字），(2) 一鍵在 VS Code Editor 開啟原生 `hc attach` 終端機（全互動逃生艙）。
> 先決事實（已由技術驗證確認）：`terminal.read` 一律 strip ANSI；**唯一拿 raw ANSI 的是 `terminal.attach`（framed）**。因此本階段必須新增一套 framed 連線。

## 背景（請先讀懂）

- `src/herdr/client.ts`：現有 `RpcConnection` 是 newline-JSON，`hello {generation:1}`，無 framed、無 attach 包裝。
- `src/herdr/runtime.ts`：`readScreen()`/`send()`/`keys()`/`interrupt()` 等既有封裝；`HerderRuntime` 持有 pane 身分對映。
- `src/controller.ts`：`showScreen`/`sendKeys`/`chooseOption`、`readScreen()`、`pushTranscript`（Phase 1 已事件化）。
- `src/extension.ts`：`HerdrViewProvider`、指令註冊、`FromWebview` 訊息分派。
- `src/shared.ts`：host↔webview 契約。
- `webview/chat.ts`：`renderDialog()`（目前是 18 行 `<pre>` + SCREEN_KEYS 按鍵）、composer 工具列。
- `webview/main.ts`：訊息路由。
- `package.json` + `esbuild.mjs`：webview bundle 設定。

## herdr-core attach 協定（來自 schema + 技術驗證）

- `hello {framed:true}` 把連線切成 framed 模式。
- `terminal.attach` 協商 `observe` 與 `resize_notifications`；回傳 `AttachResult {channel, terminal, resize_notifications, automatic_input}`。
- 資料以 DATA frame 送出（含 ANSI）；RESIZE/FOCUS/CLOSE 控制串流；keys 以 DATA frame 寫入。
- 「串流 loss 會結束該 stream（即使 terminal keep），需在 restarted 事件後 re-attach」。

## 交付項目（依序）

### 1. framed attach 連線（新增 `src/herdr/attach.ts`）
- 實作 `FramedConnection`：`hello {framed:true}` 後解析 framed 訊息（區分 DATA/RESIZE/…控制訊框），與現有 newline-JSON 連線分開。
- 提供 `attach(pane, { cols, rows }): Promise<AttachStream>`，`AttachStream` 介面：
  ```ts
  { write(data: Buffer|string): void; resize(cols:number, rows:number): void;
    close(): void; onData(cb:(data:string)=>void): void; onClose(cb:(reason?:string)=>void): void }
  ```
- 處理 re-attach：收到 terminal restarted 事件或串流關閉時，通知呼叫端。

### 2. runtime 封裝（`src/herdr/runtime.ts`）
- 新增 `HerderRuntime.attach(paneId, { cols, rows }): Promise<AttachStream>`，內部用 pane 身分（core/terminal/session）找到 terminal address 再走 `src/herdr/attach.ts`。
- 保留 `readScreen()` 作為能力不足時的純文字 fallback。

### 3. 原生終端機入口（新增 `src/herdr/nativeTerminal.ts`）
- `openNativeTerminal(paneId)`：用 `vscode.window.createTerminal({ name, pty })` 建立 Pseudoterminal，`location` 用 `TerminalLocation.Editor`（或 Panel）。
- pty 內部 `shellPath`/`shellArgs` 啟動 `hc attach <terminal>`（透過 `resolveCommandPath`/`loginShellArgv` 取得可執行路徑與登入環境）；沿用 `HC_SESSION`/`HC_SOCKET` 環境變數。
- 依 pane 身分重用 terminal：同 pane 重複開啟不重複建立，切 pane 切換 attach 目標。
- 附接前核對寫入權限；投遞中的訊息（`delivering`）先暫停此視窗對該 pane 的寫入，避免雙 client 同時操作同一回合。
- `Ctrl+\`（herdr 預設 detach）或關閉 terminal 後，核對 pane 身分再恢復 webview 寫入。

### 4. xterm 抽屜（新增 `webview/terminalDrawer.ts`）
- 引入 `@xterm/xterm` + `@xterm/addon-fit`。
- 抽屜開合狀態、可調高度；只有「開啟中 pane」才建立/訂閱串流；切 pane 或關閉時釋放串流（**全域複用單一 xterm 實例**，切 pane 時 `reset()` 重放新 pane 緩衝，避免多實例記憶體問題）。
- 依序寫入：先套用尺寸（resize），再 `write()` 後續資料；host 補 `CREDIT` 做背壓（寫入完成後回報已處理 seq）。
- `attachCustomKeyEventHandler` 放行 VS Code/herdr 全域熱鍵；明確定義「終端機聚焦模式」（focus 才吃鍵，Esc 釋出焦點回 composer）。
- 唯讀鏡像模式與可打字模式可切換；打字走 `terminalInput` → host `attach.write`（未來接）。

### 5. 訊息契約（`src/shared.ts`）
- Host→webview：
  ```ts
  { type:'terminalFrame', paneId, seq:number, reset?:boolean, cols?:number, rows?:number, data?:string, close?:string }
  ```
- Webview→host：
  ```ts
  { type:'terminalSubscribe', paneId }
  { type:'terminalUnsubscribe', paneId }
  { type:'terminalAck', paneId, seq:number }
  { type:'terminalInput', paneId, data:string }
  { type:'openNativeTerminal', paneId }
  ```
- `webview/main.ts` 路由這些訊息；`src/extension.ts` 分派 `openNativeTerminal`。

### 6. 組態（`package.json` + `esbuild.mjs`）
- 加入並 bundle `@xterm/xterm`、`@xterm/addon-fit`（含 xterm.css）。

## 驗收標準

- `npx tsc --noEmit` 無錯誤；`npm test` 全部通過（不得回歸 Phase 1 的 219 個）。
- 原生終端機：能對目前 pane 開啟 `hc attach`，看到 ANSI/進度條/scrollback，可互動打字，`Ctrl+\` 卸離後 webview 恢復寫入。
- xterm 抽屜：ANSI 色彩/box-drawing 正確顯示、可捲動、打字透傳、focus/Esc 焦點管理正常。
- 多 pane 切換：抽屜內容正確切換、不洩漏串流、記憶體不暴增。
- 不破壞 herdr-app 桌面排版（抽屜不送 resize 給遠端 PTY，或用固定邏輯寬度）。

## 約束

- 不要動 Phase 1 的 tailer/增量邏輯，除非 review 發現必須修的 bug。
- 不要改協作（collaboration）、記憶（memory）、settings。
- 若 `@xterm/xterm` 安裝/打包受阻（離線或 CSP 限制），先交付「原生終端機入口 + 純文字 `<pre>` 差量更新」，並在回報中說明。
- 每完成一個交付項目就跑一次 typecheck/test。

## 完成後回報
- 改了哪些檔案、attach 協定怎麼接、re-attach/背壓/focus 怎麼處理。
- 遇到的障礙與未完成事項（尤其 xterm 打包與原生終端機的實際行為）。
