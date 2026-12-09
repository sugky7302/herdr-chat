# 操作記錄

## 2026-12-09：Codex 啟動參數

編碼前已查閱 `context-summary-codex-no-daemon.md`。將復用 `buildStartArgs`、`buildShellCommand`、`loginShellArgv` 與既有測試夾具。沿用單引號、兩空格縮排及 camelCase 命名。確認自訂指令的既有參數組裝可直接復用，無須新增啟動層。

專案位於目前沙箱可寫範圍外。先於 `/tmp` 副本製作並驗證變更，完成後透過明確授權的指令套用至目標倉庫。依賴在沙箱內下載未完成，改以核准的網路命令安裝既有鎖定依賴。

實作後確認：已復用 `buildStartArgs` 與 `buildShellCommand`，沒有新增啟動模組。相較 `launchPreset` 原先僅原生分支套用規則，改由共同入口涵蓋自訂 `codex`。命名、縮排與模組位置遵循既有檔案。新增的三項回歸案例覆蓋共用函式及控制器，全部 234 項測試、型別檢查與建置通過。未進行 Git 提交或擴充功能安裝。

## 2026-12-09：推送與更新 Release 0.5.7

使用者已要求更新目前分支、推送 GitHub 並更新既有 Release 0.5.7。檢查目前分支為 main，fetch 後與 origin/main 一致，沒有遠端待合併提交。依明確指定保留 0.5.7，不另升版或建立無關 PR。既有 Release 與 v0.5.7 標籤均指向 43c34aa。

讀取 ship 技能與發布前審查清單，逐項檢查實際差異；未發現阻擋問題。新增 `.claude/**` 打包排除規則，避免將本機工作記錄放入安裝檔。CHANGELOG 補入新修正，並同步既有 Release 的兩項修正記錄。GitHub 連接工具沒有 Release 功能，且本機沒有 gh，因此改用 GitHub 官方 REST API。使用既有設定認證，不輸出或寫入金鑰。

發布前再跑 234 項測試，全部通過；型別檢查與建置亦通過。官方 vsce 完成 VSIX 打包，已核對版本、內容與 SHA-256。鎖定檔只修正兩處根套件版本，沒有變更依賴。發行說明保留舊內容，新增 Codex 背景服務修正。完整驗收資料見 verification-report.md。
