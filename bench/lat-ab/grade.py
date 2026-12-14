"""Grade only after the round has stopped. All attempts use the locked image."""
import argparse
import json
from pathlib import Path
import tempfile

from bench import inputs, run, save


def grade(row, patch, out, on_environment_failure=None):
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
            if (result["status"] == 0 and not result["skipped"] and not result["failed"]
                    and sorted(result["passed"]) == row["items"]):
                return "correct" if kind == "delivery" else "incorrect"
        if on_environment_failure:
            on_environment_failure()
    return "invalid"


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("lock", type=Path)
    parser.add_argument("id", type=int)
    parser.add_argument("round", type=Path)
    args = parser.parse_args()
    lock = json.loads(args.lock.read_text())
    row = next(r for r in lock["selected"] if r["id"] == args.id)
    attempt = json.loads((args.round / "attempt.json").read_text())
    if attempt["id"] != args.id or attempt["status"] != 0:
        parser.error("requires a completed matching round")
    patch = (args.round / "record/delivery.patch").read_bytes()
    verdict = grade(row, patch, args.round / "grading")
    save(args.round / "verdict.json", verdict)
    print(verdict)
