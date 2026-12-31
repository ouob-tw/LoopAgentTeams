// A project that uses [branch_targets], and its site locks, for the pre-authorization tests.
export const BRANCH_TABLE = `version = 1

[actions.install-host]
allow = true

[sites.shared]
url = "https://lat-preview.example.net"
deploy = "true {commit}"
rollback = "true {commit}"

[sites.prod]
url = "https://lat.example.net"
production = true
deploy = "true {commit}"
rollback = "true {commit}"

[branch_targets.dev]
auto_merge = true  # fast lane
auto_push = false
auto_deploy = true
site = "shared"
require_full_suite = false
always = [{action = "push", kinds = ["allow-false", "missing-record"], source = "D12", at = "2026-12-24T00:00:00+00:00"}]

[branch_targets.preview]
auto_merge = true
auto_push = true
auto_deploy = false
site = "shared"
require_full_suite = true

[branch_targets."release/1.0"]
auto_merge = false
auto_push = false
auto_deploy = false
site = "prod"
require_full_suite = true

[branch_targets.main]
auto_merge = false
auto_push = false
auto_deploy = false
`;

/** One entry of .lat/site-locks.json: preview holds the site. */
export const siteLock = (site: string, more: object = {}) => ({
	site,
	status: 'locked',
	branch: 'preview',
	commit: 'abcdef0'.padEnd(40, '1'),
	revision: 1798700000001,
	locked_at: '2026-12-30T00:00:00+00:00',
	locked_by: 'luna',
	...more
});
