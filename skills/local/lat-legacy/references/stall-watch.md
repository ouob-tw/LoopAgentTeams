# 停住監控

主控 activate 時，`lat-session.py` 自動在背景啟動 `scripts/lat-watch.py run`；deactivate 停止它，並解除主控自己的等待聲明（記為 `deactivated`），連同已到期但還沒送出的催促與通知一起清掉，之後重新 activate 不會再收到舊等待的到期催促；compact／resume 發現它不在時重新啟動（見 [主控恢復程序](recovery.md)）。每個主控一支，每分鐘檢查一次。所有 worktree 共用主工作區的 `.lat`：以 worktree 路徑當 `--workspace` 啟動的監控，狀態與紀錄也寫到主工作區的 `.lat`，不在 worktree 內另建。以下 `$lat_dir`、`$workspace`、`$tasks` 是主控 activate 時用的 LAT 技能目錄、工作區根目錄與任務卡目錄絕對路徑。

## 技能文字更新通知

activate 在自己的 session 紀錄保存 `skill_dir` 與 `rule_fingerprint`（`SKILL.md`、`references/` 各檔案的內容指紋，含子目錄）。監控每輪只比對該主控 active 紀錄中的技能目錄；程式、面板、快取與檔案時間變動不會觸發通知。舊紀錄沒有指紋時，以監控首次檢查時的內容建立基準，不追溯通知。

文字改變、references 檔案新增或移除時，監控以 HCOM 傳一則 `LAT skill rules updated` 給該主控，列出變動檔案，請它重讀 `SKILL.md` 與變動的 references（移除的檔案不再讀取），不必請使用者重新輸入 `/lat-legacy`。傳送成功後才更新紀錄中的基準，監控程序持續執行時，同一次變動不重複通知；之後再有變動會再通知。重跑 activate 保留已有基準，避免漏掉尚未通知的變動。若監控在傳送成功後、保存新基準前當機，重啟後可能再收到一次相同通知。

讀取或傳送失敗時保持原基準，記錄 `skill-rules-check-failed`，下一輪重試。傳送成功但寫回紀錄失敗時，執行中的監控暫存已送達的指紋，下一輪重試寫回，不重送同一則通知；後續變動以已送達的版本比對。成功寫回記錄 `skill-rules-updated` 與變動清單，位置同下方的 `watch.jsonl`。

## 監控誰、何時出手

監控對象是主控自己，加上 `$tasks` 下（不含 `done/`）`orchestrator` 欄等於該主控、status 還不是 `merged` 的任務卡所列 Agent。卡上有 `native agent：是`（Claude 內建 Agent，沒有 HCOM 名稱；`lat-dispatch.py card --native --agent <名稱>` 建卡時 Agent 名稱原樣寫入，只向 HCOM 核對主控名稱）時只做[必填欄位檢查](#任務卡必填欄位檢查)，不查它在不在 HCOM、不催它；它的狀態由主控的工具通知。hcom-spawn-legacy 單獨召喚、沒有任務卡的 Agent 不在監控內。

紀錄檔或 HCOM 事件有變動就算有進展，計時歸零；但監控自己輸入的完整 `[lat-watch]` 催促、其即時回聲／只有簡短文字（去除前後空白後不超過 200 字元，Claude 的思考區塊不計）的回覆、client 錯誤、檔案歷史快照／附件／回合結束等內部紀錄與同一 session 的相關回合狀態變動不算進展，不會重新催促或延後通知。催促後新的工具操作、檔案修改、較長回覆或傳出 HCOM 訊息仍會歸零；其他 Agent 傳入的訊息仍照原規則計算。無法辨識或讀取催促後紀錄時，沿用原本的變動判斷。HCOM 事件以 `hcom list --json` 提供的 session ID 歸屬，不會把其他同短名 Agent 的事件算進來。沒有進展時：

| 狀態 | 門檻 | 監控的動作 |
|---|---|---|
| `listening`，輸入框空，沒有有效等待聲明 | 10 分鐘 | 在它的視窗輸入一則催促（每段停住只催一次） |
| `active`，畫面其實停在空輸入框（狀態卡在 `active`） | 20 分鐘 | 同上 |
| Codex 紀錄顯示回合已結束，但仍 `active`、輸入框空、沒有有效等待聲明（即使有背景程序） | 20 分鐘 | 同上；催後升級也不因背景程序而停止 |
| 催促後仍沒進展 | 10 分鐘 | 執行 Agent：通知主控；主控：通知使用者 |
| 主控收到通知後該 Agent 仍沒被處理 | 10 分鐘 | 通知使用者 |
| `active`，畫面仍在執行指令 | 20 分鐘 | 通知上一層一次，不催 |
| 主控 `listening`、輸入框空，只有背景指令在跑，沒有有效等待或鬧鐘聲明 | 60 分鐘 | 催主控一次，請它查看並登記 `alarm --pid … --timeout …`；之後照「催促後仍沒進展」通知使用者。執行 Agent 不適用 |
| `blocked`（等核准） | 10 分鐘 | 通知上一層一次，不催 |
| 輸入框有字、有訊息排隊，字 5 分鐘沒變 | 5 分鐘 | 存檔、清空輸入框、通知使用者 |
| 任務卡 Agent 不在 HCOM 清單或為非額度原因的 `inactive` | 連續兩輪 | 通知主控一次，不催；重新出現後重新計算 |
| 當前畫面最後的錯誤是額度用完、模型滿載或程式崩潰（不論 HCOM 狀態），或 HCOM 為 `inactive (failure:rate_limit)` | 立即（程式崩潰須沒有進展滿 20 分鐘） | 通知上一層；執行 Agent 的畫面錯誤每 20 分鐘再通知主控（見下段）；Codex 模型滿載先送一次 `Continue`（見下段）；Claude 額度選單依下節核對額度後恢復，其他情況不催 |
| Claude 畫面最後的錯誤是 `Login expired · Please run /login`，或 HCOM 為 `inactive (failure:authentication_failed)`（Codex 只看 HCOM 狀態） | 立即 | 通知上一層（主控自己則通知使用者）一次，寫明這是登入失效、只有使用者能處理（Claude 用 `/login`）；不催、不代為登入；畫面或狀態恢復後回到一般停滯判斷 |

「上一層」對執行 Agent 是它的主控，對主控是使用者。背景指令還在跑時不算停住（主控只剩背景指令時見上表；要是 client 自己開在另一個 session 的指令，或帶這位 Agent 標記、已脫離 client 的另一個 session 的程序；MCP 服務底下的一切（語言伺服器與它代跑的指令分不開，代跑的指令留在背景時，仍可能被催並通知主控），以及 `lat-watch.py`、`spawn-watch.py`、HCOM 的啟動腳本都不算；MCP 這條只適用 Claude 與 Codex）；但 Codex 紀錄顯示回合已結束、之後沒有新回合或使用者輸入，狀態卻仍是 `active` 時，依上表催促與升級。晚到的同回合完成事件不會推翻回合已結束的判斷，但紀錄變動仍會讓計時歸零。紀錄讀不到或末段找不到回合邊界時，維持原本判斷；Claude 不變。

執行 Agent 已交差並回報時視同等主控，上表的催促與升級都不做，紀錄寫 `delivered-awaiting-orchestrator`：任務卡狀態是 `completed`／`committed`／`merged`，卡片最後存檔前 60 秒起它傳過 HCOM 訊息給主控，之後其他人沒傳來 `inform`／`ack` 以外的訊息，主控也沒再傳訊息給它（主控以 `inform`／`ack` 傳來、已送達，它回到待命且之後沒用任何工具的，視為只是收到，不算；沒有 intent 或 `request` 一律算），而且它在待命、輸入框空、沒有指令在跑。任一條不成立就照上表處理。
等核准與其他非輸入框畫面可能在 `hcom term --json` 回傳 `input_text=null`；監控會把它當成「沒有輸入文字」，不會因此略過 `blocked` 通知。

額度與滿載辨識只看 `hcom term --json` 當前可見畫面的 client UI 結構，不以固定行數猜測本輪邊界。Codex 的 `■` 錯誤後若已出現更新的 `Working`、Agent 回覆、非空白新提示或另一條 `■` 錯誤（即使監控不認得它的內容），就當作舊輪。Claude 的 `● Usage limit reached` 除了畫面上完整的自動繼續時間與 `esc to cancel`，還必須對得上 Claude 紀錄檔末端未被新 user/assistant 回合取代的 system notice；畫面後面有新的回覆、非空白使用者提示或 `Working` 也會判為舊輪。最後一條輸入區分隔線下的 `⚠ Usage limit reached` 則本身就是當前狀態，不依賴模型列。當前狀態列與舊的主錯誤同時出現時，以狀態列的重置時間為準。這些條件不會把舊畫面或 Agent 回覆引用的同段文字當成錯誤。錯誤與重置時間換行時會先合併再辨識。Codex 的額度錯誤包括 `You've hit your usage limit` 與 `Quota exceeded`。

程式崩潰辨識畫面上從第一欄開始、含 `panicked` 的英文行（如 `The application panicked (crashed).`、`thread 'main' panicked at`），以及 `Backtrace`／`stack backtrace` 開頭的行；Agent 回覆、工具輸出與提示都有前綴或縮排，不會被當成崩潰。崩潰之後畫面又出現 client 介面（`›`、`❯`、`•`、`●`、`■`、`╭` 開頭的行、`Working` 或模型列）就算舊錯誤。只看畫面最後的錯誤：捲動歷史裡較早的錯誤、之後已恢復的畫面都不通知。崩潰畫面沒有輸入框（`prompt_empty=null`），不會讓該輪觀察失敗；Claude 崩潰不觸發額度選單恢復。

通知附 Agent、client、畫面可辨識的模型、符合行與重置時間（畫面有寫時）。額度與滿載第一次立即通知；崩潰字樣也可能出現在正常工作的畫面上，所以程式崩潰要等 Agent 沒有進展滿 20 分鐘（沿用 `active` 停住門檻）才第一次通知，期間有進展就重新計時。之後同一個錯誤仍是畫面最後的錯誤、畫面內容沒變時，每 20 分鐘再通知主控一次，訊息寫明畫面已多久沒變。畫面改變但錯誤仍在時從改變那一刻重新計 20 分鐘；錯誤消失（畫面恢復）或 Agent 被關閉（不在清單或 `inactive`）後不再通知。主控自己卡住時仍只通知使用者一次，不重複彈出。Agent 有新進展或收到新訊息不會讓首次通知重發；額度畫面連續兩輪消失，或畫面上的重置時間改變，才重新計算。不會對「已用 90%」之類的提前警告發通知。監控狀態以 `feature_versions.screen_errors=1` 表示支援崩潰辨識與定期再通知，依[更新監控程式後重啟](#更新監控程式後重啟)重新啟動監控後才生效。

Codex 畫面最後的錯誤是 `Selected model is at capacity`、輸入框是空的時，監控不先通知，而是向該 Agent 輸入 `Continue` 並按 Enter。同一次滿載只送一次；送出後 Codex 紀錄檔出現完整的 Agent 輸出紀錄（任何回覆或工具呼叫）就算恢復，之後再次滿載算新的一次，可再送一次。紀錄檔只多了送出的 `Continue`、錯誤、回合紀錄或其他使用者訊息（畫面只有 `Working`），或紀錄檔讀不到、最後一筆還沒寫完，又回到滿載，仍算同一次。送出後換成其他錯誤（如額度用完、程式崩潰）時，改照該錯誤的規則通知。送出 5 分鐘後畫面最後的錯誤仍是滿載，通知上一層「Continue 已送出、5 分鐘沒反應，請換人處理」（訊息含 `Continue was sent`），之後依上段每 20 分鐘再通知主控；期間畫面恢復就不通知。輸入框有字時不送 `Continue`，只照上段立即通知，訊息寫明因輸入框有字而沒有輸入。Agent 已 `inactive` 時不送，也不發 5 分鐘通知。送出或通知失敗時下一輪重試；通知失敗不會再送一次 `Continue`。監控狀態以 `feature_versions.capacity_continue=1` 表示支援，重新啟動監控後才生效。透過 hcom-spawn-legacy 派出的 Codex Agent 由 hcom-spawn-legacy 的背景檢查 `spawn-watch.py` 負責送 `Continue` 與 5 分鐘通知（對象是派工方）：`${XDG_STATE_HOME:-~/.local/state}/hcom-spawn/capacity/<Agent 名稱>.json` 存在，且其中 pid 與啟動時間對應的程序仍在執行時，監控對這個 Agent 的滿載不送 `Continue`、不發第一次通知與 5 分鐘通知（監控在接手前已送過 `Continue` 時也不再發 5 分鐘通知）。監控送 `Continue` 前會鎖住 `capacity/` 目錄再確認一次沒被接手，送出後寫 `<Agent 名稱>.continued.json` 記下時間與紀錄檔路徑、長度，spawn-watch 接手時看到就不重送，5 分鐘從這時起算，紀錄的 `decision` 是 `capacity-covered`；之後每 20 分鐘再通知主控照舊，訊息寫明由 spawn-watch 處理。沒有這個紀錄的 Agent（例如自己開的 Codex 主控）照本段處理。

### Claude 額度選單自動恢復

主控與任務卡上的 Claude 都適用。HCOM 在 `/rate-limit-options` 開啟時可能仍顯示 `listening`，所以監控每輪直接檢查畫面底部的 `What do you want to do?` 選單與確認提示；Herdr 的 `blocked`、HCOM 的 `inactive (failure:rate_limit)` 都不能取代畫面核對。一般核准框、提問及 `/model` 不會被當成這個選單。

1. 先以 `cswap list --json --cached-only` 讀取目前登入帳號與快取用量。這條查詢不切換帳號、不更新登入、不發出網路查詢、不寫檔。cswap 依目前登入身分對應帳號，監控只使用其可供決策的 `usage`，不採用僅供顯示的 `lastGoodUsage`。只有目前帳號的五小時、七天用量皆低於 100% 才處理；資料缺失、格式不符、帳號不明或任一用量已滿，完全不按鍵，下一輪繼續查。
2. 額度可用後重新讀畫面，核對三項或四項的已知選單。游標不在 `1. Stop and wait for limit to reset` 時逐次按向上鍵，每步重讀畫面確認位置；最後再次核對第一項才按 Enter。絕不確認 `Wait here`、`Add funds`、`Switch to usage credits` 或 `Upgrade your plan`。
3. 確認選單已退出且輸入框空白，再在視窗輸入一句以 `[lat-watch] ` 開頭、請它繼續的英文。核對輸入文字後才送出 Enter；不透過 HCOM 傳繼續訊息，因為選單卡住時訊息不會送達。

同一次卡住只操作一次；沒有額度不消耗這次機會。畫面無法辨識、游標不明、選單改變或按鍵結果無法核對時停止，通知上一層一次。已開始按鍵後不自動重試，避免重複輸入；需人工查看失敗原因。額度狀況連續兩輪消失才開始新的恢復機會，單純紀錄或 HCOM 事件變動不會重置。監控不換帳號、模型、計費方式，也不重開 Agent。

`watch.jsonl` 的 `quota-recovery` 紀錄包含截斷畫面、目前帳號用量、每次按鍵、核對結果、繼續文字、跳過原因與通知結果。無額度時每輪仍記錄查詢與跳過。原有額度通知保留；監控狀態新增 `feature_versions.claude_quota_resume=1`，依重啟程序重新啟動監控後才生效。

## 任務卡必填欄位檢查

監控每輪檢查上述監控對象的任務卡（`orchestrator` 欄等於該主控、不在 `done/`、status 不是 `merged`）：`live actions`、`preflight` 或 `視覺驗收` 缺少或值為空時，以 HCOM 傳一則 `LAT stall watcher: task card <檔名>` 開頭的英文訊息給該主控（`--intent request`），寫明卡片檔名與缺少的欄位。只給主控，不通知使用者，10 分鐘內未處理也不升級。

- 這類卡片的 Agent 照常受停住監控，不會被跳過；缺 agent、orchestrator、status 而無法辨識的卡片維持「跳過並記錄」，不做這項檢查。
- 同一張卡片同一內容只通知一次；內容改變後仍缺欄位會再通知；補齊、移到 `done/` 或標為 `merged` 後不再通知，之後再缺才重新計算。
- 已通知的內容指紋保存在 `$workspace/.lat/watch/<主控 HCOM 名稱>/incomplete-cards.json`，監控重啟後不重複通知。通知失敗時下一輪重試，成功後才記為已通知。
- 每次通知（含失敗）在 `watch.jsonl` 記一筆 `task-card-fields-missing`，含卡片檔名 `card`、缺少的欄位 `fields` 與傳送結果。
- 監控只檢查欄位有沒有填，不解析額度內容，不計算已用額度，也不判斷欄位是否該填「無」。

主控收到後依 [任務卡](task-cards.md#現場動作額度) 與 [視覺驗收](visual-acceptance.md) 補上缺的欄位，並把補上的內容傳給該執行 Agent。

## 工作總表到期檢查

監控每輪讀本輪的工作總表（`lat-ledger.py`）：位置取自該主控 active session 紀錄的 `ledger_path`（工作區、HCOM 名稱都要符合）；紀錄沒寫時改用 `run --ledger <絕對路徑>`，兩者都沒有就不做這項檢查。總表讀不到、印記不符或格式損壞時不出手，`watch.jsonl` 記一筆 `ledger-unreadable`（同一錯誤只記一次），已送出的紀錄保留，總表恢復後接著檢查。總表上的負責 Agent 不必有任務卡。

| 列的狀態 | 到期條件 | 監控的動作 | 紀錄 |
|---|---|---|---|
| 已派 | 派出滿 10 分鐘仍未 `start` | 在負責 Agent 視窗輸入 `[lat-watch]` 催促，附 `start` 指令 | `ledger-start-missing` |
| 進行中 | 過預計完成時間 | 同上，請它 `update`（寫原因與新預計時間）或 `done` | `ledger-estimate-passed` |
| 已派、進行中 | 過最晚期限（工具自動設為預計完成後一小時） | HCOM `--intent request` 通知主控，附列編號、負責人、狀態與遲多久 | `ledger-deadline-passed` |
| 同上 | 通知主控成功送達後 10 分鐘，該列狀態、負責人、最晚期限都沒變 | Herdr 彈出通知（標題含「逾期」）加主控對話說明（`--intent inform`） | `ledger-user-notified` |

最晚期限由 `lat-ledger.py` 維持在預計完成後一小時：`start --eta`、`update --eta` 時重算，重派時清空，解除受阻時依當下的預計重算；主控不再填。受阻列不催 Agent，也不算期限。通知主控送達後，該列歷史有任何狀態、負責人或最晚期限的變更（即使之後改回原值，例如受阻後又解除），就不再通知使用者；預計改了，期限跟著變，算新的到期，重新通知主控。

送達規則：
- 每項檢查以「種類＋列編號＋該次到期時間」（派出時間、預計完成或最晚期限）為鍵，狀態是待送（`pending`）、失敗（`failed`）或已送達（`sent`）。只有已送達的才不再送；`reassign` 重派、`update` 改預計都會得到新鍵，重新計算。已送達的紀錄在該列結案或取消前一直保留，受阻後解除、時間改走又改回同一個值都不重送。紀錄只對同一份總表有效：`ledger_path` 換成新一輪的總表時，從頭計算。
- 視窗輸入沿用「回合已結束、可以輸入」判斷：Agent 還在忙就保持待送；輸入框有字、HCOM 傳送失敗、視窗不可用（不在 HCOM 清單或 `inactive`）算失敗，下一輪重試。同一輪停住監控剛對該 Agent 出過手，或一個 Agent 有多項待催，就留到下一輪。HCOM 暫停的對象不送，保持待送。
- 通知使用者時對話說明已送達、只有 Herdr 失敗，下一輪只重試彈出通知（主機沒有 Herdr 時對話說明送達即算完成）。
- 每次送出或失敗在 `watch.jsonl` 記一筆，含 `item`、`due`、`result`（`sent`／`failed`）、`attempt` 與送達內容或錯誤；連續相同的失敗只記第一次。
- 去重狀態存在監控狀態檔 `state.json` 主控項下的 `ledger`，重啟後不重發已送達的檢查；狀態新增 `feature_versions.ledger_due=1`，依[更新監控程式後重啟](#更新監控程式後重啟)重新啟動監控後才生效。送出與存檔不是同一筆操作：每次在送達後、存檔前中斷，重啟後會再送一次，連續中斷會累積重複；正常運作不重複。

## 主控掉線時自停

主控連續 60 分鐘不在 HCOM 清單時，監控自行停止（清單中仍列為 `inactive` 不算查不到）：移除自己的 `.lat/watch/<session-id>.pid`，在 session 紀錄寫入 `watcher_stopped`（停止時間 `at_utc` 與原因 `reason`），在 `.lat/watch/<session-id>.log` 寫一行 `LAT watch stopped: <原因>`，`watch.jsonl` 記 `watcher-stopped`。session 維持 active；之後 compact／resume 時恢復 hook 照常重新啟動監控（見 [主控恢復程序](recovery.md)）。期間主控只要重新出現一次就重新計時，短暫消失不會停止；HCOM 清單讀取失敗算檢查出錯，不算消失。

## 結束回合前

主控與執行 Agent 結束回合前，先做完所有不受待決事項影響的工作並回報。真的只剩等待時，寫明在等什麼再結束：

```bash
uv run --no-project python "$lat_dir/scripts/lat-watch.py" wait --workspace "$workspace" \
  --agent <自己的完整 HCOM 名稱> --for <決策 ID 或 Agent 名稱> --reason '<一句原因>'
```

- `--agent` 填完整 HCOM 名稱（含 tag）。`wait` 使用監控同一個 `hcom list --json` 清單：完整名稱原樣保留，短名解析為唯一以 `-<短名>` 結尾的完整名稱，等待紀錄以完整名稱儲存；撞名或查無名稱時以非零結束碼拒絕，stderr 說明原因，不寫入也不改動原聲明。清單讀取失敗時在 stderr 警告並沿用輸入。
- `--workspace` 必須是主控 activate 時的工作區；執行 Agent 在自己的 worktree 工作時也填主控的路徑，否則監控讀不到聲明。
- `--for` 填一個對象：先比對 `hcom list` 清單，是完整名稱或可唯一解析的短名就當 Agent 名稱（即使決策目錄有檔名以它開頭的紀錄）；不是 Agent 才當決策 ID，須與主控 activate 時 `--decisions` 目錄裡某個檔名（去掉 `.md`）完全相同，不比對開頭。每個 Agent 只保留最後一筆聲明；自己有還沒響的鬧鐘時 `wait` 會拒絕，見 [鬧鐘](#鬧鐘等時間檔案或程序)。
- 同時等多個對象時，用逗號分開（如 `--for D62,impl-sofe`）：全部回覆才失效，只回一位時聲明仍有效，`NO REPLY:` 不被攔下。每個對象都照本節規則解析與檢查，任一個不合格就整筆拒絕。主控加 `--for-pending` 另等 `- session:` 是自己的 pending 待決，加 `--for-my-agents` 另等自己任務卡目錄（不含 `done/`）裡未 `merged` 的 HCOM Agent（不含 `native agent：是`）；兩者可與 `--for` 併用，也可省略 `--for`，合起來沒有任何對象時拒絕。主控每回合用 `--for-pending --for-my-agents` 即可，不必手列名單。
- `wait` 依工作區內 active 主控 session 紀錄，找出負責監控 `--agent` 的主控：主控本人，或其任務卡目錄（不含 `done/`）裡未 `merged` 且列名的 Agent。只查各自的決策目錄，不跨主控合併；找不到負責的主控時照常接受。若任一負責主控的該決策 ID 紀錄已非 `pending`，指令以非零結束碼拒絕，stderr 列出紀錄及狀態，不寫入也不改動原聲明。有任一待決紀錄或讀不出狀態時照常接受。要等使用者回覆或手動操作，先把它記成待決紀錄，再等那個 ID。
- 聲明在下列情況失效：等待其他執行 Agent 的期限到期（附屬 Agent 等自己的主控除外），或下列條件成立：任何人（含等待對象）傳來 intent 不是 `inform`／`ack` 的訊息（`request` 或沒有 intent）、等待的決策不再是 `pending`、等待的 Agent 成功把非 `inform`／`ack` 的訊息傳給自己。任何人傳來的 `inform`、`ack`（含等待對象的）都不使聲明失效，停住監控也不因此催促重新聲明，留到下一回合再讀。監控以雙方在 `hcom list --json` 的確切 session 歸屬核對傳送成功；該 Agent 傳給其他人、可能撞名的短名或僅嘗試傳送都不算回報。失效後若仍在等，處理完新訊息再重新聲明。
- 等待對象自己的訊息與回報另看它的 HCOM 狀態：仍是 `active`（還在執行；Codex 回合已結束的不算）時當作進度，不使聲明失效，也不算多對象的回覆；轉為 `listening`、`blocked`、`inactive` 或已不在清單後，它這段期間傳來的任何訊息（含 `inform`）都使聲明失效或算回覆。讀不到狀態（短名撞名、Codex 對話紀錄讀不出）或等的是自己的主控時，照上一條的 intent 規則。
- 多對象聲明的失效條件：每位 Agent 成功傳來非 `inform`／`ack` 的訊息、每個決策不再是 `pending`，全部成立時失效（原因 `targets-answered`）。列名對象的訊息只算它回覆過，同一位再傳也不使聲明失效；未列名者傳來 `request` 或沒有 intent 的訊息仍立刻失效。`inform`／`ack` 不算回覆。失效後重新聲明時只列還沒回覆的對象（紀錄檔的 `answered` 有已回覆者），已回覆的不會再回。
- 等核准的工具呼叫還在跑時，不需要聲明。主控回合結束時若只剩背景指令在跑，要登記 `alarm --pid <背景程序 PID> --timeout <分鐘>`；Codex 回合已結束、狀態仍 `active` 時，若真的只剩等待，也須聲明等待。
- 成功時 stdout 只印一行摘要（如 `Waiting on 2: worker-a (agent), D62 (decision)`）；要完整聲明 JSON 加 `--json`。失敗時 stdout 沒有輸出，原因只在 stderr。
- 主控以 `NO REPLY:` 結尾而沒有有效等待或鬧鐘聲明時，回合結束檢查會擋一次並印出可直接執行的 `wait --for-pending --for-my-agents` 指令；Claude 主控有背景指令在跑時改印 `alarm --pid <pid> --timeout <minutes>` 的寫法。同回合再結束照常放行。

## 鬧鐘：等時間、檔案或程序

需要稍後繼續時，在主控工作區登記鬧鐘再結束回合；不必另外聲明等待，也不要用背景程式傳訊息給自己，HCOM 會拒收。

```bash
# 30 分鐘後叫醒自己
uv run --no-project python "$lat_dir/scripts/lat-watch.py" alarm --workspace "$workspace" \
  --agent <自己的完整 HCOM 名稱> --after 30 --reason 'Continue after the cooldown'
# 等絕對路徑出現，最久 60 分鐘
uv run --no-project python "$lat_dir/scripts/lat-watch.py" alarm --workspace "$workspace" \
  --agent <自己的完整 HCOM 名稱> --file <結果檔絕對路徑> --timeout 60 --reason 'Read test results'
# 等程序結束，最久 60 分鐘
uv run --no-project python "$lat_dir/scripts/lat-watch.py" alarm --workspace "$workspace" \
  --agent <自己的完整 HCOM 名稱> --pid <程序 PID> --timeout 60 --reason 'Check the completed command'
```

三種條件恰好選一種。`--after` 與 `--timeout` 接受 1 到 720 的整數分鐘；`--timeout` 只用於檔案與程序，預設 60。檔案必須是絕對路徑。程序登記時保存啟動時間，程序消失、已結束或 PID 的啟動時間改變都算結束；登記時已結束也接受，下一輪響。

`--workspace` 填主控路徑，`--agent` 可用唯一短名，與 `wait` 的解析相同。工作區必須有 active 主控監控這位 Agent（主控本人或未 merged 的任務卡 Agent），且該主控的監控程序正在執行、狀態有 `feature_versions.alarm=1`；否則指令以非零結束碼拒絕，說明請主控依下一節重啟監控。安裝新程式本身不會換掉舊監控。

鬧鐘以 `kind=alarm` 存入等待聲明；每位 Agent 一次只有一份聲明。自己有還沒響的鬧鐘時，`wait` 以非零結束碼拒絕、不改聲明，stderr 印出鬧鐘的原因與到期時間（檔案與程序是 `times out`）；鬧鐘本身就算有效的等待聲明，保留它直接結束回合即可。確定不要那個鬧鐘，才在同一個 `wait` 指令加 `--drop-alarm` 取代。新 `alarm` 照舊取代舊聲明。兩種取代還沒響的鬧鐘時，stderr 都會印出它的原因與預定時間。沒有鬧鐘或鬧鐘已響過時，`wait` 照常取代舊聲明。有效期間視為正常等待，收到其他訊息仍保留。要同時等兩件事：多個 Agent 或決策用逗號列在同一個 `--for`；等 Agent 又要定時醒，用 `wait --minutes`；等時間、檔案或程序又在等 Agent 回覆，只登記鬧鐘，對方訊息照樣會送達叫醒你。計時保存 `due_at`；檔案與程序保存 `timeout_at`，第一次觀察到條件成立時保存 `due_at`，若未成立而逾時則以原 `timeout_at` 作為 `due_at`。條件已成立後不再重算時間或結果。

監控每分鐘檢查，該響後在空輸入框輸入 `[lat-watch] ` 開頭的英文，包含 `alarm`、`condition met` 或 `timed out` 與登記原因。視窗忙碌或輸入失敗時下輪再試，成功才標為已響。

「回合已結束、可以輸入」（鬧鐘、等待到期催促與快取保溫共用）依 client 判斷：

- Claude 以 HCOM 狀態為準：`listening` 才算回合結束，`active`、`blocked` 不輸入。畫面只用來確認 `hcom term --json` 的 `prompt_empty` 為 `true` 且輸入框沒有字，以及沒有正在工作的提示；不看 `ready` 與底部提示文字，所以底部顯示背景工作（如 `· 1 shell`）時照常輸入。使用者打開的 `/model`、`/rate-limit-options` 等選單時 HCOM 仍是 `listening`，但 `prompt_empty` 不是布林值，監控視為輸入框不可用而不輸入（在選單裡打字會選到項目）；等核准與 AskUserQuestion 畫面是 `blocked`。
- Codex 不變：空輸入框且視窗已就緒，HCOM 為 `listening`，或雖仍 `active` 但紀錄已確認回合結束；紀錄仍在回合中或畫面有正在工作的提示時不輸入。

回合結束後留下的背景程序不阻擋鬧鐘。送達期限固定為 `due_at` 加 10 分鐘，不因監控中斷順延；恢復時已超過期限，空輸入框仍先叫醒一次，否則以 `undelivered` 結束等待並通知上一層，附 Agent、原因與送不進去的狀況；輸入失敗也到期。Agent 消失或視窗讀不到時仍依原期限到期，通知說明視窗無法使用。通知失敗下輪重試，送達後不重送。

聲明、該響時間、是否已響與待送通知均保存在聲明檔，監控狀態也鏡映聲明；已響聲明另保存催促時間、進展指紋與上報狀態，監控狀態保存失敗或重啟後依時間還原較新的已響紀錄，再由目前觀察辨識後來的真正進展，不還原已被新進展取代的舊催促。可恢復的存檔失敗會保留已送達結果並重試保存，不再次輸入或重送通知；只有輸入成功後、保存前程序中斷可能重響一次。鬧鐘文字不算進展，響起算該段停住唯一一次催促，10 分鐘沒有進展則沿用停住上報，回合已結束的空輸入框不因背景程序仍在執行而延後上報；正在工作的回合不因視窗回報 ready 而當作停住。未送達後由原有停住規則接手。

`status` 的 `wait` 顯示 `condition`、`due_at` 或尚未成立的 `timeout_at`；紀錄包括 `alarm-registered`、`alarm-ring`、`alarm-timeout`、`alarm-undelivered`。

## 事件任務：關掉自己等很久的事

等很短、或你本來就要開著（例如還有 Agent 要向你回報，關掉後收不到），用上面的鬧鐘或 `wait`。要等很久（例如收幾小時的 Log）、這段時間沒有要你做的事，登記事件任務後關掉自己：事件發生或期限到時由看板接手。

1. 用 task-proposal 技能提案（只收主控），欄位與送出方式照該技能。接手方式：
   - `new-agent`（開新 Agent）：只在本輪已做完、提案前工作總表 `check` 就通過，且事件後的工作交給只照說明檔做的新 Agent 時選。
   - 其他情況（含工作總表還有未結案項目）：`resume`（接回原主控）。
2. 提案要使用者核准。結束回合等待前，以 `alarm --file` 加結果檔的絕對路徑聲明等待（預設 `~/.local/state/lat/task-proposals/<提案編號>.result.json`；有設 `LAT_BOARD_PROPOSALS_DIR` 或 `XDG_STATE_HOME` 時，資料夾照 task-proposal 指令檔開頭的說明）；結果以該技能的 `status` 為準。
3. 核准後收尾：
   - `resume`：更新進度索引，寫下事件任務編號、在等什麼、接回後的下一步；向使用者說完後，最後執行該技能的 `away <任務編號>`，看板幾秒後關閉你。維持 active，不 deactivate，也不自行關閉：沒經 `away` 就關掉，看板接不回你。指令被拒時照它印的原因處理，保持開著。
   - `new-agent`：照一般交付結束本輪（deactivate，工作總表 `check` 通過，不用 `--force-unfinished`），再關掉自己；過不了就代表本輪沒做完，撤掉這個選擇，請使用者刪除任務後改提 `resume`。

被接回（或開著時收到看板的事件訊息）：照 [主控恢復程序](recovery.md) 重讀，從進度索引找回任務編號與下一步。訊息寫明原因；「等到期限，事件沒有發生」時先查那件事實際到哪裡再決定。看板接回成功後已移除事件等待紀錄；可重複且未過期限的任務此時已重新開始等，要再關掉自己就再執行一次 `away`；到期接手後任務已結束，還要等就重新提案。

## 等待期限與連續到期

等待其他執行 Agent 預設 50 分鐘，短於 Claude 一小時的提示快取，多數情況醒來時快取還在；下方的延長（最多到 80 分鐘）或等待者自己忙碌而晚送催促時，仍可能超過一小時；可在 `wait` 加上 `--minutes 1..720` 指定分鐘數。決策等待、附屬 Agent 等自己的主控都沒有期限，指定 `--minutes` 會以非零結束碼拒絕並說明原因，保留原聲明。附屬 Agent 的 `--for` 解析後若是負責監控它的主控，聲明不寫 `deadline_at`；不延長、不送到期催促、不累計連續到期或上報，只依原有的新訊息／主控成功傳訊息條件解除。`--for` 的 Agent 名稱依清單解析成完整名稱；解析後是自己時拒絕，保留原聲明，提示改用 `alarm`。

期限到時，被等的 Agent 必須同屬這支監控的對象，而且最近 20 分鐘有進展或前景仍在執行指令（Claude 看 HCOM 狀態是否 `active`，其他 client 看視窗是否未就緒），才延長到下一輪判斷；只有背景程序在跑、或它自己處於有效等待，都不算有進展。延長最多到原期限後 30 分鐘，之後不論對方狀態都到期。每筆聲明只記錄第一次延長。否則聲明立刻失效，原因為 `expired`，監控在等待者視窗輸入 `[lat-watch] ` 催促，寫明對象、已等多久，請它查看對方狀態後繼續工作或重新聲明。被等的 Agent 正在跑 `suite-gate` 時，催促附上已執行多久、即時輸出最後增長的時間與執行中／殭屍程序數；輸出超過 15 分鐘沒增長（已達即時輸出上限的除外）就寫「may be stuck」，此時先交回對方診斷，不要直接續等；讀不到的項目會註明無法取得。其他指令不附證據。與鬧鐘共用「回合已結束、可以輸入」的判斷；視窗忙碌或輸入框有字時下一輪再試，回合結束後殘留的背景程序不阻擋催促。送達後回到原有停住處理。

多對象聲明的 `target`、`kind` 跟著排最前面、還沒回覆的對象移動（已回覆的列在 `answered`），期限、延長與種類都依它判斷；清單裡有不是負責主控的 Agent 就寫 `deadline_at`，輪到決策或負責主控時不到期；從它們輪到其他 Agent 時若期限已過，以原長度從那一刻重算，`--minutes` 也只在這種清單才接受。到期催促與連續到期通知列出所有還沒回覆的對象。

同一對象連續第二次到期，另通知上一層一次，附等待者、對象與兩筆聲明時間：執行 Agent 通知主控，主控則通知使用者並在主控對話留說明。第三次以後只催促等待者，直到原有條件正常解除等待或下一筆換對象，計數才歸零。通知失敗下一輪重試，成功後不重送。有 Herdr 但彈出通知暫時失敗時，保留已送達的對話說明，只重試彈出通知；沒有 Herdr 時沿用只留對話說明的方式。

等自己的主控時，監控重啟後也會略過舊聲明內的 `deadline_at` 與待送到期催促／上報，不再到期。其他舊格式 Agent 聲明以 `declared_at` 加 60 分鐘為期限；決策聲明仍不設期限。到期狀態、連續次數與待送催促存在等待聲明檔，並保存於主控監控狀態；重啟後保留。監控每輪在主控狀態的 `feature_versions.wait_deadline` 寫入 `2`，表示支援等待期限與等自己的主控不設期限；同時寫入 `feature_versions.alarm=1` 表示支援鬧鐘、`feature_versions.wait_targets=1` 表示支援多對象等待（舊監控對多對象聲明只看第一個對象，對方一回就失效）。新的聲明取代舊的；監控保存時核對原先讀取的版本，避免催促後寫回舊聲明蓋掉新聲明。重新聲明前也核對上一筆是否已因新訊息或回報正常解除，避免延續舊計數。輸入成功與存檔之間當機，重啟後可能重送一次。

## 快取保溫

Claude 的提示快取在最後一次請求後約一小時失效，失效後下一回合要整段重寫。監控每輪只對 Claude 主控本人檢查快取，快過期時叫醒它一次；任務卡上的附屬 Agent（含參謀）不論等待種類，一律不保溫，也不寫保溫或跳過保溫紀錄。Codex 沒有快取到期時間，不保溫。

- 到期時間讀狀態列記錄器寫的 `<session_id>.json` 的 `prompt_cache.expires_at`（秒）：目錄為 `$LAT_USAGE_DIR`，未設時為 `$XDG_STATE_HOME/lat/usage`，再預設 `~/.local/state/lat/usage`；session 以 `hcom list --json` 的 `session_id` 對應。檔案不存在、讀不出、`warm` 不是 `true` 或已過期時不動作。
- 為什麼是 10 分鐘：Claude Code 的閒置壓縮（`"idleCompaction"`，預設開啟）約在快取失效前 5 分鐘把對話壓縮成摘要，保溫要比它早送；保溫被跳過時，改由閒置壓縮接手。
- 條件：主控本人在 HCOM 顯示額度卡住（`inactive`／`rate_limit`）時不送；其餘須有有效等待聲明，與鬧鐘共用「回合已結束、可以輸入」的判斷（Claude 以 HCOM `listening` 為準），快取剩 10 分鐘以內，且這一輪沒有其他催促要送。
- 上限：不論等 Agent（`kind=agent`）、鬧鐘（`kind=alarm`）或等決策（`kind=decision`），從聲明起最多保溫 3 小時，且主機當地時間 01:00–09:00 不保溫（以送出時刻判斷，09:00 起恢復，仍受 3 小時上限）。到期、10 分鐘門檻與 3 小時上限也以送出時刻判斷，不用該輪開始的時間。
- 動作：在視窗輸入一句 `[lat-watch] Prompt cache keep-alive.` 開頭的英文，請它讀未讀訊息；沒有新事就保持原等待、不重新聲明，用最短的回覆結束回合。
- 同一個 `expires_at` 只送一次；送出後快取時間更新，下一次在新的到期前再送。視窗忙碌或輸入失敗時下一輪重試，快取已過期就放棄這一次。
- 保溫提示與其簡短回覆不算進展，不讓等待聲明失效，不消耗或重設該段停住的催促與上報，也不改等待期限、延長判斷與連續到期計數；鬧鐘照原時間響。回覆中有工具操作、較長文字或傳出訊息時照常算進展。
- 每次嘗試在 `watch.jsonl` 記 `cache-keepalive`（`agent`、`kind`、`expires_at`、`result` 為 `sent` 或 `failed`，失敗附 `error`）。
- 有有效等待、快取剩 10 分鐘以內卻沒送時記 `cache-keepalive-skipped`（`agent`、`kind`、`expires_at`、`reason`），同一個 `expires_at` 同一原因只記一次。`reason` 為：`rate-limited`（主控額度卡住）、`status-<HCOM 狀態>`（如 `status-active`、`status-blocked`）、`prompt-not-empty`、`prompt-unreadable`（選單等畫面判不出輸入框）、`screen-working`、`<kind>-quiet-hours`、`<kind>-over-3h`（`<kind>` 為 `agent`、`decision` 或 `alarm`）、`other-action`（這一輪有其他催促或鬧鐘要送）、`usage-missing`（找不到或讀不出記錄器的檔案，`expires_at` 為 `null`，到檔案恢復前只記一次，不影響其他原因的去重）。快取已冷或已過期不記。
- Claude 狀態 `listening` 但 `prompt_empty` 不是布林值，且畫面內容連續 15 分鐘完全沒變時，記一筆 `prompt-unreadable`（`since` 與最後 15 行畫面，每行截到 200 字元），並通知主控（本身是主控則通知使用者），內文附同樣的最後 15 行，請人去回應內建選單（例如 Autocompact 詢問）。同一個畫面只記、只通知一次；畫面內容一變就重新計時，新畫面滿 15 分鐘再通知；能判讀或狀態改變後重新計算。通知送不出去時下一輪重送，不重複記錄。
- 監控狀態以 `feature_versions.cache_keepalive=6` 表示只保主控、額度卡住時跳過，三種等待都有 3 小時上限與夜間暫停，快取剩 10 分鐘內就保溫，並保留上述紀錄與 HCOM 狀態判斷；依下一節重啟監控後才生效。

提示內容一變，快取就整段作廢，保溫救不回來：修改 `~/.claude/CLAUDE.md`、記憶檔或技能文字後，正在跑的 Claude 下一回合會整段重寫（2026-10-23 實測只閒置 43 分鐘就重寫）。要改這些檔案時，預期所有在跑的 Claude 都會重寫一次。

查快取：

- `status` 的每位 Claude Agent 有 `cache`：`expires_at`、`warm`（讀記錄器檔案的當下值）、`can_keep_alive` 與 `reason`（現在能否保溫，與快取剩多久無關：記錄器檔案與 HCOM 狀態以查詢當下為準，依序可能是 `usage-missing`、`cache-cold`、`cache-expired`、`rate-limited`、`status-<狀態>`；其餘如輸入框與等待聲明取監控最近一輪 `checked_at` 的判斷，`no-wait` 表示沒有有效等待、`not-orchestrator` 表示附屬 Agent 不保溫；HCOM 已回到 `listening` 而監控尚未重新判斷，或從未判斷過時，`can_keep_alive` 與 `reason` 為 `null`）、`last_keepalive`（上次嘗試的 `at`、`result`、`expires_at`，失敗附 `error`）。
- 查某次閒置後是讀快取還是整段重寫：

```bash
uv run --no-project python "$lat_dir/scripts/lat-watch.py" cache-history --agent <HCOM 名稱> \
  [--workspace "$workspace"] [--json]
# 或以 session ID 查（HCOM 查不到時從 $CLAUDE_CONFIG_DIR 或 ~/.claude 的 projects/ 找紀錄檔）
uv run --no-project python "$lat_dir/scripts/lat-watch.py" cache-history --session <session ID>
```

讀該 session 的 Claude 對話紀錄，列出主對話每段超過 5 分鐘的閒置（從上一個請求最後一段回覆寫入，到下一個請求前最後一筆使用者紀錄，即提示或工具結果寫入；不含回覆延遲）：起訖時間、長度，以及之後第一個請求讀快取（`cache_read_tokens`）與寫快取（`cache_write_tokens`）的 token 數；寫多於讀判為 `rewrite`（整段重寫），否則 `hit`，兩者皆 0 為 `unknown`。同一請求分段寫入的多筆只算一次，子 Agent 與錯誤佔位紀錄不算；錯誤後自動重試的請求以它第一段回覆的時間為準。加 `--workspace` 時一併標出該段期間這位 Agent 的 `cache-keepalive` 與 `cache-keepalive-skipped` 紀錄。

## 更新監控程式後重啟

安裝新檔案不會替換執行中的監控；重跑 activate 若監控仍在也不會換新。必須由擁有監控的主控自己確認其 `$workspace/.lat/watch/<session-id>.pid` 內的 PID 與程序身分，停止自己的監控程序，再重跑自己原本的同一條 `lat-session.py activate` 指令。保留 session 紀錄、面板綁定、等待聲明及監控狀態，不執行 deactivate，不刪檔。

啟用會讀取執行者自己的 session 與 Herdr 位置，不得替其他主控執行。安裝時只重啟自己的監控；其他主控以 HCOM 通知，由各自重啟。重啟前維持舊行為，重啟後新期限生效，超過 60 分鐘的舊 Agent 等待會到期。

## 收到催促時

催促以 `[lat-watch] ` 開頭，是監控自動輸入的一句英文，要求讀未讀 HCOM 訊息、做完不受待決事項影響的工作，否則用 `lat-watch wait` 寫明在等什麼。照做即可：

1. 讀未讀的 HCOM 訊息並處理。
2. 核對任務卡與待決紀錄，繼續還能做的工作，照常回報。
3. 真的沒有可做的事，依上一節聲明等待後結束回合。

催促本身不用回覆，也不必向召喚者報告被催過。

開頭是 `[lat-watch] Prompt cache keep-alive.` 的是[快取保溫](#快取保溫)：有未讀訊息就照上面處理；沒有新事就保持原等待，不要重新聲明，也不要執行工具，用最短的一句話結束回合。

## 沒回覆通知

`hcom send --intent request` 會讓 HCOM 在對方下一次回合結束或離開時，直接通知寄件者 `<名稱> went idle without responding to your request`。回合結束時背景測試或審查可能還在跑，這則通知沒有資訊，還會叫醒主控。

- 主控傳給任務卡 Agent 的訊息一律不加 `--intent request`（派工簡報已要求回報；追問要回覆時在內文寫明）；`lat-dispatch.py brief` 印出的指令已是如此。要傳不需回覆的訊息仍用 `inform`。
- 沒有任務卡的 Agent 不在監控內，繼續用 `--intent request`，靠這則通知得知它沒回。
- 限制（HCOM 0.7.31 實測）：通知無法由 LAT 取消。`hcom events unsub` 一律在 ID 前補 `sub-`，找不到 `reqwatch-<訊息編號>-<對象>` 這種訂閱，也沒有設定可關閉。所以仍加 `--intent request` 時通知照樣叫醒一次；它不會使等待聲明失效，也不算回覆，看過就可以再結束回合。

對方真的停住時由本文件的規則接手，不需要主控先聲明等待：任務卡 Agent 回合結束、輸入框空、沒有進展滿 10 分鐘先催它，再 10 分鐘通知主控。背景程序還在跑時它不算停住；這段期間由主控自己的規則涵蓋：有等待聲明時期限照走（只有背景程序不算進展、不會延長），沒有聲明時主控自己回合結束滿 10 分鐘也會被催。

## 主控處理監控通知

監控以寄件者 `lat-watch` 傳 HCOM 訊息到主控對話，開頭是 `LAT stall watcher: agent <名稱>`，寫明停了多久、判斷原因、已做過什麼和需要的處理。開頭是 `LAT stall watcher: task card <檔名>` 的訊息依 [任務卡必填欄位檢查](#任務卡必填欄位檢查) 處理。

- **執行 Agent 催過仍沒恢復**（`--intent request`）：10 分鐘內依 /hcom-spawn-legacy 的排查程序查看它，再做下列其中一項，否則監控通知使用者：讓它恢復進展、更新它的任務卡 status 或 next step、收尾（卡片移到 `done/` 或關閉 Agent），或對它聲明 `lat-watch wait --for <該 Agent>`。
- **可能掛住的指令、等核准**：只通知這一次，不催。查看指令是否該繼續，或處理核准畫面。
- **Agent 消失**：通知附 Agent、任務卡、最後看到的狀態與時間（尚未觀察到時標示 unknown），也會使主控對該 Agent 的等待聲明因收到訊息而失效。依 /hcom-spawn-legacy 查證存活；能接回就接回同一位並重送任務，不能接回就關閉並替換，以同一份任務重新派工；參謀重新諮詢時保留另一位已回覆的結論。處理後重新聲明仍需等待的對象。正常關閉前先移卡至 `.lat/tasks/done/`，再關閉 Agent，避免消失通知。通知失敗時下一輪重試，成功後同一段消失不重送。
- **額度用完、模型滿載、程式崩潰**：問題還在時每 20 分鐘會再收到一次（訊息含 `Still on screen`），處理後畫面恢復就停止。崩潰時查看畫面，能接回就接回同一位，否則關閉並替換、重送任務。Claude 額度選單由監控依上節等待目前帳號有額度後自動恢復，收到通知後先看 `quota-recovery` 紀錄；出現無法核對畫面或輸入的通知時，再人工查看，避免重複操作。Codex 模型滿載的通知表示監控送過的 `Continue` 沒有效果或輸入框有字，改用其他模型或換人處理；Codex 額度通知只作為查證訊號，依 /hcom-spawn-legacy 的「Codex 額度與 CPA 恢復」程序即時查證後恢復。Codex 確認整池用完時自動改派 Claude 並事後回報；Claude 也無額度或無法自動恢復時，由使用者決定；唯一例外是 Claude 後端實作任務，依 /hcom-spawn-legacy 自動改派 GPT 並事後回報。監控本身不會換帳號、換模型或重開 Agent。
- **輸入框殘留文字處理結果**：通知寫明結果（已存檔清除，或存檔失敗、文字有變動、排隊訊息已消失、清除無法確認而未清），並附原文與存檔位置；先看結果再判斷輸入框是否已清空，未清就依 /hcom-spawn-legacy 的排查程序人工處理。原文不是真人答覆證據；看起來像使用者打到一半的答覆時，在聊天請使用者重新送出。

需要總覽時查目前監控對象、各自狀態、等待聲明（`deadline_at` 為期限，`expiry_count` 為連續到期次數）與 Claude 的快取（見[快取保溫](#快取保溫)）：

```bash
uv run --no-project python "$lat_dir/scripts/lat-watch.py" status --workspace "$workspace" \
  --orchestrator <主控 HCOM 名稱> --tasks "$tasks"
```

Codex 的觀察紀錄以 `codex_turn_finished` 表示回合已結束（`true`）、未結束（`false`）或未知（`null`）；因回合已結束但狀態仍 `active` 而催促時，停住原因為 `Codex turn finished but status active`。

等待生命週期也記錄 `wait-expired`、`wait-extended`（每筆第一次）、`wait-expiry-notified`（成功後）。觀察紀錄記在主工作區的 `.lat/watch/<主控 HCOM 名稱>/watch.jsonl`，只在 Agent 狀態改變（HCOM 狀態、有效等待、執行中指令、輸入框是否為空、額度狀況、是否已催促）、發出催促或通知、或出錯時寫一筆；只有進展、狀態不變時不寫。Agent 消失只在第一輪與發出通知時記 `agent-disappeared`，主控不在清單只在開始時記一次 `not-observable`。檔案超過 1 MB 時改名為 `watch.jsonl.1`（取代上一份），只保留目前檔與一份舊檔。無法辨識而跳過的任務卡也記在這裡（`task-card-skipped`，卡片持續無法辨識期間同一內容只記一次；修好或移走後重新計算）。某一輪檢查出錯時記 `cycle-failed`（錯誤類型與訊息，同一錯誤連續發生時每小時最多記一次），下一分鐘照常再查；狀態檔損壞時改名為 `<原檔名>.corrupt-<時間>` 留存，記 `state-file-reset` 後從頭計時；只有個別 Agent 的狀態損壞時，複製一份同名留存檔，記 `agent-state-reset`，只讓該 Agent 從頭計時；任務卡目錄不存在時只盯主控，記一次 `task-directory-missing`。監控程式本身的錯誤輸出在 `$workspace/.lat/watch/<session-id>.log`。查誤報或漏報時讀這兩份的最後幾行。

一個 Agent 只由一支監控催促：每支監控在主機的 `$XDG_STATE_HOME/lat/watchers/<主控 HCOM 名稱>.json`（未設定時在 `~/.local/state`）登記自己（pid、啟動時間、session、工作區）。同一主控有多支監控在跑時，只由最早啟動的那支出手；其他的整輪不出手，`watch.jsonl` 記一次 `duplicate-watcher`（含 `holder`），等它結束才接手。監控每輪查主機上還在跑的 `lat-watch.py run --orchestrator <名稱>` 程序（只算同一份主機狀態目錄的），所以沒登記的舊版監控也算；登記檔寫不進去時（記一次 `watcher-claim-failed`）也照這個規則。任務卡上的 Agent 若自己也是主控、有自己的監控（登記檔或還在跑的監控程序；例如在另一個工作區開的子主控，等待登記在那邊），這裡不送一般催促、也不再為先前的催促升級通知，狀態記 `nudge-left-to-own-watcher` 與 `nudge_owner`；那支監控結束後照原規則恢復。

監控每次替 Agent 打字送出（停住 `stall`、背景指令 `background`、等待到期、鬧鐘、保溫、工作總表催促，以及額度選單後的 `quota-continue`、Codex 滿載的 `capacity-continue`）都在送出的當下另記一筆到 `$XDG_STATE_HOME/lat/nudges/<收件 Agent>.jsonl`，不論哪個工作區的監控送出；其中催促類也記進 `nudges.jsonl`。每筆含送出監控 `watcher`（pid、啟動時間、程序群組、session）、當時的 `wait_active` 與 `decision`、所在記錄檔 `log`。session 取自監控目錄裡指向本程序群組的 `<session>.pid`，沒有時取該主控 active 的 session 紀錄；手動啟動、沒有 active session 的監控才會是空的。這份紀錄寫入失敗只在監控的錯誤輸出留一行，不撤回已送出的內容（已知限制）。查「收到催促卻找不到紀錄」時先看這份。

## 通知使用者的情況

只有以下情況打擾使用者，用 Herdr 彈出通知加提示音（沒有 Herdr 時只留 HCOM 訊息），同時在主控對話留一則說明：

1. 處理過輸入框殘留文字（不論是否成功清除）。
2. 執行 Agent 催過沒恢復，主控收到通知後 10 分鐘內也沒處理。
3. 主控自己催過沒恢復。
4. 主控自己的指令疑似掛住，或停在等核准畫面（上表的「上一層」通知）。
5. 主控自己遇到額度用完、模型滿載或程式崩潰。
6. 主控對同一 Agent 的等待連續第二次到期。
7. 主控自己的鬧鐘該響後 10 分鐘仍未送達。

彈出通知只有一行：`<client><原因>: <workspace> <分頁> <Agent 名稱>`，原因為「額度不足」「模型滿載」「程式崩潰」「停住」「待核准」「輸入未送出」之一，例如 `claude額度不足: LAT 1 vare`；查不到 Herdr 位置時省略 workspace 與分頁。細節只寫在主控對話的說明裡。

主控回到工作後讀到這些說明時，照上一節處理該 Agent；使用者已經收到通知，不必另外轉述，除非需要使用者決定或協助。


## Paused HCOM communication

The board writes one `<session_id>.json` per paused agent, using a temporary file and rename.
The shared directory is the absolute `LAT_HCOM_PAUSED_DIR` override, otherwise
`$XDG_STATE_HOME/lat/hcom-paused/`. An unset or relative `XDG_STATE_HOME` falls back to
`~/.local/state/lat/hcom-paused/`; a relative pause-directory override is ignored.
Each record contains `session_id`, full `hcom_name`, `client`, nullable Herdr `pane`,
and `paused_at` (UTC ISO 8601). The filename must match `session_id`.
An event-wait record (事件等待) also has `reason: "event-task"` and the event task's
`task_id`: the board closed a controller that waits for its event task, and removes the
record itself once the controller is handed back or the task ends. The watcher treats it
as any other pause.
Unreadable or incomplete records are ignored with one warning per invalid path until
repaired or removed; the watcher records this as `pause-record-invalid`.

Before observing the orchestrator or a task-card agent, the watcher checks its full
HCOM name against these records. During a pause it sends no nudge, keep-alive or alarm,
and emits no disappearance or unavailable-alarm notification. Missing-agent counters
stay unchanged; the orchestrator's missing timer is cleared, so a pause cannot stop
its watcher after 60 minutes. Each observed pause segment produces one `paused` entry
in `watch.jsonl`, including across watcher restarts. Once the record disappears, the
next cycle applies the normal rules, including existing alarm deadlines.

The board owns record creation and removal. Tests must set `LAT_HCOM_PAUSED_DIR` and
all other state directories to temporary locations. For retained services, see
[service cleanup](cleanup.md#paused-orchestrators-and-retained-services).
