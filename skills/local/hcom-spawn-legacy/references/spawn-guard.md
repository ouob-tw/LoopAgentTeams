# 派工把關 hook

`scripts/spawn-guard.py` 是 PreToolUse hook，掛在平常的 `hcom N claude|codex|agy` 指令上：

- **派工前檢查**：Agent 要執行的指令裡有 `hcom [N] claude`、`hcom [N] codex` 或 `hcom [N] agy`（`antigravity`）時，缺下列任一項就擋下，回覆缺什麼與正確寫法。沒有例外開關。
  - Claude：`--dangerously-skip-permissions`、`--model <id>`、`--effort <level>`
  - Codex：`--yolo`（或同義的 `--dangerously-bypass-approvals-and-sandbox`）、`--model <id>`、`-c 'model_reasoning_effort="<level>"'`
  - agy：`~/.gemini/config/hooks.json` 有啟用、會檢查 `run_command` 且腳本都在的 host-guard 時，須帶 `--dangerously-skip-permissions`；沒有時反過來，帶了就擋下，提示拿掉旗標或先安裝 hook。模型與 effort 可省略
- `hcom r`、`hcom f`、`hcom send` 等其他子指令與其他 client 不檢查。判斷時比照廣播攔截寧可多擋：讀不懂的指令只要像派工就擋下，被誤擋時改寫成單純的一行指令即可。
- **放行後背景檢查**：放行的派工指令會在背景起 `scripts/spawn-watch.py`，不阻塞派工方：
  1. 從 hcom 的 `batch_launched` 事件找到這次派出的 Agent，派工方以事件的 `by` 為準。同一派工方有多組派工時，從新 Agent 程序的啟動參數（hcom 放在其環境變數的程序 ID 對應到的程序）找出模型與 effort 跟這次指令相同的那一組，有 `--tag` 時再比 tag（tag 裡 shell 會展開的部分，例如 `$n`、`${n}`、`$(…)`、`$((…))`、反引號，視為可對上任何文字，所以 `--tag vude-t$n` 對得上 `vude-t3`；這種背景程序看到符合的一組後先等 5 秒，讓 tag 寫死的另一個派工指令的背景程序先認領）；讀不到啟動參數超過 10 秒，或到 90 秒都沒有背景程序認領的那一組，改為「無法對應」：照樣訂閱等待確認並核對權限，模型與 effort 不拿別的指令的預期值比對；派工指令的 `--model` 或 `--effort` 是 shell 變數（例如迴圈裡的 `$2`）且讀得到啟動參數時，改以這組 Agent 實際的啟動參數為預期值。沒帶 `--go` 的派工只是預覽，不起背景檢查。派工指令在 `for`、`while`、`until`、`select` 迴圈裡或經 `xargs` 執行時，一個指令可能派出多組：背景程序認領一組後立即再起一個背景程序找下一組，一直到 90 秒內找不到新的一組為止。到 90 秒都找不到任何一組時，在 `watch.log` 寫明派工方、client、tag 與「分頁沒改名、模型與權限沒核對」；迴圈的最後一個背景程序則寫明這個迴圈共找到幾組。
  2. 一看到派工方的新批次就替它訂閱每個 Agent 的等待確認狀態（`hcom events sub --blocked <agent> --for <派工方>`），不等上一步對應完成，Agent 每次停在確認畫面，派工方都立即收到通知。訂閱前就已停住的，另發一則通知。
  3. 把每個新 Agent 的 Herdr 分頁改名為 `<派工方名稱最後一段>-<Agent 名稱最後一段>`（例如 `bivu-i182-guzu` 派出的 `fizo` 是 `guzu-fizo`）：從 `hcom list --json` 以 Agent 的完整名稱（含 tag，base name 可能與其他 tag 的 Agent 重複）取 `launch_context.pane_id`，`herdr pane get <pane>` 取 `tab_id`，再 `herdr tab rename <tab> <名稱>`。改名與下一步的核對同時進行，herdr 指令再慢也不拖延核對。`hcom list` 還沒有該 Agent 的 pane 時每秒重試，最多 3 分鐘。開在 Herdr 以外的終端機（`terminal_preset_effective` 不是 `herdr`）、herdr 指令失敗，或 3 分鐘內仍沒有 pane 就跳過，只寫入 `watch.log`，不通知、不影響核對。
  4. 讀 Agent 的畫面核對模型、effort 與權限：Claude 須 `bypass permissions on`，模型看開場畫面，開場畫面捲走時看底部狀態列（例如 `Opus 5.5 M · ~/work`，只認 Opus、Sonnet、Haiku、Fable 開頭的模型名，後面的單一字母 effort 縮寫不採用）；Codex 的模型與 effort 看底部狀態列；Codex 畫面通常不顯示權限模式，改看 session 紀錄 `turn_context` 的 `approval_policy: never` 與 `sandbox_policy: danger-full-access`。agy 只核對權限：畫面不顯示，改看它的程序正在寫的紀錄檔有沒有 `--dangerously-skip-permissions: auto-approving all tool permissions`；沒帶旗標啟動的不核對權限，模型與 effort 一律不核對。其他畫面上沒出現的項目也從 session 紀錄（路徑取自 `hcom list --json` 的 `transcript_path`）補：畫面讀得到滿 20 秒後就讀，不必等 Agent 閒下來；帶任務啟動（`--hcom-prompt`）的 Agent 立刻開工、一直忙、開場畫面常已捲走，也是這樣補。畫面始終讀不到的 Agent，在 3 分鐘期限前最後 20 秒也讀 session 紀錄。
  5. 不符，或 3 分鐘內無法確認時，以 `hcom-spawn` 名義點名通知派工方，寫明 Agent 名稱、預期值與實際值或無法確認的原因。畫面或 session 紀錄看到跟預期不同的值時，通知寫「does not match its launch command」；只是有項目無法確認、沒看到不同的值時寫「could not be checked against its launch command」。無法確認的原因以最後的狀態為準：只要畫面讀到過一次，就不再寫「screen could not be read」。全部相符不發訊息。不會關閉或重派 Agent（召喚失敗只關空視窗，見第 8 步）。無法對應的 Agent：讀不到啟動參數而權限相符，或指令的模型、effort 是變數且畫面或 session log 跟啟動參數一致、權限也相符時不通知，只在 `watch.log` 記一行（讀不到啟動參數時附畫面上看到的模型與 effort）；權限不符或無法確認、模型或 effort 跟啟動參數不一致或無法確認，或指令寫死模型與 effort 但啟動參數跟任何派工指令都對不上時才通知，內文附畫面上看到的值，並說明無法對應到哪個派工指令。
  6. **Codex 模型滿載**：背景程序存活期間每 5 秒看一次每個 Codex Agent 的畫面。畫面最後的錯誤是 `Selected model is at capacity`、輸入框是空的，就輸入 `Continue` 並按 Enter，同一次滿載只送一次。送出 5 分鐘後畫面最後的錯誤仍是滿載，以 `hcom-spawn` 名義通知派工方：Continue 已送出、沒反應，請換模型或交給別的 Agent。輸入框有字時不輸入，立即通知派工方並寫明原因。LAT 監控在背景程序接手前已送過 `Continue` 時（它留下 `capacity/<Agent 完整名稱>.continued.json`，記下送出時間與當時紀錄檔的長度），不再送，5 分鐘從它送出時起算；那之後紀錄檔已有 Agent 輸出就算那次已結束，現在的滿載是新的一次。Codex 紀錄檔出現完整的 Agent 輸出（回覆或工具呼叫）才算這次結束，之後再滿載是新的一次，可再送一次；只多了送出的 `Continue` 或錯誤不算。Agent 已 `inactive` 或結束時不輸入也不通知。輸入或通知失敗時下一次重試。LAT 監控看到 `capacity/` 裡有這個 Agent 的紀錄且寫紀錄的背景程序還在，就不再送 `Continue` 也不發 5 分鐘通知（見 LAT 的 `references/stall-watch.md`）；寫紀錄與 LAT 監控「確認沒人負責再送 `Continue`」都鎖住 `capacity/` 目錄，兩邊不會同時送。
  7. **Codex API 錯誤與額度用完**：同一次查看時，畫面最後的錯誤是 `■ {"type":"error",...}` 開頭的其他 API 錯誤（例如模型不支援、帳號無權限），或 `■ You've hit your usage limit`（撇號也可能是 `’`），就以 `hcom-spawn` 名義通知派工方一次，內文附錯誤內容（換行的部分接回同一段）；額度用完的通知另指向 [troubleshooting 的「Codex 額度與 CPA 恢復」](troubleshooting.md#codex-額度與-cpa-恢復)。同一段錯誤內容只通知一次（額度用完的重置時間不同算另一段），不輸入任何字、不重試或重開。通知失敗時下一次重試。
  8. **召喚失敗時關掉空視窗**：hcom 記下這個 Agent 的 `launch_failed` 事件（例如參數或模型錯到 client 立刻結束），或 3 分鐘內 Agent 一直沒準備好、最後也不在 `hcom list` 時，算召喚失敗，改發失敗通知（附 hcom 記的失敗原因），不發核對結果。同時關掉 hcom 為它開的 Herdr 視窗，通知裡寫明已關閉或沒關的原因：
     - 視窗以 hcom 的紀錄為準，不看視窗標題：先用背景程序執行期間在 `hcom list --json` 看到的 `launch_context.pane_id`；立刻結束的 Agent 常在讀到之前就離開 `hcom list`，這時改看 hcom 的啟動紀錄：hcom 留著每次啟動的執行腳本 `<HCOM_DIR>/.tmp/launch/<client>_<名稱>_*.sh`（匯出該次的 `HCOM_LAUNCH_BATCH_ID` 與 `HCOM_PROCESS_ID`），以及綁定前記著視窗的 `<HCOM_DIR>/.tmp/terminal_ids/<程序 ID>`。批次 ID 與名稱都相同的腳本給出程序 ID，再由它取視窗；同名的其他批次或其他 client 對不上，對到兩個視窗時不關，找不到就不關並在通知寫明。
     - 先讀完 `herdr pane process-info` 與 `hcom list`（沒有別的 Agent 記著同一個視窗），再緊接著核對、中間不等任何指令：前景程序只有一個，就是 hcom 為這個 Agent 留下、停在提示字元的閒置 shell（hcom 的啟動腳本在 Agent 結束後拿掉啟動 ID 再換成 `bash -l`，所以環境帶它的名稱與 client、沒有 `HCOM_PROCESS_ID`；指令只是 `bash`、`bash -l` 這類登入 shell，沒有腳本或 `-c`；沒有子程序；睡在行編輯器等按鍵的 select／poll，即 `/proc/<pid>/wchan` 是 `do_select` 或 `do_sys_poll`，且終端機不在行模式（行編輯器等按鍵時會關掉 `ICANON`）；在 `read`（含 `read -t`，它也睡在 select）或腳本裡等輸入時終端機在行模式，不算），才 `herdr pane close`，關後再確認視窗已不在。還在跑的啟動、派工方自己的視窗、有人在裡面跑腳本或背景工作都不關；開在 Herdr 以外的終端也不關。
     - 召喚成功的 Agent、準備好之後才正常結束的 Agent，視窗一律不碰。
  9. Agent 結束後移除訂閱、不再通知，背景程序結束；核對途中結束的 Agent 不發核對結果（召喚失敗的見上一步）。背景程序意外中斷或移除訂閱失敗時，下一次派工會清掉已結束 Agent 的遺留訂閱。

紀錄放在 `${XDG_STATE_HOME:-~/.local/state}/hcom-spawn/`：`watch.log` 是背景程序的錯誤輸出、找不到派工批次、分頁改名失敗與無法對應但核對相符的紀錄，`subs/` 是尚未移除的訂閱，`claims/` 記已被背景程序認領的派工批次（一天後清除），`capacity/<Agent 完整名稱>.json` 記哪個背景程序（pid 與啟動時間）負責該 Codex Agent 的滿載處理，Agent 結束或背景程序結束時移除。

## 安裝

先將 `skill_dir` 換成本技能實際安裝目錄的絕對路徑，再把下列 group 併入各 client 的 `PreToolUse` 陣列，保留既有 entries（可與廣播攔截共用同一個 `Bash` group，在其 `hooks` 陣列再加一筆）。

Claude Code（`~/.claude/settings.json` 的 `hooks`）與 Codex（`$CODEX_HOME/hooks.json` 的 `hooks`）寫法相同：

```json
{
  "matcher": "Bash",
  "hooks": [
    {
      "type": "command",
      "command": "uv run --no-project python <skill_dir>/scripts/spawn-guard.py"
    }
  ]
}
```

- Claude Code 重啟後在 `/hooks` 確認。
- Codex 重啟後須在 `/hooks` 檢查並信任此 command；搬動技能或更新 command 後要重新信任。
- 已在執行的 Agent 不會套用，重啟後才生效。

驗證：在 Agent 內執行 `hcom 1 claude --go --name <自身名稱>`，應被擋下並列出三個缺項，且沒有 Agent 被啟動。
