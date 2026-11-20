#!/usr/bin/env bash
# 高亮双轨（stream / deco）压力场景 CDP 探针启动器（S1–S6）
#
# 与 run-highlight-track-benchmark.sh 同一套隔离纪律（该脚本的血泪教训逐条复用）：
#   - 每轮独立 HOME/XDG_CONFIG_HOME/DATA_PATH/TMPDIR：单实例锁 socket 在
#     app.getPath('temp')，不隔离会被判第二实例静默 quit（端口通但无 page target）。
#   - env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS：沙箱注入会让 Electron 退化成 node。
#   - setsid 独立进程组，退出 kill -- -PGID 连子进程一起收；绝不宽泛 pkill。
#   - 动态 CDP 端口 + xvfb-run -a 动态 DISPLAY。
#   - 同一时刻只跑一个实例（串行），并行会抢 CPU 使两轨对比失真。
#
# 用法：
#   bash self-test/run-highlight-track-stress.sh [shot-dir] [quick|full]
#   QA_RENDERERS=dom|webgl      只跑指定渲染器轮（默认 dom,webgl 各一轮）
#   QA_SCENARIOS=S1,S3,S4       只跑指定场景（默认 S1..S6 全跑）
#   QA_TRACKS=deco,stream,off   轨道集合（off = 无高亮基线：keywords=[] 且 addon 被
#                               dispose，用于把「终端 + 写驱动」的共性成本从高亮成本里拆出）
#   QA_REPORT_SUFFIX=-s4fix     报告文件名后缀（不覆盖全量报告）
#   QA_S1_SCROLLBACK=5000      覆盖 S1 的 scrollback（默认 10000 = 用户「最大回滚」口径；
#                              5000 只用于口径对照，与默认组不混用）
#   QA_DUR_SCALE=0.2            时长缩放（仅 S1 长跑用；quick 默认 0.2）
set -u

SHOT_DIR="${1:-self-test/2026-11-20-highlight-stress-shots}"
MODE="${2:-full}"
HERE="$(cd "$(dirname "$0")/.." && pwd)"
cd "$HERE"

PROBE="self-test/highlight-track-stress-cdp-probe.js"
ELECTRON="$HERE/node_modules/electron/dist/electron"
APP_JS="$HERE/work/app/app.js"

for f in "$ELECTRON" "$APP_JS" "$HERE/$PROBE"; do
  if [ ! -e "$f" ]; then echo "ERROR missing: $f"; exit 3; fi
done

mkdir -p "$SHOT_DIR"

pick_port () {
  node -e 'const n=require("net");const s=n.createServer();s.listen(0,"127.0.0.1",()=>{const p=s.address().port;s.close(()=>console.log(p))})'
}

run_one () {
  local RENDERER="$1"
  local PORT
  PORT="$(pick_port)"
  local D
  D="$(mktemp -d /tmp/electerm-hlstress-XXXXXX)"
  mkdir -p "$D/home" "$D/config" "$D/data" "$D/tmp"

  local GPU_FLAGS
  if [ "$RENDERER" = "webgl" ]; then
    GPU_FLAGS="--use-gl=angle --use-angle=swiftshader --enable-unsafe-swiftshader --ignore-gpu-blocklist"
  else
    GPU_FLAGS="--disable-gpu"
  fi

  echo "=== stress renderer=$RENDERER port=$PORT mode=$MODE isolated=$D ==="
  setsid env \
    HOME="$D/home" XDG_CONFIG_HOME="$D/config" DATA_PATH="$D/data" TMPDIR="$D/tmp" \
    xvfb-run -a -s "-screen 0 1600x1000x24" \
    env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS \
    "$ELECTRON" "$APP_JS" --no-sandbox $GPU_FLAGS \
    --enable-precise-memory-info \
    --remote-debugging-port="$PORT" --window-size=1600,1000 \
    >/dev/null 2>&1 &
  local PGID=$!

  cleanup_one () {
    echo "--- cleanup renderer=$RENDERER (pgid $PGID) ---"
    kill -TERM -- "-$PGID" 2>/dev/null || true
    sleep 1
    kill -KILL -- "-$PGID" 2>/dev/null || true
    # 兜底：只杀带本轮唯一动态端口的进程，绝不误伤用户正式版实例。
    pkill -9 -f "remote-debugging-port=$PORT" 2>/dev/null || true
    /usr/bin/rm -rf -- "$D"
  }
  trap cleanup_one EXIT

  echo "waiting for debug port $PORT ..."
  local ready=0
  for i in $(seq 1 60); do
    if curl -s "http://127.0.0.1:$PORT/json" >/dev/null 2>&1; then ready=1; echo "port ready after ${i}s"; break; fi
    if ! kill -0 "$PGID" 2>/dev/null; then echo "ERROR: electerm exited early (renderer=$RENDERER)"; trap - EXIT; cleanup_one; return 3; fi
    sleep 1
  done
  if [ "$ready" -ne 1 ]; then echo "ERROR: debug port timeout (renderer=$RENDERER)"; trap - EXIT; cleanup_one; return 4; fi
  sleep 3

  echo "running stress probe: renderer=$RENDERER mode=$MODE pgid=$PGID ..."
  # PGID 回传给探针：进程树采样器按 /proc/<pid>/stat 的 pgrp 字段枚举整棵
  # electron 树（含 Xvfb），拿 gpu-process 的 CPU —— 页内 Performance.getMetrics
  # 只能看到渲染进程主线程，WebGL 的栅格化成本全在 gpu-process 里，必须另采。
  env -u ELECTRON_RUN_AS_NODE -u NODE_OPTIONS \
    TMPDIR="$D/tmp" \
    node "$HERE/$PROBE" "$PORT" "$HERE/$SHOT_DIR" "$RENDERER" "$MODE" "$PGID"
  local RC=$?
  trap - EXIT
  cleanup_one
  return $RC
}

RC_ALL=0
# IFS 只在切分 RUNNERS 时改成逗号；绝不能泄漏到 run_one 内（否则
# `for i in $(seq 1 60)` 会被按逗号拼成一个词，循环只跑一次 → 假"端口超时"）。
RUNNERS="${QA_RENDERERS:-dom,webgl}"
IFS=',' read -r -a RUNNER_ARR <<< "$RUNNERS"
unset IFS
for R in "${RUNNER_ARR[@]}"; do
  run_one "$R" || RC_ALL=1
done

echo "=== stress all done, RC_ALL=$RC_ALL ==="
exit "$RC_ALL"
