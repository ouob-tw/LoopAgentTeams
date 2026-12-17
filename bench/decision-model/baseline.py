"""What today's code rules already settle, from the harvested episodes. Prints counts only.

    uv run --no-project python baseline.py EPISODES.jsonl SNAPSHOT.jsonl
"""
import argparse
from collections import Counter
import json
from pathlib import Path

from rules import episode_rule, families


def table(title, counter, keys=None):
    print(f'\n### {title}\n')
    print('| key | count |\n|---|---|')
    for key, count in sorted(counter.items(), key=lambda kv: (-kv[1], str(kv[0]))):
        print(f'| {" / ".join(map(str, key)) if isinstance(key, tuple) else key} | {count} |')


def report(episodes, snapshot):
    rules = [episode_rule(ep['reasons']) for ep in episodes]
    table('Ask episodes by rule verdict and observed outcome',
          Counter(zip(rules, (ep['outcome'] for ep in episodes))))
    table('Reason families (an episode can name several)',
          Counter(n for ep in episodes for n, _ in families(ep['reasons'])))

    routed = [(ep, r) for ep, r in zip(episodes, rules) if ep['outcome'] == 'user']
    routine = Counter()
    for ep, rule in routed:
        ev = ep.get('user_evidence') or {}
        if not ev.get('linked'):
            kind = 'not tied to the ask'
        elif ev.get('choice') and ev.get('recommended'):
            kind = 'approved unchanged' if ev['choice'] == ev['recommended'] else 'changed'
        else:
            kind = 'answer unknown'
        routine[rule, kind] += 1
    table('Asks that reached the user, by rule verdict and what the user did', routine)
    total = len(routed)
    auto_rule = sum(v for (rule, kind), v in routine.items()
                    if rule == 'agent' and kind == 'approved unchanged')
    gray = sum(v for (rule, kind), v in routine.items()
               if rule == 'gray' and kind == 'approved unchanged')
    print(f'\nUser-routed asks: {total}. Rule already names an agent fix and the user approved '
          f'unchanged: {auto_rule} ({auto_rule / total:.0%}). Gray zone approved unchanged: '
          f'{gray} ({gray / total:.0%}). Upper bound of user asks a gray-zone model could take: '
          f'{gray / total:.0%}; with rule routing added: {(auto_rule + gray) / total:.0%}.')

    scored = [r for r in snapshot if r['rule'] != 'gray']
    right = sum((r['rule'] == 'agent') == (r['label'] == 'auto') for r in scored)
    print(f'\nRule baseline on labelled non-gray rows: {right}/{len(scored)} agree. '
          f'Gray labelled rows (the model\'s target): '
          f'{dict(Counter((r["split"], r["label"]) for r in snapshot if r["rule"] == "gray"))}.')
    print('Always-auto baseline on gray rows: '
          f'{sum(r["label"] == "auto" for r in snapshot if r["rule"] == "gray")}/'
          f'{sum(r["rule"] == "gray" for r in snapshot)}.')


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('episodes', type=Path)
    parser.add_argument('snapshot', type=Path)
    args = parser.parse_args()
    load = lambda p: [json.loads(line) for line in p.read_text().splitlines()]
    report(load(args.episodes), [r for r in load(args.snapshot) if r.get('task', 'preauth') == 'preauth'])


if __name__ == '__main__':
    main()
