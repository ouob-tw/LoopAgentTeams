# 整套測試閘門（suite-gate）

整套測試一律透過 `scripts/suite-gate.py` 執行。同一份程式內容用同一個指令跑過且通過時直接回報上次結果；相同請求同時送出只跑一次；排隊中的整套測試依主機剩餘的 CPU 與記憶體放行（只有第 1 套不看主機狀況，最多 8 套，可在設定檔調整），主機壓力過高時暫停放行。只跑單一檔案或指定範圍的測試不必經過閘門；但專案登記為重指令的（瀏覽器測試檔、建置、型別檢查）要走輕量路徑排隊，見[輕量路徑](#輕量路徑light)。

專案登記檔有對照表時，分支合併前對最終版本用 `affected --purpose pre-merge` 只跑這次改動影響到的測試，內容相同且已通過的測試直接沿用；整批合併後也只跑這批改動的受影響測試，並寫一筆總結紀錄（見[合併後受影響測試](#合併後受影響測試--purpose-post-merge)）。整套只在發布前或寫明原因時跑，並且要標明用途（見[受影響測試與對照表](#受影響測試與對照表)）。沒有對照表的專案，同樣兩條指令改跑每一套登記的整套各一次，同內容沿用（見[沒有對照表的專案](#沒有對照表的專案)）。

推送到 main 或推送標籤前，可以用 Git pre-push 檢查確認這份內容已有每一套整套的通過紀錄（見[推送前把關](#推送前把關pre-push)）。

本機整合分支最新內容缺整套通過紀錄、且距該套上次通過超過一天時，每小時的背景執行會補跑那幾套，不擋任何人；推送前檢查直接沿用它同內容的通過紀錄（見[背景整套](#背景整套background)）。

這台忙到要排隊時，閘門可能把測試送到設定檔列出的其他主機跑，結果照樣記在這台（見[送到別台主機跑](#送到別台主機跑分流)）。

直接在整合分支上提交時，可以用 Git pre-commit 檢查先跑這次暫存改動影響到的測試（見[提交前把關](#提交前把關pre-commit)）。

整套跑完後，距上次整理太久或整套明顯變慢時，閘門會開整理票或提醒（見[定期整理觸發](#定期整理觸發)）。

以下 `<skill>` 指本技能安裝後的目錄。只用標準函式庫，只支援 Linux。

## 跑整套測試

```bash
uv run --no-project python <skill>/scripts/suite-gate.py run -- <整套測試指令>
uv run --no-project python <skill>/scripts/suite-gate.py run --rerun "<原因>" -- <整套測試指令>
```

- `--` 之後可以是一整串 shell 指令（一個引號包住的字串，以 `sh -c` 執行），也可以是拆開的參數。指令文字會原樣算進指紋，引號或寫法不同就算不同指令；同一個整套測試請固定用同一種寫法。
- 字串指令文字裡有 `|`（引號裡的、`||` 也算）時，只要前面任何一段失敗，這次就記為失敗（等同 pipefail），不會被最後一段的結束碼蓋掉。沒有 `|` 的指令照舊以 `sh -c` 執行。改用 `bash` 時，靠 dash 專屬行為的指令（如 `echo -e`）結果可能不同。`/bin/sh` 不支援 pipefail（例如 dash）時，有管線的指令改用 POSIX 模式的 `bash`；兩者都沒有就拒絕執行、不寫紀錄。指紋只看指令文字，不受執行用的 shell 影響，已登記指令的既有紀錄照常沿用。
- 執行目錄與指令是登記表 `full_suites` 的某一套，但傳法（整串或拆開的參數）或寫法（多餘空白、引號）不同而指紋不同時，執行前印出提醒：這筆結果不會被推送前檢查與安裝檢查採用，並印出登記的寫法。不擋執行。
- 測試的輸出與結束碼原樣轉出。閘門自己的訊息印在 stderr，開頭是 `suite-gate:`。
- 已通過時不執行，印出上次的執行者、時間、耗時、指令與輸出結尾，以 0 結束，並提醒把這筆當作結果回報：別人要求「再跑一次」本身不是重跑的理由，有具體原因（環境變了、在查偶發失敗等）才用 `--rerun`。
- 資料庫、外部服務或沒進版控的設定改了、需要重跑時，用 `--rerun` 寫原因；原因會記進紀錄。`--rerun` 同樣要排隊。
- 有對照表的專案，`run` 必須標明用途，否則不執行、以結束碼 2 回覆 `affected` 指令與合併後的指令：

  ```bash
  uv run --no-project python <skill>/scripts/suite-gate.py run --purpose release -- '<整套測試指令>'     # 發布前
  uv run --no-project python <skill>/scripts/suite-gate.py run --reason "<為什麼需要整套>" -- '<整套測試指令>'
  ```

  有對照表的專案，`run --purpose post-merge`（含 `run --registered --purpose post-merge`）不執行、以結束碼 2 回覆 `affected --base <起點> --purpose post-merge`：整批合併後改跑受影響測試（見[合併後受影響測試](#合併後受影響測試--purpose-post-merge)）。確實需要整套時改用 `--reason` 寫明原因放行。沒有對照表的專案照舊可以用 `--purpose post-merge` 跑整套，也可以改用 `affected --base <起點> --purpose post-merge`（見[沒有對照表的專案](#沒有對照表的專案)）。

  用途與原因寫進紀錄，不進指紋：同內容已有的通過紀錄（不論用途），發布前可以直接沿用。帶用途的執行沿用了上次結果時，另寫一筆沿用紀錄（`kind: "reuse"`，含用途、被沿用那筆的時間與執行者），本身不能再被沿用；指紋記在 `reused_fingerprint`，不寫 `fingerprint`，所以不看 `kind` 的讀者（例如舊版閘門）找同一指紋的最新紀錄時仍是那筆通過紀錄。`--rerun` 只管「要不要沿用」，不能代替用途。沒有對照表的專案不需要用途，可以照舊帶。

### 照登記寫法跑（`run --registered`）

```bash
uv run --no-project python <skill>/scripts/suite-gate.py run --registered --purpose release        # 每一套
uv run --no-project python <skill>/scripts/suite-gate.py run --registered web --purpose release    # 指定的幾套
```

照登記表 `full_suites` 的指令文字與執行目錄跑全部或指定的整套，每套都經過閘門（同樣排隊、同內容沿用），結果就是推送前檢查與安裝檢查找的那筆。各套同時開始，每套是自己的一個 `run`，照一般的主機名額排隊，所以同時跑幾套由名額規則決定（見[等待與名額](#等待與名額)），整批時間約等於最慢的一套。每套各寫自己的紀錄；一套失敗其餘照跑。跑多套時每行輸出前面加上 `[<執行目錄>] `，結束時每套印一行結果（`passed`、`exit <碼>` 或 `not run`）。套件以執行目錄（例如 `web`、`.`）或完整指令文字指定，名稱對不上時不執行並列出登記的套件。一律要帶 `--purpose` 或 `--reason`（沒有對照表的專案也一樣），可加 `--rerun`；`--` 之後不能再接指令。結束碼取第一個非 0 的。

`run --registered` 不在目前的工作區跑，而是測目前 `HEAD` 那個提交：

- 開跑前印出要測的 `HEAD` 提交編號；工作區有沒提交的改動時提醒「這些改動不會被測到」，要測就先提交。
- 在閘門狀態目錄底下的 `checkouts/` 建一個暫時的 detached worktree（`git worktree add --detach`），印出它的位置，所有套件都在裡面跑。跑的期間在原工作區改檔、合併或切換分支，都不影響結果，也不會讓紀錄變成「內容改變、不可沿用」。
- 指紋不含路徑，所以暫時目錄裡的通過紀錄就是這份內容的紀錄：原工作區內容與 `HEAD` 相同時，`status`、沿用、推送前檢查與安裝檢查都認得它。`fingerprint_include` 列的檔案中被 Git 忽略的，會先從原工作區複製進去，指紋才會相同；有追蹤或沒被忽略的新檔維持 `HEAD` 的內容。
- **準備步驟**：套件目錄有鎖檔時，先在暫時目錄的該目錄裝依賴，依序找第一個存在的鎖檔決定做法：`bun.lock` 或 `bun.lockb` 執行 `bun install --frozen-lockfile`；沒有 bun 鎖檔、有 `package-lock.json` 時執行 `npm ci`。pnpm、yarn 的鎖檔不裝。同一目錄只做一次；它在自己的工作階段執行，結束（含 Ctrl-C）時連同它留下的程序一起停掉。安裝的輸出照常即時顯示。準備失敗（裝不起來或指令找不到）時該套不執行、不寫紀錄，安裝的輸出存成失敗日誌（第一行寫環境錯誤與原因），印出「not run: 環境錯誤 (environment error): preparing <目錄> failed (<指令> exited <碼>; missing program <程式> (not found); full output: <失敗日誌>)」並以 2 結束（輸出裡有環境訊號點名的程式時才有 `missing program` 那段），這不是測試結果；其餘套件照跑。
- 某套啟動不了（例如執行目錄不存在）時同樣印出「not run」、以 2 結束，其餘套件照跑。
- Ctrl-C 或 `kill` 會轉給每一套還在跑的 `run`，等它們都停掉測試後才結束，不寫紀錄；其他原因提早結束時也先停掉已開始的套件，再移除暫時目錄。
- 跑完（通過、失敗或 Ctrl-C）都會移除暫時目錄並清掉 worktree 登記；移除失敗時印出位置，請手動刪除後執行 `git worktree prune`。閘門被強制殺掉時會留下，同樣手動清。
- 單獨的 `run -- <指令>` 與沒帶 `--purpose post-merge` 的 `affected`（包括退回整套）仍在目前工作區執行。

### 怎樣算「同一份內容」

指紋由三樣組成：工作區內容（追蹤檔加上沒被忽略的新檔，等同 `git add -A` 後的 tree，不動真正的索引）、指令文字、執行目錄相對於 repo 根的路徑。所以合併後 tree 沒變、或在另一個工作區內容相同，都會沿用。

登記表 `full_suites` 裡宣告了 `depends_on` 的整套（指令文字與執行目錄都和登記相同、以一整串指令執行時），內容只看這些檔案：它的執行目錄、全閘門共用的檔案（`.suite-gate.json`、`.suite-gate.d/**`、根目錄的 `.gitignore`）、`fingerprint_include` 列的檔案，以及 `depends_on` 列的路徑。其他地方改了，這套的通過紀錄照樣可以沿用；共用檔案一改，每一套都要重跑。沒宣告的整套、執行目錄是 `.` 的整套與其他指令仍看整個 repo。紀錄的 `tree` 是只含這些檔案的 tree。

- 只有結束碼 0 且執行前後內容相同的紀錄可以沿用。同一內容最近一次的結果是失敗時，照常執行。
- 執行期間內容改變：照樣寫紀錄，但標為「執行中內容改變，不可沿用」並提醒。測試期間不要改程式檔；改了又在跑完前改回原樣偵測不到。
- 排隊期間內容改變：拿到名額後會重算，放掉手上的名額與鎖，改用新內容從頭再來。
- 不在 Git 工作區時只排隊、不沿用。

### 等待與名額

1. 同一指紋有人正在跑時先等它（每隔一段時間印出對方名稱與已等時間）。它通過就沿用，失敗才自己跑。
2. 再排主機名額，先來後到：只有排第一的可以開跑，排第一的放不下時後面較小的也要等。等待時每隔一段時間印出正在跑的是誰、前面還有幾個與卡住的原因。順序固定是先指紋、後名額。設定檔每次檢查都重讀，排隊中改設定，下一次檢查就套用。
3. 每套測試在自己的資源群組（systemd 使用者 scope，cgroup v2，名稱 `suite-gate-<編號>.scope`）中執行，測試另開新工作階段的背景程式也在群組裡。名額以「閘門還在，或群組內還有程序」判斷：
   - Ctrl-C 或終止訊號：先對群組內所有程序送 SIGTERM，5 秒內沒結束就以群組的 kill 結束全部，再退出，不寫紀錄。
   - 閘門被強制殺掉而測試還在跑：名額與指紋鎖繼續被佔用，直到群組內的程序全部結束，或被收回（見下一項）。
   - **收回殘留**：閘門已不在（或已標記 `gate_done`）而群組（沒有群組時是工作階段）仍有程序的持有者，閘門第一次看到時把時間記在持有者的 `leftover_since`（更新前留下、沒有這個時間的持有者也從這時起算）。超過寬限時間 `reclaim_grace_seconds`（預設 600 秒）後，下一次有閘門讀共用狀態（`run` 排隊與開跑、`status`）時停掉群組內所有程序（先 SIGTERM，5 秒內沒結束就以群組的 kill 結束；沒有群組時對工作階段剩下的程序送 SIGKILL），移除持有者、釋放名額與鎖，印出警告，並在共用狀態的 `reclaims` 留一筆紀錄（最多保留 10 筆）。閘門還在的持有者不管多久都不收回。沒有常駐程序，沒人用閘門時殘留會一直留著；有人排隊時最多多等寬限時間。
   - 測試正常結束後群組內仍有程序：印出警告列出這些程序（PID 與指令），紀錄的 `profile.leftover_processes` 記下數量；閘門不殺它們，名額與鎖照常釋放。
   - 群組在閘門讀完最終用量前不會被回收（閘門在群組內留一個等待程序，讀完才讓它結束）。
4. 主機沒有 cgroup v2 或 systemd 使用者服務（例如沒有 `XDG_RUNTIME_DIR`、連不上使用者 bus）時，印出警告並退回舊做法：測試在新工作階段中執行，名額以這個工作階段是否還有程序判斷，另開新工作階段的程序不計入，也不量用量（`profile.fallback` 為 `true`），預約量一律用預設值：排隊前閘門先試開一個空的使用者 scope（`systemd-run --user --scope ... true`，名稱 `suite-gate-probe-<編號>`），開不起來就從排隊起用預設值；試開成功、開跑時才退回的，開跑後改回預設值。

### 放行計算

**預約量**：每套測試以「同一指令」最近 `profile_history` 筆有效用量紀錄中最高的 CPU 核數（`profile.cpu_peak_cores`）與最高的記憶體（`profile.mem_peak_bytes`）為預約量。「同一指令」的鍵是：repository（同一 repo 各 worktree 共用的 Git 共同目錄）、執行目錄相對於 worktree 根的路徑、指令文字；指令文字中出現的 worktree 根絕對路徑先換成 `<worktree>`，所以不同 worktree 對到同一鍵，不同專案不共用。退回模式或缺值的紀錄不算有效。沒有有效紀錄（第一次跑、不在 Git 工作區）或以退回模式執行時用 `default_cores` 核與 `default_mem_gb` GB。排隊中每次檢查若紀錄檔有變（例如同一指令的另一次執行剛結束），就重新計算預約量。

**每次檢查**（在共用狀態的鎖內，只有排第一的等待者）依序：

1. 執行中已達上限 `max_slots` → 等待。熱更新把上限調低時只是不再放行，已在跑的照跑。
2. 執行中少於有效下限 `min(min_slots, max_slots)` → 直接放行，不看下面任何條件。
3. 讀不到 `/proc/stat` 或 `/proc/meminfo` → 等待（只放行到下限為止）。
4. 煞車開啟 → 等待。
5. 以下兩條都成立才放行，否則等待：
   - 主機剩餘 CPU 核數 − 所有執行中測試的未用 CPU 預約 ≥ 候選的 CPU 預約量。剩餘核數是總核數乘以最近 10–20 秒的閒置比例（`/proc/stat`，閒置含 iowait）。
   - `MemAvailable`（`/proc/meminfo`）− 所有執行中測試的未用記憶體預約 − `mem_reserve_gb` ≥ 候選的記憶體預約量。

未用預約是每套執行中測試的「預約量 − 目前用量」，最少 0：CPU 用閘門最近一次取樣，記憶體讀群組當下的 `memory.current`。目前用量不知道時（閘門已不在、還沒取樣、退回模式、舊版留下沒有資源群組的名額）保留整份預約量；舊版的名額沒有預約量，以預設值計。

**煞車**：讀主機的 `/proc/pressure/io` 與 `/proc/pressure/cpu` 的 `some avg10`。硬碟等待 > `brake_io_high` 或 CPU 等待 > `brake_cpu_high` 時開啟；開啟後要兩者都 < `brake_io_low` 與 `brake_cpu_low` 才關閉。煞車狀態存在共用狀態（`state.json` 的 `brake`），所有閘門看到的一樣；每次檢查與 `status` 都會更新。讀不到某個壓力檔時，該項不觸發也不阻擋煞車，印出警告，`status` 也會列出。

**卡住原因**：放不下時把原因寫成一句存進該等待者的紀錄（`reason`），等待訊息與 `status` 都會顯示。例如：

| 原因 | 訊息 |
| ---- | ---- |
| 前面還有人 | `2 suite(s) queued ahead` |
| 已達上限 | `host cap reached: 8/8 suites running` |
| 讀不到主機資料 | `host data unreadable: /proc/meminfo` |
| 煞車剛開啟或仍在高門檻之上 | `brake on: disk wait 45%, above 40%` |
| 煞車中、還沒降到低門檻 | `brake on until disk wait < 20% and CPU wait < 25% (now disk wait 30%, CPU wait 5%)` |
| CPU 不足 | `not enough CPU: needs 4 cores, 2.5 available` |
| 記憶體不足 | `not enough memory: needs 12 GiB, 9 GiB available` |

CPU 與記憶體都不足時兩句以 `; ` 連接。訊息中的 GB 都是 GiB（1024³ 位元組）；「available」是已扣掉未用預約（記憶體另扣保留量）後的值。

## 輕量路徑（light）

修改期間自己挑的瀏覽器測試檔與建置也會壓垮共用主機，所以專案登記為重指令（登記檔的 `heavy`）的指令改走輕量路徑：

```bash
uv run --no-project python <skill>/scripts/suite-gate.py light -- '<指令>'
```

- 只排隊，不算指紋、不沿用、不寫紀錄，所以不能當合併證據。輸出與結束碼原樣轉出，結束時在 stderr 印一行 `light run exited <碼>`。
- 名額與整套測試分開：有自己的上限 `light_max_slots`（預設 4）與自己的隊伍，幾秒的單檔測試不會排在十幾分鐘的整套後面。第 1 個輕量執行不看主機狀況直接放行（`light_min_slots`，預設 1），之後依序檢查：
  1. 輕量執行的預約加總不超過測試群組 `lat-tests.slice` 的 CPU 上限（讀 `~/.config/lat-cpu/slices.conf` 的 `TESTS_CPU_QUOTA`，讀不到時當 20 核）。
  2. 讀得到主機資料、煞車沒開、預約放得下（與整套測試的[放行計算](#放行計算)第 3–5 步相同，執行中的整套與輕量執行的未用預約都扣掉）。
- 預約量固定 `light_cores` 核、`light_mem_gb` GiB（預設 2、2），不看實測。整套測試放行時也扣掉輕量執行的未用預約，但輕量執行不佔整套的名額。
- 每個輕量執行和整套一樣在自己的資源群組裡跑，Ctrl-C、殘留收回都照整套的規則。
- **巢狀**：已在閘門群組（整套或輕量執行）裡的 `light` 直接執行，不再排隊，例如登記的重指令腳本裡又呼叫 `light`。
- 指令是整套測試時拒絕執行（結束碼 2），請改用 `run` 或 `affected`。

卡住原因除了[放行計算](#放行計算)的那些，另有 `1 light run(s) queued ahead`、`light-path cap reached: 4/4 running`、`light-path reservations would pass the test slice CPU limit: 18 reserved + 2 > 20 cores`。

## 失敗重跑

經閘門執行的整套（`run`、`run --registered`、對照表退回的整套）與受影響測試失敗時，閘門在能確定只是某幾個測試檔失敗的情況下，自動只重跑那些檔案一次：

- **辨認失敗**：閘門邊執行邊讀完整輸出（不只保留的結尾），認得 `bun test`（檔案標題行下的 `(fail)` 行與結尾的 pass／fail 總數）、Python `unittest`（`FAIL:`／`ERROR:` 行的測試 id，以 `discover` 的起始目錄或 `-t` 頂層目錄換成檔案；不是 `discover` 時以執行目錄為準；結尾 `Ran N tests` 與 `OK`／`FAILED (...)`）與 `pytest`（結尾短摘要的 `FAILED <檔案>::<測試>`、`ERROR <檔案>::<測試>` 與統計行）。
- **重跑指令**：每個失敗檔案換成 repo 相對路徑，照 `affected` 的規則取包含它、最長的 `affected.commands` 目錄的樣板，`{tests}` 填該目錄下的相對路徑，在該目錄、同一份內容上執行。失敗檔案分屬幾個目錄就各用自己的樣板依序跑。重跑沿用原本這次執行占的名額，不另外排隊。
- **不重跑、照原結果記失敗**的情況（任一成立）：
  - 專案沒有對照表，或任一失敗檔案找不到樣板目錄。
  - 指令（含它執行的 package.json 腳本，以及傳給腳本的參數，例如 `bun run test -- -f`）有遇錯即停的選項：`bun test --bail`（或 `bunfig.toml` 設了 `bail`）、`pytest -x`／`--exitfirst`／`--maxfail`／`--stepwise`（含 `PYTEST_ADDOPTS` 與設定檔的 `addopts`）、`unittest -f`／`--failfast`；讀不到它執行的腳本時也算有。
  - 指令不是閘門信得過的單一測試指令。信得過的只有：前面可加 `VAR=值`、`uv run <不換目錄的選項>` 的 `bun test ...`、`pytest ...`、`python -m unittest|pytest ...`；或 `bun run <腳本> [-- 參數]`，其 package.json 腳本本身也是這樣的指令，前面可以有幾個 `bun run <腳本> &&`（各自在獨立程序跑，失敗就不會跑到測試）。有其他 shell 運算子（`;`、`||`、`|`、`&`、子 shell）、變數或 `$(...)`、heredoc、換目錄（`cd`、`env -C`、`--cwd`、`--directory`、`--project` 等）、`env`／`command`／`exec`／`timeout` 之類包裝時都不重跑。閘門自己用 `affected.commands` 樣板組出的指令（`affected`、提交前檢查）是專案登記的、在樣板目錄執行，不受這條限制。
  - 列不出指令能跑到的每一次測試執行：閘門逐一展開 `bun run` 的腳本（含 `pre<腳本>`；有 `post<腳本>` 就不重跑），每一次測試執行都要有自己完整的總結行；只用到已知不會跑測試的指令（`vite`、`svelte-kit`、`svelte-check`、`tsc`、`printf`、`echo`、`grep`、`true`、`false`、`exit`、`test`、`mkdir`、`rm`、`cp`、`mv`、`touch`、`cat`，或同樣只用到這些的 `bun run` 腳本）的建置步驟不算。用到其他程式（含 `sh x.sh`、`uv run`、`$變數`、參數裡的 `$(...)`）的腳本可能跑測試，閘門列不出來就不重跑。
  - 少了該工具完整的總結行（中途停止或逾時被終止），或輸出顯示提早停止（bun 的 `Bailed out`、pytest 的 `!!!` 中斷行）。
  - 有載入或收集錯誤：unittest 的 `_FailedTest`、pytest 的 `ERROR collecting` 或沒有測試名稱的 `ERROR <檔案>`、bun 的 `Unhandled error between tests` 或總結的 `N error`。
  - 總結行的失敗數與指出的失敗數對不上，或有失敗歸不到 repo 裡的測試檔；總結沒有失敗（測試以外的步驟失敗）。
  - 失敗的測試檔超過 10 個，或第一次執行前後內容改變。
- **紀錄**：一次執行只寫一筆，在重跑結束後寫入。結束碼取重跑的結果（有幾組時取第一個失敗的）。另記 `rerun` 與 `flaky`（見[紀錄與設定位置](#紀錄與設定位置)）。重跑才通過的紀錄另標 `rerun_only: true`，輸出與 `status` 在結果後寫 `PASSED ONLY ON RERUN (failed first: <檔案>)`：這可能是真的退步，審查者要看過才能合併（LAT 工作總表的 `done`、`check` 與合併的預先授權檢查要審查者看過後以 `lat-ledger.py review-result ... --rerun-ack <指紋>` 記下才放行）。重跑通過的整套紀錄與一般通過一樣可沿用；重跑期間內容改變時標為內容改變、不可沿用。不重跑時 `rerun` 只有 `skipped`（不重跑的原因），閘門也印出 `failed tests not rerun: <原因>`。

## 時間上限

閘門執行的每個測試指令（整套、受影響測試、失敗重跑、輕量路徑）都有總時間上限，避免某個測試程序空轉時一直等（bun 的 `--timeout` 只管單一測試）。上限依序取：

1. 登記檔的 `time_limit_minutes`：一個分鐘數套用全部，或 `{"<執行目錄>": 分鐘, "*": 分鐘}` 依目錄設定（目錄相對 repo 根，根目錄為 `.`）。
2. 該套已記錄的基準時間（[定期整理](#定期整理觸發)的 baseline）× 4，至少 30 分鐘；受影響測試與重跑不是某一套的指令，取該目錄所有整套基準時間的總和；登記的整套還沒有自己的基準時間時不借用別套的。
3. 都沒有時 2 小時。

超過上限就停掉整個測試程序群組（同一個 scope，沒有 scope 時是同一個 session），結束碼記 124，紀錄另有 `timed_out`：`limit_s`、`limit_source`、`unfinished_files`（還沒跑完的測試檔）與 `unfinished_basis`（怎麼看出來的，或為什麼看不出來）。逾時算失敗，不自動重跑（`rerun.skipped` 為 `the run timed out`），不能沿用，也不會標成重跑才通過。只有 bun 印出每個測試結果時看得出還沒跑完的檔案：依序執行時是正在跑的那個檔；平行執行時只列指令點名、卻沒有任何結果的檔案。AI Agent 執行時 bun 只印失敗的測試，就看不出來。`status` 在結果後寫 `TIMED OUT after <上限>`。

另有沒有輸出的上限：測試指令的輸出連續 15 分鐘沒有增長（環境變數 `SUITE_GATE_SILENCE_SECONDS` 可改秒數，測試用），就照上面的方式停掉並記為逾時失敗，`timed_out` 另有 `reason`（如 `no output for 15m00s`），`status` 寫 `TIMED OUT after <已跑時間> (no output for 15m00s)`。持續有輸出的指令不受影響；AI Agent 執行時 bun 只印失敗的測試，所以單一測試檔若安靜跑超過 15 分鐘也會被停掉。

## 環境錯誤

測試在這台跑完、結束碼不為 0（不含逾時）且輸出有[環境訊號](#送到別台主機跑分流)（結束碼 127、`command not found`、`sh: 1: vitest: not found` 這類，清單見分流一節的「跑完才看出的缺口」）時，閘門認定測試沒跑出結果，是環境錯誤而不是測試失敗。常見原因是乾淨檢出裡沒裝依賴，或主機沒有測試要用的程式。結束碼不是 127、輸出又點名了失敗的測試（[失敗重跑](#失敗重跑)認得的 bun、unittest、pytest 失敗行）時，訊號字樣可能只是測試自己印的（例如斷言訊息），所以只認程式自己印的訊息：該行不是縮排開頭（traceback 引用的原始碼），符合處前面也沒有引號（斷言訊息或差異比對引用的字樣），例如 `/bin/sh: 1: convert: not found`、`error: No interpreter found for Python 3.13 ...`；其餘照一般測試失敗處理。這類行另有自己的 3 行額度，前面引用字樣的行不會把它擠掉。

第一次執行是一般測試失敗、失敗重跑才出現環境訊號時，這組仍是測試失敗（`FAIL`，總結不通過、不記為沒跑），另外寫明重跑被環境錯誤擋下：

- 紀錄的 `env_error` 多 `on_rerun: true` 與 `first_exit_code`；`status` 紀錄行寫 `FAIL exit <碼>: 環境錯誤 (environment error) on the failed-test rerun: missing program <程式> (not found); the first run failed its tests (exit <碼>)`。
- 執行輸出寫 `the rerun hit an 環境錯誤 (environment error) (...): it did not rerun the tests to a result, so the first run's test failures stand and the run does not pass`，總結結尾那行照舊 `FAILED`，並印 `<組別> FAILED its tests (exit <碼>): <同上文字>`。
- 失敗日誌是第一次執行的輸出，開頭一行寫明「First run: its tests failed ... The failed-test rerun then hit 環境錯誤 ...」與重跑的訊號行。
- 總結的該組 `not_run` 為 `null`，`rerun_blocked` 是同上文字；`status` 該組行寫 `FAIL exit <碼>: <同上文字>`，總結行另註 `<N> group(s) failed, rerun hit an 環境錯誤 (environment error) (missing program <程式>)`；提交前把關把它列在 `these failed on the staged content:`，行尾接 `-- <同上文字>`。

- 紀錄照寫，結束碼照記、不算通過、不能沿用；另多一欄 `env_error`：`signs`（擷取的訊號行，最多 3 行，只有結束碼符合時是 `exit 127`）與 `missing`（訊號行點名的程式，例如 `vitest`；看不出來時為空）。不做[失敗重跑](#失敗重跑)（`rerun.skipped` 寫 `環境錯誤 (environment error): the tests did not run to a result`），所以環境錯誤不會因重跑而變成通過。
- 執行輸出多一行 `環境錯誤 (environment error): missing program <程式> (not found): the tests did not run to a result; this is not a test failure, and the run does not pass (exit <碼>)...`，`recorded exit <碼> ...` 那行結尾加 `as 環境錯誤 (environment error)`。
- 失敗日誌第一行寫同樣的環境錯誤、結束碼與訊號行。
- `status` 的紀錄行以 `環境錯誤 (environment error): missing program <程式> (not found), exit <碼>, not a test failure` 代替 `FAIL exit <碼>`。
- 受影響測試、合併前後檢查與整套退回的總結裡，該組記為沒跑：`not_run` 是同一段環境錯誤文字（`status` 該組行寫 `not run (環境錯誤 ...)`），總結整體不通過，見[合併後受影響測試](#合併後受影響測試--purpose-post-merge)。
- 準備步驟失敗也是環境錯誤，訊息與 `not_run` 寫出失敗的準備指令（例如 `npm ci exited 1`；安裝程式本身找不到時是 `npm ci could not start: missing program npm (not found); ...`）、安裝輸出的環境訊號點名的程式（例如安裝腳本找不到 `node-gyp`）與失敗日誌路徑（安裝程式找不到時日誌只有開頭那行）。準備中途按 Ctrl-C 時照常停掉安裝與它留下的程序，不留輸出檔。
- [提交前把關](#提交前把關pre-commit)擋下提交時，真的失敗的測試列在 `these failed on the staged content:`，環境錯誤沒跑的組另列在 `these did not run on the staged content (環境錯誤 (environment error), not a test failure):`，每行後面接 `-- <原因>`。
- 別台跑出環境訊號時照分流一節改回這台跑；這台也出現環境訊號才是環境錯誤。

## 送到別台主機跑（分流）

這台主機設定檔列了其他主機（`hosts`）時，原本要因這台忙而等的測試會改送到別台跑，用法不變：`run`、`run --registered`、`affected`、`light`、背景整套都照常下指令。沒列主機、清單為空或每一項都寫錯時完全不分流。

**何時送出**：只在這台的煞車開著、已達上限或預約放不下而要排隊時才看別台；這台有空就在這台跑。排隊中每次檢查都重看一次，任何一台可用就送出。`affected` 選出的測試組與檢查清單不排隊：開始那一刻若整套測試在這台會要等，就試一次別台，沒有可用的就照舊立刻在這台跑，並印出各台沒用上的原因。

**別台可用的條件**（依清單順序取第一台）：ssh 以非互動模式在 `remote_connect_seconds` 內連得上；那台的硬碟與 CPU 等待用這台同一組煞車門檻判斷沒在煞車；這台送去還在跑的數量低於 `max_runs`；那台 ssh 登入的帳號不是管理員（uid 不是 0；是 0 時整台不用，原因寫「那台帳號是管理員」，所以準備與執行都不會以管理員身分安裝東西）；有 `git`、`rsync`、`setsid`、`tail`、`xargs`、`ps`、`awk` 與準備步驟要用的工具（例如有 `bun.lock` 的目錄要 `bun`，只有 `package-lock.json` 的目錄要 `npm`，屬於 uv 專案的目錄要 `uv`）；專案登記的需求（`remote_needs`、`remote_checks`）檢查都通過，或檢查不過的項目有安裝方法、在那台裝好後通過（見下方別台需要的工具）；那台對這個目錄沒有記著的缺口。複本裡每個 uv 專案的 Python 版本也要在這台查得出來（見下方 Python 版本）。沒用上的原因寫在等待訊息與 `status` 的 `not on <主機>:`。

**主機清單**寫在這台的閘門設定檔（不是專案登記檔），每項是 ssh 設定的 Host 別名，或寫成物件：

```json
{"hosts": [
  {"host": "s3-swy", "max_runs": 1,
   "env": {"CHROME": "/home/swy/opt/chrome/chrome", "PATH": "/home/swy/opt/node/bin:/home/swy/.local/bin:/home/swy/.bun/bin:/usr/bin:/bin"},
   "local_only": ["skills/x/tests/test_needs_new_kernel.py"]},
  "lab"
]}
```

- `max_runs`：這台閘門同時送去那台的數量上限，預設 1。
- `env`：在那台執行時設的環境變數，值照字面設定、不展開 `$PATH`。沒寫 `PATH` 時，閘門在那台登入時的 `PATH` 前面加上 `~/.local/bin`、`~/.bun/bin`（`uv`、`bun` 常裝在那裡）；寫了 `PATH` 就整個換成這個值，所以要自己列進這兩個目錄與系統目錄。
- `local_only`：那台跑不過的測試檔（repo 相對路徑的 glob）。一次執行會跑到其中任一檔就不送那台，其他台照常。整套測試涵蓋整個目錄，所以列一個檔就讓那套不去那台。
- 寫錯的項目印一次警告後略過。

**本機專用標記**寫在專案登記檔，給要用這台才有的服務（hcom、Herdr、正在跑的看板、Android 模擬器、本機 Docker）的測試，這些測試永遠在這台跑：

```json
{"local_only": {"paths": ["web/tests/live/**"], "commands": ["*bun run test:live*"]},
 "full_suites": [{"cwd": "web", "command": "bun run test:live", "local_only": true}]}
```

- `paths` 比對這次會跑的測試檔：`affected` 看選出的測試，其他看指令裡寫到的檔案；整套測試看它目錄下所有檔案（巢狀整套的目錄除外）。所以標了某目錄的一個檔，整個那套也留在這台。
- `commands` 比對指令文字，寫法同 `suites`。標了 `local_only` 的整套，連同從它選出的受影響測試與在它目錄跑的檢查都留在這台。
- 標記讀不懂時一律留在這台。失敗重跑在第一次執行的那台跑。
- 只因某台缺工具或系統限制而跑不過的檔案，寫在那台的 `local_only`，不要寫在這裡。

**別台需要的工具**：專案登記檔的 `remote_needs` 依目錄列出別台需要的東西，每項有檢查（`check`）與可選的安裝（`install`），都是 shell 指令；套用範圍和 `remote_checks` 一樣是該目錄或它的上層（`.` 是整個 repo）。舊的 `remote_checks` 照舊有效，每項視同只有檢查。

```json
{"remote_needs": {"mask-app": [
   {"check": "command -v cargo",
    "install": "curl -sSf https://sh.rustup.rs | sh -s -- -y --no-modify-path && mkdir -p \"$HOME/.local/bin\" && ln -sf \"$HOME/.cargo/bin/cargo\" \"$HOME/.local/bin/cargo\""}]},
 "remote_checks": {"board": ["[ -x \"$CHROME\" ]"]}}
```

- 檢查在送出前於那台的登入目錄、以主機清單的 `env` 執行。檢查不過、有安裝方法時，閘門傳完檔案後先在那台跑安裝（同樣在登入目錄、以設定的 ssh 帳號與主機清單的 `env`，輸出即時顯示、前面標 `[<主機> install]`），全部裝完再把這個目錄的每項檢查（含原本通過的，安裝可能弄壞它）與原本缺的閘門工具（例如 `bun`、`uv`）再看一次，都通過才準備與送出。準備步驟要用的工具（`bun`、`uv` 等）缺少時：這個目錄有沒有安裝方法的檢查不過，就照上面記成缺口；有檢查不過且全部都有安裝方法，就等安裝後再看；沒有任何檢查不過，就照舊直接不用那台、不記缺口。傳檔本身要用的 `git`、`rsync`、`setsid`、`tail`、`xargs`、`ps`、`awk` 缺少時一律不用那台，要先自己裝好。安裝的時間和準備步驟一起計入 `remote_prepare_seconds`。
- 安裝邊界：閘門不加 `sudo`、不提供密碼。安裝指令含 `sudo` 或 `su ` 時，每次閘門執行讀登記檔時就警告一次（不論是哪個目錄的項目、有沒有設定其他主機、這次有沒有送別台）並丟掉那項的安裝，檢查照樣保留（變成只有檢查）。那台帳號是管理員（uid 0）時整台不用，安裝不會跑。閘門不另外限制安裝指令能寫的位置：它能改到的就是那個一般帳號平常能改的地方，安裝指令要專案自己把關。裝到 `~/.local/bin` 的工具在閘門給那台的 `PATH` 上（主機清單的 `env` 換掉 `PATH` 時要自己列進去）。
- 檢查不過又沒有安裝方法、安裝失敗、裝完檢查仍不過、準備依賴（裝 Python、裝套件、`bun install`）失敗：那台這次不用、改試下一台，都不行就照舊在這台排隊；同時記成**缺口**（見下方）。

**缺口**：記在閘門共用狀態（`state.json` 的 `remote_gaps`），鍵是主機＋專案（repo 主工作區的路徑，同一 repo 的工作區共用）＋目錄（這次執行的目錄），內容是缺什麼（失敗的檢查；`remote_needs` 的檢查另附它最後寫到 stderr 的兩行，stdout 不留，所以這類檢查不要把機密寫到 stderr；舊的 `remote_checks` 檢查的輸出一律不留，或安裝、準備擷取的錯誤行）、首次與最近時間、當時需求設定的指紋（套用到該目錄的需求項目加上那台主機清單的 `env`）。有缺口時那台不送這個目錄，也不再連過去檢查；需求設定改了（例如補上安裝方法，或改了那台的 `env`）或距最近一次超過 `remote_gap_hours`（預設 24 小時）才再試，試成功就清掉缺口。原因寫在等待訊息與 `status` 的 `not on <主機>: a gap since ...`；`status` 另有 `Gaps on other hosts` 一節（`status --json` 的 `remote_gaps`）列出主機、目錄、缺什麼、起始時間與下一步提示，記下缺口時閘門也印出同樣的提示。只改鎖檔或專案設定不算需求設定變更，要等時間到才會再試。

傳檔失敗、內容對不上、準備或安裝超時、連線中斷、上次執行未確認結束都是暫時性問題，照舊處理（試下一台或回這台排隊），不記缺口，之後可再送。

**跑完才看出的缺口**：測試在別台結束碼不為 0（不含超過時間上限或沒有輸出上限）且有下列任一**環境訊號**時，別台那次不寫通過或失敗紀錄，也不做失敗檔案重跑；同一指令改在這台跑、不再送別台，以這台的結果為準。`run`、背景整套回這台排隊；`affected` 的測試組與檢查立刻在這台跑（和沒有可用別台時一樣）；`light` 回輕量路徑排隊。

- 環境訊號（比對時先去掉顏色控制碼，任一行符合即算）：
  - 結束碼 127。
  - 含 `command not found` 或 `指令找不到`（bash、zsh，含中文語系）。
  - shell 前綴行裡的 `not found`：`(?:^|[\s\[(])(?:\S*/)?(?:sh|bash|dash|zsh|ksh|mksh|ash|busybox)(?:\[\d+\])?:\s.*\bnot found\b`，例如 `sh: 1: cargo: not found`、`[WebServer] /bin/sh: 1: bun: not found`；以及 dash 跑腳本的 `^\S+:\s*\d+:\s*\S[^:]*:\s*not found\s*$`，例如 `./run.sh: 3: cargo: not found`。
  - uv 沒有適合的安裝檔：`doesn't have a source distribution or wheel for the current platform`、`only has wheels with the following Python…`／`…platform…`、`has no wheels with a matching Python…`／`…platform…`。
  - uv 找不到要求的 Python：`No interpreter found for <版本要求>`（新版寫 `for Python 3.13`，舊版寫 `for CPython 3.13`）、`No download found for request`，以及找到的 Python 不能用時的 `Failed to inspect Python interpreter`。
- 比對在輸出傳回時逐行做，涵蓋別台那次的完整輸出（單行超過 1 MiB 時分段比對）；擷取最多 3 行符合的行（長行只取符合處前後一段），只有結束碼符合時寫 `exit 127`。
- 別台那次的輸出照常即時顯示，並存成失敗日誌（和失敗紀錄的 `failure_output` 同一個目錄，訊息印出路徑）；日誌第一行列出主機、結束碼與擷取的訊號行，所以輸出太長被精簡時也查得到。
- 這台通過：記這台的一般紀錄（`host` 為 `null`，指紋算法不變，照常可沿用、當合併證據），並把那台記成這個目錄的缺口，缺什麼寫「the run there exited <碼> with signs that host lacks something: <擷取的行>」，缺口另有 `output` 欄位指向別台那次的失敗日誌，`status` 文字也印出 `its output: <路徑>`。
- 這台也失敗：照常記失敗紀錄（照常做失敗檔案重跑），不記缺口。這台通過、但等待或執行期間檔案已改過（內容和送到別台的不同）時，通過照記，也不記缺口。
- 這台重跑的紀錄多一欄 `replaces_remote_run`（主機、結束碼、擷取的行、失敗日誌），其他欄位不變。`light` 不寫紀錄，結束那行寫 `light run exited <碼> on this host (after the run on <主機> showed it lacks something)`。
- 沒有環境訊號的失敗照舊記成那台的失敗紀錄，不在這台重跑。

**已知代價**：環境訊號只決定要不要在這台重跑，結果以這台為準。所以只在別台才會壞的真正失敗，若輸出剛好符合環境訊號（例如測試本身印出 `command not found`，或跑了一些測試後才以 127 結束）、這台又通過，會以這台的通過為準（可當合併證據），那台這個目錄記成缺口、暫時不送；別台那次的輸出留在失敗日誌與 `status` 的缺口裡可以查。每次這樣重跑都會多花在這台跑一次的時間。

看到缺口提示時照 LAT 的做法處理：能自己補的先補，例如在登記檔的 `remote_needs` 補上檢查與安裝方法，或以一般帳號登入那台安裝；需要管理員權限（例如系統套件）時交給參謀，由參謀判斷是否問使用者。

**Python 版本**：複本裡每個有進版控 `uv.lock` 的目錄是一個 uv 專案，在別台都用這台解析出的 Python「主版本.次版本」，不論指令是直接在該目錄跑、從子目錄 `cd` 回上層，還是在腳本裡呼叫 uv。

- 解析在這台、每個專案各自做，依序取：(1) 該專案進版控的 `.python-version`；寫得較粗（例如 `3`）或是範圍時，改用這台 `uv python find` 在該目錄選到的版本；(2) 該專案 `.venv` 實際的 Python（直譯器已不在就不算）；(3) 這台 `uv python find` 在該目錄選到的版本。
- 任何一個專案三者都解析不出時，這個工作區這次不送任何別台，原因寫「查不出 Python 版本：<專案目錄>」（repo 相對路徑）。補一個進版控的 `.python-version` 寫到次版本（例如 `3.13`）就能送。
- 生效方式：別台的快取裡放一個 `uv` 包裝程式（`bin/uv`）與版本清單（`python-versions`），排在測試的 `PATH` 最前面；每次呼叫 uv 時依它所在的目錄（或 uv 自己的 `--directory`、`--project`；`uv run` 執行的程式後面的參數不算）找到最近的 uv 專案，設好 `UV_PYTHON` 再交給真的 uv。兩者放在快取裡、不在複本內，所以送出前後的內容核對不受影響，這台的工作區也不會被改。指令自己寫了 `--python` 時以指令為準。直接用絕對路徑呼叫 uv 的腳本不經過包裝程式。
- 準備：送去的目錄所屬的 uv 專案（該目錄或最近的上層有 `uv.lock`）在準備步驟裡先確保那個 Python 存在（那台找不到就以一般帳號 `uv python install`），再 `uv sync --frozen --python <版本>` 照鎖檔裝套件，選項涵蓋登記檔裡落在該專案的整套、受影響測試與檢查指令（依指令目錄加上它 uv 自己的 `--directory`、`--project` 判斷；落在巢狀的另一個 uv 專案就不算）用到的 `--extra`、`--group`、`--all-extras`、`--all-groups`（有 `--all-extras` 就不再列個別 `--extra`，群組同理）。這次指令自己的 extras 由它的 `uv run` 執行時自己裝；它帶 `--no-sync` 的 uv 呼叫不會自己裝，所以那些 extras 也在準備時裝（同樣依 `--directory`、`--project` 判斷落在哪個專案；閘門不追指令裡的 `cd`，先 `cd` 到另一個 uv 專案再這樣呼叫時，extras 會被算到送去目錄的專案）。uv 回報這些 extras 被專案宣告為互斥（declared conflicts）時，改成只裝鎖檔的基本套件加上這次 `--no-sync` 呼叫要的 extras，準備紀錄也只記這組，之後要同一組的執行才重用（測試自己再跑 `uv sync` 改掉環境時，紀錄不會知道）；指令裡有 `uv run --no-sync` 落在另一個 uv 專案（閘門只準備送去目錄所屬的專案）時，這次不送別台；其他失敗（例如某個 extra 沒有適合那台的安裝檔）就是準備失敗。輸出前面標 `[<主機> prepare]`，時間計入 `remote_prepare_seconds`。準備紀錄（版本、鎖檔、選項）留在快取，下次三者都相同就直接重用，版本或鎖檔改了才重新準備。其他 uv 專案的 Python 與套件在執行時由 uv 自己下載。
- 準備失敗（裝 Python 或套件失敗、超時）不算測試結果，那台這次不用、改試下一台，都不行就留在這台排隊。裝 Python 或套件失敗會記成缺口，超時不記（見上方缺口）。

**送出前後**：只傳 Git 追蹤的檔案與沒被忽略的新檔（`.env` 等被忽略的檔案不傳），增量同步到那台的 `~/.cache/suite-gate/remote/<repo>/<工作區>/`。指紋若含 `fingerprint_include` 列的被忽略檔案，這次不分流。同步後與準備後都在那台重算內容，對不上就不在那台跑。有鎖檔的目錄在那台照[準備步驟](#照登記寫法跑run---registered)先裝依賴（`bun install --frozen-lockfile` 或 `npm ci`，輸出前面標 `[<主機> prepare]`），套件留在快取重用。所以每次分流開頭會多幾秒到幾十秒傳檔與核對；第一次在某台跑某目錄時要先裝套件，會更久。傳檔與準備超過 `remote_prepare_seconds` 或失敗時不算測試結果，那台這次當作不可用。

那台的複本是一個 Git 工作區（有 `.git` 與這些檔案的索引，`git ls-files`、`git rev-parse` 照常可用），但沒有任何提交：要讀舊提交（`git show <提交>:<檔案>`、`git log`）的測試在別台會失敗，把要比對的舊檔存成進版控的 fixture。測試裡的 `git commit` 要自己設作者（例如 `GIT_AUTHOR_NAME`、`GIT_AUTHOR_EMAIL`、`GIT_COMMITTER_NAME`、`GIT_COMMITTER_EMAIL`）：別台可能沒有全域身分，沒有網域名稱的主機也猜不出信箱。

**執行與紀錄**：在那台同一個相對目錄跑同一個指令，在自己的程序群組裡（那台能開 systemd 使用者 scope 就加記憶體上限 `remote_mem_gb`，否則由看守程序量記憶體）。輸出即時傳回。失敗且有環境訊號時改在這台重跑（見上方跑完才看出的缺口）。紀錄寫在這台，多一欄 `host`（在這台跑的是 `null`），指紋算法不變，所以通過紀錄照常沿用，也照常算合併證據；`light` 仍不寫紀錄，結束時印的 `light run exited` 那行帶上主機名。`status` 的 `On other hosts` 列出正在別台跑的測試、主機與時間。

**斷線與失聯**：

- 連線斷掉時那台的測試繼續跑。這台每 `remote_retry_seconds`（30 秒）重連一次，距上次收到回應 `remote_lost_seconds`（600 秒）內接回就接著顯示輸出、取回結果，不重跑。
- 超過時限沒接回：記為基礎環境中斷，不寫通過或失敗紀錄，回到這台排隊（之後別台可用時也可能再送出）。
- 總時間上限與沒有輸出的上限由那台依實際執行時間判斷，斷線期間不算沒有輸出；接回後以那台的結果為準。
- 這台的閘門被強制結束或當機時，那台的看守程序超過 `remote_lost_seconds` 沒收到存活訊號就停掉整個程序群組，所以最晚約 11 分鐘內停掉。Ctrl-C 或終止訊號時閘門會主動停掉那台的程序群組。
- 這台還沒確認那台的舊工作已結束前，它佔著那台的名額與那份快取，同一工作區不會再送到同一份快取；下次連上確認結束後才放開。

**清理別台快取**：

```bash
uv run --no-project python <skill>/scripts/suite-gate.py clean-remote [--days N]
```

對清單上每台，只刪這台建立、超過 N 天（預設設定檔 `remote_cache_days`，14 天）沒用過、也沒有工作在跑的快取目錄，印出刪了哪些；連不上或刪除失敗時以 1 結束。快取目錄以外的東西都不動，包括 uv 在那台裝的 Python 與安裝指令裝的工具。

## 查狀態與紀錄

```bash
uv run --no-project python <skill>/scripts/suite-gate.py status
uv run --no-project python <skill>/scripts/suite-gate.py status --fingerprint <開頭幾碼> --limit 20 --json
```

列出主機狀況、正在跑、排隊中、最近的紀錄與最近一次收回的殘留。核對別人宣稱的整套測試結果時，用回報中的指紋查紀錄，不要自己重跑。

- 主機狀況：閒置 CPU 核數與扣掉未用預約後剩下的核數、`MemAvailable` 與扣掉未用預約和保留量後剩下的記憶體、煞車開關與目前的硬碟與 CPU 等待、上下限；讀不到的主機檔案另列一行。
- 每套執行中測試：預約量（`measured` 實測或 `default` 預設）、目前用量；閘門已不在的另註明還有多久會被收回。
- 最近一次收回（`Latest reclaim`）：時間、停掉幾個程序、原持有者的執行者、目錄與指令，以及每個程序的 PID 與指令。
- 每個排隊者：卡住的原因與預約量。
- 輕量路徑（`Light path`）：名額用量、預約加總與測試群組的 CPU 上限，以及每個執行中（`running`）與排隊中（`waiting`，附卡住原因）的輕量執行。
- 最近紀錄中重跑才通過的，結果後加 `PASSED ONLY ON RERUN (failed first: <第一次失敗的檔案>)`；總結紀錄寫出幾組是這樣，各組那行另附該組紀錄的指紋。
- 最近紀錄中失敗後經過失敗重跑的：重跑的結果、耗時、第一次的結束碼與每組的指令；沒重跑的寫出原因。之後列出這些紀錄中的時好時壞測試（`flaky`）：時間、檔案與測試名稱。
- 沒設 tracker 時未處理的背景整套失敗（見[背景整套](#背景整套background)）：時間、結束碼、專案與目錄、指令、提交與指紋。
- `--json`：`min_slots`（有效下限）、`max_slots`、`config`（實際套用的設定）、`host`（`cores`、`cpu_idle`、`cpu_free_cores`、`mem_available_bytes`、`unused_reservation`、`mem_reserve_bytes`、`cpu_left_cores`、`mem_left_bytes`、`pressure`、`brake`、`unreadable`）、`running`（每筆另有 `usage` 與 `reservation`）、`waiting`（每筆另有 `reason` 與 `reservation`；輕量路徑的排隊者 `kind` 是 `light`）、`light`（`running`：執行中的輕量執行，每筆另有 `usage` 與 `reservation`；`cpu_budget_cores`：測試群組的 CPU 上限）、`locks`、`records`、`cleanup`（見[定期整理觸發](#定期整理觸發)）、`background_failures`（未處理的背景整套失敗）、`reclaims`（收回紀錄，舊到新；每筆有 `time`、`agent`、`command`、`cwd`、`fingerprint`、`cgroup`、`sid`、是否佔名額 `slot`、佔的指紋鎖 `lock`、`leftover_since`、`grace_seconds`、`process_count` 與 `processes`（`pid`、`command`））。

## 專案登記檔

repo 根目錄放 `.suite-gate.json`（進版控）：

```json
{
  "suites": ["uv run --no-project python -m unittest discover -s tests"],
  "fingerprint_include": [".env.test"]
}
```

- `suites`：整套測試指令的樣式，可用 `*`、`?` 萬用字元；比對時空白會先整理成一格。有登記時只以登記為準，不再用預設判斷。
- `heavy`：要走[輕量路徑](#輕量路徑light)的重指令樣式，寫法與比對方式同 `suites`，例如 `"*bun test *tests/browser/*"`、`"*bun run build"`、`"*bun run check"`、`"*vite build"`。沒有這項時 hook 不擋任何重指令。
- `fingerprint_include`：額外納入指紋的被忽略檔案（glob，相對 repo 根），例如測試用的環境變數檔。宣告了 `depends_on` 的整套也一律包含它們。
- `cleanup`：整理票開在哪個 GitHub repo、用哪個標籤，見[定期整理觸發](#定期整理觸發)。

沒有登記檔時用預設判斷：pytest、`python -m unittest`、bun test、vitest、jest、npm／pnpm／yarn test、playwright test、go test、cargo test 等，沒有指定檔案、路徑或篩選參數（如 `-k`、`-t`、`-g`、`-run`）就算整套。寧可多算，被誤判時加原因重跑即可。這個判斷是 `is_full_suite()`，執行前的 hook 也用它。

判斷時換行與 `;`、`&&`、`|` 一樣當作分隔，轉向（`2>&1`、`> out.txt`）連同目標一起略過，引號外、位於字首的 `#` 到行尾當作註解；登記的樣式也照同樣方式整理後再比對。

## 受影響測試與對照表

在專案登記檔加上對照表後，用一條指令跑出這次改動影響到的測試：

```bash
uv run --no-project python <skill>/scripts/suite-gate.py affected
uv run --no-project python <skill>/scripts/suite-gate.py affected --base <commit>
```

- **這次改動**：工作區相對基準點的所有差異，包含已提交、已暫存、未暫存與沒被忽略的新檔，刪除的檔案也算。基準點預設是 HEAD 與 `integration_branch` 的共同祖先；`--base` 直接指定基準 commit。
- **怎麼挑**：每個改動檔依序判斷——
  1. 是現存的 `.suite-gate.d/*.json` 對照表片段：選它每條規則 `tests` 對到的現有檔案，即使片段也列在 `shared`；對不到任何檔案時改跑整套。刪除的片段照下面各項判斷。
  2. 是 repo 根的 `.suite-gate.json`，且現在或基準點的版本把它列在 `shared`：跟基準點的版本比，只新增或修改 `affected.map` 規則時，選那些規則（修改後的版本）`tests` 對到的現有檔案，對不到任何檔案時改跑整套；修改是指在原位置改寫規則，某條舊規則的位置沒有新規則接替就算刪除（即使別處另有新增）。刪除規則、改到 `map` 以外的欄位、或基準點沒有這個檔時，改跑整套。只改排版不選任何測試。
  3. 符合 `shared`：改跑整套。
  4. 本身符合任一規則的 `tests`（是測試檔）：選它自己；已刪除的測試檔不執行。
  5. 符合規則的 `paths`：選該規則 `tests` 對到的現有檔案。`tests` 是空清單代表不需要測試（例如文件）；不是空的卻一個檔案都對不到，改跑整套。
  6. 以上都不符合：沒列在表上，改跑整套。
- 選出的測試依所在目錄分組（取 `affected.commands` 中最長的符合目錄），把相對該目錄的路徑代入 `{tests}`，在該目錄以 `/bin/sh` 執行。沒有目錄涵蓋的測試，改跑整套。
- 輸出（stderr）列出基準點、改動檔、選出的測試與原因、每組執行的指令；測試輸出與結束碼原樣轉出，多組時回傳第一個非 0 的結束碼。
- 受影響測試不佔整套名額、不排隊；每組寫一筆紀錄（`kind: "affected"`），含基準 commit、改動檔、該組選出的測試與原因，以及每個測試的內容指紋（`test_fingerprints`；檢查清單是 `check_fingerprint`）。沒有選出任何測試時不執行、不寫紀錄（帶 `--purpose` 時仍寫總結紀錄）。
- **同內容沿用**：某組選出的測試裡，有一筆較早的受影響測試紀錄第一次就通過（不是靠失敗重跑才過）、內容沒在執行中改變，而且它跑過的每個測試現在的內容指紋都相同，就沿用那筆、不再跑那些測試，只跑剩下的；輸出寫明沿用了哪筆（時間、執行者、指紋、執行編號與用途）。檢查清單同樣以 `check_fingerprint` 比對。
  - 測試的內容指紋涵蓋：該目錄的指令樣板、`tests` 含這個測試的對照表規則，以及這個測試可能依賴的檔案——測試檔本身、`shared` 的檔案、對照表沒列的檔案，與那些規則 `paths` 對到的檔案。對照表只綁給其他測試的檔案不算，所以同一批裡別張票改它們不影響沿用；`.suite-gate.json` 與 `.suite-gate.d/` 本身只在選這個測試的規則 `paths` 列了它們時才算（否則它們決定的樣板與規則已在指紋裡）。
  - 執行的組在開跑前一刻才取指紋，所以前面的組或檢查改過的內容就是這筆紀錄描述的內容；執行中內容改變的紀錄不會被沿用。已沿用的組，若之後執行的組或檢查改到它的內容，該組標為內容改變，整次執行失敗（結束碼 1）。
  - 檢查清單的內容指紋涵蓋它的指令、目錄與全部內容（`paths` 只決定何時要跑，不代表它只讀這些檔），所以只在整份內容相同時沿用。
  - 任一選出的檔案或被測的程式不同，指紋就不同，一律重跑。
- **改跑整套**（對照表退回整套）：列出觸發的檔案與原因，再對要跑的整套照 `run` 的規則經閘門執行——同樣排隊、佔名額、同內容沿用。觸發的檔案都落在某幾套的 `cwd` 目錄內（例如 `board/`）時只跑那幾套；有任一觸發檔不在任何套件目錄內（例如根目錄的 `.gitignore`；`cwd` 是 `.` 的套件不算）時跑 `full_suites` 的每一套。選出的測試不在要跑的整套目錄內時，照上面的方式另外執行；結束碼取第一個非 0 的。紀錄的用途是 `map-fallback`，並記下觸發的檔案（`trigger_files`）；沿用上次結果時寫在沿用紀錄裡。被觸發時把缺的檔案補進對照表；審查者核對對照表的變更。
- **選太多就跑整套**（設了 `affected.full_suite_share` 才有）：某套整套目錄內選出的測試檔，超過該目錄測試檔數乘上這個比例時，不跑那些測試，改經閘門跑（或沿用）那一套整套，輸出寫明選了幾個、目錄共有幾個與比例。目錄的測試檔數是該目錄現存的測試檔：檔名像測試（`test_*.py`、`*_test.py`、`*_test.go`、`*.test.ts`／`*.spec.js` 這類）或符合對照表 `tests` 樣式的檔案，再加上選出的。每個檔案只算進包含它的最內層整套目錄（`cwd` 是 `.` 的整套只算不在其他整套目錄內的檔案），巢狀的整套不會重複計算。紀錄的用途是 `large-selection`，另記 `selected_tests`、`suite_tests`（目錄測試檔數）與 `share`。已因退回整套而跑的目錄不再判斷；沒設時照舊只跑選出的測試。

### 合併前受影響測試（`--purpose pre-merge`）

分支要合併進整合分支前，對最終版本跑一次：

```bash
uv run --no-project python <skill>/scripts/suite-gate.py affected --purpose pre-merge
```

- 在目前工作區挑選並執行，挑法、沿用與一般 `affected` 相同；`--base` 可省略（預設同上）。有沒提交的改動時照樣測並提醒先提交，因為合併進去的內容不會包含它們。
- 和合併後一樣產生執行編號並寫一筆總結紀錄（`purpose: "pre-merge"`，欄位同下表），各組受影響測試的紀錄 `purpose` 也是 `pre-merge`。合併後的執行靠內容指紋找到這些紀錄並沿用內容沒變的組。
- 修改期間（含審查後的修正）只跑自己挑的測試檔；這條指令在最終版本跑一次就好，同內容再跑會直接沿用。

### 合併後受影響測試（`--purpose post-merge`）

整批工作合併到整合分支後，在合併後的工作區用這批工作的起點跑一次：

```bash
uv run --no-project python <skill>/scripts/suite-gate.py affected --base <這批工作的起點> --purpose post-merge
```

- 測的是目前 `HEAD` 那個提交：照 [`run --registered`](#照登記寫法跑run---registered) 的方式在暫時乾淨檢出裡挑選並執行（複製 `fingerprint_include` 的被忽略檔、有鎖檔的目錄照準備步驟先裝依賴（`bun install --frozen-lockfile` 或 `npm ci`）、跑完或中途失敗都移除檢出），所以執行中工作區再合併或改檔都不影響結果；沒提交的改動不會被測到。各組紀錄的執行目錄是那個已移除的檢出，總結的 `repo` 仍記原工作區。
- 挑選與執行和一般 `affected` 完全相同（含檢查清單、退回整套、失敗重跑）；`--base` 必填，少了就以結束碼 2 停止、不寫紀錄。這次改動新增的測試檔沒被選到、對照表讀不懂等執行前就停止的情況，也不寫總結。
- 開跑時產生一個執行編號（`run_id`，32 個十六進位字元），這次的每一筆紀錄都帶著它：各目錄的受影響測試、檢查清單、退回的整套，以及退回整套沿用時的沿用紀錄。
- 全部結束後另寫一筆總結紀錄（`kind: "affected-summary"`），`status` 會列出它（一行結果，下面每組一行）。
- **整體通過**（`passed: true`）只在以下全部成立時：每一組結束碼都是 0（失敗重跑後通過也算 0）、沒有被中斷、整次執行前後檢出的內容沒變（檢出的 `HEAD` 與 tree 都沒變，且沒有任何一組紀錄標為內容改變）。任一組失敗、被中斷（Ctrl-C 或 `kill`，總結照寫，閘門以 128＋訊號編號結束）或內容改變都算失敗。
- 沒有選出任何測試（例如只改文件）時，仍寫總結，整體算通過，`nothing_selected` 為 `true`。
- 退回整套的那幾套，同內容已有通過紀錄時照常沿用，總結的該組記下被沿用的紀錄（`reused`）。
- 受影響測試與檢查清單照上面的同內容沿用：合併前紀錄（或更早的受影響紀錄）內容指紋相同的組直接沿用，只跑其餘的；總結裡被沿用的每筆紀錄各列一組，`reused` 指向它。全部沿用時仍寫總結，整體算通過。
- 結束碼：有一組失敗時取第一個失敗組的結束碼；各組都是 0（或沒有選出測試）但內容改變時為 1。
- 有組是[環境錯誤](#環境錯誤)時整體仍不通過；沒通過的組全是環境錯誤（且沒被中斷、內容沒變）時，結尾那行寫 `not passed: 環境錯誤 (environment error), not a test failure`，`status` 的總結行以 `環境錯誤 (environment error)` 代替 `FAIL`，否則照舊 `FAIL`；有環境錯誤組時總結行另註 `<N> group(s) not run: 環境錯誤 (environment error) (missing program <程式>)`（各組點名的程式，不重複；都看不出程式時不加括號），結尾那行同樣加上 `(missing program <程式>)`，每組各印一行原因。

總結紀錄的欄位（給讀紀錄的程式，例如預先授權的部署檢查）：

| 欄位 | 內容 |
| ---- | ---- |
| `kind` | 固定 `"affected-summary"` |
| `purpose` | `"post-merge"` 或 `"pre-merge"` |
| `run_id` | 執行編號，與這次各組紀錄的 `run_id` 相同 |
| `repo` | 執行指令時的 repo 根目錄（原工作區的絕對路徑，不是暫時檢出） |
| `base` | 起點的完整提交（`--base` 解析後的 40 碼） |
| `commit` | 開跑時 `HEAD` 的完整提交（目標提交） |
| `tree` | 暫時檢出開跑時的 tree，通常等於 `git rev-parse <commit>^{tree}`；要確認測的就是某個提交，比對這兩者 |
| `changed_files` | 起點到 `commit` 的改動檔（repo 相對路徑，排序） |
| `groups` | 每一組，依執行順序：`kind`（`check`、`affected` 或 `full-suite`）、`dir`（執行目錄，repo 相對，根目錄為 `.`）、`command`、`tests`（`affected` 組選出的測試，repo 相對；其餘為 `null`）、`exit_code`（失敗重跑後的結果）、`fingerprint`（該組的指紋）、`flaky`（是否靠失敗重跑才通過；沿用時看被沿用那筆）、`rerun_only`（重跑才通過時是該組紀錄（沿用時是被沿用那筆）的 `fingerprint` 與第一次失敗的檔案 `failed_first`，否則 `null`）、`content_changed`、`reused`（沿用時是被沿用那筆的 `time`、`agent`、`purpose`、`fingerprint`、`run_id`，否則 `null`）、`not_run`（沒跑出結果時的原因，否則 `null`；準備目錄失敗或[環境錯誤](#環境錯誤)時以 `環境錯誤 (environment error)` 開頭並寫出缺的程式或失敗的準備指令，`exit_code` 仍不是 0）、`interrupted`（這組執行中被中斷時為 `true`，`exit_code` 為 `null`）、`rerun_blocked`（第一次測試失敗、失敗重跑被[環境錯誤](#環境錯誤)擋下時的說明，否則 `null`；較早的總結沒有這欄）。被中斷後還沒開始的組不列出 |
| `rerun_only` | 重跑才通過的組：`kind`、`dir`、`fingerprint`（該組紀錄的指紋）、`failed_first`；都不是時為空清單 |
| `nothing_selected` | 沒有選出任何測試時為 `true` |
| `interrupted` | 被中斷時為 `true` |
| `content_changed` | 執行中內容改變時為 `true` |
| `passed` | 整體是否通過（見上） |
| `exit_code` | 整體通過為 0，否則為 1 |
| `reusable` | 固定 `false`：總結不是整套的通過紀錄，不會被沿用，也不被推送前檢查採用 |
| `agent`、`time`、`finished` | 執行者、開始與結束時間（UTC ISO 8601） |

總結沒有 `fingerprint` 欄位。找某次合併後驗證時，以 `kind`、`repo`（或 `commit`、`tree`）與 `time` 篩選，取最新一筆。

### 沒有對照表的專案

登記檔沒有 `affected.map`（或沒有登記檔）時，`affected` 不挑測試：

- 帶 `--purpose pre-merge` 或 `--purpose post-merge` 時，改跑 `full_suites` 的每一套各一次，每套照 `run` 的規則經閘門執行（排隊、佔名額、同內容沿用任何用途的通過紀錄），一套失敗其餘照跑。各套紀錄的 `purpose` 是那個用途，並帶這次的 `run_id`；最後照樣寫總結紀錄，每套一組（`kind: "full-suite"`），沿用時 `reused` 指向被沿用的那筆。
- 合併前（`pre-merge`）在目前工作區跑；合併後（`post-merge`，`--base` 必填）照上面的方式在暫時乾淨檢出裡跑；同內容已有通過紀錄的套直接沿用，不先裝依賴。內容沒變時，合併後的執行沿用合併前的通過，不再跑一次。
- 基準點同上：`--base`，或登記檔的 `integration_branch` 與 HEAD 的共同祖先；兩者都沒有就停止。沒有登記的整套時以結束碼 2 停止，什麼都不跑也不寫紀錄。
- 不帶 `--purpose` 時不執行，以結束碼 2 提示：修改期間跑自己挑的測試檔，合併前跑 `affected --purpose pre-merge`（登記檔沒有 `integration_branch` 時提示的指令帶 `--base <起點>`，hook 的回覆也是）。

### 對照表欄位

都寫在 repo 根的 `.suite-gate.json`，進版控。路徑一律相對 repo 根；樣式中 `*`、`?` 不跨目錄，`**` 跨任意層目錄。

| 欄位 | 內容 |
| ---- | ---- |
| `integration_branch` | 整合分支名稱，用來算基準點。 |
| `full_suites` | 每一套整套測試：`command`（一整串 shell 指令文字）與 `cwd`（執行目錄，預設 `.`），可加 `depends_on`。對照表退回整套時跑的就是這些；手動跑時在該目錄用 `run -- '<command>'`（一個引號字串），指紋才會相同；或用 `run --registered`。 |
| `full_suites[].depends_on` | 這套測試在執行目錄以外還會讀或執行的檔案（路徑 glob，相對 repo 根，寫法同 `map`：`*` 不跨目錄、`**` 跨目錄，整個資料夾寫 `dir/**`）。有這欄時指紋只看執行目錄、共用檔案與這些路徑（見[怎樣算「同一份內容」](#怎樣算同一份內容)）；空清單表示只看自己的目錄。沒有這欄就看整個 repo。漏列的檔案改了不會要求重跑，所以要照測試實際讀到與執行的檔案列。 |
| `affected.commands` | 執行目錄 → 受影響測試指令樣板，`{tests}` 會換成選出的測試路徑（相對該目錄、已加引號）。 |
| `affected.map` | 對應規則清單：`paths`（程式路徑樣式）→ `tests`（測試檔或測試路徑樣式，任一層都可以）。`tests` 只能對到可以直接執行的測試檔，不要對到共用的輔助檔。 |
| `affected.checks` | 檢查清單，每項有 `paths`（樣式）、`cwd`（執行目錄，預設 `.`）、`command`（例如型別檢查）。改動檔符合 `paths` 時，`affected` 與 git pre-commit 在該目錄執行 `command`，失敗就算失敗（pre-commit 因此拒絕提交並顯示指令輸出）；沒符合就不跑，與選出的測試無關。每次寫一筆 `kind: "affected"` 的紀錄。 |
| `affected.shared` | 改到就改跑整套的路徑樣式，例如依賴鎖定檔、測試共用設定、建置設定。 |
| `affected.full_suite_share` | 選填，大於 0、最多 1 的比例，例如 `0.5`。某套整套目錄內選出的測試檔超過這個比例時改跑那一套整套（見上面「選太多就跑整套」）；沒設就不換。 |

`affected.map` 的規則也可以分放在 repo 根的 `.suite-gate.d/*.json`，每個檔案是 `{"map": [...]}`，依檔名順序接在 `.suite-gate.json` 的規則後面。同一路徑可以出現在多條規則，選到的測試會合併，所以要替既有路徑多對一個測試時，新增一條規則就好，不必改既有那一行。平行進行的工作各自新增檔案（例如 `.suite-gate.d/skill-hints.json`），合併時就不會在同一行衝突。只新增或修改一個片段時，`affected` 只跑該片段對到的測試，不退回整套；`.suite-gate.json` 本身的改動照上面第 2 項判斷。任一檔案讀不懂時，`affected` 寫出檔名後停止。

`affected.map` 非空就算「有對照表」：`run` 要求用途、`affected` 可用。`affected` 與 `full_suites`（除了 `depends_on` 決定的範圍）不影響指紋的算法，但它們寫在 `.suite-gate.json`，這個檔一改，宣告了 `depends_on` 的整套也都要重跑；`suites`（給 hook 判斷用）照舊另外列。

LoopAgentTeams 風格的例子：

```json
{
  "suites": ["*bun run test:all", "*bun run test:server", "*bun run test:browser", "*python -m unittest discover -s *tests"],
  "integration_branch": "dev",
  "full_suites": [
    {"cwd": "board", "command": "bun run test:all"},
    {"cwd": ".", "command": "uv run --no-project python -m unittest discover -s skills/local/lat-legacy/tests"},
    {"cwd": ".", "command": "uv run --no-project python -m unittest discover -s skills/local/three-tier-testing-legacy/tests"}
  ],
  "affected": {
    "full_suite_share": 0.5,
    "commands": {
      "board": "if printf '%s\\n' {tests} | grep -qv '^tests/unit/'; then bun run build:test || exit; fi; bun test --parallel=6 $(printf './%s\\n' {tests})",
      "skills/local/lat-legacy": "uv run --no-project python -m unittest {tests}",
      "skills/local/three-tier-testing-legacy": "uv run --no-project python -m unittest {tests}"
    },
    "map": [
      {"paths": ["board/src/lib/server/**"], "tests": ["board/tests/server/**/*.test.ts"]},
      {"paths": ["board/src/routes/**"], "tests": ["board/tests/browser/*-page.test.ts"]},
      {"paths": ["skills/local/lat-legacy/scripts/lat-watch.py"], "tests": ["skills/local/lat-legacy/tests/test_lat_watch.py"]},
      {"paths": ["skills/local/lat-legacy/scripts/_lat_common.py"], "tests": ["skills/local/lat-legacy/tests/test_*.py"]},
      {"paths": ["skills/local/three-tier-testing-legacy/scripts/**"], "tests": ["skills/local/three-tier-testing-legacy/tests/test_*.py"]},
      {"paths": ["**/*.md", "docs/**", ".suite-gate.json"], "tests": []}
    ],
    "shared": ["board/package.json", "board/bun.lock", "board/bunfig.toml", "board/vite.config.ts", "skills/local/lat-legacy/tests/fixtures/**"]
  }
}
```

這裡的 board 只有 `tests/unit/` 不需要建置；`suites` 只列跑伺服器或瀏覽器測試的整套指令，單跑 `bun test`（只有單元測試）不算整套。樣板因此只在選到 `tests/unit/` 以外的測試時先建置，建置失敗就停下並回傳它的結束碼。board 的 `bunfig.toml` 把測試根目錄設在 `tests/unit`，`bun test` 會把不以 `./` 開頭的參數當成篩選字串、只在單元測試裡找，所以樣板替每個路徑加上 `./`（路徑不能含空白）。樣板的 `--parallel=6` 讓選出的檔案和 board 整套一樣分 6 路同時跑；選到 board 一半以上的測試檔時，`full_suite_share` 讓閘門直接跑（或沿用）board 整套。

改到 `skills/local/lat-legacy/scripts/lat-watch.py` 時，在 `skills/local/lat-legacy` 執行 `uv run --no-project python -m unittest tests/test_lat_watch.py`；改到 `board/bun.lock` 時，經閘門只跑（或沿用）board 那一套整套；改到根目錄沒列在表上的檔案時，三套都跑。

## 執行前的 hook

`suite-gate.py hook` 是 Claude 與 Codex 的 PreToolUse hook（matcher `Bash`），讓 Agent 不經閘門就跑整套測試時被擋下：

- 指令裡有整套測試（照上面的判斷，以 hook 輸入的 `cwd` 找專案登記檔）且不是透過 `suite-gate.py run` 執行時擋下（結束碼 2），在 stderr 回覆可直接執行的改寫指令：只把整套測試那一個指令原地換成閘門指令，其餘（`cd`、`export`、管線、轉向、之後的 `echo`）照原樣保留，例如 `cd board && bun test 2>&1 | tail -30` 改寫為 `cd board && uv run --no-project python <skill>/scripts/suite-gate.py run -- 'bun test' 2>&1 | tail -30`。這樣紀錄的結束碼是測試自己的，不會被 `| tail` 或之後的 `echo` 蓋掉。包在 `bash -c '...'` 裡的整套測試，只改寫 `-c` 後面那段內容，外層 shell 與它前面的變數設定、選項照舊；交給 shell 執行的 heredoc（`bash <<EOF`）只改寫 heredoc 內文。包進閘門的那段以 `/bin/sh` 執行，只看得到已 export 的變數。只有登記檔的樣式要整串指令才對得上時，整串包進去。
- 有對照表的專案（登記檔的 `affected.map` 非空）：同樣擋下，但回覆的可直接執行指令是把整套測試那一個指令原地換成 `suite-gate.py affected`，其餘照原樣保留，例如 `cd board && bun test 2>&1 | tail -30` 改為 `cd board && uv run --no-project python <skill>/scripts/suite-gate.py affected 2>&1 | tail -30`。回覆另附整套的寫法：同樣原地改寫成 `run --reason '<why the full suite is needed>' -- '<整套指令>'`，並說明發布前可改用 `--purpose release`，整批合併後改跑 `affected --base <起點> --purpose post-merge`。
- 兩種回覆的最後都附上測試時點：修改期間跑自己挑的測試檔（不會被擋），合併進整合分支前對最終版本跑一次 `affected --purpose pre-merge`（有對照表時跑受影響測試，沒有時跑登記的整套），會留下紀錄，合併後同內容沿用。沒有對照表又沒有登記整套的專案不附，因為那條指令在那裡不能用。
- 只看真正會執行的指令：指令開頭、管線與 `&&`／`;` 之後的指令、`sh -c`／`bash -c` 的字串、交給 shell stdin 執行的文字（`bash <<EOF`、`bash /dev/stdin <<EOF`、`cat <<EOF | bash`、`echo '...' | sh`、`printf '%s\n' '...' | sh`；多個 heredoc 時只看最後一個送到 stdin 的，之後另有 `<` 轉向時 heredoc 不算 stdin）。不會執行參數的指令（`echo`、`printf`、`gh`、`hcom send`、`grep`／`egrep`／`fgrep`、`rg`、`ag`、`cat`、`head`、`tail`、`wc`、`less`、`jq`、`tee`、`git commit`／`log`／`grep`／`show`），參數裡提到整套測試不擋；不在清單上的指令照舊判斷，因為它可能是真正執行測試的啟動器（如 `nohup`、`sudo`）。交給 shell 以外指令的 heredoc（`cat > f <<EOF`）是文字。以下兩種保守擋下（blocked conservatively），寧可偶爾多擋也不漏放：結束標記沒加引號的 heredoc，shell 寫檔前會先執行內文的 `$(...)` 與反引號（不論外面有沒有引號），所以照樣判斷裡面的指令，替換裡含引號或反斜線時看不出它在哪裡結束，直接當成整套測試擋下；交給 shell 的 `printf`／`echo` 文字只照 `%s`、`%%`、`\n` 還原，用到其他格式（`%b`、`%.0s`、`%d`）或其他跳脫字元（`\x20`、`\164`）時看不出 shell 收到什麼，直接當成整套測試擋下，整串送進閘門。登記檔樣式以開頭萬用字元（`*bun run test:all`）對上這些文字時不算；樣式本身以該指令開頭（如 `echo smoke`）時照算，明確登記的整套不會因此失去把關。
- 認得閘門呼叫：完整或相對路徑的 `suite-gate.py run`；或同一串指令裡先賦值為 `suite-gate.py` 路徑的變數（`G=/path/suite-gate.py; uv run --no-project python "$G" run …`、`G=…; $G run …`）。在子 shell、管線或背景（`(G=…)`、`G=… |`、`… | G=…`、`G=… &`）裡的賦值不算。變數來自外部或無法解析時看不出是閘門，其餘部分是整套測試就照樣擋下，回覆附註改用完整路徑。
- 重指令：不是整套測試、但對上登記檔 `heavy` 樣式的指令，同樣擋下並回覆原地改寫成 `suite-gate.py light -- '<指令>'` 的可直接執行指令，其餘照原樣保留。指令前面接的 `systemd-run`（連同它的選項）會拿掉，因為它另開的群組會把測試帶離閘門的群組。hook 本身在閘門群組裡執行時（巢狀）不擋。`suite-gate.py light` 和 `run` 一樣算閘門呼叫。
- 放行：透過 `suite-gate.py run` 的指令（含 `--rerun`、`--purpose`、`--reason`）、指定檔案或篩選範圍的測試、非測試指令。同一串指令裡另有沒包裝的整套測試時仍擋下。有對照表的專案中沒帶用途的 `run` 也會被 hook 放行，由 `run` 自己拒絕並回覆 `affected` 指令。
- Claude 送字串；Codex 送字串或 `["bash", "-lc", "<指令>"]`，兩種都讀。回覆方式兩邊相同。
- 讀不懂時比照派工把關與廣播攔截寧可多擋，但不讓 Agent 卡死：hook 輸入不是可讀的 JSON 就放行（無從判斷）；指令讀到一半出錯時，只要像測試執行器（pytest、jest、`npm test` 等）且不含 `suite-gate.py` 就擋下。被擋下時照回覆的改寫指令執行一定會放行；被誤擋時同樣改用閘門，或改成指定檔案的寫法。
- 使用者在終端機自己打的指令不經 hook。

## 安裝與移除 hook

技能檔案安裝不會註冊 hook。比照 LAT hook-setup 與派工把關：先預覽、備份、保留其他 entries，重跑不重複。

```bash
uv run --no-project python <skill>/scripts/suite-gate.py install --client claude --preview
uv run --no-project python <skill>/scripts/suite-gate.py install --client claude
uv run --no-project python <skill>/scripts/suite-gate.py install --client codex --preview
uv run --no-project python <skill>/scripts/suite-gate.py install --client codex
```

- 寫入位置：Claude 預設 `$CLAUDE_CONFIG_DIR/settings.json`（沒設時 `~/.claude/settings.json`），可用 `--claude-settings <檔案>` 指定；Codex 預設 `$CODEX_HOME/hooks.json`（沒設時 `~/.codex/hooks.json`），可用 `--codex-home <目錄>` 指定。
- 在 `PreToolUse` 新增 matcher `Bash` 的獨立 group，command 為 `uv run --no-project python <skill>/scripts/suite-gate.py hook`；Codex 的 group 另帶 `"name": "suite-gate"`。派工把關、廣播攔截等其他 entries 與未知欄位保留。
- 已裝過時不重複；技能搬了位置，重跑 `install` 會就地更新同一筆的路徑。同一檔案裡出現兩筆以上就停下，請手動檢查。
- `--preview` 只印差異、不寫入。寫入前備份為同目錄的 `<檔名>.suite-gate-backup-*`，寫入前確認檔案沒被同時改動，再原子替換。
- `uninstall --client claude|codex`（同樣可加 `--preview` 與路徑參數）只移除這筆 hook，清空後的 group 與 `PreToolUse` 一併移除；與其他 handler 共用的 group 保留其他 handler。
- Claude Code 重啟後在 `/hooks` 確認；Codex 重啟後須在 `/hooks` 檢查並信任這個 command，搬動技能或更新 command 後要重新信任。已在執行的 Agent 重啟後才生效。

驗證：在 Agent 內執行一個整套測試指令（例如 `pytest`），應被擋下並收到改寫指令；照改寫指令執行會跑測試，第二次同內容會直接拿到上次結果。

## 推送前把關（pre-push）

有登記檔的 repo 可以裝 Git pre-push 檢查：推送到 `main` 或推送任何標籤時，要求被推送的 commit 在閘門已有 `full_suites` 每一套的可沿用通過紀錄，缺任何一套就擋下推送。只查紀錄、不跑測試；內容相同時沿用任何用途的通過紀錄（例如對照表退回整套、寫明原因或沒有對照表的專案整批合併後的整套），發布前推送直接可用。合併後受影響測試的總結紀錄不是整套的通過紀錄，這裡不採用。

- 指紋與閘門相同：被推送 commit 的 tree（宣告了 `depends_on` 的套件只取它的範圍），加上**推送當下工作區**中 `fingerprint_include` 列的檔案，連同該套的指令文字與執行目錄。所以測試後改了 `.env.test` 等檔案會被擋下，照補跑指令重跑後就能推送。登記檔（`full_suites`、`fingerprint_include`）也讀工作區的。
- 被擋下時列出缺紀錄的參照、commit 與每一套，以及可直接執行的補跑指令：`cd <執行目錄> && uv run --no-project python <skill>/scripts/suite-gate.py run --purpose release -- '<整套指令>'`。指令要在那個 commit 的乾淨內容下執行；工作區內容和它不同時會另外提醒（例如先 `git switch --detach <commit>`）。
- 推送其他分支、刪除遠端參照都不檢查。緊急時 `git push --no-verify` 可略過，屬使用者自行選擇。
- 登記檔讀不到或 `full_suites` 有誤時一律擋下並說明。

### 安裝與移除

```bash
uv run --no-project python <skill>/scripts/suite-gate.py install-pre-push --repo <repo> --preview
uv run --no-project python <skill>/scripts/suite-gate.py install-pre-push --repo <repo>
uv run --no-project python <skill>/scripts/suite-gate.py uninstall-pre-push --repo <repo>
```

- 只裝在命令列指定的 repo，而且 repo 根要有登記檔、`full_suites` 正確，否則拒絕。
- 寫進該 repo 自己的 `<git-common-dir>/hooks/pre-push`（同一 repo 的所有工作區共用）。`--preview` 只印差異。
- 已有 pre-push 時保留原內容：在第一行（須是 sh、bash 等 shell 的 `#!`）之後插入一段有標記的區塊，原 hook 照樣收到推送的參照；寫入前備份為同目錄的 `pre-push.suite-gate-backup-*`。原 hook 不是 shell 腳本或沒有執行權限時拒絕（結束碼 1，檔案一個位元組都不動）：自動串接任意程式或啟用原本被 Git 忽略的 hook 都會改變既有行為。要串接時，手動把原 hook 改名，讓 `pre-push` 成為以 `"$@"` 呼叫它（並傳下 stdin）的 shell 腳本，再重新安裝。標記區塊不完整（缺開頭或結尾、重複或順序顛倒）時，安裝與移除都拒絕、不改檔案。
- 重跑不重複；技能搬了位置，重跑會就地更新區塊中的路徑。`uninstall-pre-push` 只移除這段區塊；檔案原本就是安裝時新建的（區塊內有記號）才整個刪掉，原本就存在的 hook 一律保留其餘內容。
- 設了 `core.hooksPath`（例如全主機共用的 hooks 目錄）時，Git 只跑那個目錄裡的 hook。安裝仍只寫 repo 自己的 hooks 目錄、絕不改共用目錄，照常以 0 結束，但安裝、預覽與重跑時都會明白印出 `Installed but NOT active: core.hooksPath=<目錄> ...`：共用目錄的 `pre-push` 要轉交給 repo 自己的 hook，檢查才會執行，例如：

  ```sh
  local_hook="$(git rev-parse --git-common-dir)/hooks/pre-push"
  [ -x "$local_hook" ] && exec "$local_hook" "$@"
  exit 0
  ```

## 提交前把關（pre-commit）

有對照表的 repo 可以裝 Git pre-commit 檢查：在 `integration_branch` 上提交時，照[受影響測試](#受影響測試與對照表)的規則挑出這次**暫存改動**相對 `HEAD` 影響到的測試，在暫存內容上跑；有任何一組失敗就擋下提交。

- **測的是暫存內容**：在閘門狀態目錄下開一份 `HEAD` 的暫時乾淨檢出，換成這次要提交的暫存內容（`git commit -a` 或指定檔案提交時就是 Git 實際要記錄的內容），在那裡挑選並執行；未暫存的修改與未追蹤的新檔都不影響結果。登記檔與對照表也讀暫存的版本，`fingerprint_include` 列的被忽略檔照 `run --registered` 的方式從工作區複製過去。目錄有鎖檔時照準備步驟先在檢出裡裝依賴；裝不起來時擋下並註明不是測試結果。檢出不論結果如何都會移除。
- **結果經過閘門**：每組受影響測試照 `affected` 一樣寫紀錄（`kind: "affected"`），另記 `via: "pre-commit"`。改到共用路徑或對照表沒列的檔案時，照改跑整套的規則經閘門跑需要的那幾套（同樣排隊、沿用，紀錄用途 `map-fallback`、`via: "pre-commit"`），全部通過才放行。
- **被擋下時**列出失敗的測試（或整套），以及重跑方式：在 repo 根執行 `uv run --no-project python <skill>/scripts/suite-gate.py pre-commit` 會對目前暫存的內容重做同一檢查；修改期間也可以照印出的指令在工作區直接跑那組測試。
- **不檢查、立即放行**：不在 `integration_branch` 上、正在完成合併（有 `MERGE_HEAD`；分支已在各自的票跑過受影響測試）、暫存改動沒有選出任何測試（例如只改文件）、repo 沒有對照表。`git commit --no-verify` 可略過，屬使用者自行選擇。
- 暫存的登記檔或對照表有誤時擋下並說明。

安裝與移除照 [pre-push](#安裝與移除) 的方式，規則相同（只寫 repo 自己的 `<git-common-dir>/hooks/pre-commit`、保留原 hook 內容並備份、`--preview` 只印差異、`core.hooksPath` 時提醒要轉交）；另外要求登記檔有對照表與 `integration_branch`。區塊在原 hook 之前執行，檢查失敗時原 hook 不再執行。

```bash
uv run --no-project python <skill>/scripts/suite-gate.py install-pre-commit --repo <repo> --preview
uv run --no-project python <skill>/scripts/suite-gate.py install-pre-commit --repo <repo>
uv run --no-project python <skill>/scripts/suite-gate.py uninstall-pre-commit --repo <repo>
```

## 背景整套（background）

`background --repo <repo>` 由每小時一次的 systemd 使用者計時器觸發，補跑本機整合分支最新內容缺少的整套。不擋提交、推送與部署；推送前檢查本來就沿用任何用途的同內容通過紀錄，背景跑過的內容推送 main 時不必再跑。每次觸發：

1. 取本機 `integration_branch`（讀工作區的登記檔）的最新提交，**不 fetch**；之後的登記檔（`full_suites`、`fingerprint_include`、`cleanup`）都讀那個提交的版本。
2. 每一套照[推送前把關](#推送前把關pre-push)的方式算該提交的指紋（宣告 `depends_on` 的只取它的範圍）。已有可沿用通過紀錄（任何用途）的套不跑。
3. 閘門狀態（`state.json` 的 `background`）存每套最近一次背景嘗試的提交、指紋、時間、結果與票。同一指紋最近一次背景嘗試失敗的套不跑，等內容改變。
4. 剩下的套只跑距**這套上次可沿用通過**（任何內容、任何用途；以 `profile_key` 比對，也就是同一 repo、同一執行目錄與指令）**超過 24 小時**的；從沒通過過的視為超過。例如剛有人跑過整套、隨即又合併新改動時，這次不跑。
5. 同一 repo 同時只有一個背景執行（狀態目錄 `background/` 下的檔案鎖），已有在跑就印一行後以 0 結束。

要跑的套在狀態目錄下的暫時乾淨檢出依序執行（每套開始前把檢出還原成該提交，前一套改動或新增的檔案不留到下一套），照 [`run --registered`](#照登記寫法跑run---registered) 的方式複製 `fingerprint_include` 的被忽略檔、有鎖檔的目錄照準備步驟先裝依賴；每套照常經閘門排隊、寫紀錄（用途 `background`）、套用[失敗重跑](#失敗重跑)。執行中測試改了已追蹤的檔案時，通過也不可沿用，這裡算失敗。目錄依賴裝不起來也算失敗（票上註明沒跑）。結束碼是第一個失敗的套的結束碼。

**失敗**（失敗重跑後仍失敗）時：

- 登記檔有 `cleanup.github_repo` 時開票：先問閘門上次在同一個 tracker 為這套開的票（`gh issue view`），還開著且標題相同就留言；否則用 `gh issue list --state open --search '"Background full suite failed" in:title'` 找標題完全相同的開著的票留言；都沒有就 `gh issue create --label suite-failure`，標籤不存在而失敗時改為不帶標籤再開一次，之後以標題辨認。標題是 `Background full suite failed: <專案目錄名> (<執行目錄>) <整套指令>`；內文與留言列出提交、指紋、結束碼與輸出結尾。
- 沒設 tracker，或 `gh` 失敗時，失敗只存在閘門狀態；`status` 列出未處理的背景失敗，直到這套之後有可沿用的通過（任何用途）。

### 安裝與移除

```bash
uv run --no-project python <skill>/scripts/suite-gate.py install-background --repo <repo> --preview
uv run --no-project python <skill>/scripts/suite-gate.py install-background --repo <repo>
uv run --no-project python <skill>/scripts/suite-gate.py uninstall-background --repo <repo>
```

- 只裝在命令列指定的 repo；repo 根要有登記檔、`full_suites` 正確並寫明 `integration_branch`，`PATH` 上要有 `uv`，否則拒絕。
- 寫入 `$XDG_CONFIG_HOME/systemd/user/`（預設 `~/.config/systemd/user/`）的 `suite-gate-background-<repo 目錄名>-<路徑雜湊>.service` 與 `.timer`（`OnCalendar=hourly`、`Persistent=true`），service 以 `uv run --no-project python <skill>/scripts/suite-gate.py background --repo <repo>` 執行，`PATH` 用安裝當下的，讓測試找得到同樣的工具。之後執行 `systemctl --user daemon-reload` 與 `systemctl --user enable --now <timer>`。`--preview` 只印差異與要執行的指令。
- 有 tracker 時以 `gh label create suite-failure` 建標籤，已存在就略過；建不起來只提醒，開票時會改為不帶標籤。
- 重跑不重複；技能搬了位置，重跑會就地更新。`uninstall-background` 先 `systemctl --user disable --now`，再刪兩個檔並 `daemon-reload`。同名檔案不是 suite-gate 建的（沒有標記行）時，安裝與移除都拒絕、不改檔案。
- 在專案裝計時器屬主機安裝，由主控依授權處理。

## 定期整理觸發

每次整套實際跑完（經 `run` 或對照表退回整套），閘門檢查這個專案是否該整理測試；達門檻時在專案 tracker 開整理票，或在已開著的整理票留言更新數字。整理的做法見 [cleanup.md](cleanup.md)。受影響測試（`kind: "affected"`）與沿用上次結果的執行都不檢查。

- **單位**：專案（主 repo 根；同一 repo 的各工作區算同一個）＋整套指令文字＋執行目錄（相對 repo 根）。狀態存在閘門狀態目錄的 `state.json`（`cleanup` 欄位）：上次整理日、統計視窗起點、基準、視窗內最近的耗時樣本與累計數、當天是否已處理、最慢的測試檔（`slowest`）與視窗內時好時壞的測試（`flaky`）。第一次看到某個單位時，當天記為上次整理日並開始新視窗。
- **日期檢查**：每次實際執行完成都檢查，不論通過、失敗或執行中內容改變。距上次整理日**超過** 30 天即觸發（剛好 30 天不觸發）。
- **速度檢查**：樣本只取視窗內「可沿用的通過」（結束碼 0、執行中內容沒變、不是受影響測試）的耗時。視窗內第一筆是基準；之後再累積至少 3 筆才判斷，取最新至多 5 筆的中位數，**大於或等於**基準 × 1.3 即觸發。因為至少取 3 筆的中位數，單次變慢不會觸發；整理完成後舊樣本全部捨棄。基準還沒有時只做日期檢查。
- **tracker**：登記檔的 `cleanup` 欄位指定 GitHub repo 與整理票標籤（標籤預設 `test-cleanup`，須先在該 repo 建好）：

  ```json
  {"cleanup": {"github_repo": "<owner>/<repo>", "label": "test-cleanup"}}
  ```

  觸發時先查閘門上次開的整理票（`gh issue view <編號>`，剛開的票可能還沒出現在標籤清單），還開著就留言；否則用 `gh issue list --state open --label <標籤>` 找開著的整理票：有就 `gh issue comment` 更新數字（見下一條的留言條件），沒有就 `gh issue create`（標題 `Test cleanup: <專案目錄名>`，標整理票標籤與 `ready-for-agent`，repo 沒有後者時只標整理票標籤；內文列出觸發原因、上次整理日、基準、目前中位數、最慢的測試檔與視窗內時好時壞的測試，並指向本技能的 `references/cleanup.md` 與 `cleanup-done`）。每個單位每天最多一次開票或留言，同一天再觸發只印一行提醒。
- **留言條件**：同一張開著的整理票，這一套只在下列情況留言，其餘只在 stderr 印一行提醒（`no comment on <票網址>`）：這一套第一次在這張票留言（閘門開票那次算第一次）；出現上次留言沒列過的觸發原因（日期或速度）；目前中位數相對基準的比例，比上次留言時高 20 個百分點以上；出現上次留言沒列過的時好時壞測試。上次留言時的觸發原因、比例與時好時壞測試存在單位的 `commented`（以票號分開）；留言失敗不記，下次照常再判斷；開始新視窗（`cleanup-done`）時清空。
- **最慢的測試檔**：視窗內最近一次記到每檔耗時（`file_seconds`，見[紀錄與設定位置](#紀錄與設定位置)）的通過，取耗時最長的前 10 個檔案與那次的開始時間；之後的通過沒記到每檔耗時時保留前一次的。視窗內沒有這種通過時，整理票寫明沒有資料。
- **時好時壞的測試**：視窗內每次失敗重跑後通過的執行，把 `flaky` 的每個測試（檔案＋測試名稱）累計次數與最後一次的時間，整理票依次數多到少列出。受影響測試的執行也算，計入同專案每個已有視窗的單位；專案還沒有任何整套跑過閘門時不計。
- 開始新視窗（`cleanup-done`）時，最慢的測試檔與時好時壞的測試一併清空。
- **不影響測試結果**：檢查在測試結束、紀錄寫入、名額釋放之後才做，每次 `gh` 呼叫最多等 10 秒。沒設 tracker、`gh` 失敗或逾時，只在 stderr 印出提醒與應開票的標題和內文，測試輸出與結束碼不變；失敗不算當天已處理，下次執行會再試。
- 只支援 GitHub；其他 tracker 不設 `cleanup`，照 stderr 的內容手動開票。

### 整理完成

```bash
uv run --no-project python <skill>/scripts/suite-gate.py cleanup-done
cd <執行目錄> && uv run --no-project python <skill>/scripts/suite-gate.py cleanup-done --command '<整套指令>' --baseline <秒數>
```

- 在專案內執行（任一工作區皆可）。不帶參數時，這個專案的每個單位都以今天為上次整理日、開始新視窗，基準留給新視窗的第一筆實際執行的可沿用通過（沿用上次結果不算）。當天已開票或留言的單位，重設後當天仍不再動作。
- `--command` 只重設在目前目錄執行的那一套（指令文字要和經閘門跑的一樣）；還沒見過時直接建立。`--baseline` 直接指定新基準（秒），須搭配 `--command`。
- 整理票關閉時執行；整理票的收尾步驟見 [cleanup.md](cleanup.md)。

`status` 列出每個單位的整理狀態（上次整理日、視窗起點、基準、目前中位數、是否已達門檻與原因）；`status --json` 在 `cleanup` 欄位列出同樣內容（`median`、`due`）。

`SUITE_GATE_TEST_TODAY=YYYY-MM-DD` 會取代「今天」，只供測試使用。

## 紀錄與設定位置

| 項目 | 預設位置 | 改用其他位置 |
| ---- | -------- | ------------ |
| 紀錄、名額、鎖與整理狀態 | `$XDG_STATE_HOME/suite-gate/`（預設 `~/.local/state/suite-gate/`） | 環境變數 `SUITE_GATE_STATE_DIR` |
| 設定 | `$XDG_CONFIG_HOME/suite-gate/config.json`（預設 `~/.config/suite-gate/config.json`） | 環境變數 `SUITE_GATE_CONFIG` |

整台主機的所有專案與工作區共用同一份紀錄（`ledger.jsonl`，每行一筆）。每筆紀錄有：指紋、tree、repo、指令、執行目錄、結束碼、耗時、輸出結尾、執行者（HCOM 名稱或 session ID，取不到記 `unknown`）、開始與結束時間、`--rerun` 原因、是否執行中內容改變、是否可沿用、用途（`purpose`：`pre-merge`、`post-merge`、`release`、`map-fallback`、`large-selection`、`reason`、`background` 或 `null`）與自填原因（`purpose_reason`）、帶用途的受影響測試的執行編號（`run_id`，只有那次執行的紀錄才有）、預約量的鍵 `profile_key`（`repo`、`rel_cwd`、`command`，不在 Git 工作區時為 `null`），以及這次的用量 `profile`：

| 欄位 | 意思 |
| ---- | ---- |
| `cpu_peak_cores` | 每個取樣間隔的 CPU 使用核數中最高的一次（含結束前最後一段） |
| `cpu_avg_cores` | 整段執行的平均核數（CPU 總秒數除以耗時） |
| `cpu_seconds` | 群組的 CPU 總秒數 |
| `mem_peak_bytes` | 群組的記憶體高峰（`memory.peak`） |
| `sample_seconds` | 這次的取樣間隔 |
| `fallback` | 是否為退回模式（沒有資源群組，用量都不量） |
| `leftover_processes` | 正常結束後群組內遺留的程序數 |

讀不到的值記為 `null`，不記 0。

失敗過的執行另有 `rerun`：重跑時是 `first_exit_code`（第一次的結束碼）、`exit_code`、`duration_s` 與 `runs`（每組的 `dir`、`command`、`tests`、`exit_code`、`duration_s`、`output_tail`）；沒重跑時只有 `skipped`（原因）。同時有 `flaky`：重跑通過時是第一次失敗的每個檔案（`file`，repo 相對路徑）與其失敗的測試名稱（`tests`），否則是空清單；以及 `rerun_only`：重跑才通過時為 `true`。頂層的 `duration_s` 與 `output_tail` 是第一次執行的。

失敗的執行（第一次執行的結束碼不是 0，含逾時；之後重跑才通過的也算）另有 `failure_output`：`path`、`sha256`、`bytes`、`truncated`。完整輸出另存在紀錄目錄下的 `failures/`，上限 1 MiB；超過時保留開頭、每個失敗區塊（`bun test`、`pytest`、`unittest` 的格式，每塊最多 64 KiB；區塊多到放不下時，第一塊最多完整留 64 KiB，其餘每塊平分剩下的空間、至少 1.5 KiB，超過時保留開頭（至少原文的前 1 KiB，位元組完全相同）與結尾（斷言訊息）（斷言訊息多在區塊結尾），中間以標記取代；區塊很多時檔案可超過 1 MiB，但絕不超過 2 MiB；超過 1000 塊的部分不收，只在檔案第一行計數）與結尾，檔案第一行與被省略處都註明截斷。通過的執行不留檔，`output_tail` 照舊。`status` 在失敗紀錄下印出路徑，並另列最近 10 筆有輸出檔的失敗（`status --json` 的 `failure_outputs`），之後重跑通過也查得到。檔案超過整理週期（30 天）就在下一次有執行失敗時刪除，紀錄裡的路徑保留，`status` 標 `EXPIRED`。執行中輸出同步寫在 `failures/live-<pid>-<id>.log`（最多 32 MiB；之後的輸出只另留最後 128 KiB，並在檔內註明，超過 32 MiB 之後才出現的失敗區塊不收；檔案第一行寫明「CAPTURE STOPPED」，最後 128 KiB 接在檔尾），結束時刪除；超過一天的殘留一併清掉。

整套實際執行時（受影響測試不記），輸出拿得到每個測試檔的耗時就另記 `file_seconds`（`{檔案: 秒數}`，由慢到快；檔案在 repo 內時是 repo 相對路徑，否則照輸出原樣）；拿不到時沒有這個欄位。失敗重跑後通過時，取第一次執行的輸出。依測試工具：

- `bun test`：每個檔案標題（`<檔案>:`）下各測試 `(pass)`／`(fail)` 行的 `[…ms]` 加總為該檔耗時。只有輸出列出每一個通過與失敗的測試時才記（帶時間的行數等於總結行 `N pass` 加 `N fail`）；由 AI agent 執行時（例如 `CLAUDECODE=1`）bun 只印失敗的測試，這時不記。
- `pytest`：只在登記指令帶 `--durations=0`（寫在指令文字，或寫在它執行的 package.json script 傳給 pytest 的參數）時記；只寫在 pytest 設定（例如 `addopts`）時不記。從「slowest durations」段落（`--durations=N` 印的是 `slowest N durations`，不記）把每一行的 setup／call／teardown 秒數依檔案（node id 的 `::` 之前，相對於 rootdir）加總。沒加 `-vv` 時 pytest 隱藏 0.005 秒以下的項目，加總會略少。
- `unittest`：預設輸出沒有逐案耗時，不記，只有整套的 `duration_s`。

對照表退回整套另有 `trigger_files`。受影響測試的紀錄標 `kind: "affected"`，另有 `base`、`changed_files`、`selected_tests`、`why`（每個測試被選的原因）與 `test_fingerprints`（檢查清單為 `check_fingerprint`），不會被當成整套的通過紀錄，只依[同內容沿用](#受影響測試與對照表)給之後的受影響測試沿用。帶用途的執行沿用上次結果時的沿用紀錄標 `kind: "reuse"`，另有 `reused_fingerprint`（沒有 `fingerprint`）、`reused_time`、`reused_agent`。合併後受影響測試的總結紀錄標 `kind: "affected-summary"`，欄位見[合併後受影響測試](#合併後受影響測試--purpose-post-merge)。

執行中的測試，`status` 顯示目前的 CPU 核數與記憶體，`status --json` 在 `running` 每一筆的 `usage`（`cpu_cores`、`mem_bytes`）。CPU 核數取自閘門最近一次取樣，閘門不在時為空；記憶體讀群組當下的值。名額持有者紀錄有資源群組路徑 `cgroup` 與測試主工作階段 `sid`。

設定檔欄位（都可省略）：

```json
{"min_slots": 1, "max_slots": 8, "brake_io_high": 40, "brake_io_low": 20,
 "brake_cpu_high": 50, "brake_cpu_low": 25, "default_cores": 4, "default_mem_gb": 4,
 "mem_reserve_gb": 8, "profile_history": 5, "sample_seconds": 2,
 "poll_seconds": 1, "report_seconds": 30, "reclaim_grace_seconds": 600,
 "light_min_slots": 1, "light_max_slots": 4, "light_cores": 2, "light_mem_gb": 2}
```

| 欄位 | 預設 | 意思 |
| ---- | ---- | ---- |
| `min_slots` | 1 | 下限：執行中少於這個數（且少於上限）時一律放行。整數，可為 0 |
| `max_slots` | 8 | 上限：同時執行的整套測試最多幾套。整數，至少 1。舊設定只寫這一項時照樣是上限（例如只寫 1 就同時只跑 1 套，下限也跟著是 1） |
| `brake_io_high`、`brake_io_low` | 40、20 | 硬碟等待（IO some avg10，%）的煞車開啟與關閉門檻 |
| `brake_cpu_high`、`brake_cpu_low` | 50、25 | CPU 等待（CPU some avg10，%）的煞車開啟與關閉門檻 |
| `default_cores`、`default_mem_gb` | 4、4 | 沒有實測紀錄時的預約量（核、GiB） |
| `mem_reserve_gb` | 8 | 放行時另外保留不用的記憶體（GiB） |
| `profile_history` | 5 | 預約量取最近幾筆有效紀錄的最大值。整數，至少 1 |
| `sample_seconds` | 2 | 執行中多久讀一次群組的 CPU 與記憶體 |
| `poll_seconds` | 1 | 排隊時多久檢查一次 |
| `report_seconds` | 30 | 多久印一次等待狀況 |
| `light_min_slots`、`light_max_slots` | 1、4 | 輕量路徑的下限與上限，與整套分開算。整數，上限至少 1 |
| `light_cores`、`light_mem_gb` | 2、2 | 每個輕量執行的預約量（核、GiB） |
| `reclaim_grace_seconds` | 600 | 閘門不在後殘留程序可以佔著名額多久（秒），超過就收回。可為 0（第二次看到時收回） |
| `hosts` | 無 | 可以送測試去跑的其他主機，格式見[送到別台主機跑](#送到別台主機跑分流) |
| `remote_connect_seconds` | 5 | 連別台的 ssh 逾時（秒），整數，至少 1 |
| `remote_prepare_seconds` | 1800 | 傳檔的時限，以及別台安裝與準備步驟合計的時限（秒） |
| `remote_mem_gb` | 16 | 別台一次執行的記憶體上限（GiB） |
| `remote_lost_seconds` | 600 | 斷線多久沒接回就算失聯；看守程序同樣以此判斷這台不在（秒） |
| `remote_retry_seconds` | 30 | 斷線後多久重連一次（秒） |
| `remote_heartbeat_seconds` | 30 | 多久送一次存活訊號（秒，最多 `remote_lost_seconds` 的三分之一） |
| `remote_cache_days` | 14 | `clean-remote` 預設刪除多少天沒用的快取。整數，至少 1 |
| `remote_gap_hours` | 24 | 別台的缺口記多久（小時，從最近一次發現算起）；0 表示不記 |

設定檔每次檢查都重讀。檔案讀不到或不是 JSON 物件時全部用預設；個別欄位型別不對、是負數（或低於上面寫的最小值）、整數欄位給了小數時，那一欄用預設；同一組煞車門檻的關閉門檻大於開啟門檻時，那一組兩欄都用預設。以上都印出警告（同一個警告每個閘門程序只印一次），閘門照常運作。

測試用的環境變數：`SUITE_GATE_PROC_ROOT` 改指 `pressure/`、`stat`、`meminfo` 的根目錄（預設 `/proc`；各程序的存活判斷仍讀真的 `/proc`），`SUITE_GATE_CGROUP_ROOT` 改指 cgroup 檔案的根目錄（預設 `/sys/fs/cgroup`），`SUITE_GATE_UNIT_PREFIX` 改資源群組名稱的開頭（預設 `suite-gate`）。主機負載的讀取（壓力、`/proc/stat`、`/proc/meminfo`、cgroup 檔案）都集中在 `suite-gate.py` 的「host readings」一節。

## 換版：暫停後切換

舊版看不到資源群組：閘門被殺而只剩測試另開工作階段的程序時，舊版會提早清掉名額與指紋鎖；舊版的 `status` 也會改寫名額紀錄。所以不長期讓新舊版混跑，安裝新版依下面五步。主機上 Claude、Codex 的 hook 與 Agent 直接呼叫都用同一份安裝目錄的程式，一次安裝就全部換新。

1. 以 HCOM 通知所有使用閘門的主控暫停執行所有閘門指令（含 `run` 與 `status`；舊版 `status` 也會改寫名額紀錄），取得目前活著的主控回覆。
2. 以程序清單（不是 `status`）確認主機上沒有任何 `suite-gate.py` 程序（`run`、`status` 等任何子指令），包含仍在計算指紋、尚未登記的 `run`；有就等它結束再查。Agent 每次執行 Bash 時 hook 會短暫啟動 `suite-gate.py hook`，它不讀寫名額，列出時隔幾秒再查即可。
3. 安裝新版，核對安裝目錄的檔案與交付版本相同，裝好立刻記下時間。
4. 再以程序清單確認沒有任何在安裝時間之前啟動的 `suite-gate.py` 程序（任何子指令）；若有人在步驟 2 之後仍啟動了舊版，等它結束後再查。
5. 通知恢復。

檢查指令（沒有輸出才算通過）：

```bash
# 步驟 2：列出所有 suite-gate.py 程序
pgrep -af 'suite-gate\.py'
# 步驟 3：安裝並核對後記下時間
installed=$(date +%s)
# 步驟 4：列出安裝時間之前就啟動、還在跑的 suite-gate.py 程序
ps -eo pid=,etimes=,args= | awk -v age="$(( $(date +%s) - installed ))" '$2 >= age && /suite-gate\.py/'
```

兩個指令的樣式都寫成 `suite-gate\.py`，所以不會列出執行檢查的 shell 自己。步驟 4 以整秒計，安裝同一秒內啟動的程序也會列出，寧可多等。

## 限制

- 只認程式檔內容；資料庫、外部服務、容器狀態與被忽略的設定檔（除非列入 `fingerprint_include`）不在指紋內，需要時用 `--rerun` 寫原因。
- 測試期間改檔又改回原樣偵測不到。
- 測試自己產生的檔案（例如 `__pycache__/`、`.pytest_cache/`、建置輸出）要列進 `.gitignore`，否則每次都會被當成「執行中內容改變」而無法沿用；被標成這樣時，用 `git status --porcelain` 查是哪些檔案變了。
- 測試執行期間另開新工作階段的背景程式算在名額與用量內；測試正常結束後還留著的，閘門只警告、不殺，也不再佔名額，但它們仍吃主機資源（會反映在主機剩餘量裡）。退回模式下這類程式不算名額。
- 預約量取過去實測的高峰；沒跑過的指令先用預設值，跑過一次才改用實測值。剛開跑、還沒爬到高峰的測試保留未用的那段，所以預約量偏大時會少放幾套。
- 未滿下限時不看預約、記憶體保留與煞車，主機極忙時仍會跑到下限套數（整套與輕量路徑各 1 個）。
- 輕量路徑只認登記的 `heavy` 樣式，看指令文字：腳本檔、`make` 或其他包裝裡的重指令認不出來，要靠測試群組的 CPU 上限兜底。輕量執行的群組沒有記憶體上限。
- 硬碟讀寫量不列入預約（使用者 systemd 沒開放 IO 控制器），只用硬碟等待當煞車。
- 預設判斷只看指令文字，可能誤判；專案登記可讓判斷準確。
