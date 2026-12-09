# 版本紀錄

## 0.5.7 — 2026-12-07

### 新增

- Space／分頁清單與分頁內的 agent 清單都直接顯示短位址（例如 `t1y`、`t1y·pi`），不必進入對話才看得到。
- 輸入框可用 `$` 搜尋 agent：`$` 列出全部、`$t2` 只留符合的，選取後插入 herdr 認得的短位址；清單說明改成「種類 · space · 分頁」，工具列也新增 `$` 按鈕。
- 使用者的問題預設只顯示 3 行（超過才出現「顯示較多」），展開後可再收合。
- 新開的 Codex 對話（還沒有 SessionStart 紀錄）改用工作目錄與建立時間比對最近的 rollout，不再只顯示終端機畫面；同目錄的多個 pane 不會共用同一份對話。

### 修正

- 原生 Codex 與自訂 `command: "codex"` 共用 `--no-daemon` 啟動規則，避免共用背景服務造成登入狀態不一致。既有旗標不會重複加入，其他 agent 的啟動參數維持原樣。
- 修正工作結束後底部仍殘留「工作中…」動畫。
- 修正程式碼區塊的閃爍：內容不變時不再重建訊息區，串流只更新最後一則回覆。

## 0.5.6 — 2026-12-07

### 修正


- 新開的 Codex 對話（還沒有 SessionStart 紀錄）改用工作目錄與建立時間比對最近的 rollout，不再只顯示終端機畫面；同目錄的多個 pane 不會共用同一份對話。

## 0.5.5 — 2026-12-07

### 新增

- 輸入框按 ↑ 叫回上一則送出的訊息（可連續往上翻），按 ↓ 回到原本未送出的草稿；多行編輯時游標不在開頭／結尾則保留原本的游標移動。
- `npm run install:local`：一鍵型別檢查、測試、建置、打包並安裝到 VS Code，完成後自動重新載入視窗（第一次安裝此功能需手動 Reload 一次）。
- 對話頁新增「回到最新」圓形浮動按鈕：往上捲時出現，agent 工作中圖示改為跳舞的三點動畫，點擊回到最新訊息。

### 修正

- 拖曳檔案：覆蓋層在被 VS Code 取消拖曳時會自動收起，不再卡住。
- 修正 `/` 命令按鈕改用固定類別定位（先前依位置查詢，新增按鈕後會抓錯）。
- 重新載入視窗後直接開啟對話時一律顯示對話頁，不再停留於先前的協作／記憶頁而讓 agent 看起來沒有讀取對話。
- 拖曳檔案到對話頁時一律 preventDefault 並解析 VS Code 檔案總管（`CodeFiles`／`resourceurls`／`CodeEditors`）與作業系統（URI 清單、檔案）格式；被 VS Code 取消拖曳時覆蓋層會自動收起。
- Agent 工具列只顯示短 pane 位址（例如 `t1y`），完整 ID 留在滑過提示，不再撐満寬度。

### Agent 對話與 Space 導覽

- Agent 對話主畫面以對話泡泡顯示訊息：Agent 回覆以 Markdown 呈現（語法高亮、表格、diff），工具呼叫與中間回覆在完成後摺疊為「執行過程」，只保留最終結果。
- 使用者訊息為靠右泡泡，捲動時固定在上方。
- 終端機改為可開關的唯讀鏡像抽屜，預設不訂閱，點選工具列按鈕才連線。
- 訊息直接送至 Herdr。若送出失敗，輸入框會保留草稿與附件。
- 外層 Space 清單可以開啟其他專案的問題，並在指定的 Space 新增問題。
- Agent 工具列新增「在編輯器開啟對話」。再次點選會切回同一個分頁。草稿會與側邊欄同步。

### 導入 Pi，移除 DeepSeek

- 新增 Pi 內建選項。啟動參數為 `--model` 與 `--thinking`，對話中以 `/model` 與 `/thinking` 切換。
- 擴充功能以 `--session-id` 啟動 Pi。聊天畫面讀取 `~/.pi/agent/sessions` 的對話紀錄，只顯示目前分支。
- `/` 選單列出 Pi 的內建指令、prompt template 與 `/skill:名稱` 形式的 skill。
- 移除 DeepSeek Harness（`dsh-tui`）的內建選項、對話紀錄解析與額度顯示。
- 使用者設定中既有的 DeepSeek 選項會保留，並以一般自訂指令啟動。

### 修正

- 桌面視窗未開啟、尚未接手終端機或版面不一致時，刪除 agent 或 tab 改由 Herdr Core 直接結束終端機。之前會顯示「請開啟 Herdr 桌面視窗」並拒絕刪除。
- 切換 model 或 effort 時，`done`（native turn 已結束）與 `idle` 都視為可就緒，不再回報「done, not idle」而拒絕切換。

## 0.5.4 — 2026-12-04

### 本機記憶與選配整合

- 訊息記憶預設保存至本機任務檔。此操作不需要額外服務，也不需要啟用任務協作。
- 新增 `herdr.claudeMemEnabled`。此使用者設定預設為 `false`。
- 啟用整合後，保存時可選擇 Claude-mem。每份新草稿仍預設保存至本機。
- 停用整合時，隱藏外部保存操作與連線資訊。既有外部紀錄保留 ID、內容與來源。
- 本機記憶使用獨立 ID。刪除本機紀錄不影響其他紀錄。移除外部參照不刪除遠端紀錄。
- 使用文件以下載 VSIX 作為安裝入口。開發工具與協作 CLI 的需求分開說明。

### 輸入框額度顯示

- DeepSeek 對話的用量圓圈改為顯示剩餘額度。所有幣別換算成同一種額度再加總。
- 換算比率取自官方價目表：人民幣價是美元價的 6.67 倍，不需要外部匯率。
- 百分比 = 可用總額 ÷（可用總額 + 依官方單價估算的本機花費）。
- 金鑰來源為 `DEEPSEEK_API_KEY` 環境變數，或 `~/.zshrc` 等 shell 啟動檔。
- 提示列出各幣別餘額與換算後的金額。
- DeepSeek 沒有用量 API。估算值只供參考，不代表帳單。
- 驗證：新增單價與高峰時段、金鑰解析、跨幣別換算及比例測試。

## 0.5.0 — 2026-11-25

### 設定、Agent 與模型

- 側邊欄右上角新增齒輪與 `herdr.settings` 命令；離線或未開專案也能進入設定頁。
- 新增使用者／工作區範圍的 agent 選單編輯器，支援啟停、加入、移除、模型 ID、effort、預設值與進階參數。
- Catalog 核對 Herdr v0.9.5 的 24 種原生 agent，保留既有自訂 preset；沒有將供應商模型選項假設為帳號可用清單。
- 停用的 preset 不再提供給新建 agent、協作自動建立與新建交接目標；現有 pane 保留。
- 儲存以設定版本與工作區識別核對，避免延遲操作覆寫已變更的設定；編輯草稿與焦點不受背景 pane 更新影響。
- 新增設定頁英文／繁體中文翻譯，延續 VS Code 語系自動切換。

### 真實 Herdr 整合操作

- 透過原生 socket API 顯示 integration 狀態，安裝／更新／移除 Herdr hooks，並重新查詢驗證結果。
- 僅對已核實且目前 Herdr 有提供的 target 執行操作；工作區未受信任、socket 改變或舊版本不支援時提供錯誤。
- 將「加入 agent 選單」、「官方安裝說明」與「安裝 Herdr 整合」分開標示；本版不代管 agent CLI 軟體安裝或下載／移除模型權重。

### 本機 Skills

- 新增標準本機目錄的技能清單，顯示來源、作用範圍、名稱、說明、呼叫方式與檔案位置，支援重新整理與開啟 `SKILL.md`。
- 補上 Codex `.agents/skills`、legacy `$CODEX_HOME/skills`、系統來源，以及 Antigravity 官方的使用者技能目錄。
- 支援有限深度與數量的掃描、symlink 去重與常見 frontmatter 格式；不執行技能內程式，也不冒充 runtime 已載入清單。
- 保留既有命令，Codex 技能候選插入原生 `$skill-name`。
- 顯示官方 Herdr 操作技能的閱讀／安裝指令與文件。

### 驗證範圍

- 新增設定版本與範圍、原生整合契約、技能檔案來源、草稿／焦點保留及離線設定路由測試。
- 以 mock host、檔案 fixture 與 DOM 驗證；未在開發環境安裝或移除任何真實 agent／整合，亦未完成使用者環境的 VS Code + Herdr 端到端驗證。

## 0.4.0 — 2026-11-25

### 自動跟隨 VS Code 語系

- 啟動時讀取 `vscode.env.language`，支援繁體中文與英文；其他語系回退到英文。
- Webview 使用 extension 傳入的同一個語系，統一日期、時間與數字格式。
- 使用標準 `package.nls.json`／`package.nls.zh-tw.json` 翻譯命令名稱、擴充功能說明與設定說明。
- 抽出共用翻譯層與 host、service、webview 翻譯表，涵蓋聊天、協作、記憶、交接、提示與無障礙標籤。
- 新的協作系統事件與可保存的系統錯誤保留翻譯代號和參數，切換語系後可重新顯示；使用者、agent 與記憶原文保留。
- 新增語系解析、英文回退、參數安全替換、翻譯完整性、VS Code 啟動語系傳遞與雙語 webview 回歸測試。

## 0.3.0 — 2026-11-25

### 問題內的協作畫面

- 一個 Herdr tab 對應一個問題，提供「對話／協作／記憶」三頁。
- 問題標題、規劃者與交接入口跨頁保留；agent 切換器只出現在對話頁。
- 協作頁顯示原始派工方向、request ID、實際回報、釐清問題與事件，並可跳至相關 pane。
- 可以直接派工，或複製該問題的完整協作入口給規劃者。
- 原有中文 IME、草稿、排隊編輯、附件與捲動行為保留並納入 DOM 回歸測試。

### 規劃者與協作 CLI

- 新增隨擴充功能打包的 `dist/herdr-collab.cjs`，提供 `status`、`spawn`、`delegate`、`wait`、`report`、`answer`、`accept`。
- `delegate --wait --timeout 180000` 使用持久化的 request 與 worker 明確回報；原生 `idle`／`done` 不直接代表工作完成。
- worker 使用派工訊息中的 `report --revision` 指令，回報 `completed`、`needs_input` 或 `failed`。
- 原生 `herdr agent prompt` 指令保持原樣；協作橋接在 extension host 內執行，不新增獨立 daemon。
- 檢查角色、generation、原生 session 與 agent 就緒狀態；同一 worker session 保留一個尚未結束的 request。
- 傳送結果不明、等待逾時與重啟不會自動重送工作。規劃者入口傳送未確認時，提供複製入口與 `status` 恢復流程。

### 記憶保存

- 真實對話訊息旁新增「保存成記憶」，可帶入整段或選取文字，再編輯標題與內容。
- 直接呼叫既有 Claude-mem worker 的保存 API，使用問題綁定的 checkout／cwd 並記錄原始來源，不呼叫 LLM。
- 只有收到有效的真實記憶 ID 才顯示成功；錯誤時保留草稿。
- 問題的記憶頁列出本擴充功能為此問題保存的引用與來源，尚未提供整個 Claude-mem 資料庫的全域瀏覽。

### 規劃者交接與封存

- 使用者可手動交接給同一問題的閒置 agent，或新建可自動協作的 preset。
- checkpoint 由既有目標、對話片段、Git 狀態、request、回報與記憶組成，不依賴舊規劃者額外產生摘要。
- 交接開始即暫停舊規劃權；新 agent 必須從自己的 pane 執行 CLI `accept`，才完成角色切換。
- worker 沿用原 request，交接期間回報先保存於問題，接手後交付；原始派工來源不改寫。
- 舊規劃者對話保留唯讀與保存記憶入口。已關閉問題的協作與記憶可在歷史頁唯讀查看。
- 目前沒有自動偵測額度並切換規劃者，也不會轉換或搬移不同產品的原生 session。

### 設定與執行條件

- 新增 `herdr.claudeMemUrl`、`herdr.claudeMemSettingsPath`、`herdr.collaborationNodePath`。
- 協作 CLI 需要 Node.js 20+；開發測試另外需要支援 `--experimental-strip-types` 的 Node.js。
- 協作 API 僅使用本機 loopback 與私有 connection 檔；同一 VS Code 工作區只允許一個 extension host 擁有協作資料。
- 自動建立協作者只提供 Herdr 原生 `kind` preset；自訂 shell 指令需先被 Herdr 識別，並具備可核對的 session。

### 驗證範圍

- 新增 collaboration service、CLI／bridge、Claude-mem client 與 webview 行為測試。
- 開發流程包含 `npm run typecheck`、`npm run build`、`npm test`。
- 自動化測試採測試替身與本機 transport，未宣稱已完成真實 Herdr、agent、Claude-mem 與 VS Code 的端到端驗證。
