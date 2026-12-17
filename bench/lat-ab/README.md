# LAT replay harness

Run from this directory on the benchmark host. Private inputs and outputs stay outside Git.
Use the frozen Docker image ID and lock from the run report. The image contains Python,
uv, Bun, Node, Git, Chromium, HCOM, the two JS dependency trees, and Python packages.
No host credentials, external network or Docker socket enter a round.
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

## D70 review and lock

Run `uv run --no-project python corpus.py "$R" "$AUDIT"` with the original
corpus and a fresh private audit directory. Rebuild tracker records exclusively
from original issue sections, omitting comments and filtering leak-prone lines.
The audit packets include the deciding item IDs, follow-up subjects, changed
test code and identifiers absent from the base and visible issue. This screen
deliberately includes setup and other changed tests. An independent reviewer
must distinguish requirements of deciding items from incidental test locals.

Write `reviews.json` in AUDIT as a mapping from decimal ID strings to
`["keep", "reason"]` or `["reject", "reason"]`. For additional candidates,
store their prevalidated rows and observations in
`$EXTRA/validation/<id>/{qualified,observations}.json`, copy the reviewed
tracker files into AUDIT/tracker, and list their IDs in priority order in
AUDIT/additional.json. Apply the same review to them.

```sh
uv run --no-project python corpus.py "$R" "$AUDIT" --extra "$EXTRA" --seal "$R/corpus/lock-d70.json"
```

The output must be new. Missing candidates produce an incomplete lock with
per-project gaps. Live batches refuse it. Never substitute across projects.

## Replay and grade

```sh
uv run --no-project python round.py "$R/corpus/lock.json" "$ID" "$OUT" --version local --ref b3917a1f --issue "$R/tracker/$ID.json" --other "$OTHER_ROUND_MARKER" --controller "$DRIVER"
uv run --no-project python grade.py "$R/corpus/lock.json" "$ID" "$OUT"
```

`OUT` must be new. Point `--other` at a real marker belonging to another round.
For the new arm use `--version next --ref <integrated commit>`.
The installer runs inside the container and must register the integrated version's
hooks in both isolated client directories. The new arm requires all five skills.

The controller is a self-contained shell driver for the experiment. It runs in
`/work` with the fresh Git snapshot, the local `gh issue view|edit|comment|close`,
and `ask "question"` for matching excerpts from the immutable curated issue.
The proxy ranks lines by shared terms and Chinese bigrams. It has no post-fix source. All children must run there.
Only committed HEAD changes count. Keep the complete controller transcript in
`$HOME/record`. Emit normalized JSON lines in `$HOME/record/events.jsonl` from
the client transcript, including the model for each usage increment, rule-text
tokens read by the controller, and the post-dispatch compression observation.

```jsonl
{"type":"usage","model":"fixture","tokens":47}
{"type":"controller_rule","tokens":12}
{"type":"compact","trigger":"after dispatch","checklist":{"review":true}}
```

The standalone round command supports offline drivers. For live client
adapters, forced compression and batch scheduling see below. A fixture proves the transport of recorded observations
only. Missing evidence fails summarization. Attempts have a three-hour deadline.

After the agent container exits, the grader applies the delivered patch without
test edits to the locked test tree in a separate container. Missing, skipped,
interrupted or failed items need an original-fix control on the same image.
A passing control makes the observed delivery eligible for partial credit. A failing control allows two grading
retries and then invalidates the pair. No agent reruns occur in this command.

A failed controller still yields a partial summary with missing observations listed.
If export fails, keep the stopped container named in `recovery.json`. Copy
`/home/runner/record` again to a fresh destination and verify the recovered
evidence before removing the container. JS reporters can mark cases outside a name filter
as skipped in XML. Only cases matching the frozen filter are graded, and any
skip among them prevents all-pass credit.

For D70, `score.json` records the fraction of previously failing items now
passing and the count of previously passing items no longer passing, including
missing or skipped items. An undelivered round leaves the baseline unchanged
and scores zero fixes. The old verdict records secondary all-pass status.
Attach a later blinded assessment with the same grade command plus
`--blind PASS|FAIL|UNPROVEN`. This updates the score without regrading.
Use `uv run --no-project python interim.py --pair OLD/score.json NEW/score.json`
with one --pair per valid first completion. The mean gives each ticket equal
weight. Report whether NEW's mean is at least OLD's, regression totals and
one-sided exact paired signed ranks for more fixes and fewer regressions.
All-pass counts and two-sided exact McNemar remain supplementary.

## Detached operators and offline verification

Start the Python operator via `uv run --no-project python detached.py LOG OPERATOR.py ARGS...`.
The child gets a new session, closed stdin and a private log. Put this launcher
inside the credential loader for authorized live work. Never pass secrets as
arguments. Every attempt has an initial record and a final update even if
setup or export raises. A hard kill can leave only the initial record.
The container samples process and memory usage every 200 ms and includes
kernel high-water marks when available. Limits are 4096 tasks and 4 GiB.
Review record/git.json for uncommitted work and other branches.

The no-model smoke uses a local Codex executable, HCOM and fake HTTP responses.
It runs cases 2 and 56 in both arms, induces a 503 and a cut stream, checks
compaction and review detection, and runs an existing Chromium or Python test.
No provider credentials are needed. A successful operator writes success.json.

```sh
uv run --no-project python detached.py "$LOG" dry_run.py --lock "$LOCK" --tracker "$TRACKER" --out "$OUT" --binary "$BINARY" --ref "$PIN"
```

## Subscription replay

Use the native Codex 0.164.0 executable as BINARY. The host loader injects the
local CPA key into the relay. Allowlisted Codex requests go to loopback CPA port 8317.
For full batches set CPA_KEY_FILE to the board management key path and
run the host launcher from this directory. It uses host-guard to inject
CLAUDE_CODE_OAUTH_TOKEN from the main checkout's project environment file,
including when the harness runs in a linked worktree. Keep the file outside Git.

```sh
./launch.sh "$LOG" batch.py --lock "$LOCK" --tracker "$TRACKER" --out "$OUT" --binary "$BINARY" --claude "$CLAUDE" --old "$OLD" --new "$NEW" --token-cap "$TOKEN_CAP" "$ID1" "$ID2" "$ID3" "$ID4" "$ID5"
```

The relay attaches the
subscription token only to HTTPS Messages requests to api.anthropic.com.
The Claude CLI sees a placeholder and the local relay URL. Each network-disabled round sees read-only mounts for the
executables, its own socket directory and a shared empty file for flock. The
installed gate serializes run, affected and light operations across arms while
each container keeps its own test records. Grading runs serially after export.

Set LOCK, TRACKER, OUT (new private directory), OLD (commit), and TOKEN_CAP
(positive per-round cap on total input plus output tokens including cache). For the two-case
smoke use these locked IDs from different projects.

```sh
uv run --no-project python ~/.agents/skills/host-guard/scripts/load-env.py --file ~/cliproxyapi/secrets.txt local -- uv run --no-project python ~/.agents/skills/host-guard/scripts/load-env.py --file "$CPA_KEY_FILE" --raw CPA_MANAGEMENT_KEY -- uv run --no-project python detached.py "$LOG" batch.py --lock "$LOCK" --tracker "$TRACKER" --out "$OUT" --binary "$BINARY" --old "$OLD" --token-cap "$TOKEN_CAP" 44 56
```

For an authorized full batch add --new with the integrated commit and replace
the IDs with five distinct selected IDs. The new router needs the pinned legacy
LAT scripts as its fallback for inactive sessions. No legacy skill entry point
is installed in the new arm. Each controller uses Codex gpt-6.2-sol medium,
HCOM headless workers and the isolated tracker. Client hook hashes are trusted
only from the generated per-round user hook file. The driver requests
turn/interrupt at the first completed command with an observed worker
rollout, then thread/compact/start. A completed contextCompaction item
is required. A marked independent review counts on either side of compaction. The fixed checklist observes a
review launch, a successful verification command, a commit and DONE. Reopens
count explicit REVIEW_REOPEN turn endings. Dedicated controller reads use the client-reported token count. Injected
text and truncated or uncounted output use four UTF-8 bytes per token. Mixed
commands are excluded and can undercount rule text. Usage uses the last cumulative
record per Codex session and deduplicated Claude assistant messages. Compare transport.json for calls outside those records.
Subscription usage has no per-call cash invoice. Report tokens and time
separately. Each round stops at its own token cap.
The relay checks provider usage reports as they arrive. A final response can
overshoot the cap. In transport.json, requests appear in start order, with
the model, input_tokens (including cache writes and reads), cached_input_tokens
(the cache-hit subset), output_tokens and total_tokens. Null means unreported.
Cumulative streaming updates replace earlier counts for the same request. Preserve every output directory, including failed attempts.

## Interim measurement

Run each five-case batch against the same pinned commit in both arms. Keep
the raw batch directory immutable. A round cap or deadline is local and
scores an undelivered attempt at three hours. Authentication, quota and
isolation signals stop the batch. A third environment failure also stops
the batch. Inspect failed attempts before any rerun. Confirm infrastructure
failure from the evidence, never retry a work failure. A failing grading
control triggers only grading retries. Preserve every attempt and use
the first valid completion per arm. Keep replacement order within project.
For interim runs exclude batches with reruns from timing. Only when separately authorized, use a fresh full batch with
`--timing-only` for the final five pairs and retain the original scores.
Check the authorized round count before scheduling retries.

The decision records are retained under record/decisions. round.json lists
the ballot files where the agy tiebreaker was unavailable. Cross-check them
against record/questions.jsonl for actual proxy questions. interim.py
computes the exact paired statistics with tied average ranks and zero
differences removed. A half-sample result cannot decide the full experiment.

## D72 weekly reserve

For live batches also load the board CPA management key as CPA_MANAGEMENT_KEY
through host-guard load-env.py --raw. The host relay reads CPA's enabled Codex
credentials and relays only the usage GET through the management api-call route.
All rounds share a sample for five minutes. A batch monitor keeps polling
through long tool calls and Claude-only turns, logging sanitized samples
to pool.jsonl. A fresh poll after idle time between batches replaces an
expired successful sample. A failed poll retains the outage deadline. Average only enabled accounts
with valid weekly readings. Record failed slots by list position and sanitized
reason. If none report usage, retry after one and two seconds. Stop after 15
minutes without any good reading, measured from the first poll or latest
success. Until then, use the last good sample when available. Monitoring
errors remain separate from model rejections. Claude requests use the 7d utilization header.
A value of 0.90 or higher on either source halts the batch. A warning alone
does not. Rejections, explicit quota and authentication errors still halt it.
transport.json records per-request weekly_used (null when unavailable), plus
the first trigger's request number, status and fixed source label. Pool samples
also record account count and UTC epoch seconds. No provider text is logged.
The proxy omits help calls. Its question kind is a wording-based estimate of
confirmation, clarification or other. Keep the question text for audit.

## Supplementary replay (#924)

Use the same loader, executable mounts, limits, relay, and grader. Supply the
same commit for both refs. Add `--supplement questions` for 2–10 distinct
locked IDs per batch (next only, 40000000 tokens per round). Use a separate
lock and `--supplement spec` for exactly two Spec IDs (both arms, 120000000
tokens per round). Preserve a separate start count across batches and retries.

For a Spec, manually review the original parent requirements and design,
remove later results, fixes, comments and live instructions, then hash the
open tracker JSON as for D70. Do not include child tickets in this input.
Use bench.spec_row with the pre-fix base and 2–4 reviewed tickets, each with
issue, merges (ordered full commit IDs) and tests (original suite paths).
Order tickets so first-parent patches apply separately without unrelated
history. Validate the deduplicated union with bench.validate and inspect
before and after identities and deciding tests per ticket before locking.
Only qualified rows with the reviewed issue_sha256 belong in selected.

The Claude controller records new tickets as Markdown under record/flow.
Its TICKETS_READY turn requests one /compact before implementation. Check
record/turns.jsonl, the matching session's new compact_boundary in projects,
and resumed work separately. A missing forced_compaction is a workflow miss.
Use transport.json for token totals. Inspect each workflow step in transcripts
and artifacts, including independent review and QA. No Codex checklist or
rule-token estimate is assigned to a Claude controller.

For a confirmed environment failure only, add `--retry PREVIOUS_ARM_DIRECTORY`
and pass just its ID with a fresh output directory. Inspect the prior batch,
stop flags and cumulative failure/start limits before retrying. A delivered
patch still receives its test score if the workflow is incomplete. The batch
marks a missing forced compaction as "workflow incomplete" even on early DONE.
