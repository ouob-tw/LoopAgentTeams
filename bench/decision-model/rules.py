"""What the current code rules already decide about a preauth ask reason.

Each reason falls in one family. A family's `rule` is what code can say today without any model:
- user: a layer or a fixed rule says the user decides (allow=false, branch outside the list,
  always-ask, nothing set). The decision model never sees these.
- agent: the tool already names the fix (wrong arguments, run the suite, give the right commit,
  get the reviewer's tiny-lane confirmation). Routing back to the agent needs no model.
- gray: the tool cannot tell whether the agent can fix it or the user must look. Only these
  reach the decision model.
"""
import re

FAMILIES = (
    # (name, rule, pattern) — first match wins; patterns follow lat-preauth.py wording.
    ('always-ask', 'user', r'^always ask: |is not in a Git repository'),
    ('allow-false', 'user', r'\.allow=false from '),
    ('unset', 'user', r'^no layer sets '),
    ('branch-not-allowed', 'user', r'^branch `[^`]+` is not in actions\.[a-z-]+\.branches'),
    ('outside-hours', 'user', r'^now \d\d:\d\d is outside '),
    ('bad-arguments', 'agent', r'^unknown action |^--branch is required|^cannot resolve the version'
                               r'|^--commit|needs the version to merge'),
    ('not-head', 'agent', r'^commit `[^`]+` is not HEAD'),
    ('no-full-suite', 'agent', r'^no passing full-suite record|no rollback method is set'
                               r'|post-merge affected tests do not cover'),
    ('tiny-confirm', 'agent', r'has no reviewer confirmation of the four limits|the tiny check cannot run'),
    ('tiny-too-big', 'agent', r'exceed the tiny-lane limit|added code lines .* exceed'),
    ('integration-unknown', 'agent', r'^integration branch unknown|integration branch `[^`]+` does '
                                     r'not exist|is not the main checkout|HEAD is not the tip'),
    ('deploy-target-unset', 'user', r'does not set actions\.deploy-test\.target'),
    ('unpushed-ticket', 'gray', r'^unpushed commits with no ticket|^unpushed commits outside this '
                                r"round's tickets"),
    ('rerun-only', 'gray', r'PASSED ONLY ON RERUN'),
    ('held', 'user', r'\bhold\b|held commit'),
    ('pre-merge-run', 'gray', r'^the pre-merge affected run'),
)


def families(reasons):
    """Every family named in an ask's reasons. Reason text is joined with '; ' and a reason may
    itself contain '; ', so families are found in the joined text, each `^` meaning the start
    of a reason."""
    text = '; '.join(reasons)
    found = [(name, rule) for name, rule, pattern in FAMILIES
             if re.search(re.sub(r'(?<!\[)\^', '(?:^|; )', pattern), text)]
    return found or [('other', 'gray')]


def episode_rule(reasons):
    """The rule verdict for a whole ask: user if any reason is the user's, agent if every reason
    has a known agent fix, gray otherwise."""
    rules = {rule for _, rule in families(reasons)}
    if 'user' in rules:
        return 'user'
    if rules == {'agent'}:
        return 'agent'
    return 'gray'
