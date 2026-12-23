#!/usr/bin/env bash
# Deploy the board from a committed state (HEAD, or the commit named in LAT_DEPLOY_COMMIT), never from the working folder's uncommitted edits:
# build in a temporary detached git worktree, swap the result in as build/, restart the service
# and wait for the login page, then print the inbox. Before the swap a failure leaves the live
# build/ untouched; after it a failed restart or login check puts the previous build/ back and restarts once more.
#
#   bash board/scripts/deploy.sh                          # deploy HEAD
#   LAT_DEPLOY_COMMIT=<commit> bash board/scripts/deploy.sh   # deploy (or roll back to) that commit
#   LAT_DEPLOY_COMMIT=<commit> LAT_DEPLOY_BUILD_ONLY=<dir> bash board/scripts/deploy.sh
#                                       # only build that commit into <dir> (the preview build)
#
# Packages are installed in the temporary worktree from the commit's own lockfile, never borrowed
# from the board folder. The build carries its commit in <build>/release-commit.
#
# A named commit is built in its own temporary worktree; the main workspace's branch and files are
# not touched. A commit that does not exist stops the script before anything is changed.
#
# Settings (environment):
#   LAT_DEPLOY_COMMIT     commit to deploy: any hash, tag or branch name git knows (default: HEAD)
#   LAT_DEPLOY_BOARD_DIR  board directory to deploy (default: the one holding this script)
#   LAT_DEPLOY_UNIT       systemd user unit to restart (default: lat-board)
#   LAT_DEPLOY_RESTART    restart command, run with sh -c (default: systemctl --user restart <unit>)
#   LAT_DEPLOY_BUILD_ONLY build into this folder (replaced if present) and stop: no swap, no restart
#   LAT_DEPLOY_INSTALL    install command run in the worktree's board directory
#                         (default: bun install --frozen-lockfile)
#   LAT_DEPLOY_BUILD      build command run in the worktree's board directory (default: bun run build)
#   PORT                  port of the running board (default: 7100); HOST is always 127.0.0.1
#   LAT_DEPLOY_WAIT       seconds to wait for the login page to answer 200, and for the inbox (default: 60)
#   LAT_DEPLOY_MAPS_DAYS  days an earlier build's browser source maps are kept (default: 30)

set -u

board=${LAT_DEPLOY_BOARD_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}
unit=${LAT_DEPLOY_UNIT:-lat-board}
restart=${LAT_DEPLOY_RESTART:-systemctl --user restart $unit}
build_cmd=${LAT_DEPLOY_BUILD:-bun run build}
install_cmd=${LAT_DEPLOY_INSTALL:-bun install --frozen-lockfile}
build_only=${LAT_DEPLOY_BUILD_ONLY:-}
port=${PORT:-7100}
wait_seconds=${LAT_DEPLOY_WAIT:-60}
maps_days=${LAT_DEPLOY_MAPS_DAYS:-30}
case $maps_days in '' | *[!0-9]*) printf 'deploy: LAT_DEPLOY_MAPS_DAYS must be a whole number of days, not "%s"\n' "$maps_days" >&2; exit 1 ;; esac
worktree=
swapped=
moving=
out=

# An agent shell often has no bun on PATH: add Bun's folder and the PATH the service itself uses.
unit_path=$(systemctl --user show "$unit" -p Environment --value 2>/dev/null | tr ' ' '\n' | sed -n 's/^PATH=//p')
PATH=$PATH:$HOME/.bun/bin${unit_path:+:$unit_path}

say() { printf 'deploy: %s\n' "$*" >&2; }
die() { say "$*"; exit 1; }

cleanup() {
	# Interrupted (or failed) between the two renames: put the live build back.
	if [ -n "$moving" ] && [ ! -d "$board/build" ] && [ -d "$board/build-prev" ]; then
		mv "$board/build-prev" "$board/build"
	fi
	if [ -n "$worktree" ]; then
		git -C "$repo" worktree remove --force "$worktree" 2>/dev/null || trash "$worktree" 2>/dev/null
		git -C "$repo" worktree prune
	fi
	[ -d "$out" ] && [ -z "$swapped" ] && trash "$out"
	return 0
}
trap cleanup EXIT
trap 'exit 130' INT TERM HUP

wait_for_login() {
	local deadline=$((SECONDS + wait_seconds)) code
	while [ "$SECONDS" -lt "$deadline" ]; do
		code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "http://127.0.0.1:$port/login")
		[ "$code" = 200 ] && return 0
		sleep 1
	done
	return 1
}

[ -d "$board" ] || die "no board directory: $board"
repo=$(git -C "$board" rev-parse --show-toplevel) || die "$board is not inside a git repository"
prefix=$(git -C "$board" rev-parse --show-prefix)
target=${LAT_DEPLOY_COMMIT:-HEAD}
full=$(git -C "$board" rev-parse --verify --quiet "$target^{commit}") || die "commit not found: $target; build/ is untouched"
sha=$(git -C "$board" rev-parse --short "$full")

if [ -n "$build_only" ]; then
	target_dir=$(realpath -m "$build_only")
	[ "$target_dir" != "$(realpath -m "$board/build")" ] || die "LAT_DEPLOY_BUILD_ONLY is the live build/; use a deploy"
	out=$target_dir.new
	mkdir -p "$(dirname "$out")" || die "cannot make the folder of $out"
else
	out=$board/build-new
	[ -e "$board/build-prev" ] && { say "removing the old build-prev"; trash "$board/build-prev"; }
fi
[ -e "$out" ] && trash "$out"

worktree=$(mktemp -d "${TMPDIR:-/tmp}/lat-board-deploy-XXXXXX") || die "cannot make a temporary folder"
git -C "$repo" worktree add --detach "$worktree" "$full" >/dev/null 2>&1 || die "cannot make a worktree at $sha"
say "building $sha from a clean worktree"
(cd "$worktree/$prefix" && sh -c "$install_cmd" >&2) || die "installing $sha's packages failed; build/ is untouched"
(cd "$worktree/$prefix" && LAT_BOARD_BUILD_DIR="$out" sh -c "$build_cmd" >&2) \
	|| die "the build failed; build/ is untouched"
[ -f "$out/index.js" ] || die "the build left no index.js in $out; build/ is untouched"
printf '%s\n' "$full" >"$out/release-commit"

if [ -n "$build_only" ]; then
	[ -e "$target_dir" ] && trash "$target_dir"
	mv -T "$out" "$target_dir" || die "could not move the build into $target_dir"
	swapped=1
	say "built $sha into $target_dir"
	exit 0
fi

# A page left open across the deploy still runs the earlier builds' scripts: their source maps stay
# beside the new build's, so its errors are still logged by source file and line (client-errors.ts).
# Script names carry their content's hash, so no earlier map takes the place of a new one. Maps
# older than $maps_days days are dropped, as no page stays open that long.
if [ -d "$board/build/sourcemaps" ] && [ -d "$board/build-new/sourcemaps" ]; then
	cp -a -n "$board/build/sourcemaps/." "$board/build-new/sourcemaps/" || say "could not keep the earlier builds' source maps"
	# A map's age counts from the build that made it: `cp -a` keeps its time.
	find "$board/build-new/sourcemaps" -name '*.map' -mtime +"$maps_days" -exec trash {} + || say "could not drop the source maps older than $maps_days days"
fi

moving=1
if [ -d "$board/build" ]; then
	mv -T "$board/build" "$board/build-prev" || die "could not move build/ aside; build/ is untouched"
fi
mv -T "$board/build-new" "$board/build" || die "could not move build-new into place; build/ is untouched"
moving=
swapped=1
say "swapped in $sha; restarting"

if sh -c "$restart" >&2 && wait_for_login; then
	say "login page answers 200 on port $port"
	[ -d "$board/build-prev" ] && trash "$board/build-prev"
	say "deployed $sha"
	# A release bound to a commit (lat.py preauth do) wants to hear what is now running.
	[ -z "${LAT_RELEASE_PROOF:-}" ] || cat "$board/build/release-commit" >"$LAT_RELEASE_PROOF"
	# The login page says the service is up; this says what the deployed HEAD makes of the real data.
	(cd "$worktree/$prefix" && timeout "$wait_seconds" bun run --silent board inbox) >&2 || say "the inbox could not be read in full; run: bun run board inbox"
	exit 0
fi

say "restart or login check failed; putting the previous build back"
if [ ! -d "$board/build-prev" ]; then
	say "there was no previous build to put back; the new build is still in place"
	exit 1
fi
trash "$board/build"
mv "$board/build-prev" "$board/build"
if sh -c "$restart" >&2 && wait_for_login; then
	say "previous build restored and running"
else
	say "previous build restored, but the restart or login check failed; check the service"
fi
exit 1
