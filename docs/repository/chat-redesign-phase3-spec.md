# Phase 3 實作規格：富文字渲染 + 即時文字增量

> 目標：把聊天氣泡升級到 ChatGPT / Claude Code Extension 等級的閱讀體驗（語法高亮、inline diff、可展開 tool card、檔案路徑點擊跳行），並為「受控後端」的 agent 接上真正的逐 token 串流。
> 分兩軌：**3A 富文字渲染**（純 webview + parse 層，低風險、立竿見影）與 **3B 即時串流**（需新增受控後端啟動路徑，高風險，先做 spike）。

## 先決事實（來自技術驗證）

- `terminal.read` strip ANSI；`terminal.attach` 才有 raw ANSI（Phase 2 已接）。
- JSONL 尾讀只能標「紀錄更新」，不是真串流；真串流需受控後端：
  - **Codex**：App Server 在 `turn/start` 後送 `item/agentMessage/delta` + `turn/diff/updated`；`thread/resume` 載入舊對話；`codex --remote unix://PATH` 可讓 TUI 連同 server。
  - **Claude**：Agent SDK `includePartialMessages:true` → `content_block_delta`；CLI `claude -p --output-format stream-json --verbose --include-partial-messages`（同 session 雙開會共寫紀錄、可能掉訊息）。
- Pi/Agy 與既有 TUI 無此 delta 源 → 沿用「紀錄更新」。

## 背景檔案（先讀懂）

- `webview/markdown.ts`（現約 146 行，自製簡化 regex markdown，無高亮/diff）。
- `webview/chat.ts`：`renderTurns()`/`reconcileMessages()`/`reconcileExchange()`、tool card 渲染（`<details class="tool-group">`）、`renderUser`/`renderAssistant`。
- `src/transcript/parse.ts`：`summarizeToolInput()` 與 `MAX_TOOL_SUMMARY = 160`（目前硬截斷工具輸入）。
- `src/transcript/source.ts` + `tailer.ts`：Phase 1 的增量讀取（3B 的串流要和它並存，不可互相吞訊息）。
- `src/herdr/runtime.ts` / `client.ts`：agent 啟動與 send/keys 封裝（3B 若要受控後端，需新增啟動路徑）。
- `src/shared.ts`：契約。
- `package.json` / `esbuild.mjs`：bundle 高亮資源。

---

## 3A 富文字渲染（先做）

### A1. 語法高亮（`webview/markdown.ts`）
- 引入輕量高亮。**首選 `shiki`（精簡版，只 bundle 常用語言：ts/js/python/bash/json/markdown/diff/css/html）**；若 bundle 體積/CSP 有問題，退回 `highlight.js` 常用語言子集，或自製 tokenizer。
- `renderCodeBlock(lang, code)`：依 fence 語言上色；無語言時自動偵測（bash/shell 輸出 vs 程式碼）。
- 保留現有 `<pre>`/scroll 樣式，套用 theme 色票（與 webview 明暗主題一致）。

### A2. 結構化 diff（`webview/markdown.ts`）
- 新增 unified diff 渲染：````diff` 或工具輸出中的 `@@ -a,b +c,d @@` hunk。
- 每個 hunk 內 `+`/`-`/context 行分色，行首 `+`/`-` 符號可視。
- 支援 `ChatMessage.diff?: { path: string; hunks: string }`（契約見 A4）。

### A3. 完整 tool card（`webview/chat.ts` + `src/transcript/parse.ts`）
- 移除 `MAX_TOOL_SUMMARY=160` 硬截斷：`summarizeToolInput()` 改為「完整保留 input，但 tool card 預設只顯示摘要行」；展開 `<details>` 時顯示完整 input（含 diff，用 A2 渲染）。
- 大 input（> 某閾值，如 64KB）才截斷，並標明「已截斷，可到原生終端機查看完整內容」。
- tool 輸出（tool result）同樣預設摺疊、可展開。

### A4. 檔案路徑點擊跳行（`webview/chat.ts` + `src/shared.ts` + `src/controller.ts`）
- 在 markdown 內聯 code 與 tool card 中，把 `<file>:<line>` 或 `<file>` 轉成可點擊連結。
- 點擊 → webview 送 `{ type:'openFile', paneId, path, line? }` → host 用 `vscode.Uri` 解析 worktree 路徑（`gitRoot`/`checkoutPaths` 對映）→ `vscode.window.showTextDocument(uri, { selection })` 跳行。
- 路徑解析失敗（相對路徑/agent 視角 cwd）時，優先以 pane 的 `cwd`/`foreground_cwd` 為基底，再退到 worktree root。

### A5. 契約（`src/shared.ts`）
- `ChatMessage` 增補 `diff?: { path: string; hunks: string }`、`toolInput?: string`（完整，替代被截斷的 text）、`toolResult?: string`。
- 新增 webview→host：`{ type:'openFile', paneId:string, path:string, line?:number }`。

### 3A 驗收
- `tsc` 0 錯誤、`npm test` 全過、`npm run build` 成功。
- 新增測試：markdown 高亮不崩（escape HTML）、diff hunk 分色、tool card 展開保留完整 input、`openFile` 訊息與 host 路徑解析（worktree 對映單元測試）。
- 手動：深色/淺色主題下程式碼與 diff 可讀、點檔案路徑跳到正確行。

---

## 3B 即時文字增量（後做，先 spike）

### B0. Spike（先驗證，不直接落地）
- 確認能否在 herdr-core 之外，以「受控後端」啟動一個 agent，並同時拿到：(a) 逐 token delta、(b) 可送訊/核准/取消、(c) 不與既有 herdr-core terminal 模型打架。
- 對 Codex：起 `codex exec-server` / App Server，連 `item/agentMessage/delta`，驗證 `turn/diff/updated` 與 `thread/resume`。
- 對 Claude：用 `claude -p --output-format stream-json --verbose --include-partial-messages` 驗證 `content_block_delta`。
- **Spike 產出**：一份「能/不能、延遲、重連行為、雙 client 衝突」的結論，決定 3B 是否值得全面做。

### B1. 串流適配器（`src/transcript/stream.ts`）
- 定義 `TranscriptStream` 介面：`onDelta(cb)`、`send()`、`interrupt()`、`close()`。
- 只為「受控新 session」建立串流；既有 TUI 與 Pi/Agy 走 Phase 1 的 tailer（紀錄更新）。

### B2. 契約（`src/shared.ts`）
- host→webview：`{ type:'streamDelta', paneId, seq, text, kind:'text'|'tool'|'diff', reset? }`。
- webview→host：`{ type:'streamAck', paneId, seq }`（背壓，同 Phase 2 的 ACK 模式）。
- 與 Phase 1 的 `transcriptPatch` 並存：串流期間先貼 delta，最終以 JSONL 快照/增量收斂（重連後**不重複、不漏字**）。

### B3. 渲染（`webview/chat.ts`）
- `applyPatch`/`reconcileMessages` 之外新增「串流末則」緩衝：`streamDelta` 追加到目前 assistant 回覆的 DOM 節點，`reset:true` 時重建末則。
- 串流結束收到最終 `transcriptPatch` 時，用最終內容替換串流末則（一致性收斂）。

### B4. 狀態列標示
- 頂部/工具列顯示「即時串流」vs「紀錄更新」（Phase 3 之前的 UI 已預留位置，見 plan.md）。

### 3B 驗收
- 文字增量**早於**最終回覆抵達；最終內容與 JSONL 一致；重連後無重複/漏字。
- 協作、記憶、佇列、確認畫面行為不回歸。
- 若 Spike 結論是「不值得」或「有不可解衝突」，3B 可降級為「3A + 紀錄更新」並記錄原因。

---

## 約束

- 3A 不要改協作/記憶/settings；不要動 Phase 1 tailer 的游標語意。
- 3B 若改動 agent 啟動路徑，**不得破壞現有 herdr-core terminal 模型**；受控後端只能是「新增的、opt-in 的」啟動選項。
- 高亮資源需過 CSP（webview `style-src`/`script-src`）；bundle 進 `dist/webview.js/css`。

## 完成後回報
- 改了哪些檔案、高亮方案選哪個、tool card 怎麼保留完整 input、檔案路徑解析策略。
- 3B spike 結論、遇到的障礙與未完成項。
