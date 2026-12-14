# Cleanup ticket

1. Run `suite-gate.py status --json | cleanup.py` with both scripts under `uv run --no-project python`. Check the reported suites, slow files and flaky tests in the ticket.
2. Reproduce slow or flaky cases separately. Preserve coverage when combining fixtures or dropping redundant cases.
3. Verify the changed suite through `suite-gate.py run --reason "cleanup verification" -- <command>`.
4. On closing the ticket, run `suite-gate.py cleanup-done --command "<command>"` in the project. The next pass supplies the baseline.
