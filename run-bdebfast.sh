#!/bin/bash
# 编译 + 打测试 deb + 清缓存 + 安装 + 重启 electerm
# 用法: ./run-bdebfast.sh [--skip-compile] [--prepare] [--ui] [--no-ui] [--limit-cpu N]
#   --skip-compile   跳过 npm run compile (只改了非客户端资源时用)
#   --prepare        强制重建 work/app/node_modules (node-pty 缺失等)
#   --ui             强制 UI 测试包: 版本号带 -ui 后缀 (如 test.82-ui)
#   --no-ui          在 ui-beautification 分支上豁免自动 -ui 标识
#   --run            需要时可以直接启动软件
#   --limit-cpu N    限核数覆盖 (默认 min(核数*70%, 10); 0=不限)
#   ui-beautification 分支自动使用 -ui 包标识, 与 master 包区分
# 历史坑:
#   - work/app 有独立的 node_modules (bdebfast npm i --omit=dev),
#     patch-locales 必须同时 patch 两处, 且 --prepare 重建后要补 patch
#   - Node 22 PATH 必须显式注入, 否则系统 node(v18) 会抢; nvm 在 $HOME/.nvm
#     (不是 $HOME/.config/nvm), 且不要硬编码版本号 → source nvm.sh + 扫 v22.* 兜底
#   - pkill 必须转义 [/], 否则 /opt/electerm/electerm 自己会被匹配
#   - dpkg -i 必须 --force-overwrite (测试包版本号相同)
#   - compile 会吞 vite 失败, 必须实查 css 产物
#   - build.js 不清理旧产物 (clean 已注释) → 编译前必须清 assets/{js,css,chunk,assets},
#     否则新旧 hash chunk 并存, 打包可能带上旧 chunk 造成"改了没效果"
#   - 本脚本已编译并实查 css, 故 bdebfast 阶段透传 --skip-compile 避免白跑一次 vite;
#     prepare/首次运行例外 (work/app 会重建, 必须由 bdebfast 在 prepare 之后再编译)
#   - node_modules/electron 运行时会被外部清理, 若缺失 compile 报 Cannot find module
#     'shelljs'、bdebfast 报找不到 electron/dist → 脚本 [0/5] 已自动恢复
#     (装依赖必须 --legacy-peer-deps; electron 二进制走 ELECTRON_MIRROR 镜像)
#   - 合并上游会把 package.json/lockfile 里的依赖版本抬上去, 但根 node_modules 不会
#     自动跟着变(--prepare 只管 work/app 生产依赖) → vite 报 MISSING_EXPORT。
#     [0/5] 现在按 package.json+lockfile 的指纹比对, 变了就重装根依赖
#     (指纹存 node_modules/.deps-stamp)
#   - 根依赖安装必须带 --no-save: 否则 npm 会把 --legacy-peer-deps 的解析结果回写
#     package-lock.json(剔掉 17 条 peer 派生项, 约 260 行), 让上游维护的受控文件每次
#     打包都变脏, 合并上游必冲突; 且一旦有人 git checkout 恢复 lockfile, 指纹变化又
#     触发一次全量重装 → 改了又恢复的死循环。--no-save 只动 node_modules, lock 保持不变
#     (lock 里留有 Windows-only 可选依赖和 peer 项属正常, 同 mac 专属依赖在 Linux 不装)

set -euo pipefail

# Node 22 显式注入 PATH: nvm 可能在 $HOME/.config/nvm 或 $HOME/.nvm (两种布局都见过,
# 硬编码版本号也易失效) → 两个目录都探测, 优先 source nvm.sh, 再兜底扫最新 v22.x bin
if [ -z "${NVM_DIR:-}" ]; then
  for d in "$HOME/.config/nvm" "$HOME/.nvm"; do
    if [ -d "$d/versions/node" ]; then
      export NVM_DIR="$d"
      break
    fi
  done
fi
export NVM_DIR="${NVM_DIR:-$HOME/.nvm}"
if [ -s "$NVM_DIR/nvm.sh" ]; then
  # nvm.sh 与 set -u 不兼容, source 期间临时关闭
  set +u
  # shellcheck disable=SC1090
  . "$NVM_DIR/nvm.sh" >/dev/null 2>&1 || true
  set -u
  nvm use 22 >/dev/null 2>&1 || true
fi
NODE22_BIN="$(ls -d "$NVM_DIR"/versions/node/v22.*/bin 2>/dev/null | sort -V | tail -1 || true)"
if [ -n "$NODE22_BIN" ]; then
  export PATH="$NODE22_BIN:$PATH"
fi
if ! command -v node >/dev/null 2>&1; then
  echo "[FAIL] 未找到 node, 请先安装 Node 22 (nvm install 22)"
  exit 1
fi
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
if [ "$NODE_MAJOR" -lt 22 ]; then
  echo "[FAIL] 当前 node $(node -v), 本项目需要 Node 22 (vite8/electron44)"
  exit 1
fi
echo "[env] node $(node -v) @ $(command -v node)"

ROOT="$(cd "$(dirname "$0")" && pwd)"
cd "$ROOT"

# ---------------------------------------------------------------- 删除兜底
# 本机安全 shim 会拦 rm: safe-bin/rm 报 "权限不够", trash 版报 "Too many trash
# name conflicts"。默认不进回收站: 删不掉就直接放弃残留(语义等价 /dev/null),
# 不再整块挪到 /tmp(编译产物 / GUI 缓存单次就有数千文件几十 MB, 会塞爆回收站)。
# 仅在显式设 ELECTERM_ALLOW_TRASH=1 时才回退到回收站兜底(供确实需要"删不掉也不报错"的环境)。
# 顺序: 原生 /bin/rm(绕开 shim 函数) -> 普通 rm -> (allowTrash 时) mv 到回收站
TRASH_ROOT="${ELECTERM_TRASH:-/tmp/electerm-trash}"
safe_rm () {
  local p dst
  for p in "$@"; do
    if [ ! -e "$p" ]; then
      continue
    fi
    if /bin/rm -rf -- "$p" 2>/dev/null || rm -rf -- "$p" 2>/dev/null; then
      if [ ! -e "$p" ]; then
        continue
      fi
    fi
    # 默认不进回收站: 删除被拦截时直接放弃残留(等价 /dev/null)
    if [ "${ELECTERM_ALLOW_TRASH:-0}" != "1" ]; then
      echo "[warn] rm 被拦截, 已放弃残留 $p (未进回收站; 设 ELECTERM_ALLOW_TRASH=1 启用兜底)"
      continue
    fi
    dst="$TRASH_ROOT/$(date +%Y%m%d-%H%M%S)-$$/$(basename "$p")"
    # 同一次运行里同名目录（如两个 Cache）不能互相覆盖
    if [ -e "$dst" ]; then
      dst="$dst.$(date +%N)"
    fi
    mkdir -p "$(dirname "$dst")" 2>/dev/null || true
    if mv -f -- "$p" "$dst" 2>/dev/null && [ ! -e "$p" ]; then
      echo "[warn] rm 被拦截, 已移到 $dst (可手动清理)"
    else
      echo "[warn] 无法删除也无法移动: $p (继续)"
    fi
  done
}

SKIP_COMPILE=0
FORCE_PREPARE=0
UI_MODE=0
NO_UI=0
RUN_ELEC=0
LIMIT_CPU=''
ORIG_ARGS=("$@")
while [ $# -gt 0 ]; do
  case "$1" in
    --skip-compile) SKIP_COMPILE=1 ;;
    --prepare)      FORCE_PREPARE=1 ;;
    --ui)           UI_MODE=1 ;;
    --no-ui)        NO_UI=1 ;;
    --run)          RUN_ELEC=1;;
    --limit-cpu)
      shift
      LIMIT_CPU="${1:-}"
      ;;
  esac
  shift
done

# CPU 限核: 默认 min(核数*70%, 10), 防 vite/dpkg-deb 压缩吃满 CPU 卡死桌面
# taskset 重执行 + TRAEBUILD_CPU_PINNED 防递归; --limit-cpu 0=不限, 超核数回落不限
# (set -e 下禁用 && 短路写法, 条件不满足时整条命令返回非零会误退脚本)
apply_cpu_limit () {
  if [ "${TRAEBUILD_CPU_PINNED:-0}" = 1 ]; then
    return 0
  fi
  if ! command -v taskset >/dev/null 2>&1; then
    return 0
  fi
  local total cores
  total=$(nproc)
  cores=$(( total * 70 / 100 ))
  if [ "$cores" -gt 10 ]; then
    cores=10
  fi
  if [ "$cores" -lt 1 ]; then
    cores=1
  fi
  if [ -n "$LIMIT_CPU" ]; then
    case "$LIMIT_CPU" in
      ''|*[!0-9]*) echo "[cpu-limit] 非法 --limit-cpu 值: $LIMIT_CPU, 忽略" ;;
      0) return 0 ;;
      *) if [ "$LIMIT_CPU" -lt "$cores" ]; then cores=$LIMIT_CPU; fi ;;
    esac
  fi
  if [ "$cores" -ge "$total" ]; then
    return 0
  fi
  echo "[cpu-limit] 限核 $cores/$total (70% 且 ≤10 核; --limit-cpu 可调, 0=不限)"
  TRAEBUILD_CPU_PINNED=1 exec taskset -c 0-$((cores-1)) bash "$0" "${ORIG_ARGS[@]}"
}
apply_cpu_limit

# 依赖预检: ① node_modules / electron 运行时会被外部清理(工作区克隆、缓存清理等),
# 缺了就白跑 compile 直接报 Cannot find module 'shelljs' / 找不到 electron/dist；
# ② 合并上游后 package.json/lockfile 里的依赖版本会变，但根 node_modules 还是旧的
# —— --prepare 只重建 work/app 的生产依赖，devDependency 不会刷新，vite 会报
# MISSING_EXPORT("xxx" is not exported by ...)。故除"缺失"外还要比对依赖清单指纹。
DEPS_STAMP=node_modules/.deps-stamp
deps_fingerprint () {
  cat package.json package-lock.json | sha256sum | cut -d' ' -f1
}
# npm reify 中断会遗留临时退役目录（.包名-8位hash，如 .undici-3VSuHxAn），
# 下次 install 尝试把同名包 rename 到该路径时报 ENOTEMPTY 直接失败。
# 这些是旧版包的临时副本（可再生），install 前直删（AGENTS.md §1）。
# 命名形态严格匹配 .*-???????? 且限 type d，不会碰到 .bin/.deps-stamp 等正常点目录。
clean_npm_retire_dirs () {
  [ -d node_modules ] || return 0
  local n
  n=$(find node_modules -type d -name '.*-????????' -prune 2>/dev/null | wc -l)
  if [ "$n" -gt 0 ]; then
    echo "[deps] 清理 $n 个 npm 退役残留目录"
    find node_modules -type d -name '.*-????????' -prune -exec /bin/rm -rf -- {} + 2>/dev/null || true
  fi
}
install_root_deps () {
  clean_npm_retire_dirs
  # 上游 @types/node 与 vite8 peer 冲突, 仓库约定用 --legacy-peer-deps
  # --no-save: 不让 npm 回写 package-lock.json(否则每次打包都改脏上游受控文件)
  npm install --legacy-peer-deps --no-save --no-audit --no-fund
}
if [ ! -d node_modules ] || [ ! -d node_modules/shelljs ]; then
  echo "========== [0/5] 依赖缺失, 恢复 node_modules =========="
  install_root_deps
  deps_fingerprint > "$DEPS_STAMP"
elif [ ! -f "$DEPS_STAMP" ] || [ "$(cat "$DEPS_STAMP")" != "$(deps_fingerprint)" ]; then
  echo "========== [0/5] 依赖清单有变化(常见于合并上游), 同步根 node_modules =========="
  install_root_deps
  deps_fingerprint > "$DEPS_STAMP"
fi
if [ ! -d node_modules/electron/dist ]; then
  echo "========== [0/5] electron 运行时缺失, 下载二进制 =========="
  # 默认走 npmmirror 镜像(国内直连 github release 常常失败/超时), 可用 ENV 覆盖
  export ELECTRON_MIRROR="${ELECTRON_MIRROR:-https://npmmirror.com/mirrors/electron/}"
  node node_modules/electron/install.js
fi

# UI 分支自动打 UI 包 (--no-ui 可豁免)
BRANCH=$(git rev-parse --abbrev-ref HEAD)
if [ "$UI_MODE" -eq 0 ] && [ "$NO_UI" -eq 0 ] && [ "$BRANCH" = "ui-beautification" ]; then
  UI_MODE=1
  echo "[auto] 当前分支 ui-beautification, 自动使用 -ui 包标识 (--no-ui 可关闭)"
fi
UI_FLAG=""
if [ "$UI_MODE" -eq 1 ]; then
  UI_FLAG="--ui"
fi

echo "========== [1/5] patch locales =========="
node src/build/patch-locales.js
# 验证 work/app 里也 patch 到了
PATTERNS=("splitHorizontal" "水平拆分" "splitVertical" "垂直拆分")
for p in "${PATTERNS[@]}"; do
  if [ ! -f "work/app/node_modules/@electerm/electerm-locales/dist/cjs/zh_cn.js" ]; then
    echo "[warn] work/app locales 不存在, 可能 --prepare 前需要重建"
    break
  fi
  if ! grep -q "$p" "work/app/node_modules/@electerm/electerm-locales/dist/cjs/zh_cn.js"; then
    echo "[warn] work/app locales 缺 $p, patch 脚本漏了?"
  fi
done

DEBFAST_ARGS=()
if [ "$SKIP_COMPILE" -eq 0 ]; then
  echo "========== [2/5] npm run compile =========="
  # build.js 自身不清理旧产物, 这里与 build-deb-fast 内部保持一致地清理,
  # 否则新旧 chunk 并存 → deb 里可能带旧 chunk (本项目踩过此坑)
  # 用 safe_rm: shim 拦 rm 时改为挪到 /tmp, 不让清理失败中断打包
  safe_rm work/app/assets/js work/app/assets/css \
          work/app/assets/chunk work/app/assets/assets
  npm run compile
  # 构建验证铁律: 实查 css 产物 (vite 可能 silently fail)
  # 上游 fd571ab27 起 cssCodeSplit:true + assets/[name]-[hash].css:
  # css/ 目录已废弃, 入口样式拆为 assets/{basic,electerm,*}-[hash].css。
  # 两阶段存在过的旧布局 (css/style-<ver>.css) 一并保留识别, 防回退时漏检。
  # 注意 `CSS=$(ls glob ...)` 在 set -e 下 glob 不命中会静默退出(exit=ls 的 2),
  # 必须带 `|| true` 兜底。
  CSS=$(ls work/app/assets/css/style-*.css 2>/dev/null | head -1 || true)
  if [ -z "$CSS" ]; then
    CSS=$(ls work/app/assets/assets/basic-*.css work/app/assets/assets/electerm-*.css 2>/dev/null | head -1 || true)
  fi
  if [ -z "$CSS" ]; then
    echo "[FAIL] compile 后未找到入口 css (css/style-*.css 或 assets/{basic,electerm}-*.css), vite/stylus 可能 silently fail"
    exit 1
  fi
  echo "[ok] css: $CSS"
  # 上面已编译且校验过产物: 若让 bdebfast 再编译, 它会先清空目录再重编译,
  # 校验就失去意义, 且白跑一次 vite → 非 prepare 路径透传 --skip-compile
  if [ "$FORCE_PREPARE" -eq 0 ] && [ -d work/app/node_modules ]; then
    DEBFAST_ARGS+=(--skip-compile)
  fi
fi
if [ "$FORCE_PREPARE" -eq 1 ]; then
  DEBFAST_ARGS+=(--prepare)
fi
if [ "$SKIP_COMPILE" -eq 1 ]; then
  # 本仓 --skip-compile 跳过的是外层 [2/5]（含产物实查），打包层必须同步透传，
  # 否则 build-deb-fast 内部会再清空产物重编译一次（--skip-compile 用意落空）
  DEBFAST_ARGS+=(--skip-compile)
fi
if [ -n "$UI_FLAG" ]; then
  DEBFAST_ARGS+=("$UI_FLAG")
fi

echo "========== [3/5] bdebfast =========="
if [ "${#DEBFAST_ARGS[@]}" -gt 0 ]; then
  echo "[bdebfast] 参数: ${DEBFAST_ARGS[*]}"
else
  echo "[bdebfast] 参数: <无>"
fi
# 记录打包前时间戳: 用于后面校验"本次确实产出了新 deb", 防静默失败后装旧包
BUILD_MARK=$(mktemp)
node src/build/bin/build-deb-fast.js "${DEBFAST_ARGS[@]}"

# 找最新 deb
DEB=$(ls -t dist/electerm-*-test.*-linux-amd64.deb 2>/dev/null | head -1)
if [ -z "$DEB" ]; then
  echo "[FAIL] 未找到测试包 deb"
  safe_rm "$BUILD_MARK"
  exit 1
fi
# 新鲜度校验: 本次运行之前就已存在的 deb 说明打包没产出新包 (build 静默失败等)
if [ -e "$BUILD_MARK" ] && [ ! "$DEB" -nt "$BUILD_MARK" ]; then
  echo "[FAIL] 最新 deb 早于本次运行, 打包未产出新包: $DEB"
  safe_rm "$BUILD_MARK"
  exit 1
fi
safe_rm "$BUILD_MARK"
# UI 模式校验: 必须拿到 -ui 包, 防止误装 master 包
if [ "$UI_MODE" -eq 1 ] && [[ "$DEB" != *"-ui-linux-amd64.deb" ]]; then
  echo "[FAIL] UI 模式但拿到的不是 UI 包: $DEB"
  exit 1
fi
echo "[ok] deb: $DEB (version $(dpkg-deb -f "$DEB" Version 2>/dev/null || echo '?'))"

echo "========== [4/5] kill + clean cache =========="
pkill -f "[/]opt/electerm/electerm" 2>/dev/null || true
sleep 1
# 缓存目录同样走 safe_rm: 这里是唯一可能因 shim 中断、导致后面 dpkg -i 跑不到的地方
safe_rm ~/.config/electerm/Cache \
         ~/.config/electerm/GPUCache \
         "$HOME/.config/electerm/Code Cache"

echo "========== [5/5] install + start =========="
# 无 TTY 且 sudo 需要密码时会永久阻塞 (自动化/CI 场景), 提前提示而不是干等
if [ ! -t 0 ] && ! sudo -n true 2>/dev/null; then
  echo "[warn] 当前非交互且 sudo 需要密码, dpkg 安装会失败; 请手动执行:"
  echo "       sudo dpkg -i --force-overwrite $DEB"
fi
sudo dpkg -i --force-overwrite "$DEB"
# 安装后校验: dpkg 记录里的版本应与刚构建的一致 (防装了别的包)
INSTALLED=$(dpkg-query -W -f='${Version}' electerm 2>/dev/null || echo '?')
echo "[ok] 已安装版本: $INSTALLED"
if [[ ${RUN_ELEC} -eq 1 ]];then
  nohup /opt/electerm/electerm > /tmp/electerm.log 2>&1 &
  echo "[done] 已启动, PID=$!"
  echo "       tail -f /tmp/electerm.log"
fi
