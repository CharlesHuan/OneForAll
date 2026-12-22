#!/usr/bin/env bash
if [[ ${BASH_SOURCE[0]:-} != "$0" ]]; then
    printf '%s\n' '请在源码目录内执行 bash scripts/install.sh。' >&2
    return 1 2>/dev/null || exit 1
fi
set -euo pipefail
fail() { printf '%s\n' "$1" >&2; exit 1; }

entry="$(cd -- "$(dirname -- "$0")" && pwd -P)/install.py"
[[ -f $entry ]] || fail '未找到 scripts/install.py，请在完整的源码目录内运行 bash scripts/install.sh。'

find_python() {
    local candidate
    for candidate in python3 python3.14 python3.13 python3.12 python3.11 python3.10; do
        if command -v "$candidate" >/dev/null &&
            "$candidate" -I -B -c 'import sys; sys.exit(sys.version_info < (3, 10))' 2>/dev/null; then
            python_bin=$candidate
            return 0
        fi
    done
    return 1
}

if ! find_python; then
    # Environment checks and maintenance commands must never install packages.
    for arg in "$@"; do
        case "$arg" in --dry*|--help|-h|status|upgrade|pair|enable-updater|disable-updater) fail '需要 Python 3.10 或更高版本，本次未安装软件。' ;; esac
    done
    [[ -t 0 ]] && command -v apt-get >/dev/null || fail '请先安装 Python 3.10 或更高版本。'
    read -r -p '缺少 Python 3.10+。允许从现有 APT 软件源安装 python3 吗？ [y/N] ' reply
    case "$reply" in y|Y|yes|YES|是) ;; *) fail '已取消，未安装软件。' ;; esac
    elevate=()
    if (( EUID != 0 )); then
        command -v sudo >/dev/null || fail '需要管理员协助安装 Python 3.10+。'
        elevate=(sudo)
    fi
    "${elevate[@]}" apt-get update
    "${elevate[@]}" apt-get install --no-remove python3
    find_python || fail '当前软件源的 Python 版本过低，请安装 Python 3.10 或更高版本。'
fi

# Keep the original terminal for interactive account setup and Docker Compose.
"$python_bin" -I -B -X utf8 "$entry" "$@"
