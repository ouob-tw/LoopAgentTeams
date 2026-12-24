#!/usr/bin/env bash
# The `dev` test site (#1042): the board of one commit on made-up data and fake agents, on port 7110,
# only while somebody wants to look at it. See "看 dev 成果的測試站" in README.md.
#
#   bash board/scripts/dev-site.sh [<commit>]   # default: dev. Stays in the foreground
#   bash board/scripts/dev-site.sh stop         # close it, from any shell
#
# The commit is built by deploy.sh (LAT_DEPLOY_BUILD_ONLY) and served by this checkout's demo-board.ts
# and test harness, so what the site can reach is decided here, not by the commit shown. They run in a
# bwrap sandbox with its own processes and network: of the host it sees the system folders, this
# board's code and the run folder; the port reaches it through dev-site-relay.mjs. A host that cannot
# make the sandbox gets no site.
# Ctrl-C, SIGTERM, `stop` or a new start closes the running site. A lock that dies with this script
# tells whether one runs; when the script is killed, its processes end and a watcher removes its folder.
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
board=$(realpath "$(dirname "$scripts")")
root=${LAT_DEV_SITE_DIR:-/tmp/lat-dev-site-$(id -u)}

# Checked before a running site is closed, so a mistyped commit leaves it open.
if [ "$target" != stop ]; then
	full=$(git -C "$board" rev-parse --verify --quiet "$target^{commit}") || die "commit not found: $target; nothing was changed"
	[ -d "$board/node_modules" ] || die "run bun install in $board first"
	bwrap --unshare-all --die-with-parent --ro-bind / / true 2>/dev/null \
		|| die "this host cannot make the sandbox (bwrap with user namespaces); not starting a site without it"
fi

mkdir -p -m 700 "$root" && [ -O "$root" ] || die "$root is not a folder of this user"
exec 9>>"$root/lock"
was_open=
if ! flock -n 9; then
	holder=$(cat "$root/pid" 2>/dev/null)
	grep -qsa dev-site "/proc/$holder/cmdline" || die "another dev-site holds $root/lock; try again"
	say "closing the running site"
	was_open=1
	kill -TERM "$holder"
	flock -w 30 9 || die "the running site (PID $holder) did not close"
fi
echo $$ >"$root/pid"

# What this or an earlier, killed start left: the folders, and deploy.sh's worktree registration.
remove_runs() {
	rm -rf "$root"/run-*
	git -C "$board" worktree prune
}
# The processes of a site, as `start` records them: PID and start time, so a reused PID is not one.
# Each leads a process group of its own; whatever is in its sandbox ends with it.
started_at() { sed -n 's/^.*) //p' "/proc/$1/stat" 2>/dev/null | cut -d' ' -f20; }
still_running() {
	local pid at
	while read -r pid at; do
		if [ -e "/proc/$pid" ]; then [ "$(started_at "$pid")" != "$at" ] || printf '%s ' "$pid"
		elif kill -0 -- "-$pid" 2>/dev/null; then printf 'group %s ' "$pid"; fi
	done < <(cat "$root/processes" 2>/dev/null)
}
# Success only once none of them runs and no folder is left.
verify_closed() {
	local left=
	for _ in $(seq 50); do
		left=$(still_running)
		[ -z "$left" ] && break
		sleep 0.1
	done
	[ -z "$left" ] || die "processes of a site are still running: $left"
	remove_runs
	! compgen -G "$root/run-*" >/dev/null || die "could not remove the folders in $root"
	rm -f "$root/processes"
}
verify_closed
if [ "$target" = stop ]; then
	[ -n "$was_open" ] && say "closed the site: its processes ended and its folder is gone" \
		|| say "no dev test site is running and nothing of one is left"
	exit 0
fi

children=()
# Each child leads its own process group: its commands end with it.
end_group() {
	kill -TERM -- "-$1" 2>/dev/null
	for _ in $(seq 100); do
		kill -0 -- "-$1" 2>/dev/null || return
		sleep 0.1
	done
	kill -KILL -- "-$1" 2>/dev/null
}
close() {
	local child
	for child in "${children[@]}"; do end_group "$child"; done
	children=()
	remove_runs
}
trap close EXIT
trap 'exit 130' INT TERM HUP

# Starts one command in the background, without the lock, so that nothing outliving a killed
# dev-site holds it.
start() {
	setsid "$@" 9>&- &
	children+=($!)
	echo "$! $(started_at $!)" >>"$root/processes"
}
# Runs one step and waits, so that a signal is acted on at once. `--die-with-parent` ends the whole
# sandbox, every process of the step, even when this script is killed.
run() {
	start bwrap --die-with-parent --unshare-pid "$@"
	wait "${children[-1]}"
}

here=$root/run-$$
mkdir -p "$here/tmp" "$here/home" "$here/bin" || die "cannot make $here"
# A killed dev-site runs no cleanup of its own: this outlives it and removes its folder. An exited
# process its parent has not collected yet has an empty command line, so it counts as gone.
setsid bash -c 'while grep -qsa dev-site "/proc/$1/cmdline"; do sleep 0.5; done; sleep 0.5; rm -rf "$2"; git -C "$3" worktree prune' _ $$ "$here" "$board" 9>&- </dev/null >/dev/null 2>&1 &

PATH=$PATH:$HOME/.bun/bin
tools=()
for tool in bun node uv; do
	found=$(command -v "$tool") || die "bun, node and uv are needed on PATH"
	tools+=(--ro-bind "$(realpath "$found")" "$here/bin/$tool")
done

private=${LAT_PRIVATE_FILE:-$HOME/.agents/lat-private.md}
hosts=$(sed -n 's/.*ALLOW[[:space:]]\{1,\}\([A-Za-z0-9.,-]\{1,\}\).*/\1/p' "$private" 2>/dev/null | head -n 1)
[ -n "$hosts" ] || { hosts=$(hostname); say "no host name in $private; printing this host's own name"; }

# The port is taken first, so that a taken one is said before the build.
start setpriv --pdeathsig TERM "$(command -v node)" "$scripts/dev-site-relay.mjs" outer "${LAT_DEV_SITE_BIND:-0.0.0.0}" "${LAT_DEV_SITE_PORT:-7110}" "$here/site.sock" "$here/port"
until [ -s "$here/port" ]; do
	kill -0 "${children[-1]}" 2>/dev/null || exit 1
	sleep 0.1
done
port=$(cat "$here/port")

say "building $target"
TMPDIR=$here/tmp LAT_DEPLOY_BOARD_DIR=$board LAT_DEPLOY_COMMIT=$full LAT_DEPLOY_BUILD_ONLY=$here/build \
	run --bind / / --dev-bind /dev /dev --proc /proc bash "$scripts/deploy.sh" || die "the build failed"

# Of the host, the sandbox has the system folders and what is listed here.
sandbox=(--unshare-all --proc /proc --dev /dev --tmpfs /tmp --ro-bind /usr /usr --tmpfs /usr/local)
for folder in /bin /sbin /lib /lib64; do
	if [ -L "$folder" ]; then sandbox+=(--symlink "$(readlink "$folder")" "$folder")
	elif [ -d "$folder" ]; then sandbox+=(--ro-bind "$folder" "$folder"); fi
done
for file in alternatives ssl passwd group hosts nsswitch.conf localtime ld.so.cache ld.so.conf ld.so.conf.d; do
	sandbox+=(--ro-bind-try "/etc/$file" "/etc/$file")
done
for part in package.json scripts tests src hooks node_modules; do
	sandbox+=(--ro-bind "$board/$part" "$board/$part")
done
sandbox+=(--bind "$here" "$here" "${tools[@]}" --remount-ro / --chdir "$board" --clearenv
	--setenv PATH "$here/bin:/usr/bin:/bin" --setenv HOME "$here/home" --setenv TMPDIR "$here/tmp" --setenv LANG C.UTF-8
	--setenv LAT_BOARD_BUILD_DIR "$(realpath --relative-to="$board" "$here/build")")

run "${sandbox[@]}" /bin/sh -c '"$0" "$1" inner "$2" "$3" & shift 3; exec "$@"' \
	"$here/bin/node" "$scripts/dev-site-relay.mjs" "$here/site.sock" "$port" \
	"$here/bin/bun" "$scripts/demo-board.ts" --port "$port" --host 127.0.0.1 --dev-site "$full" --login-hosts "$hosts"
