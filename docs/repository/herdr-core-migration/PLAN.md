# Herdr Chat 的 herdr-core 遷移設計

Herdr Chat 繼續在 VS Code 提供對話、任務協作與本機記憶。新版直接向 `herdr-core` 讀取終端機及其狀態。使用者操作桌面視窗時，擴充功能才呼叫 `herdr-app`。本機設計基準為 `herdr-app 0.1.18` 與 `hc 0.1.22`。 [herdr-app 分工](https://github.com/herdrdev/herdr-app/blob/v0.1.18/defaults/AGENTS.md#two-programs)

現有 `HerdrClient` 以舊版 TUI socket 為基礎。`Controller` 直接呼叫 `session.snapshot`、`agent.start` 與 `agent.prompt`。`TranscriptSource` 使用 `pane.read`。協作 CLI 讀取 `HERDR_PANE_ID`。因此，遷移必須同時改接終端機、視窗配置、協作身分與 Git worktree。 [現有用戶端](../../../src/herdr/client.ts) · [控制器](../../../src/controller.ts) · [對話來源](../../../src/transcript/source.ts) · [協作 CLI](../../../src/collaboration/cli.ts)

## 模組介面

| 模組 | 呼叫端需要的能力 | 實作 |
| --- | --- | --- |
| 終端機 | 取得終端機清單、訂閱變更、啟動程序、讀取、送出訊息、送出按鍵、中斷 | 以 `hc connect` 接入 JSON-RPC。由此模組管理連線、請求 ID、逾時、事件快照與重連。 |
| 桌面視窗 | 讀取 space、tab 與 pane。依明確目標建立、切換、重新命名或關閉。 | 以獨立引數呼叫 `herdr-app ls` 和 `herdr-app do`。用桌面回傳的 terminal address 對應核心終端機。 |
| Git worktree | 列出、建立及切換本機 worktree。 | 用 `git worktree list --porcelain -z` 查詢。用 `git worktree add` 建立並重新查詢結果。若使用者要在桌面視窗顯示該 worktree，再以其路徑建立或選取 space。 |

`Controller` 負責組合三個模組的資料，產生 Webview 使用的專案狀態。`TranscriptSource` 使用終端機模組的讀取介面。設定頁讀取模組提供的連線狀態與功能。將命令名稱與回應格式留在各模組內。 [核心協定](https://github.com/herdrdev/herdr-core/blob/v0.1.22/schema/README.md) · [桌面指令](https://github.com/herdrdev/herdr-app/blob/v0.1.18/docs/commands.md)

## 連線和視窗配置

1. 從使用者層級的執行檔設定、`PATH` 或 `~/.local/bin` 解析 `hc` 與 `herdr-app`。以 `hc connect` 沿用核心的工作階段與 socket 解析規則。舊 `herdr.socketPath` 保留在使用者設定。新版使用獨立的核心連線設定。 [核心端點規則](https://github.com/herdrdev/herdr-core/blob/v0.1.22/docs/security.md#state-and-endpoints)
2. 以 `hello` 確認協定世代、核心 ID 與可用方法。使用獨立連線訂閱 `events.subscribe`。收到初始快照或 `missed` 時，以提供的終端機清單重建狀態。斷線後只重試連線及讀取。送出結果不明的操作保留原狀，等使用者確認。 [核心事件](https://github.com/herdrdev/herdr-core/blob/v0.1.22/schema/README.md#events)
3. 以核心 ID 和 terminal address 辨識終端機。桌面 `pane` ID 只用於桌面操作。優先使用桌面回報的核心識別。若桌面未提供，驗證目前的 space、tab 和終端機標籤關聯。無法確認兩者連到同一個核心時，桌面 CLI 只處理其自身明確目標。避免以單一 `t1` 跨模組查找。
4. 使用者選取 worktree 後，優先以相符的本機 space 分組。桌面視窗關閉時，依 `herdr.space` 和 `herdr.tab` 標籤分組。對未加標籤的終端機，比對啟動目錄與 worktree 路徑。將屬於本專案的項目放入「未分組終端機」。路徑比對使用目錄邊界及最長相符路徑。 [桌面配置及核心標籤](https://github.com/herdrdev/herdr-app/blob/v0.1.18/defaults/AGENTS.md#the-model-spaces-tabs-terminals)
5. 桌面視窗關閉時，核心仍提供終端機清單、啟動、讀取與輸入。需要視窗的操作顯示個別的不可用原因。重新連線後重新讀取配置。只在取得明確的關閉結果或確認 tab 已移除後封存任務。

## 啟動、對話與狀態

| 操作 | 新版行為 |
| --- | --- |
| 啟動 agent | 以 `terminal.run` 啟動明確的執行檔與 `argv`。保留模型及推理強度參數。將已知的舊 `kind` 對應至已核對的 CLI。其餘選項要求明確設定執行檔。已設定的自訂 shell `command` 繼續使用 `line`。 |
| 在桌面建立位置 | 使用 `space.new`、`tab.new` 或 `pane.split` 建立可見的終端機。若要在已知 tab 背景啟動終端機，使用 `terminal.run` 並加上已確認的 `herdr.space` 和 `herdr.tab` 標籤。開啟目標時使用 `pane.focus` 或 `agent.focus`。 |
| 讀取對話 | 確認 agent session 後讀取其原生紀錄。否則用 `terminal.read` 顯示該終端機的畫面。背景重新整理使用 `lines: 0`。使用者明確要求較長歷史時才讀取更多行，因為核心可能捲動全螢幕程式以讀取歷史。 |
| 送出訊息 | 使用 `terminal.send`。用 `terminal.keys` 處理使用者明確選取的按鍵或選單操作。用 `terminal.interrupt` 中斷。對 `blocked` 只顯示待處理狀態與原終端機，不使用 `force` 代答。 |
| 顯示 agent 狀態 | 使用核心回報的 OSC 7501 狀態。缺少回報時顯示「未知」，確認是 shell 時才提供 shell 輸入介面。前景程序名稱或啟動選項可提供顯示名稱。只有可信的 session 來源可用於挑選原生對話紀錄。 |

送出佇列保存目標終端機及可驗證的 agent 身分。自動送出前重新核對身分，並由核心在送出時檢查 `idle`。同一個終端機一次只處理一則佇列訊息。如果 agent 只回報 `done`，保留佇列並提供手動送出。當程式退出、切回 shell、換成另一個 agent 或無法確認身分時，保留草稿，暫停自動送出。若核心在接收請求後斷線，將送出結果顯示為「待確認」。 [輸入與終端機欄位](https://github.com/herdrdev/herdr-core/blob/v0.1.22/schema/hc.openrpc.json) · [核心的狀態來源](https://github.com/herdrdev/herdr-core/blob/v0.1.22/README.md#status-comes-from-the-program)

需要只貼上文字而不送出，或必須支援特定 CLI 的互動選單時，先驗證該操作的傳輸介面。首版若只能以 `terminal.send` 送出整則訊息，貼上草稿功能暫由桌面終端機提供。

## 任務協作、歷史與設定

1. 保留 VS Code 的協作橋接與 `tasks.json`。新版協作 CLI 讀取 `HC_TERMINAL_ID`。橋接以目前核心、終端機地址、任務成員及可驗證的 agent session 核對呼叫者。`terminal.identity` 表示終端機模擬器識別，不能作為 agent session。 [終端機欄位](https://github.com/herdrdev/herdr-core/blob/v0.1.22/schema/hc.openrpc.json)
2. 首波驗證 Codex 與 Claude Code 的 `SessionStart` hook。若使用者啟用整合，由 hook 提供 `session_id` 與 `transcript_path`。擴充功能依已知的核心工作階段、`HC_TERMINAL_ID` 與目前程序驗證這筆對應。若某個 CLI 尚無可驗證的 session 來源，仍可手動對話。協作派工等到該 CLI 通過 session 身分與更換測試後才啟用。 [Codex Hooks](https://learn.chatgpt.com/docs/hooks) · [Claude Code Hooks](https://code.claude.com/docs/en/hooks)
3. 保留原有請求 ID、版本與明確回報。`blocked` 可標示為「等待操作」。核心的 `idle` 或 `done` 只描述執行狀態。任務完成仍以 worker 的 `completed` 回報為準。逾時後沿用同一個請求 ID 查詢。 [協作狀態與回報](../../../src/collaboration/service.ts)
4. 新紀錄以執行環境識別作為任務與終端機查找的一部分。舊紀錄保留為可讀歷史，包括對話參照、交接摘要與本機記憶。若使用者要延續工作，使用舊任務的摘要建立新任務，再選取新版終端機。 [任務資料模型](../../../src/collaboration/types.ts) · [任務儲存](../../../src/collaboration/store.ts)
5. 設定頁顯示核心、桌面視窗和 agent CLI 各自的連線或能力。新版停用舊 `integration.*` 的安裝與移除控制。原有模型設定、自訂指令及技能探索仍使用現有配置。 [現有設定模組](../../../src/settings/service.ts) · [核心方法清單](https://github.com/herdrdev/herdr-core/blob/v0.1.22/schema/hc.openrpc.json)

## 實作順序與驗收

1. 先實作核心連線與專案終端機清單。驗證 App 關閉時可開啟 VS Code、選取 worktree、讀取終端機、送出訊息及中斷。驗證 `missed`、重連、終止後同地址恢復成 shell，以及送出逾時。
2. 接上桌面視窗與 Git worktree。驗證新建 worktree、桌面雙向對應、同專案雙終端機、桌面關閉與重開。驗證拒絕連線不會封存任務。驗證遠端終端機不會因路徑相同而混入本機專案。第一版以本機 macOS 為驗收範圍。
3. 接上原生對話紀錄與協作。驗證同目錄的兩個 Codex 或 Claude Code session 能各自讀取正確紀錄。驗證原有任務、記憶及交接摘要仍可讀。驗證重複回報、延遲回報、session 更換與權限畫面，最後執行 `npm test`、`npm run typecheck` 及 `npm run build`。

## 本機查核

- 在獨立的 `hc 0.1.22` 工作階段，成功取得 `hc schema`，並用 `/bin/cat` 驗證啟動、讀取、送出與中斷。核心對未回報 OSC 7501 的程式傳回空狀態。
- 以測試程式驗證 JSON-RPC 協定世代 `1`、事件初始快照與 `status` 事件。`terminal.send` 在指定 `if: "idle"` 時接受 `idle`。`done` 回傳 `status_mismatch`。`blocked` 回傳 `blocked`。
- 已用開啟的 `herdr-app 0.1.18` 驗證 space、tab、pane 與終端機地址。擴充功能透過核心存放的桌面配置核對對應。
- 隔離核心驗證同一個獨立 tab 可加入兩個終端機。也驗證 tab 和 pane 重新命名、Git worktree 讀取，以及訊息送出、畫面讀取與中斷。
- 已用測試程序在隔離核心驗證 `SessionStart` 登錄。實際 Codex 與 Claude Code 的 hook 啟用需要依各 CLI 的設定驗證。 [啟用步驟](SESSION-HOOKS.md)
- 核心 `0.1.22` 可在送出時核對 `idle`。擴充功能在送出前核對終端機程序與 agent session。核心可能等待桌面草稿，該版本沒有欄位可在實際貼上時同時核對 agent session。
