---
name: closed-when-done
description: Use only when the user explicitly asks you to finish the current work and then close yourself. Never use it on your own judgment.
disable-model-invocation: true
---

# 做完就關閉自己

使用者要你把交代的事做完後關閉自己。關閉後就無法再回報，所以順序不能錯：

1. **做完所有交代的任務。** 有任務失敗、卡住、或需要使用者決定時，**不要關閉**：回報狀況並等待回覆。
2. **收尾**：停掉自己開的背景程式、轉接通道、臨時伺服器（依 PID 停，不要依名稱）；有 HCOM 協作者在等你時，先告訴他們你要離開。
3. **回報**：在對話中簡短列出做了什麼、結果、留下哪些檔案或沒做完的事。
4. **關閉自己**（必須是最後一個動作）：
   ```bash
   uv run --no-project python <本技能目錄絕對路徑>/scripts/close-self.py
   ```
   它請 LAT 看板關閉你。看板沒在執行或不支援時，Claude 與 Codex 可改關自己的 Herdr 窗格，Antigravity 會請使用者到 Herdr 處理。它會印一行結果：
   - 結束碼 0：立刻結束這一回合，看板幾秒後才關閉你。
   - 結束碼非 0：把印出的原因告訴使用者，請他自行關閉本對話；不要改用其他指令關閉。
