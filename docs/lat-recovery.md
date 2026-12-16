# 舊版 LAT 壓縮後恢復

兩版並存時請改用[版本分流](../skills/local/lat/references/hook-setup.md)。下列安裝方式只適用於單獨使用舊版的環境。

此功能供 Codex 與 Claude 的 LAT 主控使用。安裝一次後，在專案對 Agent 說「用 LAT 處理這個任務」即可；主控會登記目前對話，結束或取消時停用。以下指令預設為 Codex；Claude 的差異見「Claude Code」一節。

## 安裝一次

先依 README 安裝 LAT 技能，確認 `uv` 可執行。以下使用預設技能位置；若位置不同，修改 `lat_dir`。`codex_home` 須指向實際使用的 Codex 設定目錄。

```bash
lat_dir="$HOME/.agents/skills/lat-legacy"
codex_home="${CODEX_HOME:-$HOME/.codex}"
uv run --no-project python "$lat_dir/scripts/lat-session.py" install \
  --codex-home "$codex_home" --preview
uv run --no-project python "$lat_dir/scripts/lat-session.py" install \
  --codex-home "$codex_home"
```

檢查 preview 只有 LAT group，再執行安裝。helper 會備份原本的 `hooks.json`，保留其他 hooks；重跑不會重複新增。

重新啟動 Codex，輸入 `/hooks`，進入 `SessionStart`，選中 command 結尾為 `lat-session.py hook`、matcher 為 `^(compact|resume)$` 的項目，按 `t` 信任；`Stop` 與 `UserPromptSubmit` 中同一 command 的項目也照樣信任。只核准 LAT 的項目；確認它們顯示 `[x]`。不要使用略過信任檢查的啟動參數。

Codex 更新或重設 hooks 後，再以 `/hooks` 確認 LAT 已啟用且受信任；升級舊版 LAT hook 後，也要重跑 install 並重新信任。

舊版 helper 名為 `codex-lat-session.py`。更新技能後舊檔不再存在，原本的 hook 會失效：重跑上面的 install，會把既有 LAT command 改指向 `lat-session.py`，再到 `/hooks` 重新信任。

## Claude Code

Claude 壓縮後只重新附上每個技能的前 5,000 tokens，LAT 後段規則與 references 會遺失，因此同樣需要這個 hook。install 寫入使用者層級的 `~/.claude/settings.json`（可用 `--claude-settings` 指定其他檔案），不需信任步驟：

```bash
uv run --no-project python "$lat_dir/scripts/lat-session.py" install --client claude --preview
uv run --no-project python "$lat_dir/scripts/lat-session.py" install --client claude
```

重新啟動 Claude Code，在 `/hooks` 的 `SessionStart` 確認有 command 結尾為 `hook --client claude`、matcher 為 `^(compact|resume)$` 的項目，`Stop` 與 `UserPromptSubmit` 也有同一 command。下方停用與移除指令在 Claude 一律加上 `--client claude`。

## 平常怎麼用

LAT 主控讀完專案設定後，先登記對話，再建立進度清單。可請主控提供 `.lat/sessions/<session-id>.json` 路徑，確認 `status` 是 `active`，且 `skill_dir` 指向已安裝 LAT。只閱讀技能或擔任執行 Agent 不會啟用。

手動 `/compact`、自動壓縮或接回同一對話時，hook 會提示主控先完整重讀 LAT 規則、進度與待決紀錄，再核對 tracker 與既有授權，接著繼續原任務。沒有真人答覆的決策仍然等待，缺少獨立審查的工作不能宣告完成。可做一次 `/compact` 後說「繼續」，查看工具紀錄是否先重讀上述檔案。

使用者每次傳新訊息給主控時，hook 會列出主控仍待答的題目，提醒它判斷是否撤回過時的題目或改版（見[撤回過時題目](../skills/local/lat-legacy/references/question-panel.md#撤回過時題目)）。這個提醒是後來新增的事件，已安裝過的人要重跑上面的 install，Codex 再到 `/hooks` 信任新項目，主控重開後生效。

啟用前發生的壓縮不受保護。`/clear`、fork 與新對話不繼承主控標記；`/clear` 不會停用舊紀錄，日後接回舊對話仍可恢復。正常交付／取消會停用該筆紀錄。

出現 `LAT recovery error` 時，主控應停止相依工作並回報；先檢查指定紀錄及其指向的技能、進度與待決目錄是否存在，不自行重建授權或進度。

## 停用遺留紀錄

確認舊任務已取消，從紀錄檔名取得 session ID，再指定該專案 Git 工作區根目錄：

```bash
uv run --no-project python "$lat_dir/scripts/lat-session.py" deactivate \
  --workspace /absolute/path/to/project \
  --session-id '<舊紀錄的 session ID>' --status cancelled
```

已完成的任務改用 `--status completed`。只停用指定紀錄，保留檔案供核對。

## 移除 hook

```bash
uv run --no-project python "$lat_dir/scripts/lat-session.py" uninstall \
  --codex-home "$codex_home" --preview
uv run --no-project python "$lat_dir/scripts/lat-session.py" uninstall \
  --codex-home "$codex_home"
```

重新啟動 Codex 後生效。只移除 LAT command；技能、session 紀錄、備份及信任設定仍保留。詳細主控程序見 [主控恢復參考](../skills/local/lat-legacy/references/recovery.md)。
