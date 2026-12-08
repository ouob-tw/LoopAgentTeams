# shellcheck shell=bash
# Export variables of a .env file into the calling bash without printing any value:
#
#     . load-env.sh [--file PATH] NAME...
#
# Prints only "loaded N variables" and the missing names (to stderr). With a missing name,
# or a name bash refuses (a readonly variable such as UID), nothing is exported and the
# source returns 1. bash only (process substitution, read -d, arrays).
__load_env_names=()
__load_env_values=()
__load_env_ok=
while IFS= read -r -d '' __load_env_name; do
    if [ "$__load_env_name" = '--end--' ]; then
        __load_env_ok=1
        break
    fi
    IFS= read -r -d '' __load_env_value || break
    __load_env_names+=("$__load_env_name")
    __load_env_values+=("$__load_env_value")
done < <(uv run --no-project python "$(dirname "${BASH_SOURCE[0]}")/load-env.py" --emit "$@")
for __load_env_name in "${__load_env_names[@]}"; do
    if ! (export "$__load_env_name=x") 2>/dev/null; then  # a subshell: nothing changes here
        printf 'load-env: bash refuses to set %s (readonly?); nothing exported\n' \
            "$__load_env_name" >&2
        __load_env_ok=
    fi
done
if [ -n "$__load_env_ok" ]; then
    for __load_env_i in "${!__load_env_names[@]}"; do
        export "${__load_env_names[$__load_env_i]}=${__load_env_values[$__load_env_i]}"
    done
fi
unset __load_env_name __load_env_value __load_env_names __load_env_values __load_env_i
if [ -n "$__load_env_ok" ]; then
    unset __load_env_ok
    true
else
    unset __load_env_ok
    false
fi
