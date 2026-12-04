# 在 herdr-core 啟用原生對話與任務協作

在本機 macOS，Herdr Chat 可以用 Claude Code 或 Codex 的 `SessionStart` hook 確認對話。啟用後，擴充功能依終端機和程序識別讀取該 session 的原生紀錄。任務協作也使用相同的 session 識別。未啟用時，擴充功能仍可讀取終端機和送出訊息。

1. 在 VS Code 的指令選擇區執行 **Extensions: Open Extensions Folder**。在 Herdr Chat 的安裝資料夾找出 `dist/herdr-collab.cjs` 的完整路徑。如果從原始碼開發，先在專案目錄執行 `npm run build`。
2. 在 Claude Code 使用者設定 `~/.claude/settings.json` 的 `hooks.SessionStart` 陣列加入下列物件。若已有其他 hook，保留其項目。將路徑換成上一個步驟的完整路徑。 [Claude Code hook 設定](https://code.claude.com/docs/en/hooks#configuration)

```json
{
  "hooks": [
    {
      "type": "command",
      "command": "node '/absolute/path/to/dist/herdr-collab.cjs' register-session claude"
    }
  ]
}
```

3. 若使用 Codex，在使用者設定目錄的 `hooks.json` 加入相同的 `hooks.SessionStart` 項目。將指令的最後一個引數改成 `codex`。預設使用者設定目錄為 `~/.codex`。若設定 `CODEX_HOME`，使用該目錄。Codex 要求核准 hook 時，先在 `/hooks` 檢查指令。 [Codex hook 設定](https://learn.chatgpt.com/docs/hooks#configure-hooks)
4. 在 Herdr 終端機重新啟動或恢復 agent session。回到 VS Code，開啟該終端機的對話。

如果 `node` 不在 herdr-core 繼承的 `PATH`，請使用 Node.js 執行檔的完整路徑。若升級後擴充功能的安裝路徑變更，請更新 hook 指令。登錄資料位於 `~/.herdr-chat/sessions`。若要停用整合，移除新增的 hook 項目，再結束已登錄的 agent 程序。
