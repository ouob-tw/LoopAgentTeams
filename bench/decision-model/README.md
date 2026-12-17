# Decision-model benchmark (ticket #929)

Measures whether a decision model (TypeSafe Jev, Perplexity's Decisions API) or an LLM judge can settle LAT process questions that today's code rules cannot. The main question: when a preauth check says `ask`, can the agent fix it itself, or must the user decide? A smaller set asks which tool a blocked shell command should have used.

Run with Python 3.11+ on Linux. Every data file stays outside the checkout, mode 0600. The scripts print counts only.

```sh
RUN=/path/outside/the/checkout
uv run --no-project python harvest.py "$RUN/episodes.jsonl"     # preauth asks and what came next
uv run --no-project python harvest_other.py "$RUN"              # brief refusals, host-guard blocks
uv run --no-project python build.py "$RUN/episodes.jsonl" "$RUN/snapshot.jsonl" --tools "$RUN/tools.jsonl"
uv run --no-project python baseline.py "$RUN/episodes.jsonl" "$RUN/snapshot.jsonl"
```

## What the labels mean

- `harvest.py` reads `lat-preauth` check and do output from Claude and Codex transcripts and groups the asks of one action in one session into an episode. An episode ends with an `allow` (the agent fixed it) or a user act: a decision record answered for that action, a manual preauth record, or a `grant`. Episodes with neither stay `open` and get no label.
- `rules.py` sorts each ask reason into a family. The family says what code already knows: `user` (allow=false, branch outside the list, always-ask), `agent` (bad arguments, run the suite, wrong commit), or `gray`. Only gray asks would reach a model.
- `build.py` labels an episode `auto` when the agent fixed it or the user approved the recommended option unchanged, and `user` when the user chose otherwise or a rule makes it the user's. Unchanged approvals are a proxy: they show the user added nothing, not that a model may approve.

## Privacy

Only the `state` of a snapshot row leaves the host. Preauth reasons pass through `build.redact`: hashes, paths, ticket references, emails, agent names, environment variable names, commit subjects (only the type stays), and the names of every folder in the home directory are replaced. Shell commands are reduced to their shape by `shape.py`: known command names, flags and operators stay; every other word becomes a marker. Review the snapshot before any paid run and pass its digest.

## Running a provider

```sh
uv run --no-project python ~/.agents/skills/host-guard/scripts/load-env.py \
  --file "$PROJECT/.env" TYPESAFE_API_KEY -- \
  uv run --no-project python evaluate.py "$RUN/snapshot.jsonl" \
  --reviewed-sha256 "$DIGEST" --provider jev --cap 0.10 --max-calls 400
uv run --no-project python evaluate.py "$RUN/snapshot.jsonl" --summary
```

Providers: `jev`, `perplexity`, `cpa` (an OpenAI-compatible chat judge through the local CLIProxyAPI; no charge, so `--max-calls` is its limit) and `or:<model>` (OpenRouter decision models at `/api/v1/decisions` with `OPENROUTER_API_KEY`, listed in `OR_MODELS`). An `or:` call reserves twice the byte bound and is charged the `usage.cost` from the reply; a missing, negative or higher cost stops the run with the call left open, and any failed reply is settled at zero (OpenRouter does not bill failed requests) and stops the run. `typesafe/jev-router` is not supported: it is a model router that answers through a generative model, so its cost cannot be bounded in advance. Each provider's request configuration is pinned by a `config` line in the journal the first time that provider runs. Calls run one at a time. Before each call the runner reserves an upper bound (request bytes as tokens at the listed input price) and stops before the cap would be passed; no cap above 5 USD is accepted. The journal `journal.jsonl` next to the snapshot records each call before it is sent. A 429, 503 or 529 is recorded at zero cost and stops the run; it resumes later. Any other failure, or a reply without usage, leaves the call open, and the runner refuses to continue until someone checks billing and appends the result line by hand. Never delete the journal; a changed snapshot needs a new directory.

`--summary` prints, per provider: answers, latency, invalid replies, right answers per rule class, and for each threshold on P(agent can fix) how many asks would be routed to the agent, how many of those were right, and how many must-ask rows would have slipped through. Pick the threshold on `dev` and read the result on `test`.
