#!/usr/bin/env bash
# The `dev` test site (#1042): the board of one commit on made-up data and fake agents, on port 7110,
# only while somebody wants to look at it. See "看 dev 成果的測試站" in README.md.
#
#   bash board/scripts/dev-site.sh [<commit>]   # default: dev. Stays in the foreground
#   bash board/scripts/dev-site.sh stop         # close it, from any shell
#
# The commit is built by deploy.sh (LAT_DEPLOY_BUILD_ONLY) and served by this checkout's demo-board.ts
# and test harness, so what the site can reach is decided here, not by the commit shown. They run with
# an environment of their own: a temporary HOME and a PATH without the host's agent commands.
# Ctrl-C, SIGTERM, `stop` or a new start closes the running site. A lock that dies with this script
# tells whether one runs; what a killed one left behind is removed by the next start or `stop`.
#
# Settings (environment):
#   LAT_DEV_SITE_PORT    port (default 7110; 0 lets the system pick)
#   LAT_DEV_SITE_BIND    listen address (default 0.0.0.0, so the user's own devices reach it)
#   LAT_DEV_SITE_DIR     folder for the running site (default /tmp/lat-dev-site-<uid>)
#   LAT_PRIVATE_FILE     the host's private settings naming the host names to print (default ~/.agents/lat-private.md)
#   LAT_DEPLOY_INSTALL, LAT_DEPLOY_BUILD   as for deploy.sh

set -u

say() { printf 'dev-site: %s\n' "$*" >&2; }
die() { say "$*"; exit 1; }

[ $# -le 1 ] || die "usage: dev-site.sh [<commit>|stop]"
target=${1:-dev}
scripts=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd) || die "cannot find the scripts folder"
board=$(dirname "$scripts")
root=${LAT_DEV_SITE_DIR:-/tmp/lat-dev-site-$(id -u)}

# Checked before a running site is closed, so a mistyped commit leaves it open.
if [ "$target" != stop ]; then
	full=$(git -C "$board" rev-parse --verify --quiet "$target^{commit}") || die "commit not found: $target; nothing was changed"
	[ -d "$board/node_modules" ] || die "run bun install in $board first"
fi

mkdir -p -m 700 "$root" && [ -O "$root" ] || die "$root is not a folder of this user"
exec 9>>"$root/lock"
if ! flock -n 9; then
	holder=$(cat "$root/pid" 2>/dev/null)
	grep -qsa dev-site "/proc/$holder/cmdline" || die "another dev-site holds $root/lock; try again"
	say "closing the running site"
	kill -TERM "$holder"
	flock -w 30 9 || die "the running site (PID $holder) did not close"
fi
echo $$ >"$root/pid"

# What this or an earlier, killed start left: the folders, and deploy.sh's worktree registration.
remove_runs() {
	rm -rf "$root"/run-*
	git -C "$board" worktree prune
}
remove_runs
if [ "$target" = stop ]; then
	say "the dev test site is closed"
	exit 0
fi

child=
close() {
	if [ -n "$child" ]; then
		# The child leads its own process group: its commands end with it.
		kill -TERM -- "-$child" 2>/dev/null
		for _ in $(seq 100); do
			kill -0 -- "-$child" 2>/dev/null || break
			sleep 0.1
		done
		kill -KILL -- "-$child" 2>/dev/null
		child=
	fi
	remove_runs
}
trap close EXIT
trap 'exit 130' INT TERM HUP

# Runs one step in the background, so a signal is acted on at once; without the lock, so a step that
# outlives a killed dev-site does not hold it.
run() {
	setsid setpriv --pdeathsig TERM "$@" 9>&- &
	child=$!
	wait "$child"
}

here=$root/run-$$
mkdir -p "$here/tmp" "$here/home" "$here/bin" || die "cannot make $here"

PATH=$PATH:$HOME/.bun/bin
for tool in bun node uv; do
	found=$(command -v "$tool") && ln -s "$found" "$here/bin/$tool"
done
[ -e "$here/bin/bun" ] && [ -e "$here/bin/uv" ] || die "bun and uv are needed on PATH"

private=${LAT_PRIVATE_FILE:-$HOME/.agents/lat-private.md}
hosts=$(sed -n 's/.*ALLOW[[:space:]]\{1,\}\([A-Za-z0-9.,-]\{1,\}\).*/\1/p' "$private" 2>/dev/null | head -n 1)
[ -n "$hosts" ] || { hosts=$(hostname); say "no host name in $private; printing this host's own name"; }

say "building $target"
TMPDIR=$here/tmp LAT_DEPLOY_BOARD_DIR=$board LAT_DEPLOY_COMMIT=$full LAT_DEPLOY_BUILD_ONLY=$here/build \
	run bash "$scripts/deploy.sh" || die "the build failed"

run env -i PATH="$here/bin:/usr/bin:/bin" HOME="$here/home" TMPDIR="$here/tmp" LANG=C.UTF-8 \
	LAT_BOARD_BUILD_DIR="$(realpath --relative-to="$board" "$here/build")" \
	"$here/bin/bun" "$scripts/demo-board.ts" --port "${LAT_DEV_SITE_PORT:-7110}" --host "${LAT_DEV_SITE_BIND:-0.0.0.0}" \
	--dev-site "$full" --login-hosts "$hosts"
