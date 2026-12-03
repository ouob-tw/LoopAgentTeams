# LAT 看板

LAT 看板的開發者說明：設定變數、各功能的實作細節、錯誤紀錄與測試。怎麼安裝與使用，見[使用說明](../docs/lat-board.md)，那是唯一的使用說明。

看板本身不加密，預設只接受主機自己的連線。要從其他機器使用，放在提供 HTTPS 的反向代理後面，並設定允許來源與信任代理（見[使用說明](../docs/lat-board.md#連線來源與反向代理)）。

## 安裝與使用

安裝、啟動、登入、背景常駐、各功能的操作、自訂樣式與更新，都只寫在[使用說明](../docs/lat-board.md)；本檔每個功能章節的第一行指向使用說明裡對應的章節，下面只放實作細節。

需要 Bun（實測 1.3.14）或 Node 22.17 以上（實測 22.17.0）擇一，以及已安裝的 LAT 技能與它使用的 `uv`、Python。只有 Bun 時，建置、`start`、`password` 都由 Bun 執行；只有 Node 時用 npm 建置，`board` 指令用 `node --experimental-strip-types src/cli.ts`（22.18 以上可省略旗標）。細節見[使用說明](../docs/lat-board.md#需要什麼)。

## 設定

都是環境變數，啟動伺服器與執行主機指令時要一致。

| 變數 | 用途 | 預設 |
| --- | --- | --- |
| `HOST`、`PORT` | 監聽位址與連接埠（也可用 `start` 的 `--host`、`--port`） | `0.0.0.0`、`7100` |
| `LAT_BOARD_ALLOW_LIVE_BUILD` | 設為 `1` 才允許 `bun run build` 輸出到常駐 `lat-board` 服務正在用的 `build/`（手動「建置再重啟」時用：`LAT_BOARD_ALLOW_LIVE_BUILD=1 bun run build && systemctl --user restart lat-board`）。沒設時 `bun run build` 開頭的 `scripts/guard-live-build.mjs` 會在建置前拒絕並提示改用 `bun run build:test` 或 `bash scripts/deploy.sh`；它用 `systemctl --user show lat-board` 找服務的工作目錄，沒有服務或沒有 `systemctl` 就放行，別的資料夾、別的 `LAT_BOARD_BUILD_DIR` 不受影響。測試以 `LAT_BOARD_LIVE_DIR` 代替服務查詢（空字串＝沒有服務），見 `tests/unit/guard-live-build.test.ts` | 未設 |
| `LAT_BOARD_BUILD_DIR` | 建置輸出到哪個目錄、`start` 啟動哪一份建置（相對看板目錄）；`bun run build:test` 設為 `build-test`，讓測試不改寫常駐看板正在用的 `build/` | `build` |
| `LAT_BOARD_LAT_DIR` | LAT 技能目錄 | `~/.agents/skills/lat` |
| `LAT_BOARD_HELPER_COMMAND` | 直接指定輔助工具指令（JSON 字串陣列），看板會在後面加上 `board list` 等參數 | 由技能目錄組出 |
| `LAT_BOARD_STATE_DIR` | 看板自己的狀態目錄（已登入裝置、密碼雜湊、TOTP 金鑰 `totp.json`、passkey 與登記碼雜湊 `passkeys.json`、回報的已讀與封存、用量列樣式 `usage-style.json`、送出紀錄、預先授權寫入紀錄 `preauth-writes.jsonl`、「我說過的話」讀取快取 `my-messages/`（每段對話一個 JSON 檔，可直接刪除））；在 `bun test` 裡建立看板時必須設定，否則直接丟錯 | `$XDG_STATE_HOME/lat/board` |
| `LAT_REPORTS_DIR` | 主控回報紀錄目錄，須與 LAT hook 寫入的位置相同 | `$XDG_STATE_HOME/lat/reports` |
| `LAT_USAGE_DIR` | Claude 主控用量檔的目錄，須與狀態列記錄程式寫入的位置相同（見「用量與快取」） | `$XDG_STATE_HOME/lat/usage` |
| `LAT_BOARD_FALLBACK_SECONDS` | 漏掉檔案變動時，最慢幾秒內補上（從變動到畫面更新）；5 到 60 | `60` |
| `LAT_BOARD_HELPER_TIMEOUT_SECONDS` | 輔助工具多久沒回應就放棄；最多是（上一項 − 1）秒的四分之一（每次讀取會連續用兩次輔助工具） | `15`（保底時限 60 秒時實際最多 14.75） |
| `LAT_BOARD_LOGIN_LOCK_SECONDS` | 同一來源輸錯 5 次（密碼、TOTP 數字、passkey 驗證、登記碼合計）後拒絕登入的秒數 | `60` |
| `LAT_BOARD_ALLOWED_SOURCES` | 可以連到看板的位址（IP 或 CIDR，逗號或空白分隔）；清單外的連線在任何路由之前回 403 | `127.0.0.0/8,::1` |
| `LAT_BOARD_TRUSTED_PROXIES` | 信任的反向代理（同上格式）；只有連線來自它們時才讀 `X-Forwarded-For`、`X-Forwarded-Proto`。adapter-node 的 `ADDRESS_HEADER`、`XFF_DEPTH` 已不再使用 | 無 |
| `LAT_BOARD_URL` | 瀏覽器開看板用的 https 網址（如 `https://lat.ouob.net`）；passkey 只接受這個來源的簽章。不是 https 網址時看板與主機指令都不啟動 | 無（不能用 passkey） |
| `LAT_BOARD_PASSKEY_RP_ID` | passkey 的 RP ID；要是 `LAT_BOARD_URL` 的主機名稱或它所屬的網域，否則不啟動 | `LAT_BOARD_URL` 的主機名稱 |
| `LAT_BOARD_CONFIG_DIR` | 看板的設定目錄，放使用者樣式檔 `user.css` | `$XDG_CONFIG_HOME/lat/board` |
| `LAT_BOARD_INJECT_COMMAND` | 傳話用的輸入指令（JSON 字串陣列），看板會在後面加上 `<HCOM 名稱> <文字> --enter`；文字剛好是 `--help`、`-h`、`--name`、`--go`、`--enter` 這五個之一時，輸入指令會當成自己的選項，所以改分兩次呼叫（第一個字元，再接其餘字元與 `--enter`），輸入框收到的字元不變（這種訊息送出最多慢約 2 秒） | `["hcom","term","inject"]` |
| `LAT_BOARD_INJECT_TIMEOUT_SECONDS` | 輸入指令多久沒結束就放棄 | `15` |
| `LAT_BOARD_HCOM_COMMAND` | hcom 指令（JSON 字串陣列）。新建時看板在後面加上 `<client> --dir <資料夾> --terminal herdr --go --hcom-prompt <第一則訊息>`，喚醒接回時加上 `r <session ID> --terminal herdr --go --hcom-prompt <第一則訊息>`（切換 Codex 模型的接回沒有第一則訊息），兩者之後再接選定的模型與思考強度參數；判斷 client 是否還在（每次讀取資料與喚醒前）、以及查傳話對象目前的名字（每次傳話前）時加上 `list --json`，切換模型與在「Herdr」分頁關閉有接 HCOM 的 Agent 時加上 `kill <HCOM 名稱>`，切換模型停止前加上 `config terminal --info`（查有沒有 `herdr-reuse`，見「接回」一段） | `["hcom"]` |
| `LAT_BOARD_HCOM_TIMEOUT_SECONDS` | hcom 啟動或接回指令多久沒結束就不再等（含 hcom 自己等 client 就緒的時間）；逾時算「仍在啟動」，不算失敗 | `60` |
| `LAT_BOARD_HCOM_LIST_TIMEOUT_SECONDS` | `hcom list --json` 多久沒結束就當成讀不到（此時喚醒不送出，名冊沿用上次的清單）；`hcom kill` 也用這個時間，逾時算「停止結果不明」（關閉 Agent 時算結果不明） | `15` |
| `LAT_BOARD_MODEL_OPTIONS` | 表單提供的模型與思考強度（JSON），例如 `{"codex":{"models":["gpt-6.1-sol"]}}`；只取代有寫到的 client 與清單，其餘用內建清單 | 內建清單 |
| `LAT_BOARD_SCREEN_SECONDS` | 終端分頁開著時多久讀一次畫面 | `0.1` |
| `LAT_BOARD_STATUS_POLL_SECONDS`、`LAT_BOARD_STATUS_WORKING_POLL_SECONDS`、`LAT_BOARD_STATUS_POLL_TIMEOUT_SECONDS`、`LAT_BOARD_STATUS_AFTER_ACTION_SECONDS` | Agent 狀態輕量輪詢（只讀 hcom 與 Herdr 的 Agent 清單）：有頁面連著時的間隔、每次讀取的上限、傳話或中斷後補讀的等待 | `2`、`2`、`4`、`2` |
| `LAT_BOARD_HERDR_COMMAND` | Herdr 指令（JSON 字串陣列），看板會在後面加上 `pane list`、`workspace list`、`workspace create --cwd <專案或所選資料夾> --label <名稱> --no-focus`，以及每次讀取資料時的 `agent list`、`workspace list`、`tab list`，傳話與中斷時的 `agent prompt <窗格> <文字>`、`agent send-keys <窗格> esc`，關閉沒接 HCOM 的 Agent 時的 `pane close <窗格>`，關閉工作區最後一個窗格前的 `tab create --workspace <工作區> --cwd <資料夾> --label CMD --no-focus`，關閉工作區時的 `workspace close <工作區>`，切換模型停止前留位的 `pane split <窗格> --direction right --no-focus`，調整分頁順序與改分頁名稱時的 `tab list --workspace <工作區>`、`tab rename <分頁> <名稱>`（「Herdr」分頁） | `["herdr"]` |
| `LAT_BOARD_HERDR_TIMEOUT_SECONDS` | 每個 Herdr 指令多久沒結束就放棄 | `10` |
| `HERDR_SOCKET_PATH` | Herdr 的連線介面，用於終端分頁讀畫面（`pane.read`，不開程序）、送鍵前查 Agent 清單、CLI 沒有的移動分頁（接回與開新後移到最前面、在「Herdr」分頁調整順序）、移動工作區與切換 Claude 權限前捲到最下方；逾時同上一項 | `$XDG_CONFIG_HOME/herdr/herdr.sock` |
| `LAT_BOARD_LAUNCH_WAIT_SECONDS` | 新建後多久還沒出現綁定，就在新建紀錄提示「已開分頁，但主控尚未啟用」；喚醒接回後多久還沒在 hcom 清單出現，就在送出紀錄提示「接回後仍未出現」 | `180` |
| `LAT_HCOM_PAUSED_DIR` | 暫停通訊紀錄的目錄（絕對路徑；不是絕對路徑時當成沒設），LAT 停住監控與程序回收讀同一個目錄 | `$XDG_STATE_HOME/lat/hcom-paused` |
| `LAT_BOARD_ASKS_DIR` | 看板提問的共用目錄（絕對路徑；不是絕對路徑時當成沒設），hook 與看板讀寫同一個目錄，兩邊要一致 | `$XDG_STATE_HOME/lat/board-asks` |
| `LAT_BOARD_PROPOSALS_DIR` | 任務提案資料夾（絕對路徑；不是絕對路徑時當成沒設），每筆提案一個提案檔與一個結果檔；Agent 的提案指令讀同一個目錄，兩邊要一致 | `$XDG_STATE_HOME/lat/task-proposals` |
| `LAT_BOARD_PROPOSAL_SOCKET` | Agent 送出與撤回提案的本機 socket（絕對路徑），提案指令連同一個 | 任務提案資料夾裡的 `board.sock` |
| `LAT_BOARD_PROPOSAL_ACCEPTOR_COMMAND` | 執行提案接收程式的指令（JSON 字串陣列），看板會在後面加 socket 路徑 | `["uv","run","--no-project","python","<board>/hooks/task-proposal-acceptor.py"]` |
| `LAT_BOARD_ASK_EXECUTION_WAIT_SECONDS` | Codex 回合結束後才允許的權限確認，等看到它執行的最長時間（秒），測試用 | `604800`（7 天） |
| `LAT_BOARD_ASK_OBSERVE_SECONDS` | hook 讀的：看板的權限確認答案送出後，在 Claude 對話紀錄裡等它實際結果的秒數，測試用來縮短 | `60` |
| `LAT_BOARD_ASK_WAIT_SECONDS` | hook 讀的：問完原地等多久（秒），測試用來縮短 | `600` |
| `LAT_BOARD_UNPAUSE_WAIT_SECONDS` | 恢復通訊打入接回指令後，或重新啟動並接回 HCOM 執行 `hcom r` 後，最多等多久它以原名稱與原 session 回到 hcom 清單 | `60` |
| `LAT_BOARD_ASR_URL` | 語音輸入用的語音辨識服務（gohakka-infra）網址，例如 `http://localhost:8025`；看板呼叫它的 `/v1/asr/sync`（`whisper-large-v3-turbo`、`zh`）。沒設定或缺下一項時，按麥克風只會提示未設定 | 不設定 |
| `LAT_BOARD_ASR_TOKEN` | 該服務的 JWT。只留在看板伺服器，不會出現在任何給瀏覽器的回應 | 不設定 |
| `LAT_BOARD_ASR_TIMEOUT_SECONDS` | 語音辨識多久沒回應就放棄 | `60` |
| `LAT_BOARD_UPLOAD_DIR` | 附件存放的資料夾（見「附件」）；資料夾是連結或不屬於看板的帳號時拒絕使用 | `/tmp/lat-board-uploads` |
| `LAT_BOARD_UPLOAD_MAX_MB` | 單一附件的大小上限（MB） | `250` |
| `LAT_BOARD_DEMO_DIR` | `ui-choice-demo` 技能 `demo.py` 的資料夾（看板讀其中的 `site/<名稱>/`，見「示意頁」）；沒設時讀 `~/.agents/demo.json` 的 `data`，讀不到或沒寫就用 demo.py 的預設。資料夾不存在時 `/demo/` 一律 404 | `~/.local/share/demo-publish` |
| `LAT_BOARD_DEMO_URL` | 示意頁專用的 https 網址（只寫來源，例如 `https://demo.example.net`，見「示意頁」）。設了以後看板的 `/demo/<名稱>/` 轉到這個網址，示意頁在那裡以獨立來源提供；必須同時設 `LAT_BOARD_URL`，而且不能和它相同，否則看板不啟動。反向代理要把這個主機名稱也轉給看板，並保留 `Host`（或照 adapter-node 設 `HOST_HEADER`） | 不設定（示意頁留在看板的 `/demo/`，以 sandbox 隔離） |
| `BODY_SIZE_LIMIT` | 伺服器收的請求大小上限（adapter-node 的設定）。約 3 分鐘的錄音會超過預設的 512K，用語音輸入時設成 `2M` | `512K` |
| `LAT_BOARD_TIDY_COMMAND` | 整理長語音用的 Codex app server 指令（JSON 字串陣列），每次整理啟動一個、以標準輸入輸出溝通，用完即結束；模型固定為 `gpt-6-luna`、思考強度 `low`。預設指令關掉 apps、hooks、memories、plugins、skills 說明與各種工具（`config.ts` 的 `TEXT_ONLY_CODEX`），自訂時照用所設的值、不會自動補上 | `["codex","app-server","-c","features.apps=false",…]` |
| `LAT_BOARD_TIDY_TIMEOUT_SECONDS` | Codex（luna 額度用完時是 Haiku）整理多久沒完成就改放原始辨識文字並提示 | `30` |
| `LAT_BOARD_TRANSLATE_COMMAND` | 翻譯對話紀錄英文回覆用的 Codex app server 指令（JSON 字串陣列），每段翻譯啟動一個、用完即結束；模型固定為 `gpt-6-luna`、思考強度 `low`（見「對話翻譯」）；預設指令與自訂時的做法同上 | 同上 |
| `LAT_BOARD_HAIKU_COMMAND` | luna 額度用完時代替 Codex 翻譯與整理語音的 Claude CLI 指令（JSON 字串陣列），每次啟動一個、跑一回合就結束；看板在後面加上 `--system-prompt <提示>`，文字從標準輸入送進去，讀它最後印出的 JSON 的 `result`。預設是 Haiku（`claude-haiku-5-5`）的純文字回合：`--safe-mode`（不載入 CLAUDE.md、skills、plugins、hooks 與 MCP）、`--tools ""`（不開工具）、`--strict-mcp-config`、`--disable-slash-commands`、`--no-session-persistence`、`--output-format json`（`config.ts` 的 `TEXT_ONLY_CLAUDE`）；自訂時照用所設的值、不會自動補上。逾時沿用 `LAT_BOARD_TRANSLATE_TIMEOUT_SECONDS` 與 `LAT_BOARD_TIDY_TIMEOUT_SECONDS`（見「對話翻譯」的 Haiku 備援） | `["claude","-p","--model","claude-haiku-5-5","--safe-mode",…]` |
| `LAT_BOARD_SKILLS_COMMAND` | 列出 Codex 在某資料夾能用的 skill 時啟動的 Codex app server 指令（JSON 字串陣列），以 `skills/list` 詢問，用完即結束（見「傳話給主控」的 skill 名稱提示）；未設定時先用 PATH 上的 Codex，找不到才用可執行的 `~/.bun/bin/codex`，背景服務也能讀取同一份技能 | `["codex","app-server"]` |
| `LAT_BOARD_SKILLS_TIMEOUT_SECONDS` | 等 Codex 回 skill 清單多久，逾時就不提示 | `15` |
| `LAT_BOARD_TRANSLATE_TIMEOUT_SECONDS` | 一段翻譯（Codex，或 luna 額度用完時的 Haiku）多久沒完成就算失敗，該段留著原文並小字註明 | `60` |
| `LAT_BOARD_TRANSLATE_CONCURRENCY` | 同時最多幾個 Codex 在翻譯，其餘排隊；所有頁面共用 | `3` |
| `LAT_BOARD_TRANSLATE_KEEP_DAYS` | 存下的譯文多久沒用到就清掉 | `30` |
| `LAT_BOARD_CSWAP_COMMAND` | claude-swap 指令（JSON 字串陣列），「額度」分頁讀 Claude 帳號時在後面加上 `list --json --cached-only`（只讀 claude-swap 自己的檔案，不連網、不刷新登入）；看板不會執行其他 cswap 指令 | `["cswap"]` |
| `LAT_BOARD_CSWAP_TIMEOUT_SECONDS` | 上一項多久沒結束就放棄 | `10` |
| `LAT_BOARD_CPA_URL` | CPA（CLIProxyAPI）管理介面的位址，例如 `http://127.0.0.1:8317`；「額度」分頁的 Codex 帳號從這裡讀（v8 的 `credentials` 與 `requests/api-call`），額度已恢復卻還在冷卻的帳號也從這裡解除（`routing/cooldown/reset`，見「額度分頁：解除過期的冷卻」），翻譯與語音整理遇到 429 時也從這裡確認是不是額度用完（見「對話翻譯」）。沒設定時 Codex 那組寫「CPA 未設定」，遇到 429 不會改用 Haiku | 不設定 |
| `LAT_BOARD_CPA_MANAGEMENT_KEY_FILE` | 只放 CPA 管理金鑰一行的檔案，權限 600、放在 repo 之外；看板只把這把金鑰送給 CPA，不讀帳號憑證。CPA 跑在 Docker 等不算本機連線的環境時，要在 CPA 設定開啟遠端管理（`management.allow-remote`，舊版設定叫 `remote-management.allow-remote`），否則寫「CPA 未開放遠端管理」。金鑰被拒後不再重送同一把，改好檔案內容才再試（CPA 連續 5 次拒絕會封鎖來源約 30 分鐘） | 不設定 |
| `LAT_BOARD_COOKIE_NAME` | 登入 cookie 的名稱；同一個主機名稱下要並存的第二個看板（例如示意看板）才需要改 | `lat_board_device` |
| `LAT_BOARD_QUOTA_SECONDS` | 「額度」分頁的資料多久讀一次，所有瀏覽器共用 | `30` |
| `LAT_BOARD_PROC_ROOT` | 「資源」分頁讀主機程序、記憶體與掛載點的資料夾；只有測試會改成假的 `/proc` | `/proc` |
| `LAT_BOARD_PD_COMMAND` | pd 指令（JSON 字串陣列），看板只會在後面加上 `pending --json`（讀待核准請求）、`deny <編號>`（拒絕），或 passkey 轉送的 `passkey challenge <編號>`、`passkey approve <編號>`（簽章從標準輸入給）；不會執行要確認碼的 pd 指令。正式環境指向以 pdclient 群組執行 pd 的包裝指令 | `["pd"]` |
| `LAT_BOARD_PD_TIMEOUT_SECONDS` | 上一項多久沒結束就放棄 | `5` |
| `LAT_BOARD_PD_SECONDS` | pd 待核准請求多久讀一次，所有瀏覽器共用 | `5` |
| `LAT_BOARD_AUTOMATION_TICK_SECONDS` | 「自動化」排程多久檢查一次（到點的任務、結束的期別、執行上限）；測試用較短的值 | `60` |
| `LAT_BOARD_EVENT_AWAY_CLOSE_SECONDS` | 主控執行「為事件任務暫停並關閉自己」後，看板回覆完隔多久關掉它；測試用較短的值 | `3` |
| `LAT_BOARD_AUTOMATION_AGENT_POLL_SECONDS` | 執行中的 Agent 任務多久看一次（hcom 清單、最後一則回覆、Codex 畫面）；測試用較短的值 | `10` |
| `LAT_BOARD_PUSH_TEST_ORIGIN` | 只給測試用：把這個來源（例如 `http://127.0.0.1:9000`）也當成推播服務，測試用假的推播端點；正式環境不設 | 無 |

`XDG_STATE_HOME` 未設定時是 `~/.local/state`，`XDG_CONFIG_HOME` 未設定時是 `~/.config`。

## 登入

設定、變更、忘記密碼，TOTP 的設定、更換、清除與手機遺失，以及輸錯的限制，見[使用說明](../docs/lat-board.md#登入)。實作上：

- `bun run board password` 在終端機輸入時不回顯；標準輸入不是終端機時，改讀前兩行（測試用這個方式）。
- 密碼以 scrypt（N=2^15、r=8、p=1，16 位元組隨機鹽）雜湊後存在狀態目錄的 `password.json`，權限 600，不存明文。伺服器每次登入都重讀這個檔，所以變更立即生效。
- 兩步登入（`src/lib/server/login-steps.ts`）：`POST /api/login`（`password`）先確認主機設了第二步（`secondSteps`，有登記的 passkey 與設好的 TOTP；都沒有就回 409 `no_second_step`，在比對密碼之前，所以不透露密碼對不對），密碼對了只發第二步的 cookie（`<登入 cookie 名稱>_step`，HttpOnly、SameSite=Strict、`Path=/api/login`、5 分鐘，HTTPS 時加 `Secure`），回 `{secondStep: ["passkey", "totp"], secondsLeft: 300}`（只列設好的）；開著的第二步只存在記憶體（token 的雜湊與到期時間），重啟就要重輸密碼。`POST /api/login/totp`（`code`）在第二步開著時比對數字，對了才在 `devices.json` 登記裝置（帶 `secondStep: "totp"`）並發 30 天的登入 cookie，同時刪掉第二步的 cookie。第二步沒開或已過 5 分鐘回 401 `second_step_expired`，不算一次嘗試。
- 登出（設定標題列「關閉」左邊，`Settings.svelte`）：`DELETE /api/device`（JSON body）以 `revokeDevice` 刪掉這台裝置，和 `board revoke` 相同，再以 `clearDeviceCookie`（`auth.ts`，與設定 cookie 時同樣的屬性）清掉登入 cookie；頁面成功後 `location.replace('/login')`，所以按上一頁不會回到看板。同一台的其他分頁與事件串流在 `devices.json` 改變時收到 `unpaired`。跨站送來的表單、純文字或沒有內容類型的請求由 SvelteKit 的來源檢查回 403；登入 cookie 是 SameSite=Strict，跨站的 JSON 請求也帶不到它。測試裝置可以登出（`TEST_DEVICE_RULES` 裡是 `open`）。
- TOTP（`src/lib/server/totp.ts`，RFC 6238：HMAC-SHA1、6 位數、30 秒，接受前後各一步）：金鑰（20 位元組，base32）存在 `totp.json`，權限 600，伺服器每次比對都重讀，所以更換與清除立即生效。檔案另記最後一次登入用掉的那一步（`lastStep`），同一組或更早的數字不能再用。比對到寫回、主機指令的設定與清除，都持有狀態目錄的鎖（`devices.ts` 的 `withLock`，伺服器與主機指令共用），所以兩個登入不會用掉同一組，比對中的登入也不會把剛被清除或更換的舊金鑰寫回去。檔案讀不懂時的錯誤訊息不引用檔案內容。`board totp` 用 `uqr` 在終端機畫 QR code，輸入一次數字（3 次機會）確認後才寫檔，確認用的那組數字也記成用掉。
- passkey（`src/lib/server/passkeys.ts` 存檔、`webauthn.ts` 以 `@simplewebauthn/server` 產生與驗證）：看板自己登記、自己驗證，與 pd 的 passkey 無關。`passkeys.json`（權限 600）存每把的短 ID、credential ID、COSE 公鑰、簽章計數器、transports、登記時的 User-Agent、登記與最後使用時間，另存目前唯一有效的登記碼雜湊與到期時間；每次改寫都持有 `withLock`。`config.ts` 的 `passkeySite` 從 `LAT_BOARD_URL` 算出唯一接受的來源（origin）與 RP ID。
  - 登入：第二步開著時 `POST /api/login/passkey/options` 對所有已登記的 passkey 產生挑戰值（`allowCredentials`、`userVerification: preferred`），記在這個瀏覽器開著的第二步上（再要一次就換新的）；不算嘗試。`POST /api/login/passkey`（`{response}`）先取走挑戰值（只能回答一次），找出 credential、驗證來源、RP ID、挑戰值與簽章，再在鎖內寫回計數器（有計數器的驗證器必須變大；期間被刪掉的 passkey 不放行）。通過才 `succeeded` 並 `finishLogin(…, 'passkey')`；任何驗證失敗都 `failed`，回 401 `passkey_failed`。
  - 登記：`board passkey code` 產生 10 碼登記碼（不易混淆的大寫字母與數字，顯示成 `XXXXX-XXXXX`，比對時不分大小寫、忽略空白與連字號），只存雜湊，10 分鐘有效，新的一組取代舊的。`POST /api/login/enroll/options`（`password`、`code`）兩者都對才回 `{options, enrollment}`：`options` 帶已登記的 `excludeCredentials`，每把 passkey 一個隨機 user handle（同一個裝置登記第二把不會蓋掉第一把）；`enrollment` 是只存在記憶體、5 分鐘、只能用一次的 token。密碼或登記碼錯都 `failed`（401 `wrong_password`／`wrong_enroll_code`），都對時 `refund`（登記不是登入，不清計數）。`POST /api/login/enroll`（`{enrollment, response}`）驗證新 passkey（來源、RP ID、挑戰值），在鎖內確認登記碼還有效才存檔並用掉登記碼；驗證失敗 `failed`，登記碼期間失效回 401 `wrong_enroll_code`，token 不存在或逾時回 401 `enroll_expired`（不算嘗試）。登記不發登入 cookie。
  - 免密碼登入：`POST /api/login/passwordless/options`（不必登入、不必先輸密碼）對所有已登記的 passkey 產生挑戰值（`allowCredentials` 列出全部，所以之前登記、驗證器不當成可探索憑證的 passkey 也能用；`userVerification: required`），挑戰值只存在記憶體（2 分鐘，最多 1000 個，滿了丟最舊的）；不算嘗試。`POST /api/login/passwordless`（`{response}`）驗證來源、RP ID、挑戰值（只能用一次）、簽章與使用者驗證（UV 旗標必須有），再在鎖內寫回計數器；通過才 `succeeded` 並 `finishLogin(…, 'passkey')`，任何失敗都 `failed`（401 `passkey_failed`）。新登記的 passkey（兩種登記方式）都要求 `userVerification: required`、`residentKey: preferred`。
  - 設定頁（`src/lib/components/PasskeySettings.svelte`，放在設定的帳號與分享）：`GET /api/passkeys` 回 `{origin, passkeys: [{id, label, createdAt, lastUsedAt}]}`（不給 credential ID 與公鑰）；`POST /api/passkeys/options` 回 `{options, enrollment}`，`enrollment` token 綁定發起的裝置 ID（記憶體、5 分鐘、只能用一次）；`POST /api/passkeys`（`{enrollment, response}`）只接受同一台裝置、經 HTTPS，驗證後 `addDevicePasskey` 存檔（不需要也不用掉登記碼），驗證失敗回 400 `passkey_failed`、token 不對或逾時回 410 `enroll_expired`（都不算登入嘗試；不用 401，頁面會把 401 當成已登出而重新載入）；`DELETE /api/passkeys/<id>` 刪除（找不到回 404）。這三個寫入端點對測試裝置是 `deny`（403）。頁面以 `passkeyBlocked`（`src/lib/board/passkey-here.ts`，登入頁共用）判斷這一頁能不能用 passkey，不能時只顯示原因、不顯示「新增 passkey」；名稱由登記時的 User-Agent 推出系統與瀏覽器（`passkey-name.ts`）；刪除要先按垃圾桶再按「確認刪除」。登記碼的 token 不能在 `/api/passkeys` 用，設定頁的 token 也不能在 `/api/login/enroll` 用。
  - 沒設 `LAT_BOARD_URL`，或請求不是經信任代理的 HTTPS（`locals.https`）時，所有 options 端點與設定頁的登記回 409 `passkey_unavailable`，不算嘗試；http 頁面簽出的來源也對不上 `LAT_BOARD_URL`。`board passkey list`／`delete <ID>` 列出與刪除。
  - 登入頁：`+page.server.ts` 回傳密碼、TOTP、passkey 的設定狀態與 `passkeyOrigin`；頁面在瀏覽器裡確認是安全網頁、`location.origin` 等於 `passkeyOrigin` 且有 WebAuthn（`passkeyBlocked`），有登記的 passkey 時在密碼上方顯示「用 passkey 登入」（免密碼，`@simplewebauthn/browser`）。改輸密碼時第二步預設 TOTP（沒設 TOTP 才預設 passkey），並提供「改用驗證碼」「改用 passkey」切換；不能用 passkey 時在第一步與第二步顯示原因，只有 passkey 沒有 TOTP 時在第一步就只顯示原因。沒設 TOTP 也沒有 passkey 時，「改為登記 passkey」切到登記表單（密碼、登記碼），成功後重讀設定回到登入；有任一種第二道驗證後登入頁不再提供登記，改在設定裡新增。登入頁與 `/login/test` 的主機指令提示只寫「主機的看板資料夾（board/）」加 `bun run board …`（`src/lib/host-command.ts`），登入前送出的頁面、資料與錯誤都不帶看板的絕對路徑。
- 登入成功就在 `devices.json` 登記一台裝置，瀏覽器拿到 30 天的 HttpOnly cookie；經信任代理的 HTTPS 請求另加 `Secure`。沒有 `lastSeenAt` 時以 `pairedAt` 代替。
- 期限在 `devices.ts` 的 `expired`：沒有 `secondStep` 的密碼登入（兩步登入以前留下的，含配對碼版本的）一律失效，這就是上線時舊裝置作廢的做法，不改寫 `devices.json`；測試裝置沒有這個欄位也不受影響。密碼登入在 `pairedAt` 起 30 天、或 `lastSeenAt` 起 7 天後失效；測試裝置只看自己的 `expiresAt`。`hooks.server.ts` 每個已登入請求呼叫 `markSeen`：伺服器在記憶體記下確切時間（`findDevice` 取檔案與記憶體較晚者），檔案每台每分鐘最多寫一次；收到 SIGTERM／SIGINT 正常停止時 `saveSeen` 把還沒寫的寫進去，所以只有當掉或被強制結束時閒置期限最多早 1 分鐘到。失效的裝置 `findDevice` 回 null，與撤銷相同：API 401、頁面轉 `/login`、事件串流在下一次心跳收到 `unpaired`；`devices` 指令標「登入已失效」，不刪除。
- 連續輸錯的計數依 `locals.clientAddress`（見「連線來源」），兩步共用同一個 `LoginLimit`（`loginLimit`）：密碼錯、數字錯、passkey 驗證失敗、登記時密碼或登記碼錯都呼叫 `failed`；只有第二步或免密碼 passkey 通過、要發登入 cookie 時呼叫 `succeeded` 清除計數；密碼對時用 `refund` 結束該次嘗試，不加也不清。失敗次數與鎖定到期時間存在狀態目錄的 `login-limit.json`（權限 600），重啟後讀回；還在檢查中的嘗試只在記憶體。每次鎖定開始寫一行 `login_locked`，每次嘗試另寫一行登入紀錄（見「錯誤紀錄」的登入紀錄）。請求中的 `password` 與 `code` 不會出現在服務紀錄（`redact.ts`）。
- 登入畫面（`/login`、`/login/test`）與 `/api/login`、`/api/login/totp`、`/api/login/passkey`、`/api/login/passkey/options`、`/api/login/enroll`、`/api/login/enroll/options`、`/api/login/passwordless`、`/api/login/passwordless/options`、`/api/login/passkey-error`、`/api/login/test` 之外的路徑都要登入；`/api/*` 與事件串流未登入時回 401，其他頁面轉到 `/login`。例外是從外部打開的頁面（`Sec-Fetch-Mode: navigate` 且有 `Sec-Fetch-Site` 但不是 `same-origin`，例如從主畫面打開安裝好的 App）：登入 cookie 是 `SameSite=Strict`，這種請求不會帶上，所以回一個 200、`no-store`、不含資料的小頁，由頁面本身以 `location.replace` 重新載入自己的完整網址（去掉 `#` 之後的部分；只用路徑的話 `//host/…` 會被當成別的網站）；重新載入是同源請求，有 cookie 就進面板，仍沒有才轉 `/login`，最多多一跳。
- 測試：`tests/unit/totp.test.ts`（RFC 6238 附錄 B 的數值、前後一步、用過的數字、檔案權限、更換與清除）、`tests/server/totp-login.test.ts`（數字錯不登入、沒有第二步不檢查、反覆「密碼對、數字錯」被鎖且跨重啟、只有完整登入才歸零、5 分鐘逾時、同一組數字只登入一次、`board totp` 的確認／更換／清除、沒設 TOTP 時無法登入而測試用登入照常）、`tests/server/login.test.ts`（只答對密碼拿不到登入 cookie、升級前的裝置須重新登入）、`tests/browser/totp-login-page.test.ts`（真瀏覽器走完兩步、錯誤與逾時、沒設定時的提示，1280 與 390 寬）、`tests/server/passkey-login.test.ts`（以 `tests/soft-passkey.ts` 的軟體驗證器：沒有登記碼或密碼錯不能登記、登記碼 10 分鐘失效與只用一次、新碼取代舊碼、多把各自登入、只有 passkey 也能登入、重送的簽章被拒、失敗計入鎖定且只有完整登入歸零、刪除後不能登入、5 分鐘逾時、http 下不能登記也不能用、沒設網址時只能用 TOTP、網址不是 https 或 RP ID 不合時主機指令不啟動）、`tests/browser/passkey-login-page.test.ts`（Chrome 虛擬 WebAuthn 驗證器，以 `--host-resolver-rules` 把 lat.ouob.net 指到本機，經 `tests/https-proxy.ts` 的 TLS 代理（openssl 臨時自簽憑證、`--ignore-certificate-errors`）以 https 開：用登記碼登記、密碼後第二步預設驗證碼並可改用 passkey，以及用 http 開時的說明與 TOTP 登入，1280 與 390 寬）、`tests/server/passkey-settings.test.ts`（設定頁不需登記碼就能登記、主機列得到、免密碼登入只接受有 UV 的簽章、重送與捏造的挑戰值被拒、失敗計入鎖定且只有登入歸零、刪除後不能登入、token 只能由發起的裝置用且不能換到登記碼端點、http 下都不行、測試裝置 403、沒設網址時不能用）、`tests/browser/passkey-settings-page.test.ts`（設定頁新增 passkey → 清掉登入 Cookie → 用 passkey 免密碼登入，http 開時設定頁與登入頁只說原因，刪除要確認，1280 與 390 寬，含深色）、`tests/unit/passkey-name.test.ts`；`tests/harness.ts` 的 fixture 預設設好 `TOTP_SECRET`，`login()` 一次走完兩步。

## 連線來源

設定見[使用說明](../docs/lat-board.md#連線來源與反向代理)，規則見 [ADR 0013](../docs/adr/0013-board-trusted-proxy.md)。實作上：

- 建置後的伺服器：`src/instrumentation.server.ts`（SvelteKit 的伺服器 instrumentation，在其他程式載入前執行）以 `connection-guard.ts` 的 `guardServers` 包住 `http.createServer`，adapter-node 建立的伺服器每個請求先經 `guardConnection`：連線位址取自 socket（`ADDRESS_HEADER` 改不了它），不在 `LAT_BOARD_ALLOWED_SOURCES` 就回 403 純文字 `Forbidden`、寫一行 `source_refused`（`peer`）；否則先以 `setHeader` 放上安全標頭再交給 adapter-node。所以建置的靜態檔（`/_app/immutable/*`、圖示、`pd-sw.js`）與 SvelteKit 自己產生的錯誤頁也一樣被擋、帶標頭。
- `hooks.server.ts` 的 `handle` 再做一次同樣的來源判斷（`platform.req.socket.remoteAddress`，`vite dev` 沒有時用 `getClientAddress()`）：`vite dev` 不經上面的包裝，靠這裡擋。
- `client-address.ts`：`::ffff:a.b.c.d` 當成 IPv4；`clientAddress` 只在連線位址是信任代理時讀 `X-Forwarded-For`，由右往左取第一個非信任代理的位址，全是信任代理時取最左邊的，任何一項不是 IP 就整串不用、改用連線位址；`viaHttps` 只在連線位址是信任代理且 `X-Forwarded-Proto` 為 `https` 時成立。結果放在 `locals.clientAddress`、`locals.https`。`event.url` 的協定不採用（adapter-node 沒設 `PROTOCOL_HEADER` 時一律當 https）。
- 安全標頭的內容在 `security-headers.ts`。SvelteKit 寫出的同名標頭會蓋掉先放的，所以 `handle` 也以 `secured` 加在它回傳的每個回應上（含 401、303、403）：`Content-Security-Policy: frame-ancestors 'none'; object-src 'none'; base-uri 'self'`（附件原本的 `sandbox` 保留在前面）、`X-Frame-Options: DENY`、`X-Content-Type-Options: nosniff`、`Referrer-Policy: same-origin`；`locals.https` 時加 `Strict-Transport-Security: max-age=31536000`。示意網址的回應例外：框架改成只允許同網域（`frame-ancestors 'self'`、`X-Frame-Options: SAMEORIGIN`），示意頁才能嵌入自己的其他頁面。原本 `redirect()` 拋出的轉址改成直接回傳 303，才拿得到這些標頭。
- 測試：`tests/unit/client-address.test.ts`（清單、由右往左、格式錯誤、HTTPS 判斷）、`tests/server/connection.test.ts`（以 `curl --interface` 從 127.0.0.2、127.0.0.3 連入：頁面與靜態檔都被拒、靜態檔與錯誤頁的標頭、代理後的鎖定與紀錄、偽造標頭、`Secure`、`SameSite=Strict` 與 HSTS、從外部打開時的重新載入頁、重啟後鎖定、假時鐘的 30 天與 7 天）、`tests/browser/outside-open.test.ts`（真 Chrome 從其他網站的連結打開：已登入多載入一次就進面板，未登入多一頁就到登入畫面）、`tests/unit/login-limit.test.ts`（存檔）、`tests/unit/device-expiry.test.ts`。

## 測試用登入

怎麼發、測試裝置能做什麼，見[使用說明](../docs/lat-board.md#測試用登入)。實作上：

- `test-login` 在 `devices.json` 先登記一台沒有 token 的裝置，帶 `test`（標籤、到期時間、`owned`、一次性登入碼的雜湊）。登入碼放在網址的 `#` 後面，瀏覽器不會把它送到伺服器的紀錄或連結預覽；`/login/test` 頁面按下按鈕才 POST 到 `/api/login/test`，換到 token 並清掉登入碼的雜湊，所以只能用一次。cookie 的期限是剩下的時間。
- `findDevice` 依看板時鐘判斷到期：過期的測試裝置等同沒登入（401、頁面轉到登入畫面），事件串流在下一次心跳時收到 `unpaired`。頁面也在到期時間自己重新載入。
- 權限在 `hooks.server.ts` 檢查，路由還沒執行就擋下：測試裝置的每個非讀取請求都要在 `src/lib/server/test-device.ts` 的 `TEST_DEVICE_RULES` 裡有分類（`open`、`deny`、body 的 `session`／`controllerId` 要是自己的、`tab` 要整個分頁都是自己的 Agent）；沒列到的一律 403。`tests/server/test-login.test.ts` 掃描 `src/routes` 所有 POST／PUT／PATCH／DELETE，和這份清單不一致就失敗，並逐一對別人的 Agent 發請求確認是 403。
- 「自己的」以 session ID 判斷，記在裝置的 `owned`：測試裝置發起的啟動（新建主控或開新 Agent），在 Agent 出現在 Herdr 後把它的 session ID 加進去（Herdr 還不知道 session 時，在等候期限內再讀那個新開的窗格）。分頁名稱、窗格位置、HCOM 名稱都不算數；沒記到 session 的 Agent 就不能操作。
- 送出紀錄：測試裝置的請求執行時（`acting.ts`），寫入的每一行都帶 `testDevice: { id, label }`；Agent 的操作紀錄分頁在那一行顯示標籤。
- 頁面從 `/api/device` 讀 `owned`（每次新快照後重讀），只用來停用按鈕；真正的判斷在伺服器。

## 待辦

使用方式見[使用說明](../docs/lat-board.md#待辦與已處理)。實作上：

- 待辦只列啟用中主控還沒被記錄的待決題，以及所有主控未讀的交付（`DONE`）與舊的求助（`HELP`）回報；其他回報只更新名冊上的目前階段。已讀與已封存的回報、答過的題目在「已處理」。

- 在待辦或主控頁的「回報」分頁點一筆未讀回報（電腦與手機相同），就立刻送出標為已讀（`readOnClick`，`src/routes/+page.svelte`），列表在下一份看板資料到時拿掉它，不再留著；已讀狀態所有已登入裝置共用。點開的那張卡之後也照下面的規則計時：在上面按「標為未讀」後，它要先捲出畫面再回來才重新計時。
- 主控對話紀錄裡的未讀回報（Herdr 頁的交付卡與其他頁標成回報的文字，都帶 `data-report-key`）由 `src/lib/board/seen-reports.ts` 計時：頁面可見、在捲動框與視窗內露出至少一半（比可見高度高時，露出可見高度的一半）連續 6 秒，就呼叫標為已讀。捲出、頁面隱藏或離開主控頁即歸零；每張各自計時。卡片在畫面上時從已讀變回未讀（按「標為未讀」或別的裝置改），在它捲出畫面前不再計時。測試裝置不計時。
- 回報不論已讀未讀，一律自發出（`time`）起滿 7 天封存，已讀不會讓它更早或更晚封存。封存後仍在「已處理」開啟全文，但點開不改變已讀狀態、沒有「標為未讀」，也不能移回待辦，沒有手動封存。
- 「已處理」是一份新到舊的清單：已讀的回報、封存的回報與答過的題目，依處理的時間排：回報是標為已讀的時間（未讀就封存的用發出時間）、題目是答覆被記錄的時間；只列發出或提問（沒有提問時間時用記錄時間）未滿 30 天的，旁邊的數字也只算這些。`GET /api/archive`（要登入）一次回傳 50 筆（`items`），附下一頁的游標 `before`；帶 `?before=<游標>` 取更早的一頁，頁與頁之間不重複也不漏，最後一頁的 `before` 為 null，格式不對的游標回 400。清單捲到底自動載入下一頁，底部也有「載入更早」按鈕；載入失敗後只用按鈕重試。看板資料更新時重讀最新一頁，接在已載入的較早頁面上；新增的超過一頁時，往下多讀幾頁直到接上。最新一頁讀不出來時顯示「再試一次」按鈕，不會自動重試。
- 答過的題目來自問題檔與它的封存檔（`questions-<名稱>-archive.md`），每次讀取資料時由輔助工具的 `board answered` 讀出：同一題號取最新的一段，已記錄且有答覆的才算。讀的是綁定中主控的問題檔，以及每個不在綁定裡、有回報檔的 session 依它最後回報的工作區與名稱，由輔助工具找出的問題檔（已停用 LAT 的主控也找得到，看板不自己拼檔名）。題目歸給提問訊息所屬的 session；找不到提問的回報時歸給 `recorded_at` 之後最先回報的 session（記錄答覆時持有這題的主控，所以記錄前後是同一張卡片），沒有時歸給綁定該檔的主控，再不然歸給最後回報的 session。檔案讀不出來時以浮動通知顯示原因。`GET /api/answered?controller=<ID>`（要登入）回傳一個主控答過的題目，供對話紀錄顯示卡片。
- 發出滿 30 天的回報在看板上等於不存在：待辦、已處理與它的數字都不列，也不會再被標為已讀或封存。看板每次讀取資料、推送畫面之後（不拖慢這次讀取，同時只跑一個），找出最新一筆有效紀錄已發出滿 30 天的回報檔，先從已讀與封存狀態清掉這些 session 的項目並存檔，再呼叫輔助工具的 `board prune-reports`（傳入回報目錄、看板自己的時間與這些 session ID）刪檔，同名的職責檔（`<session-id>.duty.json`）一起刪；狀態檔讀不出來或存不進去時這次不刪，存不進去時另以浮動通知顯示原因。所以同一 session 之後再寫回報時從頭編號，不會沿用舊的已讀或封存狀態。輔助工具只看傳入的 session，在 hook 追加回報用的同一把鎖內再確認一次才刪，鎖被佔用就留到下次，鎖檔一律不刪；沒有任何有效紀錄的回報檔不刪。刪除直接移除檔案，救不回來。個別檔案讀不出來或刪不掉時不影響其他檔案；這些失敗與輔助工具本身的失敗都以浮動通知顯示原因，下次讀取再試。
- `POST /api/inbox/read` 與 `POST /api/inbox/unread`（`key`）標為已讀或未讀，都要登入，寫入同一份已讀狀態檔。找不到的回報回 404，已封存的回 409。看板資料（`inbox`）仍帶著未封存的已讀回報，由頁面決定待辦列哪些，「待決／未讀」的數字照舊。
- 名冊依狀態分組（等你、進行中、已交付、閒置、已關閉），組內依最新回報時間新到舊，沒有回報的在組尾，再依專案、名稱、ID；排序在伺服器（`src/lib/server/model.ts`）。閒置或已關閉、最後回報超過 1 天（或沒有回報）的由頁面收進名冊最後的「閒置／已關閉 N ›」彈出框，依 3 天內、1 週內、更早分段（`src/lib/board/roster.ts`）。彈出框寬畫面時盡量與按鈕對齊（按鈕在畫面上半部對齊頂端、下半部對齊底部），位置一律夾在畫面上下各 1rem 之內，內容比可用高度高時在框內捲動；視窗大小改變時，開著的彈出框依同樣規則重新定位。
- 看板每次讀取資料（檔案變動、保底重讀、手動重新整理、載入頁面）都讀一次 `hcom list --json`，不在工作的主控依 session ID 在不在清單上分兩種（`types.ts` 的 `isInactive`）：
  - 閒置：不在面板綁定裡（LAT 已停用）、session ID 在清單上。
  - 已關閉：session ID 不在清單上，不論還有沒有面板綁定。
- 閒置與已關閉的處理方式相同：只要還有未封存的回報（已讀的也算）就留在名冊上，全部封存後才消失；待決題不列入待辦也不能作答（伺服器同樣拒絕），傳話改走喚醒（伺服器拒絕直接打進輸入框）。對有綁定的主控作答、重送通知或傳話時，上次讀到的資料說它已關閉，伺服器會先重讀一次，仍是已關閉才以「已關閉」拒絕（`closed-now.ts`）。作答與重送通知重讀後若不再是已關閉，會再列一次綁定：那次重讀的資料和這次清單都要有它，清單讀不到就拒絕（`answer.ts` 的 `boundNow`），因為輔助工具寫入答案前不會檢查綁定。最後一次清單到寫入之間，綁定仍可能消失。回報檔刪除後就不會再出現，也無法從看板喚醒。有綁定的主控之後又出現在清單上就恢復為啟用中；面板綁定不會被修改。
- 為事件任務關閉的主控（#783）：有「事件等待」紀錄，且 client 已不在 hcom 清單上。判斷只在 `model.ts` 的 `eventWaitOf`：快照把結果放在主控與「已關閉」清單的 `eventWait`，頁面只看這個欄位。狀態是 `closed`，但待決題照列、可以作答（`takesAnswers`），不送喚醒（`needsWake`），名冊不收起。答覆通知不到時標 `readOnReturn`，不標通知失敗。面板輔助工具會當下就把答案記錄成 `recorded`，所以卡片上的「它回來後才會讀到」只看快照的 `readOnReturnKeys`（`model.ts`）：主控為事件任務關閉時，已送出、還沒記錄的題目都算；已記錄的要三項都成立才算：hcom 有這次等待的停止事件（時間不早於「事件等待」的 `paused_at`）、`recorded_at` 不早於停止時間（`recorded_at` 只到秒，同一秒內可能不算）、題目檔的 `notification_pending` 是 true。只看 `paused_at` 不夠，因為主控寫下紀錄後還會執行幾秒。`notification_pending` 整個題目檔共用，看不出是哪一題沒送達。這次讀不到停止事件或 hcom 清單（不沿用上次的結果）、停止事件超過 7 天，或主控沒有面板綁定時，已記錄的題目就不算；輕量輪詢看到主控回來就丟掉它的停止時間，讀不到 hcom 清單就全部丟掉，到下次完整讀取才有。伺服器在傳話、終端分頁的按鍵與中斷、喚醒、接回、切換模型（含繼續切換）、暫停與恢復通訊前，重讀清單與紀錄再判斷（`event-wait.ts`），成立就回 409，不動紀錄；執行 `hcom r` 前最後再看一次紀錄，中間沒有任何等待。切換模型自己停掉的 client 不算為事件任務關閉，照樣接回。紀錄還在但 client 仍在執行時，只拒絕暫停通訊（會蓋掉紀錄）。事件任務的接回與傳話、喚醒、切換共用同一個主控的佇列，同時喚醒不會開出第二個。「事件等待」不算暫停通訊（`ordinaryPauses`）。紀錄新增或移除時，看板會馬上重讀。
- hcom 清單讀不到（逾時、結束碼非 0、格式不符）時，以讀取錯誤的浮動通知顯示原因，並沿用上一次讀到的清單判斷；看板啟動後還沒讀到過時，所有綁定都顯示為啟用中，沒有綁定的都顯示為閒置。每次讀取的輔助工具、hcom 清單與 Herdr 的清單（見「Herdr 分頁」）同時進行，輔助工具讀完清單後再用一次讀答過的題目並確認送出的答覆；保底重讀的間隔扣掉「兩次輔助工具逾時、hcom 清單逾時、Herdr 逾時」中最長的那個。這個最長的時間超過保底重讀時限的一半時（輔助工具逾時已限制在範圍內），時限就保證不了，例如保底重讀時限 60 秒、`LAT_BOARD_HCOM_LIST_TIMEOUT_SECONDS` 或 `LAT_BOARD_HERDR_TIMEOUT_SECONDS` 設得比 30 秒更長時。有未結案的接回時，同一次讀到的清單也用來結案，不會再讀第二次。

## 回答待決題

使用方式見[使用說明](../docs/lat-board.md#回答待決題)。實作上：送出後由面板輔助工具寫入問題檔並通知主控，效果與在 Herdr 待答面板作答相同，同一題先送出的答案算數。

- 待決題的提問訊息：同一主控自己的訊息、最後一行以 `DECIDE:`（舊訊息為 `HELP:`）開頭並含完整的 `<ID> r<版本>`（前後有邊界，`X-1 r1` 不會對到 `X-1 r10` 或 `X-10 r1`）、時間不早於題目的 `asked_at`（沒有值時不看時間），多則符合取最早的一則，主控之後的訊息再提到同一題，卡片不會跟著移動，該則照文字顯示；提問訊息可能在還沒讀到的較早頁面時，不把卡片放在較晚的訊息（題目沒有 `asked_at` 也沒有提問回報時無從判斷，卡片先放在讀到的最早一則）。看板直接拿對話紀錄裡的訊息比對，不等回合結束才寫入的回報紀錄；回報紀錄只用來判斷提出題目的回合是否已結束（題目寫入後主控有沒有新的回報）。對應規則在 `src/lib/board/question-message.ts`，案例在 `tests/fixtures/question-message-match.json`，Herdr 側欄可共用同一份案例。
- 點開待決題時，進入該主控的對話紀錄，在提問訊息的位置顯示題目卡片，不另外顯示聊天原文（說明文字收在卡片裡，見下），畫面停在卡片；題號、版本、選項與送出一律取自面板題目。提出它的回合還沒結束（題目寫入後主控還沒有新的回報）而訊息還沒出現時，卡片先放在對話最新的位置（訊息將出現處），訊息出現後卡片原地不動。題目沒有 `asked_at` 時視為回合已結束；主控沒有再回報（例如回合中途當掉）時卡片一直留在最新的位置，仍可作答。回合結束後，往前讀對話紀錄直到題目的 `asked_at`（沒有時到提問的回報時間，都沒有時到對話開頭）找那則訊息（提問訊息不一定是回合最後一則，所以不看回報有沒有問到）；在開著的畫面上剛結束的回合，先在原處等下一份對話紀錄或最多 5 秒（回報可能比對話紀錄早一步寫入）。仍找不到時不猜最像的訊息，卡片依 `asked_at`（目前版本的）放在對話中：第一個時間晚於它的項目之前，都不晚於它時放在最新處，規則與看板提問相同（`transcript.ts` 的 `datedPlaces`）；相鄰的多題合成一組，較晚的在上，時間相同時依題號排序、題號大的在上。之後出現提問訊息就改到那則訊息；打開的卡片換位置時若在畫面上，會留在畫面原處。手機標題列下收合的 pd 與任務提案橫條，高度是 `+page.svelte` 的 `--pd-banners-h`，標題列下方的空間、打開卡片的停留位置與載入時的副本都用它；橫條出現或消失時，還在打開位置的卡片（題目或回報）跟著移動一次，使用者已捲到別處就不動畫面（`Transcript.svelte` 的 `openedAt`）。沒有 `asked_at`、對話紀錄讀不到（含紀錄檔不存在，讀到的是空的對話）或對話裡沒有任何時間時，才改為只顯示卡片並註明「找不到提出這題的原訊息」（在 Herdr 分頁打開的主控頁，卡片與這句顯示在對話上方）；這時看板仍繼續接收該主控的對話紀錄，之後有位置可放就不需重新整理，自動改回在對話紀錄中停在那張卡片。
- 同一則訊息一次問了多題時，打開其中一題，那則訊息的位置依訊息中的題目順序，一張接一張顯示這則訊息問到、且仍在待辦的所有題目卡片，畫面停在被打開的那一張；其他卡片同樣可以作答，答過的以唯讀卡片顯示。
- 主控畫面與打開某一則時的對話紀錄裡，主控自己的訊息只要照上述規則問到仍在待辦或答過（30 天內）的題目，就直接在訊息的位置顯示這些題目卡片（同一則問多題時依訊息列出的順序連續排列），所以訊息一出現就是卡片；被打開的那一題與同訊息的其他題在那一處一起顯示，畫面停在被打開的那張。看板沒有題目資料（超過 30 天、聊天作答等）時照舊顯示文字；題目比訊息晚到時，題目出現後改為卡片。沒有任何訊息問到的題目，在提問的回合結束、且讀到的對話涵蓋 `asked_at` 之後，也依時間顯示卡片；回合剛結束時同樣先等下一份對話紀錄或最多 5 秒。
- 對話紀錄裡由提問訊息換成的卡片：訊息去掉最後一行 `DECIDE:`（舊訊息為 `HELP:`）標籤後還有文字時（`question-message.ts` 的 `askingNote`），收進該訊息第一張卡片標題下方的「主控的說明」，預設折疊、點開才顯示，Markdown 與中文翻譯照對話紀錄的一般訊息處理；只有標籤行時沒有這一列，同一則問多題時只有第一張有。每次打開題目都從折疊開始。
- 題目卡片（不論在哪裡顯示）依序顯示說明、選項、推薦，最後接面板題目的詳細資訊 `details`，直接顯示、不折疊；輔助工具沒有提供或為空時，卡片照原樣。送出後的狀態文字、唯讀卡片的版面與改版的處理見使用說明。
- 在對話紀錄裡送出答案後，那張卡片在答案送出期間與之後 2.5 秒內停在畫面原處，直到使用者捲動或點按對話紀錄以外的地方（改點另一張卡片時，改為讓那一張停在原處，不被上面變短的卡片帶走）：卡片變短而後面內容不夠時，在對話紀錄最後補空白，不讓畫面往回捲；畫面在最上面時上方的待決題列消失，就在對話紀錄最前面補上同樣高的空白，捲過它之後空白拿掉、畫面不跳；之後載入更早的紀錄時，空白只留卡片停在目前位置需要的高度。主控記錄答案後，題目從待辦消失到重讀答過的題目之間，頁面先把它當成已記錄、留在答過的題目裡（`question-message.ts` 的 `justRecorded`），卡片不會消失再出現。
- 答案寫入了但通知主控失敗時，顯示「已送出，但通知主控失敗」與「重新通知」按鈕，所有裝置都看得到。按下才會重送，看板不會自己重送；重送不會改寫答案。重送回報「沒有待送的通知」只表示沒有東西要重送。通知失敗時待送通知沒能存下來也一樣能重送：只要答案已寫入、主控還沒記錄，而且沒有送達過通知，就算有通知要送。重送也送不到時，請在聊天告訴主控。
- 經看板送出的答案記在 `sent-log.jsonl`，和傳話紀錄一起顯示在該主控的資訊頁，狀態會從「已送出，等主控記錄」變成「已記錄」；送出後題目被主控改版則顯示「題目已改版」。在 Herdr 面板作答的不在這份紀錄裡。
- 主控停用 LAT 時還在等記錄的答覆，看板會再讀一次它留下的問題檔：已記錄就顯示「已記錄」，題目已改版照樣顯示「題目已改版」，沒有記錄則顯示「主控已停用 LAT，沒有記錄這份答覆」；問題檔或那一題讀不到時顯示「主控已停用 LAT，無法確認這份答覆有沒有被記錄」。之後不再重讀，除非同一個主控再次啟用。

## 部署

使用說明：[更新](../docs/lat-board.md#更新)。

`scripts/deploy.sh` 把已提交的 `HEAD` 部署到常駐看板：`git worktree add --detach` 開臨時資料夾、連結 `node_modules`、以 `LAT_BOARD_BUILD_DIR=<看板目錄>/build-new`（絕對路徑）建置，成功且有 `build-new/index.js` 才換：`build` → `build-prev`、`build-new` → `build`，再重啟並輪詢登入頁，成功後用 `HEAD` 的程式印出 `board inbox` 的結果（讀不全或超過等待秒數只提示，不算部署失敗）。換之前的任何失敗都只清掉臨時資料夾與 `build-new`；兩次改名之間失敗或被中斷會把 `build-prev` 放回 `build`；換之後重啟失敗或登入頁不回 200，則放回 `build-prev`、重啟並再確認一次登入頁，通過才說「previous build restored and running」，否則提示檢查服務，兩種情況結束碼都是 1。腳本會把 `~/.bun/bin` 與服務單元的 PATH 補進自己的 PATH，Agent 的 shell 找不到 bun 也能跑。用 `trash` 刪除（沒有 `trash` 指令的主機要先裝）。設定（環境變數）：

| 變數 | 用途 | 預設 |
| --- | --- | --- |
| `LAT_DEPLOY_BOARD_DIR` | 要部署的看板目錄 | 腳本所在的看板目錄 |
| `LAT_DEPLOY_COMMIT` | 要部署（或退回到）的提交，hash、tag、分支名都行；不存在就在動任何東西之前以結束碼 1 停下；主工作區的分支與檔案不變 | `HEAD` |
| `LAT_DEPLOY_UNIT` | 重啟的 systemd 使用者服務名稱 | `lat-board` |
| `LAT_DEPLOY_RESTART` | 重啟指令（交給 `sh -c`） | `systemctl --user restart <服務名稱>` |
| `LAT_DEPLOY_BUILD` | 在臨時資料夾的看板目錄執行的建置指令 | `bun run build` |
| `PORT` | 確認登入頁用的連接埠（位址固定 127.0.0.1） | `7100` |
| `LAT_DEPLOY_WAIT` | 等登入頁回 200、等 `inbox` 印完各自的秒數 | `60` |

測試在 `tests/unit/deploy-script.test.ts`：用暫存的 git 倉庫與看板目錄、複製檔案當建置、寫紀錄當重啟、測試內的假伺服器當登入頁，不碰正在跑的服務與 7100。

## 資料怎麼更新

使用方式見[使用說明](../docs/lat-board.md#資料怎麼更新)。實作上：伺服器監看面板綁定登記、各主控的問題檔與回報紀錄目錄，有變動才重讀；保底重讀的間隔見設定表的 `LAT_BOARD_FALLBACK_SECONDS`，為什麼有固定間隔見 ADR 0003 決定 1 的補記。

浮動通知分成一次性的（操作結果）與持續中的（讀取錯誤、送出紀錄讀寫失敗、作答途中題目被改版），後者在狀況解除後自動移除。連線中斷不發通知，刷新鈕變紅，恢復連線後變回原色；這段期間頁面自己的讀取失敗也不發（`toasts.standRead`、`toasts.readFailed`），連上後重讀讀不到的紀錄，仍失敗才顯示；刷新時圖示轉圈，至少一圈。回報內容、題目說明、選項內容與推薦、對話紀錄的 Markdown 顯示在 `src/lib/board/markdown.ts`：文字裡的 HTML 一律當成文字，不安全的連結與圖片不顯示。

## 額度分頁：解除過期的冷卻

使用方式見[使用說明](../docs/lat-board.md#額度分頁)。實作在 `src/lib/server/quota.ts`（`staleQuotaCooldowns` 與 `createCodexQuotaReader`），併在額度輪詢裡，沒開網頁也會執行（ouob-tw/LoopAgentTeams-work#796）。這是看板唯一會寫入 CPA 的動作。

- **何時解除**：每個條件都要成立，任一項不符或看不懂就不動。
  - 這一輪剛向 ChatGPT 查到的用量（不用記住的舊結果）寫明可用：`rate_limit.allowed` 是 `true`、`limit_reached` 是 `false`，而且每個期間都低於 100%。
  - CPA 清單裡這個帳號是 Codex，`disabled` 是 `false`，`requires_sign_in` 是 `false`，狀態是 `error`、`active` 或 `ready`。
  - 恰好有一筆帳號層級（`scope: credential`）的 `credential_quota`，而且還沒到期。
  - 其餘每一筆都是模型冷卻，有 `model_key`，原因是 `quota` 或 `credential_quota`，而且 `retry_at` 和帳號那筆的字串完全相同。
  - 依據 CPA v8.1.2 的原始碼：帳號額度用完時，冷卻會以同一個結束時間帶到各模型，回報的模型顯示 `quota`。模型比帳號晚結束，表示它另有自己的限制，所以不解除。
- **解除前再讀一次**：清單查完用量後，再讀一次帳號清單。這次讀取一定是查完用量後才發出的新請求：還在進行、比較早發出的讀取會先等它結束，不沿用它的結果。冷卻和第一次讀到的不同（例如剛收到新的 429），或清單讀不到、帳號不見了，就不解除，也不算一次嘗試。第二次讀取和送出解除之間又收到 429 的情況無法排除；這時解除會把新的冷卻一起清掉，下一個請求再收到 429 時 CPA 會重新冷卻，而這次解除仍算一次嘗試。
- **請求**：`POST /v8/management/routing/cooldown/reset`，內容是 `{"auth_index"}`，依據 CPA v8.1.2 原始碼的 `ResetQuota`（`internal/api/handlers/management/quota.go`；v0 的 `/reset-quota` 是同一個處理函式）。回 200、`status` 是 `ok`、`auth_index` 相同才算成功。逾時 15 秒。成功後看板立刻再讀一次，額度分頁顯示 CPA 的新狀態。
- **次數與間隔**：同一個帳號（依 `auth_index`）兩次嘗試至少隔 60 分鐘，任何 24 小時內最多 3 次，失敗也算（`RESET_SPACING_MS`、`RESET_LIMIT`、`RESET_WINDOW_MS`）。所以「解除 → 429 → 再解除」不會一直重複：就算 ChatGPT 的用量一直說可用、CPA 卻一直收到額度用完的 429，一個帳號一天最多解除 3 次，每次只放行到下一個 429 為止。
- **看板重啟後**：嘗試紀錄只存在記憶體，重啟就清空，從頭計算：重啟後第一輪查到用量時就可能再試，之後同樣隔 60 分鐘、24 小時內最多 3 次。所以每重啟一次，最多再多 3 次（例如 0、1、2 點各試一次，3 點重啟，3、4、5 點還能各試一次）。看板只在部署或主機重開時重啟。
- **解除失敗**：解除在額度分頁的資料送出後才在背景進行，不會拖慢分頁，也不會讓同組其他帳號看不到。同一個帳號的解除還沒結束時，不會再試。
  - 401：照現有規則把金鑰記成被拒，額度分頁和翻譯的 429 確認都不再送出，直到金鑰檔內容改變。這段期間 Codex 那組繼續列出上次讀到的帳號（各自的更新時間，狀態改為「狀態不明」），標題改寫上次讀到資料的時刻（台灣時間，例如「資料停在 14:05」，不是今天就加日期），固定黃色，上方寫「CPA 金鑰被拒，以下是上次讀到的資料」；清單讀取、查用量或解除被拒都一樣，CPA 封鎖來源的 403 也同樣處理。看板啟動後還沒讀到過資料時，只寫原因（ouob-tw/LoopAgentTeams-work#796，P1709）。在這之前已經發出、之後才回來的清單讀取也不採用；查用量與解除送出前都再確認一次金鑰沒被拒。被拒那一刻已經送出、還在路上的請求收不回來（可能同時有好幾個）；看板只保證知道被拒之後不再送出新的請求。
  - 403：不記成被拒，下次照常讀取。
  - 404、400、500、503、看不懂的回應或逾時：只記一行紀錄。CPA 回 500 時，冷卻可能已經清掉。
- **紀錄**：每次嘗試寫一行 `board.quota` 的 `cpa_cooldown_reset`。成功是 INFO，失敗是 WARNING。欄位只有固定的時間、`result`（`ok`、`refused`、`forbidden`、`not_found`、`failed`、`unreachable`、`garbled`），以及 CPA 有回應時的 `http_status`。不寫金鑰、權杖、`auth_index`、email 或 CPA 的原文。
- **已知限制**（使用者在 ZAMIDA-COOLDOWN-LIMIT r1 接受）：
  - CPA v8.1.2 的解除會清掉帳號的所有冷卻，包括被額度冷卻蓋住、清單上看不到的短暫限流或其他原因的冷卻。
  - CPA 處理解除時會走帳號檔的存檔流程，可能改寫該帳號的檔案。
  - 看板本身不碰任何檔案，不使用重置券，不重啟 CPA，也不改 CPA 或 Codex 的設定。
  - 依據是 CPA v8.1.2 原始碼裡的 `Manager.ResetQuota`、`resetModelState` 與 `clearCooldownStateForAuth`（`sdk/cliproxy/auth/conductor_cooldown.go`），以及管理介面沒有略過存檔的 `persistLocked`（`conductor_persistence.go`）。
- **測試**：`tests/server/quota-reset.test.ts` 以 `tests/fake-cpa.ts` 代替 CPA，涵蓋上面每條路徑（不需建置）；`tests/unit/quota-reset.test.ts` 測輪詢在解除成功後立刻重讀，以及 `bun test` 裡不採用 CPA 設定；`tests/server/quota-server.test.ts` 的最後一個測試在沒開網頁的情況下，從實際啟動的看板走完整個流程。
  - 假 CPA 的解除回應依原始碼寫成；為了不動到真的帳號，沒有向真的 CPA 送過解除請求，所以真的 CPA 會怎麼回應未經驗證。
  - 在 `bun test` 裡（`NODE_ENV=test`），`loadConfig` 不採用 CPA 設定，測試不會碰到真的 CPA；測試要用 CPA 時，自己傳入指向假 CPA 的設定。

## 對話紀錄

使用方式見[使用說明](../docs/lat-board.md#對話紀錄)。實作上：主控資訊頁（啟用中、閒置與已關閉的主控都有）的「對話紀錄」由新到舊列出你打的每則訊息與主控的每段文字回覆，包括回合中途沒有帶標籤的回答。資料由面板輔助工具的 `board transcript --client <claude|codex> --session-id <ID> [--before <游標>]` 讀 client 自己的紀錄檔產生，看板只呼叫它（ADR 0003 第 1 點）。

- 紀錄檔：Claude 是 `$CLAUDE_CONFIG_DIR/projects/*/<session>.jsonl`，Codex 是 `$CODEX_HOME/sessions/*/*/*/rollout-*-<session>.jsonl`，找不到再看 `archived_sessions/`；沒設定時分別是 `~/.claude`、`~/.codex`。看板以背景服務執行而你改過這兩個目錄時，服務也要設定相同的變數。
- 算「你說的話」的只有真人輸入，包括看板傳話、在 client 忙碌時打的字與 `/lat` 這類斜線指令。hook 附加的內容、系統提示、hcom 投遞、lat-watch 提醒、子 Agent 的內容都不算；其中 hcom 投遞、lat-watch 提醒與 hook 提示算成操作。
- 兩段文字之間的操作合成一行「⋯ 做了 N 個操作」，點一下展開成每個操作一行：寫檔與改檔只顯示路徑，讀檔與搜尋顯示路徑或搜尋字串，讀網頁只顯示網址、不含 `?` 之後的參數，指令只有在整段只有一行、而且只用英文字母、數字、空白與 `-_./:=,@+%` 這些字元時才完整顯示（最多 80 字）；其他指令（含引號、`$`、`>`、`|`、`;`、換行等）只顯示程式名稱，例如「printf …」（`git log | head` 也只顯示「git …」），連程式名稱都看不出來時只顯示「執行指令」；不確定參數安不安全的工具只顯示名稱；失敗的操作前面有「✗」。不顯示任何輸出或檔案內容。
- 一頁是最後 50 段文字（你的訊息加主控文字）和其間的操作；捲到清單底部時自動取再早的 50 段，底部的「載入更早」按鈕也可以手動載入，載入失敗後只能用按鈕重試。每個項目帶著它在整段對話裡的位置（`seq`），頁與頁之間不重複也不漏。
- 頁面開著時，伺服器監看那個紀錄檔，有變動 5 秒內推送最新一頁（`/api/transcript/events`）；一次多出超過 50 段時只留新的一頁，更早的可再載入。紀錄檔還不存在時（輔助工具回 `not_found`，例如剛開的 session）推送空的對話、不跳通知；讀不出來時以浮動通知顯示原因，資訊頁其他區塊不受影響。兩者之後都每幾秒再試。關掉頁面時，還在讀的輔助工具連同它開的 Python 一起結束。
- 讀不出來的行會略過，這一區上方註明「有 N 行紀錄讀不出來，已略過」：不是 JSON 物件的行，以及欄位型別不對的紀錄（只略過那一筆，前後照常）；client 還在寫的最後一行不算。

## 對話翻譯

使用方式見[使用說明](../docs/lat-board.md#對話翻譯)。實作上：翻譯圖示是 `TranslateToggle.svelte`（`aria-pressed` 的按鈕，名稱「翻譯成中文」），主控資訊頁、Herdr 分頁的 Agent 頁與已關閉 Agent 頁共用同一個對話紀錄元件（`Transcript.svelte`，以對話的 id 判斷是不是同一個對話）。

- **對話翻譯偏好**（設定的「對話翻譯」：自動翻譯／手動切換，`translatePref.mode`）：所有已登入裝置共用，存在看板狀態目錄的 `translate-mode.json`（`{"mode":"auto"|"manual"}`，權限 600，原子寫入），還沒存過、檔案壞掉或內容不是這兩個值時是 `manual`（手動切換，下次存檔會蓋掉壞檔）。做法與用量列樣式相同：`GET /api/translate-mode` 讀、`PUT /api/translate-mode`（本文 `{"mode":…}`）寫，都要登入，回應與 `translate-mode` 事件都是 `{mode, revision}`，頁面只採用比已套用的更新的 `revision`；別的值回 400，存檔失敗回 500 且維持原值、不推送。存檔後所有開著的頁面立刻套用，新連上的頁面一連上也會收到目前的值。頁面只在看板回報存好了才換；存檔失敗時顯示「對話翻譯偏好沒有存成功」浮動通知，按鈕維持原樣。瀏覽器不再讀寫舊的 `lat-board-translate`，頁面載入時會把它清掉（`prefs.ts` 的 `LEGACY_TRANSLATE_KEY`）。
- **翻哪些**：只翻主控或 Agent 的文字回覆，而且要判斷為英文：拿掉程式碼區塊（以看板的 Markdown 解析判斷，含縮排、清單與引言裡的程式碼框）、行內程式碼、網址與含 `/` 的字（路徑等）之後，至少有 3 個英文單字（兩個字母以上），而且中日文字數不超過英文單字數的一半（`src/lib/board/translate.ts` 的 `isEnglish`）。你的訊息、操作行、以題目卡或回報卡顯示的訊息都不翻；列在對話紀錄裡、帶回報標記（完成／求助）的回覆照常翻，標記保留。只翻已載入到畫面上的段落：最新一頁、往下捲載入的更早頁、即時推送的新回覆，不預先翻整段歷史。
- **請求**：頁面把還沒問過的英文段落（新的在前）一起送到 `POST /api/translate`（`{ "texts": [...] }`，一次最多 50 段，段數超過就分成幾個請求；單段超過 20000 字不翻，該段回失敗「太長，不翻譯」，同一請求的其他段照常）。伺服器以 NDJSON 回答，每段好了就送一行 `{"index":0,"text":"…"}` 或失敗的 `{"index":0,"error":"原因"}`，已存的譯文立刻送出，不用等其他段。端點跟其他 API 一樣要登入。
- **伺服器翻譯**：每段開一個 Codex app server（`LAT_BOARD_TRANSLATE_COMMAND`）跑一個回合，同時最多 `LAT_BOARD_TRANSLATE_CONCURRENCY` 個，其餘排隊；頁面離開（關閉、換頁、關閉翻譯）時，排隊中、還沒開始而且沒有其他頁面要的段落直接取消，不會再啟動 Codex，已經開始的照樣翻完並存下；呼叫與逾時做法和語音整理相同（`src/lib/server/codex-turn.ts`）：開 thread 前先以 `config/read` 讀出 Codex 設定的 MCP 伺服器，在 `thread/start` 的 `config` 逐一關掉（自訂指令也一樣），所以不必等它們啟動；翻譯另以 `baseInstructions`（`translate.ts` 的 `BASE_INSTRUCTIONS`）取代 Codex 內建的寫程式指示。`~/.codex/AGENTS.md` 目前沒有設定能關掉（codex-cli 0.163.0 的 `project_doc_max_bytes` 只管專案內的檔案），仍會載入。Codex 邊寫邊回報譯文（`item/agentMessage/delta`），一段的 `</reply>` 出現就檢查記號、記進譯文快取並送出那一段（`translations.json` 在這批結束時寫一次），不等同批其他段；回合結束時補上其餘，回合失敗時只有還沒送出的段落算失敗；同一段被 Codex 寫了兩次時，串流中已送出的第一次為準（回合結束才一起看到的重複仍算失敗）。送出前把程式碼區塊（同上的判斷，整行換掉）、行內程式碼、網址與含 `/` 的字換成 `⟦0⟧` 這類記號，Codex 只翻其餘文字並保留 Markdown 結構，回來後用 opencc-js 轉成台灣正體、再把記號換回原文，所以這些內容與原文完全相同；記號少了或重複就算失敗。指令、檔名等沒加反引號的技術詞由提示要求維持原樣。
- **Haiku 備援**（`src/lib/server/luna-fallback.ts`、`claude-turn.ts`，翻譯與語音整理共用）：只有確定是額度用完才換，有兩種情況：Codex 明確回報（回合失敗的 `error.codexErrorInfo` 是 `usageLimitExceeded`，或訊息是 Codex 的「You've hit your usage limit」，比照 `automation-agent.ts` 的 `CODEX_USAGE_LIMIT`），或 Codex 收到 429 而 CPA 確認額度用完（見下一項）；逾時、提前結束、看不懂、其他失敗與記號遺失都照舊失敗，不換。換的那一批（同一批段落）立刻改由 Haiku 翻，提示（`BASE_INSTRUCTIONS` 加上翻譯規則，含記號、`<reply>` 標籤與 Markdown 規則）與送給 Codex 的文字完全相同，譯文一樣轉台灣正體、換回記號、存進譯文快取並送出；Haiku 不串流，整批在回合結束時一起送出。從確定額度用完的那一刻起 30 分鐘內（`HAIKU_HOLD_MS`），新的翻譯與語音整理都直接用 Haiku、不啟動 Codex；這 30 分鐘不因 Haiku 失敗而延長或提早結束，過了之後下一次先試 luna，仍額度用完就再換 30 分鐘。這個狀態只記在記憶體、翻譯與整理共用，重啟看板就清掉。Haiku 也失敗時（含 Claude 自己的額度用完：CLI 的錯誤結果，或回覆本身就是 Claude Code 的額度用完訊息），照 Codex 失敗的方式處理：該段留原文加小字，原因寫成 `Haiku 沒有完成：…`（CLI 的錯誤文字最多 200 字；CLI 沒標示錯誤卻以非 0 結束時，錯誤紀錄只寫「結束碼不是 0」，不記它的回覆）、`Haiku 逾時（60 秒）`、`Haiku 提前結束`、`Haiku 回應看不懂`，同樣 5 分鐘內沿用。
- **存放**：譯文以原文的 SHA-256 為鍵存在狀態目錄的 `translations.json`（權限 600，不存原文），所有裝置共用，重開頁面或換裝置直接用、不再呼叫 Codex。同一段文字正在翻時又被要求，等同一次翻譯。每段記最後使用時間（最多一小時更新一次），每次請求與每次存檔時清掉超過 `LAT_BOARD_TRANSLATE_KEEP_DAYS` 天沒用到的。失敗不存；同一段失敗後 5 分鐘內再被要求，直接回同一個失敗原因、不再呼叫 Codex（只記在記憶體，重啟看板就清掉），過了才會再翻。
- **收到 429 時問 CPA**（`codex-turn.ts`、`quota.ts` 的 `codexQuotaSpent`，翻譯與語音整理共用）：Codex 經 CPA 用完額度時，app server 只送一則 `error` 通知（`codexErrorInfo` 裡的 `httpStatusCode` 是 429）就一直重試，看不出是額度用完還是短暫限流。看板在回合中第一次收到這種通知時讀一次 CPA 的 `credentials`（與「額度」分頁用同一組設定、金鑰與讀取程式，不問 ChatGPT；同時讀就共用一次，被拒的金鑰兩邊都不再重送）。至少有一個啟用中的 Codex 帳號，而且每個啟用中的帳號現在都有整個帳號的額度冷卻（`scope` 是 `credential`、`reason` 是 `credential_quota`，`retry_at` 還沒到），同時沒有其他原因的帳號冷卻或 `gpt-6-luna` 冷卻，才算額度用完（只有模型的 `quota` 不算：CPA v8.1.2 對短暫限流等一般 429 也會這樣標；CPA 對 Codex 開了 `model-level-cooling` 時沒有帳號冷卻，就不會因此改用 Haiku）：立刻結束 Codex 回合，改由 Haiku 處理。停用的帳號不算；其他模型的冷卻、已到期的冷卻都不看。CPA 沒設定、讀不到、逾時（15 秒）、資料看不懂、有帳號可用、只有模型被限流、要重新登入或因其他原因冷卻，都不算，回合照舊繼續。查詢不延長回合的逾時；回合結束後才回來的結果不影響任何事，也不會開始 30 分鐘。
- **紀錄**：失敗寫一行 `[translate] Codex translation failed: …` 到錯誤紀錄，附 Codex 標準錯誤輸出的最後 300 字；對話文字（原文與換成記號後的文字）在讀取時就換成「…」，再截短，所以再長的原文被 Codex 原樣印出也不會留下片段。Haiku 失敗寫 `[translate] Haiku translation failed: …`，附 CLI 標準錯誤輸出的最後 300 字，對話文字一樣換成「…」（標準錯誤輸出超過 1MB 時整段不記，以免截斷處留下片段）。改用 Haiku 時寫一行 `[luna-fallback] Codex usage limit at <UTC 時間>: translation and tidy use Haiku until <UTC 時間>`，不含任何對話內容；同時跑的幾批一起碰到額度用完只寫一次。
- 測試以 `tests/fake-codex.mjs` 代替 Codex（`usageLimit` 照真的 Codex app server 回報額度用完的樣子結束回合，`reconnect` 照實際的樣子送出 429 等重試通知）、`tests/fake-cpa.ts` 代替 CPA（沒給時看板當作沒設定 CPA，測試不會連到真的 CPA）、`tests/fake-claude.mjs` 代替 Claude CLI（`tests/harness.ts` 預設就把 `LAT_BOARD_HAIKU_COMMAND` 指向它，測試不會呼叫真的 Claude）；Haiku 備援見 `tests/unit/luna-fallback.test.ts`（只有額度用完才換、同一批改由 Haiku、提示與輸入相同、30 分鐘內翻譯與整理共用、到 30 分鐘先試 luna、重啟回到 luna、Haiku 各種失敗與紀錄不留對話、429 經 CPA 確認才換、CPA 查不到或太晚回來不影響回合）、`tests/unit/quota.test.ts`（哪些 CPA 資料算額度用完、與「額度」分頁共用被拒的金鑰）與 `translate-server.test.ts`、`voice-server.test.ts` 的最後兩個測試；其餘：`tests/unit/translate.test.ts`（英文判斷、記號、快取命中與過期、同時數、失敗與 5 分鐘內沿用、出錯不中斷、頁面離開取消排隊、頁面請求）、`tests/server/translate-server.test.ts`（登入、串流、重啟後沿用、30 天過期、失敗與逾時、頁面離開取消排隊）、`tests/browser/translate-page.test.ts`（真瀏覽器：預設關閉不送請求、翻譯中與替換、看原文、重新整理回到原文、失敗小字、載入更早只翻新的一頁、手機寬度）、`tests/server/translate-mode.test.ts`（共用偏好的讀寫：未登入、不合法的值、跨裝置推送與重啟後沿用、存檔失敗、壞檔）、`tests/browser/translate-mode-page.test.ts`（真瀏覽器，使用起點加 77 與加 78：兩種偏好的頁面行為、圖示只改目前對話、他處改變即時跟隨、存檔失敗的通知、舊的裝置開關被清掉）；自動翻譯下三種頁面的行為見 `tests/browser/page-navigation.test.ts`。

## Herdr 分頁

使用方式見[使用說明](../docs/lat-board.md#herdr-分頁)。實作上：中間欄頂端的「待辦／Herdr」分頁（對輔助技術是一組按下狀態的按鈕，與待辦的檢視切換相同）切換兩份清單。「Herdr」分頁列出 Herdr 所有工作區裡的每一個 Agent，名冊、待辦與主控資訊頁不受影響。

- 名單：每次讀取資料（與輔助工具、hcom 清單同時）執行 `herdr agent list`，並用 `workspace list`、`tab list`（不帶 `--workspace`，一次列出所有分頁）取得工作區與分頁名稱。每個 Agent 以 Herdr 回報的 client session ID（`agent_session.value`）為鍵；Herdr 還不知道 session ID 的 Agent 照樣列出，但沒有鍵，不能點開，清單上註明原因，等 Herdr 回報後才能開啟。不在 Herdr 清單上的 Agent 不列，包括只在 hcom 清單上的（tmux 裡的、子 Agent）；從 Herdr 清單消失就從分頁消失。
- 是否接 HCOM：`hcom list --json` 裡有同一個 session ID 的 Agent，沒有時看 `launch_context.pane_id` 是不是同一個窗格（還沒有 session ID 的 Agent 只看窗格）。配對到的顯示 HCOM 名稱與 HCOM 狀態（`active` 工作中、`listening` 閒置、`blocked` 等待輸入，其他是不明）；沒配對到的顯示 Herdr 分頁名稱（沒有時用終端機標題）與 Herdr 的 `agent_status`（`blocked` 等待輸入、`done` 已完成、`working` 工作中、`idle` 閒置，其他是不明），見 ADR 0003 第 2 點的補記。
- 面板綁定登記裡有它的 session ID 的標為 LAT 主控（綁定登記讀不到時沿用上次讀到的）。
- 工作區：`workspace list` 的每個工作區依編號列出（`snapshot.workspaces`，讀不到時沿用上次的），沒有 Agent 的也列標題與「沒有 Agent」；只有 Agent 記著、清單上沒有的工作區排最後，沒有「＋」。
- 排序在伺服器（`src/lib/server/agents.ts`）：照 Herdr 自己的順序，依 Herdr 工作區編號分組（不在工作區清單上的排最後），組內依分頁位置，同一分頁內依 `herdr agent list` 列出的窗格順序；只因模型切換未完成而列出、已不在 Herdr 的排在該組最後。狀態改變不會移動位置。
- Herdr 的三份清單任一讀不到（結束碼非 0、逾時、不是預期的 JSON 或格式）時，以讀取錯誤的浮動通知顯示原因，分頁沿用上次讀到的清單；看板啟動後還沒讀到過時清單是空的。
- hcom 清單讀不到時沿用上次讀到的配對：配對結果依 session ID 記住（沒有 session ID 的依窗格），當時配對到的照舊顯示 HCOM 名稱與當時的狀態，換了窗格也一樣；當時已確認沒接的照舊是沒接；同一個窗格換成新的 session 不會接手舊的配對，算是讀不到期間才出現的。看板啟動後還沒讀到過，或在讀不到期間才出現的 Agent，HCOM 連線標為「無法確認」，名稱與狀態暫用 Herdr 的。之後讀到清單就恢復。
- 清單跟著看板的資料推送更新（`snapshot.agents`）：Agent 開啟、關閉或狀態改變不會動到看板監看的檔案，所以狀態另由輕量輪詢帶到畫面上：有頁面連著時每 `LAT_BOARD_STATUS_POLL_SECONDS`（預設 2）秒（有 hcom 回報工作中的 Agent 時改為每 `LAT_BOARD_STATUS_WORKING_POLL_SECONDS`，預設 2 秒，讓按 Esc 後的結束也來得及在 5 秒內看到並確認）只讀 `hcom list --json` 與 Herdr 的三份清單，經同一套名冊更新 `agents` 與 `workspaces`，狀態有變才推送；從看板傳話或中斷後 `LAT_BOARD_STATUS_AFTER_ACTION_SECONDS`（預設 2）秒內再讀一次；沒有頁面連著時不讀，兩份清單各以 `LAT_BOARD_STATUS_POLL_TIMEOUT_SECONDS`（預設 4）秒為限，上一次還沒結束不會重疊，整批重讀進行中也照讀（整批重讀等輔助工具時不擋狀態），整批重讀以自己開始之後才讀到的輪詢結果取代它較舊的兩份清單，不會把新狀態蓋回舊的，兩份都讀不到時不更新；傳話或中斷後的補讀排定後不會被後一次動作往後推；暫停紀錄只用 hcom 清單判斷是否結束，不查 Herdr 窗格（那一步留給整批重讀，它不受這個時間上限約束）。hcom 回報 `active`、Herdr 卻回報同一窗格閒置或已完成時（按 Esc 中斷後 hcom 的停止 hook 不會跑，常見），名冊（`agents.ts` 的 `hcomBehind`）要兩次讀取相隔至少 1 秒都如此才把狀態改為閒置，第一次看到時輪詢約 1.1 秒後再讀一次（`confirming`／`LAG_CONFIRM_MS`），所以停止鈕（`controllerInterruptible` 看這個狀態）在 5 秒內消失（輪詢最慢 2 秒一次再加確認那一次）；只有 `active` 才這樣處理，`blocked`、`listening` 與讀不到的清單照舊。其餘變化（含開啟與關閉）仍等整批重讀，最慢同保底重讀的時限；其他來源的檔案變動、重新整理按鈕與載入頁面也會一起重讀。
- 點進 Agent（網址 `?agent=<session ID>`）的版面與主控資訊頁相同：上方一行之後是共用的用量小字（`UsageLine.svelte`），工作位置（與主控共用 `placeText`；分頁位置由每次讀取的 `tab list` 算出，存在 `herdr.tabPlace`）、狀態來源與 Session ID 在「詳細資料」裡；目前的模型與思考強度、用量都來自頁面已開著的對話紀錄即時推送，不另外讀取。傳話、中斷與切換模型都在指令列：開著 Agent 頁面時，沒有 `@名稱` 的內容傳給它（每個 Agent 的草稿只存在頁面記憶體），模型與思考強度的部分換成 `AgentModelPicker.svelte`。對話紀錄與主控資訊頁共用同一套顯示、往下捲載入更早與自動接上新內容（見「對話紀錄」）；紀錄檔還不存在（輔助工具回 `not_found`，例如剛開的 session）時推送空的對話、不跳通知，照常每 4 秒重試；其他讀不到的情況以浮動通知顯示原因。Agent 從 Herdr 清單消失後，開著的頁面改說它已不在清單上。
- 端點（都要登入，未登入回 401）：`GET /api/agents` 回傳目前的清單；`GET /api/agents/transcript?session=<ID>[&before=<游標>]` 與 `GET /api/agents/transcript/events?session=<ID>` 對應主控的 `/api/transcript` 與 `/api/transcript/events`，以 Agent 在 Herdr 回報的 client 呼叫輔助工具的 `board transcript`；「已關閉」清單上的 session 也接受，client 用已關閉紀錄的（看板最後看到它時 Herdr 回報的）。兩份清單都沒有的 session ID 回 404，不呼叫輔助工具。下面的傳話、中斷、關閉與操作紀錄端點同樣要登入。
- 傳話（`POST /api/agents/send`，`session`、`text`）：有接 HCOM 的用傳話給主控的輸入指令（`hcom term inject`，見「傳話給主控」，CR 一樣換成 LF）；沒接的用 `herdr agent prompt <窗格> <文字>`。Herdr 0.9.5 一律把窗格後面那個參數當成文字（`--wait`、`--help` 也一樣），所以文字原樣傳入，不需要分次。HCOM 連線無法確認時拒絕（409），指令列也停用。
- 中斷（`POST /api/agents/interrupt`，`session`）：`herdr agent send-keys <窗格> esc`，有沒有接 HCOM、連線能不能確認都一樣。開著 Agent 頁面時，Agent 不是閒置或已完成，送出鈕左邊就多一顆紅色停止鈕（有沒有打字都一樣，按了不清輸入框），按一次就直接送出，沒有確認框；送出還沒有結果前停止鈕停用。主控也用這個端點，見「傳話給主控」。
- 關閉（`POST /api/agents/close`，`session`）：有接 HCOM 的用 `hcom kill <HCOM 名稱>`（hcom 會連它的窗格一起關掉；名稱是 `all` 或以 `tag:` 開頭時拒絕，因為 hcom 會當成多個 Agent），沒接的用 `herdr pane close <窗格>`。這次讀到的窗格就是看板自己所在的窗格（`HERDR_PANE_ID`）時拒絕（409）；有接 HCOM 的另在 kill 前重讀 `hcom list --json`，hcom 記的窗格（`launch_context.pane_id`，依 session 配對時可能與 Herdr 的不同）是看板自己的、清單讀不到或已沒有這個名稱時也拒絕；HCOM 連線無法確認時也拒絕（409），頁面上的關閉按鈕停用。指令成功後以 `herdr pane list` 核對窗格已經不在（最多 5 次、每次隔 0.4 秒），確認後才算關閉成功，並立刻重讀資料，Agent 從清單消失；指令失敗、逾時或核對不到都回 502，原因說明是失敗還是結果不明。頁面先問一次，確認畫面依 Agent 說明關閉後能不能接回：LAT 主控可以從主控資訊頁喚醒；有接 HCOM 的一般 Agent 有對話紀錄的話，7 天內可以從「已關閉」接回；沒接 HCOM 的看板沒辦法接回。
- 三者都只試一次、不重送，與傳話給主控、喚醒、切換模型排在同一個 session 的隊伍裡（`queued`），依序執行。每次請求先重讀一次資料（與重新整理按鈕相同），以這次讀到的 Herdr 清單與 hcom 配對決定窗格、HCOM 名稱與走哪條路，不看頁面送來的其他欄位：Agent 已不在 Herdr 清單上，或這次 Herdr 的清單讀不到（只有上次的清單可用），都拒絕（409）且不執行任何指令。Herdr 拒絕時（結束碼非 0，標準錯誤是 `{"error":{"code","message"}}`）以 `message` 為原因回 502；`agent_blocked`（停在確認畫面）另外說明。輸入指令或 Herdr 指令逾時算失敗，原因裡提醒文字可能已經送進去。
- 操作紀錄：每次傳話、中斷與關閉（成功、失敗或拒絕）都寫一行 `sent-log.jsonl`（`kind: agent-action`；`action` 是 `send`、`interrupt`、`close`，或下面的 `move`、`rename`、`resume`、`keys`，另有 `agentId`（session ID）、當時的名稱與窗格、`route`（`hcom`、`herdr`，拒絕時 null）、文字、結果與原因）。`GET /api/agents/log?session=<ID>` 回傳這個 Agent 的紀錄（新的在前），不在目前清單上的回 404，所以關閉成功後就不再提供；頁面的「操作紀錄」分頁顯示它。傳話與中斷不一定改變看板資料，所以每次寫入後伺服器另外推送 `agent-action` 事件（`{agentId}`），開著這個 Agent 紀錄的頁面（任何裝置）收到就重讀；資料推送時也會重讀。這些行只有中斷算進同一個 session 的主控送出紀錄（`readSent`；送出紀錄顯示「中斷（Herdr）」與「已送出 Esc」或原因），開著該主控送出紀錄的頁面收到 `agent-action` 事件也重讀。
- 終端分頁（`ScreenPanel.svelte`，Agent 頁、主控頁與已關閉 Agent 頁的分頁列，排在對話紀錄後面）：`GET /api/agents/screen/events?session=<ID>` 是事件串流（`screenEvents`，事件 `screen`，資料 `ScreenUpdate`：`{ok, text|reason, recovered}`），只給這次 Herdr 清單上有的 Agent，其他回 404；頁面只在分頁開著時連，瀏覽器放棄的串流（例如伺服器回錯誤）3 秒後重連。伺服器每個 session 一個讀取者（`src/lib/server/screen.ts` 的 `followScreen`），所有開著的頁面共用，最後一頁離開就停，沒有頁面時不讀。每 0.1 秒一次（`LAT_BOARD_SCREEN_SECONDS`；連續兩次讀到都變了時，下一次隔三倍時間），送鍵成功後也立刻讀一次（`readScreenSoon`）：以 session 在目前清單上的窗格（模型切換後換窗格也跟著換），經 Herdr socket（不開程序）讀 `pane.read` `source: recent`、`lines: 120`、`format: ansi`（`SCREEN_LINES`，`src/lib/server/herdr.ts`）：窗格最後 120 列，到最底下有內容的那列為止，不論使用者在 Herdr 捲到哪；比窗格多的列讓比窗格高的畫面框往上補滿。Herdr 0.9.5 的 `events.subscribe` 沒有窗格輸出變動的事件（`pane.output_matched` 只在比對到時發一次），所以用讀的。讀到的原文和上次相同、且接行不影響遮蔽時，不再遮蔽，沿用上次結果。不呼叫 `pane.scroll`，不調整窗格大小。內容（JSON）沒變不推送。
- 遮蔽（`src/lib/server/screen-mask.ts`，純函式）：送出前把常見金鑰樣式與 `password=`／`token:` 等之後的值、`Bearer` 值、私鑰區塊內容換成同顯示寬度的 `*`（以字素計：寬字元、以 emoji 顯示的符號與國旗兩格，組合字元零格），顏色碼原樣保留；比對時不看顏色碼。兩行接起來會改變遮蔽結果時（`wrapMatters`），才另讀 `pane.read` `source: recent_unwrapped`、`lines: <rows>`，只接 Herdr 顯示為同一行的兩行；只搜尋它結尾畫面文字兩倍長的部分（最多 256 KB）；讀不到時，分開與全部接起來各比對一次，兩邊找到的都遮。
- 送鍵（`POST /api/agents/keys`，`session`、`keys`、`recovery`）：`keys` 是 1–200 個 `{key}`（`NAMED_KEY`：enter、esc、方向鍵、tab、shift+tab、shift+方向鍵、backspace、space、ctrl+字母、alt+字母）或 `{text}`（1–10000 字，原樣送，終端機控制序列也行），格式不符回 400。與傳話排同一個隊伍（`queued`），照 `attempt` 檢查，但只重讀 Herdr 的 Agent 清單（`inHerdrNow`，socket，幾毫秒），用它找現在的窗格，模型切換是否未完成看上次讀到的資料，不等 helper 與其他來源；看板自己的窗格拒絕（`AGENT_OWN_PANE_KEYS_REASON`）。依序一個一個送：具名鍵 `herdr pane send-keys <窗格> <鍵>`，文字 `herdr pane send-text <窗格> <文字>`；回應的 `results` 逐一是 `sent`、`failed`、`uncertain`（逾時，可能已送進去）或 `skipped`，遇到第一個不是 `sent` 就停，不重送。全部送出時立刻重讀畫面（`readScreenSoon`）；沒有全部送出時伺服器立刻為這個 session 排一次重讀（`recover`），讀成功的那次把 `recovery` 列進 `recovered`（內容沒變也會因此推送），讀失敗就留著等下一次；等候與已恢復的 ID 存在讀取者之外：等候中的保留到讀成功為止（每個 Agent 只留最新 100 個，更早的頁面會一直停用，重新整理頁面才恢復），已恢復的保留 10 分鐘（用看板的時鐘計算），所以斷線重連或重新打開分頁仍拿得到。頁面（`key-sender.ts`）失敗時清空佇列、停用按鍵面板的鍵，收到列有自己 `recovery` 的推送才恢復，推送先到或回應先到都一樣；回應沒收到或讀不懂時另送 `POST /api/agents/screen/recover`（`session`、`recovery`）請伺服器重讀，沒送到（連不上或 5xx）就每 2 秒再送，直到伺服器收下。頁面開著時每個 Agent 的送鍵狀態（`screen-view.svelte.ts` 的 `#senders`）一直保留，所以切換分頁或斷線重連後終端分頁重新掛上，仍等同一個恢復畫面；重新整理頁面才重來。
- 畫面框（`ScreenPanel.svelte`）：終端分頁開著時頁面加 `screen-open`，內容欄的分頁面板佔滿到指令列（手機把頁面高度設成 `100dvh` 減去螢幕鍵盤高度，頁面本身不捲動）。文字 16px（`max(1rem, --min-font)`）、行高 1.35、不換行；捲動容器是 `column-reverse`，最底列貼齊框底，左右與往上捲都在框裡（`overscroll-behavior: contain`）。畫面更新時若已往右捲，`pre` 保留目前寬度（`min-width`），捲回最左後的下一次更新才放掉，所以變窄的畫面不會把位置拉回。畫面的底色、預設文字色與 16 個基本色以 `light-dark()` 的自訂屬性（`--screen-bg`、`--screen-fg`、`--ansi-N`）寫在畫面框上，淺色那一半是 Herdr 淺色主題的配色：伺服器（`src/lib/server/screen-theme.ts`）讀 Herdr 設定檔（`HERDR_CONFIG_PATH`，否則 `~/.config/herdr/config.toml`）`[theme] name`，只認 catppuccin-latte、gruvbox-light、one-light、solarized-light（含 Herdr 的別名），其他或讀不到用 catppuccin-latte，每次載入頁面時讀，隨 `+page.server.ts` 的 `screenTheme` 送出。不使用濾鏡；256 色與真彩色照原值。正常時框上方沒有狀態文字，只有讀不到、連線中斷或等恢復畫面時寫原因。
- 狀態卡收合（`ScreenBar.svelte`）：`AgentInfo.svelte`／`ControllerInfo.svelte` 在終端分頁且窗格在 Herdr 清單上時，把狀態卡、關閉按鈕（主控另有待決題列）換成一行：狀態、名稱、每個警告一個 ⚠（`agentWarnings`；主控另加出錯與待決題數）、「展開」；展開後在這一行下方顯示原本的卡片，換分頁就收回。
- 按鍵面板（`DockSwipe.svelte`）：主要指標不是可懸停的精細指標（`(pointer: fine) and (hover: hover)` 不成立）且開著終端分頁時，指令列與按鍵面板（`KEY_PANEL` 的 13 個鍵，加上 Shift）左右並排在同一個 dock 裡，在指令列向左滑換出面板、在面板向右滑換回；面板佔指令列的位置與高度（`contain: size`），不蓋住畫面框，每次打開終端分頁都從指令列開始、不記憶。手勢數字在 `swipe.ts`（水平超過 10px 且大於垂直才算滑動；面板 1:1 跟手、不加阻尼；放開時滑過寬度 25% 或速度 0.3px/ms 以上就切換）。輸入框有焦點而且螢幕鍵盤開著時，從輸入框起的拖曳不算；其他時候都算，不論框裡有沒有文字。焦點不能代表鍵盤開著（收起鍵盤後焦點常留在框裡），所以用 `keyboardUp`（`swipe.ts`）判斷：`innerHeight` 比 `visualViewport.height × scale` 多超過 100px 就是開著，針對只縮小 visual viewport 的瀏覽器（Android Chrome 預設，以及 iOS），不看 `offsetTop`（iOS 會把可見範圍往下移）；只在模擬的 Chrome 測過，實機 Android 與 iOS 未驗證。瀏覽器連 `innerHeight` 一起縮小，或鍵盤浮在頁面上不改變 viewport（例如手機或平板的浮動鍵盤）時，看不出鍵盤開著，從框裡左右拖曳會切換面板（已知限制，HEHE-779-KBD）。有文字的輸入框自己是可捲動的容器，不受 dock 的 `touch-action` 限制，瀏覽器會把橫向拖曳拿去平移並送出 `pointercancel`，所以框本身也設 `touch-action: pan-y`，只有打字中（有焦點且鍵盤開著）才用 `auto`；指令列收成圓鈕時不能滑。按鈕 `pointerdown` 不取得焦點。Shift 的狀態在 `DockSwipe` 裡，只套用到下一個鍵（`shiftInput`）：Tab 與方向鍵送具名鍵 `shift+…`，Enter 送控制序列 `SHIFT_ENTER`（`ESC[13;2u`）。Herdr 0.9.5 的 `send-keys` 也收 `shift+enter`，但窗格裡的程式沒開 kitty 鍵盤模式或 modifyOtherKeys 時收到的是一般 Enter（`0d`），所以伺服器不收這個名稱（實測：`send-text` 送的 `SHIFT_ENTER` 在一般、應用程式游標鍵、kitty（flag 1）、modifyOtherKeys 2 與括號貼上模式都原樣收到，各 Agent 程式是否當成 Shift+Enter 未驗證；具名的 Shift+方向鍵在各模式都是 `ESC[1;2A`～`D`，`shift+tab` 依模式是 `ESC[Z`、`ESC[9;2u` 或 `ESC[27;2;9~`）。沒有組合的鍵在 Shift 亮著時停用；Agent、分頁、顯示的面板或停用原因一變就熄掉。面板寬度不到鍵字級的 23.5 倍時（container query），方向鍵區移到兩排鍵下方，只在面板露出時（`--across` 大於 0）把 dock 加高。讀不到畫面或等恢復畫面時鍵停用，`title` 寫原因。
- 直接操作（`ScreenPanel.svelte`，電腦，也就是主要指標是可懸停的精細指標）：畫面框 `tabindex=-1`，點一下把焦點交給框裡平常看不見的 `textarea`，從它取得焦點起到焦點離開框為止是直接操作（框內點一下時焦點暫時落在框上，不算離開），框頂端畫一條 2px 強調色細線（`::after` 蓋在畫面上，不佔版面），並用 `screenView.direct` 讓頁面把「終端」分頁標籤變強調色；框本身沒有框線、圓角與外邊距，用 `--edge-x`／`--edge-top`（頁面 `.screen-open .detail` 提供）以負邊距蓋過頁面的內距，左右貼齊內容區、上接分頁列。點完還有選取的文字（拖曳選取）時不交出焦點，並結束直接操作，選取留著可以複製。`keydown` 經 `pressInput`（`src/lib/board/screen.ts`）轉成按鍵：可列印字元送 `{text}`，Enter、Esc、Tab、Shift+Tab、Backspace、方向鍵、Ctrl／Alt+字母（字母看 `code`，不受鍵盤配置或 Option 字元影響；Ctrl 與 Alt 一起按出的字元當 AltGr 打的字）送具名鍵，Home、End、Insert、Delete、PageUp、PageDown 以 `ESCAPE_KEYS` 的控制序列送 `{text}`；其他鍵 `unsupported`，跳「這個鍵目前送不出」；單獨的修飾鍵、⌘ 組合與輸入法組字中的鍵（`isComposing`、keyCode 229）交給瀏覽器。其餘一律 `preventDefault`。輸入法組字時直接顯示這個 `textarea`（`.composing`），疊在畫面左下角、不佔版面，候選字視窗由瀏覽器依它的位置擺放；Herdr 0.9.5 的 `pane.read` 不含游標位置，所以位置固定。字級取終端字體與 16px 較大者，寬度隨文字變（`field-sizing: content`；不支援的瀏覽器用整行寬、五行高），超過畫面寬就換行，超過畫面高就在框內捲動；深淺色都用淺色主題的顏色，因為輸入法沒指定顏色時 Chrome 會加黃底。組字結束（`compositionend`）立刻送出結果文字，空的（取消）不送。組字開始時記下當時的 Agent，結束時和 `screenView.agentId` 不同就不送；組字中在畫面自己的捲軸上按下滑鼠時，`mousedown` 會 `preventDefault`：焦點留在 `textarea`，組字不中斷，拖曳照樣捲動。按下的位置超出 `clientWidth`／`clientHeight` 才算捲軸，所以只適用佔版面的捲軸；浮在畫面上的捲軸認不出來，按下時會不會中斷組字未驗證。切換生效時組字還沒結束（例如不是用點的切換 Agent 或分頁），頁面先放棄它再移開焦點，不送出。已知限制：選字到一半時焦點先移開（點別處、點畫面、點分頁或點別的 Agent），瀏覽器會以當下的文字結束組字，這些文字會送給原本的 Agent（Chrome 的 `compositionend` 早於失去焦點，分不出是不是選好的）。送鍵沿用 `screenView.press`（同一個 `KeySender`），失敗處理與按鍵面板相同。操作紀錄把 `ESCAPE_KEYS` 與 `SHIFT_ENTER` 的序列記成鍵名、各算一次。
- 組合鍵（`ComboKeys.svelte`，在 `CommandLine.svelte` 的選項彈出框裡）：電腦上終端分頁開著時（`screenView.agentId` 且不是手機）選項按鈕一定可點，`COMBO_KEYS`（Esc、Ctrl+W、Ctrl+T、Ctrl+N）經 `screenView.press` 送進畫面上的窗格，不看指令列的收件對象。
- 送鍵的操作紀錄：`action: keys`，`text` 一律 null，`keys` 是 `[{kind, count}]`（鍵的名稱與次數，文字只記 `文字` 與字數）；只記實際送出的。`readAgentActions` 把同一個 Agent 連續、都成功、彼此相隔 5 秒內（`KEYS_MERGE_MS`）的幾筆合併成一筆（時間取最後一筆，次數相加）。
- 切換模型（`POST /api/agents/model`，`session`、`model`、`effort`，null 表示保持目前；兩個都是 null 時繼續未結案的切換）：沿用主控的切換流程（`src/lib/server/switch.ts`，見「模型與思考強度」），由 `src/lib/server/agent-switch.ts` 以 session ID 為鍵呼叫，切換紀錄同樣是 `kind: switch`（`controllerId` 就是 session ID），另帶 `agent`（當時 Herdr 清單上的名稱、資料夾、工作區 ID、名稱與編號；從主控資訊頁切換時，主控在 Herdr 清單上也會記下）。新的切換要這次讀到的 Herdr 清單上有它、有接 HCOM、窗格不是看板自己的、client 是 Claude 或 Codex、值在選項裡，才走主控的流程（hcom 清單上 `listening` 才停止、停止前再查一次、以參數接回同一段對話）；不符合時寫一筆 `refused` 並回 409，不執行任何指令。拒絕原因以 Agent 為主詞（例如工作中時說明要等它這一回合做完）。以 `--model`、`-m`、`--oss` 啟動的 Codex 拒絕換模型（`board launch-args` 判斷，同主控），思考強度照常；以 `-c model=…` 啟動的不受限。接回到切換紀錄記下的 Herdr 工作區，那個工作區已不在時才依它的資料夾選（`chooseWorkspace` 的 `prefer`）。`GET /api/agents/model?session=<ID>` 回傳選項與 Codex 的啟動參數判斷；不在清單上的回 404。
- 還沒有對話紀錄的 Agent（輔助工具的 `board transcript` 回 `not_found`，例如開好後還沒送過訊息）沒有可接回的內容，`hcom r` 會讓 client 一啟動就結束。新的切換會在停止前先讀 hcom 記的啟動參數（`board launch-args`；停止後 hcom 就不記了）與原分頁的名稱、位置，記在切換紀錄的 `relaunch`，讀不到參數就拒絕（409）且不停止。停止後不接回，改以 `hcom <client> --dir <資料夾>` 在同一個工作區重新啟動，參數是原本的啟動參數加上新設定（後面的優先，與接回相同），不帶第一則訊息；`switch-step` 記下新的 HCOM 名稱（`relaunchedName`），等它在 Herdr 執行（`src/lib/server/appear.ts`）後，新分頁改回原分頁的名稱（即使那是舊 HCOM 名稱）、移到原位置，切換記為 `done`（改名或移動失敗另寫在 `error`）；沒出現就記 `resume-failed` 並寫明原因，切換仍未結案。重新啟動中（hcom 跑之前就記下，等待時間內）再按繼續切換會被拒絕，不會開第二個；失敗後繼續切換，先看上一次重新啟動的 client 是不是後來出現了，出現了就直接結案。等它出現的工作只在當下的看板程序裡；看板中途重啟的話，改由每次讀取資料時判斷（出現就結案，等待時間過了就記失敗）。等待結束時切換已被放棄或已結案的，不再改寫。HCOM 名稱與 session ID 會換新，舊的 Agent 頁面改說它已不在清單上。
- 切換的接回要確認真的在跑：hcom 回報接回成功、清單上也有那個 session，不代表 client 還活著（例如沒有對話紀錄可接回時一啟動就結束）。所以切換的接回要 hcom 清單有它，而且 Herdr 有同一個 session 或在 hcom 記的窗格裡有 Agent，才記為成功（`resume-closed` 的 `succeeded`）。每次讀取資料（與繼續切換前的查證）時判斷：hcom 跑完接回 15 秒後 Herdr 仍沒有在執行它，或等到等待時間結束還沒在跑，就記為 `failed` 並寫原因（`switchResumeVerdict`）。失敗在那之後的下一次讀取顯示，最慢同保底重讀的間隔。失敗的切換狀態是 `resume-failed`，Agent 留在清單上標「切換未完成」。主控喚醒（不是切換）的接回不受影響，仍以 hcom 清單為準。
- 切換未完成：每次讀取資料時從送出紀錄找出所有未結案的切換（`openSwitches`，沿用主控的判斷：停止中、停止失敗、停止結果不明、已停止待接回、接回中、接回失敗），在 Herdr 清單上的 Agent 帶上 `switch`；不在 Herdr 清單上、而切換帶有 `agent` 的，以切換紀錄的 session ID、client、HCOM 名稱與工作區列出（`inHerdr: false`，狀態取 hcom 清單上的，沒有時不明），所以看板重啟後仍在。有未結案切換的 Agent（不論在不在 Herdr 清單上）的傳話、中斷、關閉一律拒絕（409）；頁面只說明切換未完成，「繼續切換」與「放棄切換」在指令列模型旁的 ⚠ 裡。繼續切換不要求它在 Herdr 清單上，沿用主控的再次查證，不會重複接回。從主控資訊頁開始的切換也帶 `agent`，所以同樣列出；只有切換當時主控不在 Herdr 清單上、沒記到 `agent` 的不列。主控資訊頁的文字與接回選工作區的方式不變，從這個分頁繼續或放棄時才以 Agent 為主詞、接回到記下的工作區。
- 放棄切換（`POST /api/agents/model/abandon`，`session`）：結束整筆切換，不只是目前這次接回。先把這筆切換未結案的接回寫成 `resume-closed`（`abandoned`），再追加 `switch-step`（`state: abandoned`），不執行任何 hcom 或 Herdr 指令；之後這筆切換算結案，Agent 回到一般規則（在 Herdr 清單上照常列出，不在就消失）。沒有未結案的切換回 409。與切換排在同一個 session 的隊伍裡，所以正在執行的停止或接回會先做完。切換與放棄後伺服器重讀資料並推送 `agent-action` 事件。主控資訊頁的切換與「放棄前一次接回」不變；主控的送出紀錄裡被放棄的切換顯示「已放棄這次切換」。
- 操作紀錄的端點另外回傳 `switches`（這個 session 的所有切換，新的在前，含主控資訊頁開始的），頁面依時間與傳話、中斷、關閉排在一起。
- 調整分頁順序（`POST /api/agents/tab/move`，`session`（沒有 session ID 的卡片是 null，只用於紀錄）、`workspace`、`tab`、`onto`）：卡片最右邊的把手（pointer 事件，`touch-action: none`，滑鼠與觸控都能拖）拖到同工作區另一張卡片上，`onto` 是那張卡片所在的 Herdr 的分頁。插入位置以 `herdr tab list --workspace <工作區>` 的完整分頁清單計算（含看板不顯示的一般終端機分頁；同一分頁多個 Agent 時有多張卡片）：Herdr 0.9.5 把分頁插在「目前清單（被移動的分頁還在裡面）第 `insert_index` 個分頁」之前（2026-10-19 在真實工作區實測），所以往前拖時 `insert_index` 是 `onto` 分頁目前的位置（插在它之前），往後拖時是它的位置加一（插在它之後）（`src/lib/server/tab-control.ts`）。再經 Herdr 的連線介面送 `tab.move {tab_id, insert_index}`（連線介面見「接回」一段，`HERDR_SOCKET_PATH`）。拖曳中在目標分頁的第一張（往前）或最後一張（往後）卡片外側畫線標示放下位置（`tabDrop`）；拖到同分頁的另一張卡片不動作也不送出，伺服器收到 `onto` 等於 `tab` 回 400；拖出所屬工作區時卡片標示不可放下、放開後回原位，不送出。
- 改分頁名稱（`POST /api/agents/tab/rename`，`session`、`workspace`、`tab`、`label`）：卡片按右鍵（觸控長按 450ms，移動超過 8px 取消）開自訂選單，唯一項目「改分頁名稱」，卡片標題變成預填目前分頁名稱的輸入框；Enter 儲存（輸入法選字的 Enter 不算），Esc 或失焦取消，空白不送出（伺服器去掉前後空白後是空的也回 400），名稱沒變不送出。執行 `herdr tab rename <分頁> <名稱>`。
- 調整工作區順序（`POST /api/agents/workspace/move`，`workspace`、`onto`）：工作區標題的把手拖到另一個工作區上，`onto` 是那個工作區。伺服器以 `herdr workspace list` 重讀清單，兩個都還在才經連線介面送 `workspace.move {workspace_id, insert_index}`（不在或讀不到回 409，不呼叫 Herdr；Herdr 拒絕或逾時回 502）；`insert_index` 的算法與移動分頁相同（Herdr 0.9.5 在獨立的 Herdr 伺服器實測），`onto` 等於 `workspace` 回 400。依序執行（`queued`）、重讀資料與操作紀錄同下一點，紀錄不屬於任何 Agent（`agentId` 是空字串）。
- 關閉工作區（`GET`／`POST /api/agents/workspace/close`）：工作區標題按右鍵（觸控長按，同改分頁名稱）開選單，選單開在標題下方，開啟時以 `GET ?workspace=<工作區>` 讀它的內容：名稱、`herdr agent list` 裡在這個工作區的 Agent 數、`herdr tab list --workspace` 的分頁數（含一般終端機分頁），以及看板自己的窗格（`HERDR_PANE_ID`，以 `herdr pane list` 找它的工作區）在不在裡面（`own`）；Herdr 沒有這個工作區回 404，讀不到回 502。`own` 時項目停用並顯示 `WORKSPACE_OWN_REASON`。確認框在標題下方，文字是 `workspaceCloseConfirmText`；`POST`（`workspace`、確認時的 `agents`、`tabs`，不是非負整數回 400）再讀一次內容，`own`、數量不同、工作區不在或讀不到都回 409、不呼叫 Herdr；否則執行 `herdr workspace close <工作區>`，Herdr 拒絕或逾時回 502。與移動工作區排在同一個隊伍（`queued('workspaces')`），也與所有可能關掉工作區最後一個窗格的關閉排在一起（`HERDR_CLOSES`）。操作紀錄的 `action` 是 `close-workspace`，不屬於任何 Agent。
- 關閉 Agent 保留工作區：Herdr 關掉工作區最後一個窗格時會連工作區一起關（Herdr 0.9.5 在獨立的 Herdr 伺服器實測）。所以關閉前以 `herdr pane list` 數要關的窗格（接 HCOM 的是 hcom 清單記的窗格）所在工作區的窗格，只剩它一個時先 `herdr tab create … --label CMD --no-focus`（資料夾不存在時 Herdr 開在家目錄）；開不成或讀不到清單就不關（409）。接 HCOM 的在開完 CMD 後重讀 hcom 清單，窗格變了就不關，接著立刻 `hcom kill`。所有關閉都排在 `HERDR_CLOSES` 隊伍，同一工作區的兩個 Agent 同時關閉時不會各自以為還有另一個窗格。
- 兩者都先以 `herdr tab list --workspace` 確認分頁仍在那個工作區（`onto` 也要在），不在或清單讀不到就拒絕（409）、不呼叫 Herdr；Herdr 拒絕或逾時回 502 並附上原因。看板自己所在的分頁也能排序與改名。同一工作區的請求依序執行（`queued`）。不論結果都先重讀資料才回應，所以清單顯示的是 Herdr 實際的順序與名稱；頁面不先自己挪動卡片。每次都寫一行操作紀錄（`action` 是 `move` 或 `rename`，文字欄寫移動或改名的內容），記在拖曳或改名的那張卡片的 Agent 下（卡片還沒有 session ID 時 `agentId` 是空字串）。只在 Herdr 清單上的 Agent 有把手與選單；只因切換未完成而列出的沒有。看板不提供分割、搬到新分頁、跨工作區搬移或關閉整個分頁。
- 開新 Agent：見「新建主控」的實作說明最後一段。
- 暫停通訊（`POST /api/agents/pause`，`session`）：只給這次讀到有接 HCOM 的 Agent，按鈕在「關閉 Agent」旁（`AgentClose.svelte`，主控資訊頁與 Herdr 分頁的主控頁也有），按下就送出、不再確認；旁邊的說明圖示（`aria-expanded` 的按鈕）點開在按鈕下方列出 `AGENT_PAUSE_POINTS` 的重點，再點一次、點別處或按 Esc 收起。看板自己的窗格（Herdr 的或 hcom 記的）拒絕；先重讀 `hcom list --json`，這個名稱仍是同一個 session 才做。先以暫存檔改名寫暫停紀錄（`<session_id>.json`，欄位 `session_id`、`hcom_name`、`client`、`pane`、`paused_at`），寫不進去就不停止，再執行 `hcom stop <HCOM 名稱>`（逾時同 `LAT_BOARD_HCOM_LIST_TIMEOUT_SECONDS`）。之後重讀 hcom 清單（最多 5 次、每次隔 0.4 秒）：不在連線上就成功；仍在連線上就刪掉紀錄並回 502；都讀不到時保留紀錄、回 502 說明無法確認，畫面顯示「HCOM 連線無法確認」，等讀得到清單再判斷。暫停中的 Agent 標示「暫停通訊」，傳話走 Herdr 直接輸入，不能切換模型，關閉走 `herdr pane close`；暫停中的主控仍算進行中（不是已關閉），待答題目照列，從主控資訊頁傳話也改走 Herdr。
- 恢復通訊（`POST /api/agents/unpause`，`session`）：只給暫停中的 Agent。Claude、Codex 當場問一次窗格程序：沒有 hooks，或問不到、看不出來，都拒絕，不打接回指令。Herdr 顯示它在工作或停在確認畫面時拒絕；hcom 清單讀不到、或同名已被另一個 session 用著時也拒絕。以 `herdr agent prompt <窗格> <文字>` 打入接回指令：Claude 用 `!hcom start --as <名稱>`；Codex 的 `!` 指令不會跑回合，hcom 綁不回去（約 40 秒後標成 launch_failed），所以 Codex 與其他 client 改打一句請它執行 `hcom start --as <名稱>` 的話。之後每秒讀 hcom 清單，等到同一個 session 以原名稱、狀態為 `listening`／`active`／`blocked` 出現才算成功並刪紀錄；同名不同 session 不算。等滿 `LAT_BOARD_UNPAUSE_WAIT_SECONDS` 仍沒有就回 502 並保留紀錄。
- 重新啟動並接回 HCOM（`POST /api/agents/relink`，`session`，`relink.ts`）：只給程序沒有 hcom hooks 的 Claude、Codex（快照的 `noHooks`）。hcom 只把 hooks 載入自己啟動的程序，也只有這些程序的環境有 `HCOM_PROCESS_ID`，所以判斷看程序本身，不看 hcom 清單：每次讀取（含輕量輪詢）對 hcom 沒有綁住程序或不在連線上的 Agent 問 Herdr 窗格的前景程序（socket 的 `pane.process_info`），讀 `/proc/<pid>/environ`；任一前景程序有這個變數就是有 hooks，client 本身看得到環境而沒有才算沒有，讀不到時維持原判斷。這類 Agent 頁面寫明原因並給這個按鈕，不給「暫停通訊」「恢復通訊」，伺服器也拒絕這兩個動作。按下後先做完所有檢查才動手：看板自己的窗格、前景已不是 client 或窗格沒有 shell 留著、Herdr 不是 `idle`／`done`（工作中、確認畫面、狀態不明）、對話紀錄最後一個 `turn_duration` 的 `pendingBackgroundAgentCount` 大於 0（背景 subagent 還在跑，Herdr 這時顯示 done）、原名稱被另一個 session 用著、沒有 `herdr-reuse`、沒有對話紀錄、Claude 畫面讀不出模式（例如開著對話框）、hcom 目前記著的參數（上次停止的，與清單上它自己的）會讓它回不到該有的權限（見下），或輸入框不是空的或讀不出來（`herdr agent prompt` 會把草稿連 `/exit` 一起送出），都拒絕（409）且不碰原程序與連線。背景 subagent 的計數早於這個程序啟動時不算（程序重啟時它們已經結束）。Codex 沒有看板讀得到的背景 subagent 訊號，只看 Herdr 狀態。權限模式一律明確傳給 `hcom r`，不靠它重放的舊參數，hcom 記著的參數在停止之後、送 `/exit` 之前才讀：Claude 不論原本是什麼模式，一律以 bypass permissions 回來（使用者指定；Herdr 自己復原時不會帶上 bypass），加 `--dangerously-skip-permissions`（它蓋過任何 `--permission-mode`，之後用 Shift+Tab 也切得回 bypass）；存的參數最後一個 `--settings` 有 `disableBypassPermissionsMode` 時，把那份設定去掉這個鍵再傳一次（Claude 只看最後一個 `--settings`）（`bypassArgs`）。存的參數有 `--restricted`（不允許 bypass），或 `--settings` 給的是檔案路徑（看板看不到內容）時拒絕；Codex 讀最近一回合的模式（`codexKeepArgs`，並帶上程序的 `--profile`），不是看板認得的三種，或存的參數有蓋過它的旗標（例如 `--yolo`）時拒絕。Codex 在最近一回合之後才用 `/permissions` 改的模式看不到。接著依序：清單上有它就先寫暫停紀錄（停止後只有它記得名稱），再 `hcom stop <名稱>`（失敗就刪掉剛寫的紀錄並停，原程序不動）→ 再看一次 Herdr 狀態、輸入框與 hcom 記著的參數，有一項不行就停（原程序不動）→ `herdr agent prompt <窗格> /exit` → 等 client 離開窗格前景、前景只剩等著輸入的 shell（窗格自己的，或 hcom 留下的巢狀 `bash -l`；最多 15 秒，不是這樣就不啟動新程序，所以不會有兩個程序）→ `hcom r <session> --terminal herdr-reuse --go <權限參數>`（`HCOM_REUSE_PANE` 指定原窗格）→ 等 `LAT_BOARD_UNPAUSE_WAIT_SECONDS` 內 hcom 清單有同 session 在連線上、Herdr 在原窗格跑它。都成立而且名稱沒變就清暫停紀錄；Claude 再讀一次它的畫面，在同樣的等待時間內看到 `bypass permissions on` 才算成功，看到別的模式（例如設定檔關掉了 bypass）或讀不出來時回 502 寫明原因。連不上或名稱變了則回 502 寫明原因與手動接回的指令，暫停紀錄保留。重新啟動期間它不在 Herdr 清單上，也不列入「已關閉」。這類 Agent 是主控時，hcom 清單沒有它也不算已關閉，傳話走 Herdr，喚醒接回一律拒絕（`hcom r` 會多開一個程序）。
- 暫停紀錄的清除：每次讀取資料時，該 session 回到 hcom 清單的連線上（不論怎麼接回的，但程序沒有 hooks 時靠 `hcom start` 掛上的不算）、或它的窗格已不在 Herdr（`agent list` 沒有它時再以 `pane list` 確認）就刪掉；清單讀不到時不刪，讀取開始前之後才寫的紀錄與正在暫停中的也不刪。關閉成功時也刪。讀不出來或欄位不全的檔案當成沒有。
- 已關閉（`src/lib/server/closed-agents.ts`、`ClosedAgents.svelte`）：每次讀到 Herdr 清單時，把清單上有 session ID 的 Agent 記在看板狀態目錄的 `seen-agents.json`（session ID、HCOM 名稱、client、資料夾、分頁名稱、工作區 ID 與名稱、最後看到的時間；時間最多每小時更新一次，其他欄位有變才寫）。同一次讀取另執行 `hcom events --type life --action stopped --full --after <看板時鐘往回 7×24 小時> --last 100000`；只有 `--full` 的事件帶 `snapshot.session_id`，`ts` 沒帶時區時當成 UTC（hcom 0.7.30 實測）。列入條件：看板記過它；目前不在 Herdr 清單、不在 hcom 清單（依 session ID）、沒有未結案的模型切換；這個 session 最後一筆停止事件（依事件 ID）的 `by` 是 `cli`（看板關閉或 `hcom kill`）、`pty`（Herdr 窗格關掉）、`session`（client 自己結束）或 `system`（程序結束），其他 Agent 名稱與 `subagent` 不列（2026-10-20 核對 hcom 0.7.30 的實際紀錄：只見過這六類）；停止未滿 7×24 小時；有已保存的對話：以 `board transcript` 往回讀（最多 20 頁）找得到 `kind: user`，`not_found` 或沒有使用者訊息都不列，讀不出來也不列（同一筆停止 1 分鐘內不再問；確定的結果依 session 與停止事件記在記憶體）。Herdr 或 hcom 清單看板啟動後還沒讀到過時都不列；停止紀錄讀不到時沿用上次的並在區塊裡說明。停止滿 7×24 小時（沒有停止紀錄的看最後看到的時間）、又不在 Herdr 清單上的紀錄從檔案刪掉；停止紀錄讀不到時不刪。資料推送帶 `snapshot.closed`（`agents` 新到舊、`error`、看板主機的時區 `timeZone`）；在主控名冊上的標 `controller`。
- 已關閉的介面：所有工作區之後一列摺疊的「已關閉 N」，展開後依停止時間分「今天」「昨天」「近 7 天」，以看板主機時區的日曆日判斷（頁面每分鐘更新一次今天是哪天），組內新到舊。每列顯示分頁名稱（沒有時用 HCOM 名稱）、HCOM 名稱、client、資料夾、原工作區與停止時間（今天的只顯示時刻），主控標「主控」，接回中或失敗時另顯示一行。整列是按鈕，點了以 `?agent=<session ID>` 打開它的頁面（`ClosedAgentInfo.svelte`，與 Agent 頁同一個網址與返回行為；`viewOf` 認得「已關閉」清單上的 session）：資訊卡（已關閉、分頁名稱與 HCOM 名稱、client、資料夾、原工作區、停止時間、session ID），下方是「接回」（`ClosedResume.svelte`），再下方是對話紀錄（與 Agent 頁相同的 `Transcript.svelte`，可往前翻頁）；操作紀錄端點只認 Herdr 清單上的 Agent，所以這頁沒有操作紀錄分頁。指令列在這頁停用，提示「已關閉，先接回才能傳訊息」；之前留下的草稿（含以 `@名稱` 指定它本身的）也不送，草稿擋住提示時，提示改顯示在指令列上方。接回後同一個 session 出現在 Herdr 清單上，頁面就換成 Agent 頁或主控頁。
- 接回（`POST /api/agents/closed/resume`，`session`；主控另帶喚醒選項 `text`、`model`、`effort`）：只接受這次重讀後仍在「已關閉」清單上的；不在清單上或正在接回時拒絕（409），也寫一行操作紀錄。這次的 hcom 清單、Herdr 清單或停止紀錄讀不到（只有上次的可用），或這個 session 最後一筆停止事件已不是列入時那筆，也拒絕，不執行任何指令。用 `hcom r <session ID> --terminal herdr --no-run-here --go`（不帶第一則訊息與其他參數）接回同一段對話，工作區以原工作區為優先、不在時依資料夾挑（`chooseWorkspace` 的 `prefer`，與 Agent 切換模型的接回相同）。與新建主控、開新 Agent 共用同一個排隊（`inLaunchQueue`），一次只跑一個，等前一個出現或逾時才開始下一個。hcom 跑完就回應；之後等它在 Herdr 執行（`waitToAppear`，以 session ID 認），出現後把分頁移到該工作區最前面。成功或任何一步失敗都寫一行操作紀錄（`action: resume`，成功時文字寫開在哪個工作區，移動失敗也寫在文字裡）；進行中與失敗原因只記在看板程序的記憶體，顯示在它的頁面與該列（失敗時該列保留，可以再按）；hcom 在 Herdr 執行它之前就會列出接回的 client（一直沒起來的也是），所以接回中或失敗的列在 Herdr 執行它之前不因 hcom 清單有它而離開，這段期間再按接回會被拒絕。接回後 hcom 清單有這個 session 就離開「已關閉」，回到清單主體。主控的「接回」先在它的頁面展開喚醒選項（模型與思考強度用 `ModelPicker.svelte`，只有確定 client 不在執行時才帶上；可留空的第一則訊息；前一次接回卡住時的「放棄前一次接回」），按「喚醒接回」後伺服器以 `wakeController` 喚醒（同主控資訊頁：排在該主控的隊伍、檢查未結案的接回、記在主控的送出紀錄），喚醒允許沒有訊息，但主控其實還在執行時拒絕而不打空白進去；之後同樣等它在 Herdr 執行（分頁由喚醒移到最前面），出現才寫成功的 `resume` 操作紀錄，沒出現或失敗都寫原因並留在該列。
- 測試以 `tests/fake-herdr.mjs`（`agent list`、`tab list`、`agent prompt`、`agent send-keys`、`pane close`、`pane scroll`、`tab rename`；每次讀取資料的清單呼叫另記在 `herdr-list-calls.jsonl`）與 `tests/fake-hcom.mjs`（含 `kill`，kill 時記一筆 `by: cli` 的停止事件；`events` 印出 `hcom-events.jsonl` 的停止事件；接回時可用 `resumedHerdr` 把 Agent 加回假的 Herdr）代替真的指令；harness 預設就用假的 Herdr，所以測試不會讀到真的 Herdr。

## 回顧分頁

使用說明見[使用說明](../docs/lat-board.md)的「回顧分頁」與「代決列」。實作上：`ReviewPanel.svelte` 以 `review.ts` 的 `reviewGroups` 分組；代決列（列、展開內容、推翻留言框）是 `DelegatedRow.svelte`，主控頁的 `DelegatedCards.svelte` 與回顧分頁共用，回顧分頁傳 `settled` 時去掉底色並在標題下寫狀態（`settledLabel`）。分頁面板都一直掛著（`RecordTabs.svelte`），所以回顧分頁的代決列沒打開時也在 DOM 裡；測試要找主控頁那一列時限定在 `.delegated-strip` 裡。無人期間問過的題來自 `_lat_review.py` 的 `asked`（不寫進回顧檔）；`board.py` 把它算進 `stamp`，題目被回答時分頁會重讀。

## 預先授權

使用說明見[預先授權](../docs/lat-board.md#預先授權)。TOML 的讀寫、驗證與紀錄都在 `lat-preauth.py`（`board_settings`、`board_write`），看板只透過 `board preauth-read`、`board preauth-write` 呼叫；全域在「設定」對話框（`PreauthSettings.svelte`），專案在主控頁面的「預先授權」分頁（`ControllerPreauth.svelte`），兩者共用 `preauth-editor.svelte.ts`：每個改動自動儲存、一次送一筆（下一筆用上一筆留下的內容雜湊），被拒絕時表單改回原值。其他元件要打開對話框用 `settings-link.ts`。`GET /api/preauth` 回各層內容、內容雜湊與合併結果（帶 `?controller=` 才含該主控的專案層），`PUT /api/preauth`（本文 `{"layer":…, "controller":…, "sha256":…, "changes":…}`，專案層要有 `controller`；`changes` 只放改動的鍵，`null` 刪鍵）寫入，成功回同樣的內容：內容雜湊不符回 409、檔案有錯或不允許的改動回 422、紀錄寫不進去回 500（`log_failed` 已還原；`restore_failed` 另帶目前內容與要手動改回的項目）。紀錄在狀態目錄的 `preauth-writes.jsonl`；`lat-preauth.py report` 從同一個位置讀，所以改了 `LAT_BOARD_STATE_DIR` 或 `XDG_CONFIG_HOME` 時，主控也要用相同的值。

## 看板提問

使用方式見[使用說明](../docs/lat-board.md#在看板回答-agent-的提問)。實作上，hook 與看板只靠共用目錄（`LAT_BOARD_ASKS_DIR`）裡的檔案溝通，見 ADR 0009；檔案格式寫在 `hooks/board-ask.py` 開頭。

- hook：`hooks/board-ask.py hook` 是 Claude 的 PreToolUse hook（matcher `AskUserQuestion`）與 PermissionRequest hook，`hook --client codex` 是 Codex 的 PermissionRequest、Stop 與 PostToolUse hook；會等看板的兩種 `timeout` 660 秒、等待 600 秒（依 #284 的實測），Stop 與 PostToolUse 不等待，`timeout` 10 秒。只用標準函式庫。心跳超過 90 秒、共用目錄寫不進去、輸入看不懂、沒有 `HERDR_PANE_ID`、輸入帶 `agent_id`（Task 子 Agent）、tool_name 為 `AskUserQuestion` 的 PermissionRequest（Claude 在 PreToolUse 沒給決定時也會為它發），或任何例外，都不輸出、以 0 結束、不留提問檔。例外是 LAT 主控：看板在執行（心跳未過期）時，hook 以 session ID 呼叫面板輔助工具 `resolve --session-id`（指令格式與預設路徑和看板相同，但這兩個環境變數讀的是 Agent 自己的環境，不是看板服務的：`LAT_BOARD_HELPER_COMMAND`、`LAT_BOARD_LAT_DIR`；10 秒逾時），退出碼 0 且輸出是 JSON 物件就是主控，立即輸出 `permissionDecision: deny` 與固定英文提醒（改用待答面板的 `question upsert`、以 DECIDE 結尾），不寫提問檔、不等待；查詢失敗、逾時或輸出看不懂都當一般 Agent。
- 提問檔 `<id>.json` 以暫存檔改名寫入；結果檔 `<id>.result.json` 先寫暫存檔再 hard link 到位，已存在就失敗，看板的答案與 hook 的逾時標記搶同一個位置，只有一方成功。hook 讀到答案後以 `allow` 加 `updatedInput`（原題目加 `answers`，以題目文字對應答案）填回，並在提問檔記 `outcome: filled`；時間到先搶到逾時標記就記 `timed_out`，輸出 `deny` 加 `continue: false` 與 `stopReason`，結束這一回合。檔案權限 0600、目錄 0700。
- 看板：啟動時與每 30 秒寫一次心跳檔 `heartbeat`；監看共用目錄（不含心跳檔與 `.` 開頭的暫存檔），和其他資料一起重讀，放進 `snapshot.asks`，有等待中提問的 Agent 標 `asking`，清單與 Agent 頁面的狀態改顯示「等你回答」。
- 權限確認（#288）：提問檔 `kind: permission`，帶 `tool_name` 與原樣的 `tool_input`（Codex 另帶 `turn_id`，Claude 另帶 `transcript_path` 與 hook 開始時對話紀錄的長度 `transcript_start`）；看板的答案是結果檔 `{"kind": "answer", "decision": "allow"|"deny", "reason"}`。hook 回 `decision.behavior` 的 `allow`，或 `deny` 加 `message`（「使用者在看板拒絕了這個操作。」加理由），不加 `interrupt`，Codex 不回 `updatedInput`。時限到時 Claude 搶結果檔寫 `timeout`、回 `deny` 加 `interrupt: true`（逾時後的作答走上面的逾時後答案檔，訊息見 `latePermissionMessage`）；Codex 搶結果檔寫 `handed_back`、不輸出任何決定，終端機出現原本的確認畫面。
  - Claude 終端機先答（RATI-EXP-5）：等待中每秒讀一次對話紀錄新增的部分，找同樣工具名稱與工具輸入、且結果不是在 hook 開始前就寫好的工具呼叫；剛好一筆而且它有了結果，就搶結果檔寫 `{"kind": "terminal", "decision": ...}`、不輸出決定（錯誤結果裡是 `The user doesn't want to proceed with this tool use` 開頭或含看板的拒絕訊息算拒絕，其他算允許）；截止前會再看一次，看到就不輸出 `deny` 加 `interrupt`。在 Claude 的確認畫面按 No 或 Esc 時，Claude 會立刻結束 hook（SIGTERM），對話紀錄裡還沒有結果：hook 收到 SIGTERM 時啟動脫離的 `board-ask.py observe --ended <提問檔>`，把它的程序 ID 記成 `watcher_pid` 才結束；它讀對話紀錄 10 秒，看到允許或拒絕就搶結果檔寫 `terminal`，什麼都沒看到（例如 Agent 被關掉）就不動，`settleAsks` 等它結束後才標已中斷。有 `watcher_pid` 時看板不再接受作答；萬一看板在它記下之前已搶到答案，它把提問檔記成 `sent` 並寫 observed 檔（對話紀錄裡的實際結果），卡片照「已填回」或「已在終端機拒絕」與「你在看板的選擇沒有被採用」標示。2.1.310 對 No 與 Esc 寫下完全相同的紀錄（拒絕的結果與 `toolDenialKind: user-rejected`，之後另一筆 `[Request interrupted by user for tool use]`），所以兩者都算在終端機拒絕，狀態是 `terminal_denied`（「已在終端機拒絕」，RATI-ASK288-1）；Claude 的選單提問被 Esc 中斷仍是已在終端機中斷。兩筆以上對不出差別時不判定。看板的答案先搶到時，hook 輸出後在提問檔記 `outcome: sent` 與 `observe_until`（60 秒，`LAT_BOARD_ASK_OBSERVE_SECONDS` 可縮短），並啟動一個脫離的 `board-ask.py observe <提問檔>` 繼續讀對話紀錄，把 Claude 實際採用的結果寫進 `<id>.observed.json`（看不到或對不出時寫 `{"kind": "unknown"}`）。看板依此標已填回、已在終端機回答（`notAdopted`）或結果不明；`observe_until` 過了 10 秒還沒有 observed 檔也算結果不明。
  - Codex 回合已先結束（RATI-EXP-4 r3）：Stop 事件時，同一個 session 還沒有結果檔的權限確認寫 `<id>.stopped.json`（卡片註明它已停下）；之後允許時 hook 在輸出前記 `outcome: allowed`（「已允許，等它執行」，不是結束狀態）。PostToolUse 事件以 session、turn ID、工具名稱與工具輸入（Codex 的權限確認輸入多一個 `description`，比對時去掉）找同一回合裡所有已允許的同樣請求（回合內允許的也算），每一筆都寫 `<id>.executed.json`：只有一筆時是 `kind: executed` 與結果摘要，兩筆以上是 `kind: ambiguous`（「看板無法確認是哪一次執行」）；看板只對回合結束後才允許的那筆讀它。Stop 檢查時還在等、但 stopped 檔晚於 hook 取得允許才寫入時，看板照樣當成回合結束後的允許。看板看到 executed 後由 `notifyExecuted` 以互斥方式寫 `<id>.notified.json` 再交給 `relayToAgent` 傳 `executedMessage`，結果記在 notified 檔；`failed` 刪掉 notified 檔，1 分鐘後再試；看板在傳話途中停掉時同樣讀回結果不明，可以「再送一次」。允許滿 `askExecutionWaitMs`（7 天，`LAT_BOARD_ASK_EXECUTION_WAIT_SECONDS` 可縮短）還沒有 executed 檔就是「7 天內沒看到它執行」，之後才來的 executed 檔不算數。
  - 操作紀錄：作答照下面的方式記；交回終端機、已在終端機回答或拒絕（含看板答案沒被採用）、看板答案結果不明、7 天沒看到執行、對不出執行的提問，`settleAsks` 以 `<id>.noted.json` 搶一次，各記一筆沒有作答的「看板提問」。
  - 主控：主控的權限確認與一般 Agent 一樣寫提問檔（只有 AskUserQuestion 會被擋），卡片顯示在主控資訊頁與 Herdr 分頁的主控頁（`ControllerPage` 依 session ID 篩 `snapshot.asks`）。
- 作答：`POST /api/asks/answer`（`id` 與每題一份 `select`、`other`、`text`；權限確認改傳 `decision` 與選填的 `reason`）。每題都要答；單選取選項標籤，複選以 `, ` 連接，「其他」的文字接在最後。搶到回 200 `accepted`，已被搶走回 409 `taken`（「已有人作答」）；兩者都以 `board-ask` 動作寫進送出紀錄（操作紀錄的「看板提問」）。
- 逾時之後：作答以同樣的互斥方式寫逾時後答案檔 `<id>.late.json`，再交給共用的傳話步驟 `relayToAgent`（`server/agent-control.ts`，與 Agent 頁的傳話同一個隊伍；之後的權限確認逾時傳話與 Codex「已允許並執行」通知也用它）：當下重讀 Herdr 的清單，清單上有就送（有接 hcom 走 hcom 的輸入指令，沒接走 `herdr agent prompt`），讀成功但清單沒有就是 `gone`（不論 hcom 有沒有它），讀不到或指令失敗是 `failed`。送出後逾時後答案檔記 `outcome: relayed`，`gone` 記 `outcome: gone`（回 409 `agent_gone`），`failed` 刪掉逾時後答案檔讓使用者重試。看板在傳話途中停掉時，留下的逾時後答案檔沒有 `outcome`，不確定停掉前有沒有打進去，重啟後這一題標「結果不明，請看對話紀錄」（`relay_unknown`），算結束，看板不自己重送（決策 RATI-ASK286-1：C）。卡片的「再送一次」呼叫 `POST /api/asks/resend`（`id`）：以同樣的互斥方式寫 `<id>.resend.json`，把逾時後答案檔裡的答案再交給 `relayToAgent`，結果同樣記在 resend 檔（`failed` 刪掉 resend 檔讓使用者重試；看板又在重送途中停掉時，沒有 `outcome` 的 resend 檔讀回 `relay_unknown`，可以再按）。訊息格式見 `board/board-asks.ts` 的 `lateAnswerMessage`。
- 中斷與清理：每次重讀前 `settleAsks` 檢查等待中的提問，hook 程序（提問檔的 `hook_pid`）已不在、結果檔也沒有內容時，看板以同樣的互斥方式寫 `{"kind": "interrupted"}`（「已在終端機中斷」），並在它的操作紀錄記一筆沒有作答的「看板提問」；`ENDED_ASK_STATES` 裡的提問（已填回、已逾時、傳話中、已傳話、結果不明、已中斷、已失效，以及權限確認的已交回終端機、已在終端機回答、已在終端機拒絕、已通知、7 天沒看到執行、對不出執行）結束滿 7 天（`ASK_RETENTION_MS`）刪掉它的所有檔案，傳話中的除外。逾時的提問從逾時那一刻算起，仍可作答（`askAnswerable`），答案當訊息傳出。之後新增的結束狀態加進 `ENDED_ASK_STATES` 並給 `endedAt` 就會一起清理。
- 待辦：`snapshot.asks` 在頁面轉成 `AskRow`（`src/lib/board/ask-inbox.ts`），沒結束的（不在 `ENDED_ASK_STATES`）是待辦的一筆，與項目一起排序（`sortEntries`、`groupEntriesByProject`，專案取 Agent 的工作資料夾，Agent 已不在清單時取提問檔的 `cwd`）；結束的併進已處理清單（`mergeProcessed`，依結束時間，還有更早的項目沒載入時，比已載入最舊一筆更早的提問等它那一頁）。點開走 `openAsk`：一般 Agent 到 Agent 頁面，主控的權限確認到主控資訊頁，然後捲到 `[data-ask]` 的題目卡。
- 測試：待辦在 `tests/unit/ask-inbox.test.ts` 與 `tests/browser/ask-inbox.test.ts`；hook 在 `tests/unit/board-ask-hook.test.ts`（暫存共用目錄與假心跳，主控判斷用真的輔助工具讀暫存綁定登記，含兩個程序同時搶結果檔、答案與截止同時發生），安裝在 `tests/unit/board-ask-install.test.ts`（只用暫存設定檔），伺服器端在 `tests/server/board-asks.test.ts`（含重啟）與 `tests/server/board-ask-late.test.ts`（逾時後傳話、失效、讀不到 Herdr 清單、中斷、7 天清理），瀏覽器端在 `tests/browser/board-ask.test.ts`（真的 hook 程序對測試看板提問，含兩個瀏覽器同時送出、逾時後兩個瀏覽器同時作答）。權限確認：hook 在 `tests/unit/board-ask-permission-hook.test.ts`（#284 的 Claude 與 Codex 輸入樣本、假的對話紀錄延遲寫入結果、Stop 與 PostToolUse），伺服器端在 `tests/server/board-ask-permission.test.ts`（逾時後傳話、Codex 已執行才通知、縮短的 7 天），瀏覽器端在 `tests/browser/board-ask-permission.test.ts`（含主控頁）。

## 任務提案

Agent 用 `skills/local/task-proposal/scripts/task-proposal.py` 提出新的自動化任務（#699；核准與畫面是 #760、#761）。

- 送出與撤回：指令經本機 socket（`LAT_BOARD_PROPOSAL_SOCKET`，0600）交給看板啟動並看管的接收程式 `hooks/task-proposal-acceptor.py`。它對每一條已接受的連線用 SO_PEERCRED 取得對方程序，帳號不同就拒收；從那個程序往上找第一個 `claude` 或 `codex` 程序，讀它的 `HCOM_INSTANCE_NAME`、`HCOM_TOOL`、`HCOM_PROCESS_ID`，以 `hcom list --json`（看板的 `LAT_BOARD_HCOM_COMMAND`）裡同一個程序 ID 的紀錄為準取 HCOM 名稱，前後各快照一次程序樹，任一步不成立就拒收並回原因，不進看板。角色從提案者工作資料夾所屬 repo 的 `.lat/sessions/<session>.json` 判斷：active 且名稱與 session 相符是 `controller`，沒有相符紀錄是 `agent`，紀錄讀不出是 `unknown`（照收）；LAT 資料夾（`LAT_BOARD_LAT_DIR`）的 `scripts/_lat_common.py` 載入不了時看板記 `proposal_roles_unknown`，角色一律 `unknown`。撤回要查證到同一個 HCOM 名稱、client 與 HCOM 程序 ID，之後拿到同名的別的 Agent 不能撤回。查證結果經接收程式的標準輸出交給看板（一行一筆 JSON），看板回在它的標準輸入；接收程式結束時看板記 `proposal_acceptor_exited` 並重開（`proposal_acceptor_restarted`），看板結束時關它的標準輸入，它就刪掉 socket 結束。
- 資料夾（`LAT_BOARD_PROPOSALS_DIR`，0700，檔案 0600；格式見 `src/lib/board/task-proposals.ts`）：`<id>.json` 是提案（查證過的提案者、送來的欄位、通過「新增任務」檢查後的任務、Agent 任務說明檔的全文與雜湊），`<id>.result.json` 是結果，先寫暫存檔再 hard link 到位、已存在就失敗，只有第一個結果算數。不通過檢查的提案先寫「無效」結果再寫提案檔，所以不會出現在等待清單。24 小時沒結果寫「已過期」，有結果滿 7 天連同提案檔刪掉（每分鐘與每次讀清單時檢查；「核准中」不刪）。查詢與等待只讀這個資料夾，不需要看板在執行。
- API：`GET /api/task-proposals` 列出等待中的提案（含提案檔的 SHA-256 `contentHash`），`GET /api/task-proposals/<id>` 回單筆與結果；編號格式不對回 `400 {"error":"bad-request"}`。兩者和其他 API 一樣要登入，未登入、登入過期或被撤銷只拿到 `401 {"error":"unpaired"}`。
- 核准與拒絕：`POST /api/task-proposals/<id>/challenge`（`{contentHash}`，回 `{options}`）發一次性挑戰，只給這個提案的這個版本與這個登入，5 分鐘內有效；`POST …/approve`（`{response}`）驗證看板 passkey 後把「核准中」連同核准內容與其雜湊寫進結果檔，任務只照它建立（任務編號 `proposal-<id>`），再改寫成「已核准」或「核准失敗」；寫不進去時留在「核准中」，下次檢查再試。核准內容損壞且任務不存在時記「核准失敗」並推播「任務提案核准失敗」。`POST …/reject`（`{reason?}`，最多 500 字）直接拒絕。測試用登入三者都回 403。登入紀錄事件是 `task_proposal_challenge`、`task_proposal_approve`。
- 核准的 Agent 任務把說明檔全文另存在看板狀態目錄的 `automation/approved/<任務編號>.md`，執行時讀它。
- 結果通知：最終結果（已核准、核准失敗、已拒絕、已過期、無效）以寄件者 `lat-board` 傳一則 HCOM 訊息，收件者按提案者的 session ID 找；`<id>.notify.json` 先寫「通知中」，再改「已通知」或「通知失敗」，看板重啟時仍是「通知中」就記「通知結果不明」，不重送。

## 用量與快取

使用方式與狀態列記錄程式的安裝、移除見[使用說明](../docs/lat-board.md#用量與快取)。實作上：目前階段下方的用量小字，Claude 主控跟它終端機的狀態列同一組數字（四捨五入也一樣，剛好 .5 時取偶數）。閒置與已關閉的主控不顯示；某項讀不到只省略那一項。

- 「上下文已用」是上下文已用的比例；額度是「剩」多少（100 − 已用），依期間寫成 `5 小時額度剩`、`7 天額度剩`、`30 分鐘額度剩` 這類名稱；「快取命中」是最近一次請求從快取讀的比例，快取冷時只顯示 `快取尚未建立`。失效倒數（`20 分鐘後失效`，接在快取後面、換行時不拆開）只有 Claude 主控有，算法同狀態列（剩餘秒數 ÷ 60 取整數），每過一分鐘自動更新，失效後顯示紅色 `已失效`（沒有快取命中可接時整句是 `快取已失效`）。
- 安全範圍的項目隱藏（`usageParts`）：上下文已用 ≤ 10%、5 小時額度剩 > 45%、7 天額度剩 > 30%（其他期間一律顯示）、快取命中 > 80%、倒數 > 40 分鐘、權限為免確認；冷快取與已失效一定顯示。只剩倒數時整句帶快取名稱，例如 `快取 20 分鐘後失效`。全部隱藏或讀不到時整行與資訊圖示都不顯示。行尾資訊圖示（滑鼠停留或點一下）用 `usageDetails` 列出全部數值；「詳細資料」的「執行狀況」列是 `usageParts(…, all)`，什麼都不隱藏。
- 權限模式放最後：寫成 `權限：自動模式`、`手動確認`、`自動接受修改`、`規劃模式`、`免確認` 這類中文；Claude 取自對話紀錄最後一則使用者訊息的模式（Shift+Tab 切換後要等下一則訊息才反映），Codex 取自 rollout 的核准與沙箱設定（例如 `權限：需要時才詢問，檔案權限：可寫入工作區`）。
- 變黃：上下文已用 ≥ 80%、任一額度剩不到 20%、快取剩 5 分鐘以內；已失效用紅色。淺色主題另加粗。
- 精簡樣式（設定的「用量列」，`appearance.usageStyle`）：這是所有已登入裝置共用的設定，存在看板狀態目錄的 `usage-style.json`（`{"style":"detailed"|"compact"}`，權限 600，原子寫入），還沒存過、檔案壞掉或內容不是這兩個值時是 `detailed`（下次存檔會蓋掉壞檔）。`GET /api/usage-style` 讀、`PUT /api/usage-style`（本文 `{"style":…}`）寫，都要登入，回應與事件都是 `{style, revision}`，`revision` 每次存檔遞增（從啟動時間起算，重啟後仍比之前大），頁面只採用比已套用的更新的 revision，所以事件與存檔回應不論誰先到都不會把畫面退回舊值；別的值回 400，存檔失敗回 500 且維持原值、不推送。存檔後看板在事件串流推 `usage-style` 事件，所有開著的頁面立刻套用，新連上的頁面一連上也會收到目前的值，所以其他裝置不必重新整理。頁面只在看板回報存好了才換樣式；存檔失敗時顯示「用量列樣式沒有存成功」浮動通知，按鈕與畫面維持原樣。瀏覽器不再讀寫舊的 `lat-board-usage-style`，頁面載入時會把它清掉。樣式內容：`usageParts(…, { style: 'compact' })` 隱藏與變色同上，文字用狀態列的縮寫：`Ctx 62%`、`5h 40%`、`Cache 70%`、`⏳ 20 min`（一定接在 `Cache` 後面，只剩倒數時是 `Cache ⏳ 20 min`）、`⏳ expired`、`Cache cold`，權限不加前綴，Claude 用英文名稱（`Auto mode`、`Bypass permissions` 等），Codex 寫 `approval on-request`。只影響行內小字；資訊圖示（`usageDetails`）與「執行狀況」列一律是中文全稱。
- Codex 主控：輔助工具的 `board transcript` 從 rollout 最後的 `token_count` 事件算出 `usage`，是看板自己的算法，不一定等於 Codex 畫面上的「context left」：上下文已用 = 最後一次請求的 `input_tokens` ÷ `model_context_window`，快取命中 = `cached_input_tokens` ÷ `input_tokens`，額度取最後一筆方案額度（`limit_id` 為 `codex` 或沒有）的 `rate_limits` 的 `primary`／`secondary`（有幾個就顯示幾個，依 `window_minutes` 命名）；`premium` 這類其他額度的事件不算。
- Claude 主控：這些數字只有狀態列指令拿得到，所以要在狀態列指令前面串上 `scripts/usage-recorder.sh`。它每次狀態列更新時讀標準輸入，把 `context_window.used_percentage`、`rate_limits` 的 `five_hour`／`seven_day`（`used_percentage`、`resets_at`）、`prompt_cache`（`caching_observed`、`warm`、`hit_ratio`、`expires_at`）與寫入時間存成 `$LAT_USAGE_DIR/<session ID>.json`（先寫暫存檔再改名），不存訊息、路徑或憑證；接著把同一份輸入原封不動交給後面的指令，印出它的輸出。記錄失敗（例如沒有 `jq`、目錄寫不進去、輸入不是 JSON）一律略過，不影響狀態列。需要 `bash` 與 `jq`。
- 頁面開著時，用量跟著對話紀錄的推送（`/api/transcript/events` 的 `page.usage`）更新：Codex 隨紀錄檔變動；Claude 另外監看用量檔，只有它變了時只重讀這個檔、不重跑輔助工具。用量檔讀不出來時當成沒有，不影響其他區塊。

## pd 待核准

使用方式見[使用說明](../docs/lat-board.md#pd-待核准)。實作上：

- 伺服器以自己的計時器（`LAT_BOARD_PD_SECONDS`）執行 `pd pending --json`（`server/pd.ts`），只留下 `board/pd.ts` 的欄位（讀取請求的 `files`、`attach`／`add` 的 `attachment` 只留名稱、大小、來源與取代對象的大小，不留 Bitwarden 的附件編號；`item_id` 等其他欄位不送到瀏覽器，`caller_info` 也去掉程序編號、啟動時間與程式種類；缺的欄位當 unknown，只有明確的 `verified: true`、而且名稱、client、來源、程序編號、啟動時間與程式種類都齊全時才算查證過；pd 本身不列密碼），和前一次不同才以 `pd` 事件推給所有頁面，頁面載入時就帶著目前的值（`+page.server.ts`，先畫出來，之後才出現的那一行不會把待辦往下推；看板剛啟動、第一次還沒讀完時例外），新連上的事件串流也一連上就收到。還有請求在等時，剩餘時間每次都變，所以每次都推；頁面從收到的時間起每秒倒數。
- 「核准」在頁面內做 WebAuthn：`POST /api/pd/challenge`（`{"id"}`，要登入）執行 `pd passkey challenge <id>`，只把 `challenge`、`rpId`、`allowCredentials`、`userVerification`、`timeout` 交給頁面（`server/pd.ts` 的 `parseChallenge`）；頁面以 `navigator.credentials.get` 簽章（rpId ouob.net，只能在 https://lat.ouob.net 這類加密且屬於 ouob.net 的頁面），再 `POST /api/pd/approve`（`{"id", "credential"}`，本文上限 64 KB），伺服器只重組 WebAuthn 欄位（`checkAssertion`，全部要是 base64url，其他欄位丟掉）後從標準輸入交給 `pd passkey approve <id>`，接著重讀清單推給所有頁面。驗證全由 pd 服務做（來源網址、網域雜湊、使用者驗證、挑戰值綁定、簽章、計數器）；看板不讀、不傳確認碼，沒有使用者的 passkey 就不能核准。結果：200 核准；409 pd 拒絕（結束碼 77：請求已不在待核准、passkey 沒設定或簽章無效）；503 沒安裝 pd 或連不上服務；502 其他失敗或挑戰值看不懂；400 編號或簽章格式不對（不會呼叫 pd）。頁面先檢查這一頁能不能用 passkey（安全頁面、有 WebAuthn、網址在 ouob.net 底下），不能時視窗標題列顯示一個 ⚠（`.nopasskey`），說明放在提示框裡（`Explainer` 與 `ExplainTip`，滑鼠移上、長按、鍵盤焦點或點一下），也是它與「核准」的 `aria-describedby`，「核准」也不送出。呼叫者標記的說明（`callerNote`：pd 的 notice，或「對方自稱，未驗證」）同樣放在提示框，也是那一行 `summary` 的 `aria-describedby`；長按那一格不會展開卡片（`Explainer` 吞掉長按後那一下 click 時也 `preventDefault`）。卡片不連到 pd 自己的核准頁；伺服器仍照舊讀 pd 給的 `approval_url`（只接受 http／https 網址），只是頁面不再用它。
- 視窗（`PdPending.svelte`）：放在中間欄（`section.inbox`）最前面，不跟著中間欄的分頁切換，但以 `position: fixed` 浮在畫面上，不佔中間欄的版面。寬版的預設位置由頁面以 `.shell` 的 `--col-roster`、`--col-inbox` 與 `--dock-h` 蓋在中間欄上（寬度至少 360px）；拖標題列或右下角（pointer capture）後元件把位置與大小寫在行內樣式，並以 JSON 存進 localStorage 的 `lat-board-pd-window`（`board/pd.ts` 的 `readBox`、`clampBox`：讀回、視窗改變大小時都夾回畫面內並至少 360×200）。手機版（760px 以下）不拖，頁面把它排成貼在指令列上方、全寬的底部面板；正在看內容（`.viewing`）時中間欄本來藏起來，這時頁面把它設成 `display: contents`、只留視窗。收起時，手機的內容畫面在 `.topbar` 下掛一條 `.pd-banner`（絕對定位在標題列下緣，標題列以 `margin-bottom` 讓出它的高度，所以不蓋住內容；桌面版不顯示），點了呼叫視窗的 `reveal()`；視窗的開關以 `bind:open` 給頁面。有請求在等時頁面把 `document.title` 改成「(N) LAT 看板」。「稍後」收成分頁上方的標籤，按了再展開；那個標籤看不到時（手機內容畫面）焦點移到那一條。頁面第一次讀到的請求當作已知，之後不在上一次讀到清單裡的請求（以 pd 給的 `daemon`（服務這次啟動的代號）加編號辨認，因為 pd 重啟後編號從 1 重來；讀取失敗後下一次讀到的都算新的）會把收起的面板再展開。pd 用不到時的那一行小字由頁面畫在待辦清單上方（`.pd-off`）。通知：只有按「開啟通知」才呼叫 `Notification.requestPermission()`；允許後，頁面在背景（`document.visibilityState` 不是 `visible`，或 `document.hasFocus()` 為否）時每筆新請求發一則 `tag: pd-<id>` 的通知，在前景時不發（面板已自己展開）。通知一律經 Service Worker 的 `registration.showNotification()`（Android Chrome 不接受 `new Notification()`，桌面也走同一條路）：`static/pd-sw.js` 由面板掛上時以 `/pd-sw.js`（範圍 `/`）註冊，不快取、不處理 fetch，啟用時 `clients.claim()`（註冊它的分頁不用重新載入就收得到點通知的訊息），只處理 `notificationclick`：關掉通知，找路徑是 `/` 的看板分頁（含不受它控制的分頁），找到就傳 `{type: "pd-open"}` 並 `focus()`，頁面收到後展開面板並把焦點移到它上面；沒有看板分頁就 `openWindow("/")`，新分頁載入時有請求在等，面板本來就展開。沒有 `Notification` 或 Service Worker、註冊失敗、`showNotification` 失敗時都略過通知，不影響頁面（#425）。測試：`tests/unit/pd-sw.test.ts`（點通知的處理）、`tests/browser/pd-notify.test.ts`（前景不發、背景發、各種失敗不擴散）；其他 pd 瀏覽器測試以 `tests/browser/pd-notifications.ts` 的 `fakeNotifications` 記下要顯示的通知。
- 「查看對話」：頁面以呼叫者的 HCOM 名稱（`caller_info.name`，沒有時用自稱的名稱）找名冊主控，再找 Herdr Agent，找到才顯示按鈕；按了把 `{ 對話 ID, 請求時間 = 讀到清單的時間 − waiting, argv, 是否未查證 }` 放進 `pd-look.svelte.ts`，再開那個主控或 Agent 的頁面。`Transcript.svelte` 看到是自己的對話時，以 `transcript.ts` 的 `pdRunPlace` 找：前後 5 分鐘內、指令以 `pd` 開頭的操作，指令每個字都對得上的優先（指令長或有引號時對話紀錄只顯示 `pd …`），再挑時間最近的；對話紀錄只顯示程式名的 Bash／exec 指令（如主控常寫的 `cd /repo; pd run …` 只顯示 `cd …`）排在最後，也算候選，挑時間最近的；還沒載到那麼早時先載入更早的部分。找到就展開那一組操作、捲過去並標上 `.pd-hit`（未查證時加「可能不準」）；找不到或更早的部分讀不到時捲到最新處，並以提示說明原因（更早的對話讀不到，或前後 5 分鐘內沒有執行 pd 的步驟；未查證時再補一句）。看板示意（`scripts/demo-board.ts`）帶三筆待核准請求，其中兩筆的呼叫者對話裡有對應的 `pd run`，並每 5 秒推進它們的時間，像 pd 一樣。
- 「拒絕」是 `POST /api/pd/deny`（本文 `{"id": 正整數}`，要登入），執行 `pd deny <id>`（不需要確認碼），接著立刻重讀一次清單、推給所有頁面後才回應。結果：200 成功；409 這個編號已不在待核准（結束碼 1：pd 的清單已沒有它；77：pd 讀完清單後、拒絕前它剛好被核准或逾時，服務拒絕）；503 沒安裝 pd 或連不上它的服務（結束碼 69）；502 其他失敗；400 編號不是正整數。
- 讀不到時只寫看板自己的說明（沒有安裝 pd、連不上 pd 服務、結束碼或逾時），不轉貼 pd 的輸出；pd 的錯誤不算進看板的錯誤，也不影響其他區塊。
- 看板本身不加密，這些請求內容只應經 HTTPS 代理或在你信任的網路傳送（見開頭）。
- 測試用 `tests/fake-pd.mjs` 代替 pd 與它的服務（待核准清單存在暫存目錄的 `pd.json`，`deny` 會把那一筆拿掉；`passkey challenge` 印固定或指定的挑戰值，`passkey approve` 把標準輸入記到 `pd-assertions.jsonl`，不驗簽章，驗證由 pd 自己的測試負責），不碰真的 pd socket：`tests/unit/pd.test.ts`、`tests/server/pd-server.test.ts`、`tests/browser/pd-page.test.ts`、`tests/browser/pd-inline-approve.test.ts`（Chrome 虛擬驗證器；以 `--host-resolver-rules` 把 lat.ouob.net 指到本機、`--unsafely-treat-insecure-origin-as-secure` 當成安全來源，檢查 pd 收到的簽章確實是 rpId ouob.net、帶使用者驗證、簽在 pd 的挑戰值上）。

## 傳話給主控

使用方式見[使用說明](../docs/lat-board.md#傳話給主控)。實作上：

- 送出前會重讀資料，確認主控仍啟用；對象是閒置或已關閉的主控時改為喚醒（見下節）。不自動重試，也不改走別的管道。
- 每次傳話不論成敗都記在狀態目錄的 `sent-log.jsonl`，在該主控的資訊頁可以看到，所有已登入裝置看到的相同。
- 多行文字以一則訊息送出：行與行之間送的是換行字元（LF），最後才送出 Enter（CR）。文字裡的 CR 會先換成 LF，否則會提早送出。頁面上 Enter 與 Shift+Enter 的規則（寬度 760px 以下或沒有滑鼠時 Enter 換行）在指令列元件裡，輸入法選字時的 Enter 不送出。
- skill 名稱提示：`MessageBox.svelte` 帶 `skillsFor`（收件 client 與工作資料夾；指令列取開著的 Agent 的 `client`／`folder` 或對象主控的 `client`／`workspace`，新建表單取所選 client 與資料夾）時才提示，觸發、篩選與插入規則在 `src/lib/board/skills.ts`。清單由 `GET /api/skills?client=&folder=`（要登入，`folder` 須是完整路徑）提供，頁面依 client 與資料夾各讀一次、5 分鐘後再讀，失敗 30 秒內不重問（`skill-hints.svelte.ts`）。Claude 的照 Claude Code 2.1 啟動時列出的位置讀檔（`src/lib/server/skills.ts`）：`~/.claude/skills/<資料夾>/SKILL.md`、該資料夾往上到 Git 專案根目錄（不在 Git 專案裡就到 `/`）每層的 `.claude/skills`，以及使用者與專案設定 `enabledPlugins` 開著的外掛（`installed_plugins.json` 的 `installPath`）的 `skills/`，外掛的寫成 `外掛名:資料夾`；使用者設定的 `extraKnownMarketplaces` 寫的來源與 `known_marketplaces.json` 不同的 marketplace，Claude 不載入（`claude plugin list` 寫 added but ignored），它的外掛也不列；名稱用資料夾名（與 Claude 相同）。已知限制：Claude Code 內建（`/simplify` 等）與 claude.ai 帳號帶來的 skill（`anthropic-skills:*`）沒有檔案，只有開一個 Claude session（會跑它的啟動 hook）才列得出來，所以不列，與 client 內建指令同樣看待。Codex 的外掛與停用設定取決於它自己的狀態，所以直接問 Codex app server 的 `skills/list`（`LAT_BOARD_SKILLS_COMMAND`，`cwds` 是該資料夾），只列 `enabled` 的（含 Codex 自己裝在 `~/.codex/skills/.system` 的 `system` skill），同一資料夾的答案留 60 秒；問不到回 502，頁面就不提示。描述只取第一句（`firstSentence`）。
- 中斷主控這一回合：對象是 `herdr` 不為空、而且 client 這一回合正在跑的主控（`controllerInterruptible`），回合狀態取自資料裡同一個 session 的 Agent（`agents`），不看主控的 LAT 狀態：狀態來自 hcom 時要是 `working`（hcom `active`）或 `blocked`，來自 Herdr 時（hcom 沒有它）照一般 Agent 的規則，不是閒置或已完成；不在 Herdr 清單上或有未完成的模型切換就沒有停止鈕。送出鈕左邊多一顆 Agent 頁面那顆紅色停止鈕（有沒有打字、有沒有用 `@名稱` 指定別人都一樣，對象永遠是頁面上的主控），按一次就直接呼叫與 Agent 相同的 `POST /api/agents/interrupt`（`session` 是主控的 session ID）。伺服器照 Agent 的規則重讀清單，以 Herdr 這次列出的窗格送 `herdr agent send-keys <窗格> esc`，不在 Herdr 清單上或有未完成的模型切換就拒絕，只試一次；結果照樣寫一行 `agent-action`（`interrupt`）。通知寫「已對 @名稱 送出 Esc。」或失敗原因。主控資訊頁與 Herdr 分頁的主控頁都一樣。

## 喚醒閒置或已關閉的主控

使用方式見[使用說明](../docs/lat-board.md#喚醒閒置或已關閉的主控)。實作上：

- 由指令列喚醒（電腦與手機相同）：對象是閒置或已關閉的主控時，送出按鈕從箭頭圖示改成「喚醒」，旁邊選項按鈕的浮動框裡多出額度提醒，以及「放棄前一次接回」；模型與思考強度在指令列的模型標籤上選（`ModelPicker.svelte`）。

- `POST /api/wake`（`controllerId`、`text`）喚醒一次；`POST /api/wake/abandon`（`controllerId`、`wakeId`）放棄一筆未結案的接回。兩者都要登入，並與傳話排在同一個主控的隊伍裡依序處理，所以同時按兩次也只會接回一次。
- client 是否還在只看 `hcom list --json` 裡有沒有這個主控的 session ID，不看 Herdr 的 Agent 狀態。在就用傳話的輸入指令打進它的輸入框；不在就用 `hcom r <session ID>` 接回，工作區照新建的規則選（專案範圍是主控回報裡的工作區路徑）。清單讀不到就什麼都不做。
- 每次喚醒都寫一行 `sent-log.jsonl`（`kind: wake`），欄位有走的路（輸入框或接回）、送出的文字（送給 Codex 時開頭的 `/lat` 已換成 `$lat`）、目標工作區、接回輸出的 HCOM 名稱、接回的窗格、結果與原因；`extraArgs` 是接在 `hcom r` 旗標後面、給 client 的額外參數，也就是保持權限模式的參數與喚醒時選的模型與思考強度（`choice`）；`switchId` 不為空的是 Codex 切換模型時的接回。
- 權限模式（`permission.ts`）：Claude 接回時不會從對話紀錄恢復權限模式，而是用啟動參數給的，沒給就用使用者預設；`hcom r` 重複它存下的上次啟動參數（最新一筆 `stopped` 事件 snapshot 的 `launch_args`，以 `hcom events --sql` 讀），再接上看板的參數。所以喚醒、切換模型與「已關閉」的接回，看板都讀對話紀錄最後一則使用者訊息的權限模式，在模型參數之前補上 `--permission-mode <模式>`；存下的參數已給同一個模式（最後一個 `--permission-mode`）時不加，讀不到存下的參數就當作沒有。`--dangerously-skip-permissions` 不論前後都蓋過 `--permission-mode`，`hcom r` 也不能拿掉存下的參數：存下的參數有它而紀錄是免確認模式時什麼都不加；是別的模式時另加 `--settings '{"permissions":{"disableBypassPermissionsMode":"disable"}}'` 讓 `--permission-mode` 生效，代價是這段對話之後也切不進免確認模式（使用者於 TOSE-262-AC4 選定；Claude Code 2.1.308 實測）。存下的參數已有同一個設定時只補模式。Codex 不加。補上的參數記在 `wake` 的 `extraArgs`。
- 接回前先寫一行 `wake`（`pending`，未結案），寫不進去就不執行 hcom；hcom 結束後再追加一行 `resume-result` 記結果。看板在 hcom 執行中停掉，或結果那行寫不進去，這筆接回就維持未結案，由下一次喚醒查證。
- 接回結果：結束碼 0 記 `started`、結束碼 2 或逾時記 `pending`，兩者都是「未結案」；其他結束碼記 `failed`，直接結案。接回後看板再讀一次 hcom 清單，記下同 session 或同名 Agent 的 `launch_context.pane_id`。
- 接回開出的新分頁會移到該工作區的最前面（喚醒與切換模型都一樣）：窗格一查到（接回當下，或之後補記 `resume-pane` 時；切換模型的接回只補記，窗格取 Herdr 執行這個 session 的窗格，因為停止後 hcom 清單可能還列著已關閉的舊窗格），看板從 `herdr pane list` 找出它的分頁，再經 Herdr 的連線介面送 `tab.move`（`insert_index: 0`；Herdr 0.9.3 的 CLI 沒有移動分頁的指令）。連線介面預設是 `~/.config/herdr/herdr.sock`，可用 `HERDR_SOCKET_PATH` 指定。移動在結果寫進紀錄之後才做、不等它完成，失敗也不影響接回。
- 切換模型保留原分頁與位置：hcom 有 `herdr-reuse` 這組開窗設定時（`hcom config terminal --info` 列出 `[+] herdr-reuse`），停止前先在舊窗格旁切出一個空白窗格（`herdr pane split`），再做停止前的最後確認（還要在同一個窗格），與停止一起記下（`switch` 或再次停止的 `switch-step` 的 `holdPane`）；確認沒過或寫不進紀錄就關掉它、不停止。舊窗格關掉後分頁靠它留著。接回（`hcom r`）或重新啟動（沒有對話紀錄時）改用 `--terminal herdr-reuse`，以環境變數 `HCOM_REUSE_PANE` 指定那個窗格，client 直接在原分頁執行，不開新分頁，也不移動或改名分頁（`wake` 記下 `holdPane`，補記窗格時遇到它就不移）。每次接回或重新啟動前都再確認這個窗格還在、hcom 還有這組設定；任一不成立或切分失敗時，照舊開新分頁再移動。接回失敗或放棄切換時，留下的空白窗格不會自動關閉。這組設定寫在 hcom 的 `~/.hcom/config.toml`，看板不會替你寫：

  ```toml
  [terminal.presets.herdr-reuse]
  open = ["sh", "-c", "herdr pane run \"$HCOM_REUSE_PANE\" \"bash $1\" >/dev/null && printf '%s\\n' \"$HCOM_REUSE_PANE\"", "hcom-herdr-reuse", "{script}"]
  close = ["herdr", "pane", "close", "{pane_id}"]
  binary = "herdr"
  pane_id_env = "HERDR_PANE_ID"
  ```
- 未結案的接回由後來追加的行結案：`resume-closed` 記結果（`succeeded`、`ended`、`abandoned`），`resume-pane` 補記後來才查到的窗格。每次讀取資料讀到的 hcom 清單上出現該 session，就結案為成功。
- 再次喚醒前的查證依序是：session 在 hcom 清單上 → 結案為成功，改走輸入框；清單上有主控原本的名稱或接回輸出的名稱（含還沒綁定的 Agent）或記下的窗格還在 `herdr pane list` 裡 → 拒絕；記下的窗格已不在 → 結案為已結束，照常接回；沒記到窗格 → 拒絕並回傳可放棄的那一筆（`abandon`）。窗格清單讀不到也拒絕。等待時間只用來顯示提示，不會放行。
- 主控頁按鈕列（`ControllerInfo.svelte` 傳給 `AgentClose.svelte` 的 `before`）在「關閉 Agent」／「關閉」左邊有「無人模式」按鈕（`UnattendedShortcut.svelte`），以機器人圖示加「無人」或「手動」標示目前模式（完整意思在 `aria-label`／`title`），按下在按鈕下方開出與命令列選項相同的無人模式選單（`UnattendedMenu`）；一般 Agent 頁沒有，讀不到無人模式狀態時也不顯示。
- 閒置主控的資訊頁有「關閉」（`ControllerInfo.svelte`），與 Herdr 分頁的「關閉 Agent」共用 `AgentClose.svelte` 與 `POST /api/agents/close`：拒絕條件、確認與結果通知都相同，確認文字一律說明可以從主控資訊頁喚醒接回，與從 Herdr 分頁打開它時相同。按鈕只在這次讀到的 Herdr 清單上有同一個 session ID 的 Agent 時出現，找不到時說明無法從這裡關閉；它有未完成的模型切換時，與 Agent 頁面一樣不顯示按鈕、只說明要先處理切換；進行中的主控同樣在 Herdr 清單上找得到時有「關閉 Agent」（與 Herdr 分頁的主控頁相同），有接 HCOM 或暫停通訊時旁邊另有「暫停通訊」／「恢復通訊」；有未完成的模型切換時照 Agent 頁只說明要先處理切換。關閉後 session 從 hcom 清單消失，下一次讀取資料就顯示為已關閉。
- 測試以 `tests/fake-hcom.mjs`（`list --json` 與 `r`）、`tests/fake-herdr.mjs`、`tests/fake-inject.mjs` 代替真的指令。

## 模型與思考強度

使用方式見[使用說明](../docs/lat-board.md#模型與思考強度)。實作上：

- 參數：Claude 用 `--model <模型>`、`--effort <強度>`；Codex 只用 `-c model="<模型>"`、`-c model_reasoning_effort="<強度>"`，從不用 `--model`／`-m`，因為 Codex 0.162.1 明確的 `--model` 優先於任何 `-c model`，而同一鍵的多個 `-c` 以最後一個為準。新建、喚醒接回與切換的接回都把它們接在 hcom 旗標之後；只帶有選的那一項，但換模型而思考強度保持目前時（切換與喚醒），另外帶上 `current.effort`（Claude `--effort`、Codex `-c model_reasoning_effort`），讀不到就不帶；帶上的值記在接回那行 `wake` 的 `carriedEffort`，不算進 `to`／`choice`。切換時這個值在選定設定時讀一次、記在切換紀錄（`switch` 或之後改選的 `switch-step` 的 `carriedEffort`），繼續切換時改選設定或主控仍在而再次停止，都以當下的紀錄重讀並記下；只是重新接回時沿用記下的值。模型標籤 ⚠ 裡的「繼續切換」旁依這個值顯示會帶上的思考強度，讀不到時顯示提示。Claude 的切換也是停止再接回，看板從不在對話裡打 `/model`、`/effort`（Claude Code 2.1.299 互動對話裡這兩個指令一定會存成新對話的預設，還可能跳確認框）；Claude 沒有指定過模型的限制，重複的 `--model`、`--effort` 以最後一個為準（QA 實測）。
- 目前設定：`board transcript` 的輸出多一個 `current`（`model`、`effort`、`time`），從整份紀錄讀，不管是哪一頁。Claude 取最後一則不是 `<synthetic>`、不是子 Agent 的主控訊息的 `message.model` 與紀錄上的 `effort`，`time` 是那個回合開頭（它之前最後一則不是工具結果的使用者紀錄）；Codex 取最後一個 `turn_context` 的 `model`、`effort` 與時間。頁面以「最新送出的切換」實際送出的時間（`appliedAt`：最近一次帶著它接回的時間，舊版 Claude 打入的切換是打入的時間；喚醒接回帶了選擇時是那次喚醒的時間）比對，所以繼續切換之前跑的舊回合不算：`current.time` 比它晚才算下一回合，有選的項目都相符就清掉提示，否則顯示「切換沒有生效」。
- 等下一回合時顯示的設定（`shownSettings`）：主控資訊頁的標籤讀主控的送出紀錄，Herdr 分頁 Agent 頁面（含在 Herdr 的主控）的標籤讀它的操作紀錄裡的切換（`/api/agents/log` 的 `switches`），兩者都以 `lastApplied` 找最新送出的切換。
- 指令列的模型標籤：對話頁沒開著時，換對象或對象開始、結束時讀一次 `GET /api/transcript` 的 `current`；讀到 `null`（還沒有回合，例如剛新建的主控）時，之後每次看板資料更新都再讀一次，直到讀到為止，所以第一回合開始後不必重新整理頁面（`readsCurrentAgain`）。切換等下一回合確認時也同樣每次重讀。
- 啟動參數：`board launch-args --session-id <ID>` 以唯讀方式開 hcom 的資料庫（`$HCOM_DIR/hcom.db`，預設 `~/.hcom`），讀 `instances` 表該 session 的 `launch_args`（JSON 字串陣列，空字串算沒有參數）。這是 hcom 0.7.29 的內部資料，讀取只在這個輔助工具指令裡，hcom 改版時改這裡即可。看板在第一個 `--` 之前找 `--model`、`--model=…`、`-m`（含 `-m<值>`）、`--oss`；有就停用模型欄，伺服器也拒絕換模型；讀不到則照常允許，畫面提示無法確認。
- `GET /api/model?controller=<ID>` 回傳選項、client 是否在 hcom 清單上與它的狀態、Codex 的啟動參數判斷；`POST /api/model`（`controllerId`、`model`、`effort`，null 表示保持目前）切換一次，兩個都是 null 時繼續未結案的切換。有未結案的切換時一律先處理它，不論 client 在不在。都要登入，並與傳話、喚醒排在同一個主控的隊伍裡。值不在該 client 的清單裡就拒絕。
- 每次切換寫一行 `sent-log.jsonl`（`kind: switch`），欄位有切換前的設定（`from`，讀不到時為 null）、新設定（`to`）、走的路（`restart`；`inject` 只出現在舊版打入的 Claude 切換）、狀態與原因。先寫這行（`stopping`）才執行 `hcom kill`，寫不進去就不停止；之後的進展追加 `switch-step` 行（`stop-failed`、`stop-unknown`、`stopped`、再次停止時的窗格，或繼續時改選的 `to`）。停止前再查一次 hcom 清單，session 仍在、HCOM 名稱與剛才相同、狀態仍是 `listening` 才停止。每次停止（含繼續切換時的再次停止）都先寫下 `stopping` 與這次的窗格，寫不進去就不停止。有未確認停止的切換（`stopping`、`stop-failed`、`stop-unknown`）時，喚醒要接回會被拒絕；喚醒帶的模型同樣依 `board launch-args` 判斷，指定過模型的 Codex 主控拒絕換模型。繼續切換時，session 已經又出現在 hcom 清單上（不論怎麼回來的）就追加 `done` 結案；此時若有改選設定，另開一筆新的切換。接回已經在進行中時不接受改選。停止後的接回是一行 `wake`（`switchId` 指向這筆切換、沒有文字），所以沿用接回的未結案紀錄與再次喚醒前的查證；切換的狀態由這筆接回推得：未結案是 `resuming`，結案為成功是 `done`，其他是 `resume-failed`。
- 停止後的核對：`hcom list --json` 查無該 session，而且停止前記下的窗格不在 `herdr pane list` 裡，最多查 5 次、每次隔 0.4 秒。`hcom kill` 失敗記 `stop-failed`，逾時或核對不到記 `stop-unknown`，兩者都不接回。
- 測試以 `tests/fake-hcom.mjs`（多了 `kill` 與 `listSeries`）、`tests/fake-helper.mjs`（`current` 與 `launch-args`）代替真的指令；輔助工具的部分在 `skills/local/lat/tests/test_lat_panel_model.py`。

## 新建主控

使用方式見[使用說明](../docs/lat-board.md#新建主控)。實作上：

- `GET /api/launches` 回傳可選的資料夾（回報紀錄裡的 `workspace`，去重複、依最新一筆回報的時間排序，附「是否存在」「是否在 Git 專案裡」）與最近 20 筆新建紀錄；`POST /api/launches` 新建一次。兩者都要登入。同一時間只跑一次新建，所以兩次新建不會為同一個專案各建一個工作區。
- `GET /api/browse?q=<輸入的路徑>` 供資料夾輸入框即時搜尋，要登入；`q` 必須是完整路徑（`/` 開頭，或以 `~` 代表看板服務使用者的家目錄），否則回 400。回傳 `path`（正規化後的資料夾）、`target`（`state`：`folder`／`missing`／`not-folder`；`git`：是否在 Git 專案裡，不存在時看最近一層存在的上層；`cannotCreate`：不存在時看板不肯建立的原因，null 表示送出時會建立），以及 `entries`：`q` 最後一個 `/` 之前那一層底下、名稱含有最後一段的子資料夾（不分大小寫，開頭符合的在前、最多 50 個；最後一段以 `.` 開頭才列隱藏資料夾；符號連結指向資料夾的以連結本身的路徑列出，指向檔案或不存在的不列），每個附是否在 Git 專案裡（沿用 `gitRoot()`，連結以實際位置判斷）。那一層讀不到時 `error` 帶錯誤代碼（如 `ENOENT`）、清單為空。已知專案的比對在頁面上做（`src/lib/board/folder-search.ts`，與伺服器共用規則）。
- 是否在 Git 專案裡，與 LAT 啟用時找專案根目錄的方式相同：從資料夾往上找第一個有 `.git` 的目錄。
- 選工作區時只用 `herdr pane list` 的 `cwd` 與 `workspace_id`、`herdr workspace list` 的 `number`，不看 Herdr 的 Agent 狀態。兩份清單只要有一筆不是預期的格式，或專案裡的窗格所在的工作區不在清單上，就當成讀不到而停下，不會新建工作區。看板服務本身不在任何 Herdr 工作區裡，所以呼叫 hcom 時以環境變數 `HERDR_WORKSPACE_ID` 指定目標工作區（hcom 的 herdr 終端在該工作區開分頁）。
- 新建、喚醒與 Codex 切換模型後接回時，hcom 都帶 `--terminal herdr --no-run-here`。hcom 決定要不要把單一 Agent 直接跑在呼叫它的程式裡時不看 `--terminal`：從不是 Agent 的終端機呼叫（背景服務，或拿掉呼叫端身分後的看板）時，它會把主控跑在看板自己的子程式裡，不開 Herdr 分頁、沒有窗格，看板一直等到逾時。`--no-run-here` 讓它一律開新分頁；實測 hcom 0.7.29 接受這個選項，雖然 `hcom <client> --help` 沒有列出。
- 同樣這些呼叫的環境會拿掉呼叫端的 Agent 身分：`HCOM_DIR` 以外所有 `HCOM_` 開頭的變數，`CODEX_HOME` 以外所有 `CODEX_` 開頭的變數，`HERDR_SOCKET_PATH`、`HERDR_CONFIG_PATH` 以外所有 `HERDR_` 開頭的變數（`HERDR_WORKSPACE_ID` 再由看板指定），以及 `CLAUDECODE`、`CLAUDE_CODE_*`、`CLAUDE_PID`、`CLAUDE_EFFORT`、`AI_AGENT`。看板在某個 Herdr 窗格裡啟動時，那個窗格的分頁編號、`HERDR_ENV` 等變數否則會一路傳到新主控的分頁，蓋掉新分頁自己的值；拿掉 `HERDR_` 變數就是不讓呼叫端的身分與所在位置混進新主控。測試時曾看到接回的主控被記成跑在呼叫端的窗格裡，確切原因沒有重現出來（hcom 開新分頁時本身會拿掉 `HERDR_PANE_ID`），看板另外會拒絕停止記在自己窗格裡的主控。看板在某個 Agent 的終端機裡啟動時（例如測試），hcom 否則會把那個 Agent 當成啟動者：新主控成為它的子 Agent，第一則訊息後面還會多一行要新主控把結果回傳給它。拿掉後效果與背景服務相同；`HCOM_TAG` 也因此不會傳下去，啟動輸出的 `Names:` 就是完整的 HCOM 名稱。`hcom list` 等不啟動 Agent 的呼叫不受影響。
- Codex 切換模型要停止主控時，若 hcom 記的主控窗格就是看板自己所在的窗格（看板在 Herdr 裡啟動時的 `HERDR_PANE_ID`），看板拒絕停止並說明原因，不會關掉自己的窗格。
- 執行任何指令前先讀一次面板綁定登記；讀不到就不啟動，因為之後無法分辨新主控與先前同名的 Agent。
- 資料夾不存在時（`stat` 失敗，含指向不存在位置的連結），送出前先判斷能不能建：最近一層存在的上層以 `realpath` 解開連結後必須在家目錄（同樣解開）底下，否則回 409、不建立也不記錄。可以建時，新建主控在讀完綁定登記後、開新 Agent 在確認工作區後才逐層 `mkdir`；中途失敗會把這次建出的層由深到淺移除（只刪空的），記為失敗。新建主控的新資料夾一律 `git init`（在既有 Git 專案裡也是，自成一個專案），不看 `gitInit`；git init 失敗時資料夾留著，記為失敗。紀錄多 `folderCreated: true`。
- hcom 結束碼 0 記為已啟動，結束碼 2 或逾時記為仍在啟動（都不算失敗、不重試），其他結束碼記為失敗。啟動輸出沒有剛好一個名稱時，記為結果不確定，不去猜哪個綁定是它。
- 新建紀錄寫在 `sent-log.jsonl`（`kind: launch`），欄位有 client、所選資料夾、專案範圍、選定的模型與思考強度（null 是 client 預設）、`defaults`（新建當下從 client 設定讀到的預設模型，與依所用模型算出的預設思考強度；讀不到的是 null）、HCOM 名稱、目標工作區、是否先 git init、結果與原因。`GET /api/launches` 另外回傳 `modelOptions`。之後每次讀取資料時，出現 HCOM 名稱相同的綁定，或該名稱在新建之後寫的回報紀錄，就追加一行 `launch-bound` 記下它成為哪個主控；不比對資料夾，所以同一資料夾連開兩次也各自對應。新建前就已經用這個名稱綁定的 session（前一個同名 Agent 留下的）不算；同一個名稱之後被 hcom 再用時，只算給最新那一筆。
- 模式（#656）：`POST /api/launches` 的 `mode` 是 `manual` 或 `unattended`，新建主控不帶時當 `manual`，開新 Agent 帶了回 400。hcom 一印出名稱（還在跑、主控還來不及 activate），看板就在 `sent-log.jsonl` 寫一行 `launch-mode`（`launchId`、`hcomName`、`mode`）；那時沒寫成，hcom 結束後再寫一次。`lat-session.py activate` 在 session 第 1 輪找同名、60 分鐘內最新且還沒有 session 用過的這一行，寫進 session 紀錄的主控層 `unattended = {mode, source: "board-launch:<launchId>"}`；無人的那種由 `lat-unattended.py` 當成預設啟動（尚待目標），第 1 版以 `create --source settings-default --evidence board-launch:<launchId>` 寫入。主控讀的是自己環境的 `LAT_BOARD_STATE_DIR`（看板啟動的 Agent 繼承看板的環境），沒有就用預設的看板狀態目錄。
- 預設值：`GET /api/launches/defaults?folder=<絕對路徑>`（要登入；沒給 `folder` 時只讀使用者層）回傳兩個 client 不帶參數啟動時會用的模型與思考強度（`src/lib/server/client-settings.ts`）。Claude 依序讀 `~/.claude/settings.json`、所選資料夾的 `.claude/settings.json`、`.claude/settings.local.json`，後面的蓋過前面的；`model` 是別名（`opus`、`sonnet`、`haiku`、`fable`，可帶 `[1m]`）時換成完整 ID，思考強度取 `effortLevel`，`modelSettings[<模型>].effortLevel` 有寫時以該模型的為準（`modelEfforts`）。Codex 讀 `~/.codex/config.toml` 的 `model`、`model_reasoning_effort`，有頂層 `profile` 時先取 `[profiles.<名稱>]` 的值。其中一個檔案存在但讀不到或格式不對、Codex 指定的 profile 不存在時，整個 client 都當成讀不到；不讀環境變數、Codex 專案層設定與企業管理設定。表單下拉選單的第一項寫「預設：<模型>」「預設：<思考強度>」，只選模型時思考強度的預設依所選模型；換 client、換資料夾時跟著更新，表單開著時每 15 秒重讀。讀不到或沒寫的項目寫「讀不到 client 設定，交給 client 內建預設」。送出時仍不帶這些值，啟動參數與留預設時相同。「最近新建」與主控的送出紀錄依 `defaults` 寫出具體值（沒有 `defaults` 的舊紀錄照舊）。
- 「尚未啟用」的等待時間用看板的時鐘計算（測試可用 `LAT_BOARD_CLOCK_FILE` 調整）；新建主控頁開著時每 15 秒重讀一次紀錄，所以時間到了不必重新整理。
- 測試以 `tests/fake-hcom.mjs`、`tests/fake-herdr.mjs` 代替真的 hcom 與 Herdr；不在 Git 專案裡的測試資料夾放在上層沒有 `.git` 的暫存目錄。
- 開新 Agent（Herdr 分頁工作區標題的「＋」，網址 `?new-agent=<工作區 ID>`）共用 `NewController.svelte`（帶 `target`）與 `POST /api/launches`：請求多一個 `agent: { tabName }`。伺服器不送 LAT 啟動指令、不檢查 Git 也不 git init（`gitInit: true` 回 400），第一則訊息可以是空的（空的就不帶 `--hcom-prompt`），分頁名稱去頭尾空白後最多 60 字、不能換行；Claude 一樣帶 `--dangerously-skip-permissions`，模型與思考強度參數同新建主控。資料夾不存在時同上建立（不 git init）。紀錄是 `kind: launch` 加 `role: agent` 與 `tabName`，不會配對成主控（`settleLaunches` 跳過）。`GET /api/launches` 另回 `workspaceFolders`：每個 Herdr 工作區最新一筆開新 Agent 紀錄的資料夾（取全部紀錄，不只列出的 20 筆；失敗的不算，那個資料夾已不存在時該工作區不列），表單依序取它、該工作區 Agent 最常用的資料夾、最近用過的資料夾當預設。表單以 `folderDefault` 記下看板自己填入的值：清單讀到後只換掉還是那個值的輸入框，打過字或從清單選過的不動。
- 工作區：兩個表單都送 `workspace`，是 `{ kind: 'auto' }`（依專案挑選，沒有就以專案資料夾名稱新建，即原本新建主控的做法）、`{ kind: 'existing', id }` 或 `{ kind: 'new', label }`（名稱去頭尾空白後 1 到 60 字、不能換行，送出時以所選資料夾為 `--cwd` 建立）。新建主控不帶時當成 `auto`；開新 Agent 不帶回 400。`existing` 在建立資料夾或 git init 之前先查 Herdr 清單，已不在就記為失敗；`new` 建立失敗也記為失敗，兩者都不改開到別的工作區（`src/lib/server/launch.ts` 的 `lookFirst`、`placeIn`）。表單的選單見 `src/lib/board/launch.ts` 的 `WorkspaceOption`：從「＋」打開預設當前工作區，上方「新建」預設自動，每次打開表單都回到預設；這次送出新建了工作區時，選單改指向那個工作區，重送不會再建一個。
- 新建主控與開新 Agent 在 hcom 回報名稱後都會追蹤：伺服器每秒讀一次 `hcom list --json` 與 Herdr 的清單，hcom 清單上這個名稱的 session ID 或 `launch_context.pane_id`，對到 `herdr agent list` 的同一個 session 或窗格，就算出現在 Herdr。接著開新 Agent 有分頁名稱時 `herdr tab rename <分頁> <名稱>`，再以 socket 的 `tab.move`（`insert_index: 0`）移到最前面（主控只移動），追加一行 `launch-followed`（出現時間、沒出現的原因、改名與移動各自的失敗原因），然後重讀資料。連續三次讀得到的 hcom 清單都沒有這個名稱（它也列還在啟動的）就不再等；等到新建紀錄的等待時間（`LAT_BOARD_LAUNCH_WAIT_SECONDS`，預設 180 秒）還沒出現就記逾時，兩種都不改名也不移動。主控的狀態仍以綁定為準，追蹤結果只另外顯示移動失敗或沒出現的原因。「最近新建」的主控紀錄依 `launchLink`（`src/lib/board/launch.ts`）決定按鈕：已啟用且在名冊上的是「看主控資訊 →」；否則 Herdr 清單上有它的 Agent 時是「看這個 Agent →」，開它的 Agent 頁面：已配對到主控的紀錄只認那個 session；還沒配對的以 HCOM 名稱找，同一個名稱只歸時間最新的那筆紀錄（Herdr 分頁開的新 Agent 也算），新建當下已綁在這個名稱上的 session 也不算。失敗的紀錄沒有按鈕。只在使用者按下時換頁，不切換 Herdr 焦點。新建與開新共用同一個隊伍：要等追蹤結束才換下一個，`POST` 則在 hcom 跑完就回應。`GET /api/launches` 的 `launches` 兩種各取最近 20 筆，各自的表單只列自己那種。

## 語音輸入

使用方式見[使用說明](../docs/lat-board.md#語音輸入)。實作上：功能開關記在瀏覽器的 localStorage，連按「待辦」分頁 5 次切換。

- 錄音送到看板伺服器的 `/api/voice`，由伺服器帶著憑證轉給語音辨識服務（見「設定」的 `LAT_BOARD_ASR_*`）；結果用 opencc-js 轉成台灣正體字（`traditional.ts` 的 `toTraditionalChars`，`cn` → `tw`，只轉字、不換用詞；翻譯用的 `toTraditional` 仍是 `twp`、含用詞），Codex 整理的提示也要它保留原本的用詞。放入時只取代選取的文字；錄音最長約 3 分鐘（略短於語音辨識服務的 180 秒上限）。
- 指令列麥克風旁的小按鈕（`VoiceButton.svelte` 的 `picker` 屬性 → `.mic-pick`，和麥克風同一個框；其他地方的麥克風沒有，只在輸入框下方靠右）列出 `enumerateDevices()` 的麥克風（`mic-choice.ts`）。選擇存在 localStorage 的 `lat-board-mic`，每個麥克風共用（`mic-devices.svelte.ts`）；錄音以 `getUserMedia({ audio: { deviceId: { exact } } })` 要求，選的那支不在了（`OverconstrainedError`／`NotFoundError`）就改用系統預設並跳通知。裝置名稱要在瀏覽器允許麥克風後才有，所以打開選單時名稱還是空的就先要求一次權限；選單開著時 `devicechange` 會更新清單。
- 20 個字以內直接放到游標處；更長的先交給 Codex app server 修錯字、去掉口誤與贅字再放入。Codex 失敗、看不懂或逾時就放轉換後的原文，並以通知「Codex 整理失敗，已放入原始辨識文字（原因）」說明。luna 額度用完時（含收到 429 且 CPA 確認額度用完）改由 Haiku 以同樣的提示整理（`LAT_BOARD_HAIKU_COMMAND`，與翻譯共用同一個 30 分鐘的切換狀態，規則見「對話翻譯」的 Haiku 備援），頁面拿到整理後的文字、沒有通知；Haiku 也失敗時放原文，通知寫「Haiku 整理失敗，已放入原始辨識文字（Haiku …）」。失敗紀錄是 `[voice] Codex tidy failed: …` 或 `[voice] Haiku tidy failed: …`，不含語音文字與語音辨識服務的憑證。
- 測試以 Bun 啟動的假語音辨識服務、`tests/fake-codex.mjs`（假的 Codex app server）與 `tests/fake-claude.mjs`（假的 Claude CLI）代替真的服務，不會呼叫外部服務。

## 附件

使用方式見[使用說明](../docs/lat-board.md#附件)。實作上：

- 瀏覽器把檔案切成每塊 256KB 依序上傳：`POST /api/uploads`（`name`、`size`）先建立空檔並回傳 `id` 與完整路徑，再以 `PUT /api/uploads/<id>?offset=<位置>` 逐塊附加；每塊都在 `BODY_SIZE_LIMIT` 預設的 512K 以內，所以傳附件不用調整這個上限。位置不接續、超過宣告大小或單塊超過 256KB 都回 409；超過 `LAT_BOARD_UPLOAD_MAX_MB` 在建立時就回 413。傳完最後一塊之前檔案以開頭加一個點的隱藏名稱存放（完成的檔名開頭不會是點），不會被讀回；未完成的上傳只記在記憶體，看板重啟後要重新選檔，留下的隱藏檔不會被當成附件。
- 檔案存在 `LAT_BOARD_UPLOAD_DIR/<日期>/<16 碼隨機字>-<檔名>`，資料夾權限 700、檔案 600；檔名去掉路徑、控制字元與開頭的點，空白換成 `_`，最長 237 位元組（中文一字 3 位元組，保留副檔名，不會切開一個字）。看板不會自己刪附件，放在 `/tmp` 時交給系統清理。
- 送出時在訊息最後空一行接上「附件：」與每個檔案的完整路徑（一行一個），Agent 自己開檔案；送出紀錄（主控與 Agent）與對話紀錄裡使用者自己的訊息找到這段就改顯示成附件（`AttachmentList.svelte`；Agent 的回覆不受影響）；讀不回來的檔案改寫「檔案已不在」（圖片與影片以外的檔案在顯示時以 `HEAD` 確認一次；點開圖片或 PDF、下載任何檔案時再確認一次，文字檔的預覽則由讀檔本身得知）。附件依輸入框的草稿分組：主控共用一組，每個 Agent 各一組。
- `GET /api/uploads/file?path=<完整路徑>` 讀回附件，只給附件資料夾內（解開連結後）已傳完的檔案，其他一律 404。圖片、影片與 PDF 照類型回應（PDF 為 `application/pdf`、不帶下載標頭，瀏覽器在新分頁用內建檢視器開），並支援分段讀取（影片拖曳進度與文字預覽要用），其他檔案一律以下載方式回應，下載標頭的檔名是上傳時的原名（`uploadedName` 去掉 16 碼前綴，存檔名稱不變）；所有回應都帶 `Content-Security-Policy: sandbox` 與 `nosniff`，上傳的網頁、SVG 或 PDF 不會以看板的身分執行（Chrome 的 PDF 檢視器在 sandbox 下照常顯示，已以 Chrome 144 實測）。
- 檔案種類依副檔名判斷（`attachments.ts` 的 `attachmentKind`）：圖片、影片、PDF、Markdown（.md、.markdown）、文字（常見文字與程式碼副檔名）與其他。點圖片或文字檔開 `AttachmentPreview.svelte` 的視窗（`<dialog>`）。文字預覽以 `Range: bytes=0-204799` 只讀開頭 200KB（204,800 位元組），由 `Content-Range` 的總長判斷是否截斷，切在一個字中間時捨去那半個字；Markdown 用對話紀錄同一個 `renderMarkdown`（不允許原始 HTML、不載入圖片、擋掉不安全的連結），其他文字放進 `<pre>` 當純文字。讀檔時發現檔案已不在就關掉視窗，改寫「檔案已不在」。視窗標題與「下載」用原名；標題只佔一行，`nameParts` 把檔名分成前 3 字、中段、副檔名前最多 6 字（不含前 3 字）與副檔名，太窄時先把中段縮成「…」，再從前面縮那 6 字（也標「…」），前 3 字與副檔名不縮。圖片以 `max-width`／`max-height: 100%` 整張放進視窗，觸控的雙指縮放與單指拖曳由 pointer 事件自己算（`touch-action: none`，只處理 `pointerType` 為 touch），滑鼠不縮放。視窗開著時 `:root:has(dialog.preview[open])` 設 `overflow: hidden`，背後頁面不捲動，關閉後位置不變。

## 示意頁

使用方式見[使用說明](../docs/lat-board.md#示意頁)。實作上：

- `GET /demo/<名稱>/<路徑>`（`src/routes/demo/[...path]/+server.ts`，`trailingSlash = 'ignore'`，讀檔在 `src/lib/server/demo.ts` 的 `serveDemo`）從 `LAT_BOARD_DEMO_DIR/site/<名稱>/` 讀檔，只有 GET／HEAD。登入檢查照 `hooks.server.ts` 的既有規則：沒登入時頁面 303 轉 `/login`（從外站點進來的先重新載入一次）；例外是分享中的示意頁（`sharedDemoRead`：GET／HEAD、路由是 `/demo/[...path]`、第一段名稱在 `<狀態目錄>/demo-share.json` 的 `shared` 裡，而且該資料夾仍是分享時那一個：`demoFolderId` 比對裝置、inode 與建立時間，demo.py 每次發布都換新資料夾，所以重新發布或名稱被重用都會失效），示意網址上 `answerDemoAddress` 有示意登入就照登入給（加分享按鈕），沒有才看 `isSharedDemo`；名單每次請求都重讀（`lib/server/demo-share.ts`），讀不到當成沒有分享。設定用 `GET`／`PUT /api/demo-share`（`{name, shared}`，要登入、測試裝置拒絕；`setDemoShared` 存檔時順便去掉已失效的分享）；測試裝置可讀（讀取請求不經 `TEST_DEVICE_RULES`）。Agent 的分享申請（#744，`src/lib/server/demo-share-requests.ts`）：`demo.py share <名稱>` 寫 `<示意資料夾>/share-requests/<名稱>.json`（`name`、`by`、`at`，以及 `folder`：發布資料夾的裝置、inode 與修改時間 ns，與 `publishedFolder` 同算法），本身不分享任何東西；看板監看這個資料夾，把仍是同一版、還沒分享的申請放進快照的 `demoShareRequests`，待辦最上面顯示 `DemoShareRequestCard`。確認走 `POST /api/demo-share/requests/<名稱>/options`（body `{folder}` 是卡片顯示的那一版，不符回 404；`loginOptions(..., 'alone')`，userVerification required，challenge 只綁這台裝置、這一頁與這一版、用一次）再 `POST .../confirm`（`verifyLogin` 要求驗證過持有人、`recordUse` 收計數器，通過後先讀 `demoFolderId`、再查一次申請仍是同一版，才以先讀的資料夾 `setDemoShared(..., as)`、刪申請；失敗回 403 `passkey_failed`，不用 401 以免頁面當成登出）；`DELETE /api/demo-share/requests/<名稱>` 拒絕。三者都要登入、測試裝置拒絕，記在 `board.login` 的 `demo_share_confirm`。設定開關打開某頁時順便刪掉它的申請。
- 分享按鈕（#745，`src/lib/server/demo-share-button.ts`）：已登入的瀏覽者（示意網址的示意登入，或沒設示意網址時看板 `/demo` 的看板登入）讀 HTML 檔時，`serveDemo` 在原檔位元組後面接一段只含 ASCII 的 `<script>`；其他檔案、沒登入靠分享讀的人拿原檔。腳本在框架內（`window.top !== window.self`）不做事，否則建 `<lat-demo-share>` 接在 `<html>` 最後、內容放在 closed shadow root，宿主以行內 `!important`（`all:initial`、`position:fixed`、右上角、`z-index:2147482000`，低於 demo.py 看圖器的 `2147483000`）定位，頁面 CSS 改不到。按鈕是 `target="_top"` 的連結，到 `<看板網址>/?demo-share=<名稱>`（`src/lib/board/demo-share-link.ts`；用查詢字串不用 `#`，因為從外站點進來的重新載入頁會丟掉 `#`）；`+page.svelte` 在第一次寫歷史紀錄（會換掉查詢字串）前讀到它，`Settings.open({ demo })` 開設定、清掉篩選，`DemoShareSettings` 讀完清單後把那一列捲到中間、聚焦開關並加框（`aria-current`），清單沒有那頁時顯示一行提示。頁面若有 demo.py 的切換列（`body>nav#variants:first-child`），腳本把它的 `padding-right` 設成按鈕寬加 16px，分頁就在按鈕前換行，按鈕垂直對齊第一排分頁。已知限制：UTF-16 編碼的頁面、自己用 `<meta>` 設了 `script-src` 的頁面不會出現按鈕；固定在右上角，捲動時會疊在經過的內容上。
- 路徑以送來的原文逐段解碼（不用 SvelteKit 解碼後的參數），任何一段是空的、開頭是點（含 `.`、`..` 與隱藏檔）或含 `/`、`\`、NUL 就 404；`%2e%2e` 在網址解析時已併成 `..` 處理。名稱的規則與 demo.py 相同。解開連結後檔案要在該示意自己的資料夾內（示意資料夾本身是連到外面的連結也拒絕），而且是一般檔案。
- 以 `/` 結尾讀該資料夾的 `index.html`，沒有就 404，不列目錄；`/demo/<名稱>` 以 308 轉到加上 `/` 的網址（保留查詢字串），頁面的相對路徑才會落在自己的資料夾。
- `/demo` 底下的每個回應，不論誰寫的（示意檔、404、308、沒登入的 303、SvelteKit 的 400／405），都帶 `Content-Security-Policy: sandbox allow-scripts allow-popups`（沒有 `allow-same-origin`，後面接看板自己的那段）、`Cache-Control: no-store`、`Referrer-Policy: no-referrer`：`security-headers.ts` 的 `securityHeaders` 依路徑（`isDemoPath`）決定，`hooks.server.ts` 的 `secured` 與連線守門（`connection-guard.ts`）都照這個路徑套用；其他路徑照舊 `same-origin`。唯一的例外是從外站點進來時看板自己的重新載入頁（`reloadFromHere`，固定內容、不含資料）：它若也在 sandbox 裡，重新載入就又是跨站請求、帶不到登入 Cookie，會一直停在這頁，所以 `handle` 對它不套示意標頭。內容類型依副檔名（`demoType`），不認得的以 `application/octet-stream` 回應。sandbox 讓示意頁成為獨立的匿名來源：讀不到看板的 Cookie，對 `/api/` 的請求不帶登入 Cookie、回應也讀不到。
- 沒設 `LAT_BOARD_DEMO_URL` 時就是上面這樣（sandbox 版）：示意頁的相對路徑檔案要從匿名來源請求，帶不到 SameSite=Strict 的登入 Cookie，所以只保證單一檔案的示意頁。
- 示意網址（`LAT_BOARD_DEMO_URL`，`config.ts` 的 `demoSite`，解析在 `demo-address.ts`）：
  - 分流：只由連線守門決定。它照 adapter-node 的讀法取主機（設了 `HOST_HEADER` 且有送就用它，否則 `Host`），以網址的寫法比對（`demo-address.ts` 的 `normalHost`：小寫、去掉預設的 `:443`），是示意網址時把路徑改寫成 `/__demo-host/…`（`DEMO_HOST_PREFIX`），adapter-node 的建置檔、圖示、`pd-sw.js` 就不會在示意網址出現，並加上標頭 `x-lat-demo-address: 1`（`DEMO_MARK`；用戶端自己送的一律先刪掉）。`hooks.server.ts` 的 `handle` 在來源檢查後、看板登入之前，把帶這個標記的請求全交給 `demo-site.ts` 的 `answerDemoAddress`（`vite dev` 沒有守門，改比 `event.url.host`），其他看板路徑一律不經過。示意網址只接受 GET／HEAD（其他 405），路徑第一段不是合法名稱就 404（`/`、`/api/…`、`/login`、`/_app/…` 都是）。示意檔由 `serveDemo` 以 `/` 為根提供，不加 sandbox（已是獨立來源），帶 `no-store`、`no-referrer`。
  - 登入交接：示意網址沒有有效的登入 Cookie 時，產生隨機的 state，設 `<登入 Cookie 名稱>_demo_state`（`Path=/__login`、HttpOnly、Secure、SameSite=Lax、400 天），303 到 `<LAT_BOARD_URL>/demo-login?to=<路徑與查詢>&state=<state>`。看板的 `/demo-login`（`src/routes/demo-login/+server.ts`，照一般登入檢查；從示意網址轉來算跨站，先經重新載入頁拿回登入 Cookie）確認 `to` 解析後仍在示意網址、第一段是合法名稱（`demoReturnPath`，`//`、`\`、完整網址、`javascript:` 都 400），發 60 秒的一次性代碼（只存在記憶體，綁裝置 ID、state 與 `to`），303 到 `<示意網址>/__login?code=…`。示意網址的 `/__login` 一拿到代碼就刪掉（不論成敗），要在時限內、帶著同一個 state Cookie（別的瀏覽器拿到代碼也沒用）、裝置仍登入著，才設登入 Cookie `<登入 Cookie 名稱>_demo`（值是裝置 ID 加上以啟動時隨機金鑰算的 HMAC；只限示意主機、`Path=/`、HttpOnly、Secure、SameSite=Lax、一天）並 303 回 `to`；否則 403。state Cookie 只換新、不刪除：示意頁自己的腳本也在示意網址上執行，瀏覽器不讓腳本在同名同路徑的 HttpOnly Cookie 位置上另設一個，所以它無法換成自己選的 state、把這個瀏覽器的示意登入換成別台裝置的代碼；放在別的路徑或網域的同名 Cookie 會讓請求帶著兩個，交換時看到兩個就拒絕。已知限制：腳本若設大量 Cookie 讓瀏覽器逐出這個 HttpOnly Cookie，就能再放自己的；但要先有一台已登入看板的裝置才拿得到代碼，結果也只是這個瀏覽器的示意登入換成那台裝置（示意內容每台都一樣），看板登入不受影響。比對 HMAC 與 state 時先比位元組長度，非 ASCII 的偽造值照一般無效處理。之後每個請求都以 `findDeviceById` 重查裝置，登出或撤銷後立即失效；看板重啟後金鑰換新，下次打開時再交接一次。
  - 看板這邊：設了示意網址時 `/demo/<名稱>/…` 303 到示意網址的同一路徑（保留查詢字串），`demo.py` 印的看板網址就一直可用。看板不認示意網址的 Cookie（登入只看 `DEVICE_COOKIE`）。示意網址與看板同站（只差子網域）時，示意頁送到看板的請求會帶看板的 SameSite=Strict Cookie，所以 `handle` 拒絕 `Origin` 是示意網址的所有非讀取請求（403 `demo_origin`，記一行 `demo_origin_refused`）；讀取請求的回應示意頁讀不到（沒有 CORS）。
- 測試：`tests/server/demo.test.ts`（sandbox 版：登入、標頭、路徑跳脫、連結、不列目錄、404）、`tests/server/demo-site.test.ts`（示意網址：轉址、交接、代碼重用／過期／別的瀏覽器／裝置登出、偽造 Cookie、只給示意檔、轉回目標、看板不認示意 Cookie、`Origin` 檢查）、`tests/unit/demo-site-config.test.ts`（設定檢查）、`tests/browser/demo-sandbox.test.ts`（sandbox 版的切換列、錨點與隔離）、`tests/browser/demo-site.test.ts`（真 Chrome 經測試用 HTTPS 代理開兩個同站主機：模組腳本、fetch、圖片、樣式、網頁字型都載入，讀不到看板；分享按鈕的位置、不受頁面 CSS 影響、不蓋切換列分頁、框架內沒有、點了到看板設定那一列）、`tests/unit/demo-share-button.test.ts`（按鈕腳本只含 ASCII、接在原檔後、連結與文字）。分享按鈕在 sandbox 版的點擊在 `tests/browser/demo-sandbox.test.ts`。

## 版面與外觀

使用方式見[使用說明](../docs/lat-board.md#版面與外觀)，自訂樣式的變數表也在使用說明。實作上：

- 設定裡的字級都寫成 `max(<大小>, var(--min-font, 0px))`，新加的字級也要照這個寫法。
- 主控資訊頁的 Herdr 位置（在「詳細資料」裡）以工作區與分頁的名稱和第幾個顯示，由 `GET /api/herdr-place?controller=<ID>`（要登入）讀 `herdr workspace list` 與 `herdr tab list`；分頁的第幾個依清單順序計算，每次看板資料更新時重讀；看板移動接回分頁不會改變看板資料，所以移動成功後另外推送 `tab-moved` 事件，開著的頁面收到就重讀。
- 開著的畫面寫在網址裡（`?item=<key>`、`?controller=<ID>`、`?launch`、`?agent=<session ID>`），瀏覽器歷史紀錄照層級記，最多三筆：列表、Agent 或主控頁（含兩個新增表單）、從它們打開的項目（`src/lib/board/navigation.ts`）。主控的 Agent 頁就地打開項目時，網址是 `?agent=<session ID>&item=<key>`，也算項目那一層；不在待辦時先往前讀已處理的項目，都找不到才退到 Agent 頁。從中間欄打開項目，或跳到另一個 Agent、主控時，先退回列表那一筆再加一筆，所以前面還留著的紀錄會一起清掉，往前也回不到舊的順序；中間那一下不會顯示列表。退到待辦列表時的捲動位置記在列表那一筆歷史紀錄裡，重新整理後也找得回來；不在待辦的項目會在「已處理」往前讀更早的頁找到為止；從別處直接開帶畫面的網址時，在它前面補一筆待辦列表。只為重新整理與返回使用，不保證網址拿到其他裝置的行為。
- 以 App 方式開啟時（`inInstalledApp`），最後的畫面與中間欄分頁以同一種查詢字串存在 IndexedDB（資料庫 `lat-board-last-screen`，讀寫與「還在不在」的判斷在 `src/lib/board/last-screen.ts`）。每次換畫面或分頁就以 `strict` 交易寫入，不靠頁面離開的事件；交易完成後，程序被結束也不會遺失，通常只要幾毫秒（`strict` 另外要求瀏覽器確實寫入儲存裝置，但規格只把它當成提示，不保證斷電時也在）。不用 `localStorage`，因為 Chrome 至少等 5 秒才寫進磁碟，這之前程序被結束就會遺失。只存這一份。啟動時最多等 1 秒讀取，讀不到或太慢就照常顯示列表，並保留紀錄。網址是 `/`、沒有查詢字串、歷史項目也沒有看板寫過的深度，才算新的載入；這時由 `navigation.svelte.ts` 還原：伺服器照舊畫列表，頁面啟動並讀到紀錄後以 `arrive` 補列表再放上次的畫面，所以不會與伺服器的內容不一致，返回順序也和直接開那個網址相同。不在待辦的項目照樣往前讀已處理的項目。確定不存在就顯示列表並改存列表（Agent 頁上的項目也一樣，不停在 Agent 頁）；畫面所用的來源或已處理的項目沒有讀完整時，先顯示它後面的列表或 Agent 頁但保留紀錄，並在那一筆歷史項目標上 `boardStandsIn`，重新載入也不會清掉；使用者之後換畫面或分頁就照常記下。
- 還原前不閃出列表：紀錄要等頁面啟動後才讀得到，所以 App 每次新的載入 `/`，`src/app.html` 的啟動腳本都在第一次繪製前標上 `data-resuming`，`app.css` 只在 `display-mode: standalone` 時讓頁面透明；顯示上次的畫面或列表後由頁面拿掉，頁面程式沒啟動時 4 秒後自動拿掉。
- 從別的網頁以整頁載入來到看板、再按「上一頁」回來時頁面會重新載入，不瞬間還原：瀏覽器暫存的離開頁面會一直占著即時連線，純 HTTP/1.1 下同一主機最多 6 條，幾頁暫存頁就會讓目前這頁的請求（翻譯、傳話、載入更早）一直卡住，所以離開時暫存頁面就結束連線（`src/hooks.client.ts`）。看板內點擊切換不受影響。
- 舊分頁要載入的程式檔已不存在（重新建置後）或下載中斷時，頁面自動重新整理一次（`src/lib/board/module-reload.ts`）；重新整理後 60 秒內又失敗就停在錯誤畫面，不會一直重新整理。
- SvelteKit 3.0.1 在「上一頁／下一頁」進到它沒記錄的歷史項目後會丟 `cannot set a property of undefined` 並卡住換頁（[sveltejs/kit#17500](https://github.com/sveltejs/kit/issues/17500)，修正 [#17671](https://github.com/sveltejs/kit/pull/17671) 尚未合併）。看板在建置瀏覽器端程式時套上同樣的一行修正（`vite.config.ts` 的 `fixKitHistory`），用 Bun 或 npm 安裝都一樣；SvelteKit 那段程式改了就讓建置失敗，這時確認新版是否已含修正，有就拿掉這個 plugin。
- 用量列樣式與對話翻譯偏好由看板統一保存、所有裝置共用；其餘版面設定只記在各自裝置的瀏覽器裡（清單見使用說明）。

## 錯誤紀錄

看板出錯時寫一行 JSON 到標準錯誤，背景常駐時由 systemd 收進 journal：

```bash
journalctl --user -u lat-board -o cat | grep '"layer":"lat-board"'
journalctl --user -u lat-board -o cat | grep '"message":"client_error"' | jq .
```

每行都有 `ts`（UTC）、`level`、`logger`、`layer`（固定 `lat-board`）、`message`（事件名），請求中寫的行另有同一請求共用的 `request_id`（沿用請求的 `x-request-id`，沒有就自產）。除了下面的登入紀錄，只記四種事件，不記一般請求，也不記 4xx 的拒絕（題目已改版等）：

| `message` | 何時寫 | 其他欄位 |
| --- | --- | --- |
| `http_error` | 任何 API 或頁面回應狀態 ≥ 500（例如輔助工具失敗的 502、寫不進送出紀錄的 500），也包括看板自己在處理請求前就出錯的 500 | `method`、`path`、`status`，以及回應裡的 `reason`、`error`、`logError`、`detail`（SvelteKit 錯誤頁的訊息），各最多 2000 字 |
| `unhandled_error` | 伺服器端沒被處理的例外（同一請求另有一行 500 的 `http_error`，連 SvelteKit 在請求處理前就失敗也是） | `method`、`path`、`exc_type`、`exc_message`、`traceback` |
| `client_error` | 瀏覽器端的錯誤：頁面變成 Internal Error、沒被處理的 `error`／`unhandledrejection`、或 Vite 預載程式檔失敗（`preloadError`），由頁面送到 `POST /api/client-error` | `kind`、`exc_type`、`exc_message`、`traceback`、`url`、`route`、`user_agent`、`device_id`；內容見下 |
| `transcript_push_failed` | 對話紀錄有更新時，送給某個開著的頁面出錯（同一段對話的其他頁面照常收到） | `client`、`session_id`、`exc_type`、`exc_message`、`traceback` |

不寫密碼、裝置 token、答覆與訊息內文：

- 伺服器端的 `http_error` 與 `unhandled_error`：每一行從回應或例外取來的文字，都先把該請求內容裡的 `text`、`note`、`password`、`code`（不論請求宣稱的內容類型；含去頭尾空白、換行統一、JSON 跳脫後的樣子與其中每一行）和該請求 cookie 的裝置 token 換成 `[omitted]`；Node 引述無法傳給指令的參數（`Received …`）、`JSON.parse` 引述讀不懂的內容（`"…" is not valid JSON`，含截短的）也一樣，網址去掉查詢字串與 `#` 之後。只引用答覆其中幾個字的原因認不出來。
- 瀏覽器的 `client_error`：頁面送來的錯誤訊息是任意文字，伺服器分辨不出其中有沒有答覆，所以一律不照原樣記，只記伺服器自己檢查後寫的內容。`exc_message` 只有認得整句的已知錯誤才記一個固定說法（Svelte 錯誤碼如 `svelte:each_key_duplicate`，常見的引擎訊息如 `cannot read a property of undefined`、`not a function`、`invalid JSON`、`network request failed`，其中提到的名稱不記），其餘記 `[omitted]`；`exc_type` 只收內建的錯誤類型（`Error`、`TypeError` 等），`kind` 只收四種來源，不符合的記 `[omitted]`；`traceback` 只留這次建置真有的腳本檔（伺服器列出 `build/client/_app/immutable` 下的檔案）裡的位置，最多 50 個，多的以 `…[truncated]` 標示；頁面把呼叫紀錄保留到 50 層（`Error.stackTraceLimit`，Chrome 預設只有 10 層，會被 Svelte 內部占滿）。每個位置用建置時產生的 source map 換回原始檔案與行列，記成 `at src/routes/+page.svelte:行:欄 (/_app/...js:行:欄)`；找不到 map 或對不上時只記打包位置 `at /_app/...js:行:欄`。頁面開著跨過一次部署時，它跑的是舊建置的腳本，這次建置沒有那些檔案：部署會把之前建置的 source map 留在 `build/sourcemaps/`（留 30 天，見 `scripts/deploy.sh`），所以這種位置仍換回原始檔案，記成 `at src/...:行:欄 (/_app/...js:行:欄, another build)`；map 已不在的只在最後一行計數 `[n frames from another build]`。比對網站時，請求的 host 與頁面自己回報的網址 host 都算看板的（反向代理可能送不同的 Host）。函式名稱、訊息行、其他網站與不存在的檔案都不記，開發模式沒有建置所以不記位置；`url` 只記看板的頁面（`/`、`/login`），其他路徑記 `[omitted]`；`route` 是當時畫面的 SvelteKit 路由 ID，只收看板真有的頁面（`/`、`/login`、`/login/test`），其他記 `[omitted]`；頁面還沒啟動就出錯（程式檔載入不了）時沒有路由 ID，改用網址路徑對應（看板的路由都沒有參數，路徑就是路由 ID），對不上的不記。`user_agent` 取自請求標頭，最多 500 字。以上每個欄位也再濾一次該請求的裝置 token。

source map 只給伺服器用：建置時（`vite.config.ts`）以 `hidden` 產生、從瀏覽器的輸出拿掉並去掉原始碼內容，放在 `build/sourcemaps/`，不在對外提供的 `build/client/` 裡，打包後的 `.js` 也沒有 `sourceMappingURL`。

`/api/client-error` 只收已登入裝置（未登入回 401、不寫）；整個請求超過 64K 字回 413；同一裝置每分鐘最多記 10 筆，其餘回 429 不寫。只寫標準錯誤，不另存日誌檔。

**登入紀錄**（`logger` 是 `board.login`，`lib/server/auth-log.ts`）：每個登入與 passkey 端點包在 `audited(事件, handler)` 裡，依它回的回應寫一行：2xx/3xx 是 `success`（開始類端點是 `start`），其餘是 `failure`，`reason` 取回應的 `error`（429 記 `locked`），handler 丟例外記 `exception` 再丟出去。每行都有 `result`、`client_ip`（`locals.clientAddress`）、`user_agent`（最多 500 字）與有的話 `device_id`；route 經第二個參數補 `device_id`（新登入的裝置）、`passkey_id`、`cause`（`passkeyCause`）。事件與欄位的意思見[使用說明的登入紀錄](../docs/lat-board.md)。`login_locked` 由 `loginLimit` 的鎖定回呼寫，從 `AsyncLocalStorage` 拿到當下請求的事件（`during`）與來源。只記伺服器自己的錯誤碼與欄位，請求內容（密碼、數字、登記碼、WebAuthn 回答）、cookie 與公鑰都不寫，`tests/server/login-log.test.ts` 收集測試送過的這些值並檢查輸出裡沒有。

瀏覽器拒絕建立或使用 passkey 時，登入頁與設定頁把錯誤名稱送到 `POST /api/login/passkey-error`（`{ flow, name }`，免登入）：只收 `application/json`（跨站的表單與純文字由 SvelteKit 擋），`sec-fetch-site` 有值時必須是 `same-origin`；超過 1024 字（不論有沒有 `content-length`）回 413；`flow` 不在四種之內回 400；同一位址每分鐘 10 筆、所有位址合計每分鐘 100 筆，其餘回 429 不寫。`name` 只收 WebAuthn 會丟的錯誤名稱，其他記 `other`。

## 開發與測試

```bash
bun run dev -- --host 0.0.0.0 --port 7110
bun run check
bun run test           # 單元測試（tests/unit/）：不啟動伺服器、不開瀏覽器；裸跑 bun test 也只跑這層
bun run test:server    # 先建置到 build-test/，再跑 tests/server/：以暫存目錄與假的輔助工具啟動伺服器
bun run test:browser   # 先建置到 build-test/，再跑 tests/browser/：伺服器加無頭 Chrome
bun run test:all       # 先建置到 build-test/，再跑以上三層
```

測試分三層放在 `tests/unit/`、`tests/server/`、`tests/browser/`；共用的 `harness.ts`、`browser.ts`、`fake-*.mjs` 與 `fixtures/` 在 `tests/` 底下。後三個腳本的建置輸出到 `build-test/`（不進版控），測試伺服器只從那裡啟動，不會改寫常駐看板正在用的 `build/`；正式的 `bun run build` 仍輸出到 `build/`。`harness.ts`（`fixture.fetch` 與等待啟動）和 `https-proxy.ts` 送到測試看板的每個請求都經 `tests/fresh-fetch.ts` 開新連線，失敗時不重送；真實瀏覽器會重複使用連線，所以這些請求測不到重複使用連線時的行為（`tests/server/harness-requests.test.ts`）。`test:server`、`test:browser`、`test:all` 是整套測試，Agent 要經整套測試閘門執行（登記在 repo 根目錄的 `.suite-gate.json`）。

## 看板示意

`bun run demo` 用測試用的建置（`build-test/`）、假資料和暫存資料夾啟動真的看板，可用 `--css` 套上一份樣式檔當 `user.css`，讓人在瀏覽器裡先看樣式改完的樣子，再決定要不要裝。不碰常駐看板（7100）、它的狀態與登入。

```bash
bun run build:test
bun run demo --css ./proposed.css          # 預設 0.0.0.0:7110
bun run demo --css ./proposed.css --port 7111 --host 127.0.0.1
```

- 不給 `--css` 就是預設外觀；`--port 0` 由系統挑；不收 7100。
- 啟動後印出網址連接埠、登入密碼與 TOTP 金鑰（含 QR code；都是測試用的固定值，驗證器 App 加過一次，之後每次示意都能用），Ctrl-C 或 SIGTERM 結束，暫存資料夾一併刪掉。要先 `bun run build:test`；它輸出到 `build-test/`，不會改寫常駐看板用的 `build/`。
- 資料有兩個主控、待決題、Herdr Agent、已關閉的 Agent、額度與一則看板提問；程式在 `scripts/demo-board.ts`，種資料的方式和測試的 `tests/harness.ts` 相同。只有假資料，所以允許來源設為任何位址（`0.0.0.0/0, ::/0`），其他機器的瀏覽器也打得開。
- **不會把常駐看板登出**：cookie 只認主機名稱、不分連接埠，兩個看板用同一個主機名稱開時，同名的登入 cookie 會互相蓋掉。所以示意看板的登入 cookie 叫 `lat_board_demo`（由設定 `LAT_BOARD_COOKIE_NAME` 指定），常駐看板維持 `lat_board_device`；不管用哪個主機名稱開，兩邊的登入互不影響。
- 測試：`tests/unit/demo-board.test.ts`（參數）、`tests/server/demo-board.test.ts`（真的啟動：樣式套上、cookie 不帶 Domain 且名稱獨立、SIGTERM 後資料夾刪除）；`tests/server/cookie-name.test.ts`（預設名稱不變、換名後只認新名稱）。

測試檔不得寫死 `/tmp/` 之類的固定暫存路徑，要用 `mkdtemp(join(tmpdir(), …))` 開暫存資料夾並在結束時刪掉；`tests/unit/no-hardcoded-tmp.test.ts` 掃描 `tests/` 底下的 `.ts`、`.mjs`、`.js`，發現就失敗並列出檔案與行號。

測試不讀寫真實的 `.lat/`、綁定登記或回報紀錄，也不會對真實的主控輸入文字或送出答案。測試用 Node 啟動伺服器，PATH 上沒有 Node 時改用執行測試的 Bun，所以只有 Bun 的主機也能跑完整套（`bun run test:all`）。瀏覽器測試找不到 Chrome 或 Chromium（`CHROME` 有指定時只找它）就失敗並寫明原因，不會略過。測試伺服器和瀏覽器測試用的 Chrome 都綁連接埠 0，由系統挑一個沒人用的，所以不受主機上其他服務占用的連接埠影響，測試也不需要設定連接埠。瀏覽器測試的 Chrome 不會比開它的測試程式活得久：Linux 上以 `setpriv --pdeathsig KILL` 啟動，測試程式不論怎麼結束（含 SIGKILL），系統都會立刻收掉它；也不給它 D-Bus，讓它留在測試所在的 systemd scope，因此它也讀不到系統的深淺色設定，一律以淺色畫面開啟，要深色的測試自己用 `Emulation.setEmulatedMedia` 指定。它的使用者資料夾（`/tmp/lat-board-test-chrome-*`）裡有 `lat-test-owner.json`，記下測試程式與 Chrome 的程式編號和啟動時間；每個測試程式第一次開 Chrome 前會清掉擁有者已不在的資料夾與 Chrome，只依這些記號辨識，不比對程式名稱，別的測試程式還在用的不動。沒有記號的舊資料夾超過 10 分鐘、且 Chrome 自己的 `SingletonLock` 指向的程式已不在時才清。測試：`tests/browser/chrome-lifetime.test.ts`。

瀏覽器擴充功能（例如 Dark Reader）會在頁面啟動前，在樣式表旁邊插入或搬動節點；樣式表放在頁面元件的範本裡就會讓首頁變成錯誤頁，所以一律放在 `<head>`。

```bash
bun run build:test && bun run repro:hydration   # 無頭 Chrome 模擬這些改動；有一種讓看板壞掉就以 1 結束
bun run repro:hydration --serve none       # 只啟動已登入的假資料看板，給裝了真實擴充功能的瀏覽器開
```

需要本機有 Chrome 或 Chromium（可用 `CHROME` 指定），使用測試連接埠起點加 12 與加 13 的兩個連接埠。

`tests/browser/back-navigation.test.ts` 也用無頭 Chrome（同樣可用 `CHROME` 指定，使用起點加 29 與加 30）在真的瀏覽器裡走返回與重新整理。

`tests/browser/last-screen-page.test.ts` 在同一個 Chrome 設定檔讓分頁當掉、再開新分頁（`sessionStorage` 與歷史紀錄是新的，資料庫還在），確認 App 回到最後的畫面；另以 PID 結束整個瀏覽器、再用同一個設定檔開啟，確認剛換的畫面沒有遺失；不閃出列表的測試用 Chrome 的 App 視窗（`--app`），在每個 animation frame 檢查頁面的透明度與顯示的是列表或畫面，不是擷取實際畫面。

`tests/browser/page-navigation.test.ts` 也用無頭 Chrome（使用起點加 72 與加 73）在同一分頁以整頁載入輪流開主控頁、Herdr Agent 頁與已關閉 Agent 頁（桌機與手機寬度各三輪），確認暫存的頁面不占住連線、翻譯照常完成；並確認從別的頁面按上一頁回到看板時重新載入、即時更新照常、指令列草稿仍在。

`tests/server/status-poll.test.ts`（狀態輪詢：變更在間隔內推到頁面、沒變不推、沒頁面不讀、讀不到沿用、慢讀不重疊、傳話或中斷後補讀）。`tests/browser/agents-page.test.ts` 以同樣方式（使用起點加 32 與加 33）在電腦與手機寬度操作「Herdr」分頁（含傳話、中斷、關閉與操作紀錄），並檢查畫面不會左右捲動。傳話與中斷的伺服器端行為在 `tests/server/agent-control.test.ts`（起點加 34），關閉在 `tests/server/agent-close.test.ts`（起點加 35），切換模型、繼續切換與放棄切換在 `tests/server/agent-switch.test.ts`（起點加 37）。暫停與恢復通訊在 `tests/server/agent-pause.test.ts`，暫停紀錄的讀寫在 `tests/unit/pause-records.test.ts`。

`tests/browser/skill-hints-page.test.ts` 以同樣方式在指令列（電腦與手機寬度）與新建主控、開新 Agent 表單檢查 skill 名稱提示；Claude 的 skill 寫在測試暫存的家目錄與專案資料夾，Codex 的由假的 Codex app server（`tests/fake-codex.mjs`）回答。

`tests/browser/model-defaults-page.test.ts` 以同樣方式（使用起點加 44 與加 45）檢查新建主控與開新 Agent 表單的預設項目，以及新主控第一回合開始後不重新整理頁面，指令列模型標籤就顯示實際模型；client 設定寫在測試暫存的家目錄，不讀真的 `~/.claude`、`~/.codex`。

寬版底部指令列的版面規則：單行時目標標籤、輸入框文字與送出按鈕的垂直中心相差不超過 2px；輸入框隨多行內容長高時，標籤與按鈕都貼齊輸入框最下面一行，位置不跳動；送出按鈕在輸入框框線內的右側，輸入的文字不會跑到按鈕底下。量測（深色與淺色、整體大小 80／100／150 %）：

```bash
bun run build:test && bun run measure:commandline   # 無頭 Chrome；違反規則就以 1 結束；使用測試連接埠起點加 16 與加 17
bun scripts/measure-commandline.ts --serve     # 啟動已登入的假資料看板，再用 scripts/measure-commandline.py 以 WebKit 量同樣的案例
```

手機寬度（760px 以下）的指令列分兩行：迴紋針與麥克風由 `CommandLine.svelte` 自己放（`MessageBox` 的 `tools={false}`，麥克風呼叫它的 `insert`），寬版時仍在輸入框左邊、外觀與放在框內時相同；手機時外層改成 `display: contents`，以 `order` 排成第一行只有輸入框，第二行迴紋針、模型與思考強度、麥克風、選項按鈕（浮動框有權限段或「放棄前一次接回」時才顯示）、收起鈕（最右）。模型標籤的選單在手機改從指令列左側往上展開。`tests/browser/command-line-layout.test.ts` 檢查寬版一行與 360、390px 兩行的順序、每個按鈕點得到、沒有橫向捲動，以及收起後能再展開。

錯誤紀錄的伺服器端在 `tests/server/server-log.test.ts`（起點加 63），格式與限頻本身在 `tests/unit/log.test.ts`；`tests/browser/client-error-page.test.ts` 用無頭 Chrome（起點加 64 與加 65）讓頁面變成 Internal Error，檢查 journal 那一行（含換回的原始位置與路由 ID）。source map 的換算在 `tests/unit/source-maps.test.ts`；載入失敗自動重新整理的判斷在 `tests/unit/module-reload.test.ts`，真實瀏覽器在 `tests/browser/module-reload-page.test.ts`；上一頁／下一頁的 SvelteKit 修正在 `tests/browser/history-info-lost.test.ts`。

封存與 30 天保留的期限都用看板的時鐘計算。測試以 `LAT_BOARD_CLOCK_FILE` 指定一個檔案，內容是一個 ISO 時間，看板就把它當成現在；沒有設定或檔案讀不出時間時用系統時間。
