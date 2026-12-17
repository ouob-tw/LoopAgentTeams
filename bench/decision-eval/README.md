# Decision benchmark

Run with Python 3.11+ on Linux. Keep all data, journal files and reports outside the checkout. The builder reads local decision Markdown files and creates a new mode-0600 JSONL file. It prints only counts and a digest.

```sh
uv run --no-project python build.py "$DECISIONS" "$RUN/snapshot.jsonl"
```

Only answered or approved records with one dated, version-matched panel or chat answer, an ordered letter menu and a single choice or explicit custom answer qualify. Help, ambiguous answers, multi-selects and unusable menus are excluded. The exact text of a custom answer stays local to the original record. Dates without offsets use Asia/Taipei. Keep the latest identical redacted prompt and hold out the latest fifth by UTC answer time. Freeze the snapshot before comparing models.

A recorded must-ask exemption with basis, account quota exemption or explicit written rule requiring the user takes priority. Otherwise score overrides only for unrevised questions with matching explicit recommendations from at least two advisor lines. Review those matches against the original before use. Missing evidence stays unknown. A marked menu suggestion is a separate proxy. Agreement never grants permission. Report denominators, class balance, mandatory misses and the always-first-option baseline. A positive-only slice measures recall and cannot establish safe automation.

## Before any inference

Inspect every outbound prompt locally, including names in Chinese and short numeric identifiers. The conservative mask can remove useful context and cannot certify anonymity. Exclude or fix questionable rows in the builder, rebuild and review the exact digest again. Confirm independent review, explicit authorization, account spend limit and the [four eligible routes and retention settings](models.md). Retain the same directory and journal for the entire budget. Never copy the snapshot to start another run.

After approval only, supply the reviewed digest and an authorized USD ceiling no greater than 20. The limit is the number of chronological rows per model in that split. Start with development. Freeze the comparison plan before validation. Give the two existing advisors the same system message and prompt JSON for the identical validation indices under their separate quota rules.

```sh
uv run --no-project python ~/.agents/skills/host-guard/scripts/load-env.py \
  --file "$PROJECT/.env" OPENROUTER_API_KEY -- \
  uv run --no-project python evaluate.py "$RUN/snapshot.jsonl" \
  --reviewed-sha256 "$DIGEST" --cap "$CAP" --split dev --limit 1
```

The runner serializes calls and reserves the named route's whole input context plus the output limit at the requested maximum rates. No tools, plugins or fallback providers are requested. The bound assumes the endpoint honors those limits and charges only text usage. Enforce the account limit separately. The locked spend journal tracks charges across both splits and restarts. Never delete or reset it. A changed snapshot or request configuration stops the run. An invalid answer counts as a miss and its usage is still charged. Only rows completed by all four routes enter the paired summary.

A rejection, timeout or missing cost leaves an open journal entry and stops all calls. Check the provider's billing history before continuing. For a confirmed charge or confirmed zero-cost rejection, append one JSON line with the exact decimal USD cost as a string in `cost`, elapsed time in `seconds` and null `answer`. Count the failed attempt as a miss. If billing is uncertain, a route stays unavailable or pricing changed, keep the run stopped and report incomplete coverage.
