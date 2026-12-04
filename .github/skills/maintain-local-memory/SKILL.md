---
name: maintain-local-memory
description: 維護 herdr-chat 的本機記憶、保存目的地與選配 Claude-mem 整合。適用於記憶保存、刪除、歷史相容性與相關介面修改。
---

# 維護本機記憶與選配整合

依據的決策：[本機保存為預設，claude-mem 為選配](../../../docs/repository/optional-memory/decisions/0001-local-memory-and-optional-claude-mem.md)。

設計：[PLAN.md](../../../docs/repository/optional-memory/PLAN.md)。

## 儲存與識別

- 本機記憶由 `CollaborationService.saveLocalMemory()` 保存至既有 `TaskStore`。沿用 `mutate()` 的序列化、原子替換與寫入失敗回復。
- 本機記憶使用 `local:<uuid>`。舊數字 ID 與數字字串 ID 是外部紀錄。沒有 `provider` 的舊紀錄不需要遷移。
- 將 `MemoryId` 視為不透明識別值。不可用 `Number()` 處理所有 ID。刪除時必須依完整字串比對。
- 封存任務的記憶保持唯讀。移除外部參照只影響任務資料，不呼叫遠端刪除。

## 選配整合

- `herdr.claudeMemEnabled` 是預設為 `false` 的 machine 範圍設定。既有 URL、環境變數與設定檔不可自動啟用它。
- 新草稿與沒有 `provider` 的保存請求預設走本機。啟用整合後，每份新草稿仍預設本機。
- 外部保存前，必須檢查使用者已啟用整合。來源驗證包含非同步操作時，在呼叫 client 前再次檢查。
- 停用整合時，不讀取 worker 設定檔，也不發出 worker 請求。既有外部紀錄仍可顯示。
- 保留草稿的內容、來源與錯誤。只有相同 operation ID 的有效保存回應，才可以清除該草稿。
- 此功能保存使用者選取的內容。自動注入與語意檢索不屬於此介面。

## 驗證位置

- `test/local-memory.test.mts`：持久化、混合 ID、寫入失敗與封存。
- `test/controller-collaboration.test.mts`：目的地、啟用檢查與來源身分。
- `test/webview.test.mts`、`test/settings-webview.test.mts`：草稿、目的地選項、刪除回應與連線資訊。
- 完成修改後，執行 `npm test`、`npm run typecheck` 與 `npm run build`。
