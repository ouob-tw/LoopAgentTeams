---
name: hcom-spawn-legacy
description: "僅供舊版 LAT 或明確指定舊版時使用。召喚其他 client 的 Agent 透過 HCOM 協作時使用：叫一個 Codex 或 Claude 查資料、實作或互相審查，涵蓋模型與 effort 預設、啟動參數與核對、任務交代格式、存活與額度處理、以 tag 收尾。"
---

# 透過 HCOM 召喚 Agent

你是**召喚者**：選模型、啟動、交代任務、追蹤存活、向使用者回報、收尾。被召喚的 Agent 彼此直接溝通，你不逐句轉達。

需要獨立 worktree、多人同時改同一批檔案，或要完整的討論→Spec→Tickets→QA 流程時，改呼叫 /lat-legacy。

## 選模型與 effort

使用者沒指定時，依任務查下表。前後端分工只看任務，不因為目前 client 的內建 Agent 做不到就改分工。

| 任務 | 模型 | 起始 effort | 卡住時依序升級 |
| --- | --- | --- | --- |
| 前端，複雜以外 | `claude-sonnet-5-5` | `medium` | 換 `claude-opus-5-5` `medium` → `high` → `xhigh` → 換 `claude-fable-5-2` `medium` |
| 前端，複雜 | `claude-opus-5-5` | `medium` | `high` → `xhigh` → 換 `claude-fable-5-2` `medium` |
| 後端實作，複雜（須符合其一：跨三個以上模組、改資料結構或對外介面、試過一次仍找不出原因；否則走「複雜以外」） | `claude-opus-5-5` | `medium` | `high` → 換 `gpt-6.3-astra` `high` → 換 `claude-fable-5-2` `medium` → `high` |
| 後端實作，複雜以外 | `gpt-6.2-sol` | `medium` | 換 `claude-opus-5-5` `medium` → `high` → 換 `gpt-6.3-astra` `high` → 換 `claude-fable-5-2` `medium` → `high` |
| 機械性工作 | `claude-sonnet-5-5` | `low` | `medium` → 換 `claude-opus-5-5` `medium` → `high` → `xhigh` → 換 `claude-fable-5-2` `medium` |
| 資安相關實作 | `claude-opus-5-5` | `high` | `xhigh` → 換 `claude-fable-5-2` `medium` |
| 程式審查（前後端都適用） | `gpt-6.3-astra` | `medium` | `high` |
| QA | `gpt-6.1-terra`；需要 passkey／虛擬認證器，或要檢查登入工作階段邊界（過期、撤銷、未登入）時，直接用 `gpt-6.1-sol` | `medium` | 結束時仍有無法證實的項目（證據不足）或卡住，改召喚 `gpt-6.1-sol` `medium` 的 QA 接手那些項目；再卡住、或直接用 sol 的 QA 卡住，升 `high` → 換 `gpt-6.3-astra` `medium` |
| 分析師（/analyst） | `claude-fable-5-2` | `medium` | `high` → `xhigh`；Fable 不可用才換 `gpt-6.3-astra` `medium` |
| 其他或混合 | 依任務內容選上面一列 | | |
| 使用者或呼叫的技能指定的模型 | 照指定 | 照指定，沒說就 `medium` | 不換模型，沿 `low` → `medium` → `high` → `xhigh` 一次升一級 |

**怎麼歸類**（拿不準就選較高的一級）：

- 機械性：照明確的 Spec 做、沒有設計決定。例：依清單改名或改文字、同一種改法套到多個檔案、照既有風格補測試、更新文件或技能文字、修明顯的測試失敗（拼字、漏 import）。做到一半發現 Spec 不完整或需要判斷，就停下回報，由召喚者改派高一級。
- 複雜以外：範圍清楚、原因已知。例：加欄位、調整單一 API 的回傳格式、用既有元件做新按鈕、修原因已知的 bug。
- 複雜：跨檔案或跨模組的功能、原因不明的 bug、設計資料結構或介面、需自行權衡多個方案。
- 資安相關實作：改動碰到登入／權限、密碼／金鑰、加密、輸入驗證，不看上面三級，一律走這列。
- QA 直接用 sol：看驗收項目，不看改動主題；任一項符合表中 QA 列的例外條件就算。

`claude-fable-5-2` 除分析師外只當升級終點，其他任務沒有預設用它。

只用該模型支援的 effort。升級到最後一格、該模型最高可用級別或使用者給的上限仍卡住，就回報使用者。怎樣算卡住、升級與換模型的操作步驟，見 [references/troubleshooting.md](references/troubleshooting.md) 的「卡住時升級 effort」。

使用者的指定優先於上表：

- 只說「Codex」時用 `gpt-6.1-sol` `medium`（程式審查照表，Spec 審查照 LAT 的指定）；只說「Claude」時，表中模型本來就是 Claude 的列照表走；預設是 GPT 的列改用 Claude：後端實作複雜以外用 `claude-sonnet-5-5` `medium`，複雜用 `claude-opus-5-5` `medium`，程式審查用 `claude-opus-5-5` `medium`，QA 用 `claude-sonnet-5-5` `medium`。
- 升級路線在派工時定下，寫進任務檔，卡住時照它走，不重新查表。表中模型沒被「只說」改掉的任務，走表中該任務列的升級欄。被改掉模型的任務：「只說 Claude」的後端實作複雜以外同「前端，複雜以外」、複雜同「前端，複雜」、程式審查用 `claude-opus-5-5`，升級 `high`；其餘被改掉的任務（QA、「只說 Codex」的實作）不換模型，沿 `low` → `medium` → `high` → `xhigh` 一次升一級。
- 指定了 effort 上限時，升級不超過它。
- 指定表外模型時，先用工具查該 client 的可用模型，必要時查官方文件，確認正確 ID、可用性與支援的 effort。能唯一對應就用；有歧義或無法使用才詢問，不擅自換模型。不支援 `medium` 時用已查證的可用級別並說明。
- Claude CLI 啟動時不驗證模型 ID，打錯的 ID 照樣啟動並顯示在畫面上，所以啟動成功不代表 ID 正確。

啟動時明確傳入模型 ID 與 effort，不依賴隱含預設。

### 用自己 client 的內建 Agent 時

模型與 effort 照上面同一套規則，用 client 支援的欄位傳入。權限受宿主限制，把 CLI 參數寫進 prompt 不等於生效。內建機制套不上必要設定時，改用支援的 HCOM 外部 Agent；仍不可用就回報使用者。

## 啟動

啟動一次完成：先照下節「第一則任務訊息」把任務寫成檔案，啟動指令用 `--hcom-prompt` 帶上指向它的一句話，Agent 一開就收到任務。

tag 用 `<自身名稱>-<主題>`，主題一兩個英文小寫單字（`review`、`docs`、`api-probe`）。HCOM 會把 Agent 名稱變成 `<tag>-xxxx`，所以同一位召喚者開的每組都認得出來，也能用 `@<tag>-` 一次傳給整組；它只比對完全相同的 tag，要傳給多組就逐組指定或列出名稱（`@<自身名稱>-` 傳不到 `<自身名稱>-<主題>` 的各組）。

```bash
hcom 1 codex --tag <自身名稱>-<主題> --go --name <自身名稱> \
  --model gpt-6.1-sol -c 'model_reasoning_effort="medium"' --yolo \
  --hcom-prompt 'Your task from <自身名稱> is in <任務檔絕對路徑>. Read that file and follow it.'
```

```bash
hcom 1 claude --tag <自身名稱>-<主題> --go --name <自身名稱> \
  --model claude-opus-5-5 --effort medium --dangerously-skip-permissions \
  --hcom-prompt 'Your task from <自身名稱> is in <任務檔絕對路徑>. Read that file and follow it.'
```

Codex 預設加 `--yolo`，Claude 預設加 `--dangerously-skip-permissions`，讓被召喚的 Agent 不會停在確認畫面卡住協作。`--yolo` 同時關掉確認與 sandbox。這些啟動參數不擴大任務授權範圍，任務邊界寫在任務檔裡。主機裝有派工把關 hook 時，缺這些參數的派工指令會被擋下，放行的派工會在背景自動核對，不符、無法核對或 Agent 停在確認畫面時通知你（兩者措辭不同，見 spawn-guard.md 第 5 步）；Codex 停在模型滿載時背景會先送一次 `Continue`，5 分鐘沒恢復再通知你；停在其他 API 錯誤或額度用完時直接通知你並附上錯誤內容，依通知由召喚者處理；召喚失敗（client 立刻結束，或 3 分鐘內一直沒出現在 `hcom list`）時關掉 hcom 為它開的空 HERDR 視窗並通知你；安裝方式見 [references/spawn-guard.md](references/spawn-guard.md)。

使用者指名 agy（Antigravity）時用 `hcom 1 agy --tag <自身名稱>-<主題> --go --name <自身名稱> --dangerously-skip-permissions --hcom-prompt '…'`，要指定模型再加 `--model`、`--effort`（ID 見 `agy models`，去掉結尾的 effort）。只有 agy 的 hook 設定裝好 host-guard 時才帶這個旗標；沒裝好就不帶，並告訴使用者 agy 會逐一詢問權限。

使用者指定 HERDR workspace 時，先 `herdr workspace list` 查目標 ID，再 `HERDR_WORKSPACE_ID=<目標ID> hcom 1 <client> --terminal herdr ...`。未指定就照常執行，Agent 會開在呼叫端所在的 workspace。

### 啟動後核對

啟動輸出的 `Names:` 只印 base name，完整名稱是 `<tag>-<base>`，用 `hcom list --name <自身名稱>` 取。Claude 有時超過 10 秒的就緒等待而回報 `Still launching`，那不是失敗，重查 `hcom list` 即可。

`hcom term <名稱> --name <自身名稱>` 看畫面核對三項：

| Client | 模型與 effort | 權限 |
| --- | --- | --- |
| Codex | 底部狀態列 `<模型名> <effort>`（如 `GPT-6.1-Sol medium`） | 開場 `permissions: YOLO mode` |
| Claude Code | 開場 `Opus 5.5 with <effort> effort`、底部 `Opus 5.5 <effort>` | 底部 `⏵⏵ bypass permissions on` |

Claude 列的模型名與 effort 是傳 `claude-opus-5-5` 加 `medium` 時的樣子。畫面要對得上你實際傳的那一組，不是表上寫的值。帶任務啟動的 Agent 立刻開工，開場那幾行常已捲走：改看底部，畫面上找不到的項目照「接回已關閉的 Agent」末段讀 session 紀錄核對。

`hcom list --json` 的 `tag`、`directory`、`tool` 欄位核對 tag 與工作目錄。從回傳或畫面確認不到的設定，回報時標為未確認，不宣稱已生效。

## 第一則任務訊息

寫成 Markdown 任務檔，放在被召喚的 Agent 讀得到的絕對路徑（有 runs 或成果目錄就放那裡），啟動時照上節用 `--hcom-prompt` 帶上指向它的那一句。只放這一句、不把整份內容塞進 prompt：Agent 畫面上只多一行，背景核對讀畫面時不會被任務內文裡的字樣誤判；內容含 backtick、換行也不必處理 shell 引號；任務檔也留作紀錄。

之後的追問、補充與改派才用 `hcom send @<agent> --name <自身名稱>`，內容含 backtick、換行或程式碼時用 `--file <訊息檔路徑>`，純文字用 `--`。

固定欄位，缺一項被召喚的 Agent 就得猜：

```markdown
目標：<要達成什麼，含判斷完成的依據>
範圍與不能碰的地方：<可以改哪些檔案／目錄；哪些不准動>
工作目錄：<絕對路徑>
其他 Agent 與分工：<名稱> 負責 <什麼>；需要對方的東西直接找對方，不經我轉達
完成時回報：成果位置、測試結果（整套測試附閘門紀錄：指紋或 `suite-gate.py status` 查得到的那筆，回報前不再重跑）、未完成事項
回報對象：<自身名稱>
溝通語言：Agent 之間的所有溝通（hcom 訊息、交接、回報）一律使用英文
等待：只有要收訊息時才用 `hcom listen N`，輸出一律完整讀，不導向 `/dev/null`、不只接 `tail`／`head`；listen 回傳的訊息會被標為已讀，丟掉輸出就等於漏收。固定延遲（例如 GUI 截圖前等畫面更新）用 `timeout N tail -f /dev/null || true`，N 只取幾秒；它不是 `sleep`、不碰 HCOM 訊息，和 HCOM 注入說明裡的「不用 sleep」不衝突
卡住回報：同一個驗收目標連續 3 輪「修正 → 部署 → 驗證」（沒有部署步驟就「修正 → 驗證」）都沒通過，第 3 輪失敗時立刻回報我，附失敗證據與下一個待驗證假設；目標通過或改變就歸零重算
<僅限實作者與 QA 直接互相協作時，否則刪掉這行：協作收尾：只由 QA <名稱> 回報我。全部通過或觸發卡住回報時，附測過的 commit、實作者的整套測試閘門紀錄與 QA 證據；實作者不另外回報結果>
<僅限操作使用者已登入瀏覽器的任務，否則刪掉這行：貼上下節「瀏覽器任務的真人驗證」的規則>

回報方式：`hcom send @<自身名稱> --name <你的名稱>`。忘記語法就跑 `hcom <指令> --help`，不要猜。
訊息一律指定對象：`@<名稱>` 給個人、`@<tag>-` 給一組。不帶 `@` 的 `hcom send` 會發給所有 Agent，禁止使用。
"沒有人看你的對話視窗，不需要在視窗輸出說明，所有回報都用 `hcom send`"，此規則務必完整轉達。
```

### 瀏覽器任務的真人驗證

任務要被召喚的 Agent 操作使用者已登入的瀏覽器時，第一則訊息要帶上這段規則，讓它不必自己翻技能：

```markdown
真人驗證：在這次已授權的瀏覽器任務中，遇到簡單的「確認你不是機器人」點選或勾選，自己點過去並繼續，不停下來找我。
仍要停下來回報：密碼、兩步驟驗證碼、信箱或簡訊驗證碼等只有使用者有的東西；試一次仍過不了的拼圖類驗證。
任務範圍、停止條件與帳號／安全邊界不變。
不適用於你正在建置或測試的產品自己的自動登入流程（例如該產品登入時的驗證碼、簡訊、風控）：那類情況照該產品規格，規格要求交給使用者就交給使用者。
```

## 回報與收尾

工作期間不向使用者公告 Agent 的開啟或關閉，由召喚者自己記錄名稱、session ID、client／model／effort 與工作目錄，使用者要找回時據此接回。任務收尾（含取消或移交）的最後一次回報，只列仍開著的 Agent 與保留原因；全部關閉就不提。使用者詢問時依當下狀態回答。只有兩種情況立即告知：使用者直接要求開啟 Agent，回覆是否開啟成功；使用者需要與特定 Agent 互動，提供名稱及必要操作。回報前核對狀態：

```bash
hcom list --names --name <自身名稱>
```

Agent 確定用不到時，召喚者主動關閉，不必等使用者說「收掉」。以下全部成立才算用不到：

- 成果與必要驗證已保存、回報，且召喚者核對過符合任務；只有 Agent 自稱完成不算。
- 沒有待回的問題、排定的審查／修正／複測、交接中的相依工作或未完成的再委派。
- 沒有進行中的回合或指令；它擁有的程序與資源已清理或交給具名負責者。
- 成果位置清楚，未提交的修改已交代位置與歸屬。
- 使用者沒要求留著它，且是自己召喚的 Agent。

閒置（listening）或單一則完成訊息不等於用不到；不設定時清理。卡住升級 effort 與額度恢復的關閉／接回，依 troubleshooting 的恢復流程。只關 `<自身名稱>-` 開頭的 Agent，使用者自己開的或其他流程的一律保留。

關閉前記下名稱、session ID、client／model／effort、工作目錄與成果位置。關閉不代表可刪除它的 transcript、worktree 或成果。關閉結果不另外回報。

用 `scripts/close-agent.py` 關，不直接用 `hcom kill`：不是 hcom 自己啟動的 Agent（例如從看板開的）`hcom kill` 會回 `No tracked PID` 而沒關掉，HERDR 視窗也會留著。腳本先 `hcom kill`，沒有 tracked PID 時改 `hcom stop`，再關掉該 Agent 的 HERDR 視窗，最後核對名稱已離開 `hcom list`、視窗已離開 HERDR。

```bash
uv run --no-project python <本次實際載入的本技能目錄絕對路徑>/scripts/close-agent.py --name <自身名稱> <名稱>                 # 關一個
uv run --no-project python <本次實際載入的本技能目錄絕對路徑>/scripts/close-agent.py --name <自身名稱> tag:<自身名稱>-<主題>  # 整組都符合條件才用
```

「已關閉」指腳本確認名稱與視窗都不在了。腳本只關 hcom 為該 Agent 記錄、且沒有其他 Agent 或你自己共用的視窗；對不上就不動它。結束碼非 0 時，照輸出列出的剩餘項目（名稱還在、視窗還開著、視窗對不上）處理，處理完才算關閉。

Agent 已不在、視窗卻還留著空 shell 時，`scripts/empty-panes.py` 列出這類空視窗，加 `--close` 關掉；它只認 hcom 開的且 Agent 已不在，或工作資料夾已刪的視窗，裡面只剩停在提示字元的 shell 才算空，你自己的視窗與使用者自己開的終端都不動。

接回會還原對話與工作目錄，但不會還原當時執行中的指令、HERDR 視窗排版或已刪除的 worktree；工作目錄已不存在時，接回前先指定有效目錄並核對。

### 接回已關閉的 Agent

`hcom r` 會重放它記下的上次啟動參數，再接上你附的參數，所以**不要重複傳 `--model` 或 `--yolo`**，重複會讓 Codex 啟動失敗。

需要 HCOM >= 0.7.27。明確指定已記錄的名稱或 session ID，不用 `--last`。一般接回沿用原模型、effort 與權限：

```bash
hcom r <名稱或session-ID> --go --name <自身名稱>
```

權限只靠記下的參數還原，Claude 接回時不會從對話紀錄恢復權限模式。不是由 hcom 啟動的 session（使用者自己開、之後才被 hcom 接手）沒有記下權限參數，接回後會回到 Claude 的預設模式。接回前先查記下的參數：

```bash
hcom events --agent <名稱> --type life --action stopped --full --last 1 --name <自身名稱>
```

看 `snapshot.launch_args`。Claude 原本是免確認模式、記下的參數卻沒有 `--dangerously-skip-permissions` 時，在接回指令最後補上它。

只有要改 effort（例如卡住升級）時，才在指令最後附上已選定的新 effort，模型與權限維持原值：

```bash
hcom r <名稱或session-ID> --go --name <自身名稱> -c 'model_reasoning_effort="<目標 effort>"'   # Codex
hcom r <名稱或session-ID> --go --name <自身名稱> --effort <目標 effort>                       # Claude
```

HCOM 0.7.27 / Codex CLI 0.159.3 實測：未附 effort 接回保留原 low，附上 high 後生效。Claude 的沿用原 effort 與附上 high 覆寫行為僅在 HCOM 0.7.26 / Claude Code 2.1.284 測過，未在 0.7.27 重測。`xhigh` 未實測。這些結果限於已測版本，更新後重新核對。

接回後照「啟動後核對」看畫面，再核對 session ID、工作目錄與 transcript：Codex 看新一輪的 `turn_context`（model、effort、approval_policy、sandbox_policy），Claude 看新一輪的 `message.model`、`effort`／`perTurnEffort` 及使用者訊息的 `permissionMode`。確認目標 effort、原模型與權限，並讓 Agent 接續關閉前的對話；啟動參數或「啟動成功」本身不算驗證。無法確認的項目標為未確認。

## 替 Agent 按鍵

替 Agent 輸入文字、斜線指令或按鍵前，先讀 [按鍵程序](references/key-injection.md)。替 Agent 選選項等於替它做決定，任務訊息沒授權的選擇先問使用者。

## Gotchas

- 新啟動（`hcom N <client>`）和帶 client 參數的 `r`／`f` 預設只印 `LAUNCH PREVIEW`，不加 `--go` 什麼都不會發生。不帶參數的 `hcom r <名稱>` 和 `hcom kill` 直接執行，不需要 `--go`。
- 所有 hcom 指令都要帶 `--name <自身名稱>`，否則身分對不上。
- `hcom listen` 不是計時器：它回傳的訊息會被標為已讀，輸出要完整讀。固定延遲用 `timeout N tail -f /dev/null || true`，N 只取幾秒，更長的等待用 `lat-watch.py alarm`。不用 `sleep`：Codex 會依 HCOM 注入的「不用 sleep」拒跑，Claude Code 會擋長的 sleep。主機裝有攔截 hook 時，丟掉 listen 輸出的指令會被擋下，見 [references/broadcast-guard.md](references/broadcast-guard.md) 的「丟掉 listen 輸出的攔截」。
- `--dir` 只設程序的工作目錄，不會選 HERDR workspace。
- 忘記語法先跑 `hcom <指令> --help`，不要猜參數。

## 禁止全員廣播

`hcom send` 不帶 `@` 對象會發給主機上所有 Agent，包含其他流程的。自己也只發給個人或 `@<tag>-` 群組。主機裝有攔截 hook 時，這類指令會被擋下並提示改法；安裝方式見 [references/broadcast-guard.md](references/broadcast-guard.md)。

## 不發開工確認

已設定 LAT 的 OpenRouter 金鑰時，開工確認檢查會把符合條件的訊息遮罩後送到 OpenRouter。

被召喚後不要對主控只回「收到」「開始做」：主控閒置時每則訊息都會叫醒它。完成、卡住或有問題時再回報。主機裝有攔截 hook 時，這類訊息會被擋下；被誤擋時在指令前加 `ACK_GUARD=off` 重送。安裝方式見 [references/broadcast-guard.md](references/broadcast-guard.md) 的「開工確認攔截 hook」。

## Agent 沉默、卡住或額度耗盡

Agent 久無回應、同一問題反覆失敗（含同一目標連續 3 輪沒通過的卡住回報）、疑似額度用完，或你自己的 HCOM 身分掉線時，讀 [references/troubleshooting.md](references/troubleshooting.md)。
