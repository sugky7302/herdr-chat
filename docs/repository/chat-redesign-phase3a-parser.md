# Phase 3A 補強：parser 產出 toolResult 與 diff

> 背景：Phase 3A 已在 `webview` 接好 `toolResult` 與 `diff` 的渲染（tool card 展開顯示完整輸出、unified diff 分色），但 `src/transcript/parse.ts` 的四個 JSONL parser 目前**只解析工具「呼叫」**（`toolInput`），沒有解析工具「結果」。本任務補上資料源。

## 契約（`src/shared.ts` 已定義）

- `ChatMessage.toolResult?: string` — 工具輸出（預設摺疊、可展開）。
- `ChatMessage.diff?: { path: string; hunks: string }` — 結構化 unified diff。
- `addMessage()` 已支援 `options.toolResult` / `options.diff`（見 `parse.ts` 約 306 行）。

## 需求

### R1. 四個 parser 捕捉 tool result
- **claude**：JSONL 中 `tool_use`（呼叫）之後有對應 `tool_result`（角色 user，含 `tool_use_id` 與 `content` 陣列）。依 `tool_use_id` 配對，把 content 文字寫入該 tool 訊息的 `toolResult`。
- **codex**：JSONL 中 `function_call` 與 `function_call_output`（`call_id` 配對）。把 output 文字寫入 `toolResult`。
- **agy**：`transcript_full.jsonl` 中工具呼叫與結果的配對（先讀現有 parser 與實際 JSONL 確認欄位）。
- **pi**：pi JSONL 的工具呼叫/結果結構（先讀現有 parser 與實際 JSONL 確認）。

### R2. 檔案編輯工具產出結構化 diff
- 對「會改檔」的工具（Claude `Edit`/`Write`/`MultiEdit`、Codex `apply_patch`/shell edit、Agy/Pi 對應工具）：
  - 從工具**輸入**可取得的（如 Edit 的 `old_string`/`new_string`、Write 的 `content`），產生統一 diff（可用 `node:util` 的簡易 diff，或把 old/new 拼成 `@@ -1,N +1,M @@` 單 hunk）。
  - `diff = { path, hunks }`，`path` 取自工具的 file_path/path 欄位。
- 無法判定為檔案編輯的工具不設 `diff`。

### R3. 截斷與大小保護
- `toolResult` 比照 `toolInput`：超大輸出截斷（例如 64KB），並在 tool card 標示「已截斷」。可複用現有 `stringifyFull`/`MAX_TOOL_INPUT` 的邏輯或新增 `MAX_TOOL_RESULT`。

## 約束
- 不改變既有 `text`（摘要行）與 `toolInput` 的行為；只「新增」`toolResult`/`diff` 欄位。
- 增量 parser 的 `sameMessage` 已比較 `toolResult`/`diff`（見 `parse.ts` 71-75 行），別破壞增量差量。
- 不動 Phase 2、協作、記憶、settings。

## 驗收
- `npx tsc --noEmit` 0 錯誤、`npm test` 全過（不得回歸 246）、`npm run build` 成功。
- 新增測試：每個 parser 至少一則「工具呼叫 + 結果配對」與「檔案編輯 diff」的單元測試（可放到 `test/parse.test.mts`，用現有 fixture 或新增小樣本）。

## 回報
- 每個 parser 的工具結果來源與配對方式、diff 產生方式、截斷策略、新增測試、未完成項。
