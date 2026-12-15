"""D64 exact paired statistics for an explicitly interim sample."""
from collections import Counter
from math import comb
from fractions import Fraction


def signed_rank(differences):
    """One-sided exact sign enumeration for old minus new. Ranks are doubled."""
    values = sorted((abs(d), d > 0) for d in differences if d)
    sums = Counter({0: 1})
    observed = start = 0
    for size in Counter(v for v, _ in values).values():
        rank = 2 * start + size + 1
        for _, positive in values[start:start + size]:
            if positive:
                observed += rank
            sums.update({k + rank: n for k, n in sums.items()})
        start += size
    return sum(n for k, n in sums.items() if k >= observed) / 2 ** len(values)


def comparison(pairs):
    old, new = (sum(row[i] for row in pairs) for i in (0, 1))
    delta = (old - new) / old if old else None
    p = signed_rank([a - b for a, b in pairs])
    return dict(old=old, new=new, reduction=delta, p=p,
                improved=delta is not None and delta >= .2 and p < .05)


def discordance(old_only, new_only):
    n = old_only + new_only
    return min(1, 2 * sum(comb(n, k) for k in range(min(old_only, new_only) + 1)) / 2 ** n)

def correctness(pairs):
    """One vote per pair, regardless of how many deciding items the issue has."""
    if not pairs:
        raise ValueError("no valid pairs")
    old, new = zip(*pairs)
    fractions = [[Fraction(r["fixed"], r["deciding"]) for r in arm] for arm in (old, new)]
    a, b = [sum(values) / len(values) for values in fractions]
    gains = [y - x for x, y in zip(*fractions)]
    regressions = [x["regressions"] - y["regressions"] for x, y in pairs]
    return dict(old_mean=float(a), new_mean=float(b), noninferior_mean=b >= a,
                fixed_p_new_higher=signed_rank(gains),
                old_regressions=sum(r["regressions"] for r in old),
                new_regressions=sum(r["regressions"] for r in new),
                no_regressions=not any(r["regressions"] for r in new),
                regressions_p_new_lower=signed_rank(regressions),
                old_all_pass=sum(r["all_pass"] for r in old),
                new_all_pass=sum(r["all_pass"] for r in new),
                all_pass_mcnemar=discordance(
                    sum(x["all_pass"] and not y["all_pass"] for x, y in pairs),
                    sum(y["all_pass"] and not x["all_pass"] for x, y in pairs)))


if __name__ == "__main__":
    import argparse
    import json
    from pathlib import Path

    parser = argparse.ArgumentParser(description="D70 paired scores, one OLD and NEW score.json per pair")
    parser.add_argument("--pair", nargs=2, action="append", required=True, type=Path, metavar=("OLD", "NEW"))
    args = parser.parse_args()
    pairs = []
    seen = set()
    for old, new in args.pair:
        pair = [json.loads(p.read_text()) for p in (old, new)]
        if [s.get("arm") for s in pair] != ["local", "next"]:
            parser.error("each pair must be OLD then NEW")
        keys = [(s["case"], s["issue_sha256"], s["test_diff_sha256"], s["deciding"]) for s in pair]
        if keys[0] != keys[1] or keys[0][0] in seen:
            parser.error("mismatched or repeated case")
        seen.add(keys[0][0])
        pairs.append(pair)
    print(json.dumps(correctness(pairs), indent=2))
