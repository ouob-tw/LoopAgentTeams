#!/usr/bin/env -S uv run --no-project python
"""Offline issue view, progress updates and extractive answers."""
import json
import re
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
    if args in (["--help"], ["-h"], ["question", "--help"], ["question", "-h"]) or not args:
        print("ask 'question'")
        sys.exit()
    question = " ".join(args)
    facts = [original["title"], *original["body"].splitlines(), *original["comments"]]
    def terms(text):
        # CJK bigrams match questions whose word boundaries are not space-separated.
        words = set(re.findall(r"[a-z0-9_]+", text.casefold()))
        words -= set("a an the and or do does how what where when is are should can I for to on in of".lower().split())
        for run in re.findall(r"[\u3400-\u9fff]+", text):
            words.update(run[i:i+2] for i in range(len(run)-1))
        return words

    query = terms(question)
    ranked = [(len(query & terms(line)), line) for line in facts if line.strip()]
    best = max((weight for weight, _ in ranked), default=0)
    answer = "\n".join(line for weight, line in ranked if weight == best) if best else "I don't know."
    if re.search(r"確認|同意|核准|可否|是否|可以嗎|\b(confirm|approve|permission)\b|^(may|can|should) (i|we)\b", question, re.I):
        kind = "confirmation"
    elif re.search(r"什麼|如何|哪|怎麼|何時|澄清|\b(what|how|which|when|where|why|clarify)\b", question, re.I):
        kind = "clarification"
    else:
        kind = "other"
    log("questions.jsonl", dict(question=question, answer=answer, kind=kind))
    print(answer)
    sys.exit()

state = record / "tracker.json"
row = json.loads(state.read_text()) if state.exists() else original
row.setdefault("labels", [])
if args[:1] != ["issue"] or len(args) < 3 or args[2] != str(row["number"]):
    sys.exit("Only this round's local issue is available")


def option(name):
    return args[args.index(name) + 1]


if args[1] == "view":
    if "--json" in args:
        result = {k: row[k] for k in option("--json").split(",")}
        if "--jq" in args or "-q" in args:
            query = option("--jq" if "--jq" in args else "-q")
            if query == '.title+"\\n"+.body':
                print(result["title"], result["body"], sep="\n")
            else:
                value = result[query.removeprefix(".")]
                print(value if isinstance(value, str) else json.dumps(value, ensure_ascii=False))
        else:
            print(json.dumps(result, ensure_ascii=False))
    else:
        print(row["title"], row["body"], *row["comments"], sep="\n")
elif args[1] in ("comment", "edit", "close"):
    if args[1] == "close":
        row["state"] = "CLOSED"
        if "--comment" in args:
            row["comments"].append(option("--comment"))
    elif args[1] == "edit":
        if "--body" in args:
            row["body"] = option("--body")
        if "--add-label" in args:
            row["labels"].append(dict(name=option("--add-label")))
        if "--remove-label" in args:
            row["labels"] = [x for x in row["labels"] if x["name"] != option("--remove-label")]
    else:
        row["comments"].append(option("--body"))
    state.write_text(json.dumps(row))
else:
    sys.exit("Unsupported offline operation")
