# Herdr 啟動復原與原權限

此工具供終端版 Herdr 0.9.5、Claude、Codex 使用，修正官方整合只保存會話編號、復原時遺失 HCOM 啟動資料及權限的情況。它另加鉤子，不修改 Herdr 管理的腳本、不接管畫面狀態，也不搬移到 Herdr Core。

`scripts/lat-agent-restore` 保存確切會話、資料夾、程序身分、客戶端設定目錄及已觀察到的權限。Herdr 保存的復原命令為 `lat-agent-restore resume <client> <session>`。資料以 JSON 原子寫入，目錄 0700、檔案 0600，預設在 `~/.local/state/lat-agent-restore`；隔離測試可另設絕對路徑 `LAT_RESTORE_STATE_DIR`。

HCOM 管理的 Agent 透過 `hcom r NAME --go --run-here --dir CWD` 接回原身分，沿用 HCOM 保存的啟動資料，另明確指定原權限。獨立啟動的客戶端則使用原會話的原生 resume。兩者都在 Herdr 復原的原窗格內啟動。

HCOM 接回後，監督程序最多等待 30 秒，驗證自己啟動的原生子程序、確切身分／會話／資料夾／窗格、HCOM 程序識別碼、程序啟動身分及同批次 ready 紀錄，再直接重綁新的伺服器、PID、啟動參數與批次。不需要再次送出提示，也不依賴閒置 Codex 再觸發鉤子；下一次重啟仍使用完整歸屬核對。驗證逾時或失敗會明確顯示錯誤，監督程序繼續等待客戶端結束並保留重複啟動鎖，不會放寬原核對或偷偷停止已接回的客戶端。

閒置 Codex 接回後，HCOM 可能尚未填入新對話檔路徑。只有這個欄位不存在、為 null 或空字串，且原身分與程序核對已通過的自動重綁，才使用原保存的絕對對話檔路徑；該檔必須仍存在、會話編號與原資料夾相符，且完整權限與本次接回模式相同。驗證與保存共用這個已確認路徑，不修改 HCOM 資料庫。若 HCOM 已提供非空路徑，卻無法讀取或指向錯誤會話，直接拒絕，不改用舊檔；一般手動登記也不適用此補救。

## 權限來源與限制

- Claude 採鉤子的 `permission_mode`；沒有時讀該會話最近一筆主對話使用者紀錄的 `permissionMode`。受限模式會明確停用 BYPASS，以免舊的 `--dangerously-skip-permissions` 優先於 `--permission-mode`。
- Codex 只接受該會話 `session_meta` 驗證後的最新 `turn_context`，包含 `approval_policy`、`sandbox_policy` 與 `approvals_reviewer`。使用明確權限設定，避免之後修改全域預設而提高權限。工作區可寫模式必須有完整的可寫路徑、網路及暫存目錄設定；不支援或不完整的組合會停止。
- Codex 尚無第一回合資料時，不宣稱已能保留權限。`UserPromptSubmit`、`Stop` 會刷新資料；`SessionStart` 也會嘗試，但不會從不存在的欄位推測模式。已有 BYPASS 啟動旗標、但最新紀錄已改成受限模式時，目前拒絕自動復原，因為 `hcom r` 不能安全移除舊旗標。
- Codex 原啟動參數中的 `--sandbox`／`--ask-for-approval`（含短參數及等號寫法）與已確認模式相符時可正常保留；值衝突或缺少值時拒絕。`--approve-for-me` 只接受相符的工作區可寫、自動審查模式；不猜測舊版 `--full-auto` 的效果。
- 切換權限後尚未產生紀錄或鉤子事件，最後紀錄可能仍是舊模式。安裝後及驗收時必須由另一人查看原生畫面的實際權限；參數測試不代表客戶端實際模式已通過。
- 舊會話不會因安裝而自動變成 BYPASS。無法確認資料、程序歸屬或權限時拒絕復原。此時 Herdr 顯示工具錯誤，必須先補齊證據；工具不改用目前預設權限啟動。

Claude 正常退出的 `SessionEnd` 使該會話不再符合復原條件。實際 Claude 2.1.334 在 Herdr 0.9.5 關閉伺服器時回報 `reason=other`；此情況暫留候選，但復原前必須確認原 Herdr socket 對端程序的啟動身分已消失。HCOM 已清除的資料只接受內容完全吻合的最新停止快照，且原因為下列之一：`system/process_exit`；同一啟動批次已有 HCOM ready 紀錄的 `session/exit:other`（需有該次 `other` 事件）或 `pty/killed`（Herdr 關閉時終止的 PTY client，Codex 沒有 SessionEnd，不要求 `other`）；ready 若記在 `identity_recovered` 改名前的名字（同一 session、改名前記錄）也算。看板暫停通訊留下的 `cli/external`，若暫停目錄（`LAT_HCOM_PAUSED_DIR`，預設 `$XDG_STATE_HOME/lat/hcom-paused`）有同 session、client、面板、名稱（去掉 tag 前綴）的暫停紀錄，且該次為 `other`，則不接 HCOM、直接以原 client 恢復，暫停紀錄不動。其餘明確終止與不明原因一律拒絕。Codex 0.164.0 的 `/hooks` 已確認支援 `SessionEnd`，亦安裝相同鉤子；實際關機與正常退出事件仍須隔離驗收確認。

仍在執行的原程序、HCOM 程序、其他正在復原的同一會話，以及已變更的 HCOM 身分／工作目錄／啟動資料都會被拒絕。原 Herdr 仍在運作時不能手動使用此工具重新開啟另一份會話。

## 安裝

先在穩定保留的 checkout 完成審查與測試；不要從之後會刪除的 worktree 安裝。以下先預覽，不寫檔；確認輸出的路徑屬於預期的客戶端設定，再加 `--apply`。安裝不會重啟 Herdr 或任何 Agent，也不修改官方整合。

```bash
uv run --no-project python scripts/install-agent-restore.py install --client claude --config ~/.claude/settings.json --bin-dir ~/.local/bin
uv run --no-project python scripts/install-agent-restore.py install --client codex --config ~/.codex/hooks.json --bin-dir ~/.local/bin
```

若客戶端使用 `CLAUDE_CONFIG_DIR` 或 `CODEX_HOME`，請明確指定該目錄的 `settings.json` 或 `hooks.json`。安裝器保留其他設定與鉤子，增加 `SessionStart`、`UserPromptSubmit`、`Stop`、`SessionEnd`；再次執行不會重複增加。已被修改或指向另一個 checkout 的同名鉤子、非本工具的同名執行檔都會被拒絕。每個設定檔以原子替換寫入，寫入前再次比對，發現中途被修改就停止。一次只處理一個客戶端。

`~/.local/bin` 必須出現在 **Herdr 伺服器啟動時**的 PATH，且可找到 `uv`、`hcom`、對應客戶端。安裝器建立指向 repo 程式的同名連結；Herdr 的復原命令不允許使用絕對執行檔路徑。Codex 若要求信任新鉤子，先在客戶端完成信任；未信任不能算已啟用。

對尚未重啟的 HCOM Agent，可逐一補登記，不送出提示、不重啟 Agent：

```bash
HCOM_DIR=/absolute/hcom-directory uv run --no-project python scripts/lat-agent-restore register-live EXACT_HCOM_NAME
```

此命令驗證 HCOM 的 PID 啟動身分、原生程序、程序自己的 HCOM 身分、Herdr 窗格、資料夾與確切對話紀錄，再用該程序的 Herdr socket 登記。缺少 PID 身分或最新權限資料者會拒絕，不批次猜測。輸出的「已登記」只代表已送出附加資料，仍須讀取隔離 Herdr 保存的 `agent_resume` 確認確實接受，並獨立核對原生畫面的目前模式；Herdr 成功回覆本身不足以證明保存。

Herdr 的原生程序偵測可能晚於 `SessionStart`。只有 `resume_not_accepted` 回覆會在確認原程序仍存在後重試，最多四次，間隔依序為 0.1、0.25、0.5 秒；其他錯誤立即停止。另一個來源已持有窗格也可能回覆同一錯誤，重試不會接管狀態，次數用完仍明確拒絕。

## 還原

先停用附加鉤子；預覽後加 `--apply`：

```bash
uv run --no-project python scripts/install-agent-restore.py uninstall --client claude --config ~/.claude/settings.json --bin-dir ~/.local/bin
uv run --no-project python scripts/install-agent-restore.py uninstall --client codex --config ~/.codex/hooks.json --bin-dir ~/.local/bin
```

還原只移除本次命令完全相符的鉤子，保留使用者新增的其他設定；若附加命令被人修改，停止並人工比對，避免覆蓋修改。共用執行檔連結與側錄資料會保留，因為既有 Herdr 快照仍可能引用它；在另一次授權的維護時段，確認沒有快照引用後才用 `trash-put` 移除連結與一般資料。需要緊急停用復原時，先在隔離／維護設定停用 Herdr 自動復原，再處理快照，不直接更改正在使用的正式快照。不要移除官方 Herdr 整合。

## 驗證層級

`scripts/tests/test_agent_restore.py` 驗證資料／參數、錯誤拒絕及鉤子安裝；不發送供應商請求，不證明實際客戶端權限。完整驗收須另在獨立設定、socket、HCOM_DIR 的 Herdr 完成停機、開機、接上終端，再分別核對 Claude／Codex 的 BYPASS、受限模式、身分、資料夾、正常退出及重複程序。正式 Herdr 不需要為這項測試重啟。
