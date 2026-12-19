# Agent 沉默、卡住、額度與身分恢復

召喚者用的處理程序。

## 存活檢查

送出 `--intent request` 後替它設期限（審查或一般任務約 10 分鐘，長時間測試依預估延長），用 `hcom events sub --idle <名稱> --name <自身名稱>` 等它閒置；到期仍沒回覆、或閒置了卻沒回應，依序：

1. `hcom list -v --name <自身名稱>` 看狀態與未讀數，分辨 active、listening、blocked。
2. `hcom term <名稱> --name <自身名稱>` 看畫面，確認是在工作、停在確認畫面，還是本輪出現錯誤。
3. 需要看它做了什麼就 `hcom transcript <名稱> --last 30 --name <自身名稱>`，不要整份讀完塞滿自己的上下文。
4. 仍不清楚就直接傳訊問進度（`--intent request`）。還在工作就繼續等，不重啟。

判斷依據取自畫面上**本輪**的內容，歷史殘留訊息不算。

### 訊息排隊送不進去

對方久無回應，或 `hcom list --json` 的 `unread_count` 一直不歸零時，用 `hcom term <名稱> --json --name <自身名稱>` 看 `ready`、`prompt_empty`、`input_text`，分兩種情況。兩種情況下 HCOM 都不會把訊息送進去，重送訊息沒有用。

**狀態卡在 `active`**：`hcom list --json` 顯示 `active`，紀錄卻很久沒變，畫面是 `ready=true`、`prompt_empty=true`。Agent 其實已停在空輸入框，只是 HCOM 沒收到回到閒置的事件。已知兩種觸發：

- Codex 回合結束後自己跑記憶整理，整理用的工具把狀態改成 `active`，之後沒有事件改回來。
- 回合中開的背景指令在回合結束後才執行 `hcom send`，把已經 `listening` 的狀態改成 `active tool:send`。

用一句催促把它叫醒：

```bash
hcom term inject <名稱> 'You have unread hcom messages. Read them and continue.' --enter --name <自身名稱>
```

送出後用 `hcom term` 確認它開始新的一輪。這個問題已回報上游（aannoo/hcom issue 151）；HCOM 修好之前照此處理。

**輸入框殘留文字**：`hcom list -v` 顯示 `listening: uncommitted text`，畫面 `prompt_empty=false`、`input_text` 有字。HCOM 為了不蓋掉使用者打的字而暫停投遞。先確認那段字不是使用者要送出的內容，必要時抄下原文，再每個字元送一次退格清空（`hcom term inject <名稱> $'\x7f' --name <自身名稱>`），清空後排隊的訊息會立刻送達。

## 卡住時升級 effort

- 單次測試失敗不算卡住。符合下列任一條件才算卡住，都不符合就維持目前 effort：
  - 同一問題試過兩種不同方法仍無新進展。
  - 同一個驗收目標連續 3 輪「修正 → 部署 → 驗證」都沒通過；就算每輪都有進展也照算。沒有部署步驟的任務，一輪就是「修正 → 驗證」。該目標驗證通過，或目標改變，計數歸零。
- 第二個條件由被召喚的 Agent 計數，連續第 3 輪失敗時依第一則任務訊息的「卡住回報」回報；召喚者收到後照下面的升級流程走，不必逐輪追問。
- 卡住時照 [SKILL.md 的「選模型與 effort」](../SKILL.md#選模型與-effort) 派工時定下並記在任務檔的升級路線（沒被指定覆蓋就是表中該任務列的升級欄；不依目前模型重新查）走下一格，不跳格，也不試該列沒列的級別。只用該模型支援的 effort。
- 下一格只改 effort 時，照下方步驟接回同一個 session；下一格要換模型時，照「換模型交接」。
- 走到最後一格、該模型最高可用級別或使用者給的上限仍卡住，回報使用者決定換模型、換新上下文或拆小任務。
- 缺資訊、帳號、權限或環境問題，先處理阻礙，不靠加 thinking 重試。新任務回到起始 effort。

選定更高 effort 後，由召喚者保留原對話升級：

1. 記下 Agent 名稱、session ID、工作目錄、未提交成果及原 model／effort／權限，保存失敗證據、已排除的方法與下一個待驗證假設。
2. `hcom kill <名稱> --name <自身名稱>` 關閉該 Agent，確認舊程序已退出；只操作自己召喚的目標，不關整組。
3. 依 [接回已關閉的 Agent](../SKILL.md#接回已關閉的-agent) 的 client 指令，以新 effort 接回**同一個 session**，並完成該節的畫面、transcript 與對話延續核對。
4. 核對通過後，把步驟 1 的接續資訊送回原 Agent，繼續待驗證假設。只有接回失敗或新 effort 無法生效，才記錄錯誤與核對結果、確認失敗程序已退出，帶著成果位置、失敗證據、已排除方法及下一個假設召喚新 Agent 接手。

### 換模型交接

HCOM 接回同一個 session 時換模型尚未驗證，所以換模型改用新 Agent 接手：

1. 保存交接：目標與限制、任務／worktree 歸屬、原 session ID 與 transcript 位置、未提交成果、失敗證據、已排除的方法、下一個待驗證假設。
2. `hcom kill <名稱> --name <自身名稱>` 關閉舊 Agent，確認程序已退出。
3. 以新模型與 effort 啟動新 Agent，照「啟動後核對」確認模型、effort、權限，再送出交接，確認它從交接的下一步接續。

## 召喚者身分掉線

自己的 HCOM 身分掉線時，先查 `hcom list <自身名稱> -v` 的 `Bindings`：

- **含 `hooks`**：用 `hcom start --as <自身名稱> --name <自身名稱>` 恢復。
- **不含 `hooks`**（例如 Herdr 重啟後以純 `claude --resume`／`codex resume` 開回窗格）：`hcom start` 看似成功，卻收不到訊息，因為 hooks 只在 `hcom <工具>` 啟動時載入。結束程序後用 `hcom r` 重開，session 與名稱不變。程序無法重開自己，由使用者或其他 Agent 在同一個窗格操作：
  1. `hcom stop <名稱>`，再在程序的輸入框送 `/exit`。
  2. 等程序結束、窗格回到 shell，輸入 `hcom r <名稱> --go <權限參數>`。
  3. `hcom r` 會重放舊的啟動參數，其中的權限可能比程序當下寬（例如舊紀錄是 `--dangerously-skip-permissions`，實際跑的是 auto）。必須明確傳入程序當下的權限模式，例如 Claude 的 `--permission-mode auto`、Codex 當下的 sandbox 與核准參數，不可因重開放寬權限。
  4. `hcom list <名稱> -v` 的 `Bindings` 出現 `hooks` 才算接回。

恢復後從最後已處理的事件往後補讀 `hcom events` 與相關 transcript，核對哪些 Agent 還開著、哪些回報漏掉了，才繼續指揮。

## Codex 額度與 CPA 恢復

Codex 回合因 `You've hit your usage limit` 或上游錯誤停止時，先核對是當前回合的停止，而非畫面留下的舊錯誤；仍在工作就等待。

0. **確認 provider**：程序存活時以 `hcom list <名稱> -v --name <自身名稱>`、已退出時以 `hcom list --stopped <名稱> --name <自身名稱>` 找 session ID 和 `Transcript` 路徑，讀該紀錄最後一筆 `event_msg` 的 `payload.type=thread_settings_applied` 中 `payload.thread_settings.model_provider_id`；沒有這筆設定時才讀原始 `session_meta.payload.model_provider`。設定紀錄缺少 provider 時視為不明，不回退到舊值。provider 不明或讀不到時回報上一層，不搬移、不判定整池用完。若已確認不是 `cpa`，先記下 session ID、工作目錄、未提交成果及原本的 model、effort、權限；記下接回前 Transcript 的行數；程序仍存活時照 [回報與收尾](../SKILL.md#回報與收尾) 用 `close-agent.py` 關閉並確認退出，已退出則略過。接著執行：

   ```bash
   hcom r <名稱或session-ID> --go --name <自身名稱> -c 'model_provider="cpa"'
   ```

   照 [接回已關閉的 Agent](../SKILL.md#接回已關閉的-agent) 保持原 model、effort 與權限，重新查 `Transcript` 路徑，確認行數之後最後一筆 `thread_settings_applied` 記錄之 `model_provider_id` 是 `cpa`，且其後有新回合的 `task_started` 或 `turn_context` 紀錄，才繼續；原始 `session_meta` 不會因接回而更新，不能當作接回後的證據。接回失敗或無法確認時回報上一層，不判定整池用完。
1. **原地續作一次**：送同一位 Agent 一則續作訊息；程序已退出時以原 session ID 接回，再讓它續作。CPA 在下一個請求處理帳號輪替。確認實際工作進展。
2. **再次停在額度用完**：已確認 `cpa`，且續作後的新一回合又停在額度用完，才視為整池用完；續作前的舊錯誤不算。自動交接未完成工作給全新的 Claude Agent：astra 用 fable 或 opus，sol、terra 用 sonnet，事後回報使用者。Claude 也沒有額度時才由使用者決定。

不兌換 reset，不使用 API 計費帳號。`model is not supported` 與其他 API 錯誤一樣直接回報錯誤內容。

## Claude 額度

- **Claude 額度耗盡，受影響的是後端實作任務**：不必等使用者選擇，照「換模型交接」改派 Codex 接手：複雜以外用 `gpt-6.2-sol` `medium`（卡住再換 `gpt-6.3-astra` `high`），複雜的用 `gpt-6.3-astra` `high`，事後回報哪些任務換了。不換 Claude 帳號。
- **其餘情況的 Claude 額度耗盡**（審查、參謀、前端、召喚者自己額度用完）：保留成果並回報使用者，由使用者決定等待、兌換 reset 或其他做法。
