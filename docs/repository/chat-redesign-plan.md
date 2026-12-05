# agent 對話頁面重新設計

**採用 D。** 使用者在側邊欄閱讀對話、管理佇列、回應確認畫面及查看即時 TUI。需要完整鍵盤操作時，從同一頁開啟已附接該 pane 的 VS Code 終端機。

## 現況與根因

- **資料流。** `Controller` 以 Core 事件和 1.5 秒輪詢觸發更新。`pushTranscript()` 送出完整快照。四種 agent 各有 JSONL parser，`TranscriptSource.fromFile()` 在檔案變更後重讀整檔。紀錄更新受寫入頻率限制。 [Controller](../../src/controller.ts#L165) · [TranscriptSource](../../src/transcript/source.ts#L33)
- **渲染。** `ChatView.renderBody()` 略過相同內容。內容變更時仍重建訊息區。還原 `scrollTop` 無法補償上方內容高度變動。工具卡只保留摘要。 [ChatView](../../webview/chat.ts#L254) · [工具摘要](../../src/transcript/parse.ts#L12)
- **互動。** 下拉選單已有焦點修補。輸入區仍會因背景資料更新而重繪部分元件。`renderDialog()` 只預覽末 18 行純文字，另提供確認選項和固定按鍵。 [確認卡](../../webview/chat.ts#L1123)
- **一致性。** 晚到快照只比對 `paneId`，同一 pane 換 session 時可能串錯。確認畫面也可能在 `idle` 出現，須持續偵測。 [快照發送](../../src/controller.ts#L648)

## 方案比較

| 方案 | 使用價值與限制 |
| --- | --- |
| A．原生 VS Code 終端機 | `createTerminal()` 執行 `hc attach`，支援完整 TUI。使用者需切換焦點。附接者可能取得尺寸控制權。 |
| B．xterm.js 快照鏡像 | `hc read` 可提供畫面與歷史文字。上游使用 `plain_text()`，缺少 ANSI 與逐幀輸出。反覆追加會重複歷史。 |
| C．富文字聊天 | 適合閱讀 Markdown、語法高亮、行內 diff 及摺疊工具呼叫。ANSI 轉 HTML 適合靜態輸出。即時文字增量取決於 agent 後端。 |
| D．聊天加終端機 | 保留聊天、協作與記憶。以 Core 的 `terminal.attach` 提供即時 TUI。需維護串流生命週期、尺寸順序及背壓。 |

[VS Code Terminal API](https://code.visualstudio.com/api/references/vscode-api#TerminalOptions) · [Core 純文字畫面](https://github.com/herdrdev/herdr-core/blob/v0.1.22/crates/herdr-core/src/runtime.rs#L800-L808) · [Core 附接協定](https://github.com/herdrdev/herdr-core/blob/v0.1.22/schema/README.md#attach-streams)

## 版面與操作

保留 `TaskView` 的對話、協作、記憶和 agent 切換。聊天由上至下顯示狀態、訊息、確認卡、佇列及輸入區。輸入區保留 model／effort、`/`、`@` 和附件。按「終端機」展開可調高度的唯讀抽屜。窄欄可橫捲。按「在 VS Code 終端機操作」開啟原生終端機。狀態列區分「紀錄更新」與「即時串流」。

## 資料流與契約

| 路徑 | 契約 |
| --- | --- |
| Host → 聊天 | `transcript` 傳初始或重同步快照。`transcriptPatch` 傳 `revision`、`append`、`updateLast`、`removeIds` 及 `meta`。`meta` 缺欄保留現值，`null` 清除現值。 |
| Host → 終端機 | `terminalFrame` 傳 `seq` 和重置、尺寸、VT 位元組或關閉原因。先套用尺寸，再寫入後續資料。 |
| Webview → Host | `transcriptResync` 要求快照。`terminalSubscribe`／`terminalUnsubscribe` 管理串流。`terminalAck` 回報已處理序號。`openNativeTerminal` 請求附接。 |

快照與增量帶 `paneId`、Core／終端機實例／session 身分及訂閱代次。遇舊代次就丟棄。遇缺號就重同步。`ChatMessage.id` 優先採來源 ID。無來源 ID 時，以檔案身分、紀錄起始位元組及區塊序號組成。文字追加時沿用 ID。

## 實作與驗收

### Phase 1．增量讀取與穩定渲染

在 `src/transcript/tailer.ts` 新增 `TranscriptTailer`。`source.ts` 首次載入快照，後續用 `fs.watch` 喚醒尾讀。以位元組偏移讀取，緩衝不完整的 UTF-8 紀錄。`parse.ts` 共用快照與增量的解析規則，保留訊息合併及用量去重。遇截斷或替換時重建快照。`Controller.pushTranscript()` 合併同一訂閱的並行讀取。Core 事件用於狀態與校正，慢速輪詢補漏。保留既有佇列與確認畫面的更新。

在 `src/shared.ts` 定義契約。`webview/main.ts` 驗證代次和版本，再交給 `ChatView.applyPatch()`。依 ID 更新節點及各輸入區元件。驗收涵蓋四種 parser 的快照與增量一致、無變更時零重讀、快速切 pane 和同 pane 換 session。用 `test/webview.test.mts` 驗證既有節點、選字、捲動錨點、中文組字、摺疊狀態及選單。 [Phase 1 實作規格](chat-redesign-phase1-spec.md)

### Phase 2．兩種終端機入口

在 `src/herdr/attach.ts` 以 `hello({ framed: true })` 建立獨立連線，再以 `terminal.attach` 協商 `observe` 與 `resize_notifications`。`runtime.ts` 沿用 Core 路由與 pane 身分。`webview/terminalDrawer.ts` 用 xterm.js 依序渲染，`write()` 完成後由 host 補 `CREDIT`。隱藏、切 pane 或關閉時釋放串流。能力不足時顯示 `terminal.read` 純文字。

`HerdrViewProvider.handle()` 呼叫 `src/herdr/nativeTerminal.ts`，以 `shellPath`／`shellArgs` 啟動 `hc attach`。沿用 `HC_SESSION`／`HC_SOCKET`，依身分重用終端機。附接前核對寫入權限，待進行中的投遞結束後暫停此視窗對該 pane 的寫入。以 `Ctrl+\` 卸離或關閉原生終端機後，核對身分再恢復。驗證 ANSI、捲動歷史、尺寸切換、焦點、背壓、重連與卸離。 [xterm.js 流量控制](https://xtermjs.org/docs/guides/flowcontrol/)

### Phase 3．富文字與即時文字增量

`webview/markdown.ts` 加入語法高亮和結構化 diff。`chat.ts` 保留短摘要，展開時呈現來源可提供的工具細節。檔案連結由 host 解析 worktree 路徑，再開啟對應行。以 `esbuild.mjs` 與 `package.json` 封裝所需資源。

在 `src/transcript/stream.ts` 先為受控的新 Codex session 接入 `item/agentMessage/delta` 和 `turn/diff/updated`，再接 Claude Agent SDK 的 `includePartialMessages`。由同一後端處理送出、核准與取消。既有 TUI 與 Pi／Agy 沿用紀錄更新。驗證文字增量早於最終回覆、最終內容一致、重連無重複，以及協作與記憶行為。 [Codex 事件](https://learn.chatgpt.com/docs/app-server#events) · [Claude 串流](https://code.claude.com/docs/en/agent-sdk/streaming-output)

每階段以 `npm run typecheck` 和 `npm test` 驗收。加入終端機或高亮資源後再跑 `npm run build`。

## 風險與延伸

抽屜只渲染可見 pane，限制捲動歷史與待處理資料量。沿用 Core 列欄尺寸，抽屜開合不改變 herdr-app 排版。唯讀抽屜保留複製與切換快捷鍵。原生模式的快捷鍵由 VS Code 管理。切換回聊天時恢復輸入焦點。

需要寬版畫面時，可將鏡像開到 `WebviewPanel`。可用 Terminal Profile 增加原生入口，或沿用 `HerdrRuntime.focusPane()` 跳到桌面 pane。受控 Codex 可試用 `codex --remote` 共用後端。共用前須驗證輸入仲裁，避免兩個介面同時操作同一回合。 [Codex TUI 連線](https://learn.chatgpt.com/docs/app-server#connect-the-cli-terminal-ui)
