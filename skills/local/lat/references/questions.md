# Questions and advisors

Before asking, check the facts and existing authority yourself. For help questions, try your own remote abilities first (ssh, screenshots, desktop control, browser).

## Writing a card

Pipe the card to `L ask --category CATEGORY --subject SUBJECT` on stdin. End the reply that asks the user with the new IDs and revisions, for example `DECIDE: D1 r1`. A new revision, `L ask --reopen`, and a handover to a new controller each allow a fresh announcement. A Spec confirmation includes its `共識 vN` line before the ending. If pending Specs need different consensus versions, announce one question per reply as prompted.

On later turns, `NO REPLY: 等待 D1` names a previously announced question without another wait registration. During voting or after the user submits an answer you still need to record, use `NO REPLY:` with the question ID and its current status. Use `DONE:` once the work is complete and the questions and waits have cleared.

```markdown
## 正式版要怎麼併入？
審查和驗收都通過了，只差要不要併進 dev。

- A. 合併到 dev，不推送（建議）
  本機安裝內容會與 dev 一致。
- B. 先不合併

➡️ A：先讓本機版本一致。

【詳細資訊】
選填：背景句講不完的來由。
【詳細資訊結束】
```

- Write the card in Traditional Chinese and plain words. The title is the question itself. One sentence of context follows.
- Single choice uses at least two `- A.` items, multiple choice uses `- [ ]` items. Never mix them; `ask` refuses a card without options unless `--free-text` marks a question the user must type, such as an account name. Mark the recommendation with （建議） and explain it in the `➡️` paragraph.
- On a help card, give at least two options that name the outcomes. For example, write `- A. 測試過沒問題` and `- B. 測試過有問題（請寫哪裡）`. For a plain action that only needs a completion signal, leave the options out and pass `--action-only` to get `- A. 已完成`. For a value the user must type, leave the options out and pass `--free-text`.
- UI choices come with a picture or demo link (see /ui-choice-demo).
- A card with subject `spend` states what one complete attempt costs, counting every call it makes (tool follow-ups, titles, retries, scoring), and keeps one attempt for the final candidate. Pass `--confirm-option LETTER`, the option that spends, and each option's own total once as `--option-cost LETTER=USD` (`0` when it spends nothing, `unknown` when you cannot tell).
- A card with subject `delete-user-data` that can be undone declares it as [Restorable deletions](#restorable-deletions) describes.
- With `L ask`, pass `--row N` when ledger work waits for the answer. The row and its dependents stay blocked until a human answers.

## Categories

`--category` decides the route. `--subject` names what the question touches: `none`, `publish` (releasing outside or to a public place), `spend` (also a new subscription or payment method), `delete-user-data`, `account-quota` (switching between the user's existing accounts or using quota already paid for), `launch-experience` (the user's own trial before a new version goes live) or one global `must_ask` item.

| Category | Use for | Route |
|---|---|---|
| `technical` | Implementation details inside confirmed scope | Advisors settle it |
| `assumption` | A reasonable default the user would rarely notice | Advisors settle it |
| `sample` | Picking among prototypes or samples | Advisors settle it |
| `ticket-confirmation` | Confirming a short-flow ticket and its criteria, ordered by the user or not | Advisors settle it in the user's place |
| `spec-confirmation` | Confirming a Spec and its consensus version | Same; the vote needs a done spec-review row or `- skip-review:` in the Spec |
| `requirement` | Trade-offs while discussing requirements | Same |
| `help` | Ask for hands-on help or its outcome. Pass `--tried TEXT` with the steps already attempted. | User answers, no vote |
| `other` | Everything else | Advisors vote; `human` goes to the user |

A question only the user's own trying, seeing or hearing can answer is `help`. In the other categories a Decision Model reads each card bound for the advisors, without its details block; a score of 0.5 or more sends it to the user without a vote, recorded as `- hands-on: <score>`. A missing key, timeout or unreadable reply leaves the vote as usual. It does not read action questions, or `sample` cards under an unattended grant that covers samples.

A subject other than `none`, `publish`, `account-quota`, a `spend` within the limits below or a verified [restorable deletion](#restorable-deletions), a card (or Spec consensus) that mentions deleting user data or an undeclared new cost, or a card without `--action` that asks to release to production, always goes to the user. Those words alone do not count for `ticket-confirmation`, `spec-confirmation` and `requirement` with `--subject none` and no `--action`: the advisors judge every item, and one mark of `spend` or `delete-user-data` sends the card to the user. An action only the user may approve goes to the user at once, without a vote. Otherwise Codex, Claude and Antigravity vote independently in parallel:

- Two matching votes decide, also when the third advisor marks the question as one to ask.
- Two advisors voting `human` (or marking it `publish`) send it to the user. So does any advisor marking one of the other subjects above.
- With three different votes, all three see the previous round's reasons and vote again, for up to three debate rounds; no majority then goes to the user with the reasons.
- A failed, unreadable or malformed ballot gets one retry and then counts as no vote, neither for nor against. If it still names `spend`, `delete-user-data` or one of the marks below as `must_ask`, the user decides. With one voter unavailable, both remaining votes must agree; with one voter left, the user decides.
- When Codex cannot vote (the board's advisor switch is off, `lat-quota` shows no quota left, or a call timed out once), the Claude advisor model the Claude seat does not use votes in its place, logged as `補位` with the reason; it counts like any vote. An unread or stale quota still calls Codex. A Codex ballot that names `spend` or `delete-user-data` gets no stand-in: the user decides.

Advisors are told to choose whenever the data lets them judge, and to name what only the user knows when they vote `human`. For the three kinds settled in the user's place, and for publish and action questions, carry out the winning option, also when it asks for changes: revise, then ask again. Advisors see only the card, `--authority` and the whole Spec, so quote there what the user said about the matter. The board lists these settlements among the answered questions as `參謀 2:1 定案` with every reason.

Outside unattended mode, for an unchanged user-supplied issue pipe the verbatim order including its issue number and entire body to `L ask --category ticket-confirmation --ticket N --confirm-option A --subject none --as-requested chat` (replace chat with the source and none with any mandatory subject), e.g. `{ echo '<user words>'; gh issue view N --json number,title,body; }`. The tool writes the card from that text (ticket title, its criteria, the user's words once) and refuses a ready-made card on stdin. Tickets split from one user order are confirmed in one card: `--ticket N,M,...` with one JSON object per ticket. For other direct corrections pass `--confirm-option A --authority 'user chat-42 ← 「請改日期格式，顯示年月日」'` with the actual affirmative letter, message source and full user order. For multiline orders use a JSON string in place of the corner quotes, e.g. `user chat-42 ← "請改日期格式\n顯示年月日"`. On the card quote each change on its own line (`修改：改日期格式`) and each completion condition on its own line (`驗收：顯示年月日`). Advisors check the entire scope against the order. For unclear requests or changed scope or criteria submit a normal card without direct authority.

For `other`, pass `--authority` naming the existing authorization you rely on.

The tool prints `DECIDE: <ID> r1` for a pending question or `<ID> <status> <choice>` for a settlement. Act on a settlement at once.

## New costs

Two votes approve the winning option's declared cost within both limits: one charge at most (`per_case_usd`) and one Asia/Taipei month at most (`per_month_usd`, counting every project on the host; a project's own lower month limit also counts that project alone). The tool books the cost before it prints the settlement; spend nothing above what was booked, and start a new question for a further charge. The user decides when a limit is unset, a file or the ledger cannot be read, a cost is unknown or over a limit, the card names a higher amount than declared, or it mentions a subscription, plan upgrade or payment method. The global `advisor.must_ask` entry for money is `超過花費上限或金額不明的花費`: for a declared cost the tool checks the limits itself, whatever an advisor marks.

The user raises limits on the board's pre-authorization page. Only a yes writes a setting. After their own yes to an option that itself names each new amount in dollars (單次 N 美元、每月 M 美元), add `- grant: global spend per_case_usd=5 per_month_usd=20` under `## 核准範圍` in that record and run `L preauth grant --layer global --action spend --per-case-usd 5 --per-month-usd 20 --source D1`. Editing `[spend]` in `preauth.toml` can only lower a limit.

A charge the user approves is booked when the answer is recorded and starts with the letter of an option that spends; an unknown amount is listed beside the month total. An answer choosing another option books it too: the earlier booking keeps counting until you release it. An answer that chooses no option, names two, or joins one with refusing words is not settled by the controller: `preauth grant` and `L preauth book-spend --source D1` print the `ask` command that puts the question to the user once more. When the user overrules a settlement, or moves to another option, and the earlier charge has not happened, run `L preauth release-spend --source D1 --reason '<why>'`; never release a charge that was made.

Booking a charge and writing a standing grant or a limit need a plain choice: a remark after the option, or a 備註, that is more than agreement or a small chore books and writes nothing, so ask again. A card that stores no yes option can never write a standing grant or a limit: `grant` prints the `ask --confirm-option` command that asks again. Two ticked options are no choice.

An action question also shows the advisors every reply the user gave in the last 7 days to questions without an action; a refusal of the same matter sends it to the user.

## Restorable deletions

Two votes approve deleting user data only when the tool has verified how it comes back. Use `--category other --subject delete-user-data` with a card of exactly two options:

- `--confirm-option LETTER`, the option that deletes, and `--keep-option LETTER`, the one that keeps the data. The tool rewrites both and adds the statement of what is deleted, how it comes back and until when. The approval covers that statement only; the advisors read your wording of the options as background.
- `--delete-path PATH`, once per file or folder: the full path, no links or patterns.
- `--restore trash`, or `--restore backup` with one `--backup PATH` per `--delete-path` in the same order. A backup is a plain copy (`cp -a`) outside the deleted paths and temporary folders.
- `--keep-days N`, at least 30.

In the card's own text name only declared paths, each followed by a space or punctuation, and leave out markup and links. The user decides when any check fails or cannot run: another path, address, pattern, database, volume or remote store on the card, a secret file, an archive or a file too large to read inside the data, the same data already put to the user, or one advisor's mark of `irreversible-delete`, `undeclared-delete` or `secret-file`. Data without a path (database rows, remote data) is always the user's: ask without these flags.

After the settlement run the printed `L delete ID` and nothing else. It checks again, deletes exactly the declared paths once and records the outcome. When it refuses, nothing was deleted: ask again with a new card. After an interrupted run it says where each path is; bring the data back or ask again. Keep the trash entry or backup until the record's `keep-until`. When the user overrules a deletion, restore the data first with the undo commands that `L delete` printed, one line per path; the record keeps them.

The vote opens only when the global `advisor.must_ask` has the exact entry `不能還原的刪除與機密檔的 shred` and no other entry about deleting data. Not checked: trash cleaning by scripts, systemd drop-ins or system cron, and a backup's owner, permissions and extended attributes.

## Answers and settlements

- A settlement is never the user's answer: its record says `advisor-resolved`.
- Only a human answer releases a pending question. No reply, an agent's report or an advisor opinion is not consent. Silence after other work finishes is not consent either.
- Board and panel answers are recorded automatically as `status: answered`. Read the recorded answer and act inside what it covers. If it is ambiguous or covers several questions loosely, ask again with a new card.
- For an answer given in chat, record it. Both paths are in the main checkout:
  `uv run --no-project python <lat>/herdr-panel/lat_panel.py question record-chat --questions <main>/.lat/questions/<your HCOM name>.md --decisions <main>/.lat/decisions --id D1 --text '<verbatim answer>' --source '<session and message>'`
- After the answer, release work blocked with `--row` by `ledger unblock <row>`.
- `L ask --withdraw D1 --reason WHY --source EVIDENCE` takes back a pending card that is out of date. It is no answer and no consent: its `--row` stays blocked until `--replaces` or cancel, and its action still needs the user's yes on a new card.
- A rejection does not authorize an alternative. A materially changed proposal is a new question.
- Include the one-line settlement count from `L session deactivate` in the delivery report. The board's 回顧 tab holds the details. If the user overrules a settlement, run `L ask --reopen D1` and follow the new answer.
- Advisors approve an action only as [Action questions](#action-questions) allows. They cannot release a question the user has already been asked.

## Preauthorization

- `preauth check --action merge|push|deploy|install-host` returning allow means run `preauth do` without asking (a project without `[branch_targets]` has `deploy-test`, `deploy-preview` and `deploy-prod` instead of `deploy`: [Branches and sites](#branches-and-sites)). Run the production deploy check early in a round that will ship and schedule the tests it lists.
- A project whose main checkout must stay put (it serves production) names the worktree a site deploys from: `worktree = "<path>"` under `[sites.<name>]` in the project `.lat/preauth.toml`, a relative path starting at the main checkout. That worktree must belong to the repository and be clean; `do` puts it at the approved commit and runs the command there. Without `[branch_targets]` the key goes under `[actions.deploy-test]`, and the worktree must already stand at the integration branch tip.
- `fix` means every reason has an agent fix (`Fix:` lines): hand it back to the owning agent and check again; never ask the user. When the output adds `Only records are missing`, the review and tests were really done and no agent can supply the record, use [Action questions](#action-questions). From the fourth send-back of the same action and commit it escalates: get it fixed, or ask the user (showing every reason); only an answer given after the escalation lets `do --question` waive the `Fix` items. Before that the verdict line of a mixed ask names only the user's reasons, `ask --action` refuses to make a card and lists what to fix and `do --question` refuses while any `Agent fix first` line remains. A merge whose only fixable reasons are missing records is the exception, as is one the advisors may settle: it gets a card at once and its yes runs.
- When it says ask for merge, push or a deploy, `ask` with `--action '<action> [<branch>] <commit>'` (merge and push name the branch; `deploy` takes `deploy <branch> <site> <full commit>`), then run `preauth do --question <ID>` after the answer. `ask --action` also needs `--confirm-option LETTER`, the option that means yes: the tool writes every current reason on the card (it first prints them numbered; give a Traditional Chinese line for each with `--reason-zh N=…`, and the original wording goes into the details), and `do --question` runs only the action and commit the question named, when the user picked that option and no reason has appeared that the card did not show; pass `ask` the same `--workspace` as `do`. install-host never takes `--question`: fix what the check lists until it says allow; if only a missing setting blocks it, ask the user to allow it and name the setting.

- The push check reads ticket references (`#N`, `owner/repo#N`) anywhere in each unpushed commit message. An `owner/repo#N` whose owner and repo have no lowercase letter (`CRLF/PKCS#8`, `TCP/IP#1`) is plain text, not a ticket, unless that repo is the project's own tracker or a repo a ledger ticket names. The commit-msg hook's `cites()` does not apply this exception. When `allow=true` covers the push, its branch is listed and it does not release, commits without a ticket of this project are only noted: `check` still says allow, and the note goes into the action record and the delivery report. Keep the history as it is. They stay a reason for any other push, and while the user has refused this push or still has a question about it.
- A yes may carry a remark (「A 之後記得回報」): `do` shows it and runs only with `--note-read '<how you handled it>'`. Only agreement, not being asked again, and small chores (「記得回報」「順便開票」) are accepted; any other remark is no yes: ask again.
- After three yeses in a row from the user within 30 days to the same action on the same branch or deploy target of a project, `ask --action` adds the option 「同意，以後這類都自動同意」 to the user's next card by itself; leave it out of the card you write. That option, or the yes option with 「不要再問」 and nothing else (「A 不要再問」, or those words alone in the 備註; on any eligible card), is a yes to this action, and `do --question` first writes a standing yes into the project's `preauth.toml` (`always`, with the question as its source). It covers that branch or target and only the reason kinds the card listed: a new kind asks again, also `allow=false`, a missing setting or a branch taken off the list. Setting the project to ask closes it: the branch switch on the board, or `preauth grant`. A hand edit does not: add `closed_at` to the entry, or, with `[branch_targets]`, close it on the board. When `do` prints `This yes covers only this time`, tell the user the reason it gives. Spending, user data, failed tests, a QA FAIL, an open 甲 or 乙, held commits, a push to the `release_flow` production branch and a deploy without a usable earlier deploy record (a first deploy, a rollback, one after a failed deploy) are asked every time. The user closes a standing yes on the board's pre-authorization tab, which starts the count again; without `[branch_targets]` that tab only shows it, so when the user asks you to close it, set that action to ask with `preauth grant`; `preauth show` lists them.
- When the action is in another project, give `check`, `ask` and `do` `--controller-workspace <your own repo>`: your active round's review and QA then count for a merge there, on rows whose ticket is the full `owner/repo#N` the commits cite, at that exact commit.
- When the user chooses merge but not push, run `preauth hold add` right after the merge; later push and deploy questions list the held commits.

### Action questions

`ask --action` goes to the advisors when two votes may approve it; `preauth do --question <ID>` then runs it and records `參謀代決`. They may approve:

- a merge or a push to any branch that does not release, also one `actions.*.branches` does not list,
- a merge into a branch that does not release when only records are missing: no done impl row, no independent review, or no finished QA. The card must state the review and the tests that were really done; no `--cannot-fix` is needed first. When a ledger holds a QA FAIL or an open 甲 or 乙 on the merged tickets, the check lists it and the user decides on a card that shows it,
- a deploy to a site that is not a production site,
- a redeploy or rollback in production: a commit with a successful full deploy record for the same project and site, for `deploy-prod` also under `allow = false`; a written `auto_deploy = false` leaves it to the user.

The user alone answers:

- a push or merge into `main`, `master`, the `release_flow` production branch or (without `[branch_targets]`) a branch in `actions.deploy-prod.branches`, in any spelling,
- a production deploy of any other commit or site (a first production deploy) that the settings do not already allow, and a hotfix release,
- a merge, push or other deploy that a written `auto_* = false` or `allow = false` refuses,
- an action stopped by a gate: failed or missing pre-merge tests, a QA FAIL, an open 甲 or 乙 on any LAT ledger of the two projects, holds, hours and the checkout,
- an action the user was asked about and did not say yes to, or has not answered yet, a withdrawn question included. This holds the commit asked about and every later commit that contains it, for the same action and target, until the user says yes, after that no or after that question was asked or reopened, to a commit that contains it. It never holds a commit without that work, such as a rollback to an earlier one. A record from before questions stored their yes option holds only its own commit, and only when pending or plainly refusing.

## Branches and sites

`preauth show` prints which form a project's `.lat/preauth.toml` uses.

**With `[branch_targets]`**, `[sites.<name>]` defines each site once (URL, whether it is a `production` site, deploy and rollback command or runbook), and `[branch_targets.<branch>]` gives each branch its site, `require_full_suite` and three switches: `auto_merge`, `auto_push`, `auto_deploy`. A branch without a site deploys nowhere.

- Deploy with `L preauth do --action deploy --branch <branch> --commit <commit>`, without a command: the settings hold it. The commit is the branch tip: the remote one, or for the integration branch also the local one. Add `--rollback` for an earlier full deploy of that site.
- A runbook site takes the command after `--`, plus `--partial` or `--full`. `--full` needs proof of every service in the site's `services`: read [Deploy proof](#deploy-proof) before running it.
- When a check asks, the card's action is `deploy <branch> <site> <full commit>`; its yes holds for exactly those.
- Change a switch the user decided on with `L preauth grant --layer project --action branch-target --branch <branch> --set auto_deploy=false --source <ID>`, and end one standing yes with `--close-always <merge|push|deploy>` instead of `--set` (plus `--site <site>` for deploy). Project grants of `merge`, `push` and the three old deploy actions are refused there.
- A push to the production branch always asks; `auto_push = true` on it is an error.

**Shared site**: when two branches name one site, a deploy of the later branch (dev < preview < main) locks it from its start. Until then the earlier branch cannot deploy there, while its merges and pushes go on. The later branch may deploy again to fix what the acceptance found. The lock ends when the locked commit reaches the remote production branch through `preauth do`. If the user gives the acceptance up, use the board or `L preauth site-unlock --site <site> --expected-revision <revision>`; a refusal prints the current lock.

**Without `[branch_targets]`**, the project still uses `[actions.*]`: `deploy-test`, `deploy-preview` and `deploy-prod`, each with its command after `--`, cards named `deploy-prod <commit>`, and `L preauth grant --layer project|global --action <action> --allow true|false --source <ID>`. The global layer keeps these as the default of such projects only.

## Preview and production releases

For a project whose `.suite-gate.json` has `release_flow`. Which site a branch reaches is in its settings. LoopAgentTeams: `dev` → preview site, `preview` → production site after every full suite, `main` → no site, the stable milestone. A project without `[branch_targets]` deploys `preview` with `deploy-preview` and production from `main` with `deploy-prod`.

**Sending `preview`**, only when the user asks for it:

1. Run `uv run --no-project python <three-tier-testing>/scripts/suite-gate.py estimate --commit <dev commit>`, tell the user the expected wait and ready time, and which site it will change, and record it: `L preauth do --kind preview-notice --commit <commit> --outcome started --note '<what you told them>'`.
2. `preview` takes a `dev` commit that contains remote `main`, with a pass of every full suite (`suite-gate.py run --registered --purpose release`). A failed suite may be rerun once with `--rerun '<why>'`; after a second failure, whatever ran it, that content cannot be sent: fix it on `dev`.
3. `preauth do --action push --branch preview`, then deploy `preview` as above. The user's request is the authorization when the settings allow both.
4. In the same turn the site is updated or a suite has failed for good, tell the user (on failure, which feature's tests) and record it with `--outcome succeeded|failed`.

**Pushing `main`**: push the remote `preview` tip to `main`; its suite passes are reused. The hook accepts a `main` push only after `do --question` recorded the user's yes for that exact commit, and refuses deleting `preview` or `main`. The latest answer about that push decides: a later no, or a question still open, ends an earlier yes. The check always asks, and its reasons list the batch's tickets, the passes that needed a rerun and the skill changes only tests checked, so ask with `--action 'push main <commit>'`.

**Production source**: production ships from the branch bound to the `production` site, or from `main` without `[branch_targets]`. When that branch is not `main`, a new version and an `install-host` must contain the remote `main` tip, so that an old `preview` cannot take back a hotfix: merge `main` into `dev` and send it again.

When `release_flow.production_source` is true on the integration branch, a production deploy and `install-host` take only the remote tip of that branch, and the board, skills and host files ship together: `deploy_source` and `rollback_source` of the site run `scripts/release.py publish|rollback --commit <commit>`. Without `[branch_targets]`, give that command after `preauth do --action deploy-prod --commit <tip> --`. `release.py status` names the commit to go back to; an earlier release asks, as a rollback. Both stop before any change when an installed skill differs from what was last released or installed: ask the user, then add `--keep-skill NAME` or `--replace-skill NAME`.

### Deploy proof

`do` gives the command empty file paths in environment variables and the approved commit in `LAT_DEPLOY_COMMIT`. When the command ends 0 without the proof below, the site has already changed, but `do` records the deploy as failed and exits non-zero, and that commit is no full deploy to roll back to. So check before running it that the command writes what its row needs.

| Deploy | Proof |
|---|---|
| Site with a configured command, `production` | the built commit in `LAT_RELEASE_PROOF` |
| Site with a configured command, not `production` | none |
| Runbook site, `--partial` | none |
| Runbook site, `--full` | `LAT_DEPLOY_IMAGES`, and also `LAT_DEPLOY_BUILDS` or the built commit in `LAT_RELEASE_PROOF` |
| `deploy-prod` without `[branch_targets]`, with `release_flow.production_source` on | the built commit in `LAT_RELEASE_PROOF` |

A runbook's checkout must also still be clean and at the commit when the command ends, and a configured command must leave the site's `worktree` at the commit.

For a runbook `--full`, the command writes one line per service:

- `LAT_DEPLOY_IMAGES`: `<service> <image> <image ID>`, for the images really started. It must cover every entry of `services`, each with one image ID, in full (`sha256:` and 64 hex digits). `LAT_RELEASE_PROOF` never replaces this file.
- `LAT_DEPLOY_BUILDS`: `<service> <image ID> <commit>`, recorded when each image was built. Once this file exists, every service in `LAT_DEPLOY_IMAGES` needs a line with the same image ID and the full approved commit, also when `LAT_RELEASE_PROOF` is written.
- `LAT_RELEASE_PROOF` instead of a build record: only the full approved commit, and only when the command verified that all those images were built from it. If it names another commit, the deploy fails even with a build record.

The checkout's `HEAD` or `$LAT_DEPLOY_COMMIT` does not show what an existing image was built from. Without a record from the build, build the images again from the commit.

At the end of a successful script of a configured command that built `$LAT_DEPLOY_COMMIT` itself:

```bash
built=$(git -C "$build_tree" rev-parse HEAD)   # the tree this script just built from, not copied from the variable
[ -z "${LAT_RELEASE_PROOF:-}" ] || printf '%s\n' "$built" >"$LAT_RELEASE_PROOF"
```

### Hotfix

Branch `hotfix/<ticket>-<short description>` from remote `main`. It needs every full suite, a final independent review on the work ledger with no open 甲 or 乙, and the user's yes on a card whose hotfix line says 急修 and names the commit. Push it to `main`, then deploy that commit: `preauth do --action deploy --branch main --commit <commit> --hotfix` when `main` has no site of its own, otherwise `main`'s usual deploy. Afterwards merge `main` into `dev`; a `preview` without the hotfix can go neither to `main` nor to production, so send a new one from `dev`.

## Unattended mode

When the user asks for it, `L unattended request --goal ... --done ... --scope ... --max-hours N` publishes a grant question. After the user chooses A, `L unattended create --evidence <ID>` starts the grant; check `unattended status`. Under a grant, advisors may settle the scopes it covers: `ticket-confirmation` needs `--confirm-option <letter>` and one `--match 'criterion ← 「user quote」 source'` per criterion, `assumption` needs `--assume-class` and `--revert`, `sample` needs `--sample`. Everything else is asked as usual while unaffected work continues.
