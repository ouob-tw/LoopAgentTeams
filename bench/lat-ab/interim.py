"""D64 exact paired statistics for an explicitly interim sample."""
from collections import Counter
from math import comb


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
