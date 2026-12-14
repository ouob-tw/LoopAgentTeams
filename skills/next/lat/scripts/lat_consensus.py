#!/usr/bin/env python3
"""Validate a Spec consensus block and optionally record its receipt (stdlib only)."""
import argparse
import hashlib
from pathlib import Path
import re
import sys


RESERVED = ('已拿掉', '不做', '你要留意')


def check_consensus(text, last_confirmed=None):
    lines = text.splitlines()
    first = next((i for i, line in enumerate(lines) if line.strip()), 0)
    header = re.fullmatch(r'\*\*共識 v([1-9][0-9]*)\*\*', lines[first].rstrip() if lines else '')
    if not header:
        return None, [f'第 {first + 1} 行：第一個非空行須為 **共識 v<N>**（正整數版本）']
    version = int(header[1])
    end = next((i for i in range(first + 1, len(lines)) if lines[i].startswith('#')), len(lines))
    problems = []
    topics = 0
    reserved_rank = -1
    for i in range(first + 1, end):
        line = lines[i].rstrip()
        if not line:
            continue
        top = re.fullmatch(r'- \*\*(.+?)\*\*：(.+)', line)
        child = re.fullmatch(r'  - (.+)', line)
        reason = None
        if top and top[1].strip() and top[2].strip():
            topics += 1
            topic = top[1].strip()
            if topic in RESERVED:
                rank = RESERVED.index(topic)
                if rank <= reserved_rank:
                    reason = '保留主題順序須為 已拿掉 → 不做 → 你要留意，且各只出現一次'
                reserved_rank = rank
                if topic == '已拿掉' and version == 1:
                    reason = 'v1 不得有「已拿掉」'
            elif reserved_rank >= 0:
                reason = '保留主題必須排在其他主題之後'
        elif child and child[1].strip() and topics:
            pass
        else:
            reason = '只接受第一層 - **主題**：結論與第二層（兩個空格）  - 補充；不得有第三層或其他段落'
        if reason:
            problems.append(f'第 {i + 1} 行：{reason}')
        # A version-shaped annotation must be the one canonical marker at the line end.
        annotation = re.sub(r'「[^」]*」|`[^`]*`', lambda match: ' ' * len(match[0]), line)
        starts = list(re.finditer(r'[（(]v', annotation))
        if starts:
            marker = re.search(r'（v([1-9][0-9]*) 改）$', line)
            if not marker or len(starts) != 1:
                problems.append(f'第 {i + 1} 行：變動記號須在行尾，格式為 （v<M> 改）')
            else:
                changed = int(marker[1])
                if not 2 <= changed <= version:
                    problems.append(f'第 {i + 1} 行：記號版本須滿足 2 ≤ M ≤ 目前版本；v1 不得有記號')
                if last_confirmed is not None and changed <= last_confirmed:
                    problems.append(f'第 {i + 1} 行：記號版本須大於上次確認版本 v{last_confirmed}')
    if not topics:
        problems.append(f'第 {first + 1} 行：共識至少須有一條第一層條目')
    block = '\n'.join(line.rstrip() for line in lines[first:end]).strip('\n')
    receipt = f'- consensus: v{version} {hashlib.sha256(block.encode("utf-8")).hexdigest()}'
    return receipt, problems


def positive_version(value):
    if not re.fullmatch(r'[1-9][0-9]*', value):
        raise argparse.ArgumentTypeError('版本須為正整數')
    return int(value)


def validate(text, last=None):
    receipt, problems = check_consensus(text, last)
    if problems:
        raise ValueError('\n'.join(problems))
    return receipt


def command(args):
    from lat_ask import fields, locked, replace
    text = sys.stdin.read() if args.spec == '-' else Path(args.spec).read_text()
    receipt = validate(text, args.last_confirmed_version)
    if args.decision_id is not None:
        if not args.decisions or not re.fullmatch(r'[A-Za-z0-9][\w.-]*', args.decision_id):
            raise ValueError('Give --decisions and a valid --decision-id')
        path = args.decisions / f'{args.decision_id}.md'
        if not path.is_file():
            raise ValueError(f'共識檢查錯誤：missing {path}')
        with locked(path):
            original = path.read_text()
            data = fields(original)
            if data.get('status') != 'pending' or not is_spec(data):
                raise ValueError('Choose a pending Spec confirmation')
            header, sep, rest = original.partition('\n## ')
            header = re.sub(r'^- consensus:.*\n?', '', header, flags=re.I | re.M)
            updated = header.rstrip() + '\n' + receipt + '\n' + sep + rest
            if updated != original:
                replace(path, updated)
    print(receipt)


def is_spec(data):
    return (data.get('category') == 'spec-confirmation' or
            data.get('advisor', '').split()[:2] == ['exempt', 'spec-confirmation'])


def register(groups):
    parser = groups.add_parser('consensus', help=__doc__)
    parser.add_argument('--spec', default='-', help='Spec file, defaults to stdin')
    parser.add_argument('--decision-id', help='Record on a pending confirmation in --decisions')
    parser.add_argument('--decisions', type=Path)
    parser.add_argument('--last-confirmed-version', type=positive_version)
    parser.set_defaults(func=command)
