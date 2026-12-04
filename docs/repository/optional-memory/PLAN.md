---
created: 2026-11-26
done: true
---

# 本機記憶與選配整合

依據的決策：[0001-local-memory-and-optional-claude-mem.md](decisions/0001-local-memory-and-optional-claude-mem.md)。

使用者已同意降低產品的安裝門檻。聊天、任務協作與重要內容保存必須可在未安裝 claude-mem 時使用。

## 設計

1. 本機記憶沿用任務的 `tasks.json`。寫入沿用單一擁有者、序列化與原子替換。
2. 本機記憶使用 `local:<uuid>`。舊的數字 ID 保留為 claude-mem 紀錄。
3. `herdr.claudeMemEnabled` 預設為 `false`。啟用後，編輯器才提供外部保存目的地。
4. 每份新草稿預設保存至本機。外部保存必須由使用者明確選擇。
5. 停用外部整合時，不讀取其設定檔，也不呼叫其 API。保留既有紀錄與來源。
6. 保存失敗時，保留草稿。成功回應必須包含有效 ID。移除舊的外部參照不刪除遠端紀錄。
7. 聊天與協作的既有依賴不變。本次不新增記憶服務、模型、資料庫套件或自動上下文注入。

## 驗證

- 本機保存、重新載入與刪除。相同任務內可同時存在本機及舊外部紀錄。
- 未啟用時拒絕外部保存。未設定目的地的舊訊息預設走本機。
- 外部保存失敗與本機磁碟寫入失敗均保留草稿與既有紀錄。
- 草稿、唯讀歷史、交接、來源驗證與中英文介面維持正確行為。
- 執行完整測試、TypeScript 檢查與建置。更新使用文件與維護 skill。

## 工作副本

在暫存工作副本實施。回寫前比較來源檔案的 SHA-256。來源檔案已變更時，先合併最新內容並重新驗證。

驗證記錄：[VALIDATION.md](VALIDATION.md)。維護 skill：[maintain-local-memory](../../../.github/skills/maintain-local-memory/SKILL.md)。
