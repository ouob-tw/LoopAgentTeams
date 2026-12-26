#!/usr/bin/env bash
# Put in front of Claude Code's status line command: keeps the session's context use, quota and
# prompt cache for the board, then runs the command with the same input and prints its output.
#
#   bash /path/to/board/scripts/usage-recorder.sh <status line command and its arguments>
#
# Writes <dir>/<session_id>.json, where <dir> is LAT_USAGE_DIR or $XDG_STATE_HOME/lat/usage
# (~/.local/state/lat/usage), with only those fields and the time it was written: no message text,
# no path, no credential. For Antigravity also the mode it is in, whether it was started with its
# approvals off, in a sandbox or with settings of its own (whether, not which), and its PID: what the board needs to bring the conversation back the same way
# (`src/lib/server/agy-resume.ts`). Any failure to record is ignored, so the status line always shows.

input=$(cat; printf x)
input=${input%x}

# The agy this status line runs under, as {pid, skip, sandbox, settings}; nothing when it cannot be told.
# Its arguments are read as agy does (`flagsOf` in agy-resume.ts), and no value is kept: `settings` says
# whether it was given any but the board's own for the mode.
as_bool() {
	case $1 in
		1 | t | T | true | TRUE | True) echo true ;;
		0 | f | F | false | FALSE | False) echo false ;;
		*) echo null ;;
	esac
}
agy_process() {
	local pid=$PPID name key value flag at skip=false sandbox=false settings=false args=()
	for _ in 1 2 3 4 5 6; do
		read -r name <"/proc/$pid/comm" || return
		if [ "$name" = agy ]; then
			mapfile -d '' -t args <"/proc/$pid/cmdline" && [ ${#args[@]} -gt 0 ] || return
			# After the program and, for one an interpreter runs, its script.
			at=1
			[[ ${args[1]} == /* ]] && at=2
			for (( ; at < ${#args[@]}; at++)); do
				[[ ${args[at]} =~ ^--?([^-=][^=]*)(=(.*))?$ ]] || break
				flag=${BASH_REMATCH[1]} value=${BASH_REMATCH[3]}
				if [ -z "${BASH_REMATCH[2]}" ]; then
					case $flag in
						c | continue | dangerously-skip-permissions | disable-slash-commands | h | help | hub | new-project | no-server | remote-agent | remote-control | sandbox | server | version) value=true ;;
						*) value=${args[++at]} ;;
					esac
				fi
				case $flag in
					dangerously-skip-permissions) skip=$(as_bool "$value") ;;
					sandbox) sandbox=$(as_bool "$value") ;;
					settings) [ "$value" = '{"agentMode":""}' ] && settings=false || settings=true ;;
				esac
			done
			printf '{"pid":%d,"skip":%s,"sandbox":%s,"settings":%s}' "$pid" "$skip" "$sandbox" "$settings"
			return
		fi
		while read -r key value; do [ "$key" = PPid: ] && break; done <"/proc/$pid/status"
		pid=$value
		[ "${pid:-0}" -gt 1 ] || return
	done
}

record() {
	local state dir session snapshot temp process=
	case $input in *'"antigravity"'*) process=$(agy_process) ;; esac
	case $XDG_STATE_HOME in /*) state=$XDG_STATE_HOME ;; *) state=$HOME/.local/state ;; esac
	dir=${LAT_USAGE_DIR:-$state/lat/usage}
	snapshot=$(printf '%s' "$input" | jq -c --argjson process "${process:-null}" '
		def obj(f): if type == "object" then f else null end;
		{
			session_id,
			observed_at: (now | floor),
			context_window: (.context_window | obj({used_percentage, total_input_tokens, context_window_size})),
			rate_limits: (.rate_limits | obj({
				five_hour: (.five_hour | obj({used_percentage, resets_at})),
				seven_day: (.seven_day | obj({used_percentage, resets_at}))
			})),
			prompt_cache: (.prompt_cache | obj({caching_observed, warm, hit_ratio, expires_at}))
		} + if .product == "antigravity" then {
			agy: (($process // {pid: null, skip: null, sandbox: null, settings: null}) + {
				# agy names every mode but the one that asks before each change. While it starts it names none
				# either, until it knows the account: one that starts in `auto` looks the same till then (1.6.4).
				mode: (if has("cycle_mode") then .cycle_mode elif has("plan_tier") then "request-review" else null end)
			})
		} else {} end') || return
	session=$(printf '%s' "$snapshot" | jq -r '.session_id | strings') || return
	# Only a plain session ID names a file, so the input cannot point it elsewhere.
	[[ $session =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] || return
	mkdir -p "$dir" || return
	temp=$(mktemp "$dir/.$session.XXXXXX") || return
	# Replaced in one step, so the board never reads half a file.
	printf '%s\n' "$snapshot" >"$temp" && mv -f "$temp" "$dir/$session.json" || rm -f "$temp"
}
record >/dev/null 2>&1

[ $# -gt 0 ] || exit 0
printf '%s' "$input" | "$@"
