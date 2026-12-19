# Issue tracker: GitHub

Issues and specs live in the private GitHub repo `TRACKER_REPO`. Always pass `-R TRACKER_REPO` to `gh issue` and `gh pr` commands. For `gh api`, use explicit `repos/TRACKER_REPO/…` paths.

## Conventions

- **Create an issue**: `gh issue create -R TRACKER_REPO --title "..." --body "..."`. Use a heredoc for multi-line bodies.
- **Read an issue**: `gh issue view -R TRACKER_REPO <number> --json number,title,body,labels,comments`.
- **List issues**: `gh issue list -R TRACKER_REPO --state open --json number,title,body,labels,comments --jq '[.[] | {number, title, body, labels: [.labels[].name], comments: [.comments[].body]}]'` with appropriate `--label` and `--state` filters.
- **Make an issue a sub-issue of a parent**: `gh issue create -R TRACKER_REPO --parent <parent> ...`, or `gh issue edit -R TRACKER_REPO <parent> --add-sub-issue <child>` afterwards (`gh` 2.94+). Older `gh`: `gh api --method POST repos/TRACKER_REPO/issues/<parent>/sub_issues -F sub_issue_id=<child-db-id>` (database id, as in **Blocking** below). Without sub-issues, put `Part of #<parent>` at the top of the child body.
- **Blocking**: GitHub's **native issue dependencies**, the canonical, UI-visible representation. Add an edge with `gh issue create -R TRACKER_REPO --blocked-by <n>,<n> ...` or `gh issue edit -R TRACKER_REPO <child> --add-blocked-by <blocker>` (`gh` 2.94+). Older `gh`: `gh api --method POST repos/TRACKER_REPO/issues/<child>/dependencies/blocked_by -F issue_id=<blocker-db-id>`, where `<blocker-db-id>` is the blocker's numeric **database id** (`gh api repos/TRACKER_REPO/issues/<n> --jq .id`, _not_ the `#number` or `node_id`). Where dependencies aren't available, fall back to a `Blocked by: #<n>, #<n>` line at the top of the child body. A ticket is unblocked when every blocker is closed.
- **Count open blockers**: `gh api repos/TRACKER_REPO/issues/<n> --jq .issue_dependencies_summary.blocked_by` (open blockers only; 0 means startable). `gh issue view -R TRACKER_REPO <n> --json blockedBy` also lists closed blockers, so filter it: `--jq '[.blockedBy.nodes[] | select(.state == "OPEN")] | length'`.
- **Comment on an issue**: `gh issue comment -R TRACKER_REPO <number> --body "..."`
- **Apply / remove labels**: `gh issue edit -R TRACKER_REPO <number> --add-label "..."` / `--remove-label "..."`
- **Close**: post the explanation with `gh issue comment -R TRACKER_REPO <number> --body "..."`, then `gh issue close -R TRACKER_REPO <number>`. On an already-closed issue, `gh issue close -R TRACKER_REPO --comment` drops the comment and still exits 0.

Keep issue bodies and handoff details in the private tracker.

File issues only into the user's own repo. Never file into `mattpocock/skills` (the repo these skills come from) unless the user owns it. In a fork, `gh` can default to the upstream parent, so before the first `gh issue create -R TRACKER_REPO` of a session, check the target with `gh repo view TRACKER_REPO --json nameWithOwner` and confirm it with the user if it is not their repo.

## Pull requests as a triage surface

**PRs as a request surface: no.** _(Set to `yes` if this repo treats external PRs as feature requests; `/triage` reads this flag.)_

When set to `yes`, PRs run through the same labels and states as issues, using the `gh pr` equivalents:

- **Read a PR**: `gh pr view -R TRACKER_REPO <number>`, then `gh pr view -R TRACKER_REPO <number> --comments` (off a TTY, `--comments` prints only the comments, not the body), and `gh pr diff -R TRACKER_REPO <number>` for the diff.
- **List external PRs for triage**: `gh api --paginate 'repos/TRACKER_REPO/pulls?state=open' --jq '.[] | select(.author_association | IN("OWNER","MEMBER","COLLABORATOR") | not) | {number, title, author: .user.login, author_association, labels: [.labels[].name]}'`.
- **Comment / label / close**: `gh pr comment -R TRACKER_REPO`, `gh pr edit -R TRACKER_REPO --add-label`/`--remove-label`, `gh pr close -R TRACKER_REPO`.

GitHub shares one number space across issues and PRs, so a bare `#42` may be either: resolve with `gh pr view -R TRACKER_REPO 42` and fall back to `gh issue view -R TRACKER_REPO 42`.

## When a skill says "publish to the issue tracker"

Create a GitHub issue. A spec (from `/to-spec`) carries the `spec` label (color `#006B75`, meaning "Feature specification") and no triage state label.

## When a skill says "fetch the relevant ticket"

Read it as in **Read an issue** above.

## Wayfinding operations

Used by `/wayfinder`. The **map** is a single issue with **child** issues as tickets.

- **Map**: a single issue labelled `wayfinder:map`, holding the Notes / Decisions-so-far / Fog body. `gh issue create -R TRACKER_REPO --label wayfinder:map`.
- **Child ticket**: an issue linked to the map as a GitHub sub-issue (see **Make an issue a sub-issue of a parent**). Where sub-issues aren't enabled, add the child to a task list in the map body and put `Part of #<map>` at the top of the child body. Labels: `wayfinder:<type>` (`research`/`prototype`/`grilling`/`task`). Once claimed, the ticket is assigned to the driving dev.
- **Blocking**: see **Blocking** under Conventions.
- **Frontier query**: list the map's open sub-issues with no assignee and no open blocker, in map order; the first wins. `gh api --paginate repos/TRACKER_REPO/issues/<map>/sub_issues --jq '.[] | select(.state == "open" and (.assignees | length) == 0 and .issue_dependencies_summary.blocked_by == 0) | "#\(.number) \(.title)"'`. Without sub-issues, read the children from the map's task list instead, and drop any with an assignee or an open issue in its `Blocked by` line.
- **Claim**: `gh issue edit -R TRACKER_REPO <n> --add-assignee @me`, the session's first write.
- **Resolve**: `gh issue comment -R TRACKER_REPO <n> --body "<answer>"`, then `gh issue close -R TRACKER_REPO <n>`, then append a context pointer (gist + link) to the map's Decisions-so-far.

Wayfinder labels and their fixed colors:

| Label                 | Color     | Meaning                                  |
| --------------------- | --------- | ---------------------------------------- |
| `wayfinder:map`       | `#5319E7` | Wayfinder map of a large piece of work   |
| `wayfinder:research`  | `#BFD4F2` | Look up facts a decision waits on        |
| `wayfinder:prototype` | `#F9D0C4` | Build a rough artifact to react to       |
| `wayfinder:grilling`  | `#E99695` | Settle a decision through conversation   |
| `wayfinder:task`      | `#BFDADC` | Manual work that unblocks a decision     |
