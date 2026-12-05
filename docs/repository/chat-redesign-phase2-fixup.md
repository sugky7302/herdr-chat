# Phase 2 殘留修復規格（codex 複審第二輪）

> 修復 Phase 2 終端機雙入口的已知殘留。來源：`chat-redesign-phase2-verification.md` 第 10 節 + codex 複審第二輪結論。

## 問題與修法

### F1（P1）原生占用缺少反向互斥
- 現況：`nativeTerminals.hasActive(paneId)===true` 時，聊天 `send()` 仍會呼叫 `deliverNow()`；自動佇列與確認操作（`chooseOption`）也沒檢查原生占用。
- 修法：抽一個共用閘 `assertWritable(paneId, { requireNoNative: true })`，讓 `send`/`deliverNow`/自動佇列/`chooseOption`/`interrupt` 在原生終端佔用時拒絕或提示；原生終端機卸離後重核身分再解除。
- 位置：`src/controller.ts`（`deliverNow`、`send`、`chooseOption`、`interrupt`）。

### F2（P1）切換流程輸入邊界 + 唯讀/打字競態
- 現況一：host 只核對串流的 `paneId`，未核對「目前 pane + 訂閱代次」；目前 pane=B 時，舊 A 串流仍接受 A 的輸入。
- 現況二（競態）：同 pane 的新「唯讀」附接先完成、舊「打字」附接晚到時，舊串流覆蓋新串流，兩條都沒關閉。
- 修法：`terminalStream` 增加 `generation`（每次 subscribe/模式切換 +1）與 `mode`；`terminalInput`/`terminalAck`/關閉事件都驗證 `paneId + generation + stream 實例`；晚到的舊附接結果直接丟棄並關閉其串流。
- 位置：`src/controller.ts`（`subscribeTerminal`、`terminalInput`、`terminalAck`、串流 close handler）、`webview/terminalDrawer.ts`。

### F3（P2）內頁/隱藏未釋放串流
- 現況：切到協作/記憶頁（移除抽屜 DOM + `openPane(null)`）或隱藏 Webview 時，串流未釋放；目前只有 `view.onDidDispose` 會 `releaseTerminal()`。
- 修法：抽屜離開 DOM（task page ≠ chat、或 `openPane(null)`）時送 `terminalUnsubscribe`；Webview 可見性（`view.onDidChangeVisibility` 或 `retainContextWhenHidden` 的對應事件）變 hidden 時釋放，visible 時重訂。`resizeNotifications` 在唯讀模式協商（不拿遠端尺寸控制）。
- 位置：`webview/task.ts`（頁面切換）、`webview/terminalDrawer.ts`、`src/extension.ts`（visibility）、`src/controller.ts`。

### F4（P2）背壓 credit 與首屏/UTF-8
- 現況：資料 seq 2 的 `write()` 未完成時，尺寸訊框 seq 3 先送 ACK，host 累計清除 seq 2；首屏 DATA 在註冊串流前被丟；UTF-8 跨訊框損壞。
- 修法：
  - host 端 `attach.ts`：先緩衝首批訊框（RPC 回覆/RESIZE/首屏 DATA 一起到時不丟），保留原始位元組，依序處理。
  - webview 端：`terminalAck` 只回報「已連續消費的 seq」（用 `term.write(data, callback)` 的 callback 依序 ack，非同步完成前不 ack 後面 seq）。
  - host 端 `terminalAck`：只累計清除連續 seq，跳號不清。
- 位置：`src/herdr/attach.ts`、`webview/terminalDrawer.ts`、`src/controller.ts`。

### F5（P2）全域熱鍵缺口
- 現況：Linux 切 agent 熱鍵 `Ctrl+Alt+[` 仍交給 xterm（被編碼成 `ESC+[`）；過度排除 `Ctrl+Shift` 擋掉本來可送出的 NUL。
- 修法：`attachCustomKeyEventHandler` 精確放行 VS Code 全域熱鍵（含 `Ctrl+Alt+[`/`]`、`Ctrl/Cmd+Shift+字母`、`Ctrl/Cmd+,`、`Ctrl/Cmd+`` ` ``、F1），只攔截「明確該進終端機」的鍵；不要用寬鬆的 `Ctrl+Shift` 全擋。
- 位置：`webview/terminalDrawer.ts`。

### F6（測試補強）
- 補：反向投遞互斥（native 佔用時 send/queue/confirm 被拒）、同 pane 模式競態（晚到舊附接被丟棄）、切頁/隱藏釋放、混合訊框 ACK 順序、熱鍵放行。
- 現有 `test/terminal-gating.test.mts` 的 session 案例只改 `instanceId`，release/open 未驗證順序、未呼叫真 `NativeTerminalManager`/`releaseTerminal()`——補上真實物件路徑。

## 驗收
- `npx tsc --noEmit` 0 錯誤、`npm test` 全過（不得回歸 238）、`npm run build` 成功。
- 約束：不動 Phase 1 tailer/增量、不動協作/記憶/settings 業務邏輯（只動它們切頁時觸發的 terminal 釋放）。

## 回報
- 每項 F1–F6 怎麼修、改了哪些檔案、新增哪些測試、未完成項。
