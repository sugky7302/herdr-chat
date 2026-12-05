# Phase 3B Spike 實測結論

**兩種受控後端都能在回覆完成前提供文字增量。3B 目前不值得全面實作。** 先交付 3A 和紀錄更新。若要驗證串流介面在產品中的價值，先對由擴充功能管理的新 Codex session 提供 opt-in 試點。

本次依 B0 規格測試 Codex CLI `0.171.0-alpha.13.2` 與 Claude Code `2.1.337`。測試使用隔離的暫存工作目錄。測試程式與測試檔已清理。測試未修改專案程式碼或附接既有 herdr-core pane。 [B0 規格](chat-redesign-phase3-spec.md#b0-spike先驗證不直接落地)

## Codex App Server

### 實測命令與輸出

測試程式透過暫存 Unix socket 啟動 App Server。下列命令中的路徑以 `<暫存目錄>` 代替原路徑。

```sh
codex app-server --listen 'unix://<暫存目錄>/app.sock' \
  -c 'model_reasoning_effort="low"'
```

測試 client 先送 `initialize` 和 `initialized`，再以 `thread/start`、`turn/start` 送出測試訊息。檔案測試僅核准暫存目錄內的 `fixture.txt` 修改。以下是測試程式從實際事件擷取的輸出。

```jsonl
{"key":"first_delta","ms":3287,"chars":1}
{"key":"file_change","status":"completed","approvals":1,"diffCount":2,"firstDiffMs":4341,"fileMatches":true,"diffMatches":true}
{"key":"cross_client_interrupt","status":"interrupted","ms":14,"bothObservedDelta":true}
```

`item/agentMessage/delta` 在回合完成前抵達。從送出到首筆增量約 **3.29 秒**，回合在 **8.16 秒**完成。核准檔案修改後收到兩筆 `turn/diff/updated`。首筆 diff 在送出修改請求後約 **4.34 秒**抵達，內容與實際檔案相符。另一個 client 送出 `turn/interrupt` 後，約 **14 毫秒**收到 `interrupted`。 [Codex 事件與核准](https://learn.chatgpt.com/docs/app-server#events)

### 重連與雙 client

在第一個 client 收到增量後斷線，第二個 client 對同一台 App Server 呼叫 `thread/resume`。接著以 `thread/read` 核對已儲存的最終文字。最後以 `codex app-server --listen stdio://` 啟動新程序，對同一 thread 再做一次 `thread/resume`。

```jsonl
{"key":"reconnect","ms":11,"sameThread":true,"status":"active","turnStatus":"inProgress","resumeAssistantChars":0,"beforeDeltaCount":6}
{"key":"completed_after_reconnect","status":"completed","ms":8156,"bDeltaCount":238,"bFirstDeltaMs":243,"bStreamChars":379,"finalChars":385,"exact":false,"hasMarker":true}
{"key":"stored_history","sameFinal":true,"chars":385}
{"resumedOnNewAppServer":true,"ms":79,"returnedFirstFinal":true,"chars":385,"turnStatuses":["completed","interrupted"]}
{"key":"second_writer","accepted":true,"sameTurn":true,"status":"inProgress","ms":5}
```

同一台伺服器約 **11 毫秒**恢復訂閱。第二個 client 收到 379 個字元，最終 `item/completed` 有 385 個字元。重連沒有補送先前的 6 個字元，必須以完整訊息校正。重啟伺服器後約 **79 毫秒**讀回已完成的回覆。

第二個 client 的 `turn/start` 被接受，並回傳同一個進行中的 turn ID。它也能中斷第一個 client 的回合。伺服器可讓多個 client 觀察同一 thread。擴充功能須自行指定唯一寫入者。 [Codex App Server](https://learn.chatgpt.com/docs/app-server)

## Claude Code

### 實測命令與輸出

先以一則純文字回覆驗證 CLI 是否提供增量。

```sh
claude -p --restricted --strict-mcp-config --tools '' \
  --output-format stream-json --verbose --include-partial-messages \
  --no-session-persistence \
  'Testing the text stream. Without tools, reply with one sentence: A quiet lantern glows by the harbor.'
```

以下是 CLI 實際輸出中與文字增量有關的欄位。

```jsonl
{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"A quiet lantern gl"}}}
{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":"ows by the harbor."}}}
{"type":"result","subtype":"success","duration_ms":1733,"result":"A quiet lantern glows by the harbor."}
```

兩筆 `text_delta` 合併後與最終文字一致。CLI 的 `--include-partial-messages` 對應 Agent SDK 的 `includePartialMessages`。本次直接驗證 CLI。兩種後端的事件都以文字片段為單位，單筆事件可以包含多個 token。 [Claude CLI 串流](https://code.claude.com/docs/en/headless#stream-responses) · [Claude SDK 串流](https://code.claude.com/docs/en/agent-sdk/streaming-output)

### 延遲、核准與中斷

持久化測試使用 `--model sonnet --effort low`。從啟動短回覆的程序到首筆文字增量約 **4.29 秒**，最終結果約 **4.33 秒**抵達。上方 `duration_ms` 來自另一筆 CLI 測試，表示該次 CLI 回報的時間。

控制測試在相同的輸出旗標之外加上 `--input-format stream-json`。檔案核准測試只開放 `Write`，並使用 `--permission-mode manual --permission-prompt-tool stdio`。測試程式核准一次 `can_use_tool`，寫出的暫存檔內容相符。另一個無工具的回合收到第一筆資料後，測試程式送出 `interrupt` 控制請求，約 **11 毫秒**收到回執。該回合以 `error_during_execution` 結束。以下是測試程式輸出的欄位摘錄。

```jsonl
{"name":"initial","model":"claude-sonnet-5-5","deltaCount":2,"firstMs":4288,"resultMs":4329,"finalMatches":true,"status":"success"}
{"name":"approval","asked":1,"allowed":1,"fileMatches":true,"status":"success"}
{"name":"interrupt","deltaCount":1,"receipt":"success","receiptMs":11,"status":"error_during_execution"}
```

### 重連與雙 client

持久化測試保留 session 紀錄。首次執行用 `--session-id` 指定新 session。初次回合完成後，再啟動新程序並以 `--resume` 續接。以下命令用 `<session-id>` 代替實際 UUID。

```sh
claude -p --restricted --strict-mcp-config --tools '' \
  --output-format stream-json --verbose --include-partial-messages \
  --model sonnet --effort low --session-id '<session-id>' \
  'Remember the exact scratch marker B0-LANTERN-PINE-61. Reply with only B0-SEED-OK.'

claude -p --restricted --strict-mcp-config --tools '' \
  --output-format stream-json --verbose --include-partial-messages \
  --model sonnet --effort low --resume '<session-id>' \
  'Return the scratch marker I asked you to remember. Output just the marker.'
```

`--resume` 成功讀回已儲存的對話，並答出先前的測試標記。第一次受限執行時，CLI 查無可續接的紀錄。允許 CLI 正常寫入 session 紀錄後，重跑成功。本次未驗證生成途中斷線後的增量回放。

雙 client 測試同時啟動兩個 `claude -p --resume '<session-id>'` 程序，各送一個不同標記。兩邊皆成功。兩筆送出都出現在同一份 JSONL，且共用同一個 `parentUuid`。沿最後一筆 assistant 記錄回溯時，該分支只包含其中一筆送出。以下是測試程式的輸出摘錄。 [Claude session 續接規則](https://code.claude.com/docs/en/sessions#resume-a-session)

```jsonl
{"name":"resume","code":0,"firstMs":4372,"resultMs":4403,"remembered":true}
{"name":"parallel_resume","bothSuccess":true,"firstMs":[3928,3924],"foundBoth":true,"commonParent":true,"lastBranchHas":[true,false]}
```

## 採用判定

**先交付 3A + 紀錄更新。** 兩邊的延遲來自少量實測。模型、提示詞和計時起點不同，這些數字適合用來確認增量早於最終回覆。Codex 樣本有約 **4.87 秒**的提前量。Claude 短回覆的樣本只有約 **41 毫秒**的提前量。

**Codex 可做受控的新 session 試點。** 驗收須確認同一 thread 只有一個寫入者，以及重連後能以完整訊息補齊增量，避免漏字和重複。核准及取消應由同一受控後端處理。

**Claude、Pi、Agy 與既有 herdr-core pane 先沿用紀錄更新。** Claude 共用 session 已出現分叉。若後續要試點 Claude，應先限定專用 session 及單一寫入者，再驗證中途斷線的恢復方式。既有 pane 保留原本的啟動、終端機與對話路徑。
