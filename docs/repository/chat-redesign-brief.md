你是資深產品/架構顧問。請針對「herdr-vscode」這個 VS Code 擴充功能，重新設計每個 agent 的對話頁面，給出一份具體、可執行的解決方案。

# 背景
herdr-vscode 是一個 VS Code 擴充功能，把 herdr-core（`hc`，一個讓 CLI/agent 跑在存活終端機的管理器）與 herdr-app（桌面視窗）的能力放進 VS Code 側邊欄 webview。它管理的 agent 有：claude、codex、pi、agy。使用者可以在側邊欄開多個 pane（每個 pane 對應 herdr-core 的一個 terminal/agent），看對話、發訊息、選 model/effort、排隊訊息、處理 agent 跳出的確認畫面（dialog/選單）。

# 目前對話頁的實作（請理解後評估）
- 擴充功能 host（TypeScript）：
  - `src/controller.ts`：核心協調器。每 1.5 秒 poll 一次（`scheduleRefresh`→`refresh`→`doRefresh`），把 `state`（tabs/agents/presets/worktrees）push 到 webview；`pushTranscript()` 讀取 agent 的對話紀錄與終端機畫面，post `transcript` 訊息。
  - `src/transcript/source.ts`：依 agent 種類讀原生 JSONL 紀錄（claude/codex/agy/pi 各有 parser），讀不到就讀終端機文字。產出 `Transcript`（messages/model/effort/usage/screen/dialog/queue）。
  - `src/herdr/client.ts` + `runtime.ts` + `sessions.ts`：透過 socket/CLI 跟 herdr-core 溝通。可用的原語：`hc read <t>`（印出畫面與 history，含 ANSI）、`hc attach`（互動 attach）、`hc send/keys/interrupt/wait`、`hc ls/get`。
  - `src/shared.ts`：host↔webview 的型別契約。
- 側邊欄 webview（DOM，非終端機）：
  - `webview/main.ts`：app shell，路由（history/settings/tab/pane/newAgent）、header、tabs。
  - `webview/chat.ts`：`ChatView`（約 2150 行）把 transcript 重新渲染成 HTML 氣泡（user/assistant turn、tool group 用 `<details>` 摺疊、`<pre class="terminal">` 顯示終端機文字）、composer（textarea、model/effort 下拉、`/` 命令選單、`@` 檔案提及）、佇列編輯、dialog 確認卡片（把選項轉成按鈕）、「Show terminal output」開關只顯示最近 18 行純文字畫面。
  - `webview/task.ts`：tab 層級頁面（chat/collaboration/memory）、agent 清單、頁面選單。
  - `webview/markdown.ts`：自製 markdown 渲染（table/code block 等）。
- 已知痛點（使用者回報 + 可推斷）：
  1. 對話被簡化重繪成 HTML 氣泡，失去 TUI 的豐富性（ANSI 顏色、box-drawing、inline diff、spinner、進度條）。
  2. 1.5 秒 poll + 全量重繪造成閃爍、捲動抖動；甚至造成下拉選單自動收回（已修一個 bug，但架構性問題仍在）。
  3. 不是真正的 token streaming——是 poll transcript 檔案。
  4. 終端機/TUI 目前只是「Show terminal output」的一個 `<pre>` 純文字、無 ANSI、無 scrollback、不可互動打字。
  5. 整體體驗遠遜於 ChatGPT 官方 app 或 Claude Code extension（rich markdown、streaming、syntax highlight、inline diff、可摺疊 tool call）。

# 使用者提出的一個候選方向
直接把 TUI 的畫面顯示上去，走「VS Code 終端機風格」。

# 你的任務
請先快速驗證上述理解（你可以在目前工作目錄 /Users/user/Documents/1-Project/herdr-vscode 讀取檔案確認），然後：

1. 精確診斷：為什麼目前對話頁體驗差？把問題拆成「資料流／渲染／互動／一致性」幾個面向。
2. 提出 2–4 個候選設計方案，務必至少完整評估這四個方向，並比較：
   - (A) 原生 VS Code 終端機：用 `vscode.window.createTerminal`（或 `registerTerminalProfileProvider`）在真實 integrated terminal 跑 `hc attach`，讓使用者看到並操作真正的 TUI。
   - (B) webview 內嵌 xterm.js：webview 用 xterm.js 渲染 `hc read` 的 ANSI 畫面串流，做成終端機風格的「鏡像」。
   - (C) 保留 webview，但升級成 rich streaming 渲染（真正 stream token、markdown + syntax highlight + inline diff + 可摺疊 tool call，把 TUI 畫面用 ANSI→HTML 區塊呈現）。
   - (D) 混合：webview 聊天氣泡（streaming）+ 內嵌 xterm 終端機面板。
3. 給出你的明確推薦（一個），並說明理由與 trade-off。
4. 針對推薦方案，給出：
   - 目標資訊架構 / UI 布局（文字描述即可，可含 ASCII wireframe）。
   - 資料流與訊息契約（host↔webview 或 host↔terminal 的訊息怎麼改）。
   - 需要新增/修改哪些模組與檔案（對應到目前 repo 的實際檔案）。
   - 分階段實作計畫（phase 1/2/3，每階段可交付、可驗證）。
   - 風險與取捨（例如：真實終端機 vs webview 的 focus/快捷鍵衝突、xterm 效能、VS Code Terminal API 限制、多 pane 並存、poll vs event 串流）。
5. 若有更創新的做法（例如直接驅動 herdr-app 視窗、自訂 editor、Terminal Profile、把 xterm 放進 WebviewView 等），也一併提出。

# 輸出格式
- 用繁體中文回答。
- 結構化（用標題分節）。
- 具體到檔案名稱與函式名稱層級，不要泛泛而談。
- 控制在 1500 字以內（可略超，但請精煉）。
