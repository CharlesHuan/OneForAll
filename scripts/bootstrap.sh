#!/usr/bin/env bash
if [[ ${BASH_SOURCE[0]:-} != "$0" ]]; then
    printf '%s\n' '请用 bash EVA-Install.sh 运行。' >&2
    return 1 2>/dev/null || exit 1
fi
set -euo pipefail
fail() { printf '%s\n' "$1" >&2; exit 1; }

# EVA_SOURCE
[[ -n ${repo:-} && -n ${tag:-} && -n ${commit:-} ]] || fail '请使用正式发布的 EVA-Install.sh 或在源码目录运行 bash scripts/install.sh。'
command -v git >/dev/null || fail '请先安装 Git。'
base=$(cd -- "$(dirname -- "$0")" && pwd -P)
name=${repo##*/}
src=${EVA_SOURCE_DIR:-"$base/${name%.git}"}
[[ ! -L $src ]] || fail '源码目录不能是符号链接。'

if [[ ! -e $src ]]; then
    printf '正在克隆 %s，版本 %s\n' "$repo" "$tag"
    git -c advice.detachedHead=false clone --depth 1 --branch "$tag" -- "$repo" "$src" ||
        fail '无法克隆源码，请检查网络、源码仓库读取权限和版本标签。'
    git -C "$src" config --local eva.managed true
fi
[[ -d $src/.git && $(git -C "$src" config --local --get remote.origin.url) == "$repo" ]] ||
    fail '已有目录与指定的源码仓库不符，未覆盖任何文件。'
# The operator directory can belong to root. Report ignored directories as units.
check_config_tree() {
    local tracked
    tracked=$(git -C "$src" ls-tree --name-only "$1" -- config)
    [[ -z $tracked ]] || fail '源码版本占用了运行配置目录 config/，已停止。'
}
[[ ! -L $src/config && ( ! -e $src/config || -d $src/config ) ]] ||
    fail 'config 必须是独立的真实目录。'
check_config_tree HEAD
changes=$(git -C "$src" status --porcelain --untracked-files=normal --ignored=matching)
[[ -z $changes || $changes == '!! config/' ]] || fail '源码目录有本地修改或额外文件，请先检查，安装已停止。'

if [[ $(git -C "$src" rev-parse HEAD) != "$commit" ]]; then
    if git -C "$src" symbolic-ref -q HEAD >/dev/null || [[ $(git -C "$src" config --local --get eva.managed) != true ]]; then
        fail '已有源码版本不同，请自行切换到目标版本。'
    fi
    git -C "$src" fetch --depth 1 --no-tags origin "refs/tags/$tag"
    [[ $(git -C "$src" rev-parse 'FETCH_HEAD^{commit}') == "$commit" ]] ||
        fail '版本标签与发布提交不符，未切换版本。'
    check_config_tree "$commit"
    git -C "$src" checkout --detach --quiet --no-overwrite-ignore "$commit"
fi
[[ $(git -C "$src" rev-parse HEAD) == "$commit" ]] || fail '源码提交不符，停止安装。'
# EVA_CHANNEL
exec bash "$src/scripts/install.sh" "$@"
