---
name: three-tier-testing2
description: Use for LAT v2 test planning, Compose isolation, affected and full suite runs, hook checks, and merge or release evidence.
---

# Test commands

Run scripts from this skill with `uv run --no-project python <skill>/scripts/<script>` in the project. Gate commands below use `suite-gate.py`.

| When | Command |
| --- | --- |
| Editing | Run chosen files directly with time and memory limits. Default to unit tests. Select integration or real-service E2E explicitly. |
| Changing Compose or env filenames | Run `compose-lint.py <project-directory>`. Fix each reported location. Check production bind paths and assigned ports separately. |
| Adding tests | Map their source paths in `.suite-gate.d/<topic>.json`. Run `affected --base <start>` to check selection. |
| Final branch commit | Run `affected --base <start> --purpose pre-merge` once. |
| After merging a batch | One owner runs `affected --base <batch-start> --purpose post-merge`. |
| Before main or tag push | Run `run --registered --purpose release`. The pre-push hook checks full-suite passes. |
| Investigating a failure | Read `status --json`. Inspect first failures on rerun-only passes. Use `run --reason "<why>" -- <command>` for an extra full suite. |
| Background timer | Run `background --repo <project>`. |
| Cleanup ticket | Follow [cleanup](references/cleanup.md). |

Report the passing affected-summary run ID and the executed groups’ fingerprints from status --json. Check for changed content, incomplete groups and failed exits. Keep missing real-service evidence explicit even when fixtures pass.

Use a separate project per test task. Pass `-f compose.integration.yml -p <project>_integration_<task>` or `-f compose.e2e.yml -p <project>_e2e_<task> --env-file .env.e2e` on every Compose command. For CI injection set `COMPOSE_DISABLE_ENV_FILE=1` and clear `COMPOSE_ENV_FILES`. Preserve review-site volumes.
