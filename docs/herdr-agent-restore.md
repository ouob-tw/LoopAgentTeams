# Herdr 啟動復原（背景程式）

Herdr 0.9.5 重開時，會在原面板執行每個面板保存的「重開指令」。`scripts/lat-agent-restore watch` 是在背景執行的小程式，負責讓 Claude、Codex 面板的重開指令一直是最新的。它不用鉤子，也不改 Herdr、HCOM。

## 怎麼運作

- 跟著 Herdr 的事件（面板建立、偵測到 Agent、結束、關閉、移動），另外每 10 秒補掃一次；有面板還沒登記成功時改成 3 秒一次。
- 每個 Agent 面板：用 `pane.process_info` 找到面板裡的 Claude／Codex 程序（Codex 的 `app-server`、`exec` 等非互動程序不算），讀它實際的啟動參數、資料夾、`CLAUDE_CONFIG_DIR`／`CODEX_HOME` 與 HCOM 身分。Herdr 的 Agent 標籤只當參考（實測 Herdr 會把 node 包裝的 Codex 標成 Claude）。
- 組好的指令用 `pane.report_agent_session`（`source` 為 `lat:restore`、`resume_argv`）交給 Herdr 保存。指令有變（程序重啟、換參數、暫停）才重送，另外每 5 分鐘重送一次；Herdr 重開後全部重送。
- 讀不齊資料時跳過該面板、寫一行紀錄，下一輪再試；不改用預設權限硬開。紀錄是 JSON，每行一筆，同一面板同一原因只寫一次；紀錄只寫面板、程序編號與原因，不寫指令內容（指令可能含私人設定）。

## 重開指令

| 情況 | 指令 |
|---|---|
| 仍在 HCOM 上（程序有 `HCOM_INSTANCE_NAME`，或對話編號對得上 HCOM 的紀錄），而且已有第一回合 | `lat-agent-restore hcom --cwd <資料夾> --set HCOM_DIR=<…> [--set CLAUDE_CONFIG_DIR=…] -- hcom r <名稱> --go --run-here --dir <資料夾>`，HCOM 自己重放保存的啟動參數；啟動前失敗會自動重試（見下節）。HCOM 還沒記下對話編號時先不登記，下一輪再試 |
| 看板暫停中（`hcom stop` 已移除它的紀錄）或不在 HCOM | `lat-agent-restore exec --cwd <資料夾> [--set CLAUDE_CONFIG_DIR=…] -- claude --resume <id> <原參數>`；Codex 為 `… -- codex resume <id> <原參數>`。`exec` 執行時先清掉所有 `HCOM_` 開頭的環境變數再啟動客戶端，就算 Herdr 自己的環境帶著也不會接上 HCOM |
| 還沒有第一回合（Claude 還沒有對話檔、Codex 還沒有開著的對話紀錄檔），HCOM Agent 也一樣（`hcom r` 接不回空對話）。Claude 的對話編號沒人回報時，若它的專案資料夾裡沒有在它啟動後寫入的對話檔、也不是用 `--continue`／`--resume` 啟動，也算這一種 | 沒有對話可接，同樣經 `exec` 不帶 HCOM 用原參數重新啟動；Claude 知道編號時加 `--session-id <id>` 沿用同一個編號，不知道時直接 `claude <原參數>`；Codex 直接 `codex <原參數>`。指令裡另帶 `--pane <面板>`，讓兩個條件相同的面板不會被 Herdr 當成重複而只開一個 |

- 權限只看啟動參數：BYPASS 啟動的照樣 BYPASS，沒帶的也不會被提高。Shift+Tab 臨時切換不追。
- 原參數會去掉：第一句提示（`--` 之後與一般位置參數）、原有的 `--resume`／`--continue`／`--session-id`／`--fork-session`、`--worktree` 等會換地方或重送的參數、Codex 的 `-i` 圖片。暫停或不在 HCOM 時，也去掉指向 HCOM 目錄的參數（HCOM 的設定、外掛）和 Codex 的 HCOM 開場說明（`developer_instructions`）。
- `CLAUDE_CONFIG_DIR`／`CODEX_HOME` 有設定時寫進指令。
- 原參數照原樣保存，包括直接寫在參數裡的設定內容（例如 `--settings` 的 JSON）。這些文字本來就看得到（程序清單），只存進使用者自己的 Herdr 存檔；背景程式的紀錄則完全不寫指令內容。
- `lat-agent-restore` 必須在 **Herdr 伺服器啟動時**的 PATH 上（安裝器會建立 `~/.local/bin/lat-agent-restore`），`uv` 也要找得到。
- 對話編號來源，依序：Codex 程序目前開著的對話紀錄檔（`rollout-…jsonl`，在 TUI 裡 `/resume` 換對話後也是最新的）；Herdr 官方整合回報的 `agent_session`；啟動參數裡寫明的編號（`--resume`／`--session-id`、`codex resume <id>`）。連到遠端（`--remote`）的 Codex 讀不到本機紀錄檔，查不到編號時先不登記。
- 參數表裡沒有的選項無法判斷是否帶值，該面板會跳過；這時 Herdr 用它自己的接續方式（只帶對話編號，用預設權限、不接 HCOM），權限只會變低不會變高。Herdr 的限制：最多 64 個參數、8192 位元組（UTF-8）、不能有單引號或控制字元，超過也會跳過。

## HCOM 接回的重試

很多面板同時接回時，HCOM 的資料庫會被同時寫入而鎖住，搶輸的 `hcom r` 失敗（`Error: No instances launched (0/1): database is locked`）。`lat-agent-restore hcom` 在原資料夾執行同一個 `hcom r`，等它結束後判斷是不是「Agent 還沒起來就失敗」：

- **是，重試**：
  1. 結束的程序還是 hcom 本身。`hcom r --run-here` 成功時會把自己換成（exec）HCOM 的啟動腳本（bash），再由它開 Agent；所以程序名稱（`/proc/<pid>/comm`）沒變，就表示還沒交棒給 Agent。這是在程序結束、還沒回收前讀的，不會因為結束太快而讀錯。
  2. 已經交棒，30 秒內以非 0 結束，而且 HCOM 的紀錄證明 `hcom pty` 沒能寫下 Agent 的程序編號：這次嘗試建立名稱紀錄（`created`）之後有 `launch_failed` 事件，或這次建立的名稱紀錄裡程序編號仍是空的（`hcom r` 開始時會先清掉同名的舊紀錄、寫一筆 `stopped`，那筆不算）。`hcom pty` 開了 Agent 後要先寫下程序編號；寫不進去（`failed to persist PTY process: database is locked`）時一定立刻把 Agent 關掉，所以 Agent 沒有真的跑起來。Claude 的啟動鉤子可能已經寫了一筆狀態（nehive 就是這樣），這不算 Agent 起來了。
- **不是，不重試**：其他情況都當作 Agent 已經跑過、之後正常或異常結束（包括使用者 `/exit`），不會再開一次：程序編號寫下過（紀錄裡有編號、或有 `ready`／`stopped` 事件）、只是沒有任何紀錄、交棒後以結束碼 0 結束、跑超過 30 秒，或讀不到 HCOM 資料庫無法判斷。
- **次數與等待**：最多 6 次；每次之間等隨機的 1–2、2–4、4–8、8–16、8–16 秒；第一次開始後 60 秒就不再開始新的一次。每次重試前在面板印一行原因與下一次的等待時間。
- **全部失敗**：面板最後印一行 `could not restore <名稱> after <N> tries: <原因>. Restore by hand: env -C <資料夾> HCOM_DIR=<…> hcom r <名稱> --go --run-here --dir <資料夾>`，可直接複製執行。結束碼沿用最後一次 hcom 的結束碼。
- **過期的「still running」紀錄**：`hcom pty` 在上述情況失敗時，HCOM 可能留下沒有程序編號的紀錄，之後 `hcom r` 會回「still running」（2026-12-07 nehive）。重試前，只有同時符合以下條件才執行 `hcom stop <名稱>` 清掉它：紀錄是這次接回開始之後才建立的、紀錄裡有對話編號、紀錄的程序編號是空的或已不存在、而且主機上沒有任何程序帶著 `HCOM_INSTANCE_NAME=<名稱>`。`hcom stop` 會把對話編號和啟動參數存進快照，下一次 `hcom r` 接回同一段對話。接回開始之前就存在的紀錄一律不動。
- 等待時，面板裡的 Ctrl-C 只送給 Agent，不會讓重試程式結束。
- 看不到 hcom 的錯誤文字（它和 Agent 共用終端機，不能攔下來），所以不會好轉的錯誤（名稱不存在、`No session ID recorded`、接回前就存在的「still running」紀錄）只要發生在交棒前，也會照樣重試，約 1 分鐘後才印出手動指令。

舊格式（`env -C … hcom r …`，沒有重試）已存進 Herdr 的面板：主機上的程式更新後執行 `install-agent-restore.py install --apply`（或 `systemctl --user restart lat-agent-restore`），背景程式重新啟動後會把所有面板的指令重送一次，換成新格式。

已知限制（HCOM 0.7.31 的行為，不在這裡修）：若資料庫被鎖得夠久，連 Claude 啟動時的 HCOM 鉤子也寫不進去，HCOM 會把綁定退回，並把這段對話掛到一個新的孤兒名稱上（實測：`sessionstart.orphan_created`）。這時原名稱的紀錄沒有對話編號，`hcom r <名稱>` 會回 `No session ID recorded`，重試也沒用，面板會印出手動指令；要接回得先 `hcom stop <孤兒名稱>` 再 `hcom r <對話編號>`，而且接回後用的是孤兒名稱。

## 安裝

在穩定保留的 checkout 執行（不要用之後會刪的 worktree）。先預覽，確認後加 `--apply`：

```bash
uv run --no-project python scripts/install-agent-restore.py install
uv run --no-project python scripts/install-agent-restore.py install --apply
```

安裝會：

1. 建立 `~/.local/bin/lat-agent-restore` 連結（舊存檔仍用這個名字呼叫）。
2. 寫入使用者層級服務 `~/.config/systemd/user/lat-agent-restore.service` 並 `enable`、`restart`。開機自動啟動需要 linger（`loginctl show-user $USER -p Linger` 應為 `yes`）。
3. 服務啟動成功後，才從 `~/.claude/settings.json` 和 `~/.codex/hooks.json` 移除舊鉤子。只移除與舊安裝器在同一個 checkout 寫下的字串完全相同的指令（`uv run --no-project python <這個 checkout>/scripts/lat-agent-restore hook claude|codex`）；被改過、合併了其他動作或來自其他 checkout 的指令都不動，請自行比對。設定檔位置不同時用 `--claude-config`／`--codex-config` 指定。

Herdr socket 不在 `~/.config/herdr/herdr.sock` 時加 `--socket <路徑>`。查看狀態與紀錄：

```bash
systemctl --user status lat-agent-restore
journalctl --user -u lat-agent-restore -f
uv run --no-project python scripts/lat-agent-restore watch --once --dry-run   # 只在終端機印出會登記的指令
```

## 舊存檔

舊版（鉤子）在 Herdr 存檔裡留下 `lat-agent-restore resume <client> <session>`。背景程式啟動後，仍在執行的 Agent 會在幾秒內被新指令覆蓋。還沒被覆蓋的舊指令仍可執行：舊紀錄（`~/.local/state/lat-agent-restore`）有 HCOM 名稱、且看板沒有這個對話的暫停紀錄時，照舊版用 `hcom r <名稱> --go --run-here --dir <資料夾>` 接回（HCOM 重放自己保存的啟動參數，不另加權限；同樣有上面的重試）；其他情況不接 HCOM、不帶任何權限參數，直接 `claude --resume <id>`／`codex resume <id>`。有舊紀錄時沿用其中的資料夾與客戶端設定目錄，沒有時用面板資料夾。舊版的程序身分、停止原因等檢查都不再做。

## 還原

```bash
uv run --no-project python scripts/install-agent-restore.py uninstall --apply
```

停用並移除服務；`lat-agent-restore` 連結保留，因為 Herdr 存檔可能還在用。若要回到舊的鉤子版本，切回舊版 git 版本後依當時文件重新安裝。

## 限制

- Herdr 只接受它已偵測到原生程序的面板（之前回 `resume_not_accepted`，背景程式會重試）。
- Agent 正常結束後，是否不再重開取決於 Herdr 是否已忘記該面板；隔離實測中 Herdr 在 Claude `/exit` 後 25 秒仍標示該面板有 Agent。
- `hcom r` 的接回行為由 HCOM 決定；背景程式只在 HCOM 沒有保存啟動參數（中途加入的 session）時補上原參數。
- 還沒有第一回合的 HCOM Agent 重開後不接回 HCOM 名稱（`hcom r` 接不回空對話）；HCOM 開的 Agent 啟動時就有第一句提示，實際上很少遇到。
- 暫停或不在 HCOM 的 Codex，`developer_instructions` 內容含有 `hcom` 字樣時會被當成 HCOM 的開場說明拿掉。
- 安裝器寫入設定檔前會再比對一次；比對後到替換之間的極短時間內若客戶端同時存檔，那次存檔會被蓋掉。

## 測試

`scripts/tests/test_agent_restore.py`：組指令、跳過條件、程序與 HCOM 判斷、socket 格式、舊指令、HCOM 接回重試（用假的 `hcom`：先鎖住幾次再成功、一直失敗、Agent 跑過後結束、交棒後立刻失敗）、過期紀錄的清除條件、安裝與移除。完整的停機重開驗收要在獨立設定、socket、`HCOM_DIR` 的 Herdr 做，不重啟正式 Herdr。
