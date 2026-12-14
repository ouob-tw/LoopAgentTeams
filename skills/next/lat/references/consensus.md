# Spec consensus

The Designer writes this block at the top of the Spec issue before publishing or updating it. The user confirms the consensus; agents implement from the body. Anyone who finds the two disagreeing treats the Spec as wrong, stops affected work and reports.

```markdown
**共識 v1**
- **目標**：一句白話結論。
  - 一句講不完才加補充。
- **不做**：這次不包含的事。
- **你要留意**：代價、極限或使用者口頭同意過的事。

# Spec 正文
```

- The first nonblank line is `**共識 v<N>**`; the block ends at the first `#` heading. Each top item is `- **主題**：結論` with a full-width colon; sub-items are indented two spaces, at most two levels.
- One topic per item, in plain Traditional Chinese full sentences, without paths or code details. Keep `已拿掉`, `不做`, `你要留意` last, in that order, and omit empty ones.
- Raise N whenever the consensus text changes; a body-only change keeps N. Re-review and reconfirm only when requirements, scope or criteria change.
- After the user has confirmed a version, mark later changed or added items with `（v<M> 改）` (M = the version that last changed it) and list removed items under `已拿掉` with the same mark. Drop the marks of a confirmed version at the next revision. v1 has no marks.
- Until #918 adds a validator: the confirmation question links the issue, writes `共識 v<N>` and the one-line review result, and quotes the block inside `【詳細資訊】` so the decision record keeps what was approved. Write `共識 v<N>` in the chat message too. If the block is too long for that section, save it as `.lat/runs/issue-<N>/consensus-v<N>.md` and put the path and its sha256 in the card instead. Before acting on the answer, check the issue's block still matches the quote or copy. A reconfirmation first lists what changed and what was removed.
- Tickets carry no consensus. An already confirmed Spec gets one only when it is materially revised, starting at v1.
