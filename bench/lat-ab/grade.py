"""Grade only after the round has stopped. All attempts use the locked image."""
import argparse
import json
from pathlib import Path
import tempfile

from bench import inputs, run, save


def score(row, delivery, blind=None):
    deciding = set(row["fail_to_pass"])
    locked = set(row["items"])
    if not deciding or not deciding <= locked or len(locked) != len(row["items"]):
        raise ValueError("invalid deciding items")
    # No delivery means the original tree is unchanged. For delivered builds,
    # skipped or missing items cannot count as preserved passes.
    passed = locked - deciding if delivery is None else (
        set(delivery["passed"]) - set(delivery["failed"]) - set(delivery["skipped"]))
    fixed = len(deciding & passed)
    broken = sorted(locked - deciding - passed)
    return dict(case=row.get("id"), issue_sha256=row.get("issue_sha256"),
                fixed=fixed, deciding=len(deciding), fixed_fraction=fixed / len(deciding),
                regressions=len(broken), broken=broken, blind=blind,
                all_pass=bool(delivery and delivery["status"] == 0 and not delivery["failed"]
                              and not delivery["skipped"] and sorted(delivery["passed"]) == row["items"]))


def write_score(folder, row, delivery, blind=None):
    arm = folder / "record/arm.json"
    identity = json.loads(arm.read_text()) if arm.is_file() else {}
    save(folder / "score.json", dict(score(row, delivery, blind), arm=identity.get("version"),
                                     test_diff_sha256=row["test_diff_sha256"]))


def grade(row, patch, out, on_environment_failure=None, blind=None):
    out.mkdir()
    with tempfile.TemporaryDirectory(dir=out) as tmp:
        base, fixed, digest = inputs(row, Path(tmp))
    if digest != row["test_diff_sha256"] or not row["items"]:
        raise ValueError("missing or changed grading material")
    for attempt in range(3):
        for kind, payload, change in (("delivery", base, patch), ("control", fixed, b"")):
            path = out / f"{attempt}-{kind}"
            result = run(row, payload, path, change)
            save(path / "result.json", result)
            if kind == "delivery":
                delivery = result
            if (result["status"] == 0 and not result["skipped"] and not result["failed"]
                    and sorted(result["passed"]) == row["items"]):
                if "fail_to_pass" in row:
                    write_score(out.parent, row, delivery, blind)
                return "correct" if kind == "delivery" else "incorrect"
        if on_environment_failure:
            on_environment_failure()
    return "invalid"


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("lock", type=Path)
    parser.add_argument("id", type=int)
    parser.add_argument("round", type=Path)
    parser.add_argument("--blind", choices=["PASS", "FAIL", "UNPROVEN"])
    args = parser.parse_args()
    lock = json.loads(args.lock.read_text())
    row = next(r for r in lock["selected"] if r["id"] == args.id)
    attempt = json.loads((args.round / "attempt.json").read_text())
    if attempt["id"] != args.id:
        parser.error("requires a completed matching round")
    previous = args.round / "score.json"
    if args.blind and previous.exists():
        data = json.loads(previous.read_text())
        if (data["case"] != args.id or data["issue_sha256"] != row.get("issue_sha256")
                or data["test_diff_sha256"] != row["test_diff_sha256"]):
            parser.error("score does not match this lock")
        if data["blind"] is not None:
            parser.error("blind verdict already recorded")
        save(previous, dict(data, blind=args.blind))
        raise SystemExit(0)
    if attempt["status"] != 0:
        parser.error("requires a completed round to run the grader")
    patch = (args.round / "record/delivery.patch").read_bytes()
    verdict = grade(row, patch, args.round / "grading", blind=args.blind)
    save(args.round / "verdict.json", verdict)
    print(verdict)
