# shellcheck shell=bash
# Export variables of a .env file into the calling bash without printing any value:
#
#     . load-env.sh [--file PATH] NAME...
#
# Prints only "loaded N variables" and the missing names (to stderr). With a missing name
# nothing is exported and the source returns 1. bash only (process substitution, read -d).
__load_env_ok=
while IFS= read -r -d '' __load_env_name; do
    if [ "$__load_env_name" = '--end--' ]; then
        __load_env_ok=1
        break
    fi
    IFS= read -r -d '' __load_env_value || break
    export "$__load_env_name=$__load_env_value"
done < <(uv run --no-project python "$(dirname "${BASH_SOURCE[0]}")/load-env.py" --emit "$@")
unset __load_env_name __load_env_value
if [ -n "$__load_env_ok" ]; then
    unset __load_env_ok
    true
else
    unset __load_env_ok
    false
fi
