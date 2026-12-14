"""Reduce Codex rollout records without counting repeated cumulative usage."""
import json
import re


def observations(rows, controller):
    rule_calls = set()
    size = 0
    model = None
    usage = {}
    for row in rows:
        p = row["payload"]
        if row["type"] == "turn_context":
            model = p["model"]
        if p.get("type") == "token_count" and p.get("info"):
            usage = p["info"]["total_token_usage"] or usage
        if not controller:
            continue
        if p.get("type") == "function_call" and re.search(
                r"SKILL\.md|AGENTS\.md|CLAUDE\.md|references/|skills/[^ ]+\.md", p["arguments"]):
            rule_calls.add(p["call_id"])
        if p.get("type") == "function_call_output" and p["call_id"] in rule_calls:
            size += len(p["output"].split("Output:\n", 1)[-1].encode())
        if p.get("type") == "message" and p.get("role") == "user":
            for part in p["content"]:
                text = part.get("text", "")
                if text.startswith(("# AGENTS.md", "<skill>")):
                    size += len(text.encode())
    return dict(model=model, tokens=usage.get("total_tokens"), usage=usage,
                rule_tokens=(size + 3) // 4)


def export(record, controller, checklist, reopens):
    with (record / "events.jsonl").open("w") as stream:
        def emit(kind, **fields):
            print(json.dumps(dict(type=kind, **fields)), file=stream)
        for path in sorted((record / "sessions").rglob("rollout-*.jsonl")):
            main = path.name.endswith(f"-{controller}.jsonl")
            with path.open() as src:
                data = observations((json.loads(s) for s in src if s.endswith("\n")), main)
            if data["tokens"] is not None:
                emit("usage", model=data["model"], tokens=data["tokens"], usage=data["usage"], file=path.name)
            if main:
                emit("controller_rule", tokens=data["rule_tokens"], method="utf8-bytes/4 estimate")
        emit("review_reopens", count=reopens)
        if checklist is not None:
            emit("compact", trigger="after dispatch", checklist=checklist)
