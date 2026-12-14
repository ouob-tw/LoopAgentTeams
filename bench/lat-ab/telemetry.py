"""Reduce client rollouts without counting repeated cumulative usage."""
import json
import re
import shlex


def rule_read(arguments):
    try:
        cmd = json.loads(arguments).get("cmd", "")
        words = shlex.split(cmd)
    except ValueError:
        return False
    if not words or words[0] not in ("cat", "sed", "head", "tail", "rg", "grep", "nl"):
        return False
    if re.search(r"[;&|\n]", cmd):
        return False
    files = [w for w in words[1:] if "/" in w or "." in w]
    return bool(files) and all(re.search(r"(?:SKILL|AGENTS|CLAUDE)\.md$|(?:references|skills)/.*\.md$", w)
                               for w in files)


def observations(rows, controller):
    rule_calls = set()
    size = measured = 0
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
        if p.get("type") == "function_call" and rule_read(p["arguments"]):
            rule_calls.add(p["call_id"])
        if p.get("type") == "function_call_output" and p["call_id"] in rule_calls:
            output = p["output"]
            n = re.search(r"Original token count: (\d+)", output)
            if n and "tokens truncated" not in output:
                measured += int(n[1])
            else:
                size += len(output.split("Output:\n", 1)[-1].encode())
        if p.get("type") == "message" and p.get("role") in ("user", "developer"):
            for part in p["content"]:
                text = part.get("text", "")
                if text.startswith(("# AGENTS.md", "<skill>", "<skills_instructions>", "<hook_prompt")):
                    size += len(text.encode())
    return dict(model=model, tokens=usage.get("total_tokens"), usage=usage,
                rule_tokens=measured + (size + 3) // 4, reported_rule_tokens=measured)


def rows(path):
    with path.open("rb") as src:
        for line in src:
            if line.endswith(b"\n"):
                yield json.loads(line)


def export(record, controller, checklist, reopens):
    with (record / "events.jsonl").open("w") as stream:
        def emit(kind, **fields):
            print(json.dumps(dict(type=kind, **fields)), file=stream)

        for path in sorted((record / "sessions").rglob("rollout-*.jsonl")):
            main = path.name.endswith(f"-{controller}.jsonl")
            data = observations(rows(path), main)
            if data["tokens"] is not None:
                emit("usage", model=data["model"], tokens=data["tokens"], usage=data["usage"], file=path.name)
            if main:
                emit("controller_rule", tokens=data["rule_tokens"], reported=data["reported_rule_tokens"],
                     method="client count + utf8-bytes/4 for injected or truncated text")
            elif checklist is not None and data["model"] == "gpt-6.3-astra" and data["tokens"]:
                checklist["review"] |= any(r["timestamp"] > (record / "compact-time").read_text() and
                                           r["type"] == "response_item" and r["payload"].get("role") == "assistant"
                                           for r in rows(path)) and "review" in worker_request(path).lower()
        messages = {}
        for path in (record / "projects").rglob("*.jsonl"):
            for row in rows(path):
                msg = row.get("message", {})
                if row.get("type") == "assistant" and msg.get("usage") and msg.get("id"):
                    messages[msg["id"]] = msg
        for msg in messages.values():
            usage = msg["usage"]
            total = sum(usage.get(k, 0) for k in ("input_tokens", "output_tokens", "cache_creation_input_tokens",
                                                "cache_read_input_tokens"))
            emit("usage", model=msg["model"], tokens=total, usage=usage, message=msg["id"])
        emit("review_reopens", count=reopens)
        if checklist is not None:
            emit("compact", trigger="after dispatch", checklist=checklist)


def worker_request(path):
    for row in rows(path):
        p = row["payload"]
        if p.get("type") == "message" and p.get("role") == "user":
            for part in p["content"]:
                text = part.get("text", "")
                if not text.startswith(("# AGENTS.md", "<skill>", "<environment_context>")):
                    return text
    return ""
