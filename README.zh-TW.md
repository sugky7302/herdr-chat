# Herdr Chat

[English](README.md) | 繁體中文

在 VS Code 的次要側邊欄，與執行於 [Herdr](https://github.com/herdrdev/herdr-app) 的程式開發 agent 對話。瀏覽專案的 worktree、切換 agent pane、閱讀對話與終端機輸出，並管理 agent 的啟動設定。

Herdr Core 執行終端機。Herdr 桌面視窗用 space、tab 與 pane 排列終端機。Herdr Chat 提供這些資源的 VS Code 操作介面，另外提供任務協作與本機記憶。Claude-mem 是選配整合。

## 功能

- **Agent 對話：**主畫面顯示終端機的即時唯讀鏡像。使用輸入框與確認選項操作 agent。
- **Space 導覽：**依 Herdr Space 瀏覽問題，並在同一個側邊欄操作不同專案的 agent。
- **Pane 操作：**切換 agent、檢視終端機輸出、在 Herdr 聚焦 pane，以及重新命名或關閉 tab 與 pane。
- **訊息輸入：**附加檔案、拖放檔案、貼上圖片，使用 `@` 檔案補全，以及瀏覽 `/` 指令與本機技能。
- **Agent 設定：**在使用者或工作區範圍自訂啟動選項、模型 ID、effort 與啟動參數。
- **Agent session hooks：**選配的 Claude Code 與 Codex 原生對話及任務協作整合。
- **本機技能：**瀏覽支援的本機技能目錄，並開啟原始 `SKILL.md` 檔案。
- **顯示語言：**自動跟隨 VS Code 的英文或繁體中文顯示語言。

[任務協作](#任務協作)與[儲存記憶](#儲存記憶)是額外的工作流程。只有要為 tab 啟用協作時，才需要選擇規劃者。

## 執行需求

| 元件 | 需求 |
| --- | --- |
| VS Code | 1.105 或更新版本，且位於擴充功能支援的 VS Code 引擎版本範圍內。 |
| Herdr Core | 在 VS Code extension host 所在的機器安裝 `hc`。已在 macOS 驗證 `hc 0.1.22`。 |
| Herdr 桌面視窗 | 使用 `herdr-app 0.1.18` 管理 space、tab 與 pane。視窗關閉時仍可使用核心終端機。 |
| 專案 | 管理 worktree 或修改專案設定時，請開啟 Git 儲存庫。你可以從任何 VS Code 視窗開啟現有的 Herdr Space。 |
| Agent CLI | 請另外安裝要使用的 agent，並完成它們的登入或認證。 |
| 協作 CLI | 使用擴充功能的協作流程時，agent 所在環境需要能執行 Node.js 20+。 |
| Claude-mem（選配） | 只有明確選擇外部保存時，才需要既有且可連線的 worker。本機記憶不需要額外服務。 |

開發與測試請使用 **Node.js 24**，本儲存庫以此版本驗證。測試指令使用 `--experimental-strip-types`；Node.js 20 足以執行隨套件提供的協作 CLI，但無法執行這套測試。

## 安裝

從 [GitHub Releases](https://github.com/sugky7302/herdr-chat/releases) 下載 `.vsix`。在 VS Code 執行 **Extensions: Install from VSIX…**。選取下載的檔案。安裝預先建置的 VSIX 不需要開發工具。若要從原始碼建置，請參閱[開發](#開發)。

接著：

1. 安裝 [Herdr Core](https://github.com/herdrdev/herdr-core)。如果要排列或聚焦桌面 pane，請開啟 [Herdr 桌面視窗](https://github.com/herdrdev/herdr-app)。
2. 在 VS Code 開啟 Git 儲存庫。
3. 在次要側邊欄開啟 **herdr** 檢視。
4. 開啟 **Herdr Space 清單**。展開 Space 以查看問題，或在該 Space 建立問題。未加入 Space 的終端機依 checkout 顯示。
5. 開啟問題。選取現有的 agent pane，或新增 agent。在 agent 的終端機完成認證與初次啟動提示。

如果 VS Code 無法找到 `hc` 或 `herdr-app`，請設定 `herdr.coreExecutable` 或 `herdr.appExecutable`。使用自訂核心連線時，請設定 `herdr.coreSession` 或 `herdr.coreSocketPath`。

## 使用 Herdr

桌面 space 包含 tab。Tab 包含終端機 pane。核心也可以在桌面配置以外執行終端機。

Space 清單顯示目前連線的 Herdr Core 上的專案。開啟任一 Space 的問題，即可使用該問題的**對話**、**協作**與**記憶**頁。Worktree 選單用於管理目前在 VS Code 開啟的 Git 專案。擴充功能的任務紀錄依 tab 整理協作資料與記憶引用。

### 對話操作

| 動作 | 操作方式 |
| --- | --- |
| 在主編輯區開啟對話 | 選擇 agent 工具列上的**在編輯器開啟對話**。再次點選會切回同一個編輯器分頁。 |
| 送出訊息 | 按 Enter 或選擇「送出」，即可直接送至 Herdr。Agent 工作中也能送出。按 Shift+Enter 換行。 |
| 中斷工作中的 agent | 補全選單關閉時按 Esc，或使用中斷操作。 |
| 尋找專案檔案 | 輸入 `@`。 |
| 尋找 agent 指令或本機技能 | 輸入 `/`。選取 Codex 技能時，會插入原生的 `$skill-name` 呼叫方式。 |
| 附加內容 | 使用附件按鈕、拖放檔案或貼上圖片。從 VS Code 檔案總管拖曳時請按住 Shift。 |

模型與 effort 的切換能力取決於設定的啟動選項及 agent CLI。啟動選項可以使用斜線指令範本，或 Codex 的互動式模型選單。變更會在下一則訊息傳送前套用。

當 agent 提供擴充功能可讀取的資料時，介面會顯示上下文與用量資訊。若要啟用額外的 Claude 用量顯示，請執行 **herdr: 啟用 Claude 用量顯示**。此操作會明確安裝 Claude 既有 `statusLine` 的包裝腳本，並建立備份；對應的 **herdr: 停用 Claude 用量顯示** 指令可還原設定。目前的包裝腳本需要 POSIX shell。

## 設定

按檢視標題列的**齒輪按鈕**，或執行 **herdr: 設定**。Herdr 未連線時，仍可使用設定頁。

### Agent 與模型

設定建立 agent 時要顯示哪些啟動選項。每個選項使用 Herdr 原生 `kind` 或自訂 shell `command`，兩者擇一。

可以編輯：

- 選項代號、顯示名稱，以及是否列入建立選單。
- 模型 ID、effort 值及其預設值。
- 啟動參數，以及模型與 effort 的參數範本。
- 對話中的切換指令與額外斜線指令。

停用選項會將它從新增 agent 與自動建立協作者的選單中移除，既有 pane 仍可使用。設定支援使用者與工作區範圍；多資料夾工作區的專案設定會使用目前專案的資料夾範圍。`herdr.agentDefaults` 優先於啟動選項內的預設值。

**請依作業系統、CLI 版本與帳號檢查內建選項。** 其中包含範例模型清單。Pi 的範例模型使用 DeepSeek provider，請依 `pi --list-models` 的結果調整。模型 ID、effort 與自訂指令都可調整；出現在選單中，不代表目前環境一定可用。

清單列出已知的 CLI 選項與安裝說明。請另行安裝並登入要使用的 CLI。

Codex 的原生 `kind: "codex"` 與自訂 `command: "codex"` 會自動加入 `--no-daemon`，讓該終端機直接使用目前的登入資料與環境。這可避開共用背景服務造成的登入狀態不一致，例如 `codex login status` 顯示 ChatGPT，但 `/usage` 仍要求登入。若使用絕對路徑或包裝指令，請在啟動參數 `args` 加入 `"--no-daemon"`。

空白終端機中的手動指令不經過上述啟動選項。在這類終端機中，請執行 `codex --no-daemon`。已開啟的 Codex 工作階段須退出後重新啟動，才會套用新參數。

### Agent session hooks

選配的 `SessionStart` hook 可提供確切的 session ID 與對話紀錄路徑。若要設定 Codex 或 Claude Code，請參閱 [session hook 設定](docs/repository/herdr-core-migration/SESSION-HOOKS.md)。

### 本機技能

Skills 頁顯示在支援的本機目錄中找到的技能檔案，包含中繼資料、agent、範圍、路徑與呼叫方式。可以搜尋、篩選、重新整理及開啟 `SKILL.md` 檔案。

| Agent | 專案目錄 | 使用者目錄 |
| --- | --- | --- |
| Claude Code | `.claude/skills` | `$CLAUDE_CONFIG_DIR/skills`，預設為 `~/.claude/skills`。 |
| Codex | `.agents/skills` | `~/.agents/skills`，以及保留相容的 `$CODEX_HOME/skills` 位置，預設為 `~/.codex/skills`。 |
| Antigravity CLI | `.agents/skills` 與舊版 `.agent/skills` 位置 | `~/.gemini/config/skills`、`~/.gemini/antigravity-cli/skills` 與 `~/.gemini/skills`。 |

另外也會掃描 Codex 的 `/etc/codex/skills` 目錄。專案探索使用目前選取的 checkout 根目錄。Plugins、受管理的設定、帳號同步技能及額外目錄可能提供其他技能。

這是一份本機檔案清單。實際載入與使用哪些技能，由各 agent 的 runtime 決定；擴充功能不會安裝、移除技能，也沒有對所有 agent 通用的技能啟用操作。

若要顯示目前核心版本隨附的操作技能，請執行下列指令。 [Herdr Core 操作技能](https://github.com/herdrdev/herdr-core#agents-run-agents)

```sh
hc --skill
```

### 連線

檢視核心連線、桌面連線、核心工作階段、socket 路徑、協作 Node.js 指令、本機記憶儲存與工作區信任狀態。啟用選配整合後，才會顯示 Claude-mem URL。使用**開啟 VS Code 設定**進入完整的設定編輯器。

## 額外工作流程

### 任務協作

Herdr Chat 在 Herdr 之上提供自己的任務追蹤流程。選取 agent，再使用規劃者操作，即可為目前 tab 啟用協作。選取的 agent 會收到該 tab 專用的協作入口，也可以從協作頁複製入口。

擴充功能會記錄派工目標、提示內容、request ID、回報、問題與事件。選取相關 pane 即可查看進度。

協作入口使用隨套件提供的 `dist/herdr-collab.cjs` CLI：

| 指令 | 用途 |
| --- | --- |
| `status` | 檢視目前任務、request 與參與的 pane。 |
| `spawn PRESET_ID` | 使用已啟用的原生 kind 選項，在同一任務 tab 建立 agent。 |
| `delegate PANE_ID "task" --wait --timeout 180000` | 送出工作並等待明確回報。 |
| `wait REQUEST_ID --timeout 180000` | 繼續等待既有 request。 |
| `report REQUEST_ID --revision N --status completed --text "result"` | 回報完成、失敗或需要輸入。 |
| `answer REQUEST_ID "reply" --wait` | 回覆釐清要求，並繼續同一份工作。 |
| `accept HANDOFF_ID` | 由指定的接手者確認接受規劃者交接。 |

請使用**從介面複製的完整入口**，包含 connection、task 與 generation 參數。表格列的是接在入口後的指令，不是獨立可執行的 shell 指令。`--timeout` 單位為毫秒，範圍為 1 至 180000。

Herdr Chat 以 `HC_TERMINAL_ID` 與已核對的 agent session 識別呼叫者。Worker 必須明確回報 `completed`、`needs_input` 或 `failed`。核心狀態只描述目前回合。若送出逾時，請保留原 request ID 並查詢狀態。

自動建立 agent 需要已啟用的原生 `kind` 選項。自訂 shell agent 可以手動啟動。任務協作需要可核對的 agent session。舊版 TUI 任務與本機記憶可在歷史紀錄查閱。

完整指令與生命週期規則請參閱[協作 CLI](src/collaboration/cli.ts) 與 [service](src/collaboration/service.ts)。

### 手動交接規劃者

交接會從已儲存的目標、訊息、request、回報、記憶引用、可讀的對話片段與 Git 狀態組成 checkpoint，不需要目前的規劃者再產生一份摘要。

原規劃者會暫停，既有 worker 繼續處理原 request；指定的接手者必須明確執行 `accept`，才會成為現任規劃者。交接期間收到的回報會保留給接手者。

交接由使用者發起。目前沒有自動依額度切換的功能，也不會轉換不同 agent 的原生 session。

### 儲存記憶

使用 **/** 按鈕開啟動作選單。選擇**書籤（保存記憶）**，帶入最新一則可用的使用者或助理訊息。若要保存片段，請在編輯器中調整內容。編輯標題與內容後，選擇**保存至本機**。此功能不需要啟用任務協作，也不需要安裝 Claude-mem。

本機記憶沿用 VS Code 擴充功能資料目錄中的任務檔。重新載入擴充功能後，標題、內容與來源仍會保留。記憶頁將這些紀錄標示為**本機記憶**。封存任務保留唯讀紀錄。

### 選配 Claude-mem 整合

如需使用既有 worker，請在 VS Code 的**使用者**設定啟用 `herdr.claudeMemEnabled`。此設定預設為 `false`。既有的 worker URL 或設定檔不會自動啟用整合。擴充功能不會安裝或啟動 worker。

啟用整合後，記憶編輯器會顯示**保存目的地**。每份新草稿仍預設使用**本機儲存**。選擇 **Claude-mem** 後，按下**保存至 Claude-mem**。擴充功能才會將編輯後的內容與來源中繼資料送至 worker。此操作不會請 agent 重新摘要。

收到有效的記憶 ID 後，才會顯示保存成功。保存失敗時，草稿會保留。外部傳送逾時時，請先檢查 worker，再決定是否重試。

停用整合後，外部保存操作會隱藏，且不再發出新的 worker 請求。既有外部紀錄會保留 ID 與已保存的內容。移除外部紀錄的參照時，只會從此任務移除參照，不會刪除 worker 中的紀錄。

記憶頁列出此任務保存的內容。此頁不會瀏覽整個 Claude-mem 資料庫，也不會自動將記憶注入 agent session。一般對話、任務協作與本機記憶都不需要 Claude-mem。

### 歷史紀錄與執行範圍

- 關閉任務 tab 後，已儲存的協作紀錄與記憶引用會保留為唯讀歷史，不會變成可恢復的原生 pane。
- 同一時間由一個 extension host 持有工作區的協作資料。
- 協作 bridge 使用本機 loopback。Agent 必須能存取其連線檔案與端點；目前沒有跨機器的協作服務。
- 原生對話檔案必須能由 extension host 存取。無法讀取時，畫面改用終端機輸出。
- 重新啟動擴充功能會保留已記錄的 request 與事件，但不會恢復舊的等待連線或重送結果不明的工作。

## 設定參考

| 設定 | 預設值 | 用途 |
| --- | --- | --- |
| `herdr.coreExecutable` | 自動偵測 | 指定 `hc` 路徑。 |
| `herdr.appExecutable` | 自動偵測 | 指定 `herdr-app` 路徑。 |
| `herdr.coreSession` | 自動偵測 | 指定核心工作階段。 |
| `herdr.coreSocketPath` | 自動偵測 | 指定核心 socket 或 named pipe。 |
| `herdr.transcriptLines` | `400` | 匯出終端機對話時讀取的歷史行數。 |
| `herdr.agentPresets` | 內建選項 | 完整的啟動選項清單，以及模型與 effort 選項。 |
| `herdr.agentDefaults` | `{}` | 依選項代號設定的專案預設值，優先於選項內的模型與 effort 預設值。 |
| `herdr.collaborationNodePath` | `node` | Agent 執行協作 CLI 使用的 Node.js 20+ 執行檔。變更後請重新載入視窗。 |
| `herdr.claudeMemEnabled` | `false` | 在使用者設定啟用外部保存目的地。本機儲存仍為預設值。 |
| `herdr.claudeMemUrl` | 空字串 | 啟用選配整合後使用的 worker URL。 |
| `herdr.claudeMemSettingsPath` | 空字串 | 指定 Claude-mem 設定檔，預設為 `~/.claude-mem/settings.json`。 |

啟用整合並明確選擇外部保存時，Claude-mem 連線探索才會讀取既有 worker 的設定與環境變數，包含 `CLAUDE_MEM_WORKER_URL`、`CLAUDE_MEM_WORKER_HOST` 與 `CLAUDE_MEM_WORKER_PORT`。擴充功能中明確設定的 URL 優先使用。遠端 worker 需要 HTTPS，或透過本機連接埠轉送存取。連線與認證處理請參閱 [Claude-mem client](src/memory/claudeMem.ts)。

## 顯示語言

擴充功能啟動時，介面會讀取 `vscode.env.language`：

| VS Code 顯示語言 | Herdr Chat 介面 |
| --- | --- |
| 英文 | 英文 |
| 繁體中文（`zh-tw`） | 繁體中文 |
| 尚未提供翻譯的其他語言 | 回退到英文 |

在 VS Code 使用 **Configure Display Language**，並依提示重新啟動，即可變更介面語言。使用者訊息、agent 輸出、自訂名稱與已儲存的記憶內容會保留原文。

## 開發

使用 Node.js 24，並以 `npm ci` 安裝相依套件。

```sh
npm run typecheck
npm run build
npm test
npm run package
```

打包前請先建置；package 指令不會自動建置。使用 `npm run watch` 持續建置，或執行 `node dist/herdr-collab.cjs --help` 查看協作 CLI 參考。

自動化檢查涵蓋設定範圍、整合 API 契約、技能探索、協作與交接狀態、本機 transport、記憶保存回應，以及 webview 的草稿、直接送出、輸入法與終端機訂閱行為。測試使用 fixture 與模擬服務，並不代表已完成每種 Herdr、agent 或 VS Code 安裝環境的端到端相容性驗證。

執行階段翻譯位於 [src/l10n.ts](src/l10n.ts) 與 [src/l10n/](src/l10n/)。靜態命令與設定文字使用 [package.nls.json](package.nls.json) 及 [package.nls.zh-tw.json](package.nls.zh-tw.json)。新增介面文字時，請一併補上翻譯與對應測試。

## 延伸閱讀

- [English README](README.md)
- [版本紀錄](CHANGELOG.md)
- [Herdr 文件](https://github.com/herdrdev/herdr-app)
- [Herdr Core 協定](https://github.com/herdrdev/herdr-core/blob/v0.1.22/schema/README.md)
- [授權檔案](LICENSE)
