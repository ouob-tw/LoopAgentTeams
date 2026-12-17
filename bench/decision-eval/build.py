"""Build a local, version-matched decision benchmark. Never copy answer prose."""
import argparse
from collections import Counter
from datetime import datetime, timezone
import hashlib
import json
import math
import os
from pathlib import Path
import re
import unicodedata
from zoneinfo import ZoneInfo


# Preserve a small technical vocabulary. Unknown Latin names include bare host
# aliases, organization names, login names and tokens with no recognizable prefix.
SAFE = set("API UI UX QA VM CPU RAM GPU SSH HTML CSS JSON HTTP HTTPS Git GitHub Docker LAT Spec CLI HCOM Windows Linux Android iOS Mac PDF UTC URL QR PR SQL TCP DNS".split())
PRIVATE = re.compile(
    r"(?i)(?:[a-z]+://|www\.|[a-z]:[\\/]|~?/|\\\\)[^\s，。；、（）「」]+"
    r"|[\w.+-]*@[\w.-]+|(?:[\da-f]*:){2,}[\da-f:]*"
    r"|[a-z\d_+-]+(?:\.[a-z\d_+-]+)+(?:[:：]\d+)?"
    r"|(?:登入|登錄|帳號|帳戶|用戶名稱|使用者名稱|用戶名|密碼|金鑰|登入名|主機名|令牌|權杖|帳密|login|account|username|user id|password|secret|token)\s*[:=]?\s*[^\s，。；、（）]+"
    r"|[a-z\d_+-]{10,}|\d{4,}"
)


def redact(value):
    value = unicodedata.normalize("NFKC", value)
    value = PRIVATE.sub("□", value)
    value = re.sub(r"[A-Za-z0-9_+-]+", lambda m: m[0] if m[0] in SAFE or
                   re.fullmatch(r"[A-D]|\d{1,4}", m[0]) else "□", value)
    return re.sub(r"[^\u3400-\u9fffA-Za-z0-9 ，。、「」!?()：:;,.%#□]", " ", value).strip()


def section(text, name):
    match = re.search(r"^## (?:" + name + r")[ \t]*\n(.*?)(?=^## |\Z)", text, re.M | re.S)
    return match[1].strip() if match else ""


def parse(text, stem):
    header = text.split("\n## ", 1)[0]
    fields = dict(re.findall(r"^- ([a-z -]+): (.+)$", header, re.M))
    advisor = fields.get("advisor", "")
    if fields.get("kind", "").lower().startswith("help") or advisor.startswith("exempt user-account"):
        return "help"
    if fields.get("status") not in {"approved", "answered"} or stem.lower().startswith("panel-test"):
        return "status or fixture"
    version = fields.get("version", "").partition(" ")[0]
    if not re.fullmatch(r"r\d+", version):
        return "version"
    answers = re.findall(r"^## 答覆（" + version + r"，(?:面板|聊天)，([^）\n]+)）\n(.*?)(?=^## |\Z)", text, re.M | re.S)
    if len(answers) != 1:
        return "no unique current answer"
    timestamp, body = answers[0]
    try:
        dt = datetime.fromisoformat(timestamp)
    except ValueError:
        return "date"
    if not dt.tzinfo:
        dt = dt.replace(tzinfo=ZoneInfo("Asia/Taipei"))
    if re.search(r"^- 答覆：.*；(?:[A-Z]\. |其他：)", body, re.M):
        return "multiple selections"
    answer = re.search(r"^- 答覆：(其他：|[A-Z](?=\. |$))", body, re.M)
    if not answer:
        return "unstructured answer"
    choice = "OTHER" if answer[1] == "其他：" else answer[1]
    title = header.splitlines()[0].removeprefix("# ").removeprefix(stem + " ")
    question = fields.get("question", title)
    raw = fields.get("options") or section(text, "問題與選項|選項")
    intro = ""
    if not fields.get("options") and "\n- A. " in raw:
        intro, _, rest = raw.partition("\n- A. ")
        raw = "- A. " + rest
    parts = re.split(r"\s+/\s+(?=[A-Z]\.? )|／(?=[A-Z]\.? )|[;；]\s*(?=[A-Z]\. )|\n", raw)
    options = {}
    for part in parts:
        m = re.fullmatch(r"(?:- )?([A-Z])\.? +(.+)", part.strip())
        if not m or m[1] != chr(65 + len(options)):
            return "ambiguous options"
        options[m[1]] = m[2]
    if len(options) < 2 or choice not in {*options, "OTHER"}:
        return "not multiple choice"
    background = [fields.get(k, "") for k in ("authority gap", "authorization gap", "blocked work", "blocked")]
    if not any(background):
        background.append(section(text, "授權缺口與受阻工作"))
    background.append(intro)
    marked = [k for k, v in options.items() if "（建議）" in v or "(建議)" in v]
    menu = marked[0] if len(marked) == 1 else None
    proposal = None
    # Earlier advisor letters can refer to a different ordering of revised options.
    if version == "r1" and advisor.startswith("needs-human"):
        opinions = section(text.split("## 答覆（", 1)[0], "參謀意見")
        lines = [line for line in opinions.splitlines() if line.strip()]
        final = [line for line in lines if "第二輪：" in line]
        if final:
            lines = final
        votes = [re.findall(r"建議(?:選|以)? *([A-Z])\b", line) for line in lines]
        if len(votes) >= 2 and all(len(v) == 1 and v == votes[0] for v in votes):
            if votes[0][0] in options:
                proposal = votes[0][0]
    if ((advisor == "exempt must-ask" and fields.get("exempt-basis"))
            or advisor == "exempt account-quota"
            or re.search("明文要求.{0,30}由使用者決定", fields.get("authority gap", ""))):
        basis, needed = "mandatory", True
    elif proposal:
        needed = choice != proposal
        basis = "advisor override" if needed else "advisor agreement"
    else:
        basis, needed = "unknown", None
    prompt = {"question": redact(question), "options": {k: redact(v) for k, v in options.items()},
              "background": redact(" ".join(background))}
    if proposal:
        prompt["proposal"] = proposal
    if not all(re.search(r"[一-鿿A-Za-z0-9]", v) for v in (prompt["question"], *prompt["options"].values())):
        return "empty after redaction"
    if len(set(prompt["options"].values())) != len(options):
        return "indistinguishable options"
    return dict(at=dt.astimezone(timezone.utc).isoformat(), prompt=prompt, choice=choice,
                needed=needed, basis=basis, menu_override=choice != menu if menu else None)


def build(source):
    rows, excluded = [], Counter()
    for path in sorted(source.glob("*.md")):
        row = parse(path.read_text(encoding="utf-8"), path.stem)
        if isinstance(row, str):
            excluded[row] += 1
        else:
            rows.append(row)
    rows.sort(key=lambda r: r["at"])
    # Keep only the latest copy, including duplicates across the split.
    unique = {json.dumps(r["prompt"], sort_keys=True): r for r in rows}
    excluded["duplicate prompt"] = len(rows) - len(unique)
    rows = sorted(unique.values(), key=lambda r: r["at"])
    boundary = len(rows) - math.ceil(len(rows) / 5)
    for i, row in enumerate(rows):
        row["split"] = "dev" if i < boundary else "validation"
    return rows, excluded


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("source", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    rows, excluded = build(args.source)
    os.umask(0o077)
    with args.output.open("x", encoding="utf-8") as out:
        for row in rows:
            print(json.dumps(row, ensure_ascii=False), file=out)
    print("excluded", excluded)
    for split in ("dev", "validation"):
        print(split, Counter(r["basis"] for r in rows if r["split"] == split))
    print("sha256", hashlib.sha256(args.output.read_bytes()).hexdigest())
