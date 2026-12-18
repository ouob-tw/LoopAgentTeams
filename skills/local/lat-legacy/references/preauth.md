# 預先授權

使用者事先寫好、程式查得到的常設授權（實驗）。主控做合併、推送、部署、更新主機技能時，用 `do` 一次做完查詢、執行與記錄：查詢結果 `allow` 才可不問直接做；`ask` 就照「使用者待決事項」提問。`check` 只回答能不能做，不執行動作。

## 查詢

```bash
uv run --no-project python "$lat_dir/scripts/lat-preauth.py" check --action <動作> [--branch <分支>] [--commit <版本>] [--json]
uv run --no-project python "$lat_dir/scripts/lat-preauth.py" show
```

- `check` 印一行 `allow <動作> <標的> — basis: …`（每個生效值來自哪一層、哪一段與 `source`）或 `ask <動作> <標的> — reasons: …`；結束碼 `allow` 為 0、`ask` 為 1、工具出錯為 2。`--json` 輸出 `verdict`、`action`、`target`、`basis`、`reasons`，以及與 `reasons` 同順序的 `reason_kinds`，每個原因一個類別：`allow-false`（某層明寫 `allow = false`）、`condition`（不在下方「時段」內，或下方「固定條件」不成立，含沒寫 `target` 或整合分支）、`unset`（沒有任何層寫 `allow` 或 `branches`）、`always-ask`（任何設定都不能預先授權）、`error`（設定讀不出、參數缺漏等 `check` 無法判斷）。參謀免諮詢類別 `exempt preauth-ask` 依這個欄位判斷，見 [參謀](advisors.md)。
- `deploy-test`、`deploy-prod`、`install-host` 得到 `allow` 時另印 `Next steps:`（`--json` 增加 `next_steps`）：用 `notice --text '<內容>'` 發動作前通知並記下它印的事件編號，再以 `now` 取得 `--started`、執行動作、同樣發動作後通知，最後 `record --kind auto … --notice-before <id> --notice-after <id> --started <time>`。`notice` 沒印編號就是沒送出，不可執行動作，步驟的串接見 [動作前後的步驟](#動作前後的步驟)；沒有其他在線主控時它不發訊息，改印 `none-<n>`，可原樣給 `--notice-before`／`--notice-after`。合併、推送與 `ask` 不印 `Next steps:`。
- `deploy-test`、`deploy-prod` 的專案層寫了 `runbook` 時，不論 `allow` 或 `ask`，判定那行之後都印 `Read first: <runbook>`（`runbook` 是一段文字，照原樣印出，通常寫相對 repo 根的部署文件路徑；空白算沒寫），下一行列出上次成功部署（同「固定條件」的上一次成功部署）到這一版改到的頂層路徑（`git diff --name-only` 每個路徑的第一段，目錄或檔案；搬移時新舊位置都列）；沒有可用的部署紀錄時改印無法列出與原因。`--json` 增加 `runbook`：`path`、`changed_paths`（列不出時為 `null`，另有 `changed_paths_unknown` 寫原因）。寫部署題前先讀這份文件，選項要寫明採用文件中的哪一種做法。
- 採用的上一次成功部署可用（見「固定條件」）且跳過了它之後的部分部署（見「固定條件」的部署歷史）時，判定那行之後另印一行 `Deploy base: the last full <動作> <提交前 12 碼> (<時間>); skipped <n> partial deploy(s) after it`（`--json` 增加 `deploy_base`：`commit`、`at`、`skipped_partial`）。
- 部署因整套測試被 `ask` 時，判定那行之後另印 `Fix: …`（`--json` 增加 `fixes`），寫出不跑整套的下一步，見「固定條件」。
- `notice --text '<內容>' [--to <名稱>…]` 代主控以 `@名稱` 發 `--intent inform` 通知，成功時只印這則訊息的 HCOM 事件編號。收件人預設是本專案其他進行中的主控（由 session 紀錄查得；[跨 repo](#主控與動作不在同一個-repo) 時再加上動作所在 repo 的主控），或用 `--to` 點名；只發給 `hcom list --json` 目前還在的（紀錄裡已離線的主控略過並提示；`--to` 點名的不在線就整則不送），不能是自己，不廣播。沒有 `--to` 且沒有其他在線主控時，不發訊息、寫入本輪 `.lat/preauth-records/<session>-r<輪數>-no-recipient.jsonl`（發送者、時間、當時記錄的其他主控都已離線），印 `none-<n>` 並以 0 結束，不需隨便點名無關的 Agent。送出後以發送者、內容完全相同、開始發送之後的時間到 `hcom events` 找出這則訊息；`--to` 的收件人都不在線、HCOM 讀不到、發送失敗、找不到訊息或找到多則相同的，都以非 0 結束並說明原因，不印編號。
- `show` 印兩層位置與是否生效、合併後的有效設定，以及每個值的出處；專案檔寫了 `[advisor]` 時在該段註明「專案層的 [advisor] 不生效」；設定有錯時列出錯誤。
- 在要動作的工作區執行（或給 `--workspace`）。`check` 以 `--session-id` 或 client 的 session 環境變數（`CLAUDE_CODE_SESSION_ID`、`CODEX_THREAD_ID`）找本輪工作總表。
- `now` 印出現在時間（到微秒、帶時區），給 `record --started` 用。不要用 `date -Iseconds`：只到秒，不到一秒完成的動作會因後一則通知落在同一秒而被 `record` 拒絕。

## 動作前後的步驟

要發通知的動作用 `do` 一次跑完核對、前通知、動作、後通知與記錄，任何一步失敗就停下，不跑後面的步驟：

```bash
p() { uv run --no-project python "$lat_dir/scripts/lat-preauth.py" "$@"; }
p do --action install-host --commit <版本> [--to <名稱>…] -- <動作指令>
```

- 核對不是 `allow` 或前通知失敗時，不執行指令，以非 0 結束並說明。動作失敗仍發後通知並記 `failed`，結束碼為動作的結束碼。
- 記錄內容同手動串接；`--to` 指定的對象不在線照舊拒絕。後通知或記錄失敗時，動作已經做了，記錄可能缺漏，訊息會寫明。

## 合併、推送一律用 `do`

合併、推送一律用 `do`，不自己串 `check` 與 `git merge`／`git push`：用 `;` 串接，或把 `check` 接進管線（`| cut`、`| tail`），`check` 的結束碼就不見了，印 `ask` 也照樣推送。

```bash
p do --action merge|push --branch <分支> --commit <版本> [--question <待決 ID>] -- <指令>
```

- `merge` 在 `check` 前與執行指令前，各確認一次執行的工作區（有 `--workspace` 用它，否則用目前資料夾）正在 `--branch` 指定的分支；不是就拒絕、不記錄，並說明現在在哪個分支；指令也在這個工作區執行（#938）。`push` 不看目前分支，由推送前 hook 比對實際推送的分支與版本。主控下 git 指令時若主工作區不在整合分支，hook 會提醒一次。
- 不發通知。`check` 為 `allow` 就執行指令，記一筆 `kind: auto`，依據是工具自己印的 `check` 那一行。
- `check` 為 `ask`：給了 `--question`，且該題有真人答覆（在本主控的待決目錄、狀態 `answered` 或 `approved`、答覆段有 `- 來源：` 行），才執行指令並記一筆 `kind: manual` 與題號；否則不執行、不記錄，以非 0 結束並說明。
- 指令失敗照記 `failed`，結束碼為指令的結束碼。本輪 session 不是進行中時什麼都不執行；指令跑完但記錄寫不進去時以 2 結束並說明。
- `merge` 的 `--commit` 有一筆合併前受影響測試總結（`affected --purpose pre-merge`，同一提交或同一份內容）時，取最新那筆：其中重跑才通過（`PASSED ONLY ON RERUN`）的組，要本輪工作總表有一筆審查紀錄確認看過該組紀錄（`lat-ledger.py review-result --row <列> --reviewer <名稱> --clean --rerun-ack <指紋至少 12 碼> --note "<第一次失敗的原因>"`），否則 `ask` 並說明怎麼補。工作總表在另一個 repo 時 `check` 讀不到，這種情況一律 `ask`。
- `do` 在指令的環境變數 `LAT_PREAUTH_DO` 記下動作、分支與完整版本。`push` 的 `--commit` 只解析一次，查詢、記號與紀錄都用同一個完整版本。推送前 hook 比對 Git 實際推送的分支與版本，跟 `do --action push` 查過的不同就擋下，所以 `--commit` 要寫這次推送的版本；`do --action merge` 不涵蓋推送。見 [全域推送前 hook](hook-setup.md#全域推送前-hook)。

## 主控與動作不在同一個 repo

主控的 session 紀錄在 A repo、動作在 B repo 時，`--workspace` 一律寫 B；`do`、`notice`、`record`、`report` 另加 `--controller-workspace <A>`。

```bash
p check --action merge --branch dev --workspace <B>
p do --action merge --branch dev --commit <版本> --workspace <B> --controller-workspace <A> -- <指令>
p notice --text '<內容>' --workspace <B> --controller-workspace <A>
p report --controller-workspace <A>
```

- 主控身分、本輪輪數與紀錄檔都來自 A 的 `.lat`，B 的 `.lat` 不會多出任何紀錄。沒給 `--controller-workspace` 時拒絕，訊息會提示這個選項。B 不在 Git 專案裡也拒絕，且不發訊息、不寫紀錄。
- `do` 與 `record` 把 B 的主工作區路徑寫進 `action_repo`，`report` 顯示在動作後面：`merge dev abc123（動作在 <B>）`。同一 repo（含它的 worktree）不寫這個欄位，舊紀錄照常讀取。
- `notice` 的預設收件人是 A 與 B 其他進行中的主控：動作影響 B，A 的主控也需要知道主控在做什麼。
- `check` 沒有這個選項，只看 B：
  - 設定取 B 的專案層與全域層。
  - 工作總表取 B 的主工作區 `.lat/ledgers/*.json`，不看 A 的；`push` 的票號歸屬因此照 B 的總表判斷（見下方 `push` 條件）。部署與 `install-host` 的整合分支只取設定的 `integration_branch`，因為本輪總表在 A，`check` 找不到。
- 待決紀錄的 `- action:` 重查（見 [接上提問](#接上提問)）在主控工作區 A 執行，結果可能與 `check --workspace <B>` 不同；B 的動作以 `check --workspace <B>` 為準，不要只憑重查的結論動手。

## 兩層與合併

| 層 | 位置 |
| --- | --- |
| 專案 | 主工作區 `.lat/preauth.toml`（不提交）；不在 Git 專案裡的主控用自己資料夾的 `.lat/preauth.toml` |
| 全域 | `$XDG_CONFIG_HOME/lat/preauth.toml`（預設 `~/.config/lat/`） |

- 逐段落、逐鍵由窄到寬取第一個有寫的值：專案 > 全域。整段沒寫就往上一層找；兩層都沒寫 `allow` 就是 `ask`。專案層可放寬也可收緊。
- 例外：`target`、`rollback`、`runbook` 只取專案層，`[advisor]` 只取全域層；寫在另一層不生效，但仍會檢查格式。
- 想只放寬一段時間，就改設定檔，做完再改回來。
- 不在 Git 專案裡時，`merge`、`push`、`deploy-test`、`deploy-prod`、`install-host` 的 `check` 一律回 `ask`（類別 `always-ask`），不論哪層寫了 `allow`：分支、提交與主工作區都要靠 Git 核對。`appearance` 照常查兩層。`show` 會註明這件事。主控資料夾自己的 `.git` 是 Git 讀不出的資料夾（例如空的 `.git`）時，就當成不在 Git 專案裡、用它自己的 `.lat`；`.git` 是檔案（Git 讀不出的 worktree），或只有上層資料夾有 `.git` 時，不會改用這個資料夾自己的 `.lat`，每個 `check` 都回 `ask` 並列出原因。
- 任一層讀不出、TOML 格式錯、未知鍵、未知動作、值的型別錯、時段或時區有誤，或寫了永遠要問的類別，每個 `check` 都回 `ask` 並列出錯誤，不會因錯誤而放寬。

## 設定檔格式

```toml
version = 1
integration_branch = "dev"

[actions.merge]
allow = true
branches = ["dev"]
source = "<待決紀錄 ID>"

[actions.push]
allow = true
branches = ["dev"]
hours = "01:00-08:00"
timezone = "Asia/Taipei"

[actions.deploy-test]
target = "<測試環境說明或位置>"
rollback = "<退回上一版的方法：一句說明或指令>"
runbook = "<部署文件位置>"

[advisor]
extended = true
may_settle = ["…"]
must_ask = ["…"]
source = "<待決紀錄 ID>"
```

- 最上層的鍵：`version`（只能是 1）、`integration_branch`（整合分支名稱；本輪工作總表沒寫整合分支時才用，哪一層都可寫，專案層優先）。
- 動作段 `[actions.<動作>]` 的鍵：`allow`（true／false）、`branches`（字串清單）、`target`（字串，只取專案層，全域層寫了不生效）、`rollback`（字串，退回上一版的方法，只取專案層，空白算沒寫；只有 `deploy-test`、`deploy-prod` 會用到，見「固定條件」）、`runbook`（字串，部署文件位置，只取專案層，空白算沒寫；只有 `deploy-test`、`deploy-prod` 會用到，見「查詢」）、`source`（字串）、`hours` 與 `timezone`（見「時段」）。`[advisor]` 只取全域層，鍵：`extended`、`may_settle`、`must_ask`、`source`。`source` 是出處，不參與判斷，`show` 與 `check` 附在該層的值旁。
- 動作固定六種：`merge`（合併到整合分支）、`push`（推送到遠端）、`deploy-test`、`deploy-prod`、`install-host`（更新主機上安裝的 Skills 與 hooks）、`appearance`（外觀修改，只能寫 `allow`、`source`、`hours`、`timezone`，見[外觀修改](#外觀修改)）。
- `[unattended]` 段是新主控一開始的模式，由 `lat-unattended.py` 讀取，見 [無人模式](unattended.md)；這段寫錯同樣讓查詢一律要問。
- 修改或縮減已確認驗收（`change-acceptance`）、花錢或動帳號額度（`spend`）、刪使用者資料或 shred（`delete-user-data`）、開新票擴大工作量（`new-ticket`）永遠要問：查詢一律 `ask`，寫進設定算錯誤。這只限制 `check`；參謀能否定案改驗收與開新票，依 `[advisor]` 段判斷，見 [參謀](advisors.md#參謀結論)。

## 時段

動作段可寫 `hours = "HH:MM-HH:MM"`（24 小時制）與 `timezone`（時區名稱，如 `Asia/Taipei`），限定只在該時段內 `allow`。

- 合併兩層後缺任一個鍵、格式錯、起訖相同、時區認不得或寫 `localtime`，都算設定錯誤，每個 `check` 都回 `ask`。
- 起始時間算在內，結束時間不算；起始晚於結束就是跨午夜的連續區間（`22:00-06:00` 含 23:00 與 05:59，不含 06:00）。
- 時段外回 `ask`，類別 `condition`，原因寫出當地現在時間與時段；時段內 `basis` 同樣寫出。`allow` 的其他條件照常判斷，時段不放寬固定條件。
- 分層同 `allow`：兩個鍵各自取專案層，沒寫才取全域層，可放寬也可收緊。`grant` 不寫時段，要手動改設定。

## 固定條件

工具強制，設定沒有鍵能拿掉：

- `merge`、`push`：要給 `--branch`，且分支在有效的 `branches` 清單內；沒有任何層寫 `branches` 就 `ask`。
- `push` 另核對兩件事，要推的版本是 `--commit`，沒給就是該分支的本地最新版本：
  - 遠端沒有的提交（`git log <版本> --not --remotes`，不會先 fetch）每一個的提交訊息都要引用票號（`#313` 或 `owner/repo#313`），而且引用的票號全部在本 repo 主工作區 `.lat/ledgers/*.json` 任一份工作總表上（任何 session、任何一輪，進行中或已結束都算；本主控沒有進行中的本輪總表也照常判斷）。票號相同才算同一張票；兩邊都寫了 repo 時 repo 也要相同，總表只寫數字的票代表本專案自己的 tracker（`docs/agents/issue-tracker.md` 裡 `gh issue` 指令帶的那一個 `-R owner/repo`，`gh pr` 指令的不算；檔案不在、沒寫或寫了不只一個就當認不出），帶 repo 的引用接受本專案 tracker 與該份總表其他票寫過的 repo（該份總表全是數字就只比數字）。沒有票號、或引用的票不在任何一份總表上時 `ask`，原因以 `unpushed commits with no ticket, or a ticket on no LAT ledger in this repo` 開頭，列出全部那些提交（沒票號的標 `(no ticket)`）。通過時 `basis` 寫明不在本輪總表、而在別份總表上找到的票號，例如 `#625, #629 on <總表檔名>`。同步用的合併提交（例如 `git merge dev` 產生的 `Merge branch …`）不需要票號：每個 parent 不是遠端已有、就是範圍內已通過檢查的提交，且至少一個是後者；併進沒檢查過的分支，或所有 parent 都在遠端時照舊列出。全大寫縮寫形狀的 `owner/repo#N`（owner 與 repo 兩段都沒有小寫字母，例如 `CRLF/PKCS#8`、`TCP/IP#1`）當一般文字，不算票號，其中的 `#N` 也不當成單獨的 `#N`；但 repo 是本專案 tracker 或任何總表票號寫過的 repo 時照常算票號（形狀在轉小寫之前判斷）。含小寫的外部完整票號照舊核對。使用者明說不推的提交靠[保留不推送](#保留不推送的提交)擋，不靠票號歸屬。
  - 整套測試閘門：僅推送 `main` 時查，見下方。
  - 範圍內（同上，遠端沒有的提交）有[保留中的提交](#保留不推送的提交)就 `ask`。
- `deploy-test`、`deploy-prod`、`install-host`：在主工作區執行，且 HEAD 等於整合分支的最新版本；給了 `--commit` 時必須就是 HEAD。整合分支取本輪工作總表的 `integration_branch`，總表沒寫（例如 `activate` 建立的總表）才取設定的 `integration_branch`，兩者都沒有就 `ask`。`deploy-test` 另要求專案層寫了 `target`。
- `deploy-prod` 另核對：要部署的版本含有（本身或祖先）未解除的[保留中的提交](#保留不推送的提交)就 `ask`。
- 整套測試閘門（推送 `main`、`deploy-test`、`deploy-prod`、`install-host`；推送 `main` 以外的分支如 `dev` 不查這一項，只查上面的分支清單與提交票號）：沿用 three-tier-testing-legacy 閘門推送前檢查的同一段程式，依該版本的內容、每一套整套命令與執行目錄算出指紋，登記檔 `full_suites` 的每一套都要有可沿用的通過紀錄。沒有紀錄、只有失敗紀錄、或版本內容變了使舊紀錄不適用，都 `ask` 並寫出缺的那一套；登記檔沒列整套也 `ask`。只讀閘門紀錄，不跑測試。
  - `deploy-test`、`deploy-prod` 例外：專案層該動作段寫了 `rollback` 時，以下全部成立就不必有整套通過紀錄（`basis` 寫出 `rollback` 與採用的總結紀錄）；任一項不成立就照上面要求整套，`ask` 的原因同時寫出為什麼受影響測試不夠：
    - 部署歷史（見下一項）裡有「上一次成功部署」：同一動作、同一部署目標（設定的 `target` 原文；`deploy-prod` 沒寫時兩邊都是空）最近一筆 `result` 為 `succeeded` 且不是部分部署（見「固定條件」的部署歷史）的紀錄。沒有歷史檔、找不到成功的完整部署（只有部分部署時原因註明跳過幾筆）、只有別的目標成功過（部署目標改了）都要整套。`deploy-test` 的紀錄不算 `deploy-prod` 的上一次部署，反之亦然。
    - 那筆成功之後，同動作同目標沒有失敗的部署；有的話線上版本不明（換上新版才失敗，或退回也失敗），要整套。失敗之後又有一次成功的完整部署，就以那次新的成功為準；失敗之後只有成功的部分部署，線上版本仍然不明。
    - 它的提交在這個 repo 找得到，而且是要部署版本本身或祖先（退版或分歧都要整套）。它之後每一筆成功的部分部署也一樣：提交找不到，或不是要部署版本本身或祖先（這次部署會把那些服務退回舊版或換成分歧的版本）都要整套，原因寫出是哪一筆。
    - three-tier-testing-legacy 閘門有一筆 `post-merge` 的合併後受影響測試總結紀錄（`kind: affected-summary`）整體通過（`passed: true`），它的 `tree` 等於要部署版本的 tree，起點 `base` 是上一次成功部署的提交本身或它的祖先。只讀閘門紀錄，不跑測試。
    - 輸出明說結果：全部成立時 `basis` 寫「no full suite needed」並指出採用的總結紀錄；不成立時 `ask` 的原因寫出是哪一項不成立，並說明需要整套；沒設 `rollback` 的部署寫「no rollback method is set …; a full suite is required」。
    - 被 `ask` 時印出下一步（`Fix:`）：沒設 `rollback` 的，指出在專案層 `.lat/preauth.toml` 的 `[actions.<動作>]` 寫 `rollback = "<退回方法>"`（全域層寫了不算），並同時印出下面那一步；設了 `rollback` 但測試紀錄不夠的，印出可直接執行的 `suite-gate.py affected --purpose post-merge --base <上一次成功部署的提交>`（含執行目錄），沒有可用的上一次成功部署時改說明只能跑整套。
  - 部署歷史：被部署專案主工作區的 `.lat/deploy-history.jsonl`，每行一筆：`at`（時間）、`action`、`target`（當時設定的部署目標原文，沒寫為 `null`）、`commit`（完整提交）、`result`、`approval`（`preauth` 依預先授權、`manual` 人工核准），人工核准另有 `question`（待決題號），部分部署另有 `partial: true`（沒有這個欄位的舊紀錄算完整部署）。由 `record` 寫入，見「記錄：record」。
  - 部分部署：只更新部分服務（例如只重建 app、其他服務沿用舊映像）時，`record` 或 `do` 加 `--partial`。這筆照樣寫進部署歷史，但上一次成功部署、受影響測試的起點、`Fix:` 指令與改到的頂層路徑都從它之前最近一筆完整部署算起，因為沒更新的服務還跑那一版。它之後的失敗部署照舊使線上版本不明。所有服務都換成這一版才算完整部署，不加 `--partial`。工作總表與看板也只把完整部署當作票已上線（`已上線`、等上線結束）。
    - 忘了加 `--partial`：`record --kind correction` 不改部署歷史，請手動編輯 `.lat/deploy-history.jsonl` 那一行，加上 `"partial": true`，其他欄位不動；`"partial": false` 或沒有這個欄位都算完整部署。
  - `install-host` 例外：只看 `skills/` 下各技能資料夾（有 `SKILL.md` 的資料夾，略過點開頭的目錄）裡登記的整套，與安裝腳本共用閘門的同一段判斷：該套最近一次「這個資料夾內容與現在相同」的執行通過才算數，資料夾外的改動（例如看板）不影響。缺的那一套寫在原因裡，並註明所在技能資料夾與「沒有這份內容的執行」或「最近一次執行失敗」。專案沒有任何技能資料夾時，照上面的規則看全部整套。

## 保留不推送的提交

使用者對合併題選「合併但不推送」（或其他「先不要推上去」的答覆）時，主控合併完立刻登記保留，之後別張票的推送、正式部署與全域 `pre-push` hook 都會擋下這些提交。工具不從決策紀錄自己推斷，沒登記就不擋。

```bash
p hold add --commit <提交>… --decision <該題的待決紀錄 ID> --by <主控 HCOM 名稱>
p hold list [--json]
p hold release --commit <提交>… --decision <允許推送的待決紀錄 ID> --by <主控 HCOM 名稱>
```

- 登記哪個提交：合併後整合分支上的那個提交（合併提交；快轉合併時是票的最後一個提交）。只要推送或部署的範圍含有它就擋。
- 紀錄在主工作區 `.lat/preauth-holds.json`，所有 worktree 與主控共用；每筆記提交（完整編號）、決策編號、登記者、時間，解除後另記解除的決策編號、解除者與時間，舊紀錄保留。同一提交已在保留中時再登記會拒絕；同一次給的多個名稱指向同一提交只記一筆。這個 repo 已找不到的保留提交（改寫歷史後被清掉）不在任何版本裡，不會擋。
- `push` 的 `check` 範圍（遠端沒有的提交）、`deploy-prod` 要部署的版本含有未解除的保留時回 `ask`，類別沿用 `condition`，原因以 `held commits` 開頭並列出 `<提交前 12 碼> (decision <ID>)`，參謀不能定案。保留檔讀不出或格式不對（缺欄位、提交不是完整編號、`released` 不是 null 也不是完整的解除紀錄），或 Git 判斷不出版本是否含保留提交（例如提交物件損壞）時，類別為 `error`。
- 解除只憑真人答覆：引用的待決紀錄要在本主控的待決目錄（沒有 session 紀錄時是主工作區 `.lat/decisions`），狀態為 `answered` 或 `approved` 且答覆段有 `- 來源：` 行，而且不能是登記保留的那一題。不成立就拒絕、不改檔。解除後的提交不再擋。
- 推送題和部署題要寫出範圍內被保留的提交與原決策編號（`hold list` 或 `check` 的原因），讓使用者知道這次會一起帶上它們；使用者同意帶上後才 `hold release`，再推送或部署。
- 全域 `pre-push` hook 也呼叫這份紀錄，見 [全域推送前 hook](hook-setup.md#全域推送前-hook)。

## 看板寫入

使用者在看板「設定」對話框改全域設定、在主控頁面改專案設定，都視同直接編輯檔案，不需要待決紀錄。看板透過 `lat_panel.py board preauth-read`、`preauth-write` 讀寫，只改被修改的鍵，其他段落與註解不變；寫入的段落記 `source = "board:<帶時區的時間>"`。檔案有錯、或讀取後被改過時拒絕；每次寫入在看板狀態資料夾的 `preauth-writes.jsonl` 記一筆，記不進去就還原設定並回報失敗。

## 寫入設定：grant

使用者答應「以後某動作不必問」時，主控在該待決紀錄的 `## 核准範圍` 段寫一行 `- grant: <層> <動作> <鍵=值…>`，再以工具寫入：

```bash
uv run --no-project python "$lat_dir/scripts/lat-preauth.py" grant --layer global|project --action <動作> [--allow true|false] [--branches <分支>…] --source <待決紀錄 ID>
```

- 例：`- grant: project push allow=true branches=dev` 對應 `grant --layer project --action push --allow true --branches dev --source <ID>`。多個分支在 `- grant:` 行寫成 `branches=dev,release`，指令寫 `--branches dev release`。
- 工具只在全部成立時寫入，否則印 `refused, nothing changed: <原因>`、結束碼 1、不改任何檔：本輪 session 為 `active`；紀錄狀態為 `answered` 或 `approved`，且 `## 答覆…` 段有 `- 來源：` 行；`## 核准範圍` 段有一行 `- grant:` 與這次的層、動作、鍵值完全相同。
- 寫入的規則旁記下 `source = "<待決紀錄 ID>"`。全域與專案檔只改 `[actions.<動作>]` 段裡要寫的鍵（沒有該段就加在檔尾），其他段落與註解原樣保留；檔案本身有錯時拒絕，請先手動修好。
- 寫入後若記不進本輪紀錄，工具會把設定還原並以結束碼 2 回報；還原也失敗時訊息會寫明要手動移除。
- 工具不判斷答覆的意思；`- grant:` 行是否忠於答覆由主控負責，所以每次寫入都列進 `report` 的「設定寫入」。

## 記錄：record

依預先授權做完一件事（含失敗）就記一筆；紀錄存主工作區 `.lat/preauth-records/<session>-r<輪數>.jsonl`。

```bash
# 依預先授權執行的部署與更新主機技能（`do` 會自己記；這是手動串接的寫法）
uv run --no-project python "$lat_dir/scripts/lat-preauth.py" record --action <動作> --commit <版本> --basis '<check 印的那行>' --result succeeded|failed \
  --started <now 印的時間> --notice-before <HCOM 事件編號> --notice-after <HCOM 事件編號>
# 經使用者答覆才做的部署，補記到部署歷史
uv run --no-project python "$lat_dir/scripts/lat-preauth.py" record --kind manual --action deploy-test|deploy-prod --commit <版本> --result succeeded|failed --question <待決題號>
# 經使用者答覆、沒經 `do` 就做了的合併或推送
uv run --no-project python "$lat_dir/scripts/lat-preauth.py" record --kind manual --action push|merge --branch <分支> --commit <版本> --result succeeded|failed --question <待決題號>
# 更正本輪（或已結束那一輪）的一筆紀錄
uv run --no-project python "$lat_dir/scripts/lat-preauth.py" record --kind correction --commit <版本> --note '<實際情況>' [--action <動作>] [--question <待決題號>] [--session-id <那個主控的 session>]
# 免確認開短流程 bug 票
uv run --no-project python "$lat_dir/scripts/lat-preauth.py" record --kind bug-intake --issue <票> --source '<使用者原訊息位置>' \
  --self-reported '<…>' --clear-expected '<…>' --single-ticket '<…>' --restores-stated '<…>' --no-existing-guard '<查過哪些測試與文件>'
```

- `merge`、`push` 不收 `--kind auto`：拒絕、不寫檔，訊息指向 `do`。
- `deploy-test`、`deploy-prod`、`install-host` 必須附 `--started`（帶時區，用 `now` 取得）與前後兩則 HCOM 通知的事件編號（取自 `notice` 印出的編號）。工具以 `hcom events` 核對：兩則都由本主控送出（發送者等於工作階段紀錄的 HCOM 名稱，或 `hcom list --json` 給它的基本名；有 tag 的主控，HCOM 記的是基本名）、以 `@名稱` 指定對象（不是廣播）、依 `--started` 提供的小數秒位數比較（未提供小數就比較整秒）：前一則可早於或等於開始時間，後一則必須晚於開始時間，且原始時間也必須晚於前一則。只到秒的舊寫法仍接受，例如 `--started 2026-10-29T12:00:00+08:00` 接受前一則在 `12:00:00.4`，拒絕 `12:00:01.2`；後一則在 `12:00:00.9` 仍不合格；不符就拒絕。`--notice-*` 也可給 `notice` 印的 `none-<n>`：工具核對它是本輪由本主控的 `notice` 寫下的無人可通知紀錄，時間順序規則相同，兩則可一真一無；工具另核對該紀錄裡記錄的其他主控確實都不在線；`report` 顯示「無人可通知（none-1，未發訊息）」。HCOM 的 agent 清單格式異常時 `notice` 拒絕，不當作無人在線。事件的 `delivered_to` 為空（沒送到任何人）一律拒絕。動作失敗也要記，`--result failed`，後一則通知寫明失敗。
- `deploy-test`、`deploy-prod` 的 `record`（成功或失敗）寫入預先授權紀錄後，另在被部署專案（`--workspace`，[跨 repo](#主控與動作不在同一個-repo) 時是 B）主工作區的部署歷史追加一筆（見「固定條件」），所以不論從哪個主控部署，下一次 `check` 都讀得到。`--commit` 可給縮寫，歷史記完整提交；在該 repo 找不到就拒絕，兩邊都不寫。
- `--kind manual`：經使用者答覆才做的動作（`check` 是 `ask`），做完一樣要補記。要 `--commit`、`--result`、`--question`；預先授權紀錄記一筆 `kind: manual`，`report` 列在「人工核准（合併、推送、部署）」。不需通知。跨 repo 同樣加 `--workspace <B> --controller-workspace <A>`。
  - `deploy-test`、`deploy-prod`：待決紀錄要在本主控的待決目錄、狀態為 `answered` 或 `approved`。另在部署歷史記 `approval: manual` 與 `question`，否則下一次部署會因為找不到上一次部署而要整套。
  - `push`、`merge`：另要 `--branch`；待決紀錄同 `do --question` 要有真人答覆（含 `- 來源：` 行）。不寫部署歷史。
- `--kind correction`：只追加一筆更正，不改舊行。要 `--commit`（至少 7 碼，與紀錄裡的版本前段相同就算同一個）與 `--note`；`--action` 只更正那個動作的紀錄（同一版本有推送也有部署時用）；`--question` 的題要有真人答覆。該輪找不到這個版本的紀錄就拒絕。`--session-id` 可寫到已結束主控那一輪（它最後一輪），其他種類只能寫進行中的一輪。`report` 在被更正的那筆後面加「（已更正：<說明>；待決 <題號>，<時間>）」。
- `deploy-test`、`deploy-prod` 只更新了部分服務時加 `--partial`（`do` 也收），見「固定條件」的部分部署；其他動作或不寫部署歷史的紀錄給 `--partial` 會拒絕、不寫檔。
- `bug-intake` 的五項依據都要寫。

## 免確認開短流程 bug 票

下列五項全部成立時，主控照常建立短流程 tracker issue，但不發 `exempt ticket-confirmation` 確認題，改以 `record --kind bug-intake` 記下使用者原訊息位置與五項各自的依據；之後派工、審查、驗收照短流程：

1. 使用者本人回報：真人親自在聊天或面板寫的；Agent 轉述與 HCOM 訊息不算。
2. 寫清楚哪裡錯、應該怎樣。
3. 一張票做得完。
4. 修好只是回到使用者說的樣子，不新增或改變需求。
5. 要改的行為沒有既有測試或文件寫明本來就該這樣；有的話算改需求，發確認題。

任一項不成立或拿不準，照舊發確認題。

## 外觀修改

外觀修改只改現有畫面的樣子：顏色、間距、字級、圖示、文字、同一頁內的排列。新增或移除功能、改顯示哪些資料、改操作流程都不算；拿不準就不算。是不是外觀由主控依此判斷。

`appearance` 是常設授權，沒有東西可執行：`do` 與 `record --kind auto` 會拒絕。`check --action appearance` 為 `allow` 時：

1. 只關於外觀的選擇題（從示意頁挑樣式、只談外觀的 DECIDE）待決紀錄寫 `- action: appearance`，交兩位參謀定案，不問使用者（提問工具會擋下，見[接上提問](#接上提問)）；結論引用 `check` 印的那行，下一次給使用者的回報附結果網址（ui-choice-demo 發布的頁面），讓使用者可以反對。
2. 使用者本人提出、只動外觀的修改，照短流程開票但不發確認題，以 `record --kind appearance-intake --issue <票> --source '<使用者原訊息位置>'` 記下（工具當場重跑 `check`，不是 `allow` 就拒絕；`report` 列在「免確認開工」）；驗收條件寫在票上，做完附連結給使用者看結果。

`ask` 時照原本流程。

## 交付回報：report

```bash
uv run --no-project python "$lat_dir/scripts/lat-preauth.py" report
```

只列本 session 本輪的紀錄，分四組：依預先授權自動執行、人工核准（合併、推送、部署）、免確認開工、設定寫入（本輪的 `grant`，加上本輪開始以來對本專案層與全域層的看板寫入）；沒有的組印「- 無」。交付回報把整段輸出原樣貼在「參謀定案清單」旁，讓使用者事後檢查或推翻；本輪停用後仍可執行。

## 接上提問

要問的是上面六種動作之一時，待決紀錄加一行 `- action: <動作> [分支] [版本]`：`merge`、`push` 先寫分支再寫版本，例如 `- action: push dev`；其他四種沒有分支，第二個字就是版本，例如 `- action: deploy-test` 或 `- action: install-host 1a2b3c4`；外觀選擇題寫 `- action: appearance`。版本可省略，意思同 `check` 不給 `--commit`。 `merge`、`push` 沒寫分支時，`question ask` 拒絕、不改任何檔，並印出正確寫法 `- action: push <分支> [版本]`，因為少了分支一定查不出結果。

面板寫題（`question ask`）與回合結束的 DECIDE 檢查遇到有 `- action:` 的紀錄，一律依當下設定與當下時間重跑 `check`，不採用紀錄裡先前寫的結論：

- **已送出**：題號曾在主控自己的問題檔或其歸檔出現，或曾出現在本 session 主控回報紀錄的 `DECIDE:` 或舊的 `HELP:` 訊息（聊天提問）；任一成立即算，不論版本。
- **未送出且 `allow`**：`question ask` 拒絕寫入（結束碼 1，不改任何檔）；回合結束檢查首次擋下，同回合第二次只警告。不要提問：直接用 `do` 做，並在待決紀錄寫明改依預先授權處理；`appearance` 改交兩位參謀定案。
- **已送出且 `allow`**：照常寫入與放行，只附一行提醒「此題目前已預先授權，可由使用者決定撤回」；送到使用者面前的題目仍只由真人解除。
- **`ask`**：照常寫入與放行。
- `question ask` 每次寫入都把當下結論寫成紀錄的 `- preauth: <check 印的那行>（重查於 <時間>）`，取代舊的那行，沒有時放在 `- action:` 下一行。這行只給人與參謀閱讀，工具不讀。
- 沒有 `- action:` 的紀錄不重查，行為不變；漏寫由參謀把關。重查本身出錯時照常寫入或放行，只印警告。

## 小改動通道

- 派工：只有一張票時，`card --ledger …` 加 `--tiny --no-feature --no-format-change`（後兩個是主控的聲明：不新增功能、不改資料或存檔格式），該票各列都帶上標記；票欄列出多張票時工具拒絕。標記與檢查基準是整張票共用，所以該票已有非小改動的實作列時（含已取消的列），工具也拒絕、總表不變；小改動另開後續票走本通道，或不加 `--tiny` 走原流程。
- 審查：先跑 `review-size.py <卡片 base commit> --tiny --integration <整合分支>` 看程式新增行數（不含測試與文件，上限 30）與提示（專案設定的資料／格式檔案樣式、`feat` 提交）。通過後以 `lat-ledger.py review-result --row <實作列> --reviewer <名稱> --clean --tiny-confirm` 記下四項界線的確認，有提示時加 `--tiny-hints "<每項提示怎麼查的>"`；確認後內容又變了要重新確認。
- 合併：`merge` 的 `--commit` 帶有這種票（列的分支指向它，或整合分支沒有的提交提到該票）時，`check` 從該票任務卡的 base commit 重跑檢查：超過 30 行、實作列是主控本人、沒有確認、確認後內容變了或確認沒涵蓋現在的提示，都 `ask`。本輪有小改動票時，沒給 `--commit` 或給的版本不在這個 repo 也 `ask`。
- 驗收覆蓋：`lat-ledger.py check` 依確認時記下的改動種類判斷。只改文件、技能文字或測試：要有四項界線確認，且實作列帶測試紀錄指紋（`--gate`），不需 QA 列。動到程式（含純重構）：指名的審查者要自己執行 `review-result --by <審查者名稱> --reviewer <審查者名稱> --clean --tiny-confirm --handson <絕對路徑>`，附上自己對同一最終版本親手操作的截圖或紀錄檔，試行期間仍要 QA 列。登記者（`--by`）不是該筆指名的審查者、或是該票的實作者時，工具拒絕寫入 `--handson`；實作者仍可轉錄不帶 `--handson` 的審查結果。HCOM 沒列出的審查者（內建子 Agent）以派它時給的名稱當 `--by` 與 `--reviewer`。`check` 只採計確認同一 commit、由指名審查者自己登記的操作證據；#840 之前的舊紀錄沒有登記者，不採計，要由審查者補登或照既有方式取消。缺哪項就列出哪項。
- 審查者的模型與思考程度：HCOM 查得到的名稱照 HCOM 與對話紀錄讀。查不到的名稱（Claude 原生 Sub-agent），`review-result` 改讀 `--by`（須為 Claude；審查子 Agent 以自己的名稱當 `--by` 時改用 `$HCOM_INSTANCE_NAME`）對話紀錄旁 `subagents/` 的紀錄：`--reviewer` 給 Sub-agent ID（`a` 加 16 位十六進位，或 `agent-<id>`）就讀那一個；給自取名稱則讀描述含 `review`、且在本列上一次審查紀錄之後有寫入的全部（之後都沒有寫入時往更早的紀錄找，最後到該列開始／指派時間；這樣找到的仍填模型與思考程度，但記 `未查證` 並寫原因）。讀出值一致才填入（來源 `subagent`），其中指定 ID 或本列上一次審查紀錄之後寫入的才算已查證，否則照舊記 `未查證` 並寫原因。
- 改走原流程：主控先跑 `lat-ledger.py tiny-off <列> --reason "<原因>"` 拿掉該票標記，再當一般票（含 QA）重新派工。
