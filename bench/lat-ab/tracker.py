#!/usr/bin/env -S uv run --no-project python
"""Offline issue view, progress updates and extractive answers."""
import json
from pathlib import Path
import sys

source = Path.home() / "issue.json"
original = json.loads(source.read_text())
record = Path.home() / "record"
args = sys.argv[1:]


def log(name, data):
    with (record / name).open("a") as stream:
        print(json.dumps(data, ensure_ascii=False), file=stream)


if Path(sys.argv[0]).name == "ask":
    question = " ".join(args)
    facts = [original["title"], *original["body"].splitlines(), *original["comments"]]
    answer = next((s for s in facts if question and question.casefold() in s.casefold()), "I don't know.")
    log("questions.jsonl", dict(question=question, answer=answer))
    print(answer)
    sys.exit()

state = record / "tracker.json"
row = json.loads(state.read_text()) if state.exists() else original
if args[:1] != ["issue"] or len(args) < 3 or args[2] != str(row["number"]):
    sys.exit("Only this round's local issue is available")


def option(name):
    return args[args.index(name) + 1]


if args[1] == "view":
    if "--json" in args:
        result = {k: row[k] for k in option("--json").split(",")}
        if "--jq" in args:
            print(result[option("--jq").removeprefix(".")])
        else:
            print(json.dumps(result, ensure_ascii=False))
    else:
        print(row["title"], row["body"], *row["comments"], sep="\n")
elif args[1] in ("comment", "edit", "close"):
    if args[1] == "close":
        row["state"] = "CLOSED"
    elif args[1] == "edit":
        row["body"] = option("--body")
    else:
        row["comments"].append(option("--body"))
    state.write_text(json.dumps(row))
else:
    sys.exit("Unsupported offline operation")
