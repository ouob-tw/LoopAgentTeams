#!/usr/bin/env bash
# Deploy a named commit to the preview board (#1043): the command of the deploy-preview action.
#
#   bash board/scripts/deploy-preview.sh <commit>
#
# The commit is built by deploy.sh (LAT_DEPLOY_BUILD_ONLY) into versions/<full hash>/build, then
# `current` is switched to it in one rename, the service is restarted and its login page must carry
# the preview mark with that commit. When that fails, `current` goes back to the version it named
# and the service is restarted; with no earlier version the service is stopped. The current and the
# previous version are kept. A failed build changes nothing. The version running is in
# current/build/release-commit.
#
# Settings (environment):
#   LAT_DEPLOY_BOARD_DIR board folder of the repository to take the commit from (default: this
#                        script's); a clone's, to rehearse a failed release against the real site
#   LAT_PREVIEW_DIR      preview folder, the service's (default: $XDG_DATA_HOME/lat/preview)
#   LAT_PREVIEW_UNIT     systemd user unit (default: lat-board-preview)
#   LAT_PREVIEW_PORT     its port (default: 7101); not PORT, which may name the live board's
#   LAT_PREVIEW_RESTART  restart command, run with sh -c (default: systemctl --user restart <unit>)
#   LAT_PREVIEW_STOP     stop command (default: systemctl --user stop <unit>)
#   LAT_PREVIEW_WAIT     seconds to wait for the new version's login page (default: 60)
#   LAT_DEPLOY_INSTALL, LAT_DEPLOY_BUILD   as for deploy.sh

set -u

say() { printf 'deploy-preview: %s\n' "$*" >&2; }
die() { say "$*"; exit 1; }

[ $# -eq 1 ] && [ -n "$1" ] || die "give the commit to deploy: deploy-preview.sh <commit>"
scripts=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd) || die "cannot find the scripts folder"
source=${LAT_DEPLOY_BOARD_DIR:-$scripts/..}
root=${LAT_PREVIEW_DIR:-${XDG_DATA_HOME:-$HOME/.local/share}/lat/preview}
unit=${LAT_PREVIEW_UNIT:-lat-board-preview}
port=${LAT_PREVIEW_PORT:-7101}
restart=${LAT_PREVIEW_RESTART:-systemctl --user restart $unit}
stop=${LAT_PREVIEW_STOP:-systemctl --user stop $unit}
wait_seconds=${LAT_PREVIEW_WAIT:-60}

full=$(git -C "$source" rev-parse --verify --quiet "$1^{commit}") || die "commit not found: $1; nothing was changed"
short=$(git -C "$source" rev-parse --short "$full")

mkdir -p "$root/versions" || die "cannot make $root/versions"
exec 9>"$root/.lock"
flock -n 9 || die "another preview deploy is running"

# The name of the version `current` points at; empty before the first deploy.
previous=
[ -L "$root/current" ] && previous=$(basename "$(readlink "$root/current")")
switched=

point() { ln -sfn "versions/$1" "$root/current.new" && mv -T "$root/current.new" "$root/current"; }

# The login page of a preview board built from this commit, not just any 200 on the port.
healthy() {
	local deadline=$((SECONDS + wait_seconds)) page
	while [ "$SECONDS" -lt "$deadline" ]; do
		page=$(curl -sf --max-time 5 "http://127.0.0.1:$port/login") &&
			[[ $page == *data-preview-band* && $page == *">$1"* ]] && return 0
		sleep 1
	done
	return 1
}

put_back() {
	switched=
	if [ -z "$previous" ] || [ "$previous" = "$full" ]; then
		if [ -z "$previous" ]; then
			rm -f "$root/current"
			sh -c "$stop" >&2
			say "there is no earlier version to go back to; the preview board is stopped"
		else
			say "this version was already current; check the service"
		fi
		return
	fi
	point "$previous" || { say "could not point current back at $previous"; return; }
	if sh -c "$restart" >&2 && healthy "${previous:0:7}"; then
		say "previous version ${previous:0:12} restored and running"
	else
		say "previous version ${previous:0:12} restored, but the restart or login check failed; check the service"
	fi
}
# Interrupted between the switch and a passed check: go back.
trap '[ -z "$switched" ] || put_back' EXIT
trap 'exit 130' INT TERM HUP

# The running version's folder is never rebuilt under it.
if [ "$previous" != "$full" ]; then
	LAT_DEPLOY_BOARD_DIR=$source LAT_DEPLOY_COMMIT=$full LAT_DEPLOY_BUILD_ONLY=$root/versions/$full/build LAT_DEPLOY_UNIT=$unit \
		bash "$scripts/deploy.sh" 9>&- || die "the build failed; the preview board is unchanged"
fi

switched=1
point "$full" || die "could not switch current to $short"
say "switched to $short; restarting"
sh -c "$restart" >&2 9>&- || die "restart failed"
healthy "$short" || die "the login page of $short did not answer on port $port"
switched=
say "deployed $short to the preview board on port $port"

# Deploying the current version again leaves the one before it in place.
[ "$previous" = "$full" ] && exit 0
for version in "$root/versions"/*; do
	name=$(basename "$version")
	[ "$name" = "$full" ] || [ "$name" = "$previous" ] || trash "$version" || say "could not remove the old version $name"
done
exit 0
