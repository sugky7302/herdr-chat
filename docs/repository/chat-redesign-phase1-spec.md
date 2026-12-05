# Phase 1 實作規格：事件化 + 增量串流底座

> 目標：把「每 1.5 秒全量重讀 transcript + 全量重建 DOM」改成「事件驅動 + 增量 append/patch」。這是聊天體驗差（閃爍、選字中斷、下拉選單自動收回）的結構性修復。

## 背景檔案（請先讀懂再動工）

- `src/controller.ts`：`pollTimer`（每 1.5s）、`scheduleRefresh`/`doRefresh`、`pushTranscript()`、`post()`。
- `src/transcript/source.ts`：`TranscriptSource.read()`、`fromFile()`（現在以 mtime/size 判斷是否重讀整檔）、`fromTerminal()`。
- `src/transcript/parse.ts`：四個 parser（claude/codex/agy/pi），輸出 `ParsedTranscript`（含 `messages`、`model`、`effort`、`usage`）。
- `src/shared.ts`：`ChatMessage`、`Transcript`、`ToWebview` 型別。
- `webview/chat.ts`：`ChatView.renderBody()`（以 `JSON.stringify` 為 key，變了就 `replaceChildren`）、`renderComposer()`、`setTranscript()`。
- `webview/main.ts`：`window.addEventListener('message')` 處理 `transcript` 訊息。

## 交付項目（依序）

### 1. 穩定 message id（`src/transcript/parse.ts` + `src/shared.ts`）
- 每個 `ChatMessage` 增加 `id: string`。
- id 必須「跨重讀穩定」（同一則訊息每次 parse 得到相同 id）。可用來源自帶 id；無 id 時用「role + text 前 N 字 hash」或「索引」的規則，但需註明並保持可重現。
- `src/shared.ts` 的 `ChatMessage` 型別同步加上 `id: string`。

### 2. 增量 transcript 讀取（`src/transcript/source.ts`）
- 新增 `TranscriptTailer`（可放 `src/transcript/tailer.ts` 或併入 source.ts，自行判斷）。
- 核心：記憶每個 pane 的「檔案路徑 + 已讀 byte offset」，檔案變更時只 `fs.open/read` 追加的區段，再增量 parse（處理「不完整最後一行」緩衝）。
- 輸出「新增的 messages」與「更新後的 meta（model/effort/usage）」，而不是每次回傳完整 `Transcript`。
- 保留現有 `read()` 全量讀取作為 pane 首次開啟的初始化路徑（快照），之後才走增量。

### 3. 事件驅動 controller（`src/controller.ts`）
- 把「1.5s 全量 pushTranscript」降級：pane 開啟時全量快照一次，之後由 `client.events()` 通知觸發增量 push。
- `client.events()` 目前只當「有變化」訊號（notice payload 被丟棄）——請先確認 herdr-core 的 notice 帶了哪些 method/params，能對映到 pane 就用；不能就退路：事件只當觸發訊號 + 增量 tailer 讀取。
- 保留一個慢速心跳（如 15s）做兜底校正，但不再每 1.5s 全量重讀。
- 新增 `post({ type:'transcriptPatch', ... })`。

### 4. 訊息契約（`src/shared.ts`）
- 新增 host→webview：
  ```ts
  { type:'transcriptPatch', paneId:string, revision:number,
    append?:ChatMessage[], updateLast?:ChatMessage,
    meta?:Partial<Pick<Transcript,'model'|'effort'|'usage'|'queue'|'dialog'>> }
  ```
- 保留既有 `{ type:'transcript', transcript }` 作為 pane 開啟時的全量快照。

### 5. keyed 增量 DOM（`webview/chat.ts` + `webview/main.ts`）
- `main.ts` 新增處理 `transcriptPatch`：轉交 `chat.applyPatch(message)`。
- `ChatView` 新增 `applyPatch()`：依 `message.id` 對 `.messages` 做增量更新——
  - `append`：新增節點，不要整棵重建；
  - `updateLast`：patch 最後一則（例如 streaming 中的 assistant 回覆）；
  - `meta`：只更新 model/effort/usage/queue/dialog 相關的局部區塊。
- `renderBody()` 停止以 `JSON.stringify(全部 messages)` 為重建 key；改為只在「reset/首次」才 `replaceChildren`，其餘走增量。
- 必須維持現有功能：`<details>` tool group 展開狀態、捲動到底、`exchange` 分組（user sticky）、thinking timer、dialog/queue 渲染。

## 驗收標準（完成後我會執行）

- `npx tsc --noEmit` 無錯誤。
- `npm test` 全部通過（現有 215 個測試不得回歸）。
- 手動/測試層面：agent 工作中 transcript 更新不再整棵重建 DOM（可加一個針對 `applyPatch` 的單元測試，證明 append 時舊節點被保留）。
- 行為不變：佇列編輯、dialog 按鈕、`/` 命令選單、`@` 檔案提及、model/effort 下拉照常運作。

## 約束

- 不要改 UI 外觀（CSS/布局）——Phase 1 只做資料流與 DOM 更新機制。
- 不要動協作（collaboration）、記憶（memory）、settings。
- 若 herdr-core 事件 payload 不如預期，採「事件當觸發 + tailer 差量」退路，並在程式註解說明。
- 每完成一個交付項目就先跑一次 typecheck/test，避免累積錯誤。

## 完成後回報

- 改了哪些檔案、每個交付項目怎麼做、退路在哪。
- 遇到的障礙與未完成事項。
