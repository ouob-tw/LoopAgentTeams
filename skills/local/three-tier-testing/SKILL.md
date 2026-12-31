---
name: three-tier-testing
description: Use for LAT v2 test planning, Compose isolation, affected and full suite runs, hook checks, and merge or release evidence.
---

# Three-tier testing

Run this skill's scripts with `uv run --no-project python <skill>/scripts/<script>` from the project.

## Tiers

| Tier | Directory | External dependencies |
|---|---|---|
| Unit | `tests/unit/` | None; everything mocked |
| Integration | `tests/integration/` | Fakes such as a test database; external services mocked |
| E2E | `tests/e2e/` | Real services, no mocks |
| Acceptance (optional) | `tests/qa_e2e/` | Like E2E; one test per Spec criterion, written by QA, never edited by the implementer |

- A bare test command runs unit tests only (pytest `testpaths`, the runner's include pattern or a build tag); other tiers are selected explicitly. Split frontends and backends keep their own `tests/`.
- A test that imports a real external service is an integration test wherever it lives; move it rather than mocking the import. Anything with a mock is not E2E.
- Integration services run on the host by default; use Docker when the project already uses Compose or needs several databases or queues.
- Test what the requirement asks for and what users see, plus business-critical paths, error handling, edge cases, security boundaries and data integrity. Pick the lowest tier that proves the behaviour.

## Evidence

- Results are PASS, FAIL, UNPROVEN (not enough evidence) or NOT_EXECUTED; never summarize unproven or untested items as passing.
- When a test overrides permissions, auth, quotas or model decisions, say what it replaces and link evidence that runs the real path; without it that guarantee is UNPROVEN.
- External API fakes come from recorded real responses, including at least one real "no data" response per query used. If the real API cannot be reached, record why and mark the dependent criterion UNPROVEN.
- A product bug fix needs a regression test that fails on the old version for that bug and passes after the fix. The implementer shows this once; import or setup errors do not count as reproduction.
- Find the cause of a flaky test, fix it, then rerun that file; repeated full-suite runs prove nothing.

## When to run what

Gate commands are `suite-gate.py` subcommands. Use the installed gate for shared merge or release evidence. When running checkout code or fixtures, set `SUITE_GATE_STATE_DIR` to a fresh directory under `/tmp`.

| When | Command |
|---|---|
| Editing and review fixes | Run chosen files directly with time and memory limits. The hook sends full-suite commands through the gate. |
| Adding tests or source files | Map them in `.suite-gate.d/<topic>.json` (not `.suite-gate.json`), then check selection with `affected --base <start>`. Do this before any full suite: a rule changes every suite's fingerprint, so `run` refuses registered full suites while a new test file has no rule (`--purpose release` only warns). |
| Final commit of a ticket | `affected --base <ticket start> --purpose pre-merge` once; its summary is the merge evidence. |
| After merging a batch | One agent runs `affected --base <batch start> --purpose post-merge`. |
| Before pushing main or a tag, or a release-flow preview branch | `run --registered --purpose release`; the pre-push hook requires full-suite passes. With `release_flow`, preview takes integration-branch commits that contain remote main, and main takes the preview tip or an approved hotfix. A failed suite reruns once with `--rerun '<why>'`. |
| Telling the user how long a preview will take | `estimate --commit <commit>` |
| A full suite is truly needed | `run --reason "<why>" -- <command>`. |
| Investigating | `status --json`; for a pass marked rerun-only, inspect the first failure. |
| A wait on a suite expired | `status` shows each running suite's `last output … ago`. Wait again only if that is shorter than the suite's longest quiet step; otherwise have its owner diagnose it. |
| Background timer | `background --repo <project>`. |
| Cleanup ticket | Follow the steps in the ticket; `suite-gate.py status --json \| cleanup.py` lists what is due. |

Report the passing affected-summary run ID and the fingerprints of the groups it ran. Passed content is reused; do not rerun it. Keep missing real-service evidence explicit even when fixtures pass.

## Shown in hcom

A suite that holds a slot, here or on another host, is a claim in hcom (`hcom who <host>`) with source `gate:<run id>`. It is valid for 15 minutes and renewed every 5, so after a killed gate it disappears by itself. A failing or hanging hcom costs at most 2 seconds per report and one warning, never the suite. A gate whose state directory is in a temporary folder reports nothing unless `SUITE_GATE_HCOM` names the hcom command to use.

## Project registry

In `.suite-gate.json`, set `version: 2` and declare `integration_branch` once. The work ledger, pre-authorization and release flow inherit it. Resolve reported branch conflicts where they are declared before merging or pushing.

```json
{
  "version": 2,
  "integration_branch": "dev",
  "suites": [
    {"cwd": ".", "command": "bun test", "affected_command": "bun test {tests}"}
  ],
  "affected": {
    "core": ["tests/core.test.ts"],
    "map": [{"paths": ["src/**"], "tests": ["tests/*.test.ts"]}]
  }
}
```

- The gate derives hook patterns and, for supported commands, the affected template from each suite. Set `affected_command` with `{tests}` when derivation is insufficient, `affected_cwd` when it runs elsewhere, and `hook_patterns` for extra command forms.
- Use suite-level `depends_on`, `local_only` and `container` for content scope and placement. Top-level `fingerprint_include` adds files to fingerprints. Use `affected.shared` for shared paths and `affected.checks` for extra checks.
- Keep separate `.suite-gate.d/<topic>.json` rules while tickets run in parallel. When the gate warns about more than 20 files, run `compact-map --repo . --preview` to inspect the proposed grouping, then `compact-map --repo .` on a clean checkout to apply it. The tool checks that selection stays equivalent.

## Upgrade shared gate installations

Follow [ADR 0007 decision 4](../../../docs/adr/0007-suite-gate-reservation-admission.md#決定) and coordinate the change with the controllers sharing the host.

1. Pause gate entry points and background timers. Include `run`, `affected`, `status`, `estimate`, client hooks and Git pre-push. Check the process list and wait until old gates and local holders have cleared. Old queries can write shared state.
2. For each repository with the retired commit hook, run the new script's `uninstall-pre-commit --repo <repo> --preview`. Apply it without `--preview` after checking that the diff removes the gate block and preserves any custom checks. Do this before replacing the old entry points.
3. Switch all entry points together to the reader that supports both registry versions. Install the client hook with `install --client claude` or `install --client codex`. These clients call the stdlib `suite-gate-hook.py` with system Python. Invoke that script directly with a JSON `PreToolUse` payload on stdin to check a hook. For AGY, account for its adapter's separate launch cost.
4. While other entries stay paused, run the installed v2 `status --json` once against shared state to trigger its first-open SQLite migration. Verify that the database is readable, the old files are archived and any pending remote jobs remain visible. Resume gate use after those checks.
5. After the compatible gate and pre-authorization readers are active, preview the project conversion with `migrate --repo . --preview`. Run `migrate --repo .` on the committed v1 registry and commit the converted v2 file. Check the affected selection after any map compaction.

## Release flow

In v2, add `"release_flow": {"preview": "preview", "production": "main"}` to use the release branches. It inherits `integration_branch`.

- `affected` never starts a full suite. Every run that selects tests, or finds a shared or unmapped file, also runs the files in `affected.core` (paths or globs); only identical content reuses their pass. A change that needs no tests runs nothing. Shared and unmapped files are listed in the summary's `trigger_files`. A shared file also runs what the map gives it: the tests of every rule whose `paths` match it, and itself when it is a test. `affected` fails without `affected.map` and `affected.core`.
- `install-background` with `--repo <project>` sets the timer to 04:30 Asia/Taipei daily with no catch-up, and `background` skips a suite only when the same content already passed. Run `install-background` again after adding or removing `release_flow`.

## Offloaded test environments

When a project needs a repeatable environment on other hosts, put a Dockerfile and `inputs.txt` in `.suite-gate/env/`. The gate builds on the receiving host using that directory as the build context. In `inputs.txt`, list one repository-relative regular file per line, in hash order. Blank lines and lines starting with `#` are skipped. Use `COPY inputs/<repo-relative-path> …` for listed files. The gate hashes the Dockerfile, the list itself and the listed files in order to select the image. Include build dependencies in these hash inputs.

Include `/bin/sh` in the image and use paths under `/work` in offloaded commands. The gate mounts the synced checkout there, runs as the receiving account's UID and GID, and assigns a temporary home. Mark tests that need host tools or paths `local_only`. Set `"container": false` in the corresponding v2 `suites` entry to use legacy remote-host execution for that directory. The `local_only` rules take precedence.

The copy there has one commit of the content sent: no history, tags, other branches or remotes. An entry of `remote_needs` (`{"<dir>": [{"check": ..., "install": ...}]}`) applies to its directory and every directory below it.

Stopping the gate, also by killing it, stops its run on the other host. After a lost connection the run goes on there and the gate reconnects; only when this whole host goes down, or the other one stays out of reach, does the run last until its watchdog misses the heartbeats for `remote_lost_seconds` (600 by default).

Use a fresh record with `mode: "container"` to verify a run on a real container host. Read `host` and `envversion` to identify the environment. A reuse entry's `reused_from` identifies the earlier result. When changing the remote runner, verify that SSH, rsync and Docker resolve to test doubles and that their destinations stay inside the test fixture before running its tests.

When the environment description, image build or container startup fails, check `environment_faults` in `suite-gate.py status --json` for the host, version, stage and summary. The gate runs the suite locally and links the event to its normal test result. An active LAT controller receives the notice for its assigned worktree. Confirmed delivery starts a 24-hour quiet period for the project and environment version. Fix the failing environment and use an explicit rerun when checking it again, since the local result follows the existing reuse rules.

Each remote environment image has one shared last-use stamp under `~/.cache/suite-gate/env-used/` on the receiving host. The stamp uses the project name and version from the image tag. A host probe or `clean-remote` merges older stamp names while keeping the latest use time, checks stamps older than 14 days, verifies the image's project and environment version labels, and removes its tag only when no running container uses it. The `clean-remote --days` option applies to checkout caches.

## Compose and env files

Run `compose-lint.py <project-directory>` after changing Compose or env files and fix each reported line. Allowed files: `compose.integration.yml` (values inline, secrets from `TEST_*` variables), `compose.e2e.yml` with `.env.e2e`, `compose.yml` with `.env`, and `.env.example` listing every key (E2E-only keys under `# --- E2E only ---`).

- Every test Compose command passes `-f` and `-p`: `-p <project>_integration_<task>` or `-p <project>_e2e_<task> --env-file .env.e2e`. For CI-injected variables set `COMPOSE_DISABLE_ENV_FILE=1` and clear `COMPOSE_ENV_FILES`. A shared project name lets `--remove-orphans` delete the other side's containers.
- Test Compose files stand alone (never layered on `compose.yml`) and never mount production data paths.
- Publish only ports the host needs, on non-default ports, one range per parallel task.
- Development tests reuse the dev image with mounted code; formal E2E and QA build the production target without mounts. Keep build cache; never prune globally.
- Save results and logs, then remove your task's containers, networks, test volumes and images, or hand them to a named owner.
- A long-lived review site lives in `compose.e2e.yml` as `review-*` services with `profiles: [review]`, always run with `-p <project>_e2e_review --profile review`. It never mounts production data or connects to a production database, keeps its data in its own volumes or in a test database and schema that automated E2E never resets, backs up before schema changes, and is never `down -v`'d or included in task cleanup.

## Isolated client homes

Put isolated `CODEX_HOME` or `CLAUDE_CONFIG_DIR` directories outside the project's evidence folders, copy auth files with mode 0600, record the path as a secret temp path, and destroy it with `shred -u` when done (`lat.py dispatch --isolate-home` creates and records one). Evidence keeps conclusions, command output and needed screenshots, never the whole home.
