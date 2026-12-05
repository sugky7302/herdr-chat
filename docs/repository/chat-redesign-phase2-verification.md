# Phase 2 人工驗證 Checklist（原生終端機 + xterm 抽屜）

> 對應規格：[chat-redesign-phase2-spec.md](chat-redesign-phase2-spec.md)  
> 涵蓋模組：`src/herdr/attach.ts`、`src/herdr/nativeTerminal.ts`、`src/herdr/runtime.ts`、`src/controller.ts`、`src/shared.ts`、`src/extension.ts`、`webview/terminalDrawer.ts`、`webview/chat.ts`、`webview/main.ts`

---

## 0. 前置準備

- [ ] 執行 `npm run build`（確認產出 `dist/extension.js`、`dist/webview.js`、`dist/webview.css`（含 xterm CSS）與 `dist/herdr-collab.cjs`）。
- [ ] 以 F5 啟動 Extension Development Host，或執行 `npm run package` 後在 VS Code 安裝新 `.vsix` 並重新載入視窗。
- [ ] 確認本機 `herdr-core`（`hc`）運作中，且同時開啟 `herdr-app` 桌面視窗以便對照排版。
- [ ] 在同一個 worktree / tab 內至少準備 **3 個存活 pane**：
  - Pane A：運作中的 agent（如 Claude Code / Codex / Pi / Antigravity）。
  - Pane B：另一個 agent。
  - Pane C：空白 shell 終端機（`__shell__`），用來做高速輸出背壓與重啟測試。
- [ ] 開啟 `Developer: Open Webview Developer Tools`（Console / Elements / Memory），確認載入對話頁時無 CSP 違規（`style-src` 正常載入 `webview.css`）與未處理例外。

---

## 1. 原生終端機入口（`hc attach`）

對應實作：`src/herdr/nativeTerminal.ts`、`src/herdr/runtime.ts`（`nativeAttachSpec`）、`src/controller.ts`（`openNativeTerminal`）、`webview/main.ts`

- [ ] **1.1 一鍵開啟至 Editor 分頁**
  - **操作**：進入 Pane A 對話頁，點擊工具列的外部開啟按鈕「在 VS Code 終端機開啟（hc attach）」（`Open in VS Code terminal (hc attach)`）。
  - **預期**：在主編輯區（`TerminalLocation.Editor`）開啟分頁，標題為 `<pane 名稱/agent> · hc attach`，呈現該 pane 的即時 TUI 畫面（含 ANSI 色彩、box-drawing、進度條與 scrollback），且可直接輸入文字、方向鍵與互動選單。
- [ ] **1.2 開啟原生終端時自動關閉側邊欄抽屜**
  - **操作**：先打開 Pane A 的 xterm 抽屜，再點「在 VS Code 終端機開啟（hc attach）」。
  - **預期**：側邊欄 xterm 抽屜自動關閉，並送出 `terminalUnsubscribe` 釋放該 pane 的 framed 串流。
- [ ] **1.3 同 Pane 重複開啟不重複建立**
  - **操作**：保持 Pane A 的原生終端分頁開啟，將焦點切回其他編輯器分頁，再點一次 Pane A 的「在 VS Code 終端機開啟（hc attach）」。
  - **預期**：直接聚焦原本的 Pane A 終端分頁，不建立第二個重複分頁。
- [ ] **1.4 不同 Pane 分別開啟**
  - **操作**：切到 Pane B 並點擊「在 VS Code 終端機開啟（hc attach）」。
  - **預期**：為 Pane B 開啟獨立的 `<Pane B> · hc attach` 分頁，與 Pane A 分頁各自附接正確的 terminal address。
- [ ] **1.5 實機 PTY 行為檢查（高風險觀察點）**
  - **操作**：在原生終端分頁中打字、按 `Enter`、`Tab`、`↑↓`、拖拉調整 Editor 分頁寬度，並觸發全螢幕 TUI 畫面（如確認選單或 `vim`/`less`）。
  - **預期**：輸入無雙重回顯、無「stdin is not a tty」錯誤、TUI 排版與方向鍵操作正常。
  - **備註**：目前 `HcAttachPty` 以 `child_process.spawn` 管線連接 `hc attach` 且未實作 `setDimensions`，若實測出現非 TTY 報錯或調整分頁尺寸無效，需記錄為缺陷回報。

---

## 2. xterm 抽屜（ANSI 顯示、模式切換與桌面排版）

對應實作：`webview/terminalDrawer.ts`、`webview/chat.ts`、`webview/style.css`、`src/controller.ts`（`subscribeTerminal`）

- [ ] **2.1 開啟與預設唯讀狀態**
  - **操作**：在 Pane A 點擊工具列按鈕「切換即時終端機（ANSI）」（`Toggle live terminal (ANSI)`）。
  - **預期**：
    - 訊息列表與輸入框之間展開 `.terminal-drawer` 抽屜，按鈕呈 `.toggled`（`aria-pressed="true"`）。
    - 標題顯示「終端機（唯讀鏡像）」（`Terminal (read-only mirror)`），模式按鈕顯示「打字模式」（`Typing mode`）。
    - 畫面正確顯示 ANSI 16/256/truecolor 色彩、box-drawing 框線、游標與即時 spinner。
- [ ] **2.2 捲動與抽屜高度調整**
  - **操作**：在抽屜內用滑鼠滾輪／觸控板向上捲動檢視歷史輸出（`scrollback: 5000`），並拖拉抽屜下緣調整高度（`resize: vertical`，範圍 `120px` ~ `60vh`）。
  - **預期**：捲動流暢無錯位；高度變更後訊息區與輸入框維持正常排版，不遮擋 composer。
- [ ] **2.3 關閉按鈕可視性與功能**
  - **操作**：觀察抽屜標頭最右側的關閉按鈕（`aria-label="關閉終端機抽屜"`），點擊它。
  - **預期**：抽屜隱藏、工具列按鈕取消 `.toggled` 狀態，host 端收到 `terminalUnsubscribe` 並關閉對應 `AttachStream`。
  - **備註**：檢查關閉按鈕視覺上是否空白看不見（`terminalDrawer.ts` 建立按鈕時未填入 `×` 或 icon 元素，實測請特別確認）。
- [ ] **2.4 不破壞 `herdr-app` 桌面視窗排版**
  - **操作**：同時開啟 `herdr-app` 桌面視窗（寬度 ≥100 cols）與窄側邊欄（約 350px）的 xterm 抽屜；反覆拖拉 VS Code 側邊欄寬度與抽屜高度。
  - **預期**：`herdr-app` 桌面終端機的欄寬與 TUI 排版完全不變、不出現異常折行；抽屜內的 xterm 維持遠端 PTY 的邏輯欄列數（超出窄側邊欄時以 `.terminal-drawer-host` 水平捲動檢視），且不會送出 `FRAME_RESIZE` 給遠端。
- [ ] **2.5 唯讀鏡像 vs 打字模式**
  - **操作**：
    1. 預設唯讀模式下點擊抽屜並按鍵（如輸入 `abc`、`Enter`）。
    2. 點擊「打字模式」按鈕，於抽屜輸入指令（如在 Pane C 打 `echo hello` + `Enter`），再測試方向鍵與 `Ctrl+C`。
    3. 點擊「唯讀」按鈕切回唯讀模式後再按鍵。
  - **預期**：
    1. 唯讀模式下按鍵不透傳，遠端無反應。
    2. 切換後標題變「終端機（打字）」、按鈕變「唯讀」且呈 `.toggled`，所有打字／方向鍵／`Ctrl+C` 即時透過 `terminalInput` 送往遠端並回顯。
    3. 切回唯讀後標題恢復「終端機（唯讀鏡像）」、焦點退回 composer，按鍵不再送出。

---

## 3. Focus / Esc 與熱鍵管理

對應實作：`webview/terminalDrawer.ts`（`attachCustomKeyEventHandler`、`releaseFocus`）

- [ ] **3.1 打字模式下按 `Esc` 釋出焦點回 composer**
  - **操作**：開啟 Pane A 的抽屜並切換至「打字模式」，確認焦點在 xterm 內，按下 `Esc`。
  - **預期**：
    - 焦點立即移回下方 `.composer textarea`（可直接接著輸入聊天訊息）。
    - `Esc` 被攔截（不送往遠端終端，正在工作的 agent 不會被中斷）。
    - 抽屜本身保持開啟（不會被 `Esc` 關閉）。
- [ ] **3.2 點回 composer 後打字不串入終端**
  - **操作**：抽屜維持開啟（甚至停留在「打字模式」），點選下方 composer 輸入框輸入文字、使用 `/` 指令與 `@` 檔案補全。
  - **預期**：所有輸入與補全只在 composer 生效，不觸發 `terminalInput`。
- [ ] **3.3 VS Code / Herdr 全域熱鍵放行檢查**
  - **操作**：在抽屜聚焦（唯讀與打字模式各測一次）時，分別按下：
    - `Cmd+Alt+]` / `Cmd+Alt+[`（Windows/Linux：`Ctrl+Alt+]` / `Ctrl+Alt+[`，切換 agent）
    - `Cmd+Shift+P`（Command Palette）
    - `Cmd+C`（複製選取文字）
  - **預期**：全域熱鍵能正常觸發、複製選取文字有效，不被 xterm 靜默吞鍵。
  - **備註**：目前 `attachCustomKeyEventHandler` 僅對 `Escape` 回傳 `false`，其餘鍵皆回傳 `true` 交由 xterm 處理；實測若發現上述熱鍵在打字模式下被 xterm 攔截，需記錄回報。

---

## 4. 切換 Pane 與切換頁面

對應實作：`webview/main.ts`（`changeRoute`、`renderPane`）、`webview/terminalDrawer.ts`（`syncPane`、`close`）、`src/controller.ts`（`subscribeTerminal`、`unsubscribeTerminal`）

- [ ] **4.1 抽屜開啟時切換至另一 Pane**
  - **操作**：在 Pane A 開啟抽屜並確認畫面顯示 Pane A 輸出；切換至同 tab 的 Pane B（點切換列或按 `Cmd+Alt+]`）。
  - **預期**：
    - 抽屜保持開啟，畫面先清空重置再顯示 Pane B 的即時畫面，不殘留 Pane A 的舊字元。
    - 讓 Pane A 在背景持續輸出文字（例如 `while true; do date; sleep 1; done`），Pane B 的抽屜畫面完全不會混入 Pane A 的內容。
    - 切回 Pane A 時再次正常顯示 Pane A 的最新畫面。
- [ ] **4.2 離開對話頁自動關閉並取消訂閱**
  - **操作**：抽屜開啟時，點返回按鈕回到 tab 的 agent 清單，或切到協作頁、記憶頁、History、Settings。
  - **預期**：抽屜自動關閉並送出 `terminalUnsubscribe`；切回其他頁後 DevTools 中不再收到 `terminalFrame`。
- [ ] **4.3 快速連續切換 Pane（非同步競態測試）**
  - **操作**：開啟抽屜後在 1 秒內連續快速切換 Pane A → B → C → A。
  - **預期**：最終畫面穩定顯示 Pane A，且不會留下 Pane B/C 的幽靈串流（`subscribeTerminal` 應在 `await` 後比對 `this.terminalSubscribed !== paneId` 並立即關閉過期 stream）。

---

## 5. Re-attach 與斷線復原

對應實作：`src/herdr/attach.ts`、`src/controller.ts`（`onHerdrEvent`、`handleTerminalStreamClose`、`scheduleTerminalReattach`）、`webview/terminalDrawer.ts`（`handleFrame`）

- [ ] **5.1 終端機 `restarted`（keep 後重啟）自動重連**
  - **操作**：在 Pane C 開啟抽屜，於該終端輸入 `exit`（若該 pane 為 `keep: true` 桌面 pane，herdr-core 會重開新 shell 並發送 `restarted` 事件）。
  - **預期**：
    - 串流結束時抽屜標題暫時顯示「終端機已中斷」並退回唯讀模式。
    - 約 1.5 秒後自動重新 `subscribeTerminal`，收到新的 `reset` frame 並恢復顯示新 shell 提示字元。
  - **備註**：請特別觀察自動重連成功後，抽屜標頭文字是否從「終端機已中斷」恢復成「終端機（唯讀鏡像）」（`handleFrame` 目前僅在 `close !== undefined` 改標題，未在 `reset` 時復原標題文字，需確認是否殘留舊斷線提示）。
- [ ] **5.2 Framed 連線意外斷開復原**
  - **操作**：開啟抽屜後，在系統終端找出擴充功能連往 `herdr-core` 的 `hc connect` 子程序並終止（或在重連後測試），觀察抽屜反應。
  - **預期**：抽屜先顯示斷線狀態與退回唯讀，約 1.5 秒後透過新建 `FramedConnection` 自動 re-attach 恢復畫面，無需重新載入整個 VS Code 視窗。
- [ ] **5.3 關閉目標 Pane 後的錯誤處理**
  - **操作**：在 Pane C 開啟抽屜，接著透過「關閉 pane」按鈕或 `herdr-app` 關閉 Pane C。
  - **預期**：抽屜顯示中斷訊息，不造成 unhandled rejection、不無限彈出錯誤通知。

---

## 6. 背壓（CREDIT / Ack）與高速輸出

對應實作：`src/herdr/attach.ts`（`FRAME_CREDIT`）、`src/controller.ts`（`forwardTerminalData`、`terminalAck`）、`webview/terminalDrawer.ts`（`handleFrame`）

- [ ] **6.1 超過起始 Credit（256 KiB）的連續輸出**
  - **操作**：開啟 Pane C 的 xterm 抽屜，在 Pane C（或從 `herdr-app`）執行超過 512 KiB 的輸出：
    ```sh
    seq -f "line-%06.0f-0123456789abcdef0123456789abcdef" 1 15000
    ```
  - **預期**：輸出不會在約 256 KiB 處停住（代表 `terminalAck` → `FRAME_CREDIT` 正常推進），能完整跑完至 `line-015000`。
- [ ] **6.2 超大突發輸出（> 4 MiB）與 UI 回應性**
  - **操作**：在 Pane C 執行 > 4 MiB 的快速輸出（例如 `seq 1 150000` 加上 ANSI 彩色碼），同時在側邊欄捲動聊天區或操作 composer。
  - **預期**：
    - VS Code 主視窗與側邊欄維持可操作，不卡死或崩潰。
    - 輸出結束後抽屜停在最終提示字元且內容完整；若因落後 > 4 MiB 觸發 herdr-core 重繪，畫面能正確恢復而不亂碼。
  - **備註**：目前 `terminalDrawer.ts` 在呼叫 `this.term.write(frame.data)` 後立即同步送出 `terminalAck`（而非在 `term.write(data, cb)` 寫完回呼才送），超大量輸出時需特別觀察 webview 記憶體尖峰與渲染延遲。

---

## 7. 多 Pane 切換與記憶體／資源洩漏

對應實作：`webview/terminalDrawer.ts`（全域單例 `Terminal`）、`src/controller.ts`（單一 `terminalStream`）、`src/herdr/runtime.ts`（單一 `FramedConnection`）

- [ ] **7.1 全域單一 xterm 實例驗證**
  - **操作**：在 Webview DevTools Elements 面板檢查 `.terminal-drawer-host`，開啟抽屜後在 Pane A、B、C 間來回切換 20 次，並反覆開關抽屜 10 次。
  - **預期**：整個 webview DOM 中始終只有 **1 個 `.xterm` 根節點**，不會因切換而累加多個隱藏 xterm 實例。
- [ ] **7.2 Webview 記憶體穩定度**
  - **操作**：在 DevTools Memory 面板於「切換前」與「連續切換 30 次並關閉抽屜後」各執行一次 GC 並拍攝 Heap Snapshot。
  - **預期**：Heap 使用量持平或小幅波動，無隨切換次數持續成長的 `Terminal`／緩衝區洩漏。
- [ ] **7.3 Host 端串流與 `hc` 子程序無洩漏**
  - **操作**：反覆開啟／切換／關閉抽屜 15 次後，於系統終端執行 `pgrep -fl "hc connect"` 檢查執行中的子程序數量；最後關閉整個 VS Code 視窗或停用擴充功能。
  - **預期**：`hc connect` 程序數維持固定常數（命令連線 + 事件連線 + 單一 framed 連線），不隨切換次數增長；停用擴充功能時所有 `hc connect` 與 `hc attach` 子程序乾淨退出。

---

## 8. 寫入權限與並發保護

對應實作：`src/controller.ts`（`terminalInput`、`openNativeTerminal`、`delivering`、`nativeTerminals.hasActive`）

- [ ] **8.1 原生終端機啟用中時鎖定抽屜寫入**
  - **操作**：
    1. 對 Pane A 點擊「在 VS Code 終端機開啟（hc attach）」，保持該 Editor Terminal 分頁開啟。
    2. 回到側邊欄重新點開 Pane A 的 xterm 抽屜，切換為「打字模式」並輸入文字（如 `test_blocked` + `Enter`）。
  - **預期**：抽屜的打字輸入被 host 忽略（`nativeTerminals.hasActive(paneId)` 為真），原生終端機與遠端 pane 不會收到 `test_blocked`；但在原生 Editor Terminal 內直接打字可正常送出。
- [ ] **8.2 訊息投遞中（`delivering`）時暫停抽屜寫入**
  - **操作**：在 Pane A 開啟抽屜並切至「打字模式」；透過 composer 送出訊息（或觸發佇列投遞，特別在需要切換 model/effort 的較長投遞期間），於投遞尚未完成前在抽屜快速敲鍵。
  - **預期**：投遞期間抽屜鍵盤輸入不會夾雜進正在送出的指令或選單操作中；投遞結束後恢復正常打字。
- [ ] **8.3 Composer 與原生終端並存檢查（邊界觀察點）**
  - **操作**：保持 Pane A 的原生終端分頁開啟，嘗試從側邊欄 composer 送出一則訊息或排隊訊息。
  - **預期**：記錄實際行為是否會與原生終端機同時寫入同一回合（目前 `nativeTerminals.hasActive(paneId)` 僅在 `terminalInput()` 檢查，未在 `send()` / `drainQueues()` 阻擋，請依產品預期確認是否需於後續補強）。

---

## 9. `Ctrl+\` 卸離與恢復寫入

對應實作：`src/herdr/nativeTerminal.ts`（`HcAttachPty`、`onDidCloseTerminal`）、`src/controller.ts`（`NativeTerminalManager` onClosed callback）

- [ ] **9.1 使用 `Ctrl+\` 卸離原生終端機**
  - **操作**：開啟 Pane A 的原生 Editor Terminal（`hc attach`），確認焦點在該終端機內，按下 `Ctrl+\`。
  - **預期**：
    - `hc attach` 正常卸離並退出，Editor Terminal 分頁自動關閉（若 `Ctrl+\` 被 VS Code 預設快捷鍵「分割編輯器」攔截，請記錄作業系統與鍵位衝突現象）。
    - 遠端 `herdr-core` 中的 Pane A agent **保持存活**（側邊欄與 `herdr-app` 狀態不變、對話不中斷）。
- [ ] **9.2 直接關閉 Editor Terminal 分頁卸離**
  - **操作**：再次開啟 Pane A 的原生終端機，直接點擊分頁右上角 `×` 關閉。
  - **預期**：`HcAttachPty.close()` 終止 `hc attach` 子程序，遠端 agent 保持存活。
- [ ] **9.3 卸離後恢復 Webview 寫入權限與資料同步**
  - **操作**：於 9.1 或 9.2 卸離原生終端機後，立刻回到側邊欄 Pane A：
    1. 檢查剛才在原生終端機互動產生的對話／畫面是否已透過 `onClosed` 觸發的 `pushTranscript()` 同步更新。
    2. 打開 xterm 抽屜切至「打字模式」輸入按鍵，並測試從 composer 發送一則新訊息。
    3. 再次點擊「在 VS Code 終端機開啟（hc attach）」。
  - **預期**：
    1. 側邊欄對話紀錄反映原生終端機中的最新狀態。
    2. `nativeTerminals.hasActive(paneId)` 已解除，抽屜打字與 composer 送訊皆完全恢復正常。
    3. 可再次順利 re-attach 回原本存活的 Pane A。
- [ ] **9.4 卸離前原 pane 身分已變更（邊界檢查）**
  - **操作**：開啟 Pane C 的原生終端，在裡面結束原程序或切換成不同 agent，之後 `Ctrl+\` 卸離，回到側邊欄送訊。
  - **預期**：既有 session 核對機制仍生效（佇列與協作不會誤送至變更後的 session），且不造成錯誤狀態卡死。

---

## 10. 已知殘留問題（codex 第二輪複審，2026-12-05）

> 這些是「已實作、但尚未完全收口」的邊界，**需在真 VS Code 環境手動驗證**，部分需後續補丁。自動化測試無法覆蓋真實 PTY/canvas/visibility 行為。

| # | 等級 | 問題 | 位置 | 手動驗證線索 |
| --- | --- | --- | --- | --- |
| 10.1 | P1 | **原生占用缺少反向互斥**：`nativeTerminals.hasActive()===true` 時，聊天 `send()` 仍會呼叫 `deliverNow()`；自動佇列與確認操作也未檢查原生占用。 | `controller.ts:1119`、`nativeTerminal.ts:21` | 開啟原生終端後，從 composer 送訊息／排隊／點確認選項，觀察是否仍會繞過原生占用送進 agent |
| 10.2 | P1 | **切換流程仍有輸入邊界**：host 只核對串流的 `paneId`，未核對「目前 pane + 訂閱代次」；目前 pane=B 時，舊的 A 串流仍接受 A 的輸入。 | `main.ts:67`、`controller.ts:1314` | 同 tab 快速 A→B→A 反覆切換，同時在抽屜打字，確認輸入不會送到錯的 pane |
| 10.3 | P2 | **釋放只接 Webview 銷毀**：`releaseTerminal()` 只在 `onDidDispose` 觸發；切到協作/記憶內頁（移除抽屜 DOM + `openPane(null)`）時串流未釋放；Webview 隱藏未註冊 visibility 處理。 | `extension.ts:108`、`task.ts:389` | 切到「協作」或「記憶」頁並觀察 framed 串流是否仍存活（`hc` 端 / 記憶體）；縮放/隱藏側邊欄再回 |
| 10.4 | P2 | **測試不足**：session 案例只改 `instanceId`；release/open 測試未驗證順序、未呼叫真 `NativeTerminalManager`/`releaseTerminal()`。 | `test/terminal-gating.test.mts:80` | 後續補 patch 時，補「換 session（同 pane 換 agent）」「釋放→重開順序」「真 manager 生命週期」測試 |
| 10.5 | — | **實機未驗證項**：原生終端 `Ctrl+\` 卸離、Editor 分頁尺寸變更、xterm 高流量/尺寸/focus/切換（需真實 canvas）。 | — | 見本文 1.5、9.x、6.x、4.x 各節 |

---

## 驗證結論紀錄模板

| 驗證區塊 | 結果（Pass / Fail / Blocked） | 觀察與問題紀錄 |
| --- | --- | --- |
| 1. 原生終端機 | | |
| 2. xterm 抽屜 | | |
| 3. Focus / Esc | | |
| 4. 切換 Pane / 頁面 | | |
| 5. Re-attach | | |
| 6. 背壓（CREDIT） | | |
| 7. 多 Pane 記憶體 | | |
| 8. 寫入權限 | | |
| 9. `Ctrl+\` 卸離 | | |
