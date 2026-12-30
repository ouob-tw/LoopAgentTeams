"""The suite gate behind suite-gate.py, one responsibility per module.

Modules import only downwards in this order, so there are no cycles:
common, config, shell, fingerprint, parser, host, storage, output, remote_common,
remote_container and remote_legacy, offload, tracker, runner, affected, release, estimate, background,
full_run, hook, status, cli. Load it through suite-gate.py, whose names are the public ones.
"""
