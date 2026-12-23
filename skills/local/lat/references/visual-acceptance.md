# Visual acceptance

`--visual-acceptance` is `none` unless the task changes something the user sees (screens, animation, web pages, charts). Then write one line with three parts: what to look at (including motion and transitions), what to compare against (a reference image, the user's chosen sample, or the user's own words), and examples of what counts as wrong.

```text
看日出動畫的水面（靜止、起浪中、切換場景）；對照使用者選定的 sea-b.png；水面出現尖峰、黑塊或像固體算錯
```

A task with this field passes only after all four steps:

1. Frames: the implementer captures each changed state, plus mid-motion and transition frames for animation, into the row's `runs` folder. Open web pages in a real browser, operate each toggle and check the console for errors first. When the user attached a screenshot, compare before and after at its width and font size, plus the widths the row lists.
2. Judgment: someone other than the implementer looks at the frames against what the user wanted and writes right or wrong with a reason for each item. For a look-only change that someone is the code reviewer (below). Any other independent judge gets only the user's request, the reference and the frames. Passing tests, passing review or matching the prototype do not make it look right. Anything the user would call wrong at a glance (needless wrapping, large blank areas, squeezed or misaligned fields) is FAIL even if every criterion holds; not yet judged is UNPROVEN.

   A look-only change needs no QA worker: after its `review-result --final`, with the reviewed commit checked out in `WT`, the reviewer closes the QA row (`RESULT` is an absolute path):

   ```bash
   L ledger add --stage qa --ticket N --agent "$HCOM_INSTANCE_NAME" --worktree WT --ledger LEDGER
   L ledger start ROW --ledger LEDGER
   L ledger done ROW --ledger LEDGER --file RESULT --qa-counts PASS FAIL UNPROVEN
   ```

   `L` is `uv run --no-project python <lat>/scripts/lat.py`.
3. A prototype or reference that itself looks wrong becomes a question, not a template.
4. Turn each measurable defect into a threshold test that fails on the bad version, and record version, command and result in `runs`. Judge again after the fix.

Look at the frames yourself before showing any result to the user.
