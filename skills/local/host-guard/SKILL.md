---
name: host-guard
description: Use when a command was blocked by host-guard, or before reading a .env, key file or client config holding keys (~/.codex/auth.json, ~/.claude.json) or loading secrets, running a CPU load or stress test (busy loops, stress-ng, sysbench), running tests without a memory limit, searching across the whole filesystem, deleting a path built from a variable, or killing a process by name on a host shared with other agents, or before starting, stopping or creating a host VM container, starting an Android emulator, running adb directly, sshing to another vm host, or touching ~/vm or ~/vm-busi. Covers loading secrets without printing them, pinning load to a few cores, capping test memory, searching narrowly, heredocs that stay literal, safe deletes, killing by PID, host VMs and Android emulators through the vm command, what ssh to another vm host may do, when direct adb against a phone is allowed, installing LoopAgentTeams skills when `bunx skills add` was blocked, and installing the hook.
---

# 共用主機保護（host-guard）

多個 Agent 共用同一台主機時，一個人的指令就能拖慢所有人。`scripts/host-guard.py hook` 在 Claude、Codex 與 agy 執行工具前檢查指令。以下 `<skill>` 指本技能安裝後的目錄。只用標準函式庫。

## 隔離 hcom 測試

指令改用其他 `HOME` 或 `HCOM_DIR`，卻保留任何非空白的 `HERDR_*` 變數時，hook 會擋下 `hcom kill`、`hcom stop`（含測試版）及 `herdr pane close`。設定測試目錄時可用 `env -i PATH="$PATH" HOME=… HCOM_DIR=…` 啟動指令，確保不繼承原本的 Herdr 環境。

用 `uv run --no-project python <skill>/scripts/copy-hcom-db.py <測試目錄>/hcom.db` 建立測試副本。先建立隔離的測試目錄，目的檔必須是新檔。工具以唯讀方式開啟目前的資料庫（`HCOM_DIR` 優先，預設 `~/.hcom`），清除副本的 `instances.pid`、含分頁與 socket 資訊的 `launch_context`、terminal preset、遠端裝置與 TCP 路由、`process_bindings`、`notify_endpoints` 與 `kv.relay_daemon_port`。hook 會擋下 `cp`、`rsync` 和 SQLite `.backup` 或 `VACUUM INTO` 等原樣複製。使用空的測試目錄，避免帶入其他狀態檔。副本仍有歷史紀錄，留在本機測試目錄。

## 讀取金鑰檔的內容

會把金鑰檔內容印進工具輸出的動作一律擋下：輸出會送到模型供應商。2026-12-08 一位 Agent 用 `rg -n … .env | sed 's/=.*/=[redacted]/'` 想遮值，遮錯讓 4 組金鑰外洩。

- 金鑰檔：`.env`、`.env.*`、`*.env`、`.keys/` 底下的檔案（含 `.keys` 資料夾本身）與 `/proc/*/environ`。檔名任一段是 `example`、`sample`、`template`、`tmpl`、`dist` 的範本（`.env.example`、`example.env`）不算。路徑寫成 `"$DIR/.env"`、`F=.env; cat $F`、`.env*`、`.{env,x}` 也認得。
- 擋下：`cat`、`head`、`tail`、`less`、`grep`／`rg`（含 `-o`、`-n`）、`sed`、`awk`、`cut`、`sort`、`diff`、`xxd`、`od`、`strings`、`base64`、`jq`、編輯器、`< .env` 餵給其他指令、`cp` 到非金鑰檔、`git show HEAD:.env` 等，以及 `python -c`、`node -e`、`bun -e` 與餵給直譯器的 heredoc 裡寫到金鑰檔（含相鄰字串常值接起來的 `'.'+'env'`、`'.e' 'nv'`）或 dotenv 載入的程式。判斷方式是放行清單：沒列在下面的指令，參數有金鑰檔就擋。
- 也擋：遞迴搜尋內容會讀到金鑰檔時（`grep -r` 範圍內有金鑰檔；`rg` 照同樣的選項跑一次 `rg --files` 問它會讀哪些檔，隱藏檔、`.gitignore`／`.ignore`、`-g` 都照 rg 自己的規則）；`grep -r` 範圍超過 5000 個項目查不完時也擋，`rg --files` 超過 5 秒時，加了 `--hidden`、`-uu` 或 `-g` 的 rg 同理；載入金鑰後印出變數（`env`、`printenv`、`set -x`、`export -p`，或 `echo`／`printf` 印出載入的變數：用載入工具指名載入時只看那些名稱；`source .env` 之後連 `$USER`、`$PWD` 都算，因為檔案可能改掉它們，只有 `$PPID`、`$RANDOM` 這類 bash 自己維護、檔案改不掉的不算）；Claude 的 Read、Edit 與 `output_mode: content` 的 Grep 指到金鑰檔。
- 間接讀取：同一個指令裡寫到金鑰檔名，又有讀檔程式從 `xargs`、`$(…)`、反引號、`eval` 或這個指令自己設定的變數（`F=$(…)`、`for f in`、`read`、`$1`）拿到檔名時擋，例如 `printf .env | xargs cat`、`cat $(printf .env)`、`find . -name .env | xargs cat`；`bash -c`、`sh -c`、`eval` 的內容當成指令讀。讀檔程式換成金鑰檔也會放行的（`xargs wc -l`、`xargs ls`、`xargs grep -l`）照樣放行。
- Claude 的 Grep 用 `output_mode: content` 搜資料夾（沒給 path 就是目前資料夾）時，照 Grep 自己跑 rg 的方式（含隱藏檔、照 `.gitignore`）問 `rg --files`，會讀到金鑰檔就擋；加上排除金鑰檔的 `glob`（`*.py`、`!.env* !*.env !.keys`）或 `type`（`py`）、搜更小的資料夾，或改用 `files_with_matches` 就放行。`rg --files` 不在或超過 5 秒時，改查名單上的設定檔，沒有這種篩選就擋。
- 放行：只看檔名或資訊的 `grep -l`／`-L`／`-c`／`-q`（`rg -L` 是跟隨連結，不算）、`test -f`、`ls`、`stat`、`wc`、`sha256sum`、`git diff --name-only`／`--stat`；刪除、改權限、`cp .env .env.bak`、`cp .env.example .env`；寫入（`echo X=1 >> .env`、Claude 的 Write）；`source .env`／`. .env`（不印值的腳本照常用；檔案有不是單純 `NAME=value` 的行時擋下，見下一點）；`--env-file .env`（docker、uv、node、bun）。遞迴搜尋加 `--exclude='.env*' --exclude='*.env' --exclude-dir=.keys`（rg 用 `-g '!.env*' -g '!*.env' -g '!.keys'`）或 `-l` 就放行。`python -c` 等程式碼裡寫到金鑰檔一律擋，包括只檢查存在；要檢查存在用 `test -f`。
- `source` 金鑰檔前，hook 自己讀一次檔案（不印內容）：值沒加引號又含空白、`&`、`;`、`|`、`<`、`>`、括號、`$`、反引號、引號或反斜線的行（`?`、`*`、`!`、`~`、`#` 不算），shell 會把後半段當指令執行，並把片段印在錯誤訊息裡（2026-11-07 兩組密碼這樣外洩）。有這種行就擋下，改用下面的載入工具。
- 容器的環境變數也算：`docker inspect` 沒有 `--format`、用 `--format json`，或範本取整筆資料（`{{.}}`）、整個 `.Config`、`Env` 時擋下；`docker exec <容器> env`、不帶變數名的 `printenv` 也擋（2026-12-05 Redis 密碼由此進入對話紀錄）。訊息會給只取狀態、只列變數名稱的寫法；`docker exec <容器> printenv 名稱` 放行。

要用金鑰時改用 `scripts/load-env.py`，它不印任何值，只印「loaded N variables」與缺少的變數名稱（到 stderr）：

```bash
uv run --no-project python <skill>/scripts/load-env.py --file .env API_KEY DB_URL -- <指令>   # 只有 <指令> 拿到變數
uv run --no-project python <skill>/scripts/load-env.py --file .env --names                    # 只列變數名稱
uv run --no-project python <skill>/scripts/load-env.py --file .keys/openai --raw OPENAI_KEY -- <指令>  # 整個檔案當一個變數
. <skill>/scripts/load-env.sh --file .env API_KEY        # bash 腳本裡匯出到目前 shell
```

- 缺少任何一個名稱時什麼都不載入、不執行，結束碼 1；`--all` 載入全部；`--file` 預設是目前資料夾的 `.env`；不是 `NAME=value` 的行直接略過，不另外印。`load-env.sh` 遇到 bash 不准設定的名稱（`UID` 等唯讀變數）也回傳 1。
- 和 `source .env` 不同：`source` 會執行檔案內容、把全部變數放進 shell，之後任何 `env`、`set -x` 都會印出來；載入工具只解析 `NAME=value`（不展開 `${VAR}`），只放進指名的變數，而且只給 `--` 後面那個程式。
- 密碼庫裡的金鑰用 `pd run`（見 pd 技能）。
- 要改 `.env` 的值：附加用 `echo NAME=value >> .env`，其他改動請使用者處理；Read、Edit、`sed -i` 都會擋。

### 含金鑰的 client 與服務設定檔

2026-12-09 一位 Agent 讀 `~/.codex/config.toml`，把本機 CLIProxyAPI 的金鑰印進輸出，所以這些設定檔比照金鑰檔擋下，擋與放行的指令同上（多擋 `source`：它會把檔案當指令執行並印出錯誤行）：

- 內建名單：`~/.codex/auth.json`、`~/.claude/.credentials.json`、`~/.claude.json`、`~/.claude/backups/`、`~/cliproxyapi/config.yaml`、`~/cliproxyapi/auths/`、`~/cliproxyapi/secrets.txt`；設了 `CODEX_HOME`、`CLAUDE_CONFIG_DIR` 時，那裡的同名檔也算。結尾 `/` 是資料夾，底下全部都算。
- `~/.codex/config.toml` 本身沒有金鑰（模型、插件、MCP 等設定），讀取、搜尋、就地修改都放行；它的備份（`config.toml.bak-…`，舊版本可能還留著金鑰）照樣擋。這個檔案裡又放了金鑰時，在 `secret_paths` 加回 `~/.codex/config.toml`。
- 內建名單中家目錄底下的項目，在任何資料夾下的同一段路徑也算（暫存 HOME 裡的副本、`/root/.codex/auth.json`）；檔名後面多一段的備份（`auth.json.bak`、`.claude.json.backup`）也算，範本（`auth.json.example`）不算。
- 名單可在設定檔的 `secret_paths` 加路徑，不用改程式（見[設定](#設定)）；加的路徑只擋那個位置與它的備份。
- 要查或改設定：把 Python 腳本存成檔案，在腳本裡寫設定檔路徑，只改需要的鍵，只印鍵名或「有／沒有」，不印值，再用 `uv run --no-project python 腳本` 執行。路徑寫在腳本的命令列參數、`python -c` 或餵給 Python 的 heredoc 都會擋。`cp F F.bak` 備份與 `ls`、`test -f`、`stat`、`grep -l` 放行。

已知限制：只看指令文字，用來接住手誤，不是資安防線。腳本檔或程式自己讀 `.env` 再印出（`uv run app.py`、`docker compose config`）、變數裡事先 export 的值、`ag`／`ack` 的遞迴搜尋、容器裡的路徑（`docker exec … cat /app/config.yaml`，要擋就把容器內路徑加進 `secret_paths`）都不檢查。間接讀取只在同一個指令裡寫出金鑰檔名時才擋：檔名來自其他程式的輸出（`git ls-files | xargs cat`）、分成兩次指令、`parallel`、`env -S`、`xargs -a <(…)`，或程式碼用變數、`chr()`、編碼、f-string 組出檔名都擋不住；字串相接只認得直接相鄰的字串常值。反過來，同一個指令寫到金鑰檔名（如 `test -f .env`），又把 `$(…)`、反引號、`xargs`、迴圈變數或指令裡設定的變數的結果交給讀檔程式時，即使讀的是別的檔也會擋，把要讀的檔名直接寫出來，或把檢查金鑰檔的部分拿掉即可；單引號裡的 `$1`、`$(…)`、反引號是文字，不算。遞迴搜尋只檢查名單上實際位置的設定檔，其他位置的副本要在 5000 個項目內走到才擋；`grep -r` 範圍超過 5000 個項目且已加排除時，排除是分大小寫的，大寫檔名（`PROD.ENV`）不在保護內。Grep 的 `glob`／`type` 在 `rg --files` 查不完時只照檔名粗略判斷。Codex 只檢查 shell 指令。

## 從根目錄搜尋整個磁碟

`find`、`bfs`、`fd`、`du`、`rg`、`tree`、`grep -r`、`ls -R` 以 `/`、`/mnt`、`/media` 或設定的其他路徑為起點時擋下；Claude 的 Grep／Glob 工具指定這些路徑也擋。包在 `sudo`、`timeout`、`bash -c "…"`、`$(…)` 裡同樣會擋。

改用較小的範圍：專案資料夾、`$HOME` 底下的資料夾、`/etc`、`/usr`、`/opt`。找 PATH 上的程式用 `command -v NAME`。`find / -maxdepth 3` 以內放行。

## 吃滿 CPU 的壓力測試

`while :; do :; done`、`while true; do :; done`、`stress`／`stress-ng --cpu`、`sysbench cpu`、`yes > /dev/null` 沒有限制核心時擋下。指令執行的 `.sh` 腳本（`bash x.sh`、`./x.sh`）也會讀內容檢查。

限制在少數核心（預設上限為主機核心數的 1/4）：

```bash
taskset -c 0-3 bash loadcmp.sh          # 子程序繼承限制，包住啟動腳本即可
# 這台主機的使用者層沒有委派 cpuset，AllowedCPUs 不會生效；改用 CPUQuota 限核心數
systemd-run --user --scope --slice=lat-tests.slice -p CPUQuota=400% stress-ng --cpu 4 -t 60
```

`taskset -c` 指定的核心數超過上限也會擋。要模擬「主機很忙」，在限制的核心上製造負載，並把被測程式放在同一組核心上跑。

## 沒有上限的測試

`bun test`、`bun run test`、`pytest`、`vitest`、`cargo test` 沒有同時設記憶體上限與時間上限時擋下，包含前面接 `uv run`、`bunx`、`python -m` 或 `nice` 的寫法。2026-11-02 一個無限迴圈的測試兩次用到 90 GB 以上，主機的其他工作也被迫停下。

```bash
systemd-run --user --scope -q --slice=lat-tests.slice -p MemoryMax=40G -p MemorySwapMax=0 -p OOMPolicy=continue timeout 600 bun test tests/unit
```

`--slice=lat-tests.slice` 把測試放進測試專用的 CPU 群組，全部測試加起來有 CPU 上限，看板與其他服務不會被拖慢（主機上沒建立這個群組時照常執行，只是沒有 CPU 上限）。超過上限時只有這個測試被結束，結束碼是 137。真的需要更多記憶體時調高 `MemoryMax`。

上限要直接包住測試指令。`bash -c 'cd a && pytest'` 裡接在 `&&` 後面的測試看不到外層的上限，要寫在 `&&` 後面，或先 `cd` 再包。

這條規則只看指令文字：經測試閘門跑的整套測試、腳本檔與 `make test` 裡的測試都不會被擋，也沒有這個上限。主機沒有 `systemd-run` 或使用者層的 systemd 時不檢查。

專案登記為重指令的瀏覽器測試檔與建置（`.suite-gate.json` 的 `heavy`），還會被測試閘門的 hook 擋下，改走它的輕量路徑排隊：照它回覆的 `suite-gate.py light -- '<指令>'` 執行，不用再包 `systemd-run`。經閘門跑的指令這裡不擋。

## 會執行指令的 heredoc

結束標記沒加引號的 heredoc（`<<EOF`），內文裡的反引號與 `$(…)` 會在寫檔當下被 shell 執行。寫任務說明或訊息時，內文提到的 `` `bun run build` `` 就會真的跑起來。內文含反引號或 `$(` 且標記沒加引號時擋下；前面加反斜線跳脫的不算。

- 內文照字面保留：標記加引號，`<<'EOF'`。
- 長文字：先用 Write 工具寫檔，再以 `--file` 傳。
- 真的要放指令結果：先存進變數（`now=$(date)`），heredoc 裡只用 `$now`。

## 可能刪錯資料夾的刪除

`rm`、`trash-put`、`trash`、`gio trash` 遇到下列兩種路徑時擋下：

- **最後一段只有變數或指令結果**，例如 `"$T/$name"`、`dir/$(cut …)`。值是空的時候，刪掉的會是上一層整個資料夾。2026-10-23 就有 Agent 因此把自己的整個對話紀錄資料夾丟進垃圾桶。改法：先確認值不是空的，或寫成 `${name:?}`，值是空的時 shell 會直接停下。
- **Agent 對話紀錄與狀態資料夾本身，或它們的上層**：`~/.claude`、`~/.claude/projects` 與其中任一個專案資料夾、`~/.codex`、`~/.codex/sessions`、`~/.codex/archived_sessions`、`~/.hcom`、`~/.local/state/lat`（`CLAUDE_CONFIG_DIR`、`CODEX_HOME`、`XDG_STATE_HOME` 有設定時依設定），以及 `~` 等上層資料夾。刪裡面的單一檔案照常放行，例如 session-manager 刪一個 `.jsonl`。前面有 `cd` 時，也照刪除時可能所在的每個資料夾檢查。

這條規則只看指令文字，用來接住手誤，不能完整解析 shell；`eval`、腳本檔裡的刪除或刻意繞過都不會被擋。

## 依名稱結束程序

`pkill -f`、`pkill --full`、合併旗標（`pkill -9fx`）與 `killall` 一律擋下：比對到的每個程序都會被結束，包括下這個指令的 shell、其他 Agent 與線上服務。前面接 `sudo`、`timeout`、`xargs` 等前綴，或寫在 `bash -c '…'`、`$(…)` 裡同樣會擋。

被擋後改用 PID：

```bash
pgrep -af 'http.server 7111'   # 列出符合的程序與完整指令，認出自己的那一個
kill <PID>
```

`pgrep -af` 的結果也可能列出正在跑這個指令的 shell，要看完整指令再選。自己啟動的程序，啟動時就記下 `$!`。

沒有 `-f` 的 `pkill <名稱>`、`pgrep -f`、`kill <PID>` 不擋；只是提到也不擋：引號內文字、heredoc 內文、`grep pkill`。這條規則是接住手誤，雙引號裡的 `$(…)`、`eval`、餵給 shell 的 heredoc 與腳本檔裡的指令不解析。

## 繞過虛擬機借用

主機的虛擬機與 Android 模擬器一律經 vm 技能借用（`vm` 指 `uv run --no-project python <vm 技能>/scripts/vm.py`，用法見 vm 技能）。下列動作擋下，訊息會寫出對應的 `vm` 用法；包在 `sudo`、`timeout`、`bash -c '…'`、`$(…)` 裡同樣擋：

| 擋下的動作 | 改用 |
|---|---|
| 對機器清單上的容器 `docker start／stop／restart／kill／rm／pause／unpause`、`docker update --restart`（含 `docker container …`）；`docker compose` 指名這些容器，或專案在 `~/vm` 底下 | `vm borrow`、`vm start`、`vm return` |
| 寫入、搬移或刪除 `~/vm` 的狀態檔：`machines.yaml`（機器清單，使用者可手改，Agent 改要請使用者）、`machines.index.json`、`host.yaml`（主機清單，同樣由使用者手改或 `vm host add` 寫）、`hosts.index.json`、`machines.json`、`leases.json`、`watch-state.json`、`vm.log`、`.lock`，或整個 `~/vm`（重新導向、`cp`、`mv`、`rm`、`tee`、`sponge`、`sed -i`、`truncate`、`dd of=`、`find … -delete` 依起點與 `-name`、`-path` 判斷等）；Claude 的 Write、Edit、NotebookEdit 寫這些檔案也擋 | `vm extend`、`vm return`、`vm add` |
| 開關虛擬機的排程：`systemd-run`（`--scope` 除外）、`systemctl start／enable／restart` 的服務或計時器、`at`、`crontab`，或寫進 systemd、cron 設定資料夾，內容提到清單容器、`/dev/kvm`、`vm.py`（`list`、`status` 除外）、`~/vm`、`vm-busi` 等。`systemctl` 看標準位置（`~/.config/systemd/user` 等）的單元檔內容，找不到單元檔時才看名稱 | 借用時給夠時間（`--hours`），`vm extend` 延長；看守程式負責到期關機 |
| 掛 `/dev/kvm` 的 `docker run`（含 `docker compose up` 的設定檔有 `/dev/kvm`），一律擋 | `vm add` → `docker create` → `vm start` |
| 掛 `/dev/kvm` 的 `docker create`：容器名稱不在清單上、呼叫者（`HCOM_INSTANCE_NAME`）不是這台目前的借用者，或掛載不在 `~/vm/<機器>/` 底下（`/dev/…` 裝置除外） | 先 `vm add` 登記，以借用者身分照 vm 技能的「新增機器」建立 |
| `vm` 的使用者專用旗標 `--human` 與 `vm reclaim` | 問借用者或使用者 |
| 直接啟動 Android 模擬器：`emulator -avd <名稱>`、`emulator @<名稱>`、`-avd=<名稱>`，或直接執行 SDK 的 `qemu-system-*`（帶 `-avd`，或路徑在 SDK 的 `emulator/` 底下）。`avdmanager create avd`、`emulator -list-avds` 等不開機的用法、Docker 的 `qemu-system-*` 照常放行 | `vm borrow android "<用途>" --avd <名稱>`，之後以 `vm adb` 操作（見下節） |
| 指向舊資料夾 `~/vm-busi/` 的任何路徑（`ssh -F ~/vm-busi/ssh-config`、`vmctl`、`deadline`、`guard.py` 等）；`grep`、`rg` 的搜尋字串不算 | 訊息列出 `~/vm` 下的新位置或 `vm` 用法 |

`~/vm` 依 `VM_HOME` 決定，沒設時是家目錄的 `vm`；機器清單與借用紀錄的格式見 vm 技能的 `FORMATS.md`。清單或借用紀錄不存在或讀不懂時，只擋狀態檔寫入、`/dev/kvm` 建立、直接啟動模擬器、舊資料夾與下節的 adb 規則（比對借用服務埠的那一項除外），其他指令照常放行。`vm-watch` 服務是唯一允許的虛擬機服務。

已知限制：這是接住 Agent 不小心繞過的保護，不是資安防線。只看指令文字（`eval` 的內容也當指令讀），腳本檔或自己寫程式改紀錄都擋不住；Codex 的檔案編輯工具不經過 hook，只擋得住 Codex 下的 shell 指令。以下也不檢查：`find` 的 `-o`、`-regex` 等其他條件；用容器 ID、`$(docker ps -q)` 或 `xargs` 指定容器；模擬器程式路徑放在變數裡（`"$EMU" -avd …`）或由其他程式代為啟動；`docker run --privileged`（沒寫 `/dev/kvm`）；停掉 `vm-watch` 服務；`docker create` 的連線埠是否只綁 `127.0.0.1`。

## 直接下 adb

借到的模擬器一律經 `vm adb android --avd <名稱> -- <adb 參數>` 操作：它自動帶上這筆借用專用服務的埠（`-P`）、模擬器名稱（`-s`）與隔離環境，只有借用者能用。主機預設的 adb 服務（5037）保留給使用者的手機。Agent 直接下的 `adb`（含完整路徑、`sudo`、`timeout`、`bash -c '…'`、`$(…)` 裡的）依下列順序判定，先符合的先算：

1. `adb version`、`adb help`、`--version`、`--help` 或不帶指令：不連服務，放行。
2. 指到模擬器或借用服務：`-s emulator-*`、`ANDROID_SERIAL=emulator-*`、`-e`，或 `-P`、`-L`、`ANDROID_ADB_SERVER_PORT`、`ADB_SERVER_SOCKET` 的埠等於借用紀錄的服務埠（`leases.json` 的 `adb_port`）：擋下，訊息寫出 `vm adb` 用法，認得出是哪筆借用時帶它的 AVD 名稱。`adb connect`、`adb pair` 的目標是本機位址（`127.0.0.1` 等 loopback、`localhost`、`::1`、`0.0.0.0`、本機主機名稱，任何埠）也在這一步擋下，不論帶不帶 `-s`：借到的模擬器聽在本機，預設服務不能看到它們。連手機的區網位址照舊。
3. 會中斷或改設預設服務的 `kill-server`、`start-server`、`reconnect`（以及 `nodaemon`、`fork-server`）：擋下；手機連線要重設時問使用者。
4. 對預設服務以 `-s <手機序號>`（或 `ANDROID_SERIAL=<手機序號>`）下的指令：放行，供使用者要求操作手機時使用。
5. 對預設服務的 `adb devices`（查手機序號用）：放行。
6. 其他對預設服務、不帶序號的指令（`adb shell`、`-d`、`-t`、`connect` 等）：擋下，提示以 `adb devices` 查序號後用 `adb -s <手機序號>`，或改用 `vm adb`。

第 4、5 步只在指令確定指向預設服務、且服務以預設設定啟動時放行。指令帶 `-H`、`-L`、`-a`，或指向 5037 以外的 `-P`（明確寫 `-P 5037` 放行），或在指令任何位置設定 `ANDROID_ADB_SERVER_PORT`、`ADB_USB`、`ADB_MDNS`、`ADB_EMU`、`ADB_LOCAL_TRANSPORT_MAX_PORT`、`VM_ADB_LEASE`、`ADB_SERVER_SOCKET`、`ANDROID_ADB_SERVER_ADDRESS`（`X=… adb`、`env X=…`、`export X=…`、`export X`、`declare`、單獨一句 `X=…` 都算）時擋下，訊息列出是哪一項。這些變數不要自己 export：vm 從不把它們放進你的 shell。

已知限制（使用者已接受）：host-guard 只看得到指令文字，shell 裡早就 export 的變數、放在變數裡的序號或埠（`-s "$S"`）、腳本檔裡的 adb 都看不到。漏過時結果只是預設服務找不到手機，不會讓 Agent 碰到手機。目標寫在變數裡的 `adb connect "$H"` 也看不到。

## 經 ssh 操作別台 vm 主機

vm 可以把機器放在別台主機（`~/vm/hosts.index.json` 登記的主機，例如 lab），由 vm 經 SSH 操作。Agent 下的 `ssh`、`autossh` 連到登記的主機時（認它的 SSH 名稱，或該名稱實際連到的主機名稱與埠，大小寫不分），下列情形擋下，訊息寫出對應的 vm 用法：

| 擋下的動作 | 改用 |
|---|---|
| 遠端對那台主機上清單機器的容器下 `docker start／stop／restart／kill／rm／pause／unpause`、`docker update --restart`、`docker compose` 的開關動作（指名這些容器，或專案在那台的 `vm_root` 底下）；遠端掛 `/dev/kvm` 的 `docker run`、`docker create` | `vm borrow`、`vm start`、`vm return`；新機器 `vm add <機器> --host <主機>` |
| 遠端直接啟動模擬器（判斷同「繞過虛擬機借用」）；遠端 `adb` 指到模擬器或借用服務：`-s emulator-*`、`-e`、`-P`／`-L`／`ANDROID_ADB_SERVER_PORT` 等於那台的借用服務埠或在 5700–5799、`adb connect` 那台的本機位址、`-s 127.0.0.1:<vm 管理的埠>` | `vm borrow android`、`vm adb` |
| `-L`、`-W`、`-J`（含 `-o LocalForward`、`-o ProxyJump`）轉到那台本機位址（loopback、`localhost`、那台自己的名稱，或寫成變數）上 vm 管理的埠：那台機器登記的 `ports`、借用中模擬器的主控台與 adb 埠、借用服務埠，以及 vm 會分配的 5600–5799；`-L` 轉到那台的 Docker socket | `vm tunnel <機器>`（歸還、到期時 vm 關掉） |
| `-R`（含 `-o RemoteForward`）讓那台主機聽在上一列的埠 | 同上 |
| 對那台主機的任何 `-D`（含 `-o DynamicForward`）：目的地要到連線時才知道 | 同上 |

遠端指令包括 ssh 後面的字、其中的 `bash -c '…'`，以及遠端沒有指令或只執行 shell 時從標準輸入送去的腳本（`< 檔案`、`<<< 文字`、寫在 ssh 那句的 heredoc；帶 `-n` 或 `-f` 時不算）。其他用法照常放行：一般遠端指令、`docker ps`、`docker logs`、不碰模擬器的 `adb`、轉到 vm 不管的埠或那台以外位址的轉接、對其他主機的 ssh、`ssh -G`。沒有 `hosts.index.json` 或讀不懂時不檢查 ssh。

已知限制：只看指令文字。`ProxyCommand`、`-o Hostname=`、`~/.ssh/config` 裡另取的別名或預先寫好的轉接、`sshpass` 等包裝、用管線送進去的腳本（`cat x.sh | ssh lab bash`）、轉到容器內部位址（例如 `172.17.0.2`）、遠端改刪 `vm_root` 底下的檔案都不檢查。lab 本機不裝 host-guard，所有 Agent 都在中控主機上。

## 直接從 LoopAgentTeams 安裝技能

`bunx skills add`（`npx`、`bun x`、`pnpm dlx` 也算）的來源是 LoopAgentTeams 的本地 clone 或其 worktree 時擋下，包含其中的子資料夾、`~`、`$HOME` 與 `cd <repo> && bunx skills add .` 的寫法。判斷依據是來源資料夾往上找得到 `scripts/install-skills.py`。其他來源（`mattpocock/skills`、GitHub 上的 `ouob-tw/LoopAgentTeams`）不擋。

指令依 shell 的引號與註解規則拆開：引號裡的文字只是資料（`echo "bunx skills add ~/LoopAgentTeams"` 不擋）；`bash -c '…'` 的內容當成指令讀；`VAR=值`、`env`、`sudo`、`timeout` 等前綴會跳過。這條規則是提醒 Agent 改用腳本，不是安全邊界，以下寫法不解析：雙引號裡的 `$(…)` 或反引號、`eval` 或 `xargs` 組出來的指令。

改用 repo 的安裝腳本：

```bash
uv run --no-project python <repo>/scripts/install-skills.py [--skill NAME ...]
```

腳本只在每個要裝的技能資料夾目前內容都有通過的整套測試紀錄時才安裝；被拒時照它列出的指令透過 suite-gate 跑完測試再裝。腳本會自己找 `bunx`（PATH 上沒有就用 `~/.bun/bin/bunx`），Agent 的 shell PATH 沒有 `~/.bun/bin` 也不必處理。不要繞過 hook 改用其他寫法直接安裝。

## 設定

`$XDG_CONFIG_HOME/host-guard/config.json`（預設 `~/.config/host-guard/config.json`，環境變數 `HOST_GUARD_CONFIG` 可改位置）：

```json
{"extra_scan_roots": ["/mnt/raid"], "max_load_cores": 4, "test_memory_limit": "40G",
 "secret_paths": ["~/svc/tokens.ini", "~/vault/"]}
```

- `extra_scan_roots`：再加上要保護的路徑，例如大型或慢速磁碟的掛載點。
- `max_load_cores`：壓力測試最多可用的核心數。
- `test_memory_limit`：被擋時建議的測試記憶體上限，預設 `40G`。
- `secret_paths`：在內建名單之外再擋的設定檔，以 `~/` 或 `/` 開頭，結尾 `/` 表示整個資料夾；改完下一個指令就生效。

檔案不存在或讀不懂時用預設值。

## 安裝與移除 hook

技能檔案安裝不會註冊 hook。比照 suite-gate：先預覽、備份、保留其他 entries，重跑不重複。

```bash
uv run --no-project python <skill>/scripts/host-guard.py install --client claude --preview
uv run --no-project python <skill>/scripts/host-guard.py install --client claude
uv run --no-project python <skill>/scripts/host-guard.py install --client codex --preview
uv run --no-project python <skill>/scripts/host-guard.py install --client codex
```

- 寫入位置：Claude 預設 `$CLAUDE_CONFIG_DIR/settings.json`（沒設時 `~/.claude/settings.json`），可用 `--claude-settings <檔案>` 指定；Codex 預設 `$CODEX_HOME/hooks.json`（沒設時 `~/.codex/hooks.json`），可用 `--codex-home <目錄>` 指定。
- 在 `PreToolUse` 新增獨立 group：Claude 的 matcher 是 `Bash|Grep|Glob|Read|Write|Edit|NotebookEdit`（已安裝舊版時重跑 install 會更新），Codex 是 `Bash` 並帶 `"name": "host-guard"`。寫入前備份為同目錄的 `<檔名>.host-guard-backup-*`。
- `uninstall --client claude|codex` 只移除這筆 hook。
- Claude Code 重啟後在 `/hooks` 確認；Codex 重啟後須在 `/hooks` 信任這個 command。第一次安裝時，已在執行的 Agent 重啟後才生效。之後更新技能時，hook 每次都執行安裝後的最新程式，新的 shell 規則對已在執行的 Agent 立即生效；matcher 寫在 client 設定裡，改了 matcher（例如新加的 Read）要重跑 install，Agent 重啟後才確定生效。
- 使用者在終端機自己打的指令不經 hook。

### Antigravity CLI（agy）

`scripts/agy-hook.py` 把本機給 Claude／Codex 的 hook（host-guard、suite-gate、LAT、hcom-spawn 的三個檢查，有 `~/.agents/hooks/dockerignore-env.py` 時也算）原樣搬到 agy：`run` 把 agy 的事件與工具名（`run_command`→Bash、`write_file`→Write、`edit_file`→Edit、`read_file`→Read 等）轉成 Claude 格式交給原腳本，再把「exit 2＋stderr」或 JSON 回覆轉回 agy 的格式（擋下是 `{"decision":"deny"}`，Stop 要求繼續是 `{"decision":"continue"}`）。腳本出錯、逾時或不存在時一律放行。

```bash
uv run --no-project python <skill>/scripts/agy-hook.py install --preview
uv run --no-project python <skill>/scripts/agy-hook.py install
```

- 寫入 `~/.gemini/config/hooks.json`（`--config-dir` 可改），每個 hook 一個具名項目；不是本工具寫的項目（如 `hcom-lifecycle`）原樣保留，同名但不是本工具寫的會拒絕。寫入前備份為同目錄的 `hooks.json.agy-hook-backup-*`。`uninstall` 只移除本工具寫的項目；在項目上設的 `"enabled": false` 重跑 install 會保留。
- agy 沒有對應事件的不裝：看板問答（PermissionRequest、AskUserQuestion）、Herdr 狀態回報。LAT 的使用者提示改掛 `PreInvocation`（每輪只看第一次）；Stop 只在模型正常結束時跑，使用者中斷不會被要求繼續，恢復用的 SessionStart（compact／resume）agy 沒有對應訊號，不裝；接回對話改由 LAT 在新程序的第一則提示時認出，壓縮則認不出來。
- 新開的 agy session 才會載入。

**登入驗證碼交接**（`captcha-handoff`，只有 agy 有；程式在 `hcom-spawn/scripts/captcha-handoff.py`）：agy 因登入頁的圖形驗證碼停下時，hook 在背景開 Codex 接手，Codex 不能用就改開 Claude。agy 畫面會出現一行「已交給誰、Agent 名稱」，結果由 hcom 送回同一個對話並叫醒 agy；接手者回報後會被關閉。

- 觸發條件：使用者用 hcom 開的 agy、這一輪由使用者輸入開始、回覆提到驗證碼，而且 Decision Model（與 hcom-spawn 的回覆檢查同一把 OpenRouter key 和模型設定）判定是因驗證碼沒做（機率 0.65 以上）。由其他 Agent 派出的、不在 hcom 名單裡的 agy 不觸發。沒有 key、逾時或回覆讀不懂時不轉派，只告訴使用者可以怎麼交給 GPT。
- 判定偶爾會出錯：只是提到驗證碼的回覆仍可能開出一個接手者。這是接受的限制，因為接手者會先確認使用者要不要登入，才開網站或讀帳密。
- 送給模型的只有提到驗證碼的前後各一句。先遮掉有標示的帳密（例如「密碼：」後面的字），英文再只留純字母的一般單字；含數字、符號或中間有大寫的（金額、網址、多數密碼）換成代號。中文照送。所以 agy 若在那幾句重複沒有標示的純字母密碼或中文密語，會送出去；`pass:`、`passcode` 不算標示，後面的純字母密碼也一樣。
- 說明檔不抄對話內容，只給 `conversation` 指令。接手者先用它讀完整段對話，送出登入前再讀一次，判斷使用者最新的話是不是還要登入；是問題、翻譯、取消或不要交接時，不開網站，回報 `NOT-WANTED`。只有使用者打的字算數，而且對話原文照給、不遮蔽：在 agy 裡打過的內容（含密碼）接手者的模型也會讀到。找不到網站、帳號或期間時回報缺什麼，不猜。
- 接手者用 `report` 指令交結果，由程式依對話 ID 找到 agy 目前的名稱再送，並寫明驗證碼是誰讀的。
- 使用者的每則訊息最多交接一次。前一個接手者還開著、或啟動狀況不明時，不會另開，只告訴使用者。
- 單獨停用：在 `hooks.json` 的 `captcha-handoff` 加 `"enabled": false`，重跑 install 會保留。
- 說明檔與紀錄在 `~/.local/state/lat/captcha-handoff/<對話 ID>/`；`log.jsonl` 只記判斷機率與結果，不記內容。
