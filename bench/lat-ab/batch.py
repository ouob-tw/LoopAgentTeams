"""Run one locked batch or exactly two old-arm smoke cases."""
import argparse
from concurrent.futures import ThreadPoolExecutor
import fcntl
from hashlib import sha256
import json
import os
from pathlib import Path
import threading
import time

from bench import save
from grade import grade, write_score
from round import launch, HERE
from transport import Budget
from pool_usage import pool as usage_pool


def sample_identity(rows, supplement):
    return dict(supplement=supplement, selected_sha256=sha256(json.dumps(rows, sort_keys=True).encode()).hexdigest())


def plan(rows, ids, old, new, supplement=None, retry=None):
    projects = {r["id"]: r["project"] for r in rows}
    if len(set(ids)) != len(ids) or set(ids) - projects.keys():
        raise ValueError("provide distinct selected IDs")
    if retry and not supplement:
        raise ValueError("retry requires a supplement")
    if supplement:
        if not new or old != new or not 1 <= len(ids) <= 10:
            raise ValueError("supplement needs one common pin")
        spec = supplement == "spec"
        if any(("tickets" in r) != spec or (spec and not 2 <= len(r["tickets"]) <= 4)
               for r in rows if r["id"] in ids):
            raise ValueError("wrong lock for supplement")
        if retry:
            if len(ids) != 1:
                raise ValueError("retry one environment failure at a time")
            previous = json.loads((retry.parent / "batch.json").read_text())
            if previous.get("sample") != sample_identity(rows, supplement):
                raise ValueError("retry must match the original sample")
            failures = json.loads((retry.parent / "environment.json").read_text())
            matches = [(i, arm, ref) for i, arm, ref in previous["jobs"]
                       if i == ids[0] and ref == new and retry.name == f"{i}-{arm}"
                       and arm in (("local", "next") if spec else ("next",))]
            if (previous["stopped"] or retry.name not in failures or len(matches) != 1
                    or (retry / "verdict.json").exists() or not (retry / "attempt.json").exists()):
                raise ValueError("requires an ungraded environment failure in a non-stopped batch")
            return matches
        if not spec and len(ids) >= 2:
            return [(i, "next", new) for i in ids]
        if not spec or len(ids) != 2:
            raise ValueError("expected two Specs or 2–10 question cases")
        return [(i, arm, new) for i in ids for arm in ("local", "next")]
    if new:
        if len(ids) != 5:
            raise ValueError("a batch requires five tickets")
        return [(i, arm, ref) for i in ids for arm, ref in (("local", old), ("next", new))]
    if len(ids) != 2 or len({projects[i] for i in ids}) != 2:
        raise ValueError("smoke requires two tickets from different projects")
    return [(i, "local", old) for i in ids]


def enforce_deadline(stop, finished, stop_for_pool):
    # Independent of the reader lock. A slow management request or backoff
    # must not extend the deadline while other providers still have traffic.
    while not stop.is_set() and not finished.is_set():
        remaining = usage_pool.last_reading + 900 - time.monotonic()
        if remaining <= 0:
            stop_for_pool("quota_unavailable", "cpa_pool_deadline")
            return
        finished.wait(remaining)


def monitor_pool(out, stop, finished, stop_for_pool):
    """Poll even during long Claude turns and tool calls without Codex traffic."""
    try:
        with (out / "pool.jsonl").open("a") as log:
            while not stop.is_set() and not finished.is_set():
                sample = usage_pool.sample()
                print(json.dumps(dict(checked_at=int(time.time()), **sample)), file=log, flush=True)
                if finished.is_set():
                    return
                if sample.get("pool_stop"):
                    stop_for_pool(sample["pool_stop"], "cpa_pool_monitor")
                    return
                if sample["weekly_used"] is not None and sample["weekly_used"] >= .90:
                    stop_for_pool("quota", "cpa_weekly_pool_monitor")
                    return
                deadline = min(usage_pool.next_read, usage_pool.last_reading + 900)
                finished.wait(max(0, deadline - time.monotonic()))
    except Exception:
        stop.set()
        raise


def compaction_result(out):
    return "observed" if json.loads((out / "round.json").read_text())["forced_compaction"] else "workflow incomplete"


def batch(args):
    lock = json.loads(args.lock.read_text())
    if lock.get("complete") is False:
        raise ValueError("incomplete sample: resolve same-project gaps before a live batch")
    rows = lock["selected"]
    retry = getattr(args, "retry", None)
    jobs = plan(rows, args.ids, args.old, args.new, getattr(args, "supplement", None), retry)
    if args.token_cap <= 0 or not args.binary.is_file():
        raise ValueError("provide a positive per-round token cap and Codex executable")
    if not os.environ.get("CPA_MANAGEMENT_KEY"):
        raise ValueError("live batches require the host CPA usage reader")
    if args.new and (not args.claude or not args.claude.is_file()
                     or not os.environ.get("CLAUDE_CODE_OAUTH_TOKEN")):
        raise ValueError("a full batch requires the Claude executable and host-loaded subscription token")
    args.out.mkdir(mode=0o700)
    gate = args.out.resolve() / "suite.lock"
    gate.touch(mode=0o644)
    gate.chmod(0o444)
    stop = threading.Event()
    pool_stop_lock = threading.Lock()
    stop_cause = None
    failure_lock = threading.Lock()
    failures = []

    def stop_for_pool(reason, source):
        nonlocal stop_cause
        with pool_stop_lock:
            if not stop.is_set():
                stop_cause = dict(reason=reason, source=source)
                stop.set()

    def environment_failure(source):
        with failure_lock:
            failures.append(source)
            if len(failures) > 2:
                stop.set()
            save(args.out / "environment.json", failures)

    for i, arm, ref in jobs:
        (args.out / f"{i}-{arm}.marker").touch()
    start = time.monotonic()

    def run(job):
        i, arm, ref = job
        other = (retry.with_suffix(".marker").resolve() if retry else
                 next(args.out / f"{j}-{a}.marker" for j, a, _ in jobs if (j, a) != (i, arm)))
        out = args.out / f"{i}-{arm}"
        budget = Budget(args.token_cap, stop, lambda: environment_failure(out.name))
        try:
            launch(argparse.Namespace(lock=args.lock, id=i, version=arm, ref=ref, out=out,
                                      issue=args.tracker / f"{i}.json", other=other,
                                      gate=gate, binary=args.binary.resolve(), claude=args.claude.resolve() if args.new else None, controller=HERE / "controller.sh",
                                      budget=budget))
            result = dict(status="delivered", seconds=time.monotonic() - start)
            if getattr(args, "supplement", None) == "spec":
                result["compaction_requirement"] = compaction_result(out)
            return result
        except (SystemExit, Exception) as error:
            path = out / "attempt.json"
            status = json.loads(path.read_text())["status"] if path.exists() else None
            if budget.reason == "tokens" or status in ("timeout", 87):
                row = next(r for r in rows if r["id"] == i)
                if "fail_to_pass" in row:
                    write_score(out, row, None)
                save(out / "verdict.json", "incorrect")
                return dict(status="undelivered", seconds=10800)
            if not stop.is_set() and budget.reason != "transport":
                environment_failure(out.name)
            return dict(status=budget.reason or type(error).__name__, seconds=time.monotonic() - start)

    finished = threading.Event()
    usage_pool.begin_batch()
    with ThreadPoolExecutor(max_workers=len(jobs) + 2) as pool:
        deadline = pool.submit(enforce_deadline, stop, finished, stop_for_pool)
        monitor = pool.submit(monitor_pool, args.out, stop, finished, stop_for_pool)
        try:
            results = list(pool.map(run, jobs))
        finally:
            finished.set()
        monitor.result()
        deadline.result()
    summary = dict(jobs=jobs, attempts=results, stopped=stop.is_set())
    if getattr(args, "supplement", None):
        summary["sample"] = sample_identity(rows, args.supplement)
    if stop_cause is not None:
        summary["stop_cause"] = stop_cause
    save(args.out / "batch.json", summary)
    if stop.is_set():
        if stop_cause is not None:
            raise SystemExit(f'batch stopped ({stop_cause["reason"]}), see {args.out / "batch.json"}')
        raise SystemExit("stop condition, see transport.json")
    for (i, arm, _), result in zip(jobs, results):
        out = args.out / f"{i}-{arm}"
        if args.timing_only or result["status"] != "delivered":
            continue
        with gate.open("rb") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            row = next(r for r in rows if r["id"] == i)
            def failed_control():
                environment_failure(out.name + "/grading")
                if stop.is_set():
                    save(args.out / "batch.json", dict(jobs=jobs, attempts=results, stopped=True))
                    raise SystemExit("third environment failure in batch")

            verdict = grade(row, (out / "record/delivery.patch").read_bytes(), out / "grading", failed_control)
            save(out / "verdict.json", verdict)
            print(i, arm, verdict, flush=True)
    if failures or any(r["status"] not in ("delivered", "undelivered") for r in results):
        raise SystemExit("incomplete batch, inspect attempts")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    for key in ("lock", "tracker", "out", "binary"):
        parser.add_argument("--" + key, type=Path, required=True)
    parser.add_argument("--retry", type=Path, help="previous failed arm directory")
    parser.add_argument("--supplement", choices=["questions", "spec"])
    parser.add_argument("--claude", type=Path)
    parser.add_argument("--timing-only", action="store_true")
    parser.add_argument("--old", required=True)
    parser.add_argument("--new", help="integrated commit, omit for smoke")
    parser.add_argument("--token-cap", type=int, required=True)
    parser.add_argument("ids", type=int, nargs="+")
    batch(parser.parse_args())
