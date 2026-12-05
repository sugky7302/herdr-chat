# 技術驗證規格：herdr-core 的事件與畫面讀取能力

> 目的：在實作「事件化 + 增量串流 + xterm 終端」之前，先確認 herdr-core（`hc`）實際能給什麼資料。這會決定 Phase 1 的增量資料源是「事件 delta」還是「事件當觸發 + 畫面差量」退路。

## 要驗證的三個問題

### Q1. `client.events()` 的事件 payload 到底帶了什麼？
- 讀 `src/herdr/client.ts`、`src/herdr/runtime.ts`，確認現在 events 是怎麼接的、notice 的 method/params 有沒有被丟棄。
- 實際跑 `hc events`（或對應的 socket/CLI），觀察事件串流格式。重點：
  - 有沒有「某個 terminal 的輸出/畫面變了」這類事件？method 名稱是什麼？
  - payload 是否含**輸出內容本身（delta）**，還是只是一個「有變化」的通知？
  - 能否對映到 pane/terminal address（好讓 controller 知道要增量讀哪個 pane）？

### Q2. 畫面讀取是否保留 ANSI？
- 讀 `src/controller.ts` 的 `readScreen()`（目前是 `(await this.client.readScreen(paneId)).trimEnd()`）與 `src/herdr/runtime.ts` 的 `readScreen` 實作。
- 實際對一個工作中的 agent（例如 t21/t22/t23）跑 `hc read <t>` 與 `hc read <t> --lines N`，看輸出：
  - 是否保留 ANSI 色碼/box-drawing？還是已被 strip 成純文字？
  - `--json` 模式下 output 長什麼樣？（`hc read --json`）
  - 有沒有「讀原始畫面（raw）vs 已 strip」的分別？若要拿 raw ANSI，正確的呼叫是什麼？

### Q3. 增量資料源結論
- 綜合 Q1/Q2，給出明確結論：Phase 1 應該用哪條路？
  1. 事件本身就帶 delta → 直接接事件；
  2. 事件只當觸發訊號 → 事件 + `hc read` 差量（byte offset / 畫面 diff）；
  3. 其他（例如 `hc wait --output`、`hc exec -i`、`hc attach` 串流）。
- 對每條可走路線，列出：需要的 `hc` 子命令、資料格式、延遲、是否能拿到「逐 token 或逐段」的增量。

## 方法建議
- 先讀程式碼（client.ts / runtime.ts / sessions.ts / controller.ts），搞懂目前 client 已經封裝了哪些 herdr-core 能力。
- 再用 `hc --help`、`hc events --help`、`hc read --help`、`hc wait --help` 等確認實際 CLI 介面。
- 用真實工作中的 terminal（t21/t22/t23）做觀察，不要只讀文件。
- 若需要，可看 herdr-core 的 `schema` 指令（`hc schema`）輸出 API JSON Schema。

## 輸出
用繁體中文，回報：
1. Q1/Q2/Q3 各別的發現（附實際指令與觀察到的輸出片段）。
2. 明確結論：Phase 1 建議走哪條資料源路線，以及理由。
3. 若現有 client 封裝不足，列出需要新增哪些 client 方法（簽名層級即可）。
4. 風險/不確定處（例如 events 需某種授權、ANSI 在某些模式被 strip）。

不要把結論寫進程式碼或改檔案——這份是純研究驗證，輸出在對話中即可。
