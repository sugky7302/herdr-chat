# herdr-chat 對話頁面重新設計 — 總覽與最終狀態

> 歸檔日期：2026-12-05。此文件總結「agent 對話頁面重新設計」從診斷、方案、技術驗證、三階段實作到 review 收斂的完整歷程，以及 codebase 的最終狀態、已知殘留與後續建議。

## 1. 背景與目標

herdr-vscode 的對話頁原本把 agent 的 TUI/對話重新簡化渲染成 HTML 氣泡，體驗遜於 ChatGPT / Claude Code extension。目標是把它升級到「好讀、好管、可協作的控制塔 + 真實 TUI 逃生艙」，同時保留 herdr 的核心差異化價值（佇列、協作、記憶）。

## 2. 協作方式

由 t1y（pi，本專案的協調者）調度三個 agent 分工，各輪以規格檔 + review 循環推進：

| agent | 角色 |
|---|---|
| **codex（t21）** | 設計方案文件、程式碼 review（Phase 1/2 各兩輪）、3B Spike 實測 |
| **pi（t22）** | 技術驗證（herdr-core 事件/ANSI/attach 協定）、Phase 2 實作、Phase 3A 實作 |
| **agy（t23，antigravity）** | Phase 1 實作、Phase 1 review 修正、Phase 2 人工驗證 checklist |

## 3. 決策歷程

1. **三 agent 各自分析**（codex/pi/agy）→ 收斂到**方案 (D) 混合**：側邊欄 rich chat + 內嵌 xterm 抽屜 + 原生終端機逃生口。
2. **技術驗證**（pi）確認硬事實：
   - herdr-core `events` 不含輸出 delta（只送事實事件；`title` 會洪水）。
   - `terminal.read` 一律 strip ANSI；**唯一 raw ANSI 來源是 `terminal.attach`（framed）**。
   - → Phase 1 走「事件當觸發 + JSONL byte-offset 增量」。
3. 依序實作三階段，每階段都經 codex review → 修正 → 複審的循環。

## 4. 最終狀態

| 階段 | 內容 | 狀態 |
|---|---|---|
| **Phase 1** 事件化 + 增量串流 | `TranscriptTailer`（byte-offset 增量、UTF-8/半行緩衝）、穩定 message id、事件驅動（`onHerdrEvent` + `fs.watch` + 15s 心跳）、`transcriptPatch` 契約、keyed DOM 調和（`applyPatch`/`reconcileMessages`） | ✅ 完成（review 兩輪修正） |
| **Phase 2** 終端機雙入口 | `src/herdr/attach.ts`（framed 協定）、`src/herdr/nativeTerminal.ts`（真 PTY `hc attach`）、`webview/terminalDrawer.ts`（xterm 抽屜）、寫入權限四道閘、切 pane 訂閱同步、`observe` 語意、ACK 背壓 | ✅ 完成（review 兩輪修正），⚠️ 3 個已知殘留 |
| **Phase 3A** 富文字渲染 | highlight.js 語法高亮、unified diff 分色、完整 tool card（64KB 截斷）、`openFile` 檔案跳行 | ✅ 完成 |
| **Phase 3B** 即時串流 | Spike 實測 Codex App Server + Claude CLI | ✅ Spike 完成，**結論：暫不全面實作** |

**測試進展**：215 → 231 → 238 全綠（`tsc --noEmit` 0 錯誤、`npm run build` 成功）。

## 5. 關鍵新增/修改檔案

### Phase 1
- 新增 `src/transcript/tailer.ts`、`test/transcript-patch.test.mts`
- 修改 `src/transcript/parse.ts`（增量 parser + 穩定 id）、`src/transcript/source.ts`（`readDelta`）、`src/controller.ts`（事件驅動）、`src/shared.ts`（`transcriptPatch`）、`webview/chat.ts`（`applyPatch`）、`webview/main.ts`

### Phase 2
- 新增 `src/herdr/attach.ts`、`src/herdr/nativeTerminal.ts`、`webview/terminalDrawer.ts`、`test/terminal-gating.test.mts`
- 修改 `src/herdr/runtime.ts`/`client.ts`（attach 封裝）、`src/controller.ts`（訂閱/閘門/原生入口）、`src/shared.ts`（`terminalFrame`/`terminalSubscribe` 等）、`src/extension.ts`、`webview/main.ts`/`chat.ts`/`style.css`、`package.json`（`@xterm/xterm` + `addon-fit`）

### Phase 3A
- 重寫 `webview/markdown.ts`（highlight.js + diff）、修改 `webview/chat.ts`（tool card + 檔案連結）、`src/transcript/parse.ts`（`toolInput`/64KB）、`src/controller.ts`（`openFile`）、`src/shared.ts`（`toolInput`/`toolResult`/`diff`/`openFile`）、`package.json`（`highlight.js`）
- 新增 `test/markdown.test.mts`、`test/open-file.test.mts`

## 6. 文件資產（`docs/repository/`）

| 檔案 | 內容 |
|---|---|
| `chat-redesign-brief.md` | 原始設計簡報（發給三 agent） |
| `chat-redesign-plan.md` | 最終三階段計畫（codex） |
| `chat-redesign-validation-spec.md` | 技術驗證規格 |
| `chat-redesign-phase1-spec.md` | Phase 1 規格 |
| `chat-redesign-phase2-spec.md` | Phase 2 規格 |
| `chat-redesign-phase2-verification.md` | 手動驗證 checklist（含已知殘留） |
| `chat-redesign-phase3-spec.md` | Phase 3 規格（3A + 3B） |
| `chat-redesign-phase3b-spike.md` | 3B Spike 實測結論（codex） |

## 7. 已知殘留與後續建議

### Phase 2 殘留（見 checklist 第 10 節）
- P1：原生占用缺少反向互斥（聊天 send/佇列/確認未檢查原生佔用）。
- P1：切換流程輸入邊界（host 只核對 paneId，未核對訂閱代次）。
- P2：釋放只接 Webview 銷毀（協作/記憶內頁與隱藏未釋放串流）。
- 上述 + 實機 `Ctrl+\`/尺寸/focus/高流量均需在真 VS Code 環境手動驗證。

### Phase 3A 殘留
- `toolResult` 與結構化 `diff` 的渲染已接好，但 parser 尚未產出資料源。

### Phase 3B 結論（不全面做）
- 兩受控後端都能提供逐 token delta，但 Codex 多 client 需自行指定唯一寫入者、Claude 雙 session 會分叉。
- 未來若要試點：僅限**受控的新 Codex session**，且需單一寫入者 + 重連後完整訊息校正。
- Claude / Pi / Agy / 既有 herdr-core pane 維持「紀錄更新」。

### 尚未處理
- 所有改動**未 commit**，且與先前既有的未提交改動（DeepSeek 移除等）混在一起，commit 前需先梳理歸屬。
