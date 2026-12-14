# Questions and advisors

Before asking, check the facts and existing authority yourself. For help questions, try your own remote abilities first (ssh, screenshots, desktop control, browser).

## Writing a card

Pipe the card to `L ask` on stdin. The tool rejects cards over the limits and prints each section's length.

```markdown
## 正式版要怎麼併入？
審查和驗收都通過了，只差要不要併進 dev。

- A. 合併到 dev，不推送（建議）
  本機安裝內容會與 dev 一致。
- B. 先不合併

➡️ A：先讓本機版本一致。

【詳細資訊】
選填：背景句講不完的來由。
【詳細資訊結束】
```

- Write the card in Traditional Chinese and plain words. The title is the question itself. One sentence of context follows.
- Single choice uses `- A.` items, multiple choice uses `- [ ]` items. Never mix them. Mark the recommendation with （建議） and explain it in the `➡️` paragraph.
- A help question asks for one action and has the option `已完成`.
- UI choices come with a picture or demo link (see /ui-choice-demo).
- Pass `--row N` when ledger work waits for the answer. The row and its dependents stay blocked until a human answers.

## Categories

`--category` decides the route. `--subject` names what the question touches: `none`, `spend`, `delete-user-data` or one global `must_ask` item.

| Category | Use for | Route |
|---|---|---|
| `technical` | Implementation details inside confirmed scope | Advisors settle it |
| `assumption` | A reasonable default the user would rarely notice | Advisors settle it |
| `sample` | Picking among prototypes or samples | Advisors settle it |
| `ticket-confirmation` | Confirming a short-flow ticket and its criteria | User; advisors may proxy-confirm under an unattended grant |
| `spec-confirmation` | Confirming a Spec and its consensus version | User; needs a done spec-review row or `- skip-review:` in the Spec |
| `other` | Everything else | Advisors vote; `human` goes to the user |

Any subject other than `none`, or a card that mentions spending or deleting user data, always goes to the user. Advisors (Codex and Claude) vote independently, debate up to three rounds, then agy casts a third vote. No majority or no agy sends the question to the user with both sides' reasons.

For `other`, pass `--authority` naming the existing authorization you rely on. When `preauth check` says ask for merge, push, deploy or install-host, pass `--action` and, after the answer, run `preauth do --question <ID>`.

The tool prints `DECIDE: <ID> r1` for a pending question or `<ID> <status> <choice>` for a settlement. Act on a settlement at once.

## Answers and settlements

- Only a human answer releases a pending question. No reply, an agent's report or an advisor opinion is not consent. Silence after other work finishes is not consent either.
- Board and panel answers are recorded automatically as `status: answered`. Read the recorded answer and act inside what it covers. If it is ambiguous or covers several questions loosely, ask again with a new card.
- For an answer given in chat, record it with the original LAT tool, which shares the file formats:
  `uv run --no-project python ~/.agents/skills/lat/herdr-panel/lat_panel.py question record-chat --questions <workspace>/.lat/questions/<your HCOM name>.md --decisions <workspace>/.lat/decisions --id D1 --text '<verbatim answer>' --source '<session and message>'`
- A rejection does not authorize an alternative. A materially changed proposal is a new question.
- The Stop hook makes you list unreported advisor settlements before the final line. If the user overrules one, run `L ask --reopen D1` and follow the new answer.
- Advisors never widen authority. They cannot release a question the user has already been asked.
