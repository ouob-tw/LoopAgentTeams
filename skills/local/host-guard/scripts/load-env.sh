# shellcheck shell=bash
# Export variables of a .env file into the calling bash without printing any value:
#
#     . load-env.sh [--file PATH] NAME...
#
# Prints only "loaded N variables" and the missing names (to stderr). With a missing name
# nothing is exported and the source returns 1; a name bash refuses (a readonly variable
# such as UID) also returns 1. bash only (process substitution, read -d).
__load_env_ok=
__load_env_failed=
while IFS= read -r -d '' __load_env_name; do
    if [ "$__load_env_name" = '--end--' ]; then
        __load_env_ok=1
        break
    fi
    IFS= read -r -d '' __load_env_value || break
    export "$__load_env_name=$__load_env_value" 2>/dev/null || {
        __load_env_failed=1
        printf 'load-env: bash refused to set %s (readonly?)\n' "$__load_env_name" >&2
    }
done < <(uv run --no-project python "$(dirname "${BASH_SOURCE[0]}")/load-env.py" --emit "$@")
unset __load_env_name __load_env_value
if [ -n "$__load_env_ok" ] && [ -z "$__load_env_failed" ]; then
    unset __load_env_ok __load_env_failed
    true
else
    unset __load_env_ok __load_env_failed
    false
fi
