# LAT replay harness

Run from this directory on the benchmark host. Private inputs and outputs stay outside Git.
Use the frozen Docker image ID and lock from the run report. The image contains Python,
uv, Bun, Node, Git, Chromium, HCOM, the two JS dependency trees, and Python packages.
No host mounts, provider credentials, network or Docker socket enter a round.
All repository exports come from the four fixed projects under the user's home.

## Prepare the sample

Set `R` to the private experiment directory. The reviewed `tracker/<id>.json` inputs
contain number, title, open state, curated body, and an array of vetted pre-fix comment
texts. An empty array deliberately omits all comments. Never pass a raw issue response.

```sh
uv run --no-project python bench.py validate "$R/corpus" --candidates "$R/../lat-slim/bench-candidates.md" --image "$(cat "$R/image.id")"
uv run --no-project python bench.py lock "$R/corpus" --tracker "$R/tracker" --dependencies "$R/dependencies.txt"
uv run --no-project python bench.py replace "$R/corpus/lock.json" --ids 1 --out "$R/replacement.json"
```

Validation runs at most two containers at a time. Use `--ids` for a subset in a fresh
directory. Each case records logs, XML, identities, the grading overlay digest and the
immutable image. The old and fixed tree must execute the same items, with no skips and
at least one failure only on the old tree. Long shared suites use named regression
filters, frozen in each row. The lock samples proportionally in source order. Replacement
takes the first remaining row of the same project. If exhausted, seek new candidates
there and report any remaining gap. Preserve prior locks and attempts.

## Replay and grade

```sh
uv run --no-project python round.py "$R/corpus/lock.json" "$ID" "$OUT" --version local --ref b3917a1f --issue "$R/tracker/$ID.json" --other "$OTHER_ROUND_MARKER" --controller "$DRIVER"
uv run --no-project python grade.py "$R/corpus/lock.json" "$ID" "$OUT"
```

`OUT` must be new. Point `--other` at a real marker belonging to another round.
For the new arm use `--version next --ref <integrated commit> --install-next <script>`.
The installer runs inside the container and must register the integrated version's
hooks in both isolated client directories. The new arm requires all five skills.

The controller is a self-contained shell driver for the experiment. It runs in
`/work` with the fresh Git snapshot, the local `gh issue view|edit|comment|close`,
and `ask <literal phrase>` for extractive answers. All children must run there.
Only committed HEAD changes count. Keep the complete controller transcript in
`$HOME/record`. Emit normalized JSON lines in `$HOME/record/events.jsonl` from
the client transcript, including the model for each usage increment, rule-text
tokens read by the controller, and the post-dispatch compression observation.

```jsonl
{"type":"usage","model":"fixture","tokens":47}
{"type":"controller_rule","tokens":12}
{"type":"compact","trigger":"after dispatch","checklist":{"review":true}}
```

The included environment supports offline drivers. Provider transport, client
adapters, forced compression, batch scheduling and statistical analysis belong to
the separate experiment. A fixture proves the transport of recorded observations
only. Missing evidence fails summarization. Attempts have a three-hour deadline.

After the agent container exits, the grader applies the delivered patch without
test edits to the locked test tree in a separate container. Missing, skipped,
interrupted or failed items need an original-fix control on the same image.
A passing control means incorrect delivery. A failing control allows two grading
retries and then invalidates the pair. No agent reruns occur in this command.

A failed controller still yields a partial summary with missing observations listed.
If export fails, keep the stopped container named in `recovery.json`. Copy
`/home/runner/record` again to a fresh destination and verify the recovered
evidence before removing the container. JS reporters can mark cases outside a name filter
as skipped in XML. Only cases matching the frozen filter are graded, and any
skip among them disqualifies the run.
