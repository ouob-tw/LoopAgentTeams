# Preauth: which tickets a commit cites

The push check (`lat-preauth.py`) reads the whole commit message, subject and body, for ticket
references: `#N` or `owner/repo#N`, anywhere in the text. It reads them the same way as the
commit-msg hook (`lat-commit-ref.py`, `cites()`). Each reference must be on a ledger of this
repo.

**Format names are not tickets.** An `owner/repo#N` whose owner and repo parts both have no
lowercase letter (`CRLF/PKCS#8`, `PEM/PKCS#8`, `TCP/IP#1`) is plain text. It is neither a
ticket nor a bare `#N`, so it never lists the commit as "ticket on no LAT ledger". The check
looks at the shape before lowercasing.

The exception does not apply to a repo the check knows: the project's own tracker or any repo a
ledger ticket names. Those count as tickets even when written in capitals. An explicit external
ticket with a lowercase letter (`other-owner/some-repo#5`) is still checked as before, and a
commit that only has a format name still counts as "no ticket".

Not covered: references to real external tickets in a commit body (retro #327), and whether a
repo exists on GitHub.
