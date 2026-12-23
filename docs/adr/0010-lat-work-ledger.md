---
status: accepted
---

# LAT 工作總表：流程狀態由程式維護，結案必須附可查證據

LAT 的流程進度原本由主控自己記，壓縮或對話一長就記錯、漏記，或把 Agent 自述的「做完了」當真（需求見 ouob-tw/LoopAgentTeams-work#297；使用者決定見 `.lat/decisions/TEVU-REG-7`～`TEVU-REG-9`）。

## 決定

1. **一個主控的一輪任務一份「工作總表」，只有程式能寫。** 路徑寫在 session 紀錄；新一輪新檔，compact／resume 沿用。每次寫入另記只追加的流水帳與整檔雜湊印記，讀取時印記不符就拒絕；格式合法的手改也擋。
   - 為什麼：手寫表格遲早格式亂掉、監控讀不到；雜湊印記讓「程式以外的修改」可被辨識，流水帳讓損壞可重建而不必憑空建表。
2. **結案一律要附程式查得到的證據，查不到就拒絕。** 證據種類只有 commit（Git 可達）、測試閘門紀錄（指紋查得到）、檔案（存在且非空）；沒有免證據的例外。`check` 在交付前重新核對，結案後證據消失也算失敗；任務收尾照規定移除 worktree 與分支不算消失，提交改到主工作區查，要可從整合分支到達（ouob-tw/LoopAgentTeams-work#436）。
   - 為什麼：這是整個設計唯一能擋住「以為做完」的門；留成警告等於沒擋（使用者明確選擇拒絕，TEVU-REG-8）。
3. **下一步由依賴算、交付前由程式核對，主控只做判斷。** 程式只核對登記與證據存在，不判斷驗收是否通過；驗收仍依 LAT 既有規則。
4. **超時由既有停住監控讀總表檢查，不新增檢查 Agent。** 過自估時間催 Agent；過最晚期限通知主控；主控 10 分鐘未處理通知使用者。送達才去重，失敗重試；送達後存檔前中斷可能多送一次，不承諾整體最多一次。
   - 為什麼：監控是程式，不花額度、不會忘；與 ADR 0001 的催促與升級鏈一致。
5. **總表與任務卡並存。** 總表管狀態、時間、證據；任務卡管資源、現場額度、暫存路徑；兩邊互記位置，不一致以總表為準。
   - 為什麼：任務卡驅動現有監控找 Agent 的方式，一次換掉風險太大。

## 後果

- Agent 多三道登記指令（開工、更新、結案），派工訊息自動帶上。
- 主控宣告 `DONE:` 與 deactivate 都會被程式核對；強制停用須寫原因並留在紀錄。
- 總表檔不自動刪除，由清理指令列給使用者確認。
- 預先授權機制（哪些動作免問使用者）另立 Spec（TEVU-REG-10）。

## LAT 2 trial (ouob-tw/LoopAgentTeams-work#896)

For sessions activated with LAT 2, the following decisions supersede points 1 and 5. The original format went with legacy LAT (ouob-tw/LoopAgentTeams-work#962); its files are left in place and no longer read.

- Each round owns a JSON Lines journal under `.lat/v2/ledgers/`. Its entries carry consecutive sequence numbers, the preceding SHA-256 digest and a digest of the canonical entry. Readers and writers take the same exclusive lock. A writer syncs the new entry before replacing the tip file, then publishes a compatible JSON snapshot for the board. The snapshot can help identify lost row numbers but never supplies evidence.
- A journal line holds what one write changed: changed top-level keys, removed keys, and the changed or added rows of a list. The first line holds the whole document (ouob-tw/LoopAgentTeams-work#1053). A read rebuilds the document in order. A writer checks that the change rebuilds the document exactly before it writes the line. Repeating the whole document on every line made the file grow with the square of the number of writes.
  - The journal is `.delta`, its tip `.delta-tip` and its recovery record `.delta-recovery`. The whole-document format keeps the names `.jsonl`, `.tip` and `.recovery`, because older tools cut lines they do not know from the files they do know. A `.jsonl` with content, a `.tip` or a `.recovery` means the whole-document format counts. Otherwise the new files count. An empty `.jsonl` stays beside them: older tools then report that there is no history, refuse to activate that round and change no file.
  - The next write to a whole-document ledger converts it under the lock. It verifies the whole history, writes the new files, reads them back and compares every step, then renames the old tip and last the old `.jsonl`. That rename is the switch. A ledger in recovery is converted at the first write after its last confirmation. Replaced files stay as `<name>-kept-N`, and a conversion that was interrupted starts again. Converting takes seconds for a history of 100 MB, and readers wait for the lock meanwhile.
  - `ledger downgrade --ledger PATH` writes the whole-document format again, byte for byte as an older tool would have written it. Use it when going back to an older version, after the newer one has stopped writing: its next write converts the ledger again.
- A whole-document journal has a checkpoint. A journal of changes is small enough to check completely on every read, so it has none. A disposable `.checkpoint` beside the journal records the byte length and SHA-256 of the prefix already checked, with its last sequence number and digest (ouob-tw/LoopAgentTeams-work#1052). A read hashes those raw bytes again and checks only the entries after them. When the file is missing, unreadable or does not match, or the tip lies inside the prefix, the read checks the whole journal. A full check saves its progress as it goes, so a reader stopped by a time limit is resumed by the next one. Rewriting an old entry together with the digest in the checkpoint is not detected by reads that use it. That is deliberate tampering, outside the threat this check covers, like a coordinated rewrite of the chain and tip.
- Discard an interrupted append after a matching tip. Accept a complete chained append after a stale tip. Archive and enumerate an invalid suffix, then expose only the verified prefix. If the tip is ahead, report the missing range and count and mark every row unverified. Delivery and authorization stay blocked during recovery. The controller reconfirms surviving rows with `ledger confirm ID --reason TEXT` and recreates missing rows with `ledger add --recover ID` in order. Only after the last confirmation does the tool rebuild the tip and resume appends. Lost reviews and evidence must be entered again. A coordinated rewrite of the entire chain and tip is undetectable.
- Store task fields on the row. A row covers one ticket. Starting or resuming work requires disjoint planned files. Implementation needs an independent review. Repeated blocking findings trigger a human question and block dependent rows until an answer is recorded. Other rows can proceed.
- Both `DONE:` and deactivation check completion, evidence and QA coverage, with an exception for a tiny documentation or test change confirmed by the reviewer on the delivered commit with passing gate evidence. Tracker warnings, including the open needs-triage count and oldest age, are advisory. Forced deactivation records the reason.
