"""Re-curate frozen issue sources, screen deciding tests and seal reviewed rows."""
import argparse
from collections import Counter
from hashlib import sha256
import io
import json
from pathlib import Path
import re
import tarfile

from bench import EXCLUDE, archive, git, save

HEADINGS = re.compile(
    r"^(問題|驗收|需求|已決定的做法|做法|要做的事|要做什麼|不做|建議|範圍|修正|背景|"
    r"problem|what happened|what to build|acceptance|expected|decided behavio[u]?r|decided approach|not doing)", re.I)
LEAK = re.compile(r"https?://|/home/|\b[0-9a-f]{7,40}\b|部署|推送|正式環境|\.lat/|\.test\.ts|test_\w+\.py|\bQA\b|\.env\b|/tmp/|@\w+\.", re.I)
IDENT = re.compile(rb"[A-Za-z_$][A-Za-z0-9_$]*")


def curate(source):
    text = source["body"].replace("\r", "")
    sections = re.split(r"(?m)^## ", text)
    kept = [part.strip() for part in sections if HEADINGS.match(part)]
    if not kept:
        kept = [sections[0]]
    lines = "\n\n".join(kept).splitlines()
    body = "\n".join(line for line in lines if not LEAK.search(line)).strip()
    title = re.sub(r"（[^（）]*\bQA\b[^（）]*）$", "", source["title"])
    if LEAK.search(title) or not body:
        raise ValueError(f"manual leak review required for #{source['number']}")
    return dict(number=source["number"], title=title,
                body=re.sub(r"\[[xX]\]", "[ ]", body), comments=[], state="OPEN")


def screen(row, issue):
    # Conservative superset: scan all changed test lines, including fixture setup,
    # since a deciding item can fail before its body executes.
    visible = set(IDENT.findall(json.dumps(issue, ensure_ascii=False).encode()))
    with tarfile.open(fileobj=io.BytesIO(archive(row))) as tar:
        for member in tar:
            if member.isfile():
                visible.update(IDENT.findall(tar.extractfile(member).read()))
    changes = []
    identifiers = set()
    for ref in row["fixes"]:
        patch = git(row, "show", "--format=%s", "--unified=0", ref, "--", ".", *EXCLUDE)
        testing = False
        added = []
        files = []
        for line in patch.splitlines():
            if line.startswith(b"diff --git "):
                path = line.split(b" b/")[-1].decode(errors="replace")
                testing = "tests" in Path(path).parts or path.startswith("integration/")
                files.append(path)
            elif testing and line.startswith(b"+") and not line.startswith(b"+++"):
                identifiers.update(IDENT.findall(line[1:]))
                added.append(line[1:].decode(errors="replace"))
        changes.append(dict(ref=ref, subject=patch.splitlines()[0].decode(errors="replace"),
                            files=files, additions=added))
    absent = sorted(word.decode() for word in identifiers - visible)
    return dict(absent=absent, followups=row["fixes"][1:], changes=changes)


def audit(root, dest):
    dest.mkdir()
    (dest / "tracker").mkdir()
    (dest / "audit").mkdir()
    lock = json.loads((root / "corpus/lock.json").read_text())
    for row in lock["selected"] + sum(lock["substitutes"].values(), []):
        ident = row["id"]
        source = root / "source" / str(ident)
        if not source.exists():
            source = root / f"{row['project'].lower()}-{row['issue']}.json"
        issue = curate(json.loads(source.read_text()))
        if issue["number"] != row["issue"]:
            raise ValueError("source mismatch")
        tracker = dest / "tracker" / f"{ident}.json"
        save(tracker, issue)
        row["issue_sha256"] = sha256(tracker.read_bytes()).hexdigest()
        before, after = json.loads((root / f"corpus/{ident:03}/observations.json").read_text())
        if (not row["valid"] or not before["failed"] or before["skipped"] or after["status"]
                or after["failed"] or after["skipped"] or sorted(after["passed"]) != row["items"]
                or sorted(before["failed"] + before["passed"]) != row["items"]):
            raise ValueError(f"invalid baseline {ident}")
        row["fail_to_pass"] = sorted(before["failed"])
        report = screen(row, issue)
        save(dest / "audit" / f"{ident}.json", dict(issue=issue, deciding=row["fail_to_pass"], **report))
        print(ident, len(report["absent"]), len(report["followups"]), flush=True)
    save(dest / "screened.json", lock)


def seal(dest, reviews, out, extra=None):
    if out.exists():
        raise FileExistsError(out)
    lock = json.loads((dest / "screened.json").read_text())
    if extra:
        original = lock["selected"] + sum(lock["substitutes"].values(), [])
        seen = {(row["project"], row["issue"]) for row in original}
        for ident in json.loads((dest / "additional.json").read_text()):
            folder = extra / "validation" / str(ident)
            row = json.loads((folder / "qualified.json").read_text())
            key = row["project"], row["issue"]
            if key in seen or row["id"] != ident or row["image"] != original[0]["image"]:
                raise ValueError("duplicate or mismatched additional case")
            before, after = json.loads((folder / "observations.json").read_text())
            if not (row["valid"] and before["failed"] and not before["skipped"]
                    and sorted(before["failed"]) == row["fail_to_pass"]
                    and sorted(before["failed"] + before["passed"]) == row["items"]
                    and after["status"] == 0 and not after["skipped"] and not after["failed"]
                    and sorted(after["passed"]) == row["items"]):
                raise ValueError("invalid additional baseline")
            seen.add(key)
            lock["substitutes"][row["project"]].append(row)
    rows = lock["selected"] + sum(lock["substitutes"].values(), [])
    if set(reviews) != {str(r["id"]) for r in rows}:
        raise ValueError("require a decision for every selected and reserve row")
    excluded = lock["excluded"]
    for row in rows:
        ident = str(row["id"])
        if sha256((dest / "tracker" / f"{ident}.json").read_bytes()).hexdigest() != row["issue_sha256"]:
            raise ValueError("tracker changed since review")
        verdict, reason = reviews[ident]
        if verdict not in ("keep", "reject") or not reason:
            raise ValueError(f"incomplete decision {ident}")
        if verdict == "reject":
            excluded[ident] = reason
    for group, queue in lock["substitutes"].items():
        lock["substitutes"][group] = [r for r in queue if str(r["id"]) not in excluded]
    selected = []
    gaps = Counter()
    replacements = {}
    for row in lock["selected"]:
        if str(row["id"]) in excluded:
            group = row["project"]
            if not lock["substitutes"][group]:
                gaps[group] += 1
                continue
            replacement = lock["substitutes"][group].pop(0)
            replacements[row["id"]] = replacement["id"]
            row = replacement
        selected.append(row)
    lock.update(selected=selected, gaps=dict(gaps), replacements=replacements, complete=not gaps)
    save(out, lock)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("root", type=Path)
    parser.add_argument("dest", type=Path)
    parser.add_argument("--seal", type=Path)
    parser.add_argument("--extra", type=Path)
    args = parser.parse_args()
    if args.seal:
        seal(args.dest, json.loads((args.dest / "reviews.json").read_text()), args.seal, args.extra)
    else:
        audit(args.root, args.dest)
