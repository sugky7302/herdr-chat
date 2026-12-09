# Codex 啟動參數修正

日期：2026-12-09。

## 需求與驗收

將已驗證有效的 `--no-daemon` 套用至 herdr-chat 的原生 Codex 與直接使用 `codex` 的自訂啟動指令。保留既有參數、模型與推理強度，不修改使用者的 Codex 登入或計費設定。既有參數不重複加入，其他 agent 不受影響。

## 上下文

- `src/controller.ts:1007`：`launchPreset` 的原生分支已有參數，但自訂指令分支先回傳，略過它。
- `src/presets.ts:67`：`buildStartArgs` 為原生參數與 `buildShellCommand` 共用的組裝位置。
- `src/herdr/executable.ts:77`：`loginShellArgv` 保留登入 shell 的環境與參數邊界。
- `src/settings/service.ts:61`：自訂 `command` 與原生 `kind` 互斥，不能靠同時設定兩者解決。
- 測試沿用 `test/presets.test.mts` 與 `test/controller-collaboration.test.mts` 的 Node 測試及 esbuild 隔離方式。

## 計畫

1. 將 Codex 參數規則移至 `buildStartArgs`，刪除控制器重複邏輯。
2. 補上原生與自訂路徑、重複參數及其他 agent 的本機測試。
3. 更新正體中文使用說明，清楚區分介面啟動與任意終端機手動啟動。
4. 執行指定回歸測試、完整測試、型別檢查與建置。

## 範圍與風險

任意 shell 指令可能是管線或包裝程式，因此僅自動辨識明確的 `command: "codex"`。複合自訂指令由使用者在 `args` 明確指定。空白終端機的手動輸入不經過預設組裝流程；本次不得宣稱它已自動改寫。

## 工具與充分性檢查

程式碼圖工具回報此倉庫尚未建立索引，因此以 `rg` 與三個既有模組補足檢索。sequential-thinking、shrimp-task-manager、desktop-commander 未提供，改以本文件記錄分析、任務與驗收。可復用入口、命名、依賴、測試方式與影響範圍均已確認。沒有新增套件或自研 shell 攔截器。
